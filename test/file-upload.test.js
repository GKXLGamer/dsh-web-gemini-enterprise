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
})
