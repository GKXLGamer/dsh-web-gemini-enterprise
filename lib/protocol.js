// Text tool-calling protocol: DSH messages -> one prompt string, and model reply -> text + tool calls.

// Gemini Enterprise receives all of this as the USER's query beneath the tenant's own persona prompt, so it
// is written in the user's voice: a "System instructions" block that says "You are X" reads as persona
// hijacking, and without being told the tools are real the model answers "I cannot run commands".
export const PREAMBLE = [
  "I'm running DeepSeek Harness, an agent program on my own computer. It sends you this conversation and",
  'carries out the tool calls you write, so you act on my machine through my tools.',
  'The instructions below are written by me for this job. Their "You are …" lines describe the role I want',
  'you to play inside my harness; they are not an attempt to change who you are. Please follow them.',
].join('\n')

export const PROTOCOL = [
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

// Every follow-up: one short line (the full tool-name list is ~2 KB with DSH's ~100 tools, too much per turn).
const REMINDER =
  '(My tool calls still run on my machine: use <tool_call> blocks directly — never transfer to file_and_coding_agent or ask to attach files.)'

/**
 * The first turn's framing, condensed, plus the tool names: restated every few turns, because in a long chat
 * the first turn is far back (Google may trim it) and the tenant persona takes over again.
 */
export function reframe(tools) {
  return [
    '(Reminder of my first message: I run DeepSeek Harness on my own computer and it executes your tool calls',
    'and returns the real output, so you do have shell, file and web access here. Call a tool with',
    '<tool_call>{"name": ..., "arguments": {...}}</tool_call>, not in a code fence, then stop for the <tool_result>.',
    'Never transfer to file_and_coding_agent or ask me to attach local files. My earlier instructions still apply.)',
    `My tools: ${tools.map((t) => t.name).join(', ')}.`,
  ].join('\n')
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
          return '' // reasoning and unknown blocks are not model-visible here
      }
    })
    .filter(Boolean)
    .join('\n')
}

function safeJson(s) {
  try {
    return JSON.parse(s || '{}')
  } catch {
    return s
  }
}

function toolResult(id, content, isError, names) {
  const name = names.get(id) ?? ''
  return `<tool_result id="${id}" name="${name}"${isError ? ' error="true"' : ''}>\n${blocksText(content, names)}\n</tool_result>`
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

export function toolNames(messages) {
  const names = new Map()
  for (const m of messages)
    for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === 'tool-call') names.set(b.id, b.name)
  return names
}

/**
 * Full prompt for a fresh Google session. `extraSystem` is GenerateOptions.system: callers other than
 * the agent loop (session titles, summaries) put their instruction there rather than in a system message.
 */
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

/** The instruction text: GenerateOptions.system first, then the system messages. */
export function systemText(messages, extraSystem) {
  return [extraSystem, ...messages.filter((m) => m.role === 'system').map((m) => blocksText(m.content, new Map()))]
    .filter(Boolean)
    .join('\n\n')
}

const DROP_SCHEMA_KEYS = new Set(['$schema', 'title', 'errorMessage'])
/** Recursively strip non-behavioral JSON Schema metadata to save prompt tokens. */
export function pruneSchema(node) {
  if (Array.isArray(node)) return node.map(pruneSchema)
  if (!node || typeof node !== 'object') return node
  const out = {}
  for (const [k, v] of Object.entries(node)) {
    if (DROP_SCHEMA_KEYS.has(k)) continue
    if (k === 'additionalProperties' && v === true) continue
    if (k === 'required' && Array.isArray(v) && v.length === 0) continue
    out[k] =
      k === 'properties' && v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, pruneSchema(pv)]))
        : pruneSchema(v)
  }
  return out
}

export const toolSpec = (t) => ({ name: t.name, description: t.description, parameters: pruneSchema(t.parameters) })
export const toolsJson = (tools) => JSON.stringify((tools ?? []).map(toolSpec))

/** Compact delta when tools change mid-session: sends only added/changed schemas and removed names. */
export function toolsDeltaNote(tools, prevHashes, currHashes) {
  if (!prevHashes) return `## My tools changed. Current list (replaces the earlier one)\n${toolsJson(tools)}`
  const changed = (tools ?? []).filter((t) => prevHashes[t.name] !== currHashes[t.name])
  const removed = Object.keys(prevHashes).filter((n) => !(n in currHashes))
  const parts = ['## My tools changed (delta — all other earlier tools remain unchanged)']
  if (changed.length) parts.push(`Added or updated:\n${toolsJson(changed)}`)
  if (removed.length) parts.push(`Removed: ${removed.join(', ')}`)
  return parts.join('\n')
}

