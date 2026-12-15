// On-demand headless Chromium cookie refresher using raw CDP over Node 24's built-in WebSocket.
// Zero external npm dependencies; spawns Chromium only when HTTP RotateCookies fails and exits cleanly.
import { spawn } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

import { PORTAL_URL_RE, codedError, formatCookies, isSafeExternalHttpsUrl, parseCookies } from './wire.js'

const HTTP_ONLY_COOKIES = new Set([
  'HSID',
  'SSID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC',
])

function isExecutable(p) {
  if (!p) return false
  try {
    if (!statSync(p).isFile()) return false
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const CHROME_NAMES = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']
const STATIC_CANDIDATES = [
  join(homedir(), '.local', 'bin', 'chromium'),
  '/usr/local/bin/chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]

/** Locate a usable Chromium/Chrome executable, preferring explicit config then Playwright cache. */
export function findChromium(configuredPath = '') {
  for (const p of [configuredPath, process.env.CHROMIUM_PATH, process.env.CHROME_PATH]) {
    if (isExecutable(p)) return p
  }

  const pwDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), '.cache', 'ms-playwright'),
    '/opt/ms-playwright',
  ]
  for (const root of pwDirs) {
    if (!root || !existsSync(root)) continue
    let entries
    try {
      entries = readdirSync(root).sort().reverse()
    } catch {
      continue
    }
    for (const dir of entries) {
      if (!dir.startsWith('chromium')) continue
      let subs
      try {
        subs = readdirSync(join(root, dir))
      } catch {
        continue
      }
      for (const sub of subs) {
        for (const exe of ['chrome', 'chrome-headless-shell']) {
          const full = join(root, dir, sub, exe)
          if (isExecutable(full)) return full
        }
      }
    }
  }

  for (const p of STATIC_CANDIDATES) if (isExecutable(p)) return p
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    for (const name of CHROME_NAMES) {
      const full = join(dir, name)
      if (isExecutable(full)) return full
    }
  }
  return undefined
}

/** Parse a Cookie header string into CDP Network.setCookies entries for Google + portal domains. */
export function parseCookieHeaderForCdp(cookieHeader, portalHost = '') {
  const out = []
  for (const [name, rawVal] of parseCookies(cookieHeader)) {
    const value = String(rawVal).trim()
    if (!name || !value) continue
    const httpOnly = HTTP_ONLY_COOKIES.has(name) || name.startsWith('__Host-')
    const entry = { name, value, secure: true, path: '/', ...(httpOnly ? { httpOnly: true } : {}) }
    if (name.startsWith('__Host-')) {
      if (!portalHost) continue
      entry.url = `https://${portalHost}/`
    } else {
      entry.domain = '.google.com'
    }
    out.push(entry)
  }
  return out
}

/** Merge CDP cookie objects into an existing Cookie header string; returns { cookie, updated }. */
export function mergeCdpCookies(existingHeader, cdpCookies, portalHost = '') {
  const map = parseCookies(existingHeader)
  const host = String(portalHost ?? '').toLowerCase()
  const updated = new Set()
  const broader = []
  const exact = []
  for (const c of cdpCookies ?? []) {
    const bare = String(c.domain ?? '')
      .toLowerCase()
      .replace(/^\./, '')
    if (!bare || !c.name || !c.value) continue
    if (bare !== 'google.com' && bare !== host && !bare.endsWith('.cloud.google.com')) continue
    if (host && bare === host) exact.push(c)
    else broader.push(c)
  }
  for (const c of [...broader, ...exact]) {
    if (map.get(c.name) !== c.value) {
      map.set(c.name, c.value)
      updated.add(c.name)
    }
  }
  return { cookie: formatCookies(map), updated: [...updated] }
}

/** Minimal CDP JSON-RPC client over Node 24 built-in WebSocket. */
export class CdpClient {
  #ws
  #id = 0
  #pending = new Map()
  #listeners = new Map()

