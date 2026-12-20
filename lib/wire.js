// Gemini Enterprise (Discovery Engine widget API) wire layer:
// auth assembly, SAPISIDHASH, portal config, session create, streamAssist, file upload, cookie rotation.
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'

const API_BASE = 'https://discoveryengine.clients6.google.com/v1alpha/locations/global/'
const SETTINGS = 'Settings → Gemini Enterprise Web (More → Settings)'
const ROTATE_URL = 'https://accounts.google.com/RotateCookies'
const PORTAL_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'

export const API_KEY_RE = /AIza[\w-]{35}/
export const PORTAL_URL_RE = /^https:\/\/[^/\s'"]+?\/u\/\d+\/home\/cid\/[\w-]+/
export const REQUIRED_SESSION_COOKIES = ['HSID', 'SSID', 'SAPISID', '__Secure-1PSID']

const SESSION_COOKIES = [
  'SID',
  ...REQUIRED_SESSION_COOKIES,
  'APISID',
  '__Secure-3PSID',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
]

export const codedError = (message, code, extra) => Object.assign(new Error(message), { code, ...extra })

export function parseCookies(header) {
  const map = new Map()
  for (const part of String(header ?? '').split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) {
      const name = part.slice(0, eq).trim()
      if (name) map.set(name, part.slice(eq + 1).trim())
    }
  }
  return map
}

