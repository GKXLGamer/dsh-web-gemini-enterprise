import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  AssistAccumulator,
  codeForStatus,
  credentialSummary,
  explainError,
  formatCookies,
  isGoogleHost,
  isSafeExternalHttpsUrl,
  jsonArrayItems,
  makeAuth,
  mergeSetCookies,
  parseCookies,
  parsePortalModels,
  sapisidHash,
  streamAssist,
} from '../lib/wire.js'

const FAKE_KEY = 'AIzaSy' + 'A'.repeat(33)
const FAKE_ORIGIN = 'https://portal.example.com'
const FAKE_PORTAL = `${FAKE_ORIGIN}/u/3/home/cid/11111111-2222-3333-4444-555555555555`
const FULL_COOKIE = [
  'SID=s1',
  'HSID=h1',
  'SSID=ss1',
  'APISID=a1',
  'SAPISID=sap1',
  '__Secure-1PSID=p1',
  '__Secure-3PSID=p3',
  '__Secure-1PAPISID=ap1',
  '__Secure-3PAPISID=ap3',
].join('; ')

const chunk = (replies, { state = 'IN_PROGRESS', model } = {}) => ({
  streamAssistResponse: {
    ...(model ? { modelInfo: { model } } : {}),
    answer: { state, replies },
  },
})
const fcReply = (id, name, args) => ({ functionCall: { functionId: id, functionName: name, args } })

describe('makeAuth & host/cookie helpers', () => {
  it('extracts key, configId, authUser and normalizes multi-line cookies', () => {
    const cap = makeAuth({
      apiKey: `https://discoveryengine.clients6.google.com/foo?key=${FAKE_KEY}&alt=json`,
      cookie: `Cookie: SAPISID=abc;\nHSID=def;`,
      portalUrl: FAKE_PORTAL,
    })
    assert.equal(cap.key, FAKE_KEY)
    assert.equal(cap.configId, '11111111-2222-3333-4444-555555555555')
    assert.equal(cap.headers['x-goog-authuser'], '3')
    assert.equal(cap.cookie, 'SAPISID=abc; HSID=def')
    assert.equal(cap.portal, FAKE_PORTAL)
  })

  it('rejects whitespace-only credentials, http://, and private/loopback portalUrl', () => {
    assert.throws(
      () => makeAuth({ apiKey: '   ', cookie: FULL_COOKIE, portalUrl: FAKE_PORTAL }),
      (err) => err.code === 'MISSING_CREDENTIAL'
    )
    assert.throws(
      () =>
        makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: 'http://portal.example.com/u/0/home/cid/1111' }),
      (err) => err.code === 'INVALID_CREDENTIAL'
    )
    assert.throws(
      () => makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: 'https://127.0.0.1/u/0/home/cid/1111' }),
      (err) => err.code === 'INVALID_CREDENTIAL'
    )
  })

  it('isSafeExternalHttpsUrl allows public HTTPS and blocks HTTP and local/private hosts', () => {
    assert.equal(isSafeExternalHttpsUrl('https://portal.example.com/u/0/home'), true)
    for (const bad of [
      'http://portal.example.com/u/0/home',
      'https://localhost/foo',
      'https://sub.localhost/foo',
      'https://127.0.0.1:3080/',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/',
      'https://172.16.0.1/',
      'https://192.168.1.1/',
      'https://[::1]/',
      'https://[fe80::1]/',
      'https://[fc00::1]/',
      'https://[::ffff:127.0.0.1]/',
    ]) {
      assert.equal(isSafeExternalHttpsUrl(bad), false, bad)
    }
  })

  it('isGoogleHost matches google.com / googleapis.com and subdomains only', () => {
    assert.equal(isGoogleHost('google.com'), true)
    assert.equal(isGoogleHost('discoveryengine.clients6.google.com'), true)
    assert.equal(isGoogleHost('storage.googleapis.com.'), true)
    assert.equal(isGoogleHost('evilgoogle.com'), false)
    assert.equal(isGoogleHost('google.com.evil.com'), false)
  })

  it('parseCookies and formatCookies round-trip cookie headers', () => {
    const map = parseCookies('SID=s=1; HSID=h2; badentry; SAPISID=sap3')
    assert.deepEqual(
      [...map.entries()],
      [
        ['SID', 's=1'],
        ['HSID', 'h2'],
        ['SAPISID', 'sap3'],
      ]
    )
    assert.equal(formatCookies(map), 'SID=s=1; HSID=h2; SAPISID=sap3')
  })

  it('throws MISSING_CREDENTIAL when required inputs are absent', () => {
    assert.throws(
      () => makeAuth({ apiKey: '', cookie: 'SAPISID=x', portalUrl: '' }),
      (err) => err.code === 'MISSING_CREDENTIAL' && /API key/.test(err.message) && /portal URL/.test(err.message)
    )
  })

  it('throws INVALID_CREDENTIAL when portalUrl lacks /cid/', () => {
    assert.throws(
      () => makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: `${FAKE_ORIGIN}/u/0/home` }),
      (err) => err.code === 'INVALID_CREDENTIAL'
    )
  })
})

