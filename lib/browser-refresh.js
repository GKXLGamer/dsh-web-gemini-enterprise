// On-demand headless Chromium cookie refresher using raw CDP over Node 24's built-in WebSocket.
// Zero external npm dependencies; spawns Chromium only when HTTP RotateCookies fails and exits cleanly.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PLAYWRIGHT_DIRS = [
  () => process.env.PLAYWRIGHT_BROWSERS_PATH,
  () => join(homedir(), '.cache', 'ms-playwright'),
  () => '/opt/ms-playwright',
]

const STATIC_CANDIDATES = [
  () => join(homedir(), '.local', 'bin', 'chromium'),
  () => '/usr/local/bin/chromium',
  () => '/usr/bin/chromium',
  () => '/usr/bin/chromium-browser',
  () => '/usr/bin/google-chrome',
  () => '/usr/bin/google-chrome-stable',
  () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  () => '/Applications/Chromium.app/Contents/MacOS/Chromium',
]

/** Locate a usable Chromium/Chrome executable, preferring explicit config then Playwright cache. */
export function findChromium(configuredPath = '') {
  const direct = [configuredPath, process.env.CHROMIUM_PATH, process.env.CHROME_PATH].filter(Boolean)
  for (const p of direct) if (existsSync(p)) return p

  for (const dirFn of PLAYWRIGHT_DIRS) {
    const root = dirFn()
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
          if (existsSync(full)) return full
        }
      }
    }
  }

  for (const fn of STATIC_CANDIDATES) {
    const p = fn()
    if (p && existsSync(p)) return p
  }
  return undefined
}

/** Parse a Cookie header string into CDP Network.setCookies entries for Google + portal domains. */
export function parseCookieHeaderForCdp(cookieHeader, portalHost = '') {
  const out = []
  for (const part of String(cookieHeader ?? '').split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    const value = part.slice(eq + 1).trim()
    if (!name || !value) continue
    const entry = { name, value, secure: true, path: '/' }
    if (name.startsWith('__Host-') && portalHost) entry.url = `https://${portalHost}/`
    else if (name.startsWith('__Host-')) continue
    else entry.domain = '.google.com'
    out.push(entry)
  }
  return out
}

/** Minimal CDP JSON-RPC client over Node 24 built-in WebSocket. */
export class CdpClient {
  #ws
  #id = 0
  #pending = new Map()
  #listeners = new Map()
  #onceWaiters = new Set()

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
      for (const cancel of [...this.#onceWaiters]) cancel(err)
      this.#onceWaiters.clear()
      for (const fn of [...(this.#listeners.get('close') ?? [])]) fn()
    })
  }

  static async connect(wsUrl, timeoutMs = 10_000) {
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {}
        reject(new Error('CDP WebSocket connect timeout'))
      }, timeoutMs)
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true }
      )
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(new Error('CDP WebSocket error'))
        },
        { once: true }
      )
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
      let set = this.#listeners.get(method)
      if (!set) this.#listeners.set(method, (set = new Set()))
      const cleanup = () => {
        clearTimeout(timer)
        set.delete(handler)
        this.#onceWaiters.delete(onClose)
      }
      const onClose = (err) => {
        cleanup()
        reject(err)
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(new Error(`CDP event ${method} timed out`))
      }, timeoutMs)
      const handler = (params) => {
        cleanup()
        resolve(params)
      }
      set.add(handler)
      this.#onceWaiters.add(onClose)
    })
  }

  close() {
    try {
      this.#ws.close()
    } catch {}
  }
}

const LOGIN_URL_RE = /^https:\/\/accounts\.google\.com\/(v3\/signin|ServiceLogin|InteractiveLogin|AccountChooser)/i

/** Merge CDP cookie objects into an existing Cookie header string; returns { cookie, updated }. */
export function mergeCdpCookies(existingHeader, cdpCookies, portalHost = '') {
  const map = new Map()
  for (const part of String(existingHeader ?? '').split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) map.set(part.slice(0, eq).trim(), part.slice(eq + 1))
  }
  const host = String(portalHost ?? '').toLowerCase()
  const updated = []
  for (const c of cdpCookies ?? []) {
    const domain = String(c.domain ?? '').toLowerCase()
    const relevant =
      domain === '.google.com' ||
      domain === 'google.com' ||
      (host && (domain === host || domain === `.${host}`)) ||
      domain.endsWith('.cloud.google.com')
    if (!relevant || !c.name || !c.value) continue
    if (map.get(c.name) !== c.value) {
      map.set(c.name, c.value)
      updated.push(c.name)
    }
  }
  return { cookie: [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; '), updated }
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
  const bin = findChromium(chromiumPath)
  if (!bin) throw Object.assign(new Error('Chromium binary not found'), { code: 'NO_CHROMIUM' })
  if (!portalUrl)
    throw Object.assign(new Error('portalUrl is required for browser refresh'), { code: 'INVALID_CREDENTIAL' })

  const portalHost = new URL(portalUrl).hostname
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })

  const child = spawn(
    bin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  )

  let cdp
  try {
    const port = await new Promise((resolve, reject) => {
      let buf = ''
      const cleanup = () => {
        clearTimeout(timer)
        child.stderr.off('data', onData)
        child.off('exit', onExit)
        child.off('error', onError)
      }
      const timer = setTimeout(
        () => {
          cleanup()
          reject(new Error('Chromium startup timed out'))
        },
        Math.min(timeoutMs, 15_000)
      )
      const onData = (chunk) => {
        buf += chunk.toString('utf8')
        const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
        if (m) {
          cleanup()
          resolve(Number(m[1]))
        }
      }
      const onExit = (code) => {
        cleanup()
        reject(new Error(`Chromium exited early (code ${code})`))
      }
      const onError = (err) => {
        cleanup()
        reject(new Error(`Failed to spawn Chromium: ${err.message}`))
      }
      child.stderr.on('data', onData)
      child.once('exit', onExit)
      child.once('error', onError)
    })

    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000) })
    if (!res.ok) throw new Error(`CDP /json/list failed with HTTP ${res.status}`)
    const targets = await res.json()
    if (!Array.isArray(targets)) throw new Error('CDP /json/list returned unexpected payload')
    const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0]
    if (!page?.webSocketDebuggerUrl) throw new Error('No CDP page target available')

    cdp = await CdpClient.connect(page.webSocketDebuggerUrl)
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
    if (LOGIN_URL_RE.test(finalUrl)) {
      throw Object.assign(new Error(`Google redirected to interactive sign-in (${finalUrl.split('?')[0]})`), {
        code: 'AUTH_INTERACTIVE',
      })
    }

    const { cookies } = await cdp.send('Network.getAllCookies')
    const merged = mergeCdpCookies(cookie, cookies, portalHost)
    await cdp.send('Browser.close').catch(() => {})
    cdp.close()
    cdp = undefined

    return { cookie: merged.cookie, updated: merged.updated, finalUrl }
  } finally {
    cdp?.close()
    if (child.exitCode === null && child.signalCode == null) {
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL')
          } catch {}
          resolve()
        }, 2_000)
        child.once('exit', () => {
          clearTimeout(t)
          resolve()
        })
        try {
          child.kill('SIGTERM')
        } catch {
          clearTimeout(t)
          resolve()
        }
      })
    }
  }
}
