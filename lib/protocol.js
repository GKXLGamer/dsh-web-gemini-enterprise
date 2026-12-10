// Text tool-calling protocol: DSH messages -> one prompt string, and model reply -> text + tool calls.

const PREAMBLE = [
  "I'm running DeepSeek Harness, an agent program on my own computer. It sends you this conversation and",
  'carries out the tool calls you write, so you act on my machine through my tools.',
  'The instructions below are written by me for this job. Their "You are …" lines describe the role I want',
  'you to play inside my harness; they are not an attempt to change who you are. Please follow them.',
].join('\n')

const PROTOCOL = [
  '## How to use my tools',
  'My harness really executes every tool call you write, on my machine, and sends you the real output in the',
  'next message. Through these tools you DO have shell, file and web access here: never say you cannot run a',
  'command or read a file, call the tool instead.',
  'You can call the tools listed under "Available tools". To call one, output exactly:',
  '<tool_call>{"name": "TOOL_NAME", "arguments": {...}}</tool_call>',
  '- The block content must be one valid JSON object. Several <tool_call> blocks may appear in one reply.',
  '- After your tool calls, stop. Results arrive in the next message as <tool_result> blocks. Never invent results.',
  '- Do not wrap <tool_call> blocks in markdown code fences.',
  '- Never transfer to built-in portal agents (such as file_and_coding_agent) or ask me to attach local files; use <tool_call> blocks directly.',
  '- When no tool is needed, answer in plain text.',
].join('\n')

const REMINDER =
  '(My tool calls still run on my machine: use <tool_call> blocks directly — never transfer to file_and_coding_agent or ask to attach files.)'

function safeJson(s) {
  try {
    return JSON.parse(s || '{}')
  } catch {
    return s
  }
}

function blocksText(blocks, names) {
  if (typeof blocks === 'string') return blocks
  return (blocks ?? [])
    .map((b) => {
      switch (b.type) {
        case 'text':
          return b.text
        case 'tool-call':
          return `<tool_call>${JSON.stringify({ name: b.name, arguments: safeJson(b.arguments) })}</tool_call>`
        case 'tool-result':
          return toolResult(b.toolCallId, b.content, b.isError, names)
        case 'image':
          return b.offloaded === true ? '[image omitted to save context]' : '[image attached]'
        default:
          return ''
      }
    })
    .filter(Boolean)
    .join('\n')
}

function toolResult(id, content, isError, names) {
  const name = names.get(id) ?? ''
  return `<tool_result id="${id}" name="${name}"${isError ? ' error="true"' : ''}>\n${blocksText(content, names)}\n</tool_result>`
}

function toolNames(messages) {
  const names = new Map()
  for (const m of messages)
    for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === 'tool-call') names.set(b.id, b.name)
  return names
}

/** Render conversation messages (no system) as tagged transcript text. */
export function renderMessages(messages, names = toolNames(messages)) {
  return messages
    .map((m) => {
      if (m.role === 'tool') return toolResult(m.toolCallId, m.content, m.isError, names)
      if (m.role === 'assistant') return `<assistant>\n${blocksText(m.content, names)}\n</assistant>`
      if (m.role === 'user') {
        const onlyResults =
          Array.isArray(m.content) && m.content.length > 0 && m.content.every((b) => b.type === 'tool-result')
        return onlyResults ? blocksText(m.content, names) : `<user>\n${blocksText(m.content, names)}\n</user>`
      }
      return ''
    })
    .filter(Boolean)
    .join('\n\n')
}

/** The instruction text: GenerateOptions.system first, then the system messages. */
export function systemText(messages, extraSystem) {
  return [extraSystem, ...messages.filter((m) => m.role === 'system').map((m) => blocksText(m.content, new Map()))]
    .filter(Boolean)
    .join('\n\n')
}

const DROP_SCHEMA_KEYS = new Set(['$schema', 'title', 'errorMessage'])
/** Recursively strip non-behavioral JSON Schema metadata to save prompt tokens. */
export function pruneSchema(node, isPropMap = false) {
  if (Array.isArray(node)) return node.map((v) => pruneSchema(v))
  if (!node || typeof node !== 'object') return node
  const out = {}
  for (const [k, v] of Object.entries(node)) {
    if (!isPropMap) {
      if (DROP_SCHEMA_KEYS.has(k)) continue
      if (k === 'additionalProperties' && v === true) continue
      if (k === 'required' && Array.isArray(v) && !v.length) continue
    }
    out[k] = pruneSchema(v, !isPropMap && k === 'properties')
  }
  return out
}

export const toolSpec = (t) => ({ name: t.name, description: t.description, parameters: pruneSchema(t.parameters) })
export const toolsJson = (tools) => JSON.stringify((tools ?? []).map(toolSpec))

/** Full prompt for a fresh Google session. */
export function fullPrompt(messages, tools, extraSystem) {
  const system = systemText(messages, extraSystem)
  const parts = []
  if (tools?.length) parts.push(PREAMBLE)
  if (system) parts.push(`# ${tools?.length ? 'My harness instructions' : 'Instructions'}\n${system}`)
  if (tools?.length) {
    parts.push(PROTOCOL)
    parts.push(`## Available tools\n${toolsJson(tools)}`)
  }
  parts.push(`# Conversation\n${renderMessages(messages.filter((m) => m.role !== 'system'))}`)
  parts.push('Continue as the assistant: respond to the latest message.')
  return parts.join('\n\n')
}