describe('sapisidHash & credentialSummary', () => {
  it('produces deterministic SAPISIDHASH headers from cookies', () => {
    const h = sapisidHash(FULL_COOKIE, 1700000000, FAKE_ORIGIN)
    assert.match(
      h,
      /^SAPISIDHASH 1700000000_[0-9a-f]{40} SAPISID1PHASH 1700000000_[0-9a-f]{40} SAPISID3PHASH 1700000000_[0-9a-f]{40}$/
    )
  })

  it('throws AUTH when SAPISID and __Secure-3PAPISID are missing', () => {
    assert.throws(
      () => sapisidHash('SID=1; HSID=2', 1700000000, FAKE_ORIGIN),
      (err) => err.code === 'AUTH'
    )
  })

  it('summarizes credential shape without leaking values', () => {
    const cap = makeAuth({ apiKey: FAKE_KEY, cookie: 'SAPISID=secret_val; SID=other_secret', portalUrl: FAKE_PORTAL })
    const summary = credentialSummary(cap)
    assert.equal(summary.keyOk, true)
    assert.ok(summary.missing.includes('HSID'))
    assert.ok(!summary.text.includes('secret_val'))
    assert.ok(!summary.text.includes('other_secret'))
  })
})

describe('codeForStatus & explainError', () => {
  it('maps HTTP statuses to DSH error codes', () => {
    assert.equal(codeForStatus(401), 'AUTH')
    assert.equal(codeForStatus(429), 'RATE_LIMIT')
    assert.equal(codeForStatus(400), 'INVALID_REQUEST')
    assert.equal(codeForStatus(404), 'NOT_FOUND')
    assert.equal(codeForStatus(503), 'SERVER')
  })

  it('explains API_KEY_INVALID and 401 missing cookies', () => {
    const cap = makeAuth({ apiKey: FAKE_KEY, cookie: 'SAPISID=x', portalUrl: FAKE_PORTAL })
    const k = explainError(400, '{"error":{"reason":"API_KEY_INVALID","message":"API key not valid."}}', cap)
    assert.equal(k.auth, true)
    assert.match(k.fix, /API key/)

    const u = explainError(401, '{"error":{"message":"UNAUTHENTICATED"}}', cap)
    assert.equal(u.auth, true)
    assert.match(u.fix, /missing .*HSID/)

    const xssi = explainError(
      403,
      ')]}\'\n[{"error":{"message":"blocked","details":[{"reason":"API_KEY_SERVICE_BLOCKED"}]}}]',
      cap
    )
    assert.equal(xssi.auth, true)
    assert.equal(xssi.said, 'blocked')
    assert.match(xssi.fix, /API_KEY_SERVICE_BLOCKED/)
  })
})

describe('parsePortalModels & jsonArrayItems', () => {
  it('extracts resolvedModels from escaped portal HTML', () => {
    const html =
      'prefix \\"resolvedModels\\":[{\\"displayName\\":\\"Auto\\"},{\\"modelId\\":\\"gemini-4-neon\\",\\"displayName\\":\\"Gemini 4 Neon\\",\\"description\\":\\"Fast\\"}] suffix'
    assert.deepEqual(parsePortalModels(html), [
      { id: 'auto', name: 'Auto' },
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', description: 'Fast' },
    ])
  })

  it('streams top-level JSON array items across chunk boundaries and XSSI guard', async () => {
    const enc = new TextEncoder()
    async function* chunks() {
      yield enc.encode(')]}\'\n[{"a":1,')
      yield enc.encode('"b":"text with } brace"},{"c":2}]')
    }
    const out = []
    for await (const item of jsonArrayItems(chunks())) out.push(JSON.parse(item))
    assert.deepEqual(out, [{ a: 1, b: 'text with } brace' }, { c: 2 }])
  })
})

