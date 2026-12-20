import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { GeminiEnterpriseAdapter, estTokens, resolveCompactThreshold } from '../lib/index.js'
import { COMPACT_PROMPT, compactedPrompt } from '../lib/protocol.js'
import { makeAuth } from '../lib/wire.js'

const FAKE_CAP = makeAuth({
  apiKey: 'AIzaSy' + 'D'.repeat(33),
  cookie: 'SID=s1; HSID=h1; SSID=ss1; SAPISID=sap1; __Secure-1PSID=p1',
  portalUrl: 'https://portal.example.com/u/0/home/cid/11111111-2222-3333-4444-555555555555',
})

function sseResponse(text) {
  const enc = new TextEncoder()
  const payload = JSON.stringify([
    { streamAssistResponse: { answer: { state: 'SUCCEEDED', replies: [{ groundedContent: { content: { text } } }] } } },
  ])
  return {
    ok: true,
    status: 200,
    body: (async function* () {
      yield enc.encode(payload)
    })(),
  }
}

async function collect(gen) {
  const chunks = []
  for await (const c of gen) chunks.push(c)
  return chunks
}

describe('estTokens & resolveCompactThreshold', () => {
  it('weights ASCII prose, code punctuation, CJK, and uploaded images accurately', () => {
    assert.equal(estTokens(''), 0)
    assert.equal(estTokens('a'.repeat(40)), 10) // 40 * 0.25
    assert.equal(estTokens('{}[]():;,"'), 5) // 10 * 0.5
    assert.equal(estTokens('中文测试'.repeat(5)), 13) // 20 * 0.65
    assert.equal(estTokens('hi', 2), 1 + 2 * 258)
    assert.equal(estTokens('hi', NaN), 1)
  })

  it('resolves ratios (0-1], absolute token counts (>1), and disabled (<=0 / NaN / boolean / empty)', () => {
    assert.equal(resolveCompactThreshold(0.3, 1_000_000), 300_000)
    assert.equal(resolveCompactThreshold(1, 500_000), 500_000)
    assert.equal(resolveCompactThreshold(250_000, 1_048_576), 250_000)
    assert.equal(resolveCompactThreshold(0, 1_048_576), 0)
    assert.equal(resolveCompactThreshold(-5, 1_048_576), 0)
    assert.equal(resolveCompactThreshold('bad', 1_048_576), 0)
    assert.equal(resolveCompactThreshold('', 1_048_576), 0)
    assert.equal(resolveCompactThreshold(true, 1_048_576), 0)
    assert.equal(resolveCompactThreshold(0.3, 0), 0)
  })
})

describe('compactedPrompt', () => {
  it('includes summary, recent messages with resolved tool names, and tool specs', () => {
    const all = [
      { role: 'system', content: 'System rule.' },
      { role: 'user', content: 'Old turn' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"a.js"}' }],
      },
      { role: 'tool', toolCallId: 'c1', content: 'contents', isError: false },
    ]
    const tools = [
      {
        name: 'read',
        description: 'Read file',
        parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      },
    ]
    const out = compactedPrompt('Goal: inspect a.js', all.slice(2), all, tools)
    assert.match(out, /# Previous session summary \(auto-compacted\)\nGoal: inspect a\.js/)
    assert.match(out, /<tool_result id="c1" name="read">\ncontents\n<\/tool_result>/)
    assert.doesNotMatch(out, /Old turn/)
  })
})