  constructor(ws) {
    this.#ws = ws
    ws.addEventListener('message', (ev) => {
      let msg
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (msg.id && this.#pending.has(msg.id)) {
        const { resolve, reject } = this.#pending.get(msg.id)
        this.#pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        else resolve(msg.result)
      } else if (msg.method && this.#listeners.has(msg.method)) {
        for (const fn of this.#listeners.get(msg.method)) fn(msg.params)
      }
    })
    ws.addEventListener('close', () => {
      const err = new Error('CDP socket closed')
      for (const { reject } of this.#pending.values()) reject(err)
      this.#pending.clear()
      for (const fn of [...(this.#listeners.get('close') ?? [])]) fn(err)
    })
  }

  static async connect(wsUrl, timeoutMs = 10_000, signal) {
    if (signal?.aborted) throw codedError('CDP WebSocket connect aborted', 'ABORTED')
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        ws.removeEventListener('close', onClose)
        signal?.removeEventListener('abort', onAbort)
      }
      const fail = (err) => {
        cleanup()
        try {
          ws.close()
        } catch {}
        reject(err)
      }
      const onOpen = () => {
        cleanup()
        resolve()
      }
      const onError = () => fail(new Error('CDP WebSocket error'))
      const onClose = () => fail(new Error('CDP WebSocket closed before open'))
      const onAbort = () => fail(codedError('CDP WebSocket connect aborted', 'ABORTED'))
      const timer = setTimeout(() => fail(new Error('CDP WebSocket connect timeout')), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
      ws.addEventListener('close', onClose)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    return new CdpClient(ws)
  }

  send(method, params = {}, timeoutMs = 15_000) {
    if (this.#ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket is not open'))
    }
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`CDP ${method} timed out`))
      }, timeoutMs)
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      try {
        this.#ws.send(JSON.stringify({ id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(err)
      }
    })
  }

  sendQuiet(method, params = {}, timeoutMs = 15_000) {
    return this.send(method, params, timeoutMs).catch(() => {})
  }

  on(method, handler) {
    let set = this.#listeners.get(method)
    if (!set) this.#listeners.set(method, (set = new Set()))
    set.add(handler)
    return () => set.delete(handler)
  }

  once(method, timeoutMs = 20_000) {
    if (this.#ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket is not open'))
    }
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        offEvent()
        offClose()
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`CDP event ${method} timed out`))
      }, timeoutMs)
      const offEvent = this.on(method, (params) => {
        cleanup()
        resolve(params)
      })
      const offClose = this.on('close', (err) => {
        cleanup()
        reject(err ?? new Error('CDP socket closed'))
      })
    })
  }

  close() {
    try {
      this.#ws.close()
    } catch {}
  }
}

/** Gracefully SIGTERM a child process (and its POSIX process group), escalating to SIGKILL after graceMs. */
export async function terminateProcess(child, graceMs = 2_000, killImpl = process.kill) {
  if (!child || !child.pid || child.exitCode !== null || child.signalCode != null) return
  const sendSignal = (sig) => {
    if (child.exitCode !== null || child.signalCode != null) return
    if (process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 1 && child.pid !== process.pid) {
      try {
        killImpl(-child.pid, sig)
        return
      } catch {
        // Fall back to direct child.kill when process-group signaling fails.
      }
    }
    child.kill(sig)
  }
  await new Promise((resolve) => {
    let settled = false
    let killTimer = null
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      child.off?.('exit', done)
      resolve()
    }
    const timer = setTimeout(() => {
      try {
        sendSignal('SIGKILL')
      } catch {}
      if (child.exitCode !== null || child.signalCode != null) return done()
      killTimer = setTimeout(done, 500)
      killTimer.unref?.()
    }, graceMs)
    timer.unref?.()
    child.once('exit', done)
    try {
      sendSignal('SIGTERM')
    } catch {
      done()
    }
  })
}

