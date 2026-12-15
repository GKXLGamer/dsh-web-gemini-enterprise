import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  launchChromiumPage,
  mergeCdpCookies,
  parseCookieHeaderForCdp,
  terminateProcess,
} from '../lib/browser-refresh.js'
import { LiveBrowserSession } from '../lib/live-browser.js'

const FAKE_KEY = 'AIzaSy' + 'C'.repeat(33)
const PORTAL_URL = 'https://portal.example.com/u/1/home/cid/12345678-1234-1234-1234-1234567890ab'
const VALID_COOKIES = [
  { name: 'SID', value: 's1', domain: '.google.com' },
  { name: 'HSID', value: 'h1', domain: '.google.com' },
  { name: 'SSID', value: 'ss1', domain: '.google.com' },
  { name: 'SAPISID', value: 'sap1', domain: '.google.com' },
  { name: '__Secure-1PSID', value: 'p1', domain: '.google.com' },
]

function makeFakeRuntime() {
  const sent = []
  const listeners = new Map()
  const emit = (method, params) => {
    for (const fn of listeners.get(method) ?? []) fn(params)
  }
  const fakeChild = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stderr: new EventEmitter(),
    kill: () => {
      fakeChild.exitCode = 0
      fakeChild.emit('exit', 0)
    },
  })
  const spawnImpl = () => {
    queueMicrotask(() => {
      fakeChild.stderr.emit('data', Buffer.from('DevTools listening on ws://127.0.0.1:45555/devtools/browser/1\n'))
    })
    return fakeChild
  }
  const fetchImpl = async () => ({
    ok: true,
    json: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:45555/devtools/page/1' }],
  })
  let currentUrl = 'about:blank'
  const fakeCdp = {
    send: async (method, params = {}) => {
      sent.push({ method, params })
      if (method === 'Page.navigate') {
        currentUrl = params.url
        queueMicrotask(() => emit('Page.frameNavigated', { frame: { url: currentUrl } }))
      }
      if (method === 'Runtime.evaluate' && params.expression === 'window.location.href') {
        return { result: { value: currentUrl } }
      }
      if (method === 'Runtime.evaluate') return { result: { value: '' } }
      if (method === 'Network.getAllCookies') return { cookies: VALID_COOKIES }
      return {}
    },
    sendQuiet: (method, params = {}) => fakeCdp.send(method, params).catch(() => {}),
    on: (method, fn) => {
      let set = listeners.get(method)
      if (!set) listeners.set(method, (set = new Set()))
      set.add(fn)
      return () => set.delete(fn)
    },
    close: () => {},
  }
  return { sent, emit, spawnImpl, fetchImpl, fakeCdp }
}

describe('browser-refresh cookie helpers', () => {
  it('parseCookieHeaderForCdp maps Google cookies and portal __Host- cookies', () => {
    const header = 'SID=s1; __Host-XSRF=tok; EMPTY=; badpart'
    assert.deepEqual(parseCookieHeaderForCdp(header, 'portal.example.com'), [
      { name: 'SID', value: 's1', secure: true, path: '/', domain: '.google.com' },
      {
        name: '__Host-XSRF',
        value: 'tok',
        secure: true,
        path: '/',
        httpOnly: true,
        url: 'https://portal.example.com/',
      },
    ])
    assert.deepEqual(parseCookieHeaderForCdp(header), [
      { name: 'SID', value: 's1', secure: true, path: '/', domain: '.google.com' },
    ])
  })

  it('mergeCdpCookies merges Google + portal host cookies and ignores unrelated domains', () => {
    const merged = mergeCdpCookies(
      'SID=old; KEEP=1',
      [
        { name: 'SID', value: 'new', domain: '.google.com' },
        { name: 'KEEP', value: '1', domain: '.google.com' },
        { name: 'PORTAL', value: 'ok', domain: 'portal.example.com' },
        { name: 'LSID', value: 'acct', domain: 'accounts.google.com' },
        { name: 'EVIL', value: 'nope', domain: 'evil.example.org' },
      ],
      'portal.example.com'
    )
    assert.deepEqual(merged.updated, ['SID', 'PORTAL'])
    assert.equal(merged.cookie, 'SID=new; KEEP=1; PORTAL=ok')
  })

  it('mergeCdpCookies deduplicates updated and prioritizes exact portalHost over .google.com', () => {
    const merged = mergeCdpCookies(
      '',
      [
        { name: 'SID', value: 'portal-sid', domain: 'portal.example.com' },
        { name: 'SID', value: 'google-sid', domain: '.google.com' },
      ],
      'portal.example.com'
    )
    assert.deepEqual(merged.updated, ['SID'])
    assert.equal(merged.cookie, 'SID=portal-sid')
  })
})

