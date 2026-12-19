import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { GeminiEnterpriseAdapter } from '../lib/index.js'
import { callSignature, canonicalJson, detectRepetitionLoop, updateCallHistory } from '../lib/loop-guard.js'
import { scrubTraceSecrets, writeAnomalyTrace } from '../lib/trace.js'
import { makeAuth } from '../lib/wire.js'

describe('loop-guard', () => {
  it('canonicalJson sorts object keys deterministically and handles cycles and non-plain values', () => {
    assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}')
    assert.equal(canonicalJson({ a: 1, b: undefined, c: () => {} }), '{"a":1}')
    assert.equal(canonicalJson([1, undefined, NaN, Infinity, 2n]), '[1,null,null,null,"2"]')
    assert.equal(canonicalJson(new Date('2026-01-02T03:04:05.000Z')), '"2026-01-02T03:04:05.000Z"')

    const cyclic = { name: 'root' }
    cyclic.self = cyclic
    assert.equal(canonicalJson(cyclic), '{"name":"root","self":"[Circular]"}')

    // Shared non-cyclic reference should serialize both times.
    const shared = { x: 1 }
    assert.equal(canonicalJson({ a: shared, b: shared }), '{"a":{"x":1},"b":{"x":1}}')
  })

  it('canonicalJson caps >64-level deep nesting with "[MaxDepth]"', () => {
    let deep = { leaf: 'ok' }
    for (let i = 0; i < 80; i++) deep = { next: deep }
    const serialized = canonicalJson(deep)
    assert.match(serialized, /"\[MaxDepth\]"/)
    assert.doesNotMatch(serialized, /"leaf"/)
  })

  it('callSignature is key-order invariant and returns empty string for empty calls', () => {
    assert.equal(callSignature([]), '')
    assert.equal(callSignature(null), '')

    const sig1 = callSignature([{ name: 'read', arguments: '{"b":2,"a":1}' }])
    const sig2 = callSignature([{ name: 'read', arguments: '{"a":1,"b":2}' }])
    const sig3 = callSignature([{ name: 'read', arguments: { a: 1, b: 2 } }])
    const sigDiff = callSignature([{ name: 'read', arguments: '{"a":1,"b":3}' }])

    assert.equal(sig1.length, 16)
    assert.match(sig1, /^[0-9a-f]{16}$/)
    assert.equal(sig1, sig2)
    assert.equal(sig1, sig3)
    assert.notEqual(sig1, sigDiff)

    const sigBlank = callSignature([{ name: 'ping', arguments: '   ' }])
    const sigEmpty = callSignature([{ name: 'ping', arguments: '' }])
    const sigObj = callSignature([{ name: 'ping', arguments: '{}' }])
    assert.equal(sigBlank, sigEmpty)
    assert.equal(sigBlank, sigObj)
  })

  it('updateCallHistory maintains a ring buffer and resets on non-tool turns', () => {
    let h = []
    for (let i = 0; i < 8; i++) {
      h = updateCallHistory(h, [{ name: 'bash', arguments: JSON.stringify({ cmd: `echo ${i}` }) }], 6)
    }
    assert.equal(h.length, 6)
    assert.equal(h[5], callSignature([{ name: 'bash', arguments: JSON.stringify({ cmd: 'echo 7' }) }]))

    // Non-tool turn resets history.
    h = updateCallHistory(h, [], 6)
    assert.deepEqual(h, [])
  })

  it('detectRepetitionLoop detects identical x3, A-B-A-B cycles, and ignores non-loops', () => {
    assert.deepEqual(detectRepetitionLoop([]), { detected: false })
    assert.deepEqual(detectRepetitionLoop(['a', 'a']), { detected: false })
    assert.deepEqual(detectRepetitionLoop(['a', 'b', 'c', 'd']), { detected: false })
    assert.deepEqual(detectRepetitionLoop(['a', 'b', 'a', 'c']), { detected: false })

    const identical = detectRepetitionLoop(['x', 'a', 'a', 'a'])
    assert.equal(identical.detected, true)
    assert.equal(identical.kind, 'identical')
    assert.match(identical.note, /3 times in a row/)

    const cycle = detectRepetitionLoop(['x', 'a', 'b', 'a', 'b'])
    assert.equal(cycle.detected, true)
    assert.equal(cycle.kind, 'cycle')
    assert.match(cycle.note, /alternating between the same two tool calls/)
  })
})