describe('AssistAccumulator & textGroundingMetadata', () => {
  it('extracts textGroundingMetadata references + segments into snippets without misclassifying answer text', () => {
    const searchFc = fcReply('fc-1', 'google_search_tool', { queries: ['node 22 lts release'] })
    const chunks = [
      chunk(
        [
          {
            groundedContent: {
              content: { thought: true, text: '**Checking release notes**\nLooking up the latest version.' },
            },
          },
          searchFc,
        ],
        { model: 'gemini-4-neon' }
      ),
      chunk([{ groundedContent: { content: { text: 'Node.js 22 entered Active LTS in October 2024.' } } }]),
      chunk(
        [
          searchFc,
          {
            groundedContent: {
              textGroundingMetadata: {
                webSearchQueries: ['node 22 lts release'],
                references: [
                  {
                    documentMetadata: {
                      title: 'Node.js 22 LTS Release',
                      uri: 'https://nodejs.org/en/blog/release/v22.11.0',
                      domain: 'nodejs.org',
                    },
                  },
                  {
                    documentMetadata: {
                      title: 'Node.js Release Schedule',
                      uri: 'https://github.com/nodejs/release',
                      domain: 'github.com',
                    },
                  },
                ],
                segments: [
                  { text: '**Node.js 22.11.0** entered Active LTS on October 29, 2024.', referenceIndices: [0] },
                  { text: 'Maintenance LTS runs through April 2027.', referenceIndices: [1] },
                ],
              },
            },
          },
        ],
        { state: 'SUCCEEDED' }
      ),
    ]
    const acc = new AssistAccumulator()
    for (const c of chunks) acc.push(c)
    const res = acc.result()
    assert.equal(res.model, 'gemini-4-neon')
    assert.equal(res.text, 'Node.js 22 entered Active LTS in October 2024.')
    assert.match(res.thought, /Web search · "node 22 lts release"/)
    assert.match(
      res.thought,
      /\[Node\.js 22 LTS Release\]\(https:\/\/nodejs\.org\/en\/blog\/release\/v22\.11\.0\) — Node\.js 22\.11\.0 entered Active LTS on October 29, 2024\./
    )
    assert.match(
      res.thought,
      /\[Node\.js Release Schedule\]\(https:\/\/github\.com\/nodejs\/release\) — Maintenance LTS runs through April 2027\./
    )
    assert.equal((res.thought.match(/Web search · "node 22 lts release"/g) ?? []).length, 2)
  })

  it('keeps <tool_call> text in answer even if an agent step follows', () => {
    const acc = new AssistAccumulator()
    acc.push(
      chunk([
        {
          groundedContent: {
            content: { text: '<tool_call>{"name":"read","arguments":{"file_path":"a.js"}}</tool_call>' },
          },
        },
        fcReply('fc-2', 'google:browse', { urls: ['https://example.com'] }),
      ])
    )
    const res = acc.result()
    assert.match(res.text, /<tool_call>/)
    assert.match(res.thought, /Web fetch · \[https:\/\/example\.com\]\(https:\/\/example\.com\)/)
  })
})

describe('streamAssist toolsSpec', () => {
  it('sends webGroundingSpec when webSearch=true', async () => {
    const cap = makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: FAKE_PORTAL })
    let sentBody
    const mockFetch = async (_url, init) => {
      sentBody = JSON.parse(init.body)
      const enc = new TextEncoder()
      return {
        ok: true,
        body: (async function* () {
          yield enc.encode(JSON.stringify([chunk([], { state: 'SUCCEEDED' })]))
        })(),
      }
    }
    const chunks = []
    for await (const c of streamAssist(cap, { session: 's/1', prompt: 'hi', webSearch: true }, undefined, mockFetch)) {
      chunks.push(c)
    }
    assert.equal(chunks.length, 1)
    assert.deepEqual(sentBody.streamAssistRequest.toolsSpec, { webGroundingSpec: {} })
  })
})

describe('mergeSetCookies', () => {
  it('updates changed cookies and ignores max-age=0 deletions', () => {
    const merged = mergeSetCookies('SID=old; __Secure-1PSIDTS=ts1', [
      '__Secure-1PSIDTS=ts2; Path=/; Secure; HttpOnly',
      'SID=gone; Max-Age=0; Path=/',
      'SIDCC=cc1; Path=/',
    ])
    assert.deepEqual(merged.updated, ['__Secure-1PSIDTS', 'SIDCC'])
    assert.equal(merged.cookie, 'SID=old; __Secure-1PSIDTS=ts2; SIDCC=cc1')
  })
})