describe('LiveBrowserSession', () => {
  it('streams screencast frames, forwards input, and auto-captures credentials on portal login', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ge-live-test-'))
    const { sent, emit, spawnImpl, fetchImpl, fakeCdp } = makeFakeRuntime()
    let captured = null
    const session = new LiveBrowserSession({
      chromiumPath: process.execPath,
      profileDir: dir,
      portalUrl: () => PORTAL_URL,
      onAuthCaptured: async (info) => {
        captured = info
      },
      spawnImpl,
      fetchImpl,
      connectCdp: async () => fakeCdp,
    })
    try {
      const st1 = await session.start({ url: PORTAL_URL })
      assert.equal(st1.running, true)
      emit('Page.screencastFrame', { data: 'ZmFrZQ==', sessionId: 7 })
      const st2 = session.getState({ sinceSeq: 0 })
      assert.equal(st2.frame, 'data:image/jpeg;base64,ZmFrZQ==')
      assert.equal(st2.frameSeq, 1)
      assert.ok(sent.some((s) => s.method === 'Page.screencastFrameAck' && s.params.sessionId === 7))

      // Simulate discoveryengine request carrying API key after login
      emit('Network.requestWillBeSent', {
        request: { url: `https://discoveryengine.clients6.google.com/v1alpha/widget?key=${FAKE_KEY}` },
      })
      await new Promise((r) => setTimeout(r, 20))

      assert.ok(captured)
      assert.equal(captured.portalUrl, PORTAL_URL)
      assert.equal(captured.apiKey, FAKE_KEY)
      assert.equal(captured.cookieCount, 5)
      assert.match(captured.cookie, /__Secure-1PSID=p1/)

      await session.input({ type: 'mouseDown', x: 120, y: 240, button: 0 })
      await session.input({ type: 'insertText', text: 'hello' })
      assert.ok(sent.some((s) => s.method === 'Input.dispatchMouseEvent' && s.params.type === 'mousePressed'))
      assert.ok(sent.some((s) => s.method === 'Input.insertText' && s.params.text === 'hello'))

      // Subframe navigatedWithinDocument should not overwrite main frame URL
      emit('Page.frameNavigated', { frame: { id: 'main-1', url: PORTAL_URL } })
      emit('Page.navigatedWithinDocument', { frameId: 'sub-2', url: 'https://sub.example.com/frame' })
      assert.equal(session.getState().url, PORTAL_URL)

      await session.stop()
      const afterStop = session.getState()
      assert.equal(afterStop.running, false)
      assert.equal(afterStop.url, '')
      assert.equal(afterStop.title, '')
      assert.equal(afterStop.auth.captured, false)
    } finally {
      await session.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('browser-refresh process-group cleanup', () => {
  it('launchChromiumPage passes detached: true on non-Windows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ge-launch-test-'))
    let capturedOpts = null
    const { spawnImpl, fetchImpl, fakeCdp } = makeFakeRuntime()
    try {
      const { child, cdp } = await launchChromiumPage({
        chromiumPath: process.execPath,
        profileDir: dir,
        spawnImpl: (bin, args, opts) => {
          capturedOpts = opts
          return spawnImpl(bin, args, opts)
        },
        fetchImpl,
        connectCdp: async () => fakeCdp,
      })
      assert.equal(capturedOpts?.detached, process.platform !== 'win32')
      if (process.platform !== 'win32') assert.equal(capturedOpts?.detached, true)
      cdp.close()
      await terminateProcess(child, 50)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('terminateProcess sends SIGTERM to -child.pid and resolves on exit', async (t) => {
    if (process.platform === 'win32') return t.skip('POSIX process-group test')
    const calls = []
    const fakePid = process.pid + 10_000
    const child = Object.assign(new EventEmitter(), {
      pid: fakePid,
      exitCode: null,
      signalCode: null,
      kill: (sig) => calls.push(['child.kill', sig]),
    })
    const killImpl = (pid, sig) => {
      calls.push(['process.kill', pid, sig])
      child.exitCode = 0
      queueMicrotask(() => child.emit('exit', 0))
    }
    await terminateProcess(child, 50, killImpl)
    assert.deepEqual(calls, [['process.kill', -fakePid, 'SIGTERM']])
  })

  it('terminateProcess escalates to SIGKILL on -child.pid after graceMs if child does not exit', async (t) => {
    if (process.platform === 'win32') return t.skip('POSIX process-group test')
    const calls = []
    const fakePid = process.pid + 10_001
    const child = Object.assign(new EventEmitter(), {
      pid: fakePid,
      exitCode: null,
      signalCode: null,
      kill: (sig) => calls.push(['child.kill', sig]),
    })
    const killImpl = (pid, sig) => {
      calls.push(['process.kill', pid, sig])
    }
    await terminateProcess(child, 30, killImpl)
    assert.deepEqual(calls, [
      ['process.kill', -fakePid, 'SIGTERM'],
      ['process.kill', -fakePid, 'SIGKILL'],
    ])
    assert.equal(child.listenerCount('exit'), 0)
  })

  it('terminateProcess falls back to child.kill() when group kill throws', async (t) => {
    if (process.platform === 'win32') return t.skip('POSIX process-group test')
    const calls = []
    const fakePid = process.pid + 10_002
    const child = Object.assign(new EventEmitter(), {
      pid: fakePid,
      exitCode: null,
      signalCode: null,
      kill: (sig) => {
        calls.push(['child.kill', sig])
        if (sig === 'SIGKILL') {
          child.signalCode = 'SIGKILL'
          child.emit('exit', null, 'SIGKILL')
        }
      },
    })
    const killImpl = (pid, sig) => {
      calls.push(['process.kill', pid, sig])
      const err = new Error('ESRCH')
      err.code = 'ESRCH'
      throw err
    }
    await terminateProcess(child, 30, killImpl)
    assert.deepEqual(calls, [
      ['process.kill', -fakePid, 'SIGTERM'],
      ['child.kill', 'SIGTERM'],
      ['process.kill', -fakePid, 'SIGKILL'],
      ['child.kill', 'SIGKILL'],
    ])
  })

  it('terminateProcess returns immediately for already-exited children', async () => {
    const calls = []
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid + 10_003,
      exitCode: 0,
      signalCode: null,
      kill: (sig) => calls.push(['child.kill', sig]),
    })
    await terminateProcess(child, 30, (pid, sig) => calls.push(['process.kill', pid, sig]))
    assert.deepEqual(calls, [])
  })

  it('terminateProcess does not call killImpl(-1, ...) when child.pid === 1 and falls back to child.kill()', async () => {
    const calls = []
    const child = Object.assign(new EventEmitter(), {
      pid: 1,
      exitCode: null,
      signalCode: null,
      kill: (sig) => {
        calls.push(['child.kill', sig])
        child.exitCode = 0
        queueMicrotask(() => child.emit('exit', 0))
      },
    })
    await terminateProcess(child, 50, (pid, sig) => calls.push(['process.kill', pid, sig]))
    assert.deepEqual(calls, [['child.kill', 'SIGTERM']])
  })

  it('terminateProcess returns immediately when child.pid is missing', async () => {
    const calls = []
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      exitCode: null,
      signalCode: null,
      kill: (sig) => calls.push(['child.kill', sig]),
    })
    await terminateProcess(child, 30, (pid, sig) => calls.push(['process.kill', pid, sig]))
    assert.deepEqual(calls, [])
  })
})
