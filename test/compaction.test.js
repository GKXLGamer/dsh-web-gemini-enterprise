import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { GeminiEnterpriseAdapter } from '../lib/index.js'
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
  it('summarizes existing session and moves to a fresh Google session once compactAtTokens is reached', async () => {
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

    const adapter = new GeminiEnterpriseAdapter(
      {
        providerId: 'gemini-enterprise-web',
        webSearch: true,
        contextWindow: 1_048_576,
        compactAtTokens: 50,
        requestTimeoutMs: 30_000,
        timeZone: 'UTC',
        browserRefresh: false,
      },
      { loadAuth: async () => FAKE_CAP, fetchImpl, logger: { info() {}, warn() {} } }
    )

    // Turn 1: creates s-1
    const t1Msgs = [{ role: 'user', content: 'A'.repeat(240) }]
    const t1 = await collect(adapter.stream({ sessionId: 'chat-1', messages: t1Msgs, tools: [] }))
    const t1Text = t1.find((c) => c.type === 'text-delta')?.text
    assert.equal(t1Text, 'Reply #1')
    assert.equal(sessionSeq, 1)

    // Turn 2: exceeds compactAtTokens (50) -> summarizes on s-1, creates s-2, runs Turn 2 on s-2
    const t2Msgs = [
      ...t1Msgs,
      { role: 'assistant', content: [{ type: 'text', text: t1Text }] },
      { role: 'user', content: 'Next step please' },
    ]
    const t2 = await collect(adapter.stream({ sessionId: 'chat-1', messages: t2Msgs, tools: [] }))
    assert.equal(sessionSeq, 2)

    const assists = calls.filter((c) => c.kind === 'streamAssist')
    assert.equal(assists.length, 3)
    // Call 2 is the summary call on the old session s-1 with webSearch disabled
    assert.equal(assists[1].session, 'collections/default_collection/sessions/s-1')
    assert.equal(assists[1].prompt, COMPACT_PROMPT)
    assert.equal(assists[1].toolsSpec, undefined)
    // Call 3 is the actual Turn 2 on the fresh session s-2 carrying the summary + latest user message
    assert.equal(assists[2].session, 'collections/default_collection/sessions/s-2')
    assert.match(assists[2].prompt, /Summary: user is building feature X in src\/app\.js\./)
    assert.match(assists[2].prompt, /Next step please/)
    assert.doesNotMatch(assists[2].prompt, /A{100}/)

    const reasoning = t2
      .filter((c) => c.type === 'reasoning-delta')
      .map((c) => c.text)
      .join('')
    assert.match(reasoning, /Auto-compacted session/)
    assert.equal(t2.find((c) => c.type === 'text-delta')?.text, 'Reply #3')
  })

  it('falls back to a fresh fullPrompt session if summarization fails', async () => {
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
        compactAtTokens: 20,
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
    assert.equal(sessionSeq, 2)
    assert.equal(assistSessions.at(-1), 'collections/default_collection/sessions/s-2')
    assert.equal(out.find((c) => c.type === 'text-delta')?.text, 'Recovered')
  })

  it('does not compact when compactAtTokens is 0', async () => {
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
        compactAtTokens: 0,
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
})
