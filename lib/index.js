// DSH cordis plugin: registers a native LlmAdapter that serves Gemini Enterprise
// through its browser widget API.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'

import z from '@deepseek-ai/schemastery'

import { refreshViaBrowser } from './browser-refresh.js'
import { LiveBrowserSession } from './live-browser.js'
import { detectRepetitionLoop, updateCallHistory } from './loop-guard.js'
import {
  COMPACT_PROMPT,
  buildToolSchemaMap,
  capPromptText,
  compactedPrompt,
  deltaPrompt,
  formatTools,
  fullPrompt,
  offloadedPrompt,
  parseReply,
  pruneOldToolResults,
  splitHistoryForBudget,
  systemText,
} from './protocol.js'
import { installGeminiEnterpriseRemote } from './remote.js'
import { scrubTraceSecrets, writeAnomalyTrace } from './trace.js'
import {
  AssistAccumulator,
  createSession,
  fetchPortal,
  makeAuth,
  rotateCookies,
  streamAssist,
  uploadFile,
} from './wire.js'

export const name = 'gemini-enterprise-web'
export const inject = ['llm']

const DEFAULTS = {
  apiKeyEnv: 'GEMINI_ENTERPRISE_WEB_API_KEY',
  cookieEnv: 'GEMINI_ENTERPRISE_WEB_COOKIE',
  portalUrl: '',
  webSearch: true,
  providerId: 'gemini-enterprise-web',
  timeZone: '',
  contextWindow: 1_048_576,
  compactThreshold: 0.3,
  maxQueryChars: 600_000,
  requestTimeoutMs: 300_000,
  idleTimeoutMs: 90_000,
  autoRotateMs: 1_500_000,
  browserRefresh: true,
  chromiumPath: '',
  traceMode: 'anomalies',
  traceMaxFiles: 50,
}

const TRACE_MODES = new Set(['off', 'anomalies', 'all'])

/**
 * Plugin settings. `.volatile()` fields are what the settings page (lib/client.js) edits live.
 * The two `credential-ref` fields hold only a credential *name*: the secret itself goes to DSH's
 * credential store (credentials-local: 0600 file, never shown back to the UI), not into cordis.patch.yml.
 */
export const Config = z.object({
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULTS.apiKeyEnv).volatile(),
  cookieEnv: z.string().role('credential-ref').default(DEFAULTS.cookieEnv).volatile(),
  portalUrl: z.string().default(DEFAULTS.portalUrl).volatile(),
  webSearch: z.boolean().default(DEFAULTS.webSearch).volatile(),
  compactThreshold: z.number().default(DEFAULTS.compactThreshold).volatile(),
  providerId: z.string().default(DEFAULTS.providerId),
  timeZone: z.string().default(DEFAULTS.timeZone),
  contextWindow: z.number().default(DEFAULTS.contextWindow),
  maxQueryChars: z.number().default(DEFAULTS.maxQueryChars),
  requestTimeoutMs: z.number().default(DEFAULTS.requestTimeoutMs),
  idleTimeoutMs: z.number().default(DEFAULTS.idleTimeoutMs),
  autoRotateMs: z.number().default(DEFAULTS.autoRotateMs),
  browserRefresh: z.boolean().default(DEFAULTS.browserRefresh),
  chromiumPath: z.string().default(DEFAULTS.chromiumPath),
  traceMode: z.union(['off', 'anomalies', 'all']).default(DEFAULTS.traceMode),
  traceMaxFiles: z.number().default(DEFAULTS.traceMaxFiles),
})

const MAX_SESSIONS = 200
const MAX_CONSECUTIVE_TIMEOUTS = 1
const OUR_CODES = new Set([
  'AUTH',
  'NOT_FOUND',
  'RATE_LIMIT',
  'INVALID_REQUEST',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'SERVER',
  'UPSTREAM',
  'EMPTY_RESPONSE',
  'CONTEXT_WINDOW_EXCEEDED',
])
const RETRY_POLICY = {
  mode: 'normal',
  maxRetries: 3,
  retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
  initialDelayMs: 1_000,
  maxDelayMs: 15_000,
  jitterRatio: 0.1,
}
const MODALITIES = ['text', 'image']
const WEB_SEARCH_NOTE =
  '(Built-in capability: native Google Search is enabled for this turn via your built-in google_search_tool. When you need live web information, you may use native Google Search directly.)'

// DSH stores attachments content-addressed (dsh-attachment-local): <DSH_HOME>/attachments/v1/objects/<sha[0:2]>/<sha>
const dshHome = () => process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
const pluginDir = (...parts) => join(dshHome(), 'gemini-enterprise-web', ...parts)

/** Image blocks the model should see (host-offloaded ones excluded), including inside tool results. */
function imageBlocks(messages) {
  const out = []
  const walk = (blocks) => {
    for (const b of Array.isArray(blocks) ? blocks : []) {
      if (b.type === 'image' && b.offloaded !== true) out.push(b)
      else if (b.type === 'tool-result') walk(b.content)
    }
  }
  for (const m of messages) walk(m.content)
  return out
}

const MAX_NATIVE_UPLOAD_BYTES = 32 * 1024 * 1024
const NATIVE_UPLOAD_MIME = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.rtf': 'application/rtf',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

// Matches DSH dsh-llm fileHandleText(): [File "<name>" (<bytes> bytes, sha256:<8hex>): verbatim read-only copy saved at "<path>". ...]
const FILE_HANDLE_RE = new RegExp(
  '\\[File "((?:\\\\.|[^"\\\\])*)" \\((\\d+) bytes, sha256:([0-9a-f]{8})\\): verbatim read-only copy saved at "((?:\\\\.|[^"\\\\])*)"\\.',
  'g'
)

const unquoteJson = (s) => {
  try {
    return JSON.parse(`"${s}"`)
  } catch {
    return s
  }
}

/**
 * Extract supported DSH file attachments from user messages (both native file blocks and
 * dsh-llm's projected fileHandleText handles), strictly restricted to <DSH_HOME>/attachments/v1/files/.
 */
export function fileBlocks(messages, attachmentsRoot = join(dshHome(), 'attachments', 'v1', 'files')) {
  const root = resolve(attachmentsRoot)
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  const seen = new Set()
  const out = []
  const add = (rawPath, displayName, mediaType) => {
    if (!rawPath) return
    const resolved = resolve(rawPath)
    if (!resolved.startsWith(prefix) || seen.has(resolved)) return
    const name = displayName || basename(resolved)
    const ext = extname(name || resolved).toLowerCase()
    const mimeType = mediaType || NATIVE_UPLOAD_MIME[ext]
    if (!mimeType) return
    seen.add(resolved)
    out.push({ path: resolved, name, mimeType })
  }
  for (const m of messages ?? []) {
    if (m?.role !== 'user') continue
    const blocks =
      typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : []
    for (const b of blocks) {
      if (b?.type === 'file' && b.attachment) {
        const sha = String(b.attachment.attachmentId ?? '').replace(/^sha256:/, '')
        const name = b.attachment.name
        if (/^[0-9a-f]{64}$/.test(sha) && name) {
          add(join(root, sha.slice(0, 2), sha, basename(name)), name, b.attachment.mediaType)
        }
      } else if (
        b?.type === 'text' &&
        typeof b.text === 'string' &&
        b.text.includes('verbatim read-only copy saved at')
      ) {
        FILE_HANDLE_RE.lastIndex = 0
        for (const match of b.text.matchAll(FILE_HANDLE_RE)) {
          add(unquoteJson(match[4]), unquoteJson(match[1]))
        }
      }
    }
  }
  return out
}

const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const durable = (messages) => messages.map((m) => [m.role, m.content, m.toolCallId])

/**
 * Index of the assistant message DSH stored for our last reply, found by its tool-call ids (ours, unique)
 * or, for a text-only reply, by its text; -1 when it is gone (edited, retried or branched history).
 * Earlier messages may be rewritten freely (compaction, image offloading): only this anchor must survive.
 */
function anchorIndex(messages, anchor) {
  if (!anchor || (!anchor.ids?.length && !anchor.text)) return -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'assistant') continue
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }]
    if (
      anchor.ids?.length
        ? blocks.some((b) => b.type === 'tool-call' && anchor.ids.includes(b.id))
        : blocks
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('')
            .trim() === anchor.text
    )
      return i
  }
  return -1
}

