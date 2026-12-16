import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GeminiEnterpriseAdapter, createUploadToGeminiTool, fileBlocks } from '../lib/index.js'
import { makeAuth } from '../lib/wire.js'

const PORTAL = 'https://portal.example.test/u/0/cid/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const KEY = 'AIzaSy' + 'a'.repeat(33)
const COOKIE = 'SAPISID=abc123; __Secure-1PSID=p1; __Secure-3PSID=p3; __Secure-1PAPISID=a1; __Secure-3PAPISID=a3'

const cap = () => makeAuth({ apiKey: KEY, cookie: COOKIE, portalUrl: PORTAL })

function sseJson(obj) {
  return new Response(JSON.stringify([obj]), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('fileBlocks', () => {
  it('extracts supported DSH file handles (PDF, Office, CSV, media) and skips unsupported/outside-root/non-user paths', () => {
    const root = '/tmp/dsh-test-home/attachments/v1/files'
    const sha = 'a'.repeat(64)
    const pdfPath = `${root}/aa/${sha}/Q4 Report.pdf`
    const csvPath = `${root}/aa/${sha}/metrics.csv`
    const zipPath = `${root}/aa/${sha}/archive.zip`
    const escapePath = `${root}/../../etc/passwd.pdf`

    const messages = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              `[File "Q4 Report.pdf" (2048 bytes, sha256:aaaaaaaa): verbatim read-only copy saved at ${JSON.stringify(pdfPath)}. Read that path with your file tools.]\n` +
              `[File "metrics.csv" (512 bytes, sha256:aaaaaaaa): verbatim read-only copy saved at ${JSON.stringify(csvPath)}. Read that path with your file tools.]\n` +
              `[File "archive.zip" (4096 bytes, sha256:aaaaaaaa): verbatim read-only copy saved at ${JSON.stringify(zipPath)}. Read that path with your file tools.]\n` +
              `[File "passwd.pdf" (100 bytes, sha256:aaaaaaaa): verbatim read-only copy saved at ${JSON.stringify(escapePath)}. Read that path with your file tools.]`,
          },
        ],
      },
      {
        role: 'assistant',
        content: `[File "ignored.pdf" (100 bytes, sha256:aaaaaaaa): verbatim read-only copy saved at ${JSON.stringify(`${root}/aa/${sha}/ignored.pdf`)}.]`,
      },
    ]

    const found = fileBlocks(messages, root)
    assert.deepEqual(found, [
      { path: pdfPath, name: 'Q4 Report.pdf', mimeType: 'application/pdf' },
      { path: csvPath, name: 'metrics.csv', mimeType: 'text/csv' },
    ])
  })

  it('allows explicit mediaType on file blocks even for extensions outside NATIVE_UPLOAD_MIME', () => {
    const root = '/tmp/dsh-test-home/attachments/v1/files'
    const sha = 'c'.repeat(64)
    const found = fileBlocks(
      [
        {
          role: 'user',
          content: [
            {
              type: 'file',
              attachment: {
                attachmentId: `sha256:${sha}`,
                name: 'payload.custombin',
                mediaType: 'application/x-custom',
              },
            },
          ],
        },
      ],
      root
    )
    assert.deepEqual(found, [
      {
        path: `${root}/cc/${sha}/payload.custombin`,
        name: 'payload.custombin',
        mimeType: 'application/x-custom',
      },
    ])
  })
})