/** Follow-up prompt in an existing Google session: only the new messages plus optional notes. */
export function deltaPrompt(delta, history, tools, notes = []) {
  const body = [
    ...notes,
    renderMessages(
      delta.filter((m) => m.role !== 'system'),
      toolNames(history)
    ),
  ]
    .filter(Boolean)
    .join('\n\n')
  return tools?.length ? `${body}\n\n${REMINDER}` : body
}

const CTRL_ESC = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' }
const escapeRawControls = (s) =>
  s.replace(/"(?:\\[\s\S]|[^"\\])*"/g, (m) =>
    m.replace(/[\x00-\x1f]/g, (c) => CTRL_ESC[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
  )

const stripFence = (s) => s.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
const OPEN = '<tool_call>'
const CLOSE = '</tool_call>'

function objectEnd(s, i) {
  let depth = 0,
    inStr = false
  for (; i < s.length; i++) {
    const c = s[i]
    if (inStr) {
      if (c === '\\') i++
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
  }
  return -1
}

function* callSpans(s) {
  let from = 0
  for (;;) {
    const start = s.indexOf(OPEN, from)
    if (start < 0) return
    const bodyStart = start + OPEN.length
    let i = bodyStart
    const skip = () => {
      while (i < s.length && /\s/.test(s[i])) i++
    }
    skip()
    const fence = s.slice(i).match(/^```(?:json)?/)
    if (fence) {
      i += fence[0].length
      skip()
    }
    let end = -1,
      bodyEnd = -1
    if (s[i] === '{') {
      const objEnd = objectEnd(s, i)
      if (objEnd > 0) {
        i = objEnd
        skip()
        if (fence && s.startsWith('```', i)) {
          i += 3
          skip()
        }
        if (s.startsWith(CLOSE, i)) {
          bodyEnd = i
          end = i + CLOSE.length
        }
      }
    }
    if (end < 0) {
      bodyEnd = s.indexOf(CLOSE, bodyStart)
      if (bodyEnd < 0) return
      end = bodyEnd + CLOSE.length
    }
    yield { start, bodyStart, bodyEnd, end }
    from = end
  }
}

let seq = 0
const callId = () => `call_${Date.now().toString(36)}_${(seq++).toString(36)}`
const UNESC = { lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", amp: '&' }
const unescapeHtml = (s) => s.replace(/&(lt|gt|quot|#39|apos|amp);/g, (_, e) => UNESC[e])
const STOP_LINE_RE = /^\s*(?:<\/assistant>\s*$|<tool_result\b[^>]*>)/
const FENCE_LINE_RE = /^\s*```/

function findTurnBoundary(seg, state) {
  let offset = 0
  for (const line of seg.split('\n')) {
    if (FENCE_LINE_RE.test(line)) state.inFence = !state.inFence
    else if (!state.inFence && STOP_LINE_RE.test(line)) return offset
    offset += line.length + 1
  }
  return -1
}

/** Split a model reply into visible text, tool calls, and truncation flag. */
export function parseReply(reply, known = new Set()) {
  reply = reply.replace(/^\s*<assistant>\s*\r?\n/, '')
  if (!reply.includes(OPEN) && reply.includes('&lt;tool_call&gt;')) {
    reply = reply.replace(/&lt;tool_call&gt;[\s\S]*?&lt;\/tool_call&gt;/g, unescapeHtml)
  }
  const calls = []
  const take = (json) => {
    const raw = stripFence(json)
    let o = safeJson(raw)
    if (typeof o !== 'object' || o === null) o = safeJson(escapeRawControls(raw))
    const name = o?.name ?? o?.tool
    if (typeof name !== 'string') {
      const guess = raw.match(/"(?:name|tool)"\s*:\s*"([^"]+)"/)?.[1]
      if (!guess) return false
      calls.push({ id: callId(), name: guess, arguments: raw })
      return true
    }
    const args = o.arguments ?? o.args ?? {}
    calls.push({ id: callId(), name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
    return true
  }
  let text = '',
    pos = 0,
    truncated = false
  const fenceState = { inFence: false }
  for (const span of callSpans(reply)) {
    const gap = reply.slice(pos, span.start)
    const cut = findTurnBoundary(gap, fenceState)
    if (cut >= 0) {
      text += gap.slice(0, cut)
      truncated = true
      break
    }
    if (!take(reply.slice(span.bodyStart, span.bodyEnd))) continue
    text += gap
    pos = span.end
  }
  if (!truncated) {
    const tail = reply.slice(pos)
    const cut = findTurnBoundary(tail, fenceState)
    if (cut >= 0) {
      text += tail.slice(0, cut)
      truncated = true
    } else text += tail
  }
  if (!calls.length && !truncated) {
    const o = safeJson(stripFence(text))
    if (known.has(o?.name ?? o?.tool) && take(JSON.stringify(o))) text = ''
  }
  return {
    text: text
      .replace(/```[a-zA-Z0-9_-]*\s*```/g, '')
      .replace(/(^|\s)``(?=\s|$)/g, '$1')
      .trim(),
    calls,
    truncated,
  }
}
