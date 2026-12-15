import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  AssistAccumulator,
  codeForStatus,
  createSession,
  credentialSummary,
  explainError,
  fetchPortal,
  formatCookies,
  isGoogleHost,
  isSafeExternalHttpsUrl,
  jsonArrayItems,
  makeAuth,
  mergeSetCookies,
  parseCookies,
  parsePortalModels,
  parseRetryAfterMs,
  sapisidHash,
  streamAssist,
  uploadFile,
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
    for (const ok of ['https://[fe8::1]/', 'https://[fc::1]/', 'https://[ff::1]/']) {
      assert.equal(isSafeExternalHttpsUrl(ok), true, ok)
    }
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
      'https://[fd12::1]/',
      'https://[ff02::1]/',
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
    const map = parseCookies(' SID = s=1 ; HSID=h2 ;   =empty; badentry; SAPISID=sap3 ')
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

  it('throws INVALID_CREDENTIAL when portalUrl lacks /cid/ in pathname and rejects Cookie:-only cookie', () => {
    assert.throws(
      () => makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: `${FAKE_ORIGIN}/u/0/home` }),
      (err) => err.code === 'INVALID_CREDENTIAL'
    )
    assert.throws(
      () =>
        makeAuth({
          apiKey: FAKE_KEY,
          cookie: FULL_COOKIE,
          portalUrl: `${FAKE_ORIGIN}/home?x=/cid/11111111-2222-3333-4444-555555555555`,
        }),
      (err) => err.code === 'INVALID_CREDENTIAL'
    )
    assert.throws(
      () => makeAuth({ apiKey: FAKE_KEY, cookie: 'Cookie:   ', portalUrl: FAKE_PORTAL }),
      (err) => err.code === 'MISSING_CREDENTIAL' && /cookie/.test(err.message)
    )
    const cap = makeAuth({
      apiKey: FAKE_KEY,
      cookie: FULL_COOKIE,
      portalUrl: `${FAKE_ORIGIN}/home/cid/11111111-2222-3333-4444-555555555555?next=/u/9/home`,
    })
    assert.equal(cap.headers['x-goog-authuser'], '0')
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

    const quota403 = explainError(
      403,
      '{"error":{"message":"Quota exceeded","details":[{"reason":"QUOTA_EXCEEDED"}]}}',
      cap
    )
    assert.equal(quota403.auth, false)
    assert.equal(quota403.fix, undefined)

    const rate403 = explainError(
      403,
      '{"error":{"message":"Rate limit","details":[{"reason":"RATE_LIMIT_EXCEEDED"}]}}',
      cap
    )
    assert.equal(rate403.auth, false)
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

  it('stops scanning after top-level array closes and throws UPSTREAM on truncated stream', async () => {
    const enc = new TextEncoder()
    async function* withTrailing() {
      yield enc.encode('[{"a":1}] {"ignored":2') // trailing unclosed object after top-level ]
    }
    const out = []
    for await (const item of jsonArrayItems(withTrailing())) out.push(JSON.parse(item))
    assert.deepEqual(out, [{ a: 1 }])

    for (const truncated of ['[{"a":1}', '[{"a":1', '[{"a":"unterminated']) {
      async function* bad() {
        yield enc.encode(truncated)
      }
      await assert.rejects(
        async () => {
          for await (const _ of jsonArrayItems(bad())) {
            // drain
          }
        },
        (err) => err.code === 'UPSTREAM' && /truncated mid-JSON/.test(err.message),
        truncated
      )
    }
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

  it('classifies transient empty non-SUCCEEDED states as EMPTY_RESPONSE with answerState', () => {
    for (const state of ['FAILED', 'IN_PROGRESS', 'STREAMING', 'PENDING', 'STATE_UNSPECIFIED', 'SKIPPED']) {
      const acc = new AssistAccumulator()
      acc.push(chunk([], { state }))
      assert.throws(
        () => acc.result(),
        (err) => err.code === 'EMPTY_RESPONSE' && err.answerState === state,
        state
      )
    }
  })

  it('classifies policy/safety SKIPPED states as non-retryable UPSTREAM', () => {
    for (const reason of ['SAFETY_FILTER', 'POLICY_VIOLATION', 'BLOCKED_CONTENT', 'PROHIBITED_USE', 'RECITATION']) {
      const acc = new AssistAccumulator()
      acc.push({
        streamAssistResponse: {
          answer: { state: 'SKIPPED', assistSkippedReasons: [reason], replies: [] },
        },
      })
      assert.throws(
        () => acc.result(),
        (err) => err.code === 'UPSTREAM' && err.answerState === 'SKIPPED',
        reason
      )
    }
  })

  it('promotes trace text without duplicating in thought and strips before empty check', () => {
    const acc = new AssistAccumulator()
    acc.push(
      chunk([
        { groundedContent: { content: { text: 'Answer before step.' } } },
        fcReply('fc-3', 'custom_tool', { a: undefined, b: 'ok' }),
      ])
    )
    const res = acc.result()
    assert.equal(res.text, 'Answer before step.')
    assert.doesNotMatch(res.thought, /Answer before step/)
    assert.match(res.thought, /custom_tool\(a=undefined, b="ok"\)/)

    const secOnly = new AssistAccumulator()
    secOnly.push(chunk([{ groundedContent: { content: { text: '' } } }], { state: 'IN_PROGRESS' }))
    assert.throws(
      () => secOnly.result(),
      (err) => err.code === 'EMPTY_RESPONSE' && err.answerState === 'IN_PROGRESS'
    )
  })

  it('classifies chunk.error via explainError with status and retryAfterMs', () => {
    const acc1 = new AssistAccumulator()
    assert.throws(
      () => acc1.push({ error: { code: 400, message: 'PROMPT_TOO_LARGE' } }),
      (err) => err.code === 'CONTEXT_WINDOW_EXCEEDED' && err.status === 400
    )

    const acc2 = new AssistAccumulator()
    assert.throws(
      () =>
        acc2.push({
          error: {
            code: 403,
            message: 'Quota exceeded',
            details: [{ reason: 'QUOTA_EXCEEDED' }, { retryDelay: '4s' }],
          },
        }),
      (err) => err.code === 'RATE_LIMIT' && err.status === 403 && err.retryAfterMs === 4000
    )

    const acc3 = new AssistAccumulator()
    assert.throws(
      () => acc3.push({ error: { code: 401, message: 'UNAUTHENTICATED' } }),
      (err) => err.code === 'AUTH' && err.status === 401
    )
  })
})

