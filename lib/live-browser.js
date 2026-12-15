// Interactive embedded Chromium session over raw CDP (Node 24 built-in WebSocket, zero npm deps).
// Streams JPEG screencast frames to the Settings UI, forwards mouse/keyboard input, and auto-captures
// portalUrl, HttpOnly Google session cookies, and the discoveryengine API key on normal sign-in.
import { createHash } from 'node:crypto'

import { launchChromiumPage, mergeCdpCookies, parseCookieHeaderForCdp, terminateProcess } from './browser-refresh.js'
import { API_KEY_RE, PORTAL_URL_RE, REQUIRED_SESSION_COOKIES, isSafeExternalHttpsUrl } from './wire.js'

const VIEWPORT_W = 1080
const VIEWPORT_H = 680
const IDLE_TIMEOUT_MS = 180_000

const DISCOVERY_KEY_RE = new RegExp(`discoveryengine\\S*?[?&]key=(${API_KEY_RE.source})`)
const PERF_KEY_EXPR = `(() => {
  const re = /${DISCOVERY_KEY_RE.source}/;
  const urls = performance.getEntriesByType('resource').map((e) => e.name).join(' ');
  return urls.match(re)?.[1] ?? document.documentElement?.innerHTML?.match(re)?.[1] ?? '';
})()`

function parseUrl(raw) {
  try {
    return new URL(String(raw ?? '').trim())
  } catch {
    return null
  }
}

function canSeedCookie(targetUrl, configuredPortalUrl) {
  const target = parseUrl(targetUrl)
  if (!target || target.protocol !== 'https:') return false
  if (target.hostname.toLowerCase() === 'accounts.google.com') return true
  const portal = parseUrl(configuredPortalUrl)
  return Boolean(portal && target.origin.toLowerCase() === portal.origin.toLowerCase())
}

function normalizeNavUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!s || s === 'about:blank') return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^https:\/\//i.test(s) && !/^[a-z0-9.-]+\.[a-z]{2,}:\d+(?:\/|$)/i.test(s)) {
    return ''
  }
  const candidate = /^https:\/\//i.test(s) ? s : `https://${s}`
  return isSafeExternalHttpsUrl(candidate) ? candidate : ''
}

const clamp = (v, max) => Math.max(0, Math.min(max, Number(v ?? 0)))
const mouseCoords = (ev) => ({
  x: clamp(ev.x, VIEWPORT_W),
  y: clamp(ev.y, VIEWPORT_H),
  modifiers: Number(ev.modifiers ?? 0),
})
const mousePress = (cdpType) => (cdp, ev) =>
  cdp.send('Input.dispatchMouseEvent', {
    type: cdpType,
    ...mouseCoords(ev),
    button: ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left',
    clickCount: Number(ev.clickCount ?? 1),
  })
const keyEvent = (type) => (cdp, ev) =>
  cdp.send('Input.dispatchKeyEvent', {
    type,
    key: String(ev.key ?? ''),
    code: String(ev.code ?? ''),
    windowsVirtualKeyCode: Number(ev.keyCode ?? 0),
    nativeVirtualKeyCode: Number(ev.keyCode ?? 0),
    modifiers: Number(ev.modifiers ?? 0),
    ...(type === 'keyDown' && typeof ev.text === 'string' && ev.text ? { text: ev.text } : {}),
  })

const INPUT_HANDLERS = {
  mouseDown: mousePress('mousePressed'),
  mouseUp: mousePress('mouseReleased'),
  mouseMove: (cdp, ev) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...mouseCoords(ev) }),
  wheel: (cdp, ev) =>
    cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      ...mouseCoords(ev),
      deltaX: Number(ev.deltaX ?? 0),
      deltaY: Number(ev.deltaY ?? 0),
    }),
  keyDown: keyEvent('keyDown'),
  keyUp: keyEvent('keyUp'),
  insertText: (cdp, ev) => (typeof ev.text === 'string' ? cdp.send('Input.insertText', { text: ev.text }) : null),
  navigate: (cdp, ev, setUrl) => {
    const target = normalizeNavUrl(ev.url)
    if (!target) return
    setUrl(target)
    return cdp.send('Page.navigate', { url: target })
  },
  reload: (cdp) => cdp.send('Page.reload'),
  back: (cdp) => cdp.send('Runtime.evaluate', { expression: 'history.back()' }).catch(() => {}),
}

