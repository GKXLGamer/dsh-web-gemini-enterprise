// Interactive embedded Chromium session over raw CDP (Node 24 built-in WebSocket, zero npm deps).
// Streams JPEG screencast frames to the Settings UI, forwards mouse/keyboard input, and auto-captures
// portalUrl, HttpOnly Google session cookies, and the discoveryengine API key on normal sign-in.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'

import { CdpClient, findChromium, mergeCdpCookies, parseCookieHeaderForCdp } from './browser-refresh.js'
import { isSafeExternalHttpsUrl } from './wire.js'

const VIEWPORT_W = 1080
const VIEWPORT_H = 680
const IDLE_TIMEOUT_MS = 180_000
const PORTAL_URL_RE = /^https:\/\/[^/\s'"]+?\/u\/\d+\/home\/cid\/[\w-]+/
const API_KEY_RE = /discoveryengine\S*?[?&]key=(AIza[\w-]{35})/
const REQUIRED_COOKIES = ['HSID', 'SSID', 'SAPISID', '__Secure-1PSID']

const PERF_KEY_EXPR = `(() => {
  const urls = performance.getEntriesByType('resource').map((e) => e.name).join(' ');
  const m = urls.match(/discoveryengine\\S*?[?&]key=(AIza[\\w-]{35})/) ||
    document.documentElement.innerHTML.match(/discoveryengine\\S*?[?&]key=(AIza[\\w-]{35})/);
  return m ? m[1] : '';
})()`

function hostOf(url) {
  try {
    return new URL(String(url ?? '').trim()).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function originOf(url) {
  try {
    return new URL(String(url ?? '').trim()).origin.toLowerCase()
  } catch {
    return ''
  }
}

function isGoogleHost(host) {
  return host === 'google.com' || host.endsWith('.google.com') || host.endsWith('.googleapis.com')
}

function canSeedCookie(targetUrl, configuredPortalUrl) {
  if (!targetUrl) return false
  const targetHost = hostOf(targetUrl)
  if (!targetHost) return false
  if (isGoogleHost(targetHost)) return true
  const portalOrigin = originOf(configuredPortalUrl)
  return Boolean(portalOrigin && originOf(targetUrl) === portalOrigin)
}

function normalizeNavUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!s || s === 'about:blank') return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https:\/\//i.test(s)) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}:\d+(?:\/|$)/i.test(s)) return ''
  }
  const candidate = /^https:\/\//i.test(s) ? s : `https://${s}`
  return isSafeExternalHttpsUrl(candidate) ? candidate : ''
}

export class LiveBrowserSession {
  #cfg
  #onAuthCaptured
  #spawnImpl
  #fetchImpl
  #connectCdp
  #child = null
  #cdp = null
  #starting = null
  #stopRequested = false
  #idleTimer = null
  #frameSeq = 0
  #frameData = ''
  #url = ''
  #title = ''
  #capturedKey = ''
  #lastAuthSig = ''
  #auth = { captured: false, portalUrl: '', hasApiKey: false, cookieCount: 0 }
  #checkingAuth = false
  #recheckAuth = false

  constructor({
    chromiumPath = '',
    profileDir,
    portalUrl = '',
    onAuthCaptured,
    spawnImpl = spawn,
    fetchImpl = fetch,
    connectCdp = (wsUrl) => CdpClient.connect(wsUrl),
  }) {
    this.#cfg = { chromiumPath, profileDir, portalUrl }
    this.#onAuthCaptured = onAuthCaptured
    this.#spawnImpl = spawnImpl
    this.#fetchImpl = fetchImpl
    this.#connectCdp = connectCdp
  }

