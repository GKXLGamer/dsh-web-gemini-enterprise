// Gemini Enterprise (Discovery Engine widget API) wire layer:
// auth assembly, SAPISIDHASH, portal config, session create, streamAssist, file up/download.
import { createHash } from 'node:crypto'

const API_BASE = 'https://discoveryengine.clients6.google.com/v1alpha/locations/global/'
const SETTINGS = 'Settings → Gemini Enterprise Web (More → Settings)'

function isPrivateIpv4(host) {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

function isBlockedHost(hostname) {
  const h = String(hostname ?? '')
    .toLowerCase()
    .replace(/\.$/, '')
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return true
  if (isPrivateIpv4(h)) return true
  if (h.startsWith('[') && h.endsWith(']')) {
    const v6 = h.slice(1, -1)
    if (v6 === '::1' || v6 === '::' || /^fe[89ab][0-9a-f]?:/i.test(v6) || /^f[cd][0-9a-f]{0,2}:/i.test(v6)) {
      return true
    }
    if (v6.startsWith('::ffff:')) {
      const tail = v6.slice(7)
      if (isPrivateIpv4(tail)) return true
      const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
      if (hex) {
        const hi = parseInt(hex[1], 16)
        const lo = parseInt(hex[2], 16)
        if (isPrivateIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`)) return true
      }
    }
  }
  return false
}

/** True iff raw parses as an https: URL targeting a non-loopback, non-private host. */
export function isSafeExternalHttpsUrl(raw) {
  try {
    const u = new URL(String(raw ?? '').trim())
    return u.protocol === 'https:' && !isBlockedHost(u.hostname)
  } catch {
    return false
  }
}

/**
 * Build the request context from the three things Google needs (live-probed: no
 * x-server-token / x-browser-validation / user-agent required).
 * @param {{ apiKey?: string, cookie?: string, portalUrl?: string }} input
 *   portalUrl: the portal address, e.g. https://<your-portal-host>/u/0/home/cid/<configId>
 */
export function makeAuth({ apiKey, cookie, portalUrl }) {
  const cleanKey = String(apiKey ?? '').trim()
  const cleanCookie = String(cookie ?? '').trim()
  const cleanPortal = String(portalUrl ?? '').trim()
  const missing = [!cleanKey && 'API key', !cleanCookie && 'cookie', !cleanPortal && 'portal URL'].filter(Boolean)
  if (missing.length)
    throw Object.assign(new Error(`Gemini Enterprise: set the ${missing.join(', ')} in ${SETTINGS}`), {
      code: 'MISSING_CREDENTIAL',
    })
  let origin
  try {
    const u = new URL(cleanPortal)
    if (u.protocol !== 'https:' || isBlockedHost(u.hostname)) throw new Error('unsafe portal URL')
    origin = u.origin
  } catch {
    throw Object.assign(new Error(`Gemini Enterprise: portal URL is not a valid HTTPS URL: ${cleanPortal}`), {
      code: 'INVALID_CREDENTIAL',
    })
  }
  const configId = cleanPortal.match(/\/cid\/([0-9a-fA-F-]{8,})/)?.[1]
  if (!configId)
    throw Object.assign(new Error(`Gemini Enterprise: portal URL has no /cid/<config id>: ${cleanPortal}`), {
      code: 'INVALID_CREDENTIAL',
    })
  const authUser = cleanPortal.match(/\/u\/(\d+)\//)?.[1] ?? '0'
  return {
    base: API_BASE,
    origin,
    portal: cleanPortal,
    // A pasted request URL or "key=AIza…" still yields just the key.
    key: (cleanKey.match(/AIza[\w-]{35}/)?.[0] ?? cleanKey).trim(),
    configId,
    // Multi-line pastes (one cookie per line) are joined; "Cookie:" prefixes are dropped.
    cookie: cleanCookie
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/;+$/, ''))
      .filter(Boolean)
      .join('; ')
      .replace(/^cookie:\s*/i, ''),
    headers: { origin, referer: `${origin}/`, 'content-type': 'application/json', 'x-goog-authuser': authUser },
  }
}

const sha1 = (s) => createHash('sha1').update(s).digest('hex')

/** Google's first-party cookie auth header; valid as long as the SAPISID cookie is. */
export function sapisidHash(cookie, ts = Math.floor(Date.now() / 1000), origin = '') {
  const get = (name) => cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))?.[1]
  const sapisid = get('SAPISID') ?? get('__Secure-3PAPISID')
  if (!sapisid)
    throw Object.assign(new Error('cookie has no SAPISID / __Secure-3PAPISID; re-copy the request while signed in'), {
      code: 'AUTH',
    })
  if (!origin)
    throw Object.assign(new Error('portal origin is required to compute SAPISIDHASH'), { code: 'INVALID_CREDENTIAL' })
  const h = (v) => `${ts}_${sha1(`${ts} ${v} ${origin}`)}`
  return `SAPISIDHASH ${h(sapisid)} SAPISID1PHASH ${h(get('__Secure-1PAPISID') ?? sapisid)} SAPISID3PHASH ${h(get('__Secure-3PAPISID') ?? sapisid)}`
}

export function codeForStatus(status) {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 413) return 'INVALID_REQUEST'
  if (status === 404) return 'NOT_FOUND'
  if (status >= 500) return 'SERVER'
  return 'UPSTREAM'
}

async function post(cap, method, body, signal, fetchImpl) {
  const res = await fetchImpl(`${cap.base}${method}?key=${encodeURIComponent(cap.key)}`, {
    method: 'POST',
    headers: { ...cap.headers, cookie: cap.cookie, authorization: sapisidHash(cap.cookie, undefined, cap.origin) },
    body: JSON.stringify({
      configId: cap.configId,
      additionalParams: { token: '-', origin: 'ORIGIN_UNSPECIFIED' },
      ...body,
    }),
    signal,
  })
  return okText(res, method, cap)
}

const SESSION_COOKIES = [
  'SID',
  'HSID',
  'SSID',
  'APISID',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
]

/** What an error may show about the credentials: names, counts and the key's last 4 characters, never values. */
export function credentialSummary(cap) {
  const names = cap.cookie
    .split(/;\s*/)
    .map((c) => c.split('=')[0].trim())
    .filter(Boolean)
  const missing = SESSION_COOKIES.filter((n) => !names.includes(n))
  const keyOk = /^AIza[\w-]{35}$/.test(cap.key)
  return {
    missing,
    keyOk,
    text:
      `key …${cap.key.slice(-4)} (${cap.key.length} chars${keyOk ? '' : ', not the AIza + 35 character shape'}), ` +
      `account /u/${cap.headers['x-goog-authuser']}/, config ${cap.configId}, ${names.length} cookies` +
      (missing.length ? `, missing ${missing.join(', ')}` : ''),
  }
}

/** Google's error reason turned into what to fix, with the credential summary for the log. */
export function explainError(status, text, cap) {
  const reason = text.match(/"reason":\s*"([A-Z_]+)"/)?.[1]
  const said = text.match(/"message":\s*"((?:[^"\\]|\\.)*)"/)?.[1]
  const creds = cap ? credentialSummary(cap) : undefined
  let fix
  if (reason === 'API_KEY_INVALID' || /API key not valid/i.test(text)) {
    fix =
      'Google rejected the API key. Use the key= value of a discoveryengine.clients6.google.com request ' +
      `(in ${SETTINGS}, Import a DevTools "Copy as cURL" of one).`
  } else if (/^API_KEY_\w+_BLOCKED$/.test(reason ?? '')) {
    fix = `The API key belongs to another Google service (${reason}). Use the key= value of a discoveryengine request.`
  } else if (status === 401 || /UNAUTHENTICATED|ACCESS_TOKEN_TYPE_UNSUPPORTED/.test(text)) {
    fix =
      'Google did not accept the cookie: it expired or is incomplete' +
      (creds?.missing.length
        ? ` (missing ${creds.missing.join(', ')}: page scripts cannot read these, so a bookmark-captured cookie lacks them)`
        : '') +
      `. Import a fresh DevTools "Copy as cURL" in ${SETTINGS}.`
  } else if (status === 403) {
    fix =
      'This Google account has no access to that config. Check the portal URL is the one you chat in (account /u/N/ and /cid/).'
  }
  const auth = Boolean(fix)
  return { reason, said, fix, auth, creds }
}

async function okText(res, what, cap) {
  const text = await res.text()
  if (!res.ok) {
    const e = explainError(res.status, text, cap)
    // PROMPT_TOO_LARGE as CONTEXT_WINDOW_EXCEEDED lets DSH compact and retry instead of failing.
    const code = /PROMPT_TOO_LARGE/.test(text) ? 'CONTEXT_WINDOW_EXCEEDED' : e.auth ? 'AUTH' : codeForStatus(res.status)
    const detail = e.fix
      ? `${e.fix} Google said: ${e.said ?? text.slice(0, 200)}${e.creds ? ` [${e.creds.text}]` : ''}`
      : text.slice(0, 500)
    throw Object.assign(
      new Error(`Gemini Enterprise ${what} HTTP ${res.status}${e.reason ? ` ${e.reason}` : ''}: ${detail}`),
      { code, status: res.status }
    )
  }
  return text
}

/**
 * The portal page embeds the tenant config: `modelConfigInfo.resolvedModels` is the model
 * picker ([{modelId?, displayName, description}], no modelId = Auto) and
 * `engineResourceDetails.projectNumber` is needed for file uploads.
 * @returns {Promise<{ models: Array<{ id: string, name: string, description?: string }>, projectNumber?: string }>}
 */
export async function fetchPortal(cap, signal, fetchImpl = fetch) {
  const url = `${cap.origin}/u/${cap.headers['x-goog-authuser'] ?? '0'}/home/cid/${cap.configId}`
  const ua =
    cap.headers['user-agent'] ??
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'
  const html = await okText(
    await fetchImpl(url, { headers: { cookie: cap.cookie, 'user-agent': ua }, signal }),
    'portal page',
    cap
  )
  return {
    models: parsePortalModels(html),
    projectNumber: html.match(/projectNumber\\*"\s*:\s*\\*"(\d+)/)?.[1],
    dataStores: [
      ...new Set(
        [...html.matchAll(/dataStores\/([A-Za-z0-9_.-]+)/g)].map(
          (m) => `collections/default_collection/dataStores/${m[1]}`
        )
      ),
    ],
  }
}

/** Resumable upload into a session, as the portal does; returns the fileId for streamAssist. */
export async function uploadFile(cap, projectNumber, session, { bytes, name, mimeType }, signal, fetchImpl = fetch) {
  const url = `${cap.base.replace('/v1alpha/', `/upload/v1alpha/projects/${projectNumber}/`)}${session}:uploadFile?key=${encodeURIComponent(cap.key)}`
  const auth = () => ({
    ...cap.headers,
    cookie: cap.cookie,
    authorization: sapisidHash(cap.cookie, undefined, cap.origin),
  })
  const start = await fetchImpl(url, {
    method: 'POST',
    headers: {
      ...auth(),
      'x-goog-upload-protocol': 'resumable',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': String(bytes.length),
      'x-goog-upload-header-content-type': mimeType,
      'x-goog-upload-file-name': name,
    },
    body: '{}',
    signal,
  })
  await okText(start, 'upload start', cap)
  const next = start.headers.get('x-goog-upload-url')
  if (!next) throw Object.assign(new Error('upload start returned no x-goog-upload-url'), { code: 'UPSTREAM' })
  let uploadUrl
  try {
    uploadUrl = new URL(next)
  } catch {
    throw Object.assign(new Error('upload start returned an invalid x-goog-upload-url'), { code: 'UPSTREAM' })
  }
  const uploadHost = uploadUrl.hostname.toLowerCase()
  if (
    uploadUrl.protocol !== 'https:' ||
    (!uploadHost.endsWith('.google.com') && !uploadHost.endsWith('.googleapis.com'))
  ) {
    throw Object.assign(new Error(`upload start returned untrusted x-goog-upload-url origin: ${uploadUrl.origin}`), {
      code: 'UPSTREAM',
    })
  }
  const fin = await okText(
    await fetchImpl(uploadUrl.href, {
      method: 'POST',
      headers: {
        ...auth(),
        'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
        'x-goog-upload-command': 'upload, finalize',
        'x-goog-upload-offset': '0',
      },
      body: bytes,
      signal,
    }),
    'upload finalize',
    cap
  )
  const fileId = JSON.parse(fin)?.fileId
  if (!fileId) throw Object.assign(new Error(`upload returned no fileId: ${fin.slice(0, 200)}`), { code: 'UPSTREAM' })
  return fileId
}

export function parsePortalModels(html) {
  const i = html.indexOf('resolvedModels')
  if (i < 0) return []
  const end = html.indexOf('}]', i)
  if (end < 0) return []
  // The config sits inside a JS string literal, so quotes and newlines arrive backslash-escaped.
  const seg = html
    .slice(i, end + 2)
    .replace(/\\+n/g, ' ')
    .replace(/\\+"/g, '"')
  return (seg.match(/\{[^{}]*\}/g) ?? [])
    .map((o) => {
      try {
        return JSON.parse(o)
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .map((m) => ({
      id: m.modelId ?? 'auto',
      name: m.displayName ?? m.modelId ?? 'Auto',
      ...(typeof m.description === 'string' ? { description: m.description } : {}),
    }))
}

export async function createSession(cap, signal, fetchImpl = fetch) {
  // Empty name, as the portal sends: Google then names the session itself after its first answer.
  const text = await post(
    cap,
    'widgetCreateSession',
    { createSessionRequest: { session: { name: '-', displayName: '' } } },
    signal,
    fetchImpl
  )
  const name = JSON.parse(text)?.session?.name
  if (!name)
    throw Object.assign(new Error(`widgetCreateSession returned no session name: ${text.slice(0, 300)}`), {
      code: 'UPSTREAM',
    })
  return name
}

/** Fetch a session file (e.g. AI-generated image/video). Google returns it base64 as text/plain under this header. */
export async function downloadFile(cap, projectNumber, session, fileId, signal, fetchImpl = fetch) {
  const url = `${cap.base.replace('/v1alpha/', `/download/v1alpha/projects/${projectNumber}/`)}${session}:downloadFile?fileId=${encodeURIComponent(fileId)}&alt=media&key=${encodeURIComponent(cap.key)}`
  const res = await fetchImpl(url, {
    headers: {
      ...cap.headers,
      cookie: cap.cookie,
      authorization: sapisidHash(cap.cookie, undefined, cap.origin),
      'x-goog-encode-response-if-executable': 'base64',
    },
    signal,
  })
  if (!res.ok) await okText(res, 'download', cap)
  const buf = Buffer.from(await res.arrayBuffer())
  return /^text\/plain/.test(res.headers.get('content-type') ?? '')
    ? Buffer.from(buf.toString('latin1'), 'base64')
    : buf
}

/** The name Gemini Enterprise gave a session (set right after its first answer); '' while unnamed. */
export async function getSessionTitle(cap, session, signal, fetchImpl = fetch) {
  // widgetGetSession wants the bare session id, not the collections/… path.
  const text = await post(
    cap,
    'widgetGetSession',
    { getSessionRequest: { name: session.split('/').pop() } },
    signal,
    fetchImpl
  )
  return JSON.parse(text)?.session?.displayName?.trim() ?? ''
}

/** Yields each widgetStreamAssist response chunk (one element of Google's streamed JSON array) as it arrives. */
export async function* streamAssist(
  cap,
  {
    session,
    prompt,
    webSearch = false,
    grounding = false,
    generation = false,
    timeZone,
    modelId,
    fileIds = [],
    dataStores = [],
  },
  signal,
  fetchImpl = fetch
) {
  const req = {
    session,
    query: { parts: [{ text: prompt }] },
    filter: '',
    fileIds,
    answerGenerationMode: 'NORMAL',
    agentsSpec: {},
    userMetadata: { timeZone },
    assistSkippingMode: 'REQUEST_ASSIST',
    // Portal model picker; absent = Google's "auto" selection.
    ...(modelId ? { assistGenerationConfig: { modelId } } : {}),
  }
  // Mirrors the portal's toolsSpec, but only the parts that are switched on.
  // Native Google Search alone sends { webGroundingSpec: {} } without tenant datastores.
  if (webSearch || grounding || generation) {
    req.toolsSpec = {
      ...(grounding && dataStores.length
        ? { vertexAiSearchSpec: { dataStoreSpecs: dataStores.map((dataStore) => ({ dataStore })) } }
        : {}),
      ...(grounding || generation ? { toolRegistry: 'default_tool_registry' } : {}),
      ...(webSearch || grounding ? { webGroundingSpec: {} } : {}),
      ...(generation ? { imageGenerationSpec: {}, videoGenerationSpec: {} } : {}),
    }
  }
  const res = await fetchImpl(`${cap.base}widgetStreamAssist?key=${encodeURIComponent(cap.key)}`, {
    method: 'POST',
    headers: { ...cap.headers, cookie: cap.cookie, authorization: sapisidHash(cap.cookie, undefined, cap.origin) },
    body: JSON.stringify({
      configId: cap.configId,
      additionalParams: { token: '-', origin: 'ORIGIN_UNSPECIFIED' },
      streamAssistRequest: req,
    }),
    signal,
  })
  if (!res.ok) await okText(res, 'widgetStreamAssist', cap)
  // Google streams the JSON array element by element (chunked); hand each element over as it lands.
  for await (const item of jsonArrayItems(res.body)) yield JSON.parse(item)
}

/**
 * Split a streamed top-level JSON array (`[{…},{…}]`, optionally behind a `)]}'` guard) into the
 * source text of each element as soon as that element is complete. A bare object body yields itself.
 */
export async function* jsonArrayItems(body) {
  const decoder = new TextDecoder()
  let buf = '',
    i = 0,
    depth = 0,
    inStr = false,
    esc = false,
    start = -1,
    opened = false
  for await (const part of body) {
    buf += decoder.decode(part, { stream: true })
    for (; i < buf.length; i++) {
      const c = buf[i]
      if (inStr) {
        if (esc) esc = false
        else if (c === '\\') esc = true
        else if (c === '"') inStr = false
        continue
      }
      if (!opened) {
        if (c === '[') {
          opened = true
          depth = 1
          continue
        }
        if (c !== '{') continue // skip the anti-XSSI guard and whitespace
        opened = true
        depth = 1 // bare object: treat as a one-element array
      }
      if (c === '"') inStr = true
      else if (c === '{' || c === '[') {
        if (depth === 1 && c === '{') start = i
        depth++
      } else if (c === '}' || c === ']') {
        depth--
        if (depth === 1 && c === '}' && start >= 0) {
          yield buf.slice(start, i + 1)
          start = -1
        }
      }
    }
    // Drop text already handed over, so memory stays bounded by one element.
    const keep = start >= 0 ? start : i
    buf = buf.slice(keep)
    i -= keep
    if (start >= 0) start = 0
  }
  const tail = decoder.decode()
  if (tail) {
    buf += tail
    for (; i < buf.length; i++) {
      const c = buf[i]
      if (inStr) {
        if (esc) esc = false
        else if (c === '\\') esc = true
        else if (c === '"') inStr = false
        continue
      }
      if (!opened) {
        if (c === '[') {
          opened = true
          depth = 1
          continue
        }
        if (c !== '{') continue
        opened = true
        depth = 1
      }
      if (c === '"') inStr = true
      else if (c === '{' || c === '[') {
        if (depth === 1 && c === '{') start = i
        depth++
      } else if (c === '}' || c === ']') {
        depth--
        if (depth === 1 && c === '}' && start >= 0) {
          yield buf.slice(start, i + 1)
          start = -1
        }
      }
    }
  }
}

/**
 * Folds streamAssist chunks into the portal's "thinking" trace and the answer.
 * push() returns the thinking text that became final with this chunk, for live display:
 * thoughts as they arrive; planner narration once an agent step proves it was narration.
 * result() gives the complete, normalised split (identical to parsing the whole body at once).
 */
export class AssistAccumulator {
  model
  #state
  #skipped
  #files = new Map()
  #steps = new Set()
  #queries = new Set()
  #sources = new Map()
  #invocationNoted = false
  /** Ordered trace like the portal's "thinking" panel: kind = 'thought' | 'text' | 'step'. */
  #parts = []
  #pending = '' // non-thought text since the last step: answer, unless a later step makes it narration
  #liveKind
  #liveTail = ''

  push(chunk) {
    if (chunk?.error)
      throw Object.assign(new Error(`Gemini Enterprise error: ${JSON.stringify(chunk.error).slice(0, 500)}`), {
        code: codeForStatus(chunk.error.code ?? 0),
      })
    const sar = chunk?.streamAssistResponse ?? {}
    this.model = sar.modelInfo?.model ?? this.model
    this.#state = sar.answer?.state ?? this.#state
    this.#skipped = sar.answer?.assistSkippedReasons ?? this.#skipped
    const live = []
    const emit = (kind, text) => {
      const sep =
        this.#liveKind && (this.#liveKind !== kind || kind === 'step' || kind === 'grounding')
          ? '\n\n'
          : kind === 'thought' && newStage(this.#liveTail, text)
            ? '\n\n'
            : ''
      live.push(sep + text)
      this.#liveKind = kind
      this.#liveTail = text
    }
    const emitStep = (line) => {
      if (this.#pending.trim()) emit('text', sectionHeadings(this.#pending.trim()).trimEnd())
      this.#pending = ''
      this.#add('step', line)
      emit('step', line)
    }
    // Grounding metadata often arrives on the final chunk after the answer text; keep kind = 'grounding'
    // so it renders in the thinking trace without moving lastStep past the answer.
    const emitGrounding = (line) => {
      this.#add('grounding', line)
      emit('grounding', line)
    }
    for (const r of sar.answer?.replies ?? []) {
      // The final chunk repeats agent steps and files, so both are deduped by id.
      const call = r?.functionCall ?? r?.groundedContent?.content?.functionCall
      if (call) {
        const callKey = call.functionId || `${call.functionName || call.name}:${JSON.stringify(call.args ?? {})}`
        if (!this.#steps.has(callKey)) {
          this.#steps.add(callKey)
          emitStep(stepLine(call))
        }
      }
      const gm = r?.groundedContent?.textGroundingMetadata ?? r?.groundedContent?.groundingMetadata
      if (gm) {
        const newQueries = []
        for (const q of gm.webSearchQueries ?? []) {
          if (typeof q === 'string' && q.trim() && !this.#queries.has(q.trim())) {
            this.#queries.add(q.trim())
            newQueries.push(q.trim())
          }
        }
        // Map grounded segments back to reference indices so each source gets a real snippet
        // (matching dsh-free-search's WebBlock source cards).
        const snippetsByIdx = new Map()
        for (const seg of gm.segments ?? []) {
          const raw = typeof seg?.text === 'string' ? seg.text : ''
          const clean = raw
            .replace(/\*\*/g, '')
            .replace(/^\|\s*|\s*\|$/g, '')
            .replace(/\s*\|\s*/g, ': ')
            .replace(/\s+/g, ' ')
            .trim()
          if (!clean) continue
          for (const idx of seg.referenceIndices ?? []) {
            const prev = snippetsByIdx.get(idx) ?? []
            if (prev.length < 2 && !prev.includes(clean)) prev.push(clean)
            snippetsByIdx.set(idx, prev)
          }
        }
        const newSources = []
        const refs = gm.references ?? []
        for (let i = 0; i < refs.length; i++) {
          const ref = refs[i]
          const meta = ref?.documentMetadata ?? ref?.chunkInfo?.documentMetadata
          const uri = meta?.uri || ref?.uri
          if (typeof uri === 'string' && uri && !this.#sources.has(uri)) {
            const title = (meta?.title || meta?.domain || uri).replace(/[\[\]\r\n]/g, ' ').trim()
            const rawSnippet =
              typeof ref?.content === 'string' && ref.content
                ? ref.content
                : typeof ref?.chunkInfo?.content === 'string' && ref.chunkInfo.content
                  ? ref.chunkInfo.content
                  : (snippetsByIdx.get(i)?.join(' · ') ?? '')
            const snippet = rawSnippet
              .replace(/[\r\n]+/g, ' ')
              .trim()
              .slice(0, 280)
            this.#sources.set(uri, title)
            newSources.push({ title, uri, domain: meta?.domain || ref?.chunkMetadata?.domain || '', snippet })
          }
        }
        for (const ch of gm.groundingChunks ?? []) {
          const uri = ch?.web?.uri
          if (typeof uri === 'string' && uri && !this.#sources.has(uri)) {
            const title = (ch.web.title || uri).replace(/[\[\]\r\n]/g, ' ').trim()
            this.#sources.set(uri, title)
            newSources.push({ title, uri, domain: '', snippet: '' })
          }
        }
        if (newSources.length) {
          const domains = [...new Set(newSources.map((s) => s.domain.replace(/^www\./, '')).filter(Boolean))]
          const summary = newQueries.length
            ? newQueries.map((q) => `"${q}"`).join(', ')
            : domains.length
              ? `${newSources.length} ${newSources.length === 1 ? 'source' : 'sources'} (${domains.slice(0, 3).join(', ')}${domains.length > 3 ? `, +${domains.length - 3}` : ''})`
              : `${newSources.length} ${newSources.length === 1 ? 'source' : 'sources'}`
          const bullets = newSources.map((s) => {
            const safeUri = safeMdUrl(s.uri)
            const link = safeUri ? `[${s.title}](${safeUri})` : s.title
            return s.snippet ? `- ${link} — ${s.snippet}` : `- ${link}`
          })
          emitGrounding(`Web search · ${summary}\n${bullets.join('\n')}`)
        } else if (newQueries.length) {
          emitGrounding(`Web search · ${newQueries.map((q) => `"${q}"`).join(', ')}`)
        }
      }
      const c = r?.groundedContent?.content ?? {}
      // Generated media arrives as {file: {mimeType, fileId}}.
      if (c.file?.fileId)
        this.#files.set(c.file.fileId, {
          fileId: c.file.fileId,
          mimeType: c.file.mimeType ?? 'application/octet-stream',
        })
      if (typeof c.text === 'string' && c.text) {
        this.#add(c.thought ? 'thought' : 'text', c.text)
        if (c.thought) emit('thought', paragraphs(c.text))
        else this.#pending += c.text
      }
    }
    if (
      !this.#invocationNoted &&
      Array.isArray(sar.invocationTools) &&
      sar.invocationTools.some((t) => /search|web|ground|browse/i.test(String(t))) &&
      !this.#queries.size &&
      !this.#sources.size
    ) {
      this.#invocationNoted = true
      emitGrounding('Web search · Google Search')
    }
    return live
  }

  #add(kind, text) {
    const last = this.#parts.at(-1)
    if (last?.kind === kind && kind !== 'step' && kind !== 'grounding')
      last.text += (kind === 'thought' && newStage(last.text, text) ? '\n' : '') + text // streamed deltas of one part
    else this.#parts.push({ kind, text })
  }

  /** @returns {{ text: string, thought: string, model?: string, files: Array<{ fileId: string, mimeType: string }> }} */
  result() {
    const parts = this.#parts
    // Like the portal: planner narration before the last agent step is thinking; text after it is the answer.
    const lastStep = parts.findLastIndex((p) => p.kind === 'step')
    // ...except text carrying our tool calls: those must reach the parser even if a Google step followed them.
    const isAnswer = (p, i) => p.kind === 'text' && (i > lastStep || p.text.includes('<tool_call>'))
    let text = parts
      .filter(isAnswer)
      .map((p) => p.text)
      .join('')
    const trace = parts.filter((p, i) => !isAnswer(p, i))
    // No answer after the steps (and nothing generated): fall back to the narration rather than return nothing.
    if (!text.trim() && !this.#files.size)
      text = trace
        .filter((p) => p.kind === 'text')
        .map((p) => p.text)
        .join('\n\n')
    if (!text && !this.#files.size && this.#state && this.#state !== 'SUCCEEDED') {
      throw Object.assign(
        new Error(
          `Gemini Enterprise answer state ${this.#state}${this.#skipped ? ` (${JSON.stringify(this.#skipped)})` : ''}`
        ),
        { code: 'UPSTREAM' }
      )
    }
    const thought = trace
      .map((p) => sectionHeadings((p.kind === 'thought' ? paragraphs(p.text) : p.text).trim()))
      .filter(Boolean)
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    // "[[section:Title]]" is the portal's step-heading markup, not answer text.
    return {
      text: text.replace(/\[\[section:[^\]]*\]\]\s*/g, ''),
      thought,
      model: this.model,
      files: [...this.#files.values()],
    }
  }
}

/**
 * Gemini's thoughts separate their stage headings with a single newline ("**A**\n**B**\n"), which
 * Markdown renders as one run-on line. Make every line break a paragraph break.
 */
/** A thought chunk that opens a new "**Stage**" heading right after text with no line break. */
const newStage = (before, text) => /\*\*[ \t]*$/.test(before) && /^\s*\*\*/.test(text)

const paragraphs = (s) => s.replace(/\r?\n/g, '\n\n').replace(/\n{3,}/g, '\n\n')

/** The portal's "[[section:Title]]" step markup as a bold heading inside the thinking trace. */
const sectionHeadings = (s) => s.replace(/\[\[section:([^\]]*)\]\]\s*/g, '\n\n**$1**\n')

/** Allow only http(s) URLs in Markdown links and encode parentheses/whitespace. */
function safeMdUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!/^https?:\/\//i.test(s)) return ''
  return s.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\s+/g, '%20')
}

/** Whole-body convenience (tests, saved captures): same result as streaming the body through AssistAccumulator. */
export function parseAssistResponse(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw.replace(/^\)\]\}'\s*/, ''))
  } catch {
    throw Object.assign(new Error(`unparseable widgetStreamAssist body: ${raw.slice(0, 300)}`), { code: 'UPSTREAM' })
  }
  const acc = new AssistAccumulator()
  for (const chunk of Array.isArray(parsed) ? parsed : [parsed]) acc.push(chunk)
  return acc.result()
}

