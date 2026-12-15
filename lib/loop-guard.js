// Tool-call repetition loop guard: canonical JSON, call signatures, history tracking, and loop detection.

import { createHash } from 'node:crypto'

const MAX_DEPTH = 64

function canonicalize(value, seen, depth = 0) {
  if (depth > MAX_DEPTH) return '"[MaxDepth]"'
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'boolean') return value ? 'true' : 'false'
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (type === 'string') return JSON.stringify(value)
  if (type === 'bigint') return JSON.stringify(value.toString())
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'null' : JSON.stringify(value.toISOString())
  }

  if (seen.has(value)) return '"[Circular]"'
  seen.add(value)

  try {
    if (Array.isArray(value)) {
      const items = value.map((item) => {
        const serialized = canonicalize(item, seen, depth + 1)
        return serialized === undefined ? 'null' : serialized
      })
      return `[${items.join(',')}]`
    }

    if (typeof value.toJSON === 'function') {
      const jsonVal = value.toJSON()
      if (jsonVal !== value) {
        const serialized = canonicalize(jsonVal, seen, depth + 1)
        return serialized === undefined ? 'null' : serialized
      }
    }

    const keys = Object.keys(value).sort()
    const pairs = []
    for (const key of keys) {
      const serialized = canonicalize(value[key], seen, depth + 1)
      if (serialized !== undefined) {
        pairs.push(`${JSON.stringify(key)}:${serialized}`)
      }
    }
    return `{${pairs.join(',')}}`
  } finally {
    seen.delete(value)
  }
}

export function canonicalJson(value) {
  const out = canonicalize(value, new Set())
  return out === undefined ? 'null' : out
}

function safeParse(raw) {
  if (raw == null) return {}
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw.trim() || '{}')
  } catch {
    return raw
  }
}

export function callSignature(calls) {
  if (!calls?.length) return ''
  const normalized = calls.map((c) => [c?.name ?? '', canonicalJson(safeParse(c?.arguments))])
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16)
}

export function updateCallHistory(prevHistory, calls, maxLen = 6) {
  const sig = callSignature(calls)
  if (!sig) return []
  const base = Array.isArray(prevHistory) ? prevHistory : []
  const limit = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 6
  return [...base, sig].slice(-limit)
}

export function detectRepetitionLoop(history) {
  if (!Array.isArray(history) || history.length < 3) return { detected: false }
  const len = history.length
  const a = history[len - 1]
  const b = history[len - 2]
  const c = history[len - 3]

  if (a && a === b && b === c) {
    return {
      detected: true,
      kind: 'identical',
      note: '(Loop guard: you repeated the exact same tool call 3 times in a row. Stop repeating it, inspect why it failed or what changed, and try a different approach or report the blocker.)',
    }
  }

  if (len >= 4) {
    const d = history[len - 4]
    if (a && b && a === c && b === d && a !== b) {
      return {
        detected: true,
        kind: 'cycle',
        note: '(Loop guard: you are alternating between the same two tool calls in a loop. Break the cycle and take a different step or report the blocker.)',
      }
    }
  }

  return { detected: false }
}