describe('GeminiEnterpriseAdapter auto-compaction', () => {
  it('summarizes existing session and rolls over using ratio threshold', async () => {
    let sessionSeq = 0
    const calls = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        calls.push({ kind: 'createSession', name })
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        const req = body.streamAssistRequest
        calls.push({
          kind: 'streamAssist',
          session: req.session,
          prompt: req.query.parts[0].text,
          toolsSpec: req.toolsSpec,
        })
        if (req.query.parts[0].text === COMPACT_PROMPT) {
          return sseResponse('Summary: user is building feature X in src/app.js.')
        }
        return sseResponse(`Reply #${calls.filter((c) => c.kind === 'streamAssist').length}`)
      }
      throw new Error(`unexpected url: ${url}`)
    }

    // contextWindow=200 * compactThreshold=0.25 => triggers at 50 tokens
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: true,
        contextWindow: 200,
        compactThreshold: 0.25,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )

    const t1Msgs = [{ role: 'user', content: 'A'.repeat(240) }]
    const t1 = await collect(adapter.stream({ sessionId: 'chat-1', messages: t1Msgs, tools: [] }))
    const t1Text = t1.find((c) => c.type === 'text-delta')?.text
    assert.equal(t1Text, 'Reply #1')
    assert.equal(sessionSeq, 1)

    const t2Msgs = [
      ...t1Msgs,
      { role: 'assistant', content: [{ type: 'text', text: t1Text }] },
      { role: 'user', content: 'Next step please' },
    ]
    const t2 = await collect(adapter.stream({ sessionId: 'chat-1', messages: t2Msgs, tools: [] }))
    assert.equal(sessionSeq, 2)

    const assists = calls.filter((c) => c.kind === 'streamAssist')
    assert.equal(assists.length, 3)
    assert.equal(assists[1].session, 'collections/default_collection/sessions/s-1')
    assert.equal(assists[1].prompt, COMPACT_PROMPT)
    assert.equal(assists[1].toolsSpec, undefined)
    assert.equal(assists[2].session, 'collections/default_collection/sessions/s-2')
    assert.match(assists[2].prompt, /Summary: user is building feature X in src\/app\.js\./)
    assert.match(assists[2].prompt, /Next step please/)
    assert.doesNotMatch(assists[2].prompt, /A{100}/)

    const reasoning = t2
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('')
    assert.match(reasoning, /Compacted session/)
    const reasoningEnd = t2.find((c) => c.type === 'block-end' && c.block?.type === 'reasoning')
    assert.match(reasoningEnd?.block?.text ?? '', /Compacted session/)
    assert.equal(t2.find((c) => c.type === 'text-delta')?.text, 'Reply #3')

    // Turn 3 reuses s-2 without re-compacting (anti-loop compactFloor protects even with low threshold)
    const t3Msgs = [
      ...t2Msgs,
      { role: 'assistant', content: [{ type: 'text', text: 'Reply #3' }] },
      { role: 'user', content: 'Follow up' },
    ]
    await collect(adapter.stream({ sessionId: 'chat-1', messages: t3Msgs, tools: [] }))
    assert.equal(sessionSeq, 2)
  })

  it('supports exact token threshold (>1) and falls back to fullPrompt if summarization fails', async () => {
    let sessionSeq = 0
    const assistSessions = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        const req = body.streamAssistRequest
        assistSessions.push(req.session)
        if (req.query.parts[0].text === COMPACT_PROMPT) {
          return { ok: false, status: 400, text: async () => 'PROMPT_TOO_LARGE' }
        }
        return sseResponse('Recovered')
      }
      throw new Error(`unexpected url: ${url}`)
    }

    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 20,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )

    const m1 = [{ role: 'user', content: 'B'.repeat(200) }]
    await collect(adapter.stream({ sessionId: 'chat-2', messages: m1, tools: [] }))
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'Recovered' }] },
      { role: 'user', content: 'Still here?' },
    ]
    const out = await collect(adapter.stream({ sessionId: 'chat-2', messages: m2, tools: [] }))
    // Post-run compaction failed with 400, so session stays alive on s-1 without crashing
    assert.equal(sessionSeq, 1)
    assert.equal(assistSessions.at(-1), 'collections/default_collection/sessions/s-1')
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Recovered')
  })

  it('does not compact when compactThreshold is 0', async () => {
    let sessionSeq = 0
    const fetchImpl = async (url) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      return sseResponse('OK')
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const m1 = [{ role: 'user', content: 'C'.repeat(400) }]
    await collect(adapter.stream({ sessionId: 'chat-3', messages: m1, tools: [] }))
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'OK' }] },
      { role: 'user', content: 'More' },
    ]
    await collect(adapter.stream({ sessionId: 'chat-3', messages: m2, tools: [] }))
    assert.equal(sessionSeq, 1)
  })

  it('retains preceding assistant tool-call when compacting on a tool-result turn and supports AUTH retry after summary', async () => {
    let sessionSeq = 0
    let createAuthFailedOnce = false
    const assistPrompts = []
    const fetchImpl = async (url, init) => {
      if (url.includes('RotateCookies')) {
        return {
          ok: true,
          status: 200,
          headers: { getSetCookie: () => ['SIDCC=rotated1; Path=/'] },
          text: async () => '',
        }
      }
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        if (sessionSeq === 1 && !createAuthFailedOnce) {
          createAuthFailedOnce = true
          return { ok: false, status: 401, text: async () => '{"error":{"message":"UNAUTHENTICATED"}}' }
        }
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        const text = body.streamAssistRequest.query.parts[0].text
        assistPrompts.push(text)
        if (text === COMPACT_PROMPT) return sseResponse('Summary: reading config.')
        if (assistPrompts.length === 1) {
          return sseResponse('<tool_call>{"name":"read","arguments":{"file_path":"a.js"}}</tool_call>')
        }
        return sseResponse('All done')
      }
      throw new Error(`unexpected url: ${url}`)
    }

    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 40,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const tools = [
      {
        name: 'read',
        description: 'Read',
        parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      },
    ]
    const m1 = [{ role: 'user', content: 'X'.repeat(200) }]
    const t1 = await collect(adapter.stream({ sessionId: 'chat-tool', messages: m1, tools }))
    const tc = t1.find((c) => c.type === 'tool-call-delta')
    assert.ok(tc)

    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'tool-call', id: tc.id, name: 'read', arguments: tc.argumentsDelta }] },
      { role: 'tool', toolCallId: tc.id, content: 'file-contents', isError: false },
    ]
    // Mid-run tool-result turn MUST NOT auto-compact; it finishes on s-1, then compacts right after 'All done'
    const t2 = await collect(adapter.stream({ sessionId: 'chat-tool', messages: m2, tools }))
    assert.equal(sessionSeq, 1)
    assert.equal(t2.find((c) => c.type === 'text-delta')?.text, 'All done')
    assert.equal(assistPrompts.at(-1), COMPACT_PROMPT)

    // Next user turn rolls into fresh s-2 (with AUTH retry on createSession) and includes DSH preamble/protocol/tools
    const m3 = [
      ...m2,
      { role: 'assistant', content: [{ type: 'text', text: 'All done' }] },
      { role: 'user', content: 'Now edit a.js' },
    ]
    const t3 = await collect(adapter.stream({ sessionId: 'chat-tool', messages: m3, tools }))
    assert.equal(createAuthFailedOnce, true)
    assert.equal(sessionSeq, 2)
    assert.equal(t3.find((c) => c.type === 'text-delta')?.text, 'All done')
    const compacted = assistPrompts.at(-1)
    assert.match(compacted, /Summary: reading config\./)
    assert.match(compacted, /DeepSeek Harness/)
    assert.match(compacted, /## How to use my tools/)
    assert.match(compacted, /## Available tools/)
    assert.match(compacted, /Now edit a\.js/)
  })

  it('compactSession (/gecompact) summarizes immediately and rolls next turn into a fresh Google session', async () => {
    let sessionSeq = 0
    const assists = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        const req = body.streamAssistRequest
        assists.push({ session: req.session, prompt: req.query.parts[0].text })
        if (req.query.parts[0].text === COMPACT_PROMPT) {
          return sseResponse('Manual summary: user finished step 1.')
        }
        return sseResponse(`Turn reply ${assists.length}`)
      }
      throw new Error(`unexpected url: ${url}`)
    }

    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )

    // Before any turn, compactSession returns NO_SESSION
    const none = await adapter.compactSession('chat-manual')
    assert.equal(none.ok, false)
    assert.equal(none.code, 'NO_SESSION')

    // Turn 1 creates s-1
    const m1 = [{ role: 'user', content: 'Start task' }]
    await collect(adapter.stream({ sessionId: 'chat-manual', messages: m1, tools: [] }))
    assert.equal(sessionSeq, 1)

    // /gecompact summarizes s-1 immediately
    const res = await adapter.compactSession('chat-manual')
    assert.equal(res.ok, true)
    assert.ok(res.summaryTokens > 0)
    assert.equal(assists[1].session, 'collections/default_collection/sessions/s-1')
    assert.equal(assists[1].prompt, COMPACT_PROMPT)

    // Calling /gecompact again before next turn is idempotent
    const again = await adapter.compactSession('chat-manual')
    assert.equal(again.ok, true)
    assert.equal(again.alreadyCompacted, true)
    assert.equal(assists.length, 2)

    // Turn 2 rolls over to fresh s-2 carrying the manual summary
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'Turn reply 1' }] },
      { role: 'user', content: 'Continue step 2' },
    ]
    const t2 = await collect(adapter.stream({ sessionId: 'chat-manual', messages: m2, tools: [] }))
    assert.equal(sessionSeq, 2)
    assert.equal(assists[2].session, 'collections/default_collection/sessions/s-2')
    assert.match(assists[2].prompt, /Manual summary: user finished step 1\./)
    assert.match(assists[2].prompt, /Continue step 2/)
    const reasoningEnd = t2.find((c) => c.type === 'block-end' && c.block?.type === 'reasoning')
    assert.match(reasoningEnd?.block?.text ?? '', /Compacted session/)
  })

  it('rotates Google session immediately on TIMEOUT and sends Connection: close on streamAssist', async () => {
    let sessionSeq = 0
    const assists = []
    let shouldTimeout = false
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        assert.equal(init.headers?.connection, 'close')
        const req = body.streamAssistRequest
        assists.push({ session: req.session, prompt: req.query.parts[0].text })
        if (shouldTimeout) {
          shouldTimeout = false
          const err = new Error('The operation timed out')
          err.name = 'TimeoutError'
          throw err
        }
        return sseResponse(`Reply ${assists.length}`)
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const m1 = [{ role: 'user', content: 'First turn ' + 'A'.repeat(500) }]
    await collect(adapter.stream({ sessionId: 'chat-timeout', messages: m1, tools: [] }))
    assert.equal(sessionSeq, 1)

    shouldTimeout = true
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
      { role: 'user', content: 'Second turn' },
    ]
    const failed = await collect(adapter.stream({ sessionId: 'chat-timeout', messages: m2, tools: [] }))
    assert.equal(failed.at(-1)?.reason?.failure?.code, 'TIMEOUT')

    // Retry after timeout rotates to fresh s-2 instead of burning a second timeout on wedged s-1
    const ok = await collect(adapter.stream({ sessionId: 'chat-timeout', messages: m2, tools: [] }))
    assert.equal(sessionSeq, 2)
    assert.equal(ok.find((c) => c.type === 'text-delta')?.text, 'Reply 3')
    assert.equal(assists[2].session, 'collections/default_collection/sessions/s-2')
    assert.match(assists[2].prompt, /First turn/)
    assert.match(assists[2].prompt, /Second turn/)
  })

  it('prunes old tool results first and omits oversized older turns without uploading conversation-history.txt', async () => {
    let sessionSeq = 0
    let uploads = 0
    const assists = []
    const fetchImpl = async (url, init) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes(':uploadFile') || url.includes('upload-target')) {
        uploads++
        throw new Error('must not auto-upload conversation-history.txt')
      }
      if (url.includes('widgetStreamAssist')) {
        const req = JSON.parse(init.body).streamAssistRequest
        assists.push({ session: req.session, prompt: req.query.parts[0].text, fileIds: req.fileIds })
        return sseResponse('Recovered with tiered replay')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        maxQueryChars: 10_000,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    // Case 1: oversized old tool result gets deterministically stubbed and fits without dropping turns
    const toolMsgs = [
      { role: 'user', content: 'Inspect big file' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: '{"file_path":"big.js"}' }],
      },
      { role: 'tool', toolCallId: 'c1', content: 'L'.repeat(15_000) },
      { role: 'assistant', content: [{ type: 'text', text: 'Read big.js.' }] },
      { role: 'user', content: 'Turn 2' },
      { role: 'assistant', content: [{ type: 'text', text: 'Reply 2' }] },
      { role: 'user', content: 'Turn 3' },
      { role: 'assistant', content: [{ type: 'text', text: 'Reply 3' }] },
      { role: 'user', content: 'Turn 4' },
      { role: 'assistant', content: [{ type: 'text', text: 'Reply 4' }] },
      { role: 'user', content: 'Latest tool question' },
    ]
    const out1 = await collect(adapter.stream({ sessionId: 'chat-prune', messages: toolMsgs, tools: [] }))
    assert.equal(out1.find((c) => c.type === 'text-delta')?.text, 'Recovered with tiered replay')
    assert.equal(uploads, 0)
    assert.deepEqual(assists[0].fileIds, [])
    assert.ok(assists[0].prompt.length <= 10_000)
    assert.match(assists[0].prompt, /read output omitted \(15000 chars\)/)
    assert.match(assists[0].prompt, /Inspect big file/)
    assert.match(assists[0].prompt, /Latest tool question/)

    // Case 2: oversized prose history omits older turns and points to session_event_search (no file upload)
    const proseMsgs = [
      { role: 'user', content: 'Old turn 1: ' + 'X'.repeat(6000) },
      { role: 'assistant', content: [{ type: 'text', text: 'Old reply 1: ' + 'Y'.repeat(6000) }] },
      { role: 'user', content: 'Latest prose question' },
    ]
    const out2 = await collect(adapter.stream({ sessionId: 'chat-omit', messages: proseMsgs, tools: [] }))
    assert.equal(out2.find((c) => c.type === 'text-delta')?.text, 'Recovered with tiered replay')
    assert.equal(uploads, 0)
    assert.deepEqual(assists[1].fileIds, [])
    assert.ok(assists[1].prompt.length <= 10_000)
    assert.match(assists[1].prompt, /session_event_search/)
    assert.match(assists[1].prompt, /Latest prose question/)
  })

  it('recovers automatically from HTTP 400 PROMPT_TOO_LARGE in a fresh session', async () => {
    let sessionSeq = 0
    const assists = []
    const fetchImpl = async (url, init) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('/u/0/home/cid/')) {
        return { ok: false, status: 500, text: async () => 'no portal' }
      }
      if (url.includes('widgetStreamAssist')) {
        const req = JSON.parse(init.body).streamAssistRequest
        assists.push({ session: req.session, prompt: req.query.parts[0].text })
        if (assists.length === 1) {
          return {
            ok: false,
            status: 400,
            headers: { get: () => null },
            text: async () => '{"error":{"code":400,"details":[{"reason":"PROMPT_TOO_LARGE"}]}}',
          }
        }
        return sseResponse('Recovered after 400')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        maxQueryChars: 120_000,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const msgs = [
      { role: 'user', content: 'Huge history ' + 'Z'.repeat(30_000) },
      { role: 'assistant', content: [{ type: 'text', text: 'Ack' }] },
      { role: 'user', content: 'Final prompt' },
    ]
    const out = await collect(adapter.stream({ sessionId: 'chat-400', messages: msgs, tools: [] }))
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Recovered after 400')
    assert.equal(sessionSeq, 2)
    assert.equal(assists.length, 2)
    assert.ok(assists[1].prompt.length < assists[0].prompt.length)
    assert.match(assists[1].prompt, /Final prompt/)
  })

  it('preserves compacted summary without re-offloading raw history when over maxQueryChars', async () => {
    let sessionSeq = 0
    let uploads = 0
    const assists = []
    const fetchImpl = async (url, init) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes(':uploadFile') || url.includes('upload.google.com')) {
        uploads++
        throw new Error('must not upload conversation-history.txt after compaction')
      }
      if (url.includes('widgetStreamAssist')) {
        const req = JSON.parse(init.body).streamAssistRequest
        assists.push({ session: req.session, prompt: req.query.parts[0].text, fileIds: req.fileIds })
        if (req.query.parts[0].text.includes('handoff brief')) return sseResponse('SUMMARY_MARKER: key state')
        return sseResponse(assists.length === 1 ? 'First reply' : 'Compacted reply')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 50,
        maxQueryChars: 6_000,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const m1 = [{ role: 'user', content: 'Initial ' + 'A'.repeat(1_000) }]
    await collect(adapter.stream({ sessionId: 'chat-compact-cap', messages: m1, tools: [] }))
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'First reply' }] },
      { role: 'user', content: 'Follow-up ' + 'B'.repeat(7_000) },
    ]
    const out = await collect(adapter.stream({ sessionId: 'chat-compact-cap', messages: m2, tools: [] }))
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Compacted reply')
    assert.equal(uploads, 0)
    assert.equal(sessionSeq, 2)
    const finalAssist = assists.at(-1)
    assert.deepEqual(finalAssist.fileIds, [])
    assert.match(finalAssist.prompt, /SUMMARY_MARKER: key state/)
    assert.ok(finalAssist.prompt.length <= 6_000)
  })

  it('does not offload turn-1 multi-user-message batches to conversation-history.txt', async () => {
    let uploads = 0
    const assists = []
    const fetchImpl = async (url, init) => {
      if (url.includes('widgetCreateSession')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ session: { name: 'collections/default_collection/sessions/s-1' } }),
        }
      }
      if (url.includes(':uploadFile') || url.includes('upload.google.com')) {
        uploads++
        throw new Error('must not upload on turn 1')
      }
      if (url.includes('widgetStreamAssist')) {
        const req = JSON.parse(init.body).streamAssistRequest
        assists.push({ prompt: req.query.parts[0].text, fileIds: req.fileIds })
        return sseResponse('Turn 1 ok')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        maxQueryChars: 10_000,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const msgs = [
      { role: 'user', content: 'Actual user prompt ' + 'U'.repeat(5_000) },
      { role: 'user', content: '<system-reminder>skills ' + 'S'.repeat(4_000) + '</system-reminder>' },
      { role: 'user', content: 'MNEMON RUNTIME MEMORY SNAPSHOT ' + 'M'.repeat(4_000) },
    ]
    const out = await collect(adapter.stream({ sessionId: 'chat-turn1', messages: msgs, tools: [] }))
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Turn 1 ok')
    assert.equal(uploads, 0)
    assert.deepEqual(assists[0].fileIds, [])
    assert.match(assists[0].prompt, /Actual user prompt/)
  })

  it('recovers from HTTP 400 FILE_SIZE_TOO_LARGE via inline trim without re-uploading history file', async () => {
    let sessionSeq = 0
    let uploadCount = 0
    const assists = []
    const fetchImpl = async (url, init) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('/u/0/home/cid/')) {
        return { ok: true, status: 200, text: async () => '"projectNumber":"999"' }
      }
      if (url.includes(':uploadFile')) {
        uploadCount++
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-goog-upload-url': 'https://discoveryengine.clients6.google.com/upload/fin' }),
          text: async () => '',
        }
      }
      if (url.includes('/upload/fin')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ fileId: `file-${uploadCount}` }) }
      }
      if (url.includes('widgetStreamAssist')) {
        const req = JSON.parse(init.body).streamAssistRequest
        assists.push({ session: req.session, prompt: req.query.parts[0].text, fileIds: req.fileIds })
        if (assists.length === 1) {
          return {
            ok: false,
            status: 400,
            headers: new Headers(),
            text: async () =>
              JSON.stringify([
                {
                  error: {
                    code: 400,
                    message: 'Adding the file(s) conversation-history.txt would exceed the overall token limit.',
                    details: [{ reason: 'FILE_SIZE_TOO_LARGE' }],
                  },
                },
              ]),
          }
        }
        return sseResponse('Recovered from FILE_SIZE_TOO_LARGE')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        maxQueryChars: 10_000,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const msgs = [
      { role: 'user', content: 'Old history ' + 'X'.repeat(20_000) },
      { role: 'assistant', content: [{ type: 'text', text: 'Ack' }] },
      { role: 'user', content: 'Latest question' },
    ]
    const out = await collect(adapter.stream({ sessionId: 'chat-file-400', messages: msgs, tools: [] }))
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Recovered from FILE_SIZE_TOO_LARGE')
    assert.equal(uploadCount, 0)
    assert.equal(assists.length, 2)
    assert.deepEqual(assists[0].fileIds, [])
    assert.deepEqual(assists[1].fileIds, [])
    assert.match(assists[1].prompt, /Latest question/)
  })

  it('retries AUTH via reloaded loadAuth before rotateAuth and resets state so compacted replay prefix is not duplicated', async () => {
    const FRESH_CAP = makeAuth({
      apiKey: 'AIzaSy' + 'E'.repeat(33),
      cookie: 'SID=s2; HSID=h2; SSID=ss2; SAPISID=sap2; __Secure-1PSID=p2',
      portalUrl: 'https://portal.example.com/u/0/home/cid/11111111-2222-3333-4444-555555555555',
    })
    let loadCount = 0
    let rotateCalls = 0
    let assistFailedOnce = false
    const assists = []
    const fetchImpl = async (url, init) => {
      if (url.includes('RotateCookies')) {
        rotateCalls++
        return { ok: false, status: 401, text: async () => 'unauth' }
      }
      if (url.includes('widgetCreateSession')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name: 'sessions/s-auth' } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        if (!assistFailedOnce) {
          assistFailedOnce = true
          return { ok: false, status: 401, text: async () => '{"error":{"message":"UNAUTHENTICATED"}}' }
        }
        const req = JSON.parse(init.body).streamAssistRequest
        assists.push({ prompt: req.query.parts[0].text, fileIds: req.fileIds })
        return sseResponse('OK after reloaded auth')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        maxQueryChars: 10_000,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      {
        loadAuth: async () => (++loadCount === 1 ? FAKE_CAP : FRESH_CAP),
        fetchImpl,
        logger: { info() {}, warn() {} },
      }
    )
    const msgs = [
      { role: 'user', content: 'Old ' + 'X'.repeat(6_000) },
      { role: 'assistant', content: [{ type: 'text', text: 'Old reply ' + 'Y'.repeat(6_000) }] },
      { role: 'user', content: 'Latest' },
    ]
    const out = await collect(adapter.stream({ sessionId: 'chat-auth-offload', messages: msgs, tools: [] }))
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'OK after reloaded auth')
    assert.equal(rotateCalls, 0)
    assert.deepEqual(assists[0].fileIds, [])
    const reasoning = out.find((c) => c.type === 'block-end' && c.block?.type === 'reasoning')?.block?.text ?? ''
    assert.equal((reasoning.match(/Compacted replay:/g) ?? []).length, 1)
  })

  it('uses maxQueryChars (not halved delta) when recovering CONTEXT_WINDOW_EXCEEDED on a reused session', async () => {
    let sessionSeq = 0
    const assists = []
    const fetchImpl = async (url, init) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('/u/0/home/cid/')) return { ok: false, status: 500, text: async () => 'no portal' }
      if (url.includes('widgetStreamAssist')) {
        const req = JSON.parse(init.body).streamAssistRequest
        assists.push({ session: req.session, prompt: req.query.parts[0].text })
        if (assists.length === 2) {
          return {
            ok: false,
            status: 400,
            headers: new Headers(),
            text: async () => '{"error":{"code":400,"details":[{"reason":"PROMPT_TOO_LARGE"}]}}',
          }
        }
        return sseResponse(`Reply ${assists.length}`)
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        maxQueryChars: 40_000,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const m1 = [{ role: 'user', content: 'Context ' + 'A'.repeat(25_000) }]
    await collect(adapter.stream({ sessionId: 'chat-reused-400', messages: m1, tools: [] }))
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
      { role: 'user', content: 'Tiny delta' },
    ]
    const out = await collect(adapter.stream({ sessionId: 'chat-reused-400', messages: m2, tools: [] }))
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Reply 3')
    assert.equal(sessionSeq, 2)
    // Full prompt (~25k chars) fits under maxQueryChars (40k) without being shrunk to 16k
    assert.ok(assists[2].prompt.length > 20_000)
    assert.match(assists[2].prompt, /Tiny delta/)
  })

  it('carries forward compactFloor across turns and sets floor when consuming pendingSummary', async () => {
    let sessionSeq = 0
    const fetchImpl = async (url, init) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        const text = JSON.parse(init.body).streamAssistRequest.query.parts[0].text
        if (text === COMPACT_PROMPT) return sseResponse('Summary: ' + 'S'.repeat(200))
        return sseResponse('OK')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 200,
        compactThreshold: 0.25, // 50 tokens
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )
    const m1 = [{ role: 'user', content: 'A'.repeat(240) }]
    await collect(adapter.stream({ sessionId: 'chat-floor', messages: m1, tools: [] }))
    const compactRes = await adapter.compactSession('chat-floor')
    assert.equal(compactRes.ok, true)

    // Turn 2 consumes pendingSummary into s-2 and sets compactFloor
    const m2 = [...m1, { role: 'assistant', content: [{ type: 'text', text: 'OK' }] }, { role: 'user', content: 'T2' }]
    await collect(adapter.stream({ sessionId: 'chat-floor', messages: m2, tools: [] }))
    assert.equal(sessionSeq, 2)

    // Turn 3 and Turn 4 both stay on s-2 because compactFloor is carried forward
    const m3 = [...m2, { role: 'assistant', content: [{ type: 'text', text: 'OK' }] }, { role: 'user', content: 'T3' }]
    await collect(adapter.stream({ sessionId: 'chat-floor', messages: m3, tools: [] }))
    assert.equal(sessionSeq, 2)
    const m4 = [...m3, { role: 'assistant', content: [{ type: 'text', text: 'OK' }] }, { role: 'user', content: 'T4' }]
    await collect(adapter.stream({ sessionId: 'chat-floor', messages: m4, tools: [] }))
    assert.equal(sessionSeq, 2)
  })

  it('returns BUSY from compactSession while stream() is active and skips #remember on purpose calls', async () => {
    let releaseAssist
    const assistStarted = new Promise((r) => {
      releaseAssist = r
    })
    let finishAssist
    const assistGate = new Promise((r) => {
      finishAssist = r
    })
    let sessionSeq = 0
    const fetchImpl = async (url) => {
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        releaseAssist()
        await assistGate
        return sseResponse('Done')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )

    // Start stream() in flight
    const p = collect(
      adapter.stream({ sessionId: 'chat-busy', messages: [{ role: 'user', content: 'Hi' }], tools: [] })
    )
    await assistStarted
    const busy = await adapter.compactSession('chat-busy')
    assert.equal(busy.ok, false)
    assert.equal(busy.code, 'BUSY')
    finishAssist()
    await p

    // Purpose call does not store a session entry
    await collect(
      adapter.stream({
        sessionId: 'chat-purpose-only',
        purpose: 'title',
        messages: [{ role: 'user', content: 'Title me' }],
        tools: [],
      })
    )
    const noSess = await adapter.compactSession('chat-purpose-only')
    assert.equal(noSess.ok, false)
    assert.equal(noSess.code, 'NO_SESSION')
  })

  it('stream() waits for an in-flight compactSession() before planning and respects abort while waiting', async () => {
    let sessionSeq = 0
    let compactStartedResolve
    const compactStarted = new Promise((r) => (compactStartedResolve = r))
    let finishCompact
    const compactGate = new Promise((r) => (finishCompact = r))
    const calls = []
    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.includes('widgetCreateSession')) {
        const name = `collections/default_collection/sessions/s-${++sessionSeq}`
        calls.push({ kind: 'createSession', name })
        return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
      }
      if (url.includes('widgetStreamAssist')) {
        const req = body.streamAssistRequest
        const prompt = req.query.parts[0].text
        calls.push({ kind: 'streamAssist', session: req.session, prompt })
        if (prompt === COMPACT_PROMPT) {
          compactStartedResolve()
          await compactGate
          return sseResponse('Summary: clean handoff.')
        }
        return sseResponse('Fresh reply')
      }
      throw new Error(`unexpected url: ${url}`)
    }
    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: false,
        contextWindow: 1_048_576,
        compactThreshold: 0,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )

    const m1 = [{ role: 'user', content: 'Turn 1' }]
    await collect(adapter.stream({ sessionId: 'chat-race', messages: m1, tools: [] }))
    assert.equal(sessionSeq, 1)

    // Start /gecompact and immediately fire stream() before compaction finishes
    const compactPromise = adapter.compactSession('chat-race')
    await compactStarted
    const m2 = [
      ...m1,
      { role: 'assistant', content: [{ type: 'text', text: 'Fresh reply' }] },
      { role: 'user', content: 'Immediate follow-up' },
    ]
    const abortedAc = new AbortController()
    const abortedStream = collect(
      adapter.stream({ sessionId: 'chat-race', messages: m2, tools: [], signal: abortedAc.signal })
    )
    abortedAc.abort()
    const abortedEvents = await abortedStream
    assert.equal(abortedEvents.at(-1)?.reason?.kind, 'aborted')

    const streamPromise = collect(adapter.stream({ sessionId: 'chat-race', messages: m2, tools: [] }))
    // While compacting, stream() must NOT have created s-2 or sent m2 to s-1
    assert.equal(calls.filter((c) => c.kind === 'streamAssist').length, 2)
    finishCompact()
    const [compactRes, streamEvents] = await Promise.all([compactPromise, streamPromise])
    assert.equal(compactRes.ok, true)
    assert.equal(sessionSeq, 2)
    assert.equal(streamEvents.find((c) => c.type === 'text-delta')?.text, 'Fresh reply')
    const lastAssist = calls.filter((c) => c.kind === 'streamAssist').at(-1)
    assert.equal(lastAssist.session, 'collections/default_collection/sessions/s-2')
    assert.match(lastAssist.prompt, /Summary: clean handoff\./)
    assert.match(lastAssist.prompt, /Immediate follow-up/)
  })

  it('triggers idleTimeoutMs on silent streamAssist stall, records telemetry trace, and rotates immediately on 1st timeout', async () => {
    const { mkdtemp, readdir, readFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const traceDir = await mkdtemp(join(tmpdir(), 'ge-timeout-telemetry-'))
    let sessionSeq = 0
    let assistCalls = 0
    const sessionsSeen = []
    const warnings = []
    try {
      const fetchImpl = async (url, init) => {
        if (url.includes('widgetCreateSession')) {
          const name = `collections/default_collection/sessions/s-${++sessionSeq}`
          return { ok: true, status: 200, text: async () => JSON.stringify({ session: { name } }) }
        }
        if (url.includes('widgetStreamAssist')) {
          assistCalls++
          const req = JSON.parse(init.body).streamAssistRequest
          sessionsSeen.push(req.session)
          if (assistCalls === 1) return sseResponse('Turn 1 ok')
          if (assistCalls === 2) {
            return new Promise((_resolve, reject) => {
              init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
            })
          }
          return sseResponse('Recovered on fresh session')
        }
        throw new Error(`unexpected url: ${url}`)
      }

      const adapter = new GeminiEnterpriseAdapter(
        {
          providerId: 'gemini-enterprise-web',
          webSearch: false,
          contextWindow: 1_048_576,
          compactThreshold: 0,
          requestTimeoutMs: 5_000,
          idleTimeoutMs: 60,
          timeZone: 'UTC',
          browserRefresh: false,
          traceMode: 'anomalies',
        },
        {
          loadAuth: async () => FAKE_CAP,
          fetchImpl,
          traceDir,
          logger: { info() {}, warn: (m) => warnings.push(String(m)) },
        }
      )

      const m1 = [{ role: 'user', content: 'Turn 1' }]
      const r1 = await collect(adapter.stream({ sessionId: 'chat-idle', messages: m1, tools: [] }))
      assert.equal(r1.find((c) => c.type === 'text-delta')?.text, 'Turn 1 ok')

      const m2 = [
        ...m1,
        { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 ok' }] },
        { role: 'user', content: 'Turn 2' },
      ]
      // 1st timeout on s-1 triggers immediate rotation
      const r2 = await collect(adapter.stream({ sessionId: 'chat-idle', messages: m2, tools: [] }))
      assert.equal(r2.at(-1)?.reason?.failure?.code, 'TIMEOUT')
      assert.equal(sessionsSeen[1], 'collections/default_collection/sessions/s-1')
      assert.ok(warnings.some((w) => w.includes('rotating Google session') && w.includes('1 consecutive timeouts')))
      assert.ok(
        warnings.some(
          (w) =>
            w.includes('[ttfb elapsed=') &&
            w.includes('chunks=0') &&
            w.includes('state=none') &&
            w.includes('reused=true')
        )
      )

      // Next attempt starts in a fresh session s-2
      const r3 = await collect(adapter.stream({ sessionId: 'chat-idle', messages: m2, tools: [] }))
      assert.equal(r3.find((c) => c.type === 'text-delta')?.text, 'Recovered on fresh session')
      assert.equal(sessionsSeen[2], 'collections/default_collection/sessions/s-2')

      // Verify telemetry was written to error-timeout trace
      const files = (await readdir(traceDir)).filter((f) => f.includes('error-timeout'))
      assert.equal(files.length, 1)
      const trace = JSON.parse(await readFile(join(traceDir, files[0]), 'utf8'))
      assert.equal(trace.telemetry.timeoutKind, 'ttfb')
      assert.equal(trace.telemetry.chunkCount, 0)
      assert.equal(trace.telemetry.ttfbMs, null)
      assert.equal(trace.telemetry.reusedSession, true)
      assert.ok(trace.telemetry.elapsedMs >= 40)
    } finally {
      await rm(traceDir, { recursive: true, force: true })
    }
  })

  it('compactedPrompt preserves earlier AGENTS.md content from read tool-results and early user reminders', () => {
    const allMessages = [
      { role: 'user', content: 'Start task' },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', id: 'c1', name: 'read', arguments: { file_path: 'AGENTS.md' } }],
      },
      { role: 'tool', toolCallId: 'c1', content: '# AGENTS.md\nAlways run npm run check before pushing.' },
      { role: 'assistant', content: 'Read AGENTS.md.' },
      { role: 'user', content: 'Continue after compaction' },
    ]
    const recent = [allMessages[4]]
    const prompt = compactedPrompt('Summary of work', recent, allMessages, [], 'Base system')
    assert.ok(prompt.includes('# Workspace instructions (AGENTS.md)'))
    assert.ok(prompt.includes('Always run npm run check before pushing.'))

    // Does not duplicate if AGENTS.md is already in system
    const deduped = compactedPrompt('Summary of work', recent, allMessages, [], 'Base system with AGENTS.md rules')
    assert.ok(!deduped.includes('# Workspace instructions (AGENTS.md)'))
  })
})