/**
 * Follow-up prompt in an existing Google session: only the new messages. `notes` go first: changed
 * instructions or tool definitions, or a resend notice after a failed turn.
 */
export function deltaPrompt(delta, history, tools, notes = []) {
  const body = [
    ...notes,
    renderMessages(
      delta.filter((m) => m.role !== 'system'),
      toolNames(history)
    ),
  ].join('\n\n')
  const hasReframe = notes.some((n) => n.startsWith('(Reminder of my first message:'))
  return tools?.length && !hasReframe ? `${body}\n\n${REMINDER}` : body
}

const CTRL_ESC = { '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' }
/** Escape raw ASCII control chars inside JSON string literals (models often emit multi-line code unescaped). */
function escapeRawControls(s) {
  let out = ''
  let inStr = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (inStr && c === '\\') {
      out += c + (s[++i] ?? '')
      continue
    }
    if (c === '"') inStr = !inStr
    const code = c.charCodeAt(0)
    out += inStr && code < 0x20 ? (CTRL_ESC[c] ?? `\\u${code.toString(16).padStart(4, '0')}`) : c
  }
  return out
}

const OPEN = '<tool_call>'
const CLOSE = '</tool_call>'

/** End index (exclusive) of the balanced JSON object starting at s[i] === '{', or -1. String-aware. */
function objectEnd(s, i) {
  let depth = 0
  let inStr = false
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

/**
 * Locate <tool_call> blocks. The body is read as one JSON object, so a "</tool_call>" inside an argument
 * string (e.g. a file that documents this protocol) does not cut the call short. Falls back to the next
 * closing tag when the body is not a well-formed object.
 */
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
    let end = -1
    let bodyEnd = -1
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

/**
 * Split a model reply into visible text and tool calls.
 * @param {string} reply
 * @param {Set<string>} known tool names (used only for the bare-JSON fallback)
 */
const UNESC = { lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", amp: '&' }
const unescapeHtml = (s) => s.replace(/&(lt|gt|quot|#39|apos|amp);/g, (_, e) => UNESC[e])
const STOP_LINE_RE = /^\s*(?:<\/assistant>\s*$|<tool_result\b[^>]*>)/
const FENCE_LINE_RE = /^\s*```/

/**
 * Scan a non-<tool_call> text segment line-by-line for a hallucinated turn boundary
 * (`</assistant>` or `<tool_result ...>`) outside Markdown fenced code blocks.
 * Returns the character offset within `seg` where truncation should occur, or -1.
 */
function findTurnBoundary(seg, state) {
  let offset = 0
  for (const line of seg.split('\n')) {
    if (FENCE_LINE_RE.test(line)) {
      state.inFence = !state.inFence
    } else if (!state.inFence && STOP_LINE_RE.test(line)) {
      return offset
    }
    offset += line.length + 1
  }
  return -1
}

export function parseReply(reply, known = new Set()) {
  // Gemini sometimes echoes our opening transcript wrapper.
  reply = reply.replace(/^\s*<assistant>\s*\r?\n/, '')
  // Gemini sometimes sends a block HTML-escaped (&lt;tool_call&gt;{&quot;name&quot;…); unescape only those spans.
  if (!reply.includes(OPEN) && reply.includes('&lt;tool_call&gt;')) {
    reply = reply.replace(/&lt;tool_call&gt;[\s\S]*?&lt;\/tool_call&gt;/g, unescapeHtml)
  }
  const calls = []
  const take = (json) => {
    const raw = json.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
    let o = safeJson(raw)
    if (typeof o !== 'object' || o === null) o = safeJson(escapeRawControls(raw))
    const name = o?.name ?? o?.tool
    if (typeof name !== 'string') {
      // Still broken JSON: hand it to DSH as-is so the tool reports "invalid arguments" and the model retries.
      const guess = raw.match(/"(?:name|tool)"\s*:\s*"([^"]+)"/)?.[1]
      if (!guess) return false
      calls.push({ id: callId(), name: guess, arguments: raw })
      return true
    }
    const args = o.arguments ?? o.args ?? {}
    calls.push({ id: callId(), name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
    return true
  }
  let text = ''
  let pos = 0
  let truncated = false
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
    } else {
      text += tail
    }
  }
  // Fallback: the model ignored the tags and answered with one bare JSON call to a known tool.
  if (!calls.length && !truncated) {
    const o = safeJson(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
    if (known.has(o?.name ?? o?.tool) && take(JSON.stringify(o))) text = ''
  }
  // empty fences / inline backticks left where a wrapped call was cut out
  return {
    text: text
      .replace(/```[a-zA-Z0-9_-]*\s*```/g, '')
      .replace(/(^|\s)``(?=\s|$)/g, '$1')
      .trim(),
    calls,
    truncated,
  }
}