/** Spawn headless Chromium, discover its CDP page target, and connect. Cleans up on error or abort. */
export async function launchChromiumPage({
  chromiumPath = '',
  profileDir,
  extraArgs = [],
  timeoutMs = 15_000,
  spawnImpl = spawn,
  fetchImpl = fetch,
  connectCdp = (wsUrl, sig) => CdpClient.connect(wsUrl, 10_000, sig),
  signal,
}) {
  const bin = findChromium(chromiumPath)
  if (!bin) throw codedError('Chromium binary not found', 'NO_CHROMIUM')
  if (signal?.aborted) throw codedError('Chromium launch aborted', 'ABORTED')

  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(profileDir, 0o700)
  } catch {}
  const child = spawnImpl(
    bin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      ...extraArgs,
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' }
  )
  const onParentExit = () => {
    if (
      process.platform !== 'win32' &&
      Number.isInteger(child.pid) &&
      child.pid > 1 &&
      child.pid !== process.pid &&
      child.exitCode === null &&
      child.signalCode == null
    ) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }
  }
  const detachParentExit = () => process.off('exit', onParentExit)
  process.once('exit', onParentExit)
  child.once('exit', detachParentExit)
  child.once('error', detachParentExit)

  let cdp
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = ''
      const cleanup = () => {
        clearTimeout(timer)
        child.stderr.off('data', onData)
        child.stderr.resume?.()
        child.off('exit', onExit)
        child.off('error', onError)
        signal?.removeEventListener('abort', onAbort)
      }
      const fail = (err) => {
        cleanup()
        reject(err)
      }
      const timer = setTimeout(() => fail(new Error('Chromium startup timed out')), timeoutMs)
      const onData = (chunk) => {
        buf += chunk.toString('utf8')
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
        if (m) {
          cleanup()
          resolve(Number(m[1]))
        }
      }
      const onExit = (code) => fail(new Error(`Chromium exited early (code ${code})`))
      const onError = (err) => fail(new Error(`Failed to spawn Chromium: ${err.message}`))
      const onAbort = () => fail(codedError('Chromium launch aborted', 'ABORTED'))
      child.stderr.on('data', onData)
      child.once('exit', onExit)
      child.once('error', onError)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    if (signal?.aborted) throw codedError('Chromium launch aborted', 'ABORTED')

    const fetchSignal = signal ? AbortSignal.any([AbortSignal.timeout(5_000), signal]) : AbortSignal.timeout(5_000)
    const res = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: fetchSignal })
    if (!res.ok) throw new Error(`CDP /json/list failed with HTTP ${res.status}`)
    const targets = await res.json()
    if (!Array.isArray(targets)) throw new Error('CDP /json/list returned unexpected payload')
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0]
    if (!page?.webSocketDebuggerUrl) throw new Error('No CDP page target available')
    if (signal?.aborted) throw codedError('Chromium launch aborted', 'ABORTED')

    cdp = await connectCdp(page.webSocketDebuggerUrl, signal)
    if (signal?.aborted) throw codedError('Chromium launch aborted', 'ABORTED')
    return { child, cdp }
  } catch (err) {
    cdp?.close()
    await terminateProcess(child)
    throw err
  }
}

/**
 * Spawn headless Chromium with a persistent profile, visit portalUrl to let Google's real JS stack
 * refresh session/HttpOnly cookies, extract them via CDP, and close Chromium cleanly.
 */
export async function refreshViaBrowser({
  portalUrl,
  cookie,
  chromiumPath,
  profileDir,
  timeoutMs = 45_000,
  settleMs = 4_000,
}) {
  if (!portalUrl || !isSafeExternalHttpsUrl(portalUrl)) {
    throw codedError('portalUrl must be a valid external HTTPS URL for browser refresh', 'INVALID_CREDENTIAL')
  }
  const portalHost = new URL(portalUrl).hostname
  const { child, cdp } = await launchChromiumPage({
    chromiumPath,
    profileDir,
    timeoutMs: Math.min(timeoutMs, 15_000),
  })

  try {
    await cdp.send('Network.enable')
    await cdp.send('Page.enable')
    if (cookie) {
      const seed = parseCookieHeaderForCdp(cookie, portalHost)
      if (seed.length) await cdp.send('Network.setCookies', { cookies: seed })
    }

    const loaded = cdp.once('Page.loadEventFired', Math.min(timeoutMs, 25_000)).catch(() => undefined)
    await cdp.send('Page.navigate', { url: portalUrl })
    await loaded
    await new Promise((r) => setTimeout(r, settleMs))

    const loc = await cdp.send('Runtime.evaluate', { expression: 'window.location.href', returnByValue: true })
    const finalUrl = String(loc?.result?.value ?? '')
    let finalHost = ''
    try {
      finalHost = new URL(finalUrl).hostname.toLowerCase()
    } catch {}
    if (
      finalHost === 'accounts.google.com' ||
      (finalHost && finalHost !== portalHost && !PORTAL_URL_RE.test(finalUrl))
    ) {
      throw codedError(`Google redirected to interactive sign-in (${finalUrl.split('?')[0]})`, 'AUTH_INTERACTIVE')
    }
    if (!finalHost) {
      throw codedError('Headless Chromium did not reach the portal page', 'AUTH_INTERACTIVE')
    }

    const { cookies } = await cdp.send('Network.getAllCookies')
    const merged = mergeCdpCookies(cookie, cookies, portalHost)
    await cdp.sendQuiet('Browser.close')
    return { cookie: merged.cookie, updated: merged.updated, finalUrl }
  } finally {
    cdp.close()
    await terminateProcess(child)
  }
}