/** One agent step as a trace line, matching DSH's native web_search / web_fetch tool row phrasing. */
function stepLine(call) {
  const name = call.functionName ?? call.name ?? 'tool'
  const args = call.args ?? {}
  if (name === 'transfer_to_agent') return `→ Transfer to agent: ${args.agent_name ?? '?'}`
  if (/google_search|web_search|^search$/i.test(name)) {
    const qs = Array.isArray(args.queries) ? args.queries : args.query ? [args.query] : []
    return qs.length
      ? `Web search · ${qs.map((q) => `"${String(q).slice(0, 80)}"`).join(', ')}`
      : 'Web search · Google Search'
  }
  if (/browse|url_context/i.test(name)) {
    const urls = Array.isArray(args.urls) ? args.urls : args.url ? [args.url] : []
    return urls.length
      ? `Web fetch · ${urls
          .map((u) => {
            const raw = String(u ?? '')
            const safe = safeMdUrl(raw)
            const label = raw
              .replace(/[\[\]\r\n]/g, ' ')
              .trim()
              .slice(0, 80)
            return safe ? `[${label}](${safe})` : label
          })
          .join(' · ')}`
      : 'Web fetch · Google Browse'
  }
  const shown = Object.entries(args)
    .map(([k, v]) => `${k}=${JSON.stringify(v).slice(0, 80)}`)
    .join(', ')
  return `→ ${name}(${shown})`
}

