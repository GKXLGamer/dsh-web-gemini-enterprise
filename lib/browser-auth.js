// One-click Gemini Enterprise auth sync via DSH's ego-browser or a local Chrome CDP endpoint.
// Extracts portalUrl, HttpOnly Google session cookies, and discoveryengine API key over raw CDP.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { CdpClient, mergeCdpCookies, parseCookieHeaderForCdp } from './browser-refresh.js'

const PORTAL_URL_RE = /^https:\/\/[^/\s'"]+?\/u\/\d+\/home\/cid\/[\w-]+/
const LOGIN_URL_RE = /^https:\/\/accounts\.google\.com\/(v3\/signin|ServiceLogin|InteractiveLogin|AccountChooser)/i
const API_KEY_RE = /discoveryengine\S*?[?&]key=(AIza[\w-]{35})/
const REQUIRED_COOKIES = ['HSID', 'SSID', 'SAPISID', '__Secure-1PSID']

/** Mirrors dsh-ego-browser's resolveEgoStateDir(). */
export function getEgoStateDir(override, env = process.env, platform = process.platform) {
  if (override) return override
  if (env.EGO_LINUX_STATE_DIR) return env.EGO_LINUX_STATE_DIR
  const home = env.HOME || env.USERPROFILE || homedir()
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'ego-lite-linux')
  }
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'ego-lite-linux')
}