const IMAGE_TOKENS = 258 // Gemini standard image tile cost
const CODE_PUNCT = new Set('{}[]():;,"\'=<>/\\')

/**
 * Script-aware token estimator (widget API reports no usage):
 * non-ASCII/CJK ~0.65 tok/char, JSON/code punctuation ~0.5 tok/char, other ASCII ~0.25 tok/char, +258/image.
 */
export function estTokens(s, imageCount = 0) {
  const text = String(s ?? '')
  let units = 0 // measured in 1/20th of a token (non-ASCII=13, punct=10, ASCII=5)
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code > 0x7f) units += 13
    else if (CODE_PUNCT.has(text[i])) units += 10
    else units += 5
  }
  const imgs = Number.isFinite(imageCount) && imageCount > 0 ? Math.floor(imageCount) : 0
  return Math.ceil(units / 20) + imgs * IMAGE_TOKENS
}

/** Resolve hybrid compactThreshold: 0 disables, (0, 1] is a fraction of contextWindow, >1 is an exact token cap. */
export function resolveCompactThreshold(raw, contextWindow) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || String(raw).trim() === '') return 0
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  if (n <= 1) return Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow * n) : 0
  return Math.floor(n)
}
const scrubSecrets = (s) => scrubTraceSecrets(String(s ?? ''))

/** Volatile Config fields arrive as live references with .get(); ordinary ones as plain values. */
const read = (v) => (typeof v?.get === 'function' ? v.get() : v)

function resolveConfig(config = {}) {
  const rawTraceMode = read(config.traceMode) ?? DEFAULTS.traceMode
  const rawMaxFiles = Number(config.traceMaxFiles ?? DEFAULTS.traceMaxFiles)
  return {
    providerId: config.providerId || DEFAULTS.providerId,
    portalUrl: read(config.portalUrl) || DEFAULTS.portalUrl,
    webSearch: read(config.webSearch) ?? DEFAULTS.webSearch,
    timeZone: config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    contextWindow: config.contextWindow ?? DEFAULTS.contextWindow,
    compactThreshold: read(config.compactThreshold) ?? DEFAULTS.compactThreshold,
    maxQueryChars: config.maxQueryChars ?? DEFAULTS.maxQueryChars,
    requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    idleTimeoutMs: config.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
    autoRotateMs: config.autoRotateMs ?? DEFAULTS.autoRotateMs,
    browserRefresh: config.browserRefresh ?? DEFAULTS.browserRefresh,
    chromiumPath: config.chromiumPath || DEFAULTS.chromiumPath,
    browserCooldownMs: config.browserCooldownMs ?? 900_000,
    traceMode: TRACE_MODES.has(rawTraceMode) ? rawTraceMode : DEFAULTS.traceMode,
    traceMaxFiles:
      Number.isFinite(rawMaxFiles) && rawMaxFiles > 0 ? Math.min(Math.floor(rawMaxFiles), 500) : DEFAULTS.traceMaxFiles,
  }
}

function waitOrAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    promise.finally(done)
  })
}

function createStreamTelemetry(reusedSession) {
  return {
    startedAt: Date.now(),
    firstChunkAt: null,
    lastChunkAt: null,
    chunkCount: 0,
    thoughtChars: 0,
    answerChars: 0,
    lastAnswerState: null,
    reusedSession: Boolean(reusedSession),
    timeoutKind: null,
  }
}

function snapshotStreamTelemetry(t) {
  if (!t) return undefined
  const now = Date.now()
  return {
    elapsedMs: Math.max(0, now - t.startedAt),
    ttfbMs: t.firstChunkAt != null ? Math.max(0, t.firstChunkAt - t.startedAt) : null,
    chunkCount: t.chunkCount,
    lastChunkAgeMs: t.lastChunkAt != null ? Math.max(0, now - t.lastChunkAt) : null,
    thoughtChars: t.thoughtChars,
    answerChars: t.answerChars,
    ...(t.lastAnswerState ? { lastAnswerState: t.lastAnswerState } : {}),
    reusedSession: Boolean(t.reusedSession),
    ...(t.timeoutKind ? { timeoutKind: t.timeoutKind } : {}),
  }
}

export class GeminiEnterpriseAdapter {
  /** conversation key -> { session, anchor, fp, failed } for the last request into each Google session */
  #sessions = new Map()
  /** last good portal config: picker models + project number (for uploads) */
  #portal = { models: [{ id: 'auto', name: 'Auto' }], projectNumber: undefined }
  #rotating = null
  #browserFailUntil = 0
  #saveQueue = null
  /** sessionId -> queued workspace files from upload_to_gemini tool for the next stream() turn */
  #pendingUploads = new Map()
  /** active conversation keys currently in stream() or compactSession() */
  #busySessions = new Map()

  constructor(
    cfg,
    {
      loadAuth,
      saveCookie,
      readWebSearch,
      readCompactThreshold,
      browserRefreshImpl = refreshViaBrowser,
      isInteractiveBrowserRunning,
      profileDir,
      logger = console,
      fetchImpl = fetch,
      stateFile,
      traceDir,
    }
  ) {
    this.cfg = cfg
    this.loadAuth = loadAuth
    this.saveCookie = saveCookie
    this.readWebSearch = readWebSearch
    this.readCompactThreshold = readCompactThreshold
    this.browserRefreshImpl = browserRefreshImpl
    this.isInteractiveBrowserRunning = isInteractiveBrowserRunning
    this.profileDir = profileDir ?? pluginDir('chrome-profile')
    this.logger = logger
    this.fetchImpl = fetchImpl
    this.stateFile = stateFile
    this.traceDir = traceDir
    if (stateFile)
      try {
        for (const [k, v] of JSON.parse(readFileSync(stateFile, 'utf8'))) this.#sessions.set(k, v)
      } catch {}
  }

  /**
   * Rotate Google session cookies via fast HTTP RotateCookies first; if that fails with AUTH (or returns
   * nothing) and browserRefresh is enabled, fall back to on-demand headless Chromium.
   * Deduplicates concurrent calls; persists fresh cookies via saveCookie.
   */
  async rotateAuth(cap) {
    if (this.#rotating) return this.#rotating
    const run = (async () => {
      const cur = cap ?? (await this.loadAuth())
      // Use an independent timeout signal so one caller aborting does not cancel the shared refresh.
      const refreshSignal = AbortSignal.timeout(15_000)
      let httpErr
      try {
        const res = await rotateCookies(cur.cookie, refreshSignal, this.fetchImpl)
        if (res) {
          await this.saveCookie?.(res.cookie)
          this.logger.info?.(`gemini-enterprise-web: rotated cookies (${res.updated.join(', ')})`)
          return { ...cur, cookie: res.cookie }
        }
      } catch (err) {
        httpErr = err
      }
      if (this.cfg.browserRefresh && Date.now() >= this.#browserFailUntil && (!httpErr || httpErr.code === 'AUTH')) {
        if (this.isInteractiveBrowserRunning?.()) {
          this.logger.info?.('gemini-enterprise-web: skipping headless Chromium refresh while embedded browser is open')
        } else {
          try {
            const res = await this.browserRefreshImpl({
              portalUrl: cur.portal || this.cfg.portalUrl,
              cookie: cur.cookie,
              chromiumPath: this.cfg.chromiumPath,
              profileDir: this.profileDir,
            })
            if (res?.updated?.length) {
              await this.saveCookie?.(res.cookie)
              this.logger.info?.(
                `gemini-enterprise-web: refreshed cookies via headless Chromium (${res.updated.join(', ')})`
              )
              return { ...cur, cookie: res.cookie }
            }
          } catch (bErr) {
            this.#browserFailUntil = Date.now() + this.cfg.browserCooldownMs
            if (bErr?.code !== 'NO_CHROMIUM') {
              this.logger.warn?.(
                `gemini-enterprise-web: headless Chromium refresh failed (${scrubSecrets(bErr.message)}); cooling down ${Math.round(this.cfg.browserCooldownMs / 60_000)}m`
              )
            }
          }
        }
      }
      if (httpErr) throw httpErr
      return undefined
    })()
    this.#rotating = run
    try {
      return await run
    } finally {
      if (this.#rotating === run) this.#rotating = null
    }
  }

  async *#withAuthRetry(cap, fn, canRetry = () => true) {
    try {
      const out = fn(cap)
      return out?.[Symbol.asyncIterator] ? yield* out : await out
    } catch (err) {
      if (err?.code !== 'AUTH' || !canRetry()) throw err
      const latest = await this.loadAuth().catch(() => undefined)
      if (latest && (latest.cookie !== cap.cookie || latest.key !== cap.key)) {
        try {
          const out = fn(latest)
          return out?.[Symbol.asyncIterator] ? yield* out : await out
        } catch (err2) {
          if (err2?.code !== 'AUTH' || !canRetry()) throw err2
          err = err2
        }
      }
      const fresh = await this.rotateAuth(latest ?? cap).catch((e) => {
        this.logger.warn?.(`gemini-enterprise-web: cookie rotation failed (${scrubSecrets(e.message)})`)
        return undefined
      })
      if (!fresh) throw err
      const out = fn(fresh)
      return out?.[Symbol.asyncIterator] ? yield* out : await out
    }
  }

  async #retryAuth(cap, fn) {
    const gen = this.#withAuthRetry(cap, fn)
    for (;;) {
      const step = await gen.next()
      if (step.done) return step.value
    }
  }