describe('parseRetryAfterMs', () => {
  const now = Date.UTC(2026, 11, 12, 12, 0, 0)

  it('parses integer and float seconds and clamps to maxMs', () => {
    assert.equal(parseRetryAfterMs('0', now), 0)
    assert.equal(parseRetryAfterMs('5', now), 5000)
    assert.equal(parseRetryAfterMs('1.5', now), 1500)
    assert.equal(parseRetryAfterMs(' 30 ', now), 30_000)
    assert.equal(parseRetryAfterMs('120', now, 60_000), 60_000)
    assert.equal(parseRetryAfterMs('10', now, 3000), 3000)
  })

  it('parses HTTP-date headers and clamps future dates', () => {
    assert.equal(parseRetryAfterMs('Sat, 12 Dec 2026 12:00:10 GMT', now), 10_000)
    assert.equal(parseRetryAfterMs('Sat, 12 Dec 2026 12:00:00 GMT', now), 0)
    assert.equal(parseRetryAfterMs('Sat, 12 Dec 2026 12:05:00 GMT', now, 60_000), 60_000)
  })

  it('returns undefined for missing, invalid, negative, past, overly long, or NaN nowMs values', () => {
    for (const bad of [
      undefined,
      null,
      '',
      '   ',
      '-5',
      '-0.1',
      'NaN',
      'not-a-date',
      'Sat, 12 Dec 2026 11:59:59 GMT',
      '1'.repeat(129),
      'Sat, 12 Dec 2026 12:00:10 GMT' + 'x'.repeat(110),
    ]) {
      assert.equal(parseRetryAfterMs(bad, now), undefined, String(bad))
    }
    assert.equal(parseRetryAfterMs('Sat, 12 Dec 2026 12:00:10 GMT', Number.NaN), undefined)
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

  it('attaches retryAfterMs on 429 and 503 responses and omits when missing/invalid', async () => {
    const cap = makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: FAKE_PORTAL })

    const mock429 = async () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'Retry-After': '12' }),
      text: async () => 'rate limited',
    })
    const mock429RetryInfo = async () => ({
      ok: false,
      status: 429,
      headers: new Headers(),
      text: async () =>
        JSON.stringify([
          {
            error: {
              code: 429,
              message: 'Resource has been exhausted',
              details: [
                { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'LLM_OVERLOADED' },
                { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3.5s' },
              ],
            },
          },
        ]),
    })
    await assert.rejects(
      async () => {
        for await (const _ of streamAssist(cap, { session: 's/1', prompt: 'hi' }, undefined, mock429RetryInfo)) {
          // noop
        }
      },
      (err) => err.code === 'RATE_LIMIT' && err.retryAfterMs === 3500 && /LLM_OVERLOADED/.test(err.message)
    )
    await assert.rejects(
      async () => {
        for await (const _ of streamAssist(cap, { session: 's/1', prompt: 'hi' }, undefined, mock429)) {
          // drain
        }
      },
      (err) => err.code === 'RATE_LIMIT' && err.status === 429 && err.retryAfterMs === 12_000
    )

    const futureDate = new Date(Date.now() + 15_000).toUTCString()
    const mock503 = async () => ({
      ok: false,
      status: 503,
      headers: new Headers({ 'retry-after': futureDate }),
      text: async () => 'service unavailable',
    })
    await assert.rejects(
      async () => {
        for await (const _ of streamAssist(cap, { session: 's/1', prompt: 'hi' }, undefined, mock503)) {
          // drain
        }
      },
      (err) =>
        err.code === 'SERVER' &&
        err.status === 503 &&
        typeof err.retryAfterMs === 'number' &&
        err.retryAfterMs > 0 &&
        err.retryAfterMs <= 16_000
    )

    const mockNoHeader = async () => ({
      ok: false,
      status: 503,
      headers: new Headers(),
      text: async () => 'service unavailable',
    })
    await assert.rejects(
      async () => {
        for await (const _ of streamAssist(cap, { session: 's/1', prompt: 'hi' }, undefined, mockNoHeader)) {
          // drain
        }
      },
      (err) => err.code === 'SERVER' && err.status === 503 && !('retryAfterMs' in err)
    )

    const mockInvalidHeader = async () => ({
      ok: false,
      status: 429,
      headers: new Headers({ 'Retry-After': 'not-a-valid-retry-after' }),
      text: async () => 'rate limited',
    })
    await assert.rejects(
      async () => {
        for await (const _ of streamAssist(cap, { session: 's/1', prompt: 'hi' }, undefined, mockInvalidHeader)) {
          // drain
        }
      },
      (err) => err.code === 'RATE_LIMIT' && err.status === 429 && !('retryAfterMs' in err)
    )

    const mock403Quota = async () => ({
      ok: false,
      status: 403,
      headers: new Headers(),
      text: async () =>
        JSON.stringify({ error: { code: 403, message: 'Quota', details: [{ reason: 'QUOTA_EXCEEDED' }] } }),
    })
    await assert.rejects(
      async () => {
        for await (const _ of streamAssist(cap, { session: 's/1', prompt: 'hi' }, undefined, mock403Quota)) {
          // drain
        }
      },
      (err) => err.code === 'RATE_LIMIT' && err.status === 403
    )
  })

  it('wraps invalid JSON in UPSTREAM for createSession, uploadFile, and streamAssist', async () => {
    const cap = makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: FAKE_PORTAL })

    const badSessionFetch = async () => ({ ok: true, text: async () => '<html>bad</html>' })
    await assert.rejects(
      () => createSession(cap, undefined, badSessionFetch),
      (err) => err.code === 'UPSTREAM' && /widgetCreateSession returned invalid JSON/.test(err.message)
    )

    let call = 0
    const badUploadFetch = async () => {
      call++
      if (call === 1) {
        return {
          ok: true,
          headers: new Headers({ 'x-goog-upload-url': 'https://discoveryengine.clients6.google.com/upload/1' }),
          text: async () => '',
        }
      }
      return { ok: true, text: async () => 'not-json' }
    }
    await assert.rejects(
      () =>
        uploadFile(
          cap,
          '123',
          'sessions/1',
          { bytes: Buffer.from('x'), name: 'a.txt', mimeType: 'text/plain' },
          undefined,
          badUploadFetch
        ),
      (err) => err.code === 'UPSTREAM' && /upload finalize returned invalid JSON/.test(err.message)
    )

    const badStreamFetch = async () => ({
      ok: true,
      body: (async function* () {
        yield new TextEncoder().encode('[{bad}]')
      })(),
    })
    await assert.rejects(
      async () => {
        for await (const _ of streamAssist(cap, { session: 's/1', prompt: 'hi' }, undefined, badStreamFetch)) {
          // drain
        }
      },
      (err) => err.code === 'UPSTREAM' && /widgetStreamAssist returned invalid JSON/.test(err.message)
    )
  })

  it('fetchPortal cancels response body before throwing on 3xx redirects', async () => {
    const cap = makeAuth({ apiKey: FAKE_KEY, cookie: FULL_COOKIE, portalUrl: FAKE_PORTAL })
    let cancelled = 0
    const mockRedirect = (loc) => async () => ({
      status: 302,
      headers: new Headers({ location: loc }),
      body: {
        cancel: async () => {
          cancelled++
        },
      },
    })
    await assert.rejects(
      () => fetchPortal(cap, undefined, mockRedirect('https://accounts.google.com/ServiceLogin')),
      (err) => err.code === 'AUTH' && err.status === 401
    )
    await assert.rejects(
      () => fetchPortal(cap, undefined, mockRedirect('https://other.example.com/')),
      (err) => err.code === 'UPSTREAM' && err.status === 302
    )
    assert.equal(cancelled, 2)
  })
})

describe('mergeSetCookies', () => {
  it('updates changed cookies, skips expired/__Host- cookies, and deduplicates updated', () => {
    const merged = mergeSetCookies('SID=old; __Secure-1PSIDTS=ts1', [
      '__Secure-1PSIDTS=ts2; Path=/; Secure; HttpOnly',
      '__Secure-1PSIDTS=ts3; Path=/; Secure; HttpOnly',
      'SID=gone; Max-Age=0; Path=/',
      'HSID=gone2; Max-Age=-10; Path=/',
      'SSID=gone3; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/',
      '__Host-GAPS=skipme; Path=/; Secure',
      'SIDCC=cc1; Path=/',
    ])
    assert.deepEqual(merged.updated, ['__Secure-1PSIDTS', 'SIDCC'])
    assert.equal(merged.cookie, 'SID=old; __Secure-1PSIDTS=ts3; SIDCC=cc1')
  })
})
