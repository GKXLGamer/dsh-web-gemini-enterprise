// DSH cordis plugin: registers a native LlmAdapter that serves Gemini Enterprise
// through its browser widget API.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import z from '@deepseek-ai/schemastery'

import { deltaPrompt, fullPrompt, parseReply, reframe, systemText, toolSpec, toolsDeltaNote } from './protocol.js'
import { findChromium, refreshViaBrowser } from './browser-refresh.js'
import { LiveBrowserSession } from './live-browser.js'
import { installGeminiEnterpriseRemote } from './remote.js'
import {
  AssistAccumulator,
  createSession,
  downloadFile,
  fetchPortal,
  getSessionTitle,
  makeAuth,
  rotateCookies,
  streamAssist,
  uploadFile,
} from './wire.js'

export const name = 'gemini-enterprise-web'
export const inject = ['llm']

const KEY_REF = 'GEMINI_ENTERPRISE_WEB_API_KEY'
const COOKIE_REF = 'GEMINI_ENTERPRISE_WEB_COOKIE'

/**
 * Plugin settings. `.volatile()` fields are what the settings page (lib/client.js) edits live.
 * The two `credential-ref` fields hold only a credential *name*: the secret itself goes to DSH's
 * credential store (credentials-local: 0600 file, never shown back to the UI), not into cordis.patch.yml.
 */
export const Config = z.object({
  apiKeyEnv: z.string().role('credential-ref').default(KEY_REF).volatile(),
  cookieEnv: z.string().role('credential-ref').default(COOKIE_REF).volatile(),
  portalUrl: z.string().default('').volatile(),
  webSearch: z.boolean().default(true).volatile(),
  providerId: z.string().default('gemini-enterprise-web'),
  grounding: z.boolean().default(false),
  generation: z.boolean().default(false),
  mediaDir: z.string().default(''),
  timeZone: z.string().default(''),
  contextWindow: z.number().default(1_048_576),
  requestTimeoutMs: z.number().default(300_000),
  autoRotateMs: z.number().default(1_500_000),
  browserRefresh: z.boolean().default(true),
  chromiumPath: z.string().default(''),
})