  #remember(key, entry) {
    this.#sessions.delete(key) // re-insert at the end: the size cap evicts the least recently used
    if (entry) this.#sessions.set(key, entry)
    if (this.#sessions.size > MAX_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value)
    if (!this.stateFile) return
    this.#saveQueue = (this.#saveQueue ?? Promise.resolve()).then(async () => {
      const tmp = `${this.stateFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      try {
        const dir = dirname(this.stateFile)
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await chmod(dir, 0o700).catch(() => {})
        await writeFile(tmp, JSON.stringify([...this.#sessions]), { mode: 0o600 })
        await rename(tmp, this.stateFile)
      } catch (err) {
        await unlink(tmp).catch(() => {})
        this.logger.warn?.(`gemini-enterprise-web: could not save session map: ${err.message}`)
      }
    })
  }

  providerInfo(provider) {
    return { id: provider, name: 'Gemini Enterprise Web' }
  }
  providerRetryPolicy() {
    return RETRY_POLICY
  }
  imageRequestTarget(_p, _m, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /** The tenant's picker models, read from the portal page; 'auto' = Google picks. */
  async listModels(provider) {
    try {
      const cap = await this.loadAuth()
      const sig = AbortSignal.timeout(30_000)
      await this.#retryAuth(cap, (c) => this.#refreshPortal(c, sig))
    } catch (err) {
      this.logger.warn?.(`gemini-enterprise-web: model list unavailable (${err.message}); keeping the previous list`)
    }
    return this.#portal.models.map((m) => ({ provider, ...m, inputModalities: MODALITIES }))
  }

  async #refreshPortal(cap, signal) {
    const p = await fetchPortal(cap, signal, this.fetchImpl)
    this.#portal = {
      models: p.models.length ? p.models : this.#portal.models,
      projectNumber: p.projectNumber ?? this.#portal.projectNumber,
    }
  }

  /** Queue a validated local/workspace file for native upload on the next stream() turn of a session. */
  queueFileUpload(sessionId, entry) {
    const key = sessionId || '__default__'
    const list = this.#pendingUploads.get(key) ?? []
    if (!list.some((f) => f.path === entry.path)) list.push(entry)
    this.#pendingUploads.set(key, list)
  }

  /** Drain queued workspace files for a session (or '__default__' only when sessionId is absent). */
  #takePendingUploads(sessionId) {
    const key = sessionId || '__default__'
    const list = this.#pendingUploads.get(key)
    if (!list?.length) return []
    this.#pendingUploads.delete(key)
    return [...list]
  }

  /** Upload images, DSH user file attachments, and queued workspace files to the Google session. */
  async #uploadAttachments(cap, session, messages, signal, queuedFiles = []) {
    const images = imageBlocks(messages)
    const files = fileBlocks(messages)
    if (!images.length && !files.length && !queuedFiles.length) return { fileIds: [], uploadedFiles: [] }
    if (!this.#portal.projectNumber) await this.#refreshPortal(cap, signal)
    if (!this.#portal.projectNumber)
      throw Object.assign(new Error('portal page has no projectNumber; cannot upload attachments'), {
        code: 'UPSTREAM',
      })
    const fileIds = []
    for (const b of images) {
      const sha = String(b.attachment?.attachmentId ?? '').replace(/^sha256:/, '')
      const mimeType = b.attachment?.mediaType || 'image/png'
      let bytes
      try {
        if (!/^[0-9a-f]{64}$/.test(sha))
          throw new Error(`bad attachment id ${JSON.stringify(b.attachment?.attachmentId)}`)
        bytes = await readFile(join(dshHome(), 'attachments', 'v1', 'objects', sha.slice(0, 2), sha))
      } catch (err) {
        this.logger.warn?.(`gemini-enterprise-web: image skipped: ${err.message}`)
        continue
      }
      fileIds.push(
        await uploadFile(
          cap,
          this.#portal.projectNumber,
          session,
          { bytes, name: `image-${sha.slice(0, 8)}.${mimeType.split('/')[1] ?? 'png'}`, mimeType },
          signal,
          this.fetchImpl
        )
      )
    }
    const uploadedFiles = []
    let realRootPrefix = ''
    if (files.length) {
      try {
        const rr = await realpath(join(dshHome(), 'attachments', 'v1', 'files'))
        realRootPrefix = rr.endsWith(sep) ? rr : `${rr}${sep}`
      } catch {
        realRootPrefix = ''
      }
    }
    for (const f of files) {
      try {
        if (!realRootPrefix) continue
        const realPath = await realpath(f.path)
        if (!realPath.startsWith(realRootPrefix)) {
          this.logger.warn?.(`gemini-enterprise-web: file skipped (symlink outside attachments root): ${f.name}`)
          continue
        }
        const info = await stat(realPath)
        if (!info.isFile() || info.size <= 0 || info.size > MAX_NATIVE_UPLOAD_BYTES) {
          this.logger.warn?.(`gemini-enterprise-web: file skipped (${info.size} bytes): ${f.name}`)
          continue
        }
        const bytes = await readFile(realPath)
        fileIds.push(
          await uploadFile(
            cap,
            this.#portal.projectNumber,
            session,
            { bytes, name: f.name, mimeType: f.mimeType },
            signal,
            this.fetchImpl
          )
        )
        uploadedFiles.push(f.name)
      } catch (err) {
        if (err?.code === 'AUTH' || err?.code === 'NOT_FOUND' || signal?.aborted) throw err
        this.logger.warn?.(`gemini-enterprise-web: file upload skipped (${f.name}): ${err.message}`)
      }
    }
    for (const f of queuedFiles) {
      try {
        const info = await stat(f.path)
        if (!info.isFile() || info.size <= 0 || info.size > MAX_NATIVE_UPLOAD_BYTES) {
          this.logger.warn?.(`gemini-enterprise-web: queued file skipped (${info.size} bytes): ${f.name}`)
          continue
        }
        const bytes = await readFile(f.path)
        fileIds.push(
          await uploadFile(
            cap,
            this.#portal.projectNumber,
            session,
            { bytes, name: f.name, mimeType: f.mimeType },
            signal,
            this.fetchImpl
          )
        )
        uploadedFiles.push(f.name)
      } catch (err) {
        if (err?.code === 'AUTH' || err?.code === 'NOT_FOUND' || signal?.aborted) throw err
        this.logger.warn?.(`gemini-enterprise-web: queued file upload skipped (${f.name}): ${err.message}`)
      }
    }
    return { fileIds, uploadedFiles }
  }

  resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: this.#portal.models.find((m) => m.id === model)?.name ?? model,
      inputModalities: MODALITIES,
      context: { contextWindow: this.cfg.contextWindow },
      defaultMaxTokens: 65_536,
    }
  }

  async prepareCall(provider, model) {
    return { model: this.resolveModel(provider, model), stream: (options) => this.stream(options) }
  }

  /**
   * Reuse the Google session when the history still holds our last reply: only what came after it is sent.
   * Keyed by the DSH session (titles and summaries get keys of their own, so they never replace the chat's).
   * Changed instructions or tools go into the same Google chat as an update rather than starting a new one.
   */
  #plan(messages, tools, options) {
    const system = systemText(messages, options.system)
    const serializedTools = tools?.length ? formatTools(tools) : ''
    const fp = { system: hash(system).slice(0, 16), tools: hash(serializedTools).slice(0, 16) }
    const firstUser = messages.findIndex((m) => m.role === 'user')
    const key =
      options.sessionId && !options.purpose
        ? `dsh:${options.sessionId}`
        : hash([options.purpose ?? '', durable(messages.slice(0, firstUser + 1))])
    let fullCache
    const getFull = () => (fullCache ??= fullPrompt(messages, tools, options.system))
    const prev = this.#sessions.get(key)
    const at = anchorIndex(messages, prev?.anchor)
    if (prev && at >= 0 && at < messages.length - 1) {
      const sent = messages.slice(at + 1)
      if (prev.pendingSummary) {
        const hasToolResults = sent.some(
          (m) => m.role === 'tool' || (Array.isArray(m.content) && m.content.some((b) => b.type === 'tool-result'))
        )
        const recent = hasToolResults ? messages.slice(at) : sent
        const prompt = compactedPrompt(prev.pendingSummary, recent, messages, tools, options.system)
        const inputTokens = estTokens(prompt, imageBlocks(recent).length)
        const fromTokens = prev.compactedFromTokens ?? prev.inputTokens ?? inputTokens
        const rawLimit = this.readCompactThreshold ? this.readCompactThreshold() : this.cfg.compactThreshold
        const compactAt = resolveCompactThreshold(rawLimit ?? DEFAULTS.compactThreshold, this.cfg.contextWindow)
        const nextCompactFloor =
          compactAt > 0 && inputTokens >= compactAt
            ? inputTokens + Math.max(10_000, Math.floor(compactAt * 0.25))
            : undefined
        return {
          key,
          prev,
          at,
          session: undefined,
          sent: recent,
          prompt,
          getFull,
          inputTokens,
          fp,
          compactAt,
          nextCompactFloor,
          shouldCompact: false,
          compacted: true,
          compactedPrefix: `Compacted session (~${Math.round(fromTokens / 1000)}k → ~${Math.max(1, Math.round(inputTokens / 1000))}k tokens) into a fresh Google session.\n\n`,
        }
      }
      const notes = []
      if (prev.failed) notes.push('(My previous message may not have reached you, so here it is again.)')
      if (prev.remindClose) notes.push('(Reminder: always close every <tool_call> block with </tool_call>.)')
      if (prev.unknownToolNote) notes.push(prev.unknownToolNote)
      if (prev.loopNote) notes.push(prev.loopNote)
      if (prev.fp?.system !== fp.system && system)
        notes.push(`# My harness instructions (updated: these replace the earlier ones)\n${system}`)
      if (prev.fp?.tools !== fp.tools && serializedTools)
        notes.push(`## My tools changed. Current list (replaces the earlier one)\n${serializedTools}`)
      const prompt = deltaPrompt(sent, messages, tools, notes)
      // Google keeps the earlier turns in context: accumulate inputTokens without rebuilding fullPrompt every turn.
      const inputTokens =
        typeof prev.inputTokens === 'number'
          ? prev.inputTokens + estTokens(prompt, imageBlocks(sent).length)
          : estTokens(getFull(), imageBlocks(messages).length)
      const rawLimit = this.readCompactThreshold ? this.readCompactThreshold() : this.cfg.compactThreshold
      const compactAt = resolveCompactThreshold(rawLimit ?? DEFAULTS.compactThreshold, this.cfg.contextWindow)
      return {
        key,
        prev,
        at,
        session: prev.session,
        sent,
        prompt,
        getFull,
        inputTokens,
        fp,
        compactAt,
        shouldCompact: false,
      }
    }
    if (prev)
      this.logger.warn?.(
        `gemini-enterprise-web: new Google session for ${key}: our last reply is no longer in the history (edited, retried or branched)`
      )
    const prompt = getFull()
    return {
      key,
      prev,
      at: -1,
      session: undefined,
      sent: messages,
      prompt,
      getFull,
      inputTokens: estTokens(prompt, imageBlocks(messages).length),
      fp,
      shouldCompact: false,
    }
  }

  async #recordTrace(entry) {
    const mode = this.cfg.traceMode ?? DEFAULTS.traceMode
    if (!this.traceDir || mode === 'off') return
    if (mode === 'anomalies' && !entry.anomaly) return
    await writeAnomalyTrace({
      dir: this.traceDir,
      maxFiles: this.cfg.traceMaxFiles ?? DEFAULTS.traceMaxFiles,
      logger: this.logger,
      ...entry,
    })
  }

  async *stream(options) {
    const { messages, tools, signal } = options
    const compactKey = options.sessionId && !options.purpose ? `dsh:${options.sessionId}` : null
    let busy
    while (compactKey && (busy = this.#busySessions.get(compactKey))?.kind === 'compact') {
      await waitOrAbort(busy.promise, signal)
      if (signal?.aborted) {
        yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
        return
      }
    }
    const plan = this.#plan(messages, tools, options)
    const queuedFiles = options.purpose ? [] : this.#takePendingUploads(options.sessionId)
    const known = new Set((tools ?? []).map((t) => t.name))
    const toolSchemas = buildToolSchemaMap(tools)
    const live = { open: false, prefix: plan.compactedPrefix || '' } // whether the reasoning block was opened and fed live
    let reply
    let parsed
    let session
    let telemetry = null
    let attempt = plan
    let notFoundFallback = false
    let sessionMutated = false
    let overflowRecovered = false
    let nextCompactFloor = plan.nextCompactFloor
    const maxQueryChars = Number(this.cfg.maxQueryChars) > 0 ? Number(this.cfg.maxQueryChars) : DEFAULTS.maxQueryChars
    if (!options.purpose) {
      const cur = this.#busySessions.get(plan.key)
      this.#busySessions.set(plan.key, { kind: 'stream', count: cur?.kind === 'stream' ? cur.count + 1 : 1 })
    }
    try {
      const cap = await this.loadAuth()
      const sig = AbortSignal.any([
        signal ?? new AbortController().signal,
        AbortSignal.timeout(this.cfg.requestTimeoutMs),
      ])
      const self = this
      reply = yield* this.#withAuthRetry(
        cap,
        async function* (c) {
          attempt = plan
          live.prefix = plan.compactedPrefix || ''
          overflowRecovered = false
          notFoundFallback = false
          sessionMutated = false
          nextCompactFloor = plan.nextCompactFloor
          for (;;) {
            try {
              if (attempt.shouldCompact && attempt.session) {
                const prevTokens = attempt.inputTokens
                const summary = await self.#summarizeSession(c, attempt.session, sig, options.model)
                sessionMutated = true
                if (summary) {
                  const hasToolResults = attempt.sent.some(
                    (m) =>
                      m.role === 'tool' || (Array.isArray(m.content) && m.content.some((b) => b.type === 'tool-result'))
                  )
                  const recent = hasToolResults && attempt.at >= 0 ? messages.slice(attempt.at) : attempt.sent
                  const freshPrompt = compactedPrompt(summary, recent, messages, tools, options.system)
                  const nextTokens = estTokens(freshPrompt, imageBlocks(recent).length)
                  if (plan.compactAt > 0 && nextTokens >= plan.compactAt) {
                    nextCompactFloor = nextTokens + Math.max(10_000, Math.floor(plan.compactAt * 0.25))
                  }
                  attempt = {
                    ...attempt,
                    session: undefined,
                    shouldCompact: false,
                    compacted: true,
                    sent: recent,
                    prompt: freshPrompt,
                    inputTokens: nextTokens,
                  }
                  live.prefix = `Auto-compacted session (~${Math.round(prevTokens / 1000)}k → ~${Math.max(1, Math.round(nextTokens / 1000))}k tokens) into a fresh Google session.\n\n`
                  self.logger.info?.(
                    `gemini-enterprise-web: auto-compacted ${plan.key} (~${prevTokens} -> ~${nextTokens} tokens)`
                  )
                } else {
                  const full = plan.getFull()
                  attempt = {
                    ...attempt,
                    session: undefined,
                    shouldCompact: false,
                    sent: messages,
                    prompt: full,
                    inputTokens: estTokens(full, imageBlocks(messages).length),
                  }
                }
              }
              // Pre-flight guard: keep single-request query text under maxQueryChars to avoid HTTP 400 PROMPT_TOO_LARGE.
              if (attempt.prompt.length > maxQueryChars) {
                if (attempt.session && !sessionMutated) {
                  attempt = { ...attempt, shouldCompact: true }
                  continue
                }
                session = attempt.session ?? (await createSession(c, sig, self.fetchImpl))
                const fitted = await self.#fitPromptForQuery(
                  c,
                  session,
                  attempt,
                  messages,
                  tools,
                  options,
                  maxQueryChars,
                  sig
                )
                attempt = { ...attempt, ...fitted }
                if (fitted.notice) live.prefix = `${fitted.notice}\n\n${live.prefix}`
                const uploaded = await self.#uploadAttachments(c, session, attempt.sent, sig, queuedFiles)
                const fileIds = [...fitted.extraFileIds, ...uploaded.fileIds]
                telemetry = createStreamTelemetry(Boolean(attempt.session))
                return yield* self.#ask(
                  c,
                  session,
                  attempt.prompt,
                  fileIds,
                  sig,
                  options.model,
                  live,
                  uploaded.uploadedFiles,
                  telemetry
                )
              }
              session = attempt.session ?? (await createSession(c, sig, self.fetchImpl))
              const uploaded = await self.#uploadAttachments(c, session, attempt.sent, sig, queuedFiles)
              telemetry = createStreamTelemetry(Boolean(attempt.session))
              return yield* self.#ask(
                c,
                session,
                attempt.prompt,
                uploaded.fileIds,
                sig,
                options.model,
                live,
                uploaded.uploadedFiles,
                telemetry
              )
            } catch (err) {
              // A reused session deleted in the portal (or expired) answers 404: replay into a fresh one.
              if (attempt.session && !live.open && err?.code === 'NOT_FOUND') {
                self.logger.warn?.('gemini-enterprise-web: Google session no longer exists, starting a fresh one')
                notFoundFallback = true
                const full = plan.getFull()
                attempt = {
                  ...plan,
                  session: undefined,
                  shouldCompact: false,
                  sent: messages,
                  prompt: full,
                  inputTokens: estTokens(full, imageBlocks(messages).length),
                }
                continue
              }
              // Recover once from HTTP 400 PROMPT_TOO_LARGE / FILE_SIZE_TOO_LARGE in a fresh session.
              if (!live.open && err?.code === 'CONTEXT_WINDOW_EXCEEDED' && !overflowRecovered) {
                overflowRecovered = true
                const fileTooLarge = /FILE_SIZE_TOO_LARGE/.test(err?.message ?? '')
                const baseAttempt = attempt.compacted
                  ? { ...attempt, session: undefined }
                  : { ...attempt, session: undefined, sent: messages, prompt: plan.getFull() }
                const reducedCap = attempt.session
                  ? maxQueryChars
                  : Math.max(16_000, Math.min(maxQueryChars, Math.floor(attempt.prompt.length * 0.5)))
                self.logger.warn?.(
                  `gemini-enterprise-web: ${fileTooLarge ? 'FILE_SIZE_TOO_LARGE' : 'PROMPT_TOO_LARGE'} (${attempt.prompt.length} chars); retrying in a fresh Google session capped at ${reducedCap} chars${fileTooLarge ? ' (inline trim)' : ''}`
                )
                const freshSession = await createSession(c, sig, self.fetchImpl)
                const fitted = await self.#fitPromptForQuery(
                  c,
                  freshSession,
                  baseAttempt,
                  messages,
                  tools,
                  options,
                  reducedCap,
                  sig,
                  { skipFileOffload: fileTooLarge }
                )
                session = freshSession
                attempt = { ...plan, ...fitted, session: freshSession, shouldCompact: false }
                if (fitted.notice) live.prefix = `${fitted.notice}\n\n${live.prefix}`
                const uploaded = await self.#uploadAttachments(c, freshSession, attempt.sent, sig, queuedFiles)
                const fileIds = [...fitted.extraFileIds, ...uploaded.fileIds]
                telemetry = createStreamTelemetry(false)
                return yield* self.#ask(
                  c,
                  freshSession,
                  attempt.prompt,
                  fileIds,
                  sig,
                  options.model,
                  live,
                  uploaded.uploadedFiles,
                  telemetry
                )
              }
              throw err
            }
          }
        },
        () => !live.open
      )
      parsed = parseReply(reply.text, known, toolSchemas)
      if (!parsed.text && !parsed.calls.length)
        throw Object.assign(new Error('Gemini Enterprise returned an empty answer'), { code: 'EMPTY_RESPONSE' })
      const nextCallHistory = updateCallHistory(plan.prev?.callHistory, parsed.calls)
      const loop = detectRepetitionLoop(nextCallHistory)
      const anomalyReasons = []
      if (parsed.truncated) anomalyReasons.push('truncated')
      if (parsed.repaired) anomalyReasons.push('repaired')
      if (known.size && parsed.unclosed) anomalyReasons.push('unclosed')
      if (known.size && parsed.unknownTools?.length) anomalyReasons.push('unknown-tool')
      if (loop.detected) anomalyReasons.push(`loop-${loop.kind}`)
      if (anomalyReasons.length || this.cfg.traceMode === 'all') {
        await this.#recordTrace({
          anomaly: anomalyReasons.length > 0,
          sessionKey: plan.key,
          reason: anomalyReasons.join('+') || 'turn',
          model: options.model,
          prompt: attempt.prompt,
          reply,
          parsed,
          telemetry: snapshotStreamTelemetry(telemetry),
        })
      }
      if (parsed.truncated) {
        // Google's server-side session holds the hallucinated <tool_result>s; drop it so the next turn starts clean.
        this.logger.warn?.(
          `gemini-enterprise-web: truncated simulated turn continuation for ${plan.key}; resetting Google session on next turn`
        )
        if (!options.purpose) this.#remember(plan.key, undefined)
      } else {
        const remindClose = Boolean(parsed.repaired || (known.size && parsed.unclosed))
        const unknownToolNote =
          known.size && parsed.unknownTools?.length
            ? `Note: unknown tool name(s) ${parsed.unknownTools.join(', ')} were ignored. Use only exact tool names from your tool list: ${[...known].join(', ')}.`
            : undefined
        if (unknownToolNote) {
          this.logger.warn?.(
            `gemini-enterprise-web: unknown tool call(s) (${parsed.unknownTools.join(', ')}) for ${plan.key}; reminding exact tool names`
          )
        }
        if (loop.detected) {
          this.logger.warn?.(
            `gemini-enterprise-web: repetition loop (${loop.kind}) detected for ${plan.key}; injecting loop-breaker note`
          )
        }
        const compactFloor =
          nextCompactFloor ?? (plan.session && !attempt.compacted ? plan.prev?.compactFloor : undefined)
        const totalInputTokens = attempt.inputTokens + estTokens(reply.text) + estTokens(reply.thought)
        if (!options.purpose) {
          let pendingSummary
          let compactedFromTokens
          // Never auto-compact mid-run (tool-calling turns); only compact right after a final assistant reply.
          if (!parsed.calls.length && session && !sig.aborted) {
            const rawLimit = this.readCompactThreshold ? this.readCompactThreshold() : this.cfg.compactThreshold
            const compactAt = resolveCompactThreshold(rawLimit ?? DEFAULTS.compactThreshold, this.cfg.contextWindow)
            const effectiveCompactAt = Math.max(compactAt, compactFloor ?? 0)
            if (compactAt > 0 && totalInputTokens >= effectiveCompactAt) {
              try {
                const summary = await this.#retryAuth(cap, (c) =>
                  this.#summarizeSession(c, session, sig, options.model)
                )
                if (summary) {
                  pendingSummary = summary
                  compactedFromTokens = totalInputTokens
                  this.logger.info?.(
                    `gemini-enterprise-web: auto-compacted ${plan.key} after run (~${totalInputTokens} tokens); next turn will start in a fresh Google session`
                  )
                }
              } catch (compactErr) {
                this.logger.warn?.(
                  `gemini-enterprise-web: post-run auto-compaction failed for ${plan.key}: ${scrubSecrets(compactErr?.message ?? compactErr)}`
                )
              }
            }
          }
          const lastSummary = pendingSummary ?? plan.prev?.pendingSummary ?? plan.prev?.lastSummary
          this.#remember(plan.key, {
            session,
            anchor: { ids: parsed.calls.map((c) => c.id), text: parsed.text.trim() },
            fp: plan.fp,
            model: options.model,
            inputTokens: totalInputTokens,
            ...(pendingSummary ? { pendingSummary, compactedFromTokens } : {}),
            ...(lastSummary ? { lastSummary } : {}),
            ...(nextCallHistory.length ? { callHistory: nextCallHistory } : {}),
            ...(loop.detected ? { loopNote: loop.note } : {}),
            ...(unknownToolNote ? { unknownToolNote } : {}),
            ...(compactFloor ? { compactFloor } : {}),
            ...(remindClose ? { remindClose: true } : {}),
          })
        }
      }
    } catch (err) {
      if (!live.open && queuedFiles.length) {
        for (const f of queuedFiles) this.queueFileUpload(options.sessionId, f)
      }
      const isTimeout = !signal?.aborted && (err?.name === 'TimeoutError' || err?.code === 'TIMEOUT')
      const prevTimeouts = Number(plan.prev?.consecutiveTimeouts) || 0
      const nextTimeouts = isTimeout ? prevTimeouts + 1 : 0
      const rotatedOnTimeout = isTimeout && nextTimeouts >= MAX_CONSECUTIVE_TIMEOUTS
      // A failed turn (expired cookie, Stop, single timeout) keeps the Google session. Drop it on 404 fallback,
      // overflow, repeated consecutive timeouts on the same session, or if compaction mutated the old session.
      const dropSession =
        notFoundFallback || sessionMutated || err?.code === 'CONTEXT_WINDOW_EXCEEDED' || rotatedOnTimeout
      if (plan.session && plan.prev) {
        if (dropSession) {
          if (rotatedOnTimeout) {
            this.logger.warn?.(
              `gemini-enterprise-web: rotating Google session for ${plan.key} after ${nextTimeouts} consecutive timeouts`
            )
          }
          this.#remember(plan.key, undefined)
        } else {
          this.#remember(plan.key, {
            ...plan.prev,
            failed: true,
            ...(nextTimeouts > 0 ? { consecutiveTimeouts: nextTimeouts } : {}),
          })
        }
      }
      if (live.open) yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: live.prefix } }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
      if (signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      } else {
        const code = isTimeout ? 'TIMEOUT' : OUR_CODES.has(err?.code) ? err.code : 'TRANSPORT'
        if (isTimeout && telemetry && !telemetry.timeoutKind) telemetry.timeoutKind = 'request'
        const telemetrySnap = snapshotStreamTelemetry(telemetry)
        const message = scrubSecrets(err?.message ?? err)
        await this.#recordTrace({
          anomaly: true,
          sessionKey: plan.key,
          reason: `error-${code.toLowerCase()}`,
          model: options.model,
          prompt: attempt.prompt,
          reply,
          telemetry: telemetrySnap,
          error: { code, message, status: err?.status, retryAfterMs: err?.retryAfterMs },
        })
        const telemetryDetail =
          code === 'TIMEOUT' && telemetrySnap
            ? ` [${telemetrySnap.timeoutKind ?? 'request'} elapsed=${telemetrySnap.elapsedMs}ms ttfb=${telemetrySnap.ttfbMs ?? 'none'}ms chunks=${telemetrySnap.chunkCount} lastChunkAge=${telemetrySnap.lastChunkAgeMs ?? 'none'}ms state=${telemetrySnap.lastAnswerState ?? 'none'} reused=${telemetrySnap.reusedSession}]`
            : ''
        this.logger.warn?.(`gemini-enterprise-web: ${code}: ${message}${telemetryDetail}`)
        const failure = {
          message,
          code,
          ...(err?.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
        }
        yield { type: 'finish', reason: { kind: 'error', failure } }
      }
      return
    } finally {
      if (!options.purpose) {
        const cur = this.#busySessions.get(plan.key)
        if (cur?.kind === 'stream') {
          if (cur.count > 1) cur.count -= 1
          else this.#busySessions.delete(plan.key)
        }
      }
    }

    yield* replyChunks(reply, known, attempt.inputTokens, live, parsed)
  }

  /** Manually summarize a DSH session's active Google session right now so the next turn starts fresh. */
  async compactSession(sessionId) {
    const sid = String(sessionId ?? '').trim()
    if (!sid) return { ok: false, code: 'NO_SESSION', message: 'Missing session id.' }
    const key = `dsh:${sid}`
    if (this.#busySessions.has(key)) {
      return { ok: false, code: 'BUSY', message: 'Session is currently busy; try again in a moment.' }
    }
    const prev = this.#sessions.get(key)
    if (!prev) return { ok: false, code: 'NO_SESSION', message: 'No active Gemini Enterprise session to compact yet.' }
    if (prev.pendingSummary) {
      return {
        ok: true,
        alreadyCompacted: true,
        prevTokens: prev.compactedFromTokens ?? prev.inputTokens ?? 0,
        summaryTokens: estTokens(prev.pendingSummary),
      }
    }
    if (!prev.session) {
      return { ok: false, code: 'NO_SESSION', message: 'No active Gemini Enterprise session to compact yet.' }
    }
    let finishCompact
    const compactEntry = { kind: 'compact', promise: new Promise((r) => (finishCompact = r)) }
    this.#busySessions.set(key, compactEntry)
    try {
      const cap = await this.loadAuth()
      const sig = AbortSignal.timeout(this.cfg.requestTimeoutMs)
      const summary =
        (await this.#retryAuth(cap, (c) => this.#summarizeSession(c, prev.session, sig, prev.model))) || ''
      if (!summary) {
        return { ok: false, code: 'EMPTY_SUMMARY', message: 'Could not summarize the current Google session.' }
      }
      const prevTokens = typeof prev.inputTokens === 'number' ? prev.inputTokens : 0
      const summaryTokens = estTokens(summary)
      this.#remember(key, {
        ...prev,
        session: undefined,
        pendingSummary: summary,
        compactedFromTokens: prevTokens,
        inputTokens: summaryTokens,
        failed: false,
      })
      this.logger.info?.(
        `gemini-enterprise-web: manually compacted ${key} (~${prevTokens} -> ~${summaryTokens} summary tokens)`
      )
      return { ok: true, prevTokens, summaryTokens }
    } catch (err) {
      if (err?.code === 'NOT_FOUND') this.#remember(key, undefined)
      return { ok: false, code: err?.code ?? 'ERROR', message: scrubSecrets(err?.message ?? err) }
    } finally {
      if (this.#busySessions.get(key) === compactEntry) this.#busySessions.delete(key)
      finishCompact()
    }
  }

  /**
   * Hybrid Tiered Replay (Option C): fit an oversized prompt under maxChars without auto-uploading
   * massive history blobs to Google.
   *   1) Deterministically stub large old `<tool_result>` bodies while keeping Harness + Tooling +
   *      latest Mnemon snapshot + recent verbatim turns intact.
   *   2) If still over maxChars, keep the rolling checkpoint summary (if any) + recent verbatim turns
   *      and point to `session_event_search` / `read` / `grep` for omitted older turns.
   */
  async #fitPromptForQuery(_cap, _session, attempt, messages, tools, options, maxChars) {
    // Never discard an already-compacted summary by re-splitting the raw uncompacted history.
    if (attempt.compacted) {
      const prompt = attempt.prompt.length > maxChars ? capPromptText(attempt.prompt, maxChars) : attempt.prompt
      return {
        prompt,
        sent: attempt.sent,
        extraFileIds: [],
        inputTokens: estTokens(prompt, imageBlocks(attempt.sent).length),
        notice:
          prompt.length < attempt.prompt.length
            ? `Truncated compacted prompt to ${Math.round(maxChars / 1000)}k chars to fit Gemini Enterprise's request limit.`
            : '',
      }
    }
    // Tier 1 + 2: deterministic zero-LLM pruning of old `<tool_result>` blobs.
    const pruned = pruneOldToolResults(messages)
    if (pruned.prunedCount > 0) {
      const prunedPrompt = fullPrompt(pruned.messages, tools, options.system)
      if (prunedPrompt.length <= maxChars) {
        return {
          prompt: prunedPrompt,
          sent: pruned.messages,
          extraFileIds: [],
          inputTokens: estTokens(prunedPrompt, imageBlocks(pruned.messages).length),
          notice: `Pruned ${pruned.prunedCount} old tool output(s) (saved ${Math.round(pruned.savedChars / 1000)}k chars) to fit Gemini Enterprise's request limit.`,
        }
      }
    }
    // Tier 2b + 3: keep rolling checkpoint (if any) + recent turns, and point to local search tools.
    const checkpoint = attempt.prev?.lastSummary ? String(attempt.prev.lastSummary).trim() : ''
    const pointer =
      "Earlier conversation turns were omitted to fit Gemini Enterprise's single-request limit. Use `session_event_search`, `read`, or `grep` if you need exact older details."
    const note = checkpoint ? `## Earlier session checkpoint\n${checkpoint}\n\n${pointer}` : pointer
    const shellOverhead = offloadedPrompt([], messages, tools, options.system, note).length
    const historyBudget = Math.max(8_000, maxChars - shellOverhead - 512)
    const { olderText, recentMessages } = splitHistoryForBudget(pruned.messages, historyBudget)
    let notice = ''
    if (olderText) {
      const prunePart = pruned.prunedCount ? `pruned ${pruned.prunedCount} old tool output(s) and ` : ''
      notice = `Compacted replay: ${prunePart}omitted ${Math.round(olderText.length / 1000)}k chars of older history (use session_event_search if needed).`
    }
    let prompt = olderText
      ? offloadedPrompt(recentMessages, messages, tools, options.system, note)
      : pruned.prunedCount > 0
        ? fullPrompt(pruned.messages, tools, options.system)
        : attempt.prompt
    if (prompt.length > maxChars) {
      prompt = capPromptText(prompt, maxChars)
      if (!notice)
        notice = `Truncated oversized prompt to ${Math.round(maxChars / 1000)}k chars to fit Gemini Enterprise's request limit.`
    }
    const sent = olderText ? recentMessages : pruned.prunedCount > 0 ? pruned.messages : attempt.sent
    return {
      prompt,
      sent,
      extraFileIds: [],
      inputTokens: estTokens(prompt, imageBlocks(sent).length),
      notice,
    }
  }

  /** Summarize an existing Google session before moving to a fresh one; returns '' on non-AUTH/404 failure. */
  async #summarizeSession(cap, session, sig, model) {
    try {
      const acc = new AssistAccumulator()
      const chunks = streamAssist(
        cap,
        {
          session,
          prompt: COMPACT_PROMPT,
          fileIds: [],
          webSearch: false,
          timeZone: this.cfg.timeZone,
          modelId: model === 'auto' ? undefined : model,
        },
        sig,
        this.fetchImpl
      )
      for await (const chunk of chunks) acc.push(chunk)
      const res = acc.result()
      return parseReply(res.text).text.trim()
    } catch (err) {
      if (err?.code === 'AUTH' || err?.code === 'NOT_FOUND') throw err
      this.logger.warn?.(
        `gemini-enterprise-web: auto-compaction summary failed (${scrubSecrets(err?.message ?? err)}); starting fresh Google session`
      )
      return ''
    }
  }

  /**
   * One streamAssist turn. Thinking goes to DSH as Google streams it (real time-to-first-token and tok/s);
   * the answer is returned whole, because splitting it from narration and tool calls needs all of it.
   */
  async *#ask(cap, session, prompt, fileIds, sig, model, live, uploadedFiles = [], telemetry = null) {
    const webSearch = this.readWebSearch ? Boolean(this.readWebSearch()) : Boolean(this.cfg.webSearch)
    if (uploadedFiles.length) {
      prompt = `${prompt}\n\n(Built-in capability: uploaded file(s) attached natively to this Google session: ${uploadedFiles.join(', ')}. You may use your built-in file_and_coding_agent to inspect them directly, while still using <tool_call> for all local machine tools.)`
    }
    // Without this note, the tool protocol makes the planner believe only DSH's listed tools exist.
    if (webSearch) prompt = `${prompt}\n\n${WEB_SEARCH_NOTE}`
    const idleMs = Number(this.cfg.idleTimeoutMs)
    const useIdle = Number.isFinite(idleMs) && idleMs > 0
    const idleCtrl = useIdle ? new AbortController() : null
    let idleTimer = null
    const resetIdle = () => {
      if (!useIdle) return
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        if (telemetry) telemetry.timeoutKind = telemetry.chunkCount === 0 ? 'ttfb' : 'idle'
        idleCtrl.abort(
          Object.assign(
            new Error(`Gemini Enterprise stream idle for ${idleMs}ms (${telemetry?.chunkCount ?? 0} chunks received)`),
            { name: 'TimeoutError', code: 'TIMEOUT' }
          )
        )
      }, idleMs)
    }
    const reqMs = Number(this.cfg.requestTimeoutMs)
    const askSignals = [sig]
    if (Number.isFinite(reqMs) && reqMs > 0) askSignals.push(AbortSignal.timeout(reqMs))
    if (idleCtrl) askSignals.push(idleCtrl.signal)
    const askSig = askSignals.length > 1 ? AbortSignal.any(askSignals) : sig
    const acc = new AssistAccumulator()
    resetIdle()
    try {
      const chunks = streamAssist(
        cap,
        {
          session,
          prompt,
          fileIds,
          webSearch,
          timeZone: this.cfg.timeZone,
          modelId: model === 'auto' ? undefined : model,
          onBytes: resetIdle,
        },
        askSig,
        this.fetchImpl
      )
      for await (const chunk of chunks) {
        resetIdle()
        if (telemetry) {
          const now = Date.now()
          if (telemetry.firstChunkAt == null) telemetry.firstChunkAt = now
          telemetry.lastChunkAt = now
          telemetry.chunkCount++
          const sar = chunk?.streamAssistResponse
          if (sar?.answer?.state) telemetry.lastAnswerState = sar.answer.state
          for (const r of sar?.answer?.replies ?? []) {
            const c = r?.groundedContent?.content
            if (typeof c?.text === 'string' && c.text) {
              if (c.thought) telemetry.thoughtChars += c.text.length
              else telemetry.answerChars += c.text.length
            }
          }
        }
        for (const text of acc.push(chunk)) {
          if (!live.open) {
            live.open = true
            yield { type: 'block-start', index: 0, blockType: 'reasoning' }
            if (live.prefix) yield { type: 'reasoning-delta', index: 0, text: live.prefix }
          }
          yield { type: 'reasoning-delta', index: 0, text }
        }
      }
      const res = acc.result()
      if (telemetry) {
        telemetry.thoughtChars = res.thought.length
        telemetry.answerChars = res.text.length
      }
      return res
    } catch (err) {
      if (idleCtrl?.signal.aborted) throw idleCtrl.signal.reason
      throw err
    } finally {
      if (idleTimer) clearTimeout(idleTimer)
    }
  }
}