describe('trace', () => {
  it('scrubTraceSecrets redacts API keys, SAPISIDHASH, headers, Bearer tokens, and Google cookies', () => {
    const apiKey = 'AIzaSy' + 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q'
    const raw = [
      `key=${apiKey}`,
      'SAPISIDHASH 1700000000_abcdef0123456789abcdef0123456789abcdef01',
      'SAPISID1PHASH 1700000000_1111222233334444555566667777888899990000',
      'SAPISID3PHASH 1700000000_aaaaabbbbbcccccdddddeeeeefffff0000011111',
      'Cookie: __Secure-1PSID=secret1; HSID=secret2',
      'Set-Cookie: __Secure-3PSID=secret3; Path=/; HttpOnly',
      'Authorization: Bearer super_secret_token_1234567890',
      'Standalone Bearer another_secret_token_9876543210',
      '__Secure-1PSID=g.a000RawPsidValue12345; __Secure-1PSIDTS=sidts_val; SAPISID=sapisid_val; SID=sid_val',
    ].join('\n')

    const scrubbed = scrubTraceSecrets(raw)
    assert.doesNotMatch(scrubbed, /AIzaSy/)
    assert.doesNotMatch(scrubbed, /abcdef0123456789/)
    assert.doesNotMatch(scrubbed, /1111222233334444/)
    assert.doesNotMatch(scrubbed, /aaaaabbbbbccccc/)
    assert.doesNotMatch(scrubbed, /secret1|secret2|secret3/)
    assert.doesNotMatch(scrubbed, /super_secret_token_1234567890/)
    assert.doesNotMatch(scrubbed, /another_secret_token_9876543210/)
    assert.doesNotMatch(scrubbed, /g\.a000RawPsidValue12345/)
    assert.doesNotMatch(scrubbed, /sidts_val|sapisid_val|sid_val/)
  })

  it('scrubTraceSecrets redacts AIza keys ending in hyphen, JSON-quoted/escaped headers, query keys, __Host- cookies, and portal URLs', () => {
    const hyphenKey = 'AIzaSy' + 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6-' // 39 chars total, ending in '-'
    const raw = [
      `hyphen=${hyphenKey}`,
      `{"cookie":"SID=json_sid_1; __Host-GAPS=host_cookie_val","authorization":"Bearer json_bearer_123456","x-goog-api-key":"json_api_key_secret","set-cookie":"__Secure-Foo=sec_foo","ok":"keep"}`,
      `{\"cookie\":\"SID=esc_sid_2\",\"authorization\":\"Bearer esc_bearer_987654\",\"x-goog-api-key\":\"esc_api_key_secret\"}`,
      'X-Goog-Api-Key: raw_goog_key_secret',
      'https://example.com/v1?foo=1&key=query_secret_999&bar=2',
      'https://business.gemini.google/u/0/home/cid/11111111-2222-3333-4444-555555555555?x=1',
    ].join('\n')

    const scrubbed = scrubTraceSecrets(raw)
    assert.doesNotMatch(scrubbed, /AIzaSy/)
    assert.doesNotMatch(scrubbed, /A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6-/)
    assert.doesNotMatch(scrubbed, /json_sid_1|host_cookie_val|json_bearer_123456|json_api_key_secret|sec_foo/)
    assert.doesNotMatch(scrubbed, /esc_sid_2|esc_bearer_987654|esc_api_key_secret/)
    assert.doesNotMatch(scrubbed, /raw_goog_key_secret/)
    assert.doesNotMatch(scrubbed, /query_secret_999/)
    assert.doesNotMatch(scrubbed, /11111111-2222-3333-4444-555555555555/)
    assert.match(scrubbed, /\[REDACTED_PORTAL_URL\]/)
    assert.match(scrubbed, /"ok":"keep"/)
  })

  it('writeAnomalyTrace writes 0700/0600 files, scrubs secrets, truncates large fields, and prunes oldest traces', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-trace-test-'))
    const traceDir = join(root, 'traces')
    try {
      const secretApiKey = 'AIzaSy' + 'Z9Y8X7W6V5U4T3S2R1Q0P9O8N7M6L5K4J'
      const hugePrompt = `Bearer secret_token_abcdefgh ${'x'.repeat(2000)}`

      const writtenPath = await writeAnomalyTrace({
        dir: traceDir,
        sessionKey: 'sess-__Secure-1PSID=leaked_cookie_val',
        reason: '../bad/reason: name!',
        model: 'gemini-4-neon',
        prompt: hugePrompt,
        reply: {
          text: `Cookie: SID=leaked_sid\n${'y'.repeat(1000)}`,
          thought: `key=${secretApiKey}`,
        },
        parsed: {
          raw: `Authorization: Bearer leaked_bearer_999999`,
          headers: { Cookie: 'raw_cookie', apiKey: 'raw_key', api_key: 'raw_key2', 'X-Goog-Api-Key': 'raw_xkey' },
        },
        error: new Error(`SAPISIDHASH 123_leakedhash`),
        maxFiles: 3,
        maxFieldChars: 120,
      })

      assert.ok(writtenPath)
      const name = basename(writtenPath)
      assert.match(name, /^\d{8}-\d{6}-\d{3}-[a-zA-Z0-9._-]+-[0-9a-f]{8}\.json$/)
      assert.ok(!name.includes('..'))

      if (process.platform !== 'win32') {
        const dirMode = statSync(traceDir).mode & 0o777
        const fileMode = statSync(writtenPath).mode & 0o777
        assert.equal(dirMode, 0o700)
        assert.equal(fileMode, 0o600)
      }

      const rawJson = readFileSync(writtenPath, 'utf8')
      assert.doesNotMatch(rawJson, /leaked_cookie_val|leaked_sid|leaked_bearer_999999|123_leakedhash|AIzaSy/)
      assert.doesNotMatch(rawJson, /secret_token_abcdefgh/)

      const data = JSON.parse(rawJson)
      assert.ok(data.prompt.length <= 120)
      assert.ok(data.reply.text.length <= 120)
      assert.equal(data.parsed.headers.Cookie, '[REDACTED]')
      assert.equal(data.parsed.headers.apiKey, '[REDACTED]')
      assert.equal(data.parsed.headers.api_key, '[REDACTED]')
      assert.equal(data.parsed.headers['X-Goog-Api-Key'], '[REDACTED]')

      // Non-trace files (including unrelated .json) and subdirectories must be ignored during pruning.
      writeFileSync(join(traceDir, 'keep.txt'), 'keep')
      writeFileSync(join(traceDir, 'unrelated.json'), '{}')
      mkdirSync(join(traceDir, 'subdir'))

      // Seed explicit mtimes so oldest-first pruning order is deterministic.
      const old1 = join(traceDir, '00000000-000000-000-oldest1-11111111.json')
      const old2 = join(traceDir, '00000000-000000-000-oldest2-22222222.json')
      writeFileSync(old1, '{}')
      writeFileSync(old2, '{}')
      utimesSync(old1, new Date(1000), new Date(1000))
      utimesSync(old2, new Date(2000), new Date(2000))
      utimesSync(writtenPath, new Date(3000), new Date(3000))

      // Write 2 newer traces with maxFiles = 3 -> old1 and old2 must be pruned first.
      const newerPaths = []
      for (let i = 0; i < 2; i++) {
        const p = await writeAnomalyTrace({
          dir: traceDir,
          sessionKey: `s-${i}`,
          reason: `event_${i}`,
          model: 'gemini-4-neon',
          prompt: `p-${i}`,
          maxFiles: 3,
        })
        assert.ok(p)
        newerPaths.push(basename(p))
      }

      const entries = readdirSync(traceDir)
      const jsonEntries = entries.filter((e) => e.endsWith('.json'))
      assert.equal(jsonEntries.length, 4)
      assert.ok(jsonEntries.includes('unrelated.json'))
      assert.ok(!jsonEntries.includes(basename(old1)))
      assert.ok(!jsonEntries.includes(basename(old2)))
      assert.ok(jsonEntries.includes(basename(writtenPath)))
      for (const np of newerPaths) assert.ok(jsonEntries.includes(np))
      assert.ok(entries.includes('keep.txt'))
      assert.ok(entries.includes('subdir'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('writeAnomalyTrace rejects symlinked traceDir and caps >64-level deep nesting', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-trace-sec-'))
    const realDir = join(root, 'real')
    const linkDir = join(root, 'link')
    const deepDir = join(root, 'deep')
    mkdirSync(realDir)
    try {
      if (process.platform !== 'win32') {
        symlinkSync(realDir, linkDir)
        const warnings = []
        const res = await writeAnomalyTrace({
          dir: linkDir,
          reason: 'symlink_test',
          logger: { warn: (msg) => warnings.push(msg) },
        })
        assert.equal(res, null)
        assert.equal(warnings.length, 1)
        assert.match(warnings[0], /symlink/i)
        assert.equal(readdirSync(realDir).length, 0)
      }

      let deep = { leaf: 'secret_leaf' }
      for (let i = 0; i < 80; i++) deep = { next: deep }
      const writtenPath = await writeAnomalyTrace({
        dir: deepDir,
        reason: 'deep_nesting',
        parsed: deep,
      })
      assert.ok(writtenPath)
      const rawJson = readFileSync(writtenPath, 'utf8')
      assert.match(rawJson, /"\[MaxDepth\]"/)
      assert.doesNotMatch(rawJson, /secret_leaf/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('writeAnomalyTrace never throws on filesystem errors and logs a warning', async () => {
    const warnings = []
    const impossibleDir =
      process.platform !== 'win32' ? '/dev/null/impossible-trace-dir' : join(tmpdir(), 'nul', 'impossible-trace-dir')
    const res = await writeAnomalyTrace({
      dir: impossibleDir,
      reason: 'fs_fail',
      logger: { warn: (msg) => warnings.push(msg) },
    })
    assert.equal(res, null)
    assert.equal(warnings.length, 1)
  })
})

describe('GeminiEnterpriseAdapter hardening integration', () => {
  const FAKE_CAP = makeAuth({
    apiKey: 'AIzaSy' + 'E'.repeat(33),
    cookie: 'SID=s1; HSID=h1; SSID=ss1; SAPISID=sap1; __Secure-1PSID=p1',
    portalUrl: 'https://portal.example.com/u/0/home/cid/11111111-2222-3333-4444-555555555555',
  })

  const sseText = (text) => {
    const enc = new TextEncoder()
    const payload = JSON.stringify([
      {
        streamAssistResponse: { answer: { state: 'SUCCEEDED', replies: [{ groundedContent: { content: { text } } }] } },
      },
    ])
    return {
      ok: true,
      status: 200,
      body: (async function* () {
        yield enc.encode(payload)
      })(),
    }
  }

  const collect = async (gen) => {
    const out = []
    for await (const c of gen) out.push(c)
    return out
  }

  it('repairs prefixed/flattened/stringified tool calls, detects loops, and writes scrubbed anomaly traces', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-adapter-harden-'))
    const traceDir = join(root, 'traces')
    const prompts = []
    let turn = 0
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name: 'sessions/s-h1' } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        prompts.push(body.streamAssistRequest.query.parts[0].text)
        turn++
        if (turn <= 3) {
          return sseText(
            '<tool_call>{"name":"default_api:read","file_path":"a.js","limit":"10","verbose":"true"}</tool_call>'
          )
        }
        return sseText('Done inspecting a.js')
      }
      throw new Error(`unexpected url: ${url}`)
    }

    const tools = [
      {
        name: 'read',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            limit: { type: 'integer' },
            verbose: { type: 'boolean' },
          },
          required: ['file_path'],
        },
      },
    ]

    try {
      const adapter = new GeminiEnterpriseAdapter(
        {
          providerId: 'gemini-enterprise-web',
          webSearch: false,
          contextWindow: 1_000_000,
          compactThreshold: 0,
          requestTimeoutMs: 30_000,
          timeZone: 'UTC',
          browserRefresh: false,
          traceMode: 'anomalies',
          traceMaxFiles: 10,
        },
        { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} }, traceDir }
      )

      const messages = [{ role: 'user', content: 'Inspect a.js' }]
      for (let i = 0; i < 3; i++) {
        const chunks = await collect(adapter.stream({ sessionId: 'sess-loop', model: 'auto', messages, tools }))
        const tc = chunks.find((c) => c.type === 'block-end' && c.block.type === 'tool-call')
        assert.ok(tc)
        assert.equal(tc.block.name, 'read')
        assert.deepEqual(JSON.parse(tc.block.arguments), { file_path: 'a.js', limit: 10, verbose: true })
        messages.push({ role: 'assistant', content: [tc.block] })
        messages.push({ role: 'tool', toolCallId: tc.block.id, content: 'err: retry', isError: true })
      }

      // 4th turn should receive the loop-breaker note in deltaPrompt.
      const chunks4 = await collect(adapter.stream({ sessionId: 'sess-loop', model: 'auto', messages, tools }))
      assert.match(prompts[3], /Loop guard: you repeated the exact same tool call 3 times/)
      assert.ok(chunks4.some((c) => c.type === 'block-end' && c.block.type === 'text' && c.block.text.includes('Done')))

      // Anomaly trace for loop-identical must be written.
      const traces = readdirSync(traceDir).filter((f) => f.endsWith('.json'))
      assert.equal(traces.length, 1)
      assert.match(traces[0], /loop-identical/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('propagates retryAfterMs on 429 errors and records scrubbed error trace without poisoning turn-0 sessions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-adapter-429-'))
    const traceDir = join(root, 'traces')
    let attempts = 0
    const fetchImpl = async (url) => {
      if (url.includes('widgetCreateSession')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ session: { name: `sessions/s-${++attempts}` } }),
        }
      }
      if (url.includes('widgetStreamAssist')) {
        if (attempts === 1) {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ 'retry-after': '7' }),
            text: async () => 'Too Many Requests',
          }
        }
        return sseText('Recovered on retry')
      }
      throw new Error(`unexpected url: ${url}`)
    }

    try {
      const adapter = new GeminiEnterpriseAdapter(
        {
          providerId: 'gemini-enterprise-web',
          webSearch: false,
          contextWindow: 1_000_000,
          compactThreshold: 0,
          requestTimeoutMs: 30_000,
          timeZone: 'UTC',
          browserRefresh: false,
          traceMode: 'anomalies',
          traceMaxFiles: 10,
        },
        { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} }, traceDir }
      )

      const msgs = [{ role: 'user', content: 'Hello' }]
      const failChunks = await collect(adapter.stream({ sessionId: 'sess-429', model: 'auto', messages: msgs }))
      const finishFail = failChunks.find((c) => c.type === 'finish')
      assert.equal(finishFail.reason.kind, 'error')
      assert.equal(finishFail.reason.failure.code, 'RATE_LIMIT')
      assert.equal(finishFail.reason.failure.retryAfterMs, 7000)

      const traces = readdirSync(traceDir).filter((f) => f.endsWith('.json'))
      assert.equal(traces.length, 1)
      assert.match(traces[0], /error-rate_limit/)
      const errTrace = JSON.parse(readFileSync(join(traceDir, traces[0]), 'utf8'))
      assert.equal(errTrace.error.code, 'RATE_LIMIT')
      assert.equal(errTrace.error.status, 429)
      assert.equal(errTrace.error.retryAfterMs, 7000)

      // Next turn-0 retry should create a fresh session cleanly.
      const okChunks = await collect(adapter.stream({ sessionId: 'sess-429', model: 'auto', messages: msgs }))
      const finishOk = okChunks.find((c) => c.type === 'finish')
      assert.equal(finishOk.reason.kind, 'stop')
      assert.equal(attempts, 2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('preserves Google session on lone trailing </assistant> and still resets on hallucinated continuation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-adapter-closing-tag-'))
    const traceDir = join(root, 'traces')
    let created = 0
    const usedSessions = []
    let turn = 0
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        created++
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ session: { name: `sessions/s-ct-${created}` } }),
        }
      }
      if (url.includes('widgetStreamAssist')) {
        usedSessions.push(body.streamAssistRequest.session)
        turn++
        if (turn === 1) {
          return sseText('<tool_call>{"name":"read","arguments":{"file_path":"a.js"}}</tool_call>\n</assistant>')
        }
        if (turn === 2) {
          return sseText(
            '<tool_call>{"name":"read","arguments":{"file_path":"b.js"}}</tool_call>\n</assistant>\n<tool_result id="fake" name="read">hallucinated</tool_result>'
          )
        }
        return sseText('Done.')
      }
      throw new Error(`unexpected url: ${url}`)
    }

    const tools = [
      {
        name: 'read',
        description: 'Read a file',
        parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
      },
    ]

    try {
      const adapter = new GeminiEnterpriseAdapter(
        {
          providerId: 'gemini-enterprise-web',
          webSearch: false,
          contextWindow: 1_000_000,
          compactThreshold: 0,
          requestTimeoutMs: 30_000,
          timeZone: 'UTC',
          browserRefresh: false,
          traceMode: 'anomalies',
          traceMaxFiles: 10,
        },
        { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} }, traceDir }
      )

      const history = [{ role: 'user', content: 'Inspect files' }]

      // Turn 1: lone trailing </assistant> should NOT write a truncated trace or drop the session.
      const c1 = await collect(adapter.stream({ sessionId: 'sess-ct', model: 'auto', messages: history, tools }))
      const tc1 = c1.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block
      assert.equal(tc1.name, 'read')
      assert.equal(created, 1)
      assert.equal(readdirSync(root).includes('traces') ? readdirSync(traceDir).length : 0, 0)

      history.push({ role: 'assistant', content: [tc1] })
      history.push({ role: 'tool', toolCallId: tc1.id, content: 'contents of a.js', isError: false })

      // Turn 2: reuses s-ct-1, then emits hallucinated continuation -> records truncated trace and drops session.
      const c2 = await collect(adapter.stream({ sessionId: 'sess-ct', model: 'auto', messages: history, tools }))
      const tc2 = c2.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block
      assert.equal(usedSessions[1], 'sessions/s-ct-1')
      assert.equal(created, 1)
      const traces = readdirSync(traceDir).filter((f) => f.endsWith('.json'))
      assert.equal(traces.length, 1)
      assert.match(traces[0], /truncated/)

      history.push({ role: 'assistant', content: [tc2] })
      history.push({ role: 'tool', toolCallId: tc2.id, content: 'contents of b.js', isError: false })

      // Turn 3: starts in a fresh Google session because turn 2 genuinely hallucinated a continuation.
      const c3 = await collect(adapter.stream({ sessionId: 'sess-ct', model: 'auto', messages: history, tools }))
      assert.equal(c3.find((c) => c.type === 'finish').reason.kind, 'stop')
      assert.equal(created, 2)
      assert.equal(usedSessions[2], 'sessions/s-ct-2')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
