import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getEgoStateDir, normalizeCdpBase, pickPortalTab, syncFromBrowser } from '../lib/browser-auth.js'

const FAKE_KEY = 'AIzaSy' + 'B'.repeat(33)
const PORTAL_URL = 'https://portal.example.com/u/2/home/cid/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const VALID_CDP_COOKIES = [
  { name: 'SID', value: 's1', domain: '.google.com' },
  { name: 'HSID', value: 'h1', domain: '.google.com' },
  { name: 'SSID', value: 'ss1', domain: '.google.com' },
  { name: 'SAPISID', value: 'sap1', domain: '.google.com' },
  { name: '__Secure-1PSID', value: 'p1', domain: '.google.com' },
  { name: 'IGNORED', value: 'x', domain: '.example.com' },
]

function makeTempState(port = 9222) {
  const dir = mkdtempSync(join(tmpdir(), 'ge-ego-test-'))
  if (port) writeFileSync(join(dir, 'browser.json'), JSON.stringify({ port }))
  return dir
}

function makeCdpFetch({ targets = [], openOk = true } = {}) {
  const openedUrls = []
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/json/version')) {
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/1' }) }
    }
    if (url.endsWith('/json/list')) {
      return { ok: true, json: async () => targets }
    }
    if (url.includes('/json/new?')) {
      openedUrls.push({ url, method: init?.method })
      return {
        ok: openOk,
        json: async () => ({ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/new-1' }),
      }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  }
  return { fetchImpl, openedUrls }
}

describe('getEgoStateDir & normalizeCdpBase', () => {
  it('matches dsh-ego-browser XDG state directory on Linux', () => {
    assert.equal(getEgoStateDir('', { HOME: '/home/u' }, 'linux'), '/home/u/.local/state/ego-lite-linux')
    assert.equal(
      getEgoStateDir('', { HOME: '/home/u', XDG_STATE_HOME: '/tmp/xdg' }, 'linux'),
      '/tmp/xdg/ego-lite-linux'
    )
    assert.equal(getEgoStateDir('', { EGO_LINUX_STATE_DIR: '/custom/ego' }, 'linux'), '/custom/ego')
  })

  it('normalizes bare ports, host:port, and full http URLs', () => {
    assert.equal(normalizeCdpBase('9222'), 'http://127.0.0.1:9222')
    assert.equal(normalizeCdpBase('localhost:9333/'), 'http://localhost:9333')
    assert.equal(normalizeCdpBase('http://127.0.0.1:9222/'), 'http://127.0.0.1:9222')
    assert.equal(normalizeCdpBase(''), '')
  })
})

describe('pickPortalTab', () => {
  it('prefers an exact /u/N/home/cid/ tab over a generic portal tab', () => {
    const picked = pickPortalTab(
      [
        { url: 'https://portal.example.com/', webSocketDebuggerUrl: 'ws://1' },
        { url: PORTAL_URL, webSocketDebuggerUrl: 'ws://2' },
      ],
      PORTAL_URL
    )
    assert.equal(picked.webSocketDebuggerUrl, 'ws://2')
  })
})

describe('syncFromBrowser', () => {
  it('returns BROWSER_NOT_RUNNING when browser.json is missing', async () => {
    const dir = makeTempState(0)
    try {
      const res = await syncFromBrowser({ stateDir: dir })
      assert.equal(res.ok, false)
      assert.equal(res.code, 'BROWSER_NOT_RUNNING')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports explicit local Chrome CDP port fallback even without ego-browser', async () => {
    const dir = makeTempState(0)
    try {
      const { fetchImpl } = makeCdpFetch({
        targets: [{ type: 'page', url: PORTAL_URL, webSocketDebuggerUrl: 'ws://chrome' }],
      })
      const fakeCdp = {
        send: async (method, params) => {
          if (method === 'Runtime.evaluate' && params.expression === 'window.location.href') {
            return { result: { value: PORTAL_URL } }
          }
          if (method === 'Runtime.evaluate') return { result: { value: FAKE_KEY } }
          if (method === 'Network.getAllCookies') return { cookies: VALID_CDP_COOKIES }
          return {}
        },
        on: () => () => {},
        close: () => {},
      }
      const res = await syncFromBrowser({
        stateDir: dir,
        cdpUrl: '9222',
        fetchImpl,
        connectCdp: async () => fakeCdp,
      })
      assert.equal(res.ok, true)
      assert.equal(res.source, 'chrome-cdp')
      assert.equal(res.portalUrl, PORTAL_URL)
      assert.equal(res.apiKey, FAKE_KEY)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns NO_PORTAL_TAB or opens a portal tab when openIfMissing is true', async () => {
    const dir = makeTempState()
    try {
      const { fetchImpl, openedUrls } = makeCdpFetch({
        targets: [{ type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://p1' }],
      })
      const closed = await syncFromBrowser({ stateDir: dir, fetchImpl, openIfMissing: false })
      assert.equal(closed.ok, false)
      assert.equal(closed.code, 'NO_PORTAL_TAB')
      assert.equal(openedUrls.length, 0)

      const opened = await syncFromBrowser({
        stateDir: dir,
        portalUrl: PORTAL_URL,
        fetchImpl,
        openIfMissing: true,
      })
      assert.equal(opened.ok, false)
      assert.equal(opened.code, 'LOGIN_REQUIRED')
      assert.equal(opened.opened, true)
      assert.equal(openedUrls.length, 1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns LOGIN_REQUIRED when portal tab is redirected to Google sign-in', async () => {
    const dir = makeTempState()
    try {
      const { fetchImpl } = makeCdpFetch({
        targets: [{ type: 'page', url: PORTAL_URL, webSocketDebuggerUrl: 'ws://portal' }],
      })
      const fakeCdp = {
        send: async (method) => {
          if (method === 'Runtime.evaluate') {
            return { result: { value: 'https://accounts.google.com/v3/signin?continue=...' } }
          }
          return {}
        },
        on: () => () => {},
        close: () => {},
      }
      const res = await syncFromBrowser({ stateDir: dir, fetchImpl, connectCdp: async () => fakeCdp })
      assert.equal(res.ok, false)
      assert.equal(res.code, 'LOGIN_REQUIRED')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('extracts portalUrl, apiKey, and HttpOnly cookies from an authenticated portal tab', async () => {
    const dir = makeTempState()
    try {
      const { fetchImpl } = makeCdpFetch({
        targets: [{ type: 'page', url: PORTAL_URL, webSocketDebuggerUrl: 'ws://portal' }],
      })
      const fakeCdp = {
        send: async (method, params) => {
          if (method === 'Runtime.evaluate' && params.expression === 'window.location.href') {
            return { result: { value: `${PORTAL_URL}/chat/123` } }
          }
          if (method === 'Runtime.evaluate') return { result: { value: FAKE_KEY } }
          if (method === 'Network.getAllCookies') return { cookies: VALID_CDP_COOKIES }
          return {}
        },
        on: () => () => {},
        close: () => {},
      }
      const res = await syncFromBrowser({ stateDir: dir, fetchImpl, connectCdp: async () => fakeCdp })
      assert.equal(res.ok, true)
      assert.equal(res.source, 'ego-browser')
      assert.equal(res.portalUrl, PORTAL_URL)
      assert.equal(res.apiKey, FAKE_KEY)
      assert.equal(res.cookieCount, 5)
      assert.match(res.cookie, /__Secure-1PSID=p1/)
      assert.doesNotMatch(res.cookie, /IGNORED=/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('captures apiKey via Page.reload network listener when not yet in performance entries', async () => {
    const dir = makeTempState()
    try {
      const { fetchImpl } = makeCdpFetch({
        targets: [{ type: 'page', url: PORTAL_URL, webSocketDebuggerUrl: 'ws://portal' }],
      })
      let reqListener
      const fakeCdp = {
        send: async (method, params) => {
          if (method === 'Runtime.evaluate' && params.expression === 'window.location.href') {
            return { result: { value: PORTAL_URL } }
          }
          if (method === 'Runtime.evaluate') return { result: { value: '' } }
          if (method === 'Page.reload') {
            queueMicrotask(() =>
              reqListener?.({
                request: { url: `https://discoveryengine.clients6.google.com/v1alpha/foo?key=${FAKE_KEY}` },
              })
            )
            return {}
          }
          if (method === 'Network.getAllCookies') return { cookies: VALID_CDP_COOKIES }
          return {}
        },
        on: (event, fn) => {
          if (event === 'Network.requestWillBeSent') reqListener = fn
          return () => {}
        },
        close: () => {},
      }
      const res = await syncFromBrowser({
        stateDir: dir,
        fetchImpl,
        reloadTimeoutMs: 500,
        connectCdp: async () => fakeCdp,
      })
      assert.equal(res.ok, true)
      assert.equal(res.apiKey, FAKE_KEY)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('injects saved cookies into a newly opened tab and logs in without manual sign-in', async () => {
    const dir = makeTempState()
    try {
      const { fetchImpl, openedUrls } = makeCdpFetch({
        targets: [{ type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://p1' }],
      })
      const calls = []
      let navigated = false
      const fakeCdp = {
        send: async (method, params) => {
          calls.push(method)
          if (method === 'Page.navigate') {
            navigated = true
            return {}
          }
          if (method === 'Runtime.evaluate' && params.expression === 'window.location.href') {
            return { result: { value: navigated ? PORTAL_URL : 'about:blank' } }
          }
          if (method === 'Runtime.evaluate') return { result: { value: FAKE_KEY } }
          if (method === 'Network.getAllCookies') return { cookies: VALID_CDP_COOKIES }
          return {}
        },
        once: async () => ({}),
        on: () => () => {},
        close: () => {},
      }
      const res = await syncFromBrowser({
        stateDir: dir,
        portalUrl: PORTAL_URL,
        seedCookie: 'SID=s1; HSID=h1; SSID=ss1; SAPISID=sap1; __Secure-1PSID=p1',
        openIfMissing: true,
        fetchImpl,
        connectCdp: async () => fakeCdp,
      })
      assert.equal(openedUrls.length, 1)
      assert.ok(calls.includes('Network.setCookies'))
      assert.ok(calls.includes('Page.navigate'))
      assert.equal(res.ok, true)
      assert.equal(res.seeded, true)
      assert.equal(res.portalUrl, PORTAL_URL)
      assert.equal(res.apiKey, FAKE_KEY)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns INCOMPLETE_COOKIES when required HttpOnly cookies are absent', async () => {
    const dir = makeTempState()
    try {
      const { fetchImpl } = makeCdpFetch({
        targets: [{ type: 'page', url: PORTAL_URL, webSocketDebuggerUrl: 'ws://portal' }],
      })
      const fakeCdp = {
        send: async (method, params) => {
          if (method === 'Runtime.evaluate' && params.expression === 'window.location.href') {
            return { result: { value: PORTAL_URL } }
          }
          if (method === 'Runtime.evaluate') return { result: { value: FAKE_KEY } }
          if (method === 'Network.getAllCookies') {
            return { cookies: [{ name: 'SID', value: 's1', domain: '.google.com' }] }
          }
          return {}
        },
        on: () => () => {},
        close: () => {},
      }
      const res = await syncFromBrowser({ stateDir: dir, fetchImpl, connectCdp: async () => fakeCdp })
      assert.equal(res.ok, false)
      assert.equal(res.code, 'INCOMPLETE_COOKIES')
      assert.ok(res.missing.includes('__Secure-1PSID'))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