/**
 * The rest of the turn after streaming. When the reasoning block was already opened and fed live,
 * only its block-end follows, carrying the final normalised trace.
 */
function* replyChunks(
  reply,
  known,
  prompt,
  live = { open: false, prefix: '' },
  parsed = parseReply(reply.text, known)
) {
  const { text, calls } = parsed
  const reasoningOpen = Boolean(live?.open)
  const thought = `${live?.prefix ?? ''}${reply.thought ?? ''}`.trim()
  let index = 0
  if (reasoningOpen || thought) {
    if (!reasoningOpen) {
      yield { type: 'block-start', index, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index, text: thought }
    }
    yield { type: 'block-end', index, block: { type: 'reasoning', text: thought } }
    index++
  }
  if (text) {
    yield { type: 'block-start', index, blockType: 'text' }
    yield { type: 'text-delta', index, text }
    yield { type: 'block-end', index, block: { type: 'text', text } }
    index++
  }
  for (const c of calls) {
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id: c.id, name: c.name, argumentsDelta: c.arguments }
    yield { type: 'block-end', index, block: { type: 'tool-call', id: c.id, name: c.name, arguments: c.arguments } }
    index++
  }
  const inputTokens = typeof prompt === 'number' ? prompt : estTokens(prompt)
  yield { type: 'usage', usage: { inputTokens, outputTokens: estTokens(reply.text + reply.thought) } }
  yield { type: 'finish', reason: { kind: calls.length ? 'tool-calls' : 'stop' } }
}