const ROTATE_URL = 'https://accounts.google.com/RotateCookies'

/** Merge Set-Cookie headers onto an existing Cookie header string; returns { cookie, updated }. */
export function mergeSetCookies(cookie, setCookies) {
  const map = new Map()
  for (const part of String(cookie ?? '').split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) map.set(part.slice(0, eq).trim(), part.slice(eq + 1))
  }
  const updated = []
  for (const sc of setCookies ?? []) {
    const [kv, ...attrs] = String(sc).split(';')
    const eq = kv.indexOf('=')
    if (eq <= 0) continue
    const name = kv.slice(0, eq).trim()
    const value = kv.slice(eq + 1).trim()
    if (!name || !value || attrs.some((a) => /^max-age\s*=\s*0$/i.test(a.trim()))) continue
    if (map.get(name) !== value) {
      map.set(name, value)
      updated.push(name)
    }
  }
  return { cookie: [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; '), updated }
}

/**
 * Refresh short-lived Google session cookies (__Secure-1PSIDTS, __Secure-3PSIDTS, SIDCC, etc.)
 * via accounts.google.com/RotateCookies. Returns { cookie, updated } or undefined if unchanged.
 */
export async function rotateCookies(cookie, signal, fetchImpl = fetch) {
  if (!cookie) return undefined
  const res = await fetchImpl(ROTATE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: 'https://accounts.google.com' },
    body: '[000,"-0000000000000000000"]',
    signal,
  })
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200)
    throw Object.assign(new Error(`RotateCookies HTTP ${res.status}${detail ? `: ${detail}` : ''}`), {
      code: codeForStatus(res.status),
      status: res.status,
    })
  }
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : []
  await res.text().catch(() => {})
  if (!setCookies.length) return undefined
  const merged = mergeSetCookies(cookie, setCookies)
  return merged.updated.length ? merged : undefined
}