export class LiveBrowserSession {
  #cfg
  #onAuthCaptured
  #launchOpts
  #child = null
  #cdp = null
  #starting = null
  #launchAbort = null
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

  constructor({ chromiumPath = '', profileDir, portalUrl = '', onAuthCaptured, spawnImpl, fetchImpl, connectCdp }) {
    this.#cfg = { chromiumPath, profileDir, portalUrl }
    this.#onAuthCaptured = onAuthCaptured
    this.#launchOpts = {
      ...(spawnImpl ? { spawnImpl } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(connectCdp ? { connectCdp } : {}),
    }
  }

  #resolvePortalUrl(override) {
    if (override) return override
    const p = this.#cfg.portalUrl
    return typeof p === 'function' ? p() : p || ''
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

  get active() {
    return Boolean(this.#cdp || this.#starting)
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

  #clearSessionState() {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = null
    }
    this.#cdp = null
    this.#child = null
    this.#frameData = ''
    this.#frameSeq = 0
    this.#url = ''
    this.#title = ''
    this.#capturedKey = ''
    this.#lastAuthSig = ''
    this.#auth = { captured: false, portalUrl: '', hasApiKey: false, cookieCount: 0 }
  }

  #resetIfCurrent(child, cdp) {
    if ((child && this.#child !== child) || (cdp && this.#cdp !== cdp)) return
    const activeCdp = this.#cdp
    this.#clearSessionState()
    if (activeCdp && activeCdp !== cdp) activeCdp.close()
  }

  async start({ url = '', seedCookie = '', portalUrl = '' } = {}) {
    const targetUrl = normalizeNavUrl(url)
    const configuredPortal = this.#resolvePortalUrl(portalUrl)
    if (this.#starting) {
      const abortSignal = this.#launchAbort?.signal
      try {
        await this.#starting
      } catch (err) {
        if (!abortSignal?.aborted) throw err
      }
      if (targetUrl && this.#cdp) {
        await this.#cdp.send('Page.navigate', { url: targetUrl }).catch(() => {})
        this.#url = targetUrl
      }
      return this.getState({ sinceSeq: 0 })
    }
    if (this.#cdp) {
      this.#touchIdle()
      if (targetUrl && targetUrl !== this.#url) {
        await this.#cdp.send('Page.navigate', { url: targetUrl }).catch(() => {})
        this.#url = targetUrl
      }
      await this.#checkAuth().catch(() => {})
      return this.getState({ sinceSeq: 0 })
    }
    const ac = new AbortController()
    this.#launchAbort = ac
    this.#starting = this.#launch(targetUrl, seedCookie, configuredPortal, ac.signal)
    try {
      await this.#starting
    } catch (err) {
      if (!ac.signal.aborted) throw err
    } finally {
      if (this.#launchAbort === ac) this.#launchAbort = null
      this.#starting = null
    }
    return this.getState({ sinceSeq: 0 })
  }

  async #launch(targetUrl, seedCookie, configuredPortal, signal) {
    const { child, cdp } = await launchChromiumPage({
      chromiumPath: this.#cfg.chromiumPath,
      profileDir: this.#cfg.profileDir,
      extraArgs: ['--disable-blink-features=AutomationControlled', `--window-size=${VIEWPORT_W},${VIEWPORT_H}`],
      ...this.#launchOpts,
      signal,
    })
    this.#child = child
    this.#cdp = cdp

    try {
      if (signal.aborted) throw new Error('Chromium launch aborted')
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
      if (signal.aborted) throw new Error('Chromium launch aborted')

      if (seedCookie && canSeedCookie(targetUrl, configuredPortal)) {
        const portalHost = parseUrl(configuredPortal)?.hostname ?? ''
        const targetHost = parseUrl(targetUrl)?.hostname ?? ''
        const seedHost = portalHost || (targetHost.toLowerCase() === 'accounts.google.com' ? '' : targetHost)
        const seed = parseCookieHeaderForCdp(seedCookie, seedHost)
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
        const m = String(params?.request?.url ?? '').match(DISCOVERY_KEY_RE)
        if (m && m[1] !== this.#capturedKey) {
          this.#capturedKey = m[1]
          this.#checkAuth().catch(() => {})
        }
      })

      let mainFrameId = ''
      cdp.on('Page.frameNavigated', (params) => {
        if (params?.frame?.parentId) return
        if (params?.frame?.id) mainFrameId = params.frame.id
        const u = String(params?.frame?.url ?? '')
        if (u && u !== 'about:blank') {
          this.#url = u
          if (PORTAL_URL_RE.test(u)) this.#checkAuth(u).catch(() => {})
        }
      })
      cdp.on('Page.navigatedWithinDocument', (params) => {
        if (mainFrameId && params?.frameId && params.frameId !== mainFrameId) return
        const u = String(params?.url ?? '')
        if (u && u !== 'about:blank') {
          this.#url = u
          if (PORTAL_URL_RE.test(u)) this.#checkAuth(u).catch(() => {})
        }
      })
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

      if (signal.aborted) throw new Error('Chromium launch aborted')
      if (targetUrl) {
        this.#url = targetUrl
        await cdp.send('Page.navigate', { url: targetUrl })
      }
      if (signal.aborted) throw new Error('Chromium launch aborted')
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
    if (PORTAL_URL_RE.test(this.#url)) await this.#checkAuth(this.#url)
  }

  async #checkAuth(knownUrl = '') {
    if (!this.#cdp) return
    if (this.#checkingAuth) {
      this.#recheckAuth = true
      return
    }
    this.#checkingAuth = true
    try {
      let urlHint = knownUrl
      do {
        const cdp = this.#cdp
        if (!cdp) break
        this.#recheckAuth = false
        let currentUrl = urlHint
        urlHint = ''
        if (!currentUrl) {
          const loc = await cdp
            .send('Runtime.evaluate', { expression: 'window.location.href', returnByValue: true })
            .catch(() => null)
          if (this.#cdp !== cdp) break
          currentUrl = String(loc?.result?.value ?? this.#url ?? '')
        }
        if (currentUrl) this.#url = currentUrl
        const cleanPortalUrl = currentUrl.match(PORTAL_URL_RE)?.[0]
        if (!cleanPortalUrl) continue
        const configuredPortal = this.#resolvePortalUrl()
        if (configuredPortal) {
          const expectedOrigin = parseUrl(configuredPortal)?.origin?.toLowerCase()
          const actualOrigin = parseUrl(cleanPortalUrl)?.origin?.toLowerCase()
          if (expectedOrigin && actualOrigin !== expectedOrigin) continue
        }

        let apiKey = this.#capturedKey
        if (!apiKey) {
          const evalRes = await cdp
            .send('Runtime.evaluate', { expression: PERF_KEY_EXPR, returnByValue: true })
            .catch(() => null)
          if (this.#cdp !== cdp) break
          apiKey = String(evalRes?.result?.value ?? '').trim()
          if (apiKey) this.#capturedKey = apiKey
        }

        const { cookies } = await cdp.send('Network.getAllCookies')
        if (this.#cdp !== cdp) break
        const merged = mergeCdpCookies('', cookies, parseUrl(cleanPortalUrl)?.hostname ?? '')
        const names = new Set(merged.updated)
        if (!merged.cookie || REQUIRED_SESSION_COOKIES.some((n) => !names.has(n))) continue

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
          await this.#onAuthCaptured?.({
            portalUrl: cleanPortalUrl,
            apiKey,
            cookie: merged.cookie,
            cookieCount: merged.updated.length,
          })
          if (this.#cdp !== cdp) break
          this.#lastAuthSig = sig
        }
      } while (this.#recheckAuth && this.#cdp)
    } finally {
      this.#checkingAuth = false
    }
  }

  async input(ev = {}) {
    if (!this.#cdp || this.#starting) return { ok: false, running: false, message: 'Browser is not running' }
    this.#touchIdle()
    const handler = INPUT_HANDLERS[String(ev.type ?? '')]
    if (handler) await handler(this.#cdp, ev, (u) => (this.#url = u))
    return this.getState({ sinceSeq: ev.sinceSeq ?? 0 })
  }

  async stop() {
    this.#launchAbort?.abort()
    if (this.#starting) await this.#starting.catch(() => {})
    return this.#teardown()
  }

  async #teardown() {
    const cdp = this.#cdp
    const child = this.#child
    this.#clearSessionState()
    if (cdp) {
      await cdp.send('Page.stopScreencast', {}, 1_500).catch(() => {})
      await cdp.send('Browser.close', {}, 1_500).catch(() => {})
      cdp.close()
    }
    await terminateProcess(child)
    return { ok: true, running: false }
  }
}