async function readSecret(ctx, ref) {
  // Read via ctx.get like DSH's own adapters: no inject needed, undefined in compositions without a
  // store (then the launch environment is used).
  const credentials = ctx.get('credentials')
  const hit = credentials ? await credentials.resolve(ref).catch(() => undefined) : undefined
  return hit?.value ?? (credentials ? undefined : process.env[ref])
}

/** API key + cookie from DSH's credential store (launch environment as fallback), portal URL from settings. */
function settingsAuth(ctx, config) {
  return async () =>
    makeAuth({
      apiKey: await readSecret(ctx, read(config.apiKeyEnv) || DEFAULTS.apiKeyEnv),
      cookie: await readSecret(ctx, read(config.cookieEnv) || DEFAULTS.cookieEnv),
      portalUrl: read(config.portalUrl),
    })
}

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)
  if (typeof ctx.llm?.registerAdapter !== 'function') {
    ctx.logger?.error?.('gemini-enterprise-web: llm service unavailable; adapter not registered')
    return
  }
  const saveSecret = async (ref, fallbackEnv, value) => {
    const credentials = ctx.get('credentials')
    if (typeof credentials?.set !== 'function') return
    try {
      await credentials.set(ref || fallbackEnv, value)
    } catch (err) {
      console.warn(`gemini-enterprise-web: could not persist secret ${ref || fallbackEnv}: ${err.message}`)
    }
  }
  const saveCookie = (newCookie) => saveSecret(read(config.cookieEnv), DEFAULTS.cookieEnv, newCookie)
  const saveApiKey = (newKey) => saveSecret(read(config.apiKeyEnv), DEFAULTS.apiKeyEnv, newKey)
  const profileDir = pluginDir('chrome-profile')
  const liveBrowser = new LiveBrowserSession({
    chromiumPath: cfg.chromiumPath,
    profileDir,
    portalUrl: () => read(config.portalUrl) || '',
    onAuthCaptured: async ({ cookie, apiKey, cookieCount }) => {
      if (cookie) await saveCookie(cookie)
      if (apiKey) await saveApiKey(apiKey)
      console.info(
        `gemini-enterprise-web: captured credentials from embedded browser (${cookieCount} cookies, apiKey=${apiKey ? 'yes' : 'no'})`
      )
    },
  })
  const safeProviderId = String(cfg.providerId || DEFAULTS.providerId).replace(/[^A-Za-z0-9._-]/g, '_')
  // console, not ctx.logger: DSH product profiles mount no exporter for ctx.logger, so its warnings vanish.
  const adapter = new GeminiEnterpriseAdapter(cfg, {
    loadAuth: settingsAuth(ctx, config),
    saveCookie,
    readWebSearch: () => read(config.webSearch) ?? cfg.webSearch,
    readCompactThreshold: () => read(config.compactThreshold) ?? cfg.compactThreshold,
    isInteractiveBrowserRunning: () => liveBrowser.active,
    profileDir,
    logger: console,
    stateFile: pluginDir(`sessions-${safeProviderId}.json`),
    traceDir: pluginDir('traces'),
  })
  ctx.llm.registerAdapter([cfg.providerId], adapter)
  if (cfg.autoRotateMs > 0) {
    const startTimer = () => {
      const timer = setInterval(() => {
        adapter.rotateAuth().catch((err) => {
          if (err?.code !== 'MISSING_CREDENTIAL' && err?.code !== 'INVALID_CREDENTIAL') {
            console.warn(`gemini-enterprise-web: background cookie rotation failed: ${err.message}`)
          }
        })
      }, cfg.autoRotateMs)
      timer.unref?.()
      return () => clearInterval(timer)
    }
    if (typeof ctx.effect === 'function') ctx.effect(startTimer, 'gemini-enterprise-web: cookie auto-rotate')
    else startTimer()
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        liveBrowser.stop().catch(() => {})
      },
      'gemini-enterprise-web: live browser cleanup'
    )
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (toolCtx) => {
      if (typeof toolCtx.tools?.register === 'function') {
        toolCtx.tools.register(createUploadToGeminiTool(adapter))
      }
    })
  }
  installGeminiEnterpriseRemote(ctx, {
    browserStart: async (req) =>
      liveBrowser.start({
        url: req?.url || read(config.portalUrl) || '',
        seedCookie: (await readSecret(ctx, read(config.cookieEnv) || DEFAULTS.cookieEnv)) || '',
      }),
    browserFrame: (req) => liveBrowser.getState({ sinceSeq: req?.sinceSeq }),
    browserInput: (req) => liveBrowser.input(req),
    browserStop: () => liveBrowser.stop(),
    sessionCompact: (req) => adapter.compactSession(req?.sessionId),
  })
}