  #touchIdle() {
    if (this.#idleTimer) clearTimeout(this.#idleTimer)
    this.#idleTimer = setTimeout(() => {
      this.stop().catch(() => {})
    }, IDLE_TIMEOUT_MS)
    this.#idleTimer.unref?.()
  }

  get running() {
    return Boolean(this.#cdp)
  }

  getState({ sinceSeq = 0 } = {}) {
    if (this.#cdp) this.#touchIdle()
    const includeFrame = Boolean(this.#frameData) && this.#frameSeq !== Number(sinceSeq || 0)
    return {
      ok: true,
      running: this.running,
      url: this.#url,
      title: this.#title,
      width: VIEWPORT_W,
      height: VIEWPORT_H,
      frameSeq: this.#frameSeq,
      ...(includeFrame ? { frame: this.#frameData } : {}),
      auth: { ...this.#auth },
    }
  }

  #resetIfCurrent(child, cdp) {
    if (child && this.#child !== child) return
    if (cdp && this.#cdp !== cdp) return
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = null
    }
    const activeCdp = this.#cdp
    this.#cdp = null
    if (activeCdp && activeCdp !== cdp) {
      try {
        activeCdp.close()
      } catch {}
    }
    this.#child = null
    this.#frameData = ''
    this.#frameSeq = 0
  }

  async start({ url = '', seedCookie = '', portalUrl = '' } = {}) {
    const targetUrl = normalizeNavUrl(url)
    const configuredPortal = portalUrl || this.#cfg.portalUrl || ''
    if (this.#cdp) {
      this.#touchIdle()
      if (targetUrl && targetUrl !== this.#url) {
        await this.#cdp.send('Page.navigate', { url: targetUrl }).catch(() => {})
        this.#url = targetUrl
      }
      await this.#checkAuth().catch(() => {})
      return this.getState({ sinceSeq: 0 })
    }
    if (this.#starting) {
      await this.#starting
      if (!this.#stopRequested && targetUrl && this.#cdp) {
        await this.#cdp.send('Page.navigate', { url: targetUrl }).catch(() => {})
      }
      return this.getState({ sinceSeq: 0 })
    }
    this.#stopRequested = false
    this.#starting = this.#launch(targetUrl, seedCookie, configuredPortal)
    try {
      await this.#starting
    } finally {
      this.#starting = null
    }
    if (this.#stopRequested) {
      this.#stopRequested = false
      await this.#teardown()
    }
    return this.getState({ sinceSeq: 0 })
  }

  async #launch(targetUrl, seedCookie, configuredPortal) {
    const bin = findChromium(this.#cfg.chromiumPath)
    if (!bin) throw Object.assign(new Error('Chromium binary not found on host'), { code: 'NO_CHROMIUM' })
    mkdirSync(this.#cfg.profileDir, { recursive: true, mode: 0o700 })

    const child = this.#spawnImpl(
      bin,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check',
        `--window-size=${VIEWPORT_W},${VIEWPORT_H}`,
        '--remote-debugging-port=0',
        `--user-data-dir=${this.#cfg.profileDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    )
    this.#child = child

    try {
      const port = await new Promise((resolve, reject) => {
        let buf = ''
        const cleanup = () => {
          clearTimeout(timer)
          child.stderr.off('data', onData)
          child.off('exit', onExit)
          child.off('error', onError)
        }
        const timer = setTimeout(() => {
          cleanup()
          reject(new Error('Chromium startup timed out'))
        }, 15_000)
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
      if (this.#stopRequested) {
        await this.#teardown()
        return
      }

      const res = await this.#fetchImpl(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(5_000),
      })
      if (!res.ok) throw new Error(`CDP /json/list failed with HTTP ${res.status}`)
      const targets = await res.json()
      if (!Array.isArray(targets)) throw new Error('CDP /json/list returned unexpected payload')
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0]
      if (!page?.webSocketDebuggerUrl) throw new Error('No CDP page target available')
      if (this.#stopRequested) {
        await this.#teardown()
        return
      }

      const cdp = await this.#connectCdp(page.webSocketDebuggerUrl)
      this.#cdp = cdp
      if (this.#stopRequested) {
        await this.#teardown()
        return
      }
      child.once('exit', () => this.#resetIfCurrent(child, null))
      cdp.on?.('close', () => this.#resetIfCurrent(null, cdp))
      this.#touchIdle()

      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: VIEWPORT_W,
        height: VIEWPORT_H,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await cdp.send('Network.enable')
      await cdp.send('Page.enable')

      if (seedCookie && canSeedCookie(targetUrl, configuredPortal)) {
        const seed = parseCookieHeaderForCdp(seedCookie, hostOf(targetUrl))
        if (seed.length) await cdp.send('Network.setCookies', { cookies: seed }).catch(() => {})
      }

      cdp.on('Page.screencastFrame', (params) => {
        if (params?.data) {
          this.#frameData = `data:image/jpeg;base64,${params.data}`
          this.#frameSeq++
        }
        if (params?.sessionId !== undefined) {
          cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
        }
      })

      cdp.on('Network.requestWillBeSent', (params) => {
        const reqUrl = String(params?.request?.url ?? '')
        const m = reqUrl.match(API_KEY_RE)
        if (m && m[1] !== this.#capturedKey) {
          this.#capturedKey = m[1]
          this.#checkAuth().catch(() => {})
        }
      })

      const onNav = (params) => {
        const u = params?.frame?.parentId ? '' : String(params?.frame?.url ?? params?.url ?? '')
        if (u && u !== 'about:blank') {
          this.#url = u
          if (PORTAL_URL_RE.test(u)) this.#checkAuth().catch(() => {})
        }
      }
      cdp.on('Page.frameNavigated', onNav)
      cdp.on('Page.navigatedWithinDocument', onNav)
      cdp.on('Page.loadEventFired', () => {
        this.#syncMeta().catch(() => {})
      })

      await cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 72,
        maxWidth: VIEWPORT_W,
        maxHeight: VIEWPORT_H,
        everyNthFrame: 1,
      })

      if (targetUrl) {
        this.#url = targetUrl
        await cdp.send('Page.navigate', { url: targetUrl })
      } else {
        await cdp.send('Page.navigate', { url: 'about:blank' })
      }
      if (this.#stopRequested) {
        await this.#teardown()
      }
    } catch (err) {
      await this.#teardown()
      throw err
    }
  }

  async #syncMeta() {
    if (!this.#cdp) return
    const res = await this.#cdp
      .send('Runtime.evaluate', {
        expression: 'JSON.stringify({ url: location.href, title: document.title })',
        returnByValue: true,
      })
      .catch(() => null)
    try {
      const parsed = JSON.parse(String(res?.result?.value ?? '{}'))
      if (parsed.url) this.#url = parsed.url
      if (typeof parsed.title === 'string') this.#title = parsed.title
    } catch {}
    if (PORTAL_URL_RE.test(this.#url)) await this.#checkAuth()
  }

  async #checkAuth() {
    if (!this.#cdp) return
    if (this.#checkingAuth) {
      this.#recheckAuth = true
      return
    }
    this.#checkingAuth = true
    try {
      do {
        this.#recheckAuth = false
        const loc = await this.#cdp
          .send('Runtime.evaluate', { expression: 'window.location.href', returnByValue: true })
          .catch(() => null)
        const currentUrl = String(loc?.result?.value ?? this.#url ?? '')
        if (currentUrl) this.#url = currentUrl
        const cleanPortalUrl = currentUrl.match(PORTAL_URL_RE)?.[0]
        if (!cleanPortalUrl) continue

        let apiKey = this.#capturedKey
        if (!apiKey) {
          const evalRes = await this.#cdp
            .send('Runtime.evaluate', { expression: PERF_KEY_EXPR, returnByValue: true })
            .catch(() => null)
          apiKey = String(evalRes?.result?.value ?? '').trim()
          if (apiKey) this.#capturedKey = apiKey
        }

        const { cookies } = await this.#cdp.send('Network.getAllCookies')
        const merged = mergeCdpCookies('', cookies, hostOf(cleanPortalUrl))
        const names = new Set(merged.updated)
        const missing = REQUIRED_COOKIES.filter((n) => !names.has(n))
        if (!merged.cookie || missing.length) continue

        const sig = createHash('sha256')
          .update(cleanPortalUrl)
          .update('\0')
          .update(apiKey)
          .update('\0')
          .update(merged.cookie)
          .digest('hex')
        this.#auth = {
          captured: true,
          portalUrl: cleanPortalUrl,
          hasApiKey: Boolean(apiKey),
          cookieCount: merged.updated.length,
        }
        if (sig !== this.#lastAuthSig) {
          this.#lastAuthSig = sig
          await this.#onAuthCaptured?.({
            portalUrl: cleanPortalUrl,
            apiKey,
            cookie: merged.cookie,
            cookieCount: merged.updated.length,
          })
        }
      } while (this.#recheckAuth && this.#cdp)
    } finally {
      this.#checkingAuth = false
    }
  }

  async input(ev = {}) {
    if (!this.#cdp) return { ok: false, running: false, message: 'Browser is not running' }
    this.#touchIdle()
    const type = String(ev.type ?? '')
    const x = Math.max(0, Math.min(VIEWPORT_W, Number(ev.x ?? 0)))
    const y = Math.max(0, Math.min(VIEWPORT_H, Number(ev.y ?? 0)))
    const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left'
    const modifiers = Number(ev.modifiers ?? 0)

    if (type === 'mouseDown') {
      await this.#cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        clickCount: Number(ev.clickCount ?? 1),
        modifiers,
      })
    } else if (type === 'mouseUp') {
      await this.#cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        clickCount: Number(ev.clickCount ?? 1),
        modifiers,
      })
    } else if (type === 'mouseMove') {
      await this.#cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, modifiers })
    } else if (type === 'wheel') {
      await this.#cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: Number(ev.deltaX ?? 0),
        deltaY: Number(ev.deltaY ?? 0),
        modifiers,
      })
    } else if (type === 'keyDown' || type === 'keyUp') {
      await this.#cdp.send('Input.dispatchKeyEvent', {
        type,
        key: String(ev.key ?? ''),
        code: String(ev.code ?? ''),
        windowsVirtualKeyCode: Number(ev.keyCode ?? 0),
        nativeVirtualKeyCode: Number(ev.keyCode ?? 0),
        modifiers,
        ...(type === 'keyDown' && typeof ev.text === 'string' && ev.text ? { text: ev.text } : {}),
      })
    } else if (type === 'insertText' && typeof ev.text === 'string') {
      await this.#cdp.send('Input.insertText', { text: ev.text })
    } else if (type === 'navigate') {
      const target = normalizeNavUrl(ev.url)
      if (target) {
        this.#url = target
        await this.#cdp.send('Page.navigate', { url: target })
      }
    } else if (type === 'reload') {
      await this.#cdp.send('Page.reload')
    } else if (type === 'back') {
      await this.#cdp.send('Runtime.evaluate', { expression: 'history.back()' }).catch(() => {})
    }
    if (type !== 'mouseMove' && type !== 'wheel') {
      await this.#checkAuth().catch(() => {})
    }
    return this.getState({ sinceSeq: ev.sinceSeq ?? 0 })
  }

  async stop() {
    if (this.#starting) {
      this.#stopRequested = true
      await this.#starting.catch(() => {})
    }
    this.#stopRequested = false
    return this.#teardown()
  }

  async #teardown() {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = null
    }
    const cdp = this.#cdp
    this.#cdp = null
    if (cdp) {
      await cdp.send('Page.stopScreencast').catch(() => {})
      await cdp.send('Browser.close').catch(() => {})
      cdp.close()
    }
    const child = this.#child
    this.#child = null
    if (child && child.exitCode === null && child.signalCode == null) {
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
    this.#frameData = ''
    this.#frameSeq = 0
    return { ok: true, running: false }
  }
}