describe('GeminiEnterpriseAdapter native file upload', () => {
  it('uploads PDF (including Unicode filename), passes fileIds, injects native-upload note, and blocks symlink escape', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ge-upload-test-'))
    const outside = await mkdtemp(join(tmpdir(), 'ge-outside-test-'))
    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const sha = 'b'.repeat(64)
      const dir = join(home, 'attachments', 'v1', 'files', 'bb', sha)
      await mkdir(dir, { recursive: true })
      const pdfPath = join(dir, '报告 2026.pdf')
      await writeFile(pdfPath, Buffer.from('%PDF-1.4\n%test\n'))

      const secretPath = join(outside, 'secret.pdf')
      await writeFile(secretPath, Buffer.from('%PDF-1.4\n%secret\n'))
      const symlinkPath = join(dir, 'escape.pdf')
      await symlink(secretPath, symlinkPath)

      const uploads = []
      const streamBodies = []
      const fetchImpl = async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/cid/')) {
          return new Response('"projectNumber":"1234567890"', { status: 200 })
        }
        if (u.includes('widgetCreateSession')) {
          return new Response(JSON.stringify({ session: { name: 'sessions/s1' } }), { status: 200 })
        }
        if (u.includes(':uploadFile')) {
          uploads.push({
            name: init.headers['x-goog-upload-file-name'],
            mimeType: init.headers['x-goog-upload-header-content-type'],
            len: init.headers['x-goog-upload-header-content-length'],
          })
          return new Response('', {
            status: 200,
            headers: { 'x-goog-upload-url': 'https://discoveryengine.googleapis.com/upload/session-1' },
          })
        }
        if (u === 'https://discoveryengine.googleapis.com/upload/session-1') {
          return new Response(JSON.stringify({ fileId: 'file_pdf_1' }), { status: 200 })
        }
        if (u.includes('widgetStreamAssist')) {
          streamBodies.push(JSON.parse(init.body))
          return sseJson({
            streamAssistResponse: {
              answer: { replies: [{ groundedContent: { content: { text: 'Summary of PDF' } } }] },
            },
          })
        }
        throw new Error(`unexpected fetch: ${u}`)
      }

      const adapter = new GeminiEnterpriseAdapter(
        { portalUrl: PORTAL, traceMode: 'off', requestTimeoutMs: 30_000, maxQueryChars: 120_000 },
        { loadAuth: async () => cap(), fetchImpl, logger: { info() {}, warn() {} } }
      )

      const h1 = `[File "报告 2026.pdf" (15 bytes, sha256:bbbbbbbb): verbatim read-only copy saved at ${JSON.stringify(pdfPath)}. Read that path with your file tools.]`
      const h2 = `[File "escape.pdf" (17 bytes, sha256:bbbbbbbb): verbatim read-only copy saved at ${JSON.stringify(symlinkPath)}. Read that path with your file tools.]`
      const chunks = []
      for await (const c of adapter.stream({
        model: 'auto',
        sessionId: 'sess-pdf-1',
        messages: [{ role: 'user', content: `${h1}\n${h2}\nSummarize this PDF.` }],
        tools: [],
      })) {
        chunks.push(c)
      }

      assert.equal(uploads.length, 1)
      assert.deepEqual(uploads[0], { name: '__ 2026.pdf', mimeType: 'application/pdf', len: '15' })
      assert.equal(streamBodies.length, 1)
      assert.deepEqual(streamBodies[0].streamAssistRequest.fileIds, ['file_pdf_1'])
      const promptSent = streamBodies[0].streamAssistRequest.query.parts[0].text
      assert.match(promptSent, /file_and_coding_agent/)
      assert.match(promptSent, /报告 2026\.pdf/)
      assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text.includes('Summary of PDF')))
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      await rm(home, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('upload_to_gemini tool queues a workspace file and uploads it on the next stream() turn', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'ge-ws-test-'))
    try {
      const deckPath = join(ws, 'slides.pptx')
      await writeFile(deckPath, Buffer.from('PK\x03\x04fake-pptx-bytes'))

      const uploads = []
      const streamBodies = []
      const fetchImpl = async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/cid/')) return new Response('"projectNumber":"1234567890"', { status: 200 })
        if (u.includes('widgetCreateSession'))
          return new Response(JSON.stringify({ session: { name: 'sessions/s2' } }), { status: 200 })
        if (u.includes(':uploadFile')) {
          uploads.push({
            name: init.headers['x-goog-upload-file-name'],
            mimeType: init.headers['x-goog-upload-header-content-type'],
          })
          return new Response('', {
            status: 200,
            headers: { 'x-goog-upload-url': 'https://discoveryengine.googleapis.com/upload/session-2' },
          })
        }
        if (u === 'https://discoveryengine.googleapis.com/upload/session-2') {
          return new Response(JSON.stringify({ fileId: 'file_pptx_1' }), { status: 200 })
        }
        if (u.includes('widgetStreamAssist')) {
          streamBodies.push(JSON.parse(init.body))
          return sseJson({
            streamAssistResponse: {
              answer: { replies: [{ groundedContent: { content: { text: 'Inspected slides.pptx' } } }] },
            },
          })
        }
        throw new Error(`unexpected fetch: ${u}`)
      }

      const adapter = new GeminiEnterpriseAdapter(
        { portalUrl: PORTAL, traceMode: 'off', requestTimeoutMs: 30_000, maxQueryChars: 120_000 },
        { loadAuth: async () => cap(), fetchImpl, logger: { info() {}, warn() {} } }
      )
      const tool = createUploadToGeminiTool(adapter)
      const res = await tool.execute({ file_path: 'slides.pptx' }, { workingDirectory: ws, sessionId: 'sess-ws-1' })
      assert.equal(res.queued, true)
      assert.equal(res.name, 'slides.pptx')
      assert.equal(res.mimeType, 'application/vnd.openxmlformats-officedocument.presentationml.presentation')

      const chunks = []
      for await (const c of adapter.stream({
        model: 'auto',
        sessionId: 'sess-ws-1',
        messages: [{ role: 'user', content: 'Read slides.pptx' }],
        tools: [],
      })) {
        chunks.push(c)
      }

      assert.equal(uploads.length, 1)
      assert.equal(uploads[0].name, 'slides.pptx')
      assert.deepEqual(streamBodies[0].streamAssistRequest.fileIds, ['file_pptx_1'])
      assert.match(streamBodies[0].streamAssistRequest.query.parts[0].text, /slides\.pptx/)
      assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text.includes('Inspected slides.pptx')))
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  it('upload_to_gemini rejects paths and symlinks outside workingDirectory', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'ge-ws-confine-'))
    const outside = await mkdtemp(join(tmpdir(), 'ge-outside-confine-'))
    try {
      const secretPath = join(outside, 'secret.txt')
      await writeFile(secretPath, 'top-secret')
      const linkPath = join(ws, 'link.txt')
      await symlink(secretPath, linkPath)

      const adapter = new GeminiEnterpriseAdapter(
        { portalUrl: PORTAL, traceMode: 'off', requestTimeoutMs: 30_000, maxQueryChars: 120_000 },
        {
          loadAuth: async () => cap(),
          fetchImpl: async () => {
            throw new Error('no fetch')
          },
          logger: { info() {}, warn() {} },
        }
      )
      const tool = createUploadToGeminiTool(adapter)

      await assert.rejects(
        () => tool.execute({ file_path: secretPath }, { workingDirectory: ws, sessionId: 's1' }),
        /outside workspace/
      )
      await assert.rejects(
        () => tool.execute({ file_path: 'link.txt' }, { workingDirectory: ws, sessionId: 's1' }),
        /outside workspace/
      )
    } finally {
      await rm(ws, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })

  it('skips pending uploads on purpose turns, isolates __default__ queue, and re-queues on pre-stream failure', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'ge-ws-queue-'))
    try {
      const docA = join(ws, 'a.txt')
      const docB = join(ws, 'b.txt')
      await writeFile(docA, 'hello a')
      await writeFile(docB, 'hello b')

      let failNextAssist = false
      const uploadedNames = []
      const fetchImpl = async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/cid/')) return new Response('"projectNumber":"1234567890"', { status: 200 })
        if (u.includes('widgetCreateSession'))
          return new Response(JSON.stringify({ session: { name: 'sessions/sq' } }), { status: 200 })
        if (u.includes(':uploadFile')) {
          uploadedNames.push(init.headers['x-goog-upload-file-name'])
          return new Response('', {
            status: 200,
            headers: { 'x-goog-upload-url': 'https://discoveryengine.googleapis.com/upload/sq' },
          })
        }
        if (u === 'https://discoveryengine.googleapis.com/upload/sq') {
          return new Response(JSON.stringify({ fileId: `file_${uploadedNames.length}` }), { status: 200 })
        }
        if (u.includes('widgetStreamAssist')) {
          if (failNextAssist) {
            failNextAssist = false
            return new Response('{"error":{"message":"boom"}}', { status: 500 })
          }
          return sseJson({
            streamAssistResponse: {
              answer: { replies: [{ groundedContent: { content: { text: 'OK' } } }] },
            },
          })
        }
        throw new Error(`unexpected fetch: ${u}`)
      }

      const adapter = new GeminiEnterpriseAdapter(
        { portalUrl: PORTAL, traceMode: 'off', requestTimeoutMs: 30_000, maxQueryChars: 120_000 },
        { loadAuth: async () => cap(), fetchImpl, logger: { info() {}, warn() {} } }
      )
      const tool = createUploadToGeminiTool(adapter)
      await tool.execute({ file_path: 'a.txt' }, { workingDirectory: ws, sessionId: 'sess-q' })
      await tool.execute({ file_path: 'b.txt' }, { workingDirectory: ws }) // queued under __default__

      // 1) Purpose call must not drain sess-q's queue
      for await (const _ of adapter.stream({
        model: 'auto',
        sessionId: 'sess-q',
        purpose: 'title',
        messages: [{ role: 'user', content: 'Generate title' }],
        tools: [],
      })) {
      }
      assert.deepEqual(uploadedNames, [])

      // 2) Failed turn before live.open must re-queue a.txt (and must not drain __default__'s b.txt)
      failNextAssist = true
      const failed = []
      for await (const c of adapter.stream({
        model: 'auto',
        sessionId: 'sess-q',
        messages: [{ role: 'user', content: 'Use a.txt' }],
        tools: [],
      })) {
        failed.push(c)
      }
      assert.equal(failed.at(-1)?.reason?.kind, 'error')
      assert.deepEqual(uploadedNames, ['a.txt'])

      // 3) Retry for sess-q uploads a.txt again, still not b.txt
      for await (const _ of adapter.stream({
        model: 'auto',
        sessionId: 'sess-q',
        messages: [{ role: 'user', content: 'Use a.txt' }],
        tools: [],
      })) {
      }
      assert.deepEqual(uploadedNames, ['a.txt', 'a.txt'])

      // 4) Call without sessionId drains __default__ (b.txt)
      for await (const _ of adapter.stream({
        model: 'auto',
        messages: [{ role: 'user', content: 'Use b.txt' }],
        tools: [],
      })) {
      }
      assert.deepEqual(uploadedNames, ['a.txt', 'a.txt', 'b.txt'])
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })

  it('re-throws NOT_FOUND during queued file upload so stream() recovers in a fresh Google session', async () => {
    const ws = await mkdtemp(join(tmpdir(), 'ge-ws-404-'))
    try {
      await writeFile(join(ws, 'data.csv'), 'k,v\n1,2\n')
      let sessionSeq = 0
      let uploadAttempts = 0
      const streamBodies = []
      const fetchImpl = async (url, init = {}) => {
        const u = String(url)
        if (u.includes('/cid/')) return new Response('"projectNumber":"1234567890"', { status: 200 })
        if (u.includes('widgetCreateSession')) {
          return new Response(JSON.stringify({ session: { name: `sessions/s-${++sessionSeq}` } }), { status: 200 })
        }
        if (u.includes(':uploadFile')) {
          uploadAttempts++
          if (uploadAttempts === 1) {
            return new Response('{"error":{"code":404,"message":"Session not found"}}', { status: 404 })
          }
          return new Response('', {
            status: 200,
            headers: { 'x-goog-upload-url': 'https://discoveryengine.googleapis.com/upload/s2' },
          })
        }
        if (u === 'https://discoveryengine.googleapis.com/upload/s2') {
          return new Response(JSON.stringify({ fileId: 'file_csv_2' }), { status: 200 })
        }
        if (u.includes('widgetStreamAssist')) {
          streamBodies.push(JSON.parse(init.body))
          return sseJson({
            streamAssistResponse: {
              answer: { replies: [{ groundedContent: { content: { text: `Reply ${streamBodies.length}` } } }] },
            },
          })
        }
        throw new Error(`unexpected fetch: ${u}`)
      }

      const adapter = new GeminiEnterpriseAdapter(
        { portalUrl: PORTAL, traceMode: 'off', requestTimeoutMs: 30_000, maxQueryChars: 120_000 },
        { loadAuth: async () => cap(), fetchImpl, logger: { info() {}, warn() {} } }
      )
      const m1 = [{ role: 'user', content: 'Hi' }]
      for await (const _ of adapter.stream({ model: 'auto', sessionId: 'sess-404', messages: m1, tools: [] })) {
      }
      assert.equal(sessionSeq, 1)

      const tool = createUploadToGeminiTool(adapter)
      await tool.execute({ file_path: 'data.csv' }, { workingDirectory: ws, sessionId: 'sess-404' })

      const m2 = [
        ...m1,
        { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
        { role: 'user', content: 'Analyze' },
      ]
      for await (const _ of adapter.stream({ model: 'auto', sessionId: 'sess-404', messages: m2, tools: [] })) {
      }
      assert.equal(sessionSeq, 2)
      assert.equal(uploadAttempts, 2)
      assert.deepEqual(streamBodies[1].streamAssistRequest.fileIds, ['file_csv_2'])
    } finally {
      await rm(ws, { recursive: true, force: true })
    }
  })
})