/** DSH tool allowing the model to natively upload any workspace file (PDF, Office, CSV/text, image, audio/video) into Gemini Enterprise. */
export function createUploadToGeminiTool(adapter) {
  return {
    name: 'upload_to_gemini',
    description:
      'Queue a local/workspace file (PDF, DOCX, PPTX, XLSX, CSV/text, image, audio, or video; max 32 MiB) for native upload into the active Gemini Enterprise session on the next turn so you can inspect it with file_and_coding_agent.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file_path: {
          type: 'string',
          description: 'Absolute or workspace-relative path to the local file to upload.',
        },
        mime_type: {
          type: 'string',
          description: 'Optional MIME type override (inferred from file extension when omitted).',
        },
      },
      required: ['file_path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          name: { type: 'string' },
          mimeType: { type: 'string' },
          bytes: { type: 'integer' },
          queued: { type: 'boolean' },
        },
        required: ['path', 'name', 'mimeType', 'bytes', 'queued'],
      },
      render(_args, value) {
        return [
          {
            type: 'text',
            text: `Queued "${value.name}" (${value.bytes} bytes, ${value.mimeType}) for native upload into this Gemini Enterprise session on the next turn. Use your built-in file_and_coding_agent to inspect it.`,
          },
        ]
      },
    },
    async execute(args, exec) {
      const rawPath = String(args?.file_path ?? '').trim()
      if (!rawPath) throw new Error('upload_to_gemini: file_path is required')
      const baseDir = exec?.workingDirectory || process.cwd()
      const root = await realpath(baseDir)
      const resolved = resolve(baseDir, rawPath)
      const realPath = await realpath(resolved)
      const rootPrefix = root.endsWith(sep) ? root : `${root}${sep}`
      if (realPath !== root && !realPath.startsWith(rootPrefix)) {
        throw new Error(`upload_to_gemini: path is outside workspace: ${rawPath}`)
      }
      const info = await stat(realPath)
      if (!info.isFile()) throw new Error(`upload_to_gemini: not a regular file: ${rawPath}`)
      if (info.size <= 0) throw new Error(`upload_to_gemini: file is empty: ${rawPath}`)
      if (info.size > MAX_NATIVE_UPLOAD_BYTES) {
        throw new Error(
          `upload_to_gemini: file exceeds ${Math.round(MAX_NATIVE_UPLOAD_BYTES / (1024 * 1024))} MiB limit (${info.size} bytes): ${rawPath}`
        )
      }
      const name = basename(realPath)
      const ext = extname(name).toLowerCase()
      const mimeType = String(args?.mime_type ?? '').trim() || NATIVE_UPLOAD_MIME[ext]
      if (!mimeType) {
        throw new Error(
          `upload_to_gemini: unsupported file extension "${ext || '(none)'}" (pass mime_type to override)`
        )
      }
      adapter.queueFileUpload(exec?.sessionId, { path: realPath, name, mimeType })
      return { path: realPath, name, mimeType, bytes: info.size, queued: true }
    },
  }
}