/** Normalize a user-provided CDP port or URL (e.g. '9222', '127.0.0.1:9222', 'http://localhost:9222'). */
export function normalizeCdpBase(input) {
  const s = String(input ?? '')
    .trim()
    .replace(/\/+$/, '')
  if (!s) return ''
  if (/^\d+$/.test(s)) return `http://127.0.0.1:${s}`
  if (/^https?:\/\//i.test(s)) return s
  return `http://${s}`
}

async function probeCdpBase(base, source, fetchImpl) {
  try {
    const res = await fetchImpl(`${base}/json/version`, { signal: AbortSignal.timeout(2_000) })
    if (!res.ok) return null
    const ver = await res.json()
    return { base, wsUrl: ver.webSocketDebuggerUrl, source }
  } catch {
    return null
  }
}

/** Resolve a live CDP endpoint from an explicit cdpUrl or ego-browser's browser.json. */
export async function findBrowserCdp({ cdpUrl, stateDir, fetchImpl = fetch } = {}) {
  const customBase = normalizeCdpBase(cdpUrl)
  if (customBase) {
    return probeCdpBase(customBase, 'chrome-cdp', fetchImpl)
  }
  const file = join(getEgoStateDir(stateDir), 'browser.json')
  if (!existsSync(file)) return null
  let info
  try {
    info = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  const port = Number(info?.cdpPort || info?.port)
  if (!Number.isFinite(port) || port <= 0) return null
  return probeCdpBase(`http://127.0.0.1:${port}`, 'ego-browser', fetchImpl)
}

/** List page targets from a live CDP endpoint and locate a Gemini Enterprise portal tab. */
export async function getBrowserAuthStatus({ cdpUrl, stateDir, portalUrl: preferredUrl, fetchImpl = fetch } = {}) {
  const cdpInfo = await findBrowserCdp({ cdpUrl, stateDir, fetchImpl })
  if (!cdpInfo) return { browserRunning: false, portalTabFound: false }
  const targets = await listPageTargets(cdpInfo.base, fetchImpl)
  const tab = pickPortalTab(targets, preferredUrl)
  const portalUrl = tab?.url?.match(PORTAL_URL_RE)?.[0]
  return {
    browserRunning: true,
    source: cdpInfo.source,
    portalTabFound: Boolean(tab),
    ...(portalUrl ? { portalUrl } : {}),
  }
}

async function listPageTargets(base, fetchImpl) {
  const res = await fetchImpl(`${base}/json/list`, { signal: AbortSignal.timeout(3_000) })
  if (!res.ok) return []
  const all = await res.json()
  return (Array.isArray(all) ? all : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
}

function hostOf(url) {
  try {
    return new URL(String(url ?? '').trim()).hostname.toLowerCase()
  } catch {
    return ''
  }
}

export function pickPortalTab(targets, preferredUrl = '') {
  const preferredHost = hostOf(preferredUrl)
  if (preferredHost) {
    const exact = targets.find((t) => PORTAL_URL_RE.test(String(t.url ?? '')) && hostOf(t.url) === preferredHost)
    if (exact) return exact
  }
  return (
    targets.find((t) => PORTAL_URL_RE.test(String(t.url ?? ''))) ||
    (preferredHost ? targets.find((t) => hostOf(t.url) === preferredHost) : null) ||
    null
  )
}

async function openPortalTab(base, url, fetchImpl) {
  const targetUrl = String(url ?? '').trim()
  if (!targetUrl) return null
  const endpoint = `${base}/json/new?${encodeURIComponent(targetUrl)}`
  let res = await fetchImpl(endpoint, { method: 'PUT', signal: AbortSignal.timeout(5_000) }).catch(() => null)
  if (!res?.ok) {
    res = await fetchImpl(endpoint, { method: 'GET', signal: AbortSignal.timeout(5_000) }).catch(() => null)
  }
  if (!res?.ok) return null
  return res.json().catch(() => ({}))
}

async function injectCookiesAndNavigate(cdp, cookieHeader, targetUrl, loadTimeoutMs) {
  const seed = parseCookieHeaderForCdp(cookieHeader, hostOf(targetUrl))
  if (!seed.length) return false
  await cdp.send('Network.setCookies', { cookies: seed })
  const loaded = cdp.once('Page.loadEventFired', loadTimeoutMs).catch(() => undefined)
  await cdp.send('Page.navigate', { url: targetUrl })
  await loaded
  return true
}

const PERF_KEY_EXPR = `(() => {
  const urls = performance.getEntriesByType('resource').map((e) => e.name).join(' ');
  const m = urls.match(/discoveryengine\\S*?[?&]key=(AIza[\\w-]{35})/) ||
    document.documentElement.innerHTML.match(/discoveryengine\\S*?[?&]key=(AIza[\\w-]{35})/);
  return m ? m[1] : '';
})()`

/**
 * Pull portalUrl, HttpOnly Google session cookies, and discoveryengine API key from ego-browser
 * or a local Chrome CDP endpoint. Never exposes raw secrets in error messages.
 */
export async function syncFromBrowser({
  cdpUrl,
  stateDir,
  portalUrl: preferredUrl,
  seedCookie = '',
  openIfMissing = false,
  reloadForKey = true,
  reloadTimeoutMs = 8_000,
  loadTimeoutMs = 15_000,
  fetchImpl = fetch,
  connectCdp = (wsUrl) => CdpClient.connect(wsUrl),
} = {}) {
  const cdpInfo = await findBrowserCdp({ cdpUrl, stateDir, fetchImpl })
  if (!cdpInfo) {
    const custom = normalizeCdpBase(cdpUrl)
    return {
      ok: false,
      code: 'BROWSER_NOT_RUNNING',
      message: custom
        ? `Could not reach Chrome CDP at ${custom}. Start Chrome with --remote-debugging-port and try again.`
        : 'ego-browser is not running. Start ego-browser in DSH (or enter a local Chrome CDP port like 9222) and sign in to Gemini Enterprise.',
    }
  }

  const targets = await listPageTargets(cdpInfo.base, fetchImpl)
  let tab = pickPortalTab(targets, preferredUrl)
  let openedFresh = false
  if (!tab) {
    if (openIfMissing) {
      if (!String(preferredUrl ?? '').trim()) {
        return {
          ok: false,
          code: 'MISSING_PORTAL_URL',
          source: cdpInfo.source,
          message: 'Enter your Portal URL in Settings first so the browser knows which portal address to open.',
        }
      }
      const created = await openPortalTab(cdpInfo.base, seedCookie ? 'about:blank' : preferredUrl, fetchImpl)
      if (!created) {
        return {
          ok: false,
          code: 'LOGIN_REQUIRED',
          opened: false,
          source: cdpInfo.source,
          message: `Could not open a new tab in ${cdpInfo.source}. Open your portal URL manually, then click Sync from Browser.`,
        }
      }
      if (!seedCookie || !created.webSocketDebuggerUrl) {
        return {
          ok: false,
          code: 'LOGIN_REQUIRED',
          opened: true,
          source: cdpInfo.source,
          message: `Opened your portal URL in ${cdpInfo.source}. Sign in and open a chat, then click Sync from Browser.`,
        }
      }
      tab = created
      openedFresh = true
    } else {
      return {
        ok: false,
        code: 'NO_PORTAL_TAB',
        source: cdpInfo.source,
        message: `No Gemini Enterprise tab found in ${cdpInfo.source}. Set your Portal URL and click "Open Portal in Browser" to sign in first.`,
      }
    }
  }

  let cdp
  let seeded = false
  try {
    cdp = await connectCdp(tab.webSocketDebuggerUrl)
    await cdp.send('Network.enable')
    await cdp.send('Page.enable')

    if (openedFresh && seedCookie && preferredUrl) {
      seeded = await injectCookiesAndNavigate(cdp, seedCookie, preferredUrl, loadTimeoutMs)
    }

    let loc = await cdp.send('Runtime.evaluate', { expression: 'window.location.href', returnByValue: true })
    let currentUrl = String(loc?.result?.value ?? tab.url ?? '')
    let cleanPortalUrl = currentUrl.match(PORTAL_URL_RE)?.[0]

    if ((LOGIN_URL_RE.test(currentUrl) || !cleanPortalUrl) && seedCookie && preferredUrl && !seeded) {
      seeded = await injectCookiesAndNavigate(cdp, seedCookie, preferredUrl, loadTimeoutMs)
      loc = await cdp.send('Runtime.evaluate', { expression: 'window.location.href', returnByValue: true })
      currentUrl = String(loc?.result?.value ?? '')
      cleanPortalUrl = currentUrl.match(PORTAL_URL_RE)?.[0]
    }

    if (LOGIN_URL_RE.test(currentUrl) || !cleanPortalUrl) {
      return {
        ok: false,
        code: 'LOGIN_REQUIRED',
        opened: openedFresh,
        seeded,
        source: cdpInfo.source,
        message: seeded
          ? 'Injected saved cookies, but Google still requires interactive sign-in / 2FA in the browser. Finish signing in, then click Sync from Browser.'
          : 'Finish signing in and open a Gemini Enterprise chat (…/u/N/home/cid/…) in the browser, then click Sync from Browser.',
      }
    }

    let apiKey = ''
    const evalRes = await cdp
      .send('Runtime.evaluate', { expression: PERF_KEY_EXPR, returnByValue: true })
      .catch(() => null)
    apiKey = String(evalRes?.result?.value ?? '').trim()

    if (!apiKey && reloadForKey) {
      apiKey = await captureKeyViaReload(cdp, reloadTimeoutMs)
    }

    const { cookies } = await cdp.send('Network.getAllCookies')
    const merged = mergeCdpCookies('', cookies, hostOf(cleanPortalUrl))
    const cookieNames = new Set(merged.updated)
    const missing = REQUIRED_COOKIES.filter((n) => !cookieNames.has(n))

    if (!merged.cookie || missing.length) {
      return {
        ok: false,
        code: 'INCOMPLETE_COOKIES',
        source: cdpInfo.source,
        missing,
        message: `Signed-in Google session cookies are incomplete (missing ${missing.join(', ')}). Make sure you are signed into Gemini Enterprise in the browser.`,
      }
    }

    return {
      ok: true,
      source: cdpInfo.source,
      seeded,
      portalUrl: cleanPortalUrl,
      apiKey,
      cookie: merged.cookie,
      cookieCount: merged.updated.length,
      missing,
    }
  } finally {
    cdp?.close()
  }
}

async function captureKeyViaReload(cdp, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = (key) => {
      if (done) return
      done = true
      clearTimeout(timer)
      off()
      resolve(key || '')
    }
    const off = cdp.on('Network.requestWillBeSent', (params) => {
      const url = String(params?.request?.url ?? '')
      const m = url.match(API_KEY_RE)
      if (m) finish(m[1])
    })
    const timer = setTimeout(async () => {
      const res = await cdp
        .send('Runtime.evaluate', { expression: PERF_KEY_EXPR, returnByValue: true })
        .catch(() => null)
      finish(String(res?.result?.value ?? '').trim())
    }, timeoutMs)
    cdp.send('Page.reload').catch(() => finish(''))
  })
}