const MAX_SESSIONS = 200
const TITLE_WAIT_MS = 45_000
const REFRAME_EVERY = 6
const OUR_CODES = new Set([
  'AUTH',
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
  maxRetries: 2,
  retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
  initialDelayMs: 500,
  maxDelayMs: 5_000,
  jitterRatio: 0.1,
}
const MODALITIES = ['text', 'image']
const WEB_SEARCH_NOTE =
  '(Built-in capability: native Google Search is enabled for this turn via your built-in google_search_tool. When you need live web information, you may use native Google Search directly.)'
const GENERATION_NOTE =
  '(Built-in capability: you can generate images and videos yourself with your own image/video generation agents. When asked to create one, generate it directly; do not use a <tool_call> for that. The file is saved automatically and its path is reported.)'
const ATTACH_REFUSAL_RE =
  /^I couldn't complete this request\.\s*If it needs a file,\s*please attach it in the chat\.?$/i
const ATTACH_RETRY_MAX = 2
const ATTACH_RETRY_NOTE =
  '(Do not transfer to file_and_coding_agent or ask me to attach a file — you have full access to local files and shell through <tool_call> blocks on my machine. Continue my previous request now using <tool_call> blocks or answer directly.)'
export const isAttachRefusal = (text) => ATTACH_REFUSAL_RE.test(String(text ?? '').trim())
// DSH stores attachments content-addressed (dsh-attachment-local): <DSH_HOME>/attachments/v1/objects/<sha[0:2]>/<sha>
const dshHome = () => process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')

/** Image blocks the model should see (host-offloaded ones excluded), including inside tool results. */
export function imageBlocks(messages) {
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

const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const durable = (messages) => messages.map((m) => [m.role, m.content, m.toolCallId])

/**
 * Index of the assistant message DSH stored for our last reply, found by its tool-call ids (ours, unique)
 * or, for a text-only reply, by its text; -1 when it is gone (edited, retried or branched history).
 * Earlier messages may be rewritten freely (compaction, image offloading): only this anchor must survive.
 */
export function anchorIndex(messages, anchor) {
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
const estTokens = (s) => Math.ceil(s.length / 4) // shortcut: char/4 estimate, the widget API reports no usage

const scrubSecrets = (s) => String(s ?? '').replace(/key=AIza[\w-]{35}/g, 'key=AIza***')

export function resolveConfig(config = {}) {
  const ws = read(config.webSearch)
  return {
    providerId: config.providerId || 'gemini-enterprise-web',
    portalUrl: read(config.portalUrl) || '',
    webSearch: ws ?? true,
    grounding: config.grounding ?? false,
    generation: config.generation ?? false, // let Gemini generate images/videos (saved to mediaDir)
    mediaDir: (config.mediaDir || join(dshHome(), 'gemini-enterprise-web', 'media')).replace(
      /^~(?=$|[\\/])/,
      homedir()
    ),
    timeZone: config.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    contextWindow: config.contextWindow ?? 1_048_576, // Gemini 4 docs: unified input+output window
    requestTimeoutMs: config.requestTimeoutMs ?? 300_000,
    autoRotateMs: config.autoRotateMs ?? 1_500_000, // 25 min (avoids 429); 0 disables background timer (AUTH retry still active)
    browserRefresh: config.browserRefresh ?? true,
    chromiumPath: config.chromiumPath || '',
    browserCooldownMs: config.browserCooldownMs ?? 900_000, // 15 min cooldown after a failed browser refresh
  }
}

export class GeminiEnterpriseAdapter {
  /** conversation key -> { session, anchor, fp, failed } for the last request into each Google session */
  #sessions = new Map()
  #saves = 0
  /** last good portal config: picker models + project number (for uploads) */
  #portal = { models: [{ id: 'auto', name: 'Auto' }], projectNumber: undefined, dataStores: [] }

  /**
   * @param cfg - resolveConfig() output
   * @param opts.loadAuth - async () => makeAuth(...) result, read fresh per request (settings edits apply live)
   */
  /** @param opts.stateFile - where the session map survives dsh-web restarts and plugin upgrades */
  constructor(
    cfg,
    {
      loadAuth,
      saveCookie,
      readWebSearch,
      browserRefreshImpl = refreshViaBrowser,
      isInteractiveBrowserRunning,
      profileDir,
      logger = console,
      fetchImpl = fetch,
      stateFile,
    }
  ) {
    this.cfg = cfg
    this.loadAuth = loadAuth
    this.saveCookie = saveCookie
    this.readWebSearch = readWebSearch
    this.browserRefreshImpl = browserRefreshImpl
    this.isInteractiveBrowserRunning = isInteractiveBrowserRunning
    this.profileDir = profileDir ?? join(dshHome(), 'gemini-enterprise-web', 'chrome-profile')
    this.logger = logger
    this.fetchImpl = fetchImpl
    this.stateFile = stateFile
    if (stateFile)
      try {
        for (const [k, v] of JSON.parse(readFileSync(stateFile, 'utf8'))) this.#sessions.set(k, v)
      } catch {}
  }

  #rotating = null
  #browserFailUntil = 0

  /**
   * Rotate Google session cookies via fast HTTP RotateCookies first; if that fails with AUTH (or returns
   * nothing) and browserRefresh is enabled, fall back to on-demand headless Chromium.
   * Deduplicates concurrent calls; persists fresh cookies via saveCookie.
   */
  async rotateAuth(cap, _signal) {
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
          const hasBin = this.browserRefreshImpl !== refreshViaBrowser || Boolean(findChromium(this.cfg.chromiumPath))
          if (hasBin) {
            try {
              const res = await this.browserRefreshImpl({
                portalUrl: cur.portal || this.auth?.portal || this.cfg.portalUrl,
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
              this.logger.warn?.(
                `gemini-enterprise-web: headless Chromium refresh failed (${bErr.message}); cooling down ${Math.round(this.cfg.browserCooldownMs / 60_000)}m`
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

  #saveQueue = Promise.resolve()
  #savePending = false

  #remember(key, entry) {
    this.#sessions.delete(key) // re-insert at the end: the size cap evicts the least recently used
    if (entry) this.#sessions.set(key, entry)
    if (this.#sessions.size > MAX_SESSIONS) this.#sessions.delete(this.#sessions.keys().next().value)
    if (!this.stateFile || this.#savePending) return
    this.#savePending = true
    // Serialize and coalesce saves so overlapping turns never rename out of order or leak tmp files.
    this.#saveQueue = this.#saveQueue.then(async () => {
      this.#savePending = false
      const tmp = `${this.stateFile}.${process.pid}.${this.#saves++}`
      try {
        await mkdir(dirname(this.stateFile), { recursive: true })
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
  imageRequestPricing() {
    return undefined
  }
  imageRequestTarget(_p, _m, image) {
    return { width: image.width, height: image.height, maxBytes: image.bytes }
  }

  /** The tenant's picker models, read from the portal page; 'auto' = Google picks. */
  async listModels(provider) {
    try {
      const cap = await this.loadAuth()
      const sig = AbortSignal.timeout(30_000)
      try {
        await this.#refreshPortal(cap, sig)
      } catch (err) {
        if (err?.code !== 'AUTH') throw err
        const fresh = await this.rotateAuth(cap, sig).catch(() => undefined)
        if (!fresh) throw err
        await this.#refreshPortal(fresh, sig)
      }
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
      dataStores: p.dataStores.length ? p.dataStores : this.#portal.dataStores,
    }
  }

  /** Upload each image to the Google session; unreadable attachments are skipped (the prompt still says "[image attached]"). */
  async #uploadImages(cap, session, blocks, signal) {
    if (!blocks.length) return []
    if (!this.#portal.projectNumber) await this.#refreshPortal(cap, signal)
    if (!this.#portal.projectNumber)
      throw Object.assign(new Error('portal page has no projectNumber; cannot upload images'), { code: 'UPSTREAM' })
    const fileIds = []
    for (const b of blocks) {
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
    return fileIds
  }

  /** Download Gemini-generated images/videos into mediaDir; returns lines appended to the answer. */
  async #saveGenerated(cap, session, files, signal) {
    if (!files?.length) return ''
    if (!this.#portal.projectNumber) await this.#refreshPortal(cap, signal)
    if (!this.#portal?.projectNumber)
      throw Object.assign(new Error('portal page has no projectNumber; cannot download generated files'), {
        code: 'UPSTREAM',
      })
    await mkdir(this.cfg.mediaDir, { recursive: true, mode: 0o700 })
    const lines = []
    for (const f of files) {
      const kind = f.mimeType.split('/')[0]
      try {
        const bytes = await downloadFile(cap, this.#portal.projectNumber, session, f.fileId, signal, this.fetchImpl)
        // fileId and mimeType come from Google: keep them to plain filename characters so nothing escapes mediaDir.
        const base = String(f.fileId).replace(/[^A-Za-z0-9_-]/g, '_') || 'file'
        const ext = (f.mimeType.split('/')[1] ?? '').split(';')[0].replace(/[^A-Za-z0-9]/g, '') || 'bin'
        const path = join(this.cfg.mediaDir, `${base}.${ext}`)
        await writeFile(path, bytes, { mode: 0o600 })
        lines.push(`[Generated ${kind} saved to ${path}]`)
      } catch (err) {
        lines.push(`[Generated ${kind} ${f.fileId} could not be downloaded: ${err.message}]`)
      }
    }
    return `\n\n${lines.join('\n')}`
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
    const toolHashes = Object.fromEntries((tools ?? []).map((t) => [t.name, hash(toolSpec(t)).slice(0, 16)]))
    const fp = { system: hash(system).slice(0, 16), tools: hash(toolHashes).slice(0, 16), toolHashes }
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
      const notes = []
      if (prev.failed) notes.push('(My previous message may not have reached you, so here it is again.)')
      if (prev.fp?.system !== fp.system && system)
        notes.push(`# My harness instructions (updated: these replace the earlier ones)\n${system}`)
      if (prev.fp?.tools !== fp.tools && tools?.length)
        notes.push(toolsDeltaNote(tools, prev.fp?.toolHashes, fp.toolHashes))
      // The first turn's framing drifts out of reach in a long chat: restate it every REFRAME_EVERY turns
      // (not when the tool list was just sent anyway).
      else if (tools?.length && (prev.turns ?? 0) % REFRAME_EVERY === REFRAME_EVERY - 1) notes.push(reframe(tools))
      const prompt = deltaPrompt(sent, messages, tools, notes)
      // Google keeps the earlier turns in context: accumulate inputTokens without rebuilding fullPrompt every turn.
      const inputTokens =
        (typeof prev.inputTokens === 'number' ? prev.inputTokens : estTokens(getFull())) + estTokens(prompt)
      return { key, prev, session: prev.session, sent, prompt, getFull, inputTokens, fp }
    }
    if (prev)
      this.logger.warn?.(
        `gemini-enterprise-web: new Google session for ${key}: our last reply is no longer in the history (edited, retried or branched)`
      )
    const prompt = getFull()
    return { key, prev, session: undefined, sent: messages, prompt, getFull, inputTokens: estTokens(prompt), fp }
  }

  /**
   * DSH session id → the Google session of its first Gemini turn, resolved once that turn ends.
   * Session titles are taken from Google's own name for that session.
   */
  #titleSources = new Map()

  /** Gemini Enterprise's own name for the DSH session, or undefined if it has none in time. */
  async #googleTitle(dshSession, signal) {
    const pending = this.#titleSources.get(dshSession)
    if (!pending) return undefined
    // DSH's title deadline is 60 s; Google names the session right after the first answer.
    const session = await Promise.race([pending, new Promise((r) => setTimeout(r, TITLE_WAIT_MS).unref?.())])
    if (!session || signal?.aborted) return undefined
    const cap = await this.loadAuth()
    for (let i = 0; i < 3; i++) {
      const name = await getSessionTitle(cap, session, signal, this.fetchImpl)
      // When the first answer was a tool call, Google leaves the raw prompt as the name: not a title.
      if (name) return looksLikeTitle(name) ? name.trim() : undefined
      await new Promise((r) => setTimeout(r, 1000))
    }
    return undefined
  }

  async *stream(options) {
    const { messages, tools, signal } = options
    if (options.purpose === 'session-title') {
      const title = await this.#googleTitle(options.sessionId, signal).catch((err) => {
        this.logger.warn?.(`gemini-enterprise-web: session title from Google unavailable: ${err.message}`)
      })
      if (title) {
        yield* replyChunks({ text: title, thought: '', files: [] }, new Set(), '')
        return
      }
      // No Google name in time: let Gemini write one, with DSH's plain-text instruction (options.system).
    }
    const plan = this.#plan(messages, tools, options)
    const known = new Set((tools ?? []).map((t) => t.name))
    let reply
    let parsed
    const live = { open: false } // whether the reasoning block was opened and fed live
    // The first Gemini turn of a DSH session is where Google names the session (see #googleTitle).
    let titleSession
    let titleResolved = false
    if (options.sessionId && options.purpose !== 'session-title' && !this.#titleSources.has(options.sessionId)) {
      this.#titleSources.set(
        options.sessionId,
        new Promise((resolve) => {
          titleSession = resolve
        })
      )
      if (this.#titleSources.size > MAX_SESSIONS) this.#titleSources.delete(this.#titleSources.keys().next().value)
    }
    let session
    let attempt = plan
    let notFoundFallback = false
    let rotated = false
    try {
      let cap = await this.loadAuth()
      const sig = AbortSignal.any([
        signal ?? new AbortController().signal,
        AbortSignal.timeout(this.cfg.requestTimeoutMs),
      ])
      for (;;) {
        try {
          session = attempt.session ?? (await createSession(cap, sig, this.fetchImpl))
          const fileIds = await this.#uploadImages(cap, session, imageBlocks(attempt.sent), sig)
          if (this.cfg.grounding && !this.#portal.dataStores.length) await this.#refreshPortal(cap, sig)
          reply = yield* this.#ask(cap, session, attempt.prompt, fileIds, sig, options.model, live)
          // Portal orchestrator sometimes transfers to file_and_coding_agent without an upload and returns a canned refusal.
          for (
            let retry = 0;
            retry < ATTACH_RETRY_MAX && tools?.length && !reply.files?.length && isAttachRefusal(reply.text);
            retry++
          ) {
            this.logger.warn?.(
              `gemini-enterprise-web: portal returned attach-file refusal (retry ${retry + 1}/${ATTACH_RETRY_MAX})`
            )
            if (live.open) yield { type: 'reasoning-delta', index: 0, text: '\n\n' }
            reply = yield* this.#ask(cap, session, ATTACH_RETRY_NOTE, [], sig, options.model, live)
          }
          if (tools?.length && !reply.files?.length && isAttachRefusal(reply.text)) {
            throw Object.assign(new Error('Gemini Enterprise repeatedly returned the attach-file refusal fallback'), {
              code: 'UPSTREAM',
            })
          }
          break
        } catch (err) {
          // Short-lived __Secure-*PSIDTS cookies expired: rotate once and retry before failing with AUTH.
          if (!rotated && !live.open && err?.code === 'AUTH') {
            rotated = true
            const fresh = await this.rotateAuth(cap, sig).catch((e) => {
              this.logger.warn?.(`gemini-enterprise-web: cookie rotation failed (${scrubSecrets(e.message)})`)
              return undefined
            })
            if (fresh) {
              cap = fresh
              continue
            }
          }
          // A reused session deleted in the portal (or expired) answers 404: replay the whole
          // conversation into a fresh one, unless output already reached DSH.
          if (!attempt.session || live.open || err?.code !== 'NOT_FOUND') throw err
          this.logger.warn?.('gemini-enterprise-web: Google session no longer exists, starting a fresh one')
          notFoundFallback = true
          const full = plan.getFull()
          attempt = { ...plan, session: undefined, sent: messages, prompt: full, inputTokens: estTokens(full) }
        }
      }
      if (titleSession) {
        titleResolved = true
        titleSession(session)
      }
      reply.text += await this.#saveGenerated(cap, session, reply.files, sig)
      if (!reply.text.trim())
        throw Object.assign(new Error('Gemini Enterprise returned an empty answer'), { code: 'EMPTY_RESPONSE' })
      parsed = parseReply(reply.text, known)
      if (parsed.truncated && !parsed.text && !parsed.calls.length) {
        throw Object.assign(new Error('Gemini Enterprise returned an empty answer'), { code: 'EMPTY_RESPONSE' })
      }
      if (parsed.truncated) {
        // Google's server-side session holds the hallucinated <tool_result>s; drop it so the next turn starts clean.
        this.logger.warn?.(
          `gemini-enterprise-web: truncated simulated turn continuation for ${plan.key}; resetting Google session on next turn`
        )
        this.#remember(plan.key, undefined)
      } else {
        this.#remember(plan.key, {
          session,
          anchor: { ids: parsed.calls.map((c) => c.id), text: parsed.text.trim() },
          fp: plan.fp,
          inputTokens: attempt.inputTokens + estTokens(reply.text),
          turns: session === plan.session ? (plan.prev?.turns ?? 0) + 1 : 0,
        })
      }
    } catch (err) {
      // A failed turn (expired cookie, Stop) keeps the Google session. Drop it on 404 fallback, overflow, or timeout
      // so retries start on a fresh session instead of piling duplicate turns onto a dead/stalled one.
      const dropSession =
        notFoundFallback ||
        err?.code === 'CONTEXT_WINDOW_EXCEEDED' ||
        err?.name === 'TimeoutError' ||
        err?.code === 'TIMEOUT'
      if (plan.session && plan.prev) {
        this.#remember(plan.key, dropSession ? undefined : { ...plan.prev, failed: true })
      }
      if (titleSession && !titleResolved) {
        // a failed first turn never gets a Google name; titles fall back to Gemini
        titleResolved = true
        titleSession(undefined)
        this.#titleSources.delete(options.sessionId)
      }
      if (live.open) yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '' } }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
      if (signal?.aborted) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: 'ABORTED' } } }
      } else {
        const code = err?.name === 'TimeoutError' ? 'TIMEOUT' : OUR_CODES.has(err?.code) ? err.code : 'TRANSPORT'
        const message = scrubSecrets(err?.message ?? err)
        this.logger.warn?.(`gemini-enterprise-web: ${code}: ${message}`)
        yield { type: 'finish', reason: { kind: 'error', failure: { message, code } } }
      }
      return
    } finally {
      if (titleSession && !titleResolved) {
        titleResolved = true
        titleSession(undefined)
        this.#titleSources.delete(options.sessionId)
      }
    }

    yield* replyChunks(reply, known, attempt.inputTokens, live.open, parsed)
  }

  /**
   * One streamAssist turn. Thinking goes to DSH as Google streams it (real time-to-first-token and tok/s);
   * the answer is returned whole, because splitting it from narration and tool calls needs all of it.
   */
  async *#ask(cap, session, prompt, fileIds, sig, model, live) {
    const webSearch = this.readWebSearch ? Boolean(this.readWebSearch()) : Boolean(this.cfg.webSearch)
    // Without these notes, the tool protocol makes the planner believe only DSH's listed tools exist.
    if (webSearch) prompt = `${prompt}\n\n${WEB_SEARCH_NOTE}`
    if (this.cfg.generation) prompt = `${prompt}\n\n${GENERATION_NOTE}`
    const acc = new AssistAccumulator()
    const chunks = streamAssist(
      cap,
      {
        session,
        prompt,
        fileIds,
        dataStores: this.#portal.dataStores,
        webSearch,
        grounding: this.cfg.grounding,
        generation: this.cfg.generation,
        timeZone: this.cfg.timeZone,
        modelId: model === 'auto' ? undefined : model,
      },
      sig,
      this.fetchImpl
    )
    for await (const chunk of chunks) {
      for (const text of acc.push(chunk)) {
        if (!live.open) {
          live.open = true
          yield { type: 'block-start', index: 0, blockType: 'reasoning' }
        }
        yield { type: 'reasoning-delta', index: 0, text }
      }
    }
    return acc.result()
  }
}

/** A Google session name usable as a DSH title: one short line, not the start of our prompt. */
export function looksLikeTitle(name) {
  const s = name.trim()
  return s.length > 0 && s.length <= 100 && !/[\r\n]/.test(s) && !/^[#<[{]/.test(s) && !s.includes('<tool_call>')
}

/**
 * The rest of the turn after streaming. When the reasoning block was already opened and fed live,
 * only its block-end follows, carrying the final normalised trace.
 */
export function* replyChunks(reply, known, prompt, reasoningOpen = false, parsed = parseReply(reply.text, known)) {
  const { text, calls } = parsed
  let index = 0
  if (reasoningOpen || reply.thought) {
    if (!reasoningOpen) {
      yield { type: 'block-start', index, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index, text: reply.thought }
    }
    yield { type: 'block-end', index, block: { type: 'reasoning', text: reply.thought } }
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

/** Volatile Config fields arrive as live references with .get(); ordinary ones as plain values. */
const read = (v) => (typeof v?.get === 'function' ? v.get() : v)

/** API key + cookie from DSH's credential store (launch environment as fallback), portal URL from settings. */
export function settingsAuth(ctx, config) {
  const secret = async (ref) => {
    // Read via ctx.get like DSH's own adapters: no inject needed, undefined in compositions without a
    // store (then the launch environment is used).
    const credentials = ctx.get('credentials')
    const hit = credentials ? await credentials.resolve(ref) : undefined
    return hit?.value ?? (credentials ? undefined : process.env[ref])
  }
  return async () =>
    makeAuth({
      apiKey: await secret(read(config.apiKeyEnv) || KEY_REF),
      cookie: await secret(read(config.cookieEnv) || COOKIE_REF),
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
  const saveCookie = (newCookie) => saveSecret(read(config.cookieEnv), COOKIE_REF, newCookie)
  const saveApiKey = (newKey) => saveSecret(read(config.apiKeyEnv), KEY_REF, newKey)
  const profileDir = join(dshHome(), 'gemini-enterprise-web', 'chrome-profile')
  const liveBrowser = new LiveBrowserSession({
    chromiumPath: cfg.chromiumPath,
    profileDir,
    onAuthCaptured: async ({ cookie, apiKey, cookieCount }) => {
      if (cookie) await saveCookie(cookie)
      if (apiKey) await saveApiKey(apiKey)
      console.info(
        `gemini-enterprise-web: captured credentials from embedded browser (${cookieCount} cookies, apiKey=${apiKey ? 'yes' : 'no'})`
      )
    },
  })
  const safeProviderId = String(cfg.providerId || 'gemini-enterprise-web').replace(/[^A-Za-z0-9._-]/g, '_')
  // console, not ctx.logger: DSH product profiles mount no exporter for ctx.logger, so its warnings vanish.
  const adapter = new GeminiEnterpriseAdapter(cfg, {
    loadAuth: settingsAuth(ctx, config),
    saveCookie,
    readWebSearch: () => read(config.webSearch) ?? cfg.webSearch,
    isInteractiveBrowserRunning: () => liveBrowser.running,
    profileDir,
    logger: console,
    stateFile: join(dshHome(), 'gemini-enterprise-web', `sessions-${safeProviderId}.json`),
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
  const readSavedCookie = async () => {
    const ref = read(config.cookieEnv) || COOKIE_REF
    const credentials = ctx.get('credentials')
    const hit = credentials ? await credentials.resolve(ref).catch(() => undefined) : undefined
    return hit?.value ?? (credentials ? '' : process.env[ref] || '')
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(
      () => () => {
        liveBrowser.stop().catch(() => {})
      },
      'gemini-enterprise-web: live browser cleanup'
    )
  }
  installGeminiEnterpriseRemote(ctx, {
    start: async (req) =>
      liveBrowser.start({
        url: req?.url || read(config.portalUrl) || '',
        seedCookie: await readSavedCookie(),
      }),
    frame: (req) => liveBrowser.getState({ sinceSeq: req?.sinceSeq }),
    input: (req) => liveBrowser.input(req),
    stop: () => liveBrowser.stop(),
  }).catch((err) => {
    console.warn(`gemini-enterprise-web: failed to install remote service: ${err?.message ?? err}`)
  })
  ctx.logger?.info?.(`gemini-enterprise-web: adapter registered as "${cfg.providerId}"`)
}