export const formatCookies = (map) => [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')

export function isGoogleHost(host) {
  const h = String(host ?? '')
    .toLowerCase()
    .replace(/\.$/, '')
  return h === 'google.com' || h.endsWith('.google.com') || h === 'googleapis.com' || h.endsWith('.googleapis.com')
}

function isPrivateIpv4(ip) {
  const [a, b, c] = ip.split('.').map(Number)
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

function isBlockedHost(hostname) {
  const h = String(hostname ?? '')
    .toLowerCase()
    .replace(/\.$/, '')
  if (!h || h === 'localhost' || h.endsWith('.localhost')) return true
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h
  const ver = isIP(bare)
  if (ver === 4) return isPrivateIpv4(bare)
  if (ver === 6) {
    if (
      bare === '::1' ||
      bare === '::' ||
      /^fe[89ab][0-9a-f]:/i.test(bare) ||
      /^f[cd][0-9a-f]{2}:/i.test(bare) ||
      /^ff[0-9a-f]{2}:/i.test(bare) ||
      /^64:ff9b:/i.test(bare) ||
      bare.startsWith('::ffff:0:')
    ) {
      return true
    }
    if (bare.startsWith('::ffff:')) {
      const tail = bare.slice(7)
      if (isIP(tail) === 4) return isPrivateIpv4(tail)
      const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i)
      if (hex) {
        const [hi, lo] = [parseInt(hex[1], 16), parseInt(hex[2], 16)]
        return isPrivateIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`)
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

/** Build request context from apiKey, cookie, and portalUrl. */
export function makeAuth({ apiKey, cookie, portalUrl }) {
  const cleanKey = String(apiKey ?? '').trim()
  const cleanCookie = String(cookie ?? '')
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/;+$/, ''))
    .filter(Boolean)
    .join('; ')
    .replace(/^cookie:\s*/i, '')
    .trim()
  const cleanPortal = String(portalUrl ?? '').trim()
  const missing = [!cleanKey && 'API key', !cleanCookie && 'cookie', !cleanPortal && 'portal URL'].filter(Boolean)
  if (missing.length)
    throw codedError(`Gemini Enterprise: set the ${missing.join(', ')} in ${SETTINGS}`, 'MISSING_CREDENTIAL')
  if (!isSafeExternalHttpsUrl(cleanPortal)) {
    throw codedError(`Gemini Enterprise: portal URL is not a valid HTTPS URL: ${cleanPortal}`, 'INVALID_CREDENTIAL')
  }
  const { origin, pathname } = new URL(cleanPortal)
  const configId = pathname.match(/\/cid\/([0-9a-fA-F-]{8,})/)?.[1]
  if (!configId)
    throw codedError(`Gemini Enterprise: portal URL has no /cid/<config id>: ${cleanPortal}`, 'INVALID_CREDENTIAL')
  const authUser = pathname.match(/\/u\/(\d+)\//)?.[1] ?? '0'
  return {
    base: API_BASE,
    origin,
    portal: cleanPortal,
    key: (cleanKey.match(API_KEY_RE)?.[0] ?? cleanKey).trim(),
    configId,
    cookie: cleanCookie,
    headers: { origin, referer: `${origin}/`, 'content-type': 'application/json', 'x-goog-authuser': authUser },
  }
}

const sha1 = (s) => createHash('sha1').update(s).digest('hex')

/** Google's first-party cookie auth header; valid as long as the SAPISID cookie is. */
export function sapisidHash(cookie, ts = Math.floor(Date.now() / 1000), origin = '') {
  const cookies = parseCookies(cookie)
  const sapisid = cookies.get('SAPISID') || cookies.get('__Secure-3PAPISID')
  if (!sapisid)
    throw codedError('cookie has no SAPISID / __Secure-3PAPISID; re-copy the request while signed in', 'AUTH')
  if (!origin) throw codedError('portal origin is required to compute SAPISIDHASH', 'INVALID_CREDENTIAL')
  const h = (v) => `${ts}_${sha1(`${ts} ${v} ${origin}`)}`
  return `SAPISIDHASH ${h(sapisid)} SAPISID1PHASH ${h(cookies.get('__Secure-1PAPISID') || sapisid)} SAPISID3PHASH ${h(cookies.get('__Secure-3PAPISID') || sapisid)}`
}

export function codeForStatus(status) {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 413) return 'INVALID_REQUEST'
  if (status === 404) return 'NOT_FOUND'
  if (status >= 500) return 'SERVER'
  return 'UPSTREAM'
}

/** Parse HTTP Retry-After (seconds or HTTP-date) into clamped integer ms in [0, maxMs], or undefined. */
export function parseRetryAfterMs(headerValue, nowMs = Date.now(), maxMs = 60_000) {
  if (headerValue == null) return undefined
  const raw = String(headerValue).trim()
  if (!raw || raw.length > 128) return undefined
  const cap = Number.isFinite(maxMs) && maxMs >= 0 ? Math.floor(maxMs) : 60_000
  if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw)
    if (!Number.isFinite(secs) || secs < 0) return undefined
    return Math.min(Math.round(secs * 1000), cap)
  }
  const ts = Date.parse(raw)
  if (!Number.isFinite(ts)) return undefined
  const delta = ts - nowMs
  if (!Number.isFinite(delta) || delta < 0) return undefined
  return Math.min(Math.round(delta), cap)
}

const authHeaders = (cap, extra) => ({
  ...cap.headers,
  cookie: cap.cookie,
  authorization: sapisidHash(cap.cookie, undefined, cap.origin),
  ...extra,
})

const widgetFetch = (cap, method, body, signal, fetchImpl, extraHeaders) =>
  fetchImpl(`${cap.base}${method}?key=${encodeURIComponent(cap.key)}`, {
    method: 'POST',
    headers: authHeaders(cap, extraHeaders),
    body: JSON.stringify({
      configId: cap.configId,
      additionalParams: { token: '-', origin: 'ORIGIN_UNSPECIFIED' },
      ...body,
    }),
    signal,
  })

/** Safe credential diagnostics: names, counts, and last 4 key chars, never values. */
export function credentialSummary(cap) {
  const cookies = parseCookies(cap.cookie)
  const missing = SESSION_COOKIES.filter((n) => !cookies.has(n))
  const keyOk = API_KEY_RE.test(cap.key) && cap.key.length === 39
  return {
    missing,
    keyOk,
    text:
      `key …${cap.key.slice(-4)} (${cap.key.length} chars${keyOk ? '' : ', not the AIza + 35 character shape'}), ` +
      `account /u/${cap.headers['x-goog-authuser']}/, config ${cap.configId}, ${cookies.size} cookies` +
      (missing.length ? `, missing ${missing.join(', ')}` : ''),
  }
}

function parseRetryDelayMs(delay, maxMs = 60_000) {
  const m = String(delay ?? '')
    .trim()
    .match(/^(\d+(?:\.\d+)?)s$/i)
  if (!m) return undefined
  const secs = Number(m[1])
  if (!Number.isFinite(secs) || secs < 0) return undefined
  return Math.min(Math.round(secs * 1000), maxMs)
}

function parseErrorJson(text) {
  try {
    const parsed = JSON.parse(String(text ?? '').replace(/^\)\]\}'\s*/, ''))
    const err = (Array.isArray(parsed) ? parsed[0] : parsed)?.error
    const details = Array.isArray(err?.details) ? err.details : []
    const reason = err?.reason ?? details.find((d) => d?.reason)?.reason
    const retryInfo = details.find((d) => typeof d?.retryDelay === 'string')
    const retryDelayMs = retryInfo ? parseRetryDelayMs(retryInfo.retryDelay) : undefined
    return { reason, said: err?.message, retryDelayMs }
  } catch {
    return {}
  }
}

/** Map Google API error responses to actionable hints with safe credential summary. */
export function explainError(status, text, cap) {
  const { reason, said, retryDelayMs } = parseErrorJson(text)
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
  } else if (status === 403 && !/RATE_LIMIT|QUOTA_EXCEEDED/i.test(reason ?? '')) {
    fix =
      'This Google account has no access to that config. Check the portal URL is the one you chat in (account /u/N/ and /cid/).'
  }
  return { reason, said, retryDelayMs, fix, auth: Boolean(fix), creds }
}

function classifyErrorCode(status, text, e) {
  if (/PROMPT_TOO_LARGE|FILE_SIZE_TOO_LARGE/.test(text)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (e.auth) return 'AUTH'
  if (status === 403 && /RATE_LIMIT|QUOTA_EXCEEDED/i.test(e.reason ?? '')) return 'RATE_LIMIT'
  return codeForStatus(status)
}

function parseJson(text, what) {
  try {
    return JSON.parse(String(text ?? '').replace(/^\)\]\}'\s*/, ''))
  } catch {
    throw codedError(`Gemini Enterprise ${what} returned invalid JSON: ${String(text).slice(0, 200)}`, 'UPSTREAM')
  }
}

async function okText(res, what, cap) {
  const text = await res.text()
  if (!res.ok) {
    const e = explainError(res.status, text, cap)
    const code = classifyErrorCode(res.status, text, e)
    const detail = e.fix
      ? `${e.fix} Google said: ${e.said ?? text.slice(0, 200)}${e.creds ? ` [${e.creds.text}]` : ''}`
      : text.slice(0, 500)
    const retryAfterMs = parseRetryAfterMs(res.headers?.get?.('retry-after')) ?? e.retryDelayMs
    throw codedError(`Gemini Enterprise ${what} HTTP ${res.status}${e.reason ? ` ${e.reason}` : ''}: ${detail}`, code, {
      status: res.status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    })
  }
  return text
}

/** Fetch portal HTML to discover available models and projectNumber for uploads. */
export async function fetchPortal(cap, signal, fetchImpl = fetch) {
  const url = `${cap.origin}/u/${cap.headers['x-goog-authuser'] ?? '0'}/home/cid/${cap.configId}`
  const res = await fetchImpl(url, {
    headers: { cookie: cap.cookie, 'user-agent': PORTAL_UA },
    redirect: 'manual',
    signal,
  })
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers?.get?.('location') ?? ''
    await res.body?.cancel?.().catch(() => {})
    if (/accounts\.google\.com/i.test(loc)) {
      throw codedError('Gemini Enterprise portal redirected to sign-in (cookie expired)', 'AUTH', { status: 401 })
    }
    throw codedError(`Gemini Enterprise portal returned unexpected redirect HTTP ${res.status}`, 'UPSTREAM', {
      status: res.status,
    })
  }
  const html = await okText(res, 'portal page', cap)
  return {
    models: parsePortalModels(html),
    projectNumber: html.match(/projectNumber\\*"\s*:\s*\\*"(\d+)/)?.[1],
  }
}

const safeHeaderFileName = (name) =>
  String(name || 'attachment')
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/[\r\n"\\]/g, '_')
    .trim() || 'attachment'

/** Resumable upload into a session; returns the fileId for streamAssist. */
export async function uploadFile(cap, projectNumber, session, { bytes, name, mimeType }, signal, fetchImpl = fetch) {
  const url = `${cap.base.replace('/v1alpha/', `/upload/v1alpha/projects/${projectNumber}/`)}${session}:uploadFile?key=${encodeURIComponent(cap.key)}`
  const start = await fetchImpl(url, {
    method: 'POST',
    headers: authHeaders(cap, {
      'x-goog-upload-protocol': 'resumable',
      'x-goog-upload-command': 'start',
      'x-goog-upload-header-content-length': String(bytes.length),
      'x-goog-upload-header-content-type': mimeType,
      'x-goog-upload-file-name': safeHeaderFileName(name),
    }),
    body: '{}',
    signal,
  })
  await okText(start, 'upload start', cap)
  const next = start.headers.get('x-goog-upload-url')
  if (!next) throw codedError('upload start returned no x-goog-upload-url', 'UPSTREAM')
  let uploadUrl
  try {
    uploadUrl = new URL(next)
  } catch {
    throw codedError('upload start returned an invalid x-goog-upload-url', 'UPSTREAM')
  }
  if (uploadUrl.protocol !== 'https:' || !isGoogleHost(uploadUrl.hostname)) {
    throw codedError(`upload start returned untrusted x-goog-upload-url origin: ${uploadUrl.origin}`, 'UPSTREAM')
  }
  const fin = await okText(
    await fetchImpl(uploadUrl.href, {
      method: 'POST',
      headers: authHeaders(cap, {
        'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
        'x-goog-upload-command': 'upload, finalize',
        'x-goog-upload-offset': '0',
      }),
      body: bytes,
      redirect: 'manual',
      signal,
    }),
    'upload finalize',
    cap
  )
  const fileId = parseJson(fin, 'upload finalize')?.fileId
  if (!fileId) throw codedError(`upload returned no fileId: ${fin.slice(0, 200)}`, 'UPSTREAM')
  return fileId
}

export function parsePortalModels(html) {
  const i = html.indexOf('resolvedModels')
  if (i < 0) return []
  const end = html.indexOf('}]', i)
  if (end < 0) return []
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
  const text = await okText(
    await widgetFetch(
      cap,
      'widgetCreateSession',
      { createSessionRequest: { session: { name: '-', displayName: '' } } },
      signal,
      fetchImpl
    ),
    'widgetCreateSession',
    cap
  )
  const name = parseJson(text, 'widgetCreateSession')?.session?.name
  if (!name) throw codedError(`widgetCreateSession returned no session name: ${text.slice(0, 300)}`, 'UPSTREAM')
  return name
}

/** Yields each widgetStreamAssist response chunk as it arrives. */
export async function* streamAssist(
  cap,
  { session, prompt, webSearch = false, timeZone, modelId, fileIds = [], onBytes },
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
    ...(modelId ? { assistGenerationConfig: { modelId } } : {}),
    ...(webSearch ? { toolsSpec: { webGroundingSpec: {} } } : {}),
  }
  const res = await widgetFetch(cap, 'widgetStreamAssist', { streamAssistRequest: req }, signal, fetchImpl, {
    connection: 'close',
  })
  if (!res.ok) await okText(res, 'widgetStreamAssist', cap)
  for await (const item of jsonArrayItems(res.body, onBytes)) yield parseJson(item, 'widgetStreamAssist')
}

/** Split a streamed top-level JSON array (optionally behind `)]}'`) into element strings as they complete. */
export async function* jsonArrayItems(body, onBytes) {
  const decoder = new TextDecoder()
  let buf = '',
    i = 0,
    depth = 0,
    inStr = false,
    esc = false,
    start = -1,
    opened = false,
    closed = false
  function* scan(text) {
    if (!text || closed) return
    buf += text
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
        } else if (opened && depth === 0) {
          closed = true
          buf = ''
          i = 0
          return
        }
      }
    }
    const keep = start >= 0 ? start : i
    buf = buf.slice(keep)
    i -= keep
    if (start >= 0) start = 0
  }
  for await (const part of body) {
    if (typeof onBytes === 'function') onBytes(part?.byteLength ?? part?.length ?? 0)
    yield* scan(decoder.decode(part, { stream: true }))
    if (closed) break
  }
  yield* scan(decoder.decode())
  if (start >= 0 || inStr || (opened && depth !== 0)) {
    throw codedError('widgetStreamAssist stream truncated mid-JSON', 'UPSTREAM')
  }
}

