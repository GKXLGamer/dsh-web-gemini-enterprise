// Interactive embedded Chromium session over raw CDP (Node 24 built-in WebSocket, zero npm deps).
// Streams JPEG screencast frames to the Settings UI, forwards mouse/keyboard input, and auto-captures
// portalUrl, HttpOnly Google session cookies, and the discoveryengine API key on normal sign-in.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'

import { CdpClient, findChromium, mergeCdpCookies, parseCookieHeaderForCdp } from './browser-refresh.js'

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

function normalizeNavUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s) || s === 'about:blank') return s
  return `https://${s}`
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
    onAuthCaptured,
    spawnImpl = spawn,
    fetchImpl = fetch,
    connectCdp = (wsUrl) => CdpClient.connect(wsUrl),
  }) {
    this.#cfg = { chromiumPath, profileDir }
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

  async start({ url = '', seedCookie = '' } = {}) {
    const targetUrl = normalizeNavUrl(url)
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
      if (targetUrl && this.#cdp) {
        await this.#cdp.send('Page.navigate', { url: targetUrl }).catch(() => {})
      }
      return this.getState({ sinceSeq: 0 })
    }
    this.#starting = this.#launch(targetUrl, seedCookie)
    try {
      await this.#starting
    } finally {
      this.#starting = null
    }
    return this.getState({ sinceSeq: 0 })
  }

  async #launch(targetUrl, seedCookie) {
    const bin = findChromium(this.#cfg.chromiumPath)
    if (!bin) throw Object.assign(new Error('Chromium binary not found on host'), { code: 'NO_CHROMIUM' })
    mkdirSync(this.#cfg.profileDir, { recursive: true })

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
        const timer = setTimeout(() => reject(new Error('Chromium startup timed out')), 15_000)
        const onData = (chunk) => {
          buf += chunk.toString('utf8')
          const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)
          if (m) {
            clearTimeout(timer)
            child.stderr.off('data', onData)
            resolve(Number(m[1]))
          }
        }
        child.stderr.on('data', onData)
        child.once('exit', (code) => {
          clearTimeout(timer)
          reject(new Error(`Chromium exited early (code ${code})`))
        })
      })

      const targets = await this.#fetchImpl(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(5_000),
      }).then((r) => r.json())
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? targets[0]
      if (!page?.webSocketDebuggerUrl) throw new Error('No CDP page target available')

      const cdp = await this.#connectCdp(page.webSocketDebuggerUrl)
      this.#cdp = cdp
      this.#touchIdle()

      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: VIEWPORT_W,
        height: VIEWPORT_H,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await cdp.send('Network.enable')
      await cdp.send('Page.enable')

      if (seedCookie) {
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
    } catch (err) {
      await this.stop()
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

        const sig = `${cleanPortalUrl}|${Boolean(apiKey)}|${merged.cookie.length}`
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
    await this.#checkAuth().catch(() => {})
    return this.getState({ sinceSeq: ev.sinceSeq ?? 0 })
  }

  async stop() {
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
    if (child && child.exitCode === null) {
      child.kill('SIGTERM')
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
      })
    }
    this.#frameData = ''
    this.#frameSeq = 0
    return { ok: true, running: false }
  }
}