const PERMANENT_SKIP_RE = /SAFETY|POLICY|BLOCKED|PROHIBITED|RECITATION/i
const TRANSIENT_ANSWER_STATES = new Set([
  'IN_PROGRESS',
  'STREAMING',
  'PENDING',
  'STATE_UNSPECIFIED',
  'FAILED',
  'SKIPPED',
])

const newStage = (before, text) => before.slice(-64).trimEnd().endsWith('**') && /^\s*\*\*/.test(text)
const paragraphs = (s) => s.replace(/\r?\n/g, '\n\n').replace(/\n{3,}/g, '\n\n')
const sectionHeadings = (s) => s.replace(/\[\[section:([^\]]*)\]\]\s*/g, '\n\n**$1**\n')

function mdLink(title, uri) {
  const label = String(title ?? '')
    .replace(/[\\[\]\r\n]/g, ' ')
    .trim()
  const s = String(uri ?? '').trim()
  if (!/^https?:\/\//i.test(s)) return label
  const safeUri = s
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/"/g, '%22')
    .replace(/\s+/g, '%20')
  return `[${label}](${safeUri})`
}

/** Fold streamAssist chunks into live thinking trace and final normalised { text, thought, model }. */
export class AssistAccumulator {
  model
  #state
  #skipped
  #steps = new Set()
  #queries = new Set()
  #sources = new Set()
  #invocationNoted = false
  #parts = []
  #pending = ''
  #liveKind
  #liveTail = ''

  push(chunk) {
    if (chunk?.error) {
      const status = chunk.error.code ?? 0
      const raw = JSON.stringify({ error: chunk.error })
      const e = explainError(status, raw)
      const code = classifyErrorCode(status, raw, e)
      const detail = e.fix
        ? `${e.fix} Google said: ${e.said ?? raw.slice(0, 200)}`
        : JSON.stringify(chunk.error).slice(0, 500)
      throw codedError(`Gemini Enterprise error${e.reason ? ` ${e.reason}` : ''}: ${detail}`, code, {
        status,
        ...(e.retryDelayMs !== undefined ? { retryAfterMs: e.retryDelayMs } : {}),
      })
    }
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
    const emitGrounding = (line) => {
      this.#add('grounding', line)
      emit('grounding', line)
    }
    for (const r of sar.answer?.replies ?? []) {
      const call = r?.functionCall ?? r?.groundedContent?.content?.functionCall
      if (call) {
        const key = call.functionId || `${call.functionName || call.name}:${JSON.stringify(call.args ?? {})}`
        if (!this.#steps.has(key)) {
          this.#steps.add(key)
          if (this.#pending.trim()) emit('text', sectionHeadings(this.#pending.trim()).trimEnd())
          this.#pending = ''
          const line = stepLine(call)
          this.#add('step', line)
          emit('step', line)
        }
      }
      const gm = r?.groundedContent?.textGroundingMetadata ?? r?.groundedContent?.groundingMetadata
      if (gm) this.#ingestGrounding(gm, emitGrounding)
      const c = r?.groundedContent?.content ?? {}
      if (typeof c.text === 'string' && c.text) {
        if (c.thought) {
          const formatted = paragraphs(c.text)
          this.#add('thought', formatted)
          emit('thought', formatted)
        } else {
          this.#add('text', c.text)
          this.#pending += c.text
        }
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

  #ingestGrounding(gm, emitGrounding) {
    const newQueries = []
    for (const q of gm.webSearchQueries ?? []) {
      const t = typeof q === 'string' ? q.trim() : ''
      if (t && !this.#queries.has(t)) {
        this.#queries.add(t)
        newQueries.push(t)
      }
    }
    const snippetsByIdx = new Map()
    for (const seg of gm.segments ?? []) {
      const clean = (typeof seg?.text === 'string' ? seg.text : '')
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
    const addSource = (uri, title, domain, rawSnippet) => {
      if (typeof uri !== 'string' || !uri || this.#sources.has(uri)) return
      this.#sources.add(uri)
      newSources.push({
        title: title || domain || uri,
        uri,
        domain: domain || '',
        snippet: String(rawSnippet ?? '')
          .replace(/[\r\n]+/g, ' ')
          .trim()
          .slice(0, 280),
      })
    }
    for (const [i, ref] of (gm.references ?? []).entries()) {
      const meta = ref?.documentMetadata ?? ref?.chunkInfo?.documentMetadata
      const rawSnippet =
        (typeof ref?.content === 'string' && ref.content) ||
        (typeof ref?.chunkInfo?.content === 'string' && ref.chunkInfo.content) ||
        snippetsByIdx.get(i)?.join(' · ') ||
        ''
      addSource(meta?.uri || ref?.uri, meta?.title, meta?.domain || ref?.chunkMetadata?.domain, rawSnippet)
    }
    for (const ch of gm.groundingChunks ?? []) addSource(ch?.web?.uri, ch?.web?.title, '', '')
    if (newSources.length) {
      const domains = [...new Set(newSources.map((s) => s.domain.replace(/^www\./, '')).filter(Boolean))]
      const count = `${newSources.length} ${newSources.length === 1 ? 'source' : 'sources'}`
      const summary = newQueries.length
        ? newQueries.map((q) => `"${q}"`).join(', ')
        : domains.length
          ? `${count} (${domains.slice(0, 3).join(', ')}${domains.length > 3 ? `, +${domains.length - 3}` : ''})`
          : count
      const bullets = newSources.map((s) => {
        const safeSnippet = s.snippet.replace(/([![\]])/g, '\\$1')
        return safeSnippet ? `- ${mdLink(s.title, s.uri)} — ${safeSnippet}` : `- ${mdLink(s.title, s.uri)}`
      })
      emitGrounding(`Web search · ${summary}\n${bullets.join('\n')}`)
    } else if (newQueries.length) {
      emitGrounding(`Web search · ${newQueries.map((q) => `"${q}"`).join(', ')}`)
    }
  }

  #add(kind, text) {
    const last = this.#parts.at(-1)
    if (last?.kind === kind && kind !== 'step' && kind !== 'grounding')
      last.text += (kind === 'thought' && newStage(last.text, text) ? '\n\n' : '') + text
    else this.#parts.push({ kind, text })
  }

  result() {
    const lastStep = this.#parts.findLastIndex((p) => p.kind === 'step')
    const isAnswer = (p, i) => p.kind === 'text' && (i > lastStep || p.text.includes('<tool_call>'))
    let text = this.#parts
      .filter(isAnswer)
      .map((p) => p.text)
      .join('')
    let trace = this.#parts.filter((p, i) => !isAnswer(p, i))
    if (!text.trim()) {
      text = trace
        .filter((p) => p.kind === 'text')
        .map((p) => p.text)
        .join('\n\n')
      trace = trace.filter((p) => p.kind !== 'text')
    }
    text = text.replace(/\[\[section:[^\]]*\]\]\s*/g, '')
    if (!text && this.#state && this.#state !== 'SUCCEEDED') {
      const skippedText = Array.isArray(this.#skipped)
        ? this.#skipped.map((s) => (typeof s === 'string' ? s : JSON.stringify(s))).join(' ')
        : this.#skipped != null
          ? String(this.#skipped)
          : ''
      const isPermanentSkip = PERMANENT_SKIP_RE.test(skippedText)
      const code = !isPermanentSkip && TRANSIENT_ANSWER_STATES.has(this.#state) ? 'EMPTY_RESPONSE' : 'UPSTREAM'
      throw codedError(
        `Gemini Enterprise answer state ${this.#state}${this.#skipped ? ` (${JSON.stringify(this.#skipped).slice(0, 500)})` : ''}`,
        code,
        { answerState: this.#state }
      )
    }
    const thought = trace
      .map((p) => sectionHeadings(p.text.trim()))
      .filter(Boolean)
      .join('\n\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    return {
      text,
      thought,
      model: this.model,
    }
  }
}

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
          .map((u) =>
            mdLink(
              String(u ?? '')
                .trim()
                .slice(0, 80),
              u
            )
          )
          .join(' · ')}`
      : 'Web fetch · Google Browse'
  }
  const shown = Object.entries(args)
    .map(([k, v]) => `${k}=${(JSON.stringify(v) ?? 'undefined').slice(0, 80)}`)
    .join(', ')
  return `→ ${name}(${shown})`
}

/** Merge Set-Cookie headers onto an existing Cookie header string; returns { cookie, updated }. */
export function mergeSetCookies(cookie, setCookies) {
  const map = parseCookies(cookie)
  const updated = new Set()
  const now = Date.now()
  for (const sc of setCookies ?? []) {
    const [kv, ...attrs] = String(sc).split(';')
    const eq = kv.indexOf('=')
    if (eq <= 0) continue
    const name = kv.slice(0, eq).trim()
    const value = kv.slice(eq + 1).trim()
    if (!name || !value || name.startsWith('__Host-')) continue
    const expired = attrs.some((raw) => {
      const a = raw.trim()
      if (/^max-age\s*=\s*(?:0|-\d+)$/i.test(a)) return true
      const exp = a.match(/^expires\s*=\s*(.+)$/i)
      if (exp) {
        const ts = Date.parse(exp[1])
        if (Number.isFinite(ts) && ts <= now) return true
      }
      return false
    })
    if (expired) continue
    if (map.get(name) !== value) {
      map.set(name, value)
      updated.add(name)
    }
  }
  return { cookie: formatCookies(map), updated: [...updated] }
}

/** Refresh short-lived Google session cookies via accounts.google.com/RotateCookies. */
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
    throw codedError(`RotateCookies HTTP ${res.status}${detail ? `: ${detail}` : ''}`, codeForStatus(res.status), {
      status: res.status,
    })
  }
  const setCookies = res.headers.getSetCookie?.() ?? []
  await res.text().catch(() => {})
  if (!setCookies.length) return undefined
  const merged = mergeSetCookies(cookie, setCookies)
  return merged.updated.length ? merged : undefined
}
