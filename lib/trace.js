// Secret-scrubbing anomaly trace writer with atomic file writes and ring-buffer pruning.

import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const MAX_DEPTH = 64
const MAX_TRACE_FILES = 500

const GOOGLE_COOKIE_NAMES = [
  '__Secure-1PSIDTS',
  '__Secure-3PSIDTS',
  '__Secure-1PSIDCC',
  '__Secure-3PSIDCC',
  '__Secure-1PAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
  'SAPISID',
  'APISID',
  'HSID',
  'SSID',
  'SID',
]

const GOOGLE_COOKIE_RE = new RegExp(
  `(\\b(?:(?:__Secure-|__Host-)[A-Za-z0-9_-]+|${GOOGLE_COOKIE_NAMES.join('|')})\\s*=\\s*)[^\\s;,"'&\\\\]+`,
  'g'
)

export function scrubTraceSecrets(s) {
  if (typeof s !== 'string' || !s) return s
  return s
    .replace(/(?<![0-9A-Za-z_-])AIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, '[REDACTED_GOOGLE_API_KEY]')
    .replace(/\bSAPISID(?:1P|3P)?HASH\s+[^\s"',;\\]+/gi, '[REDACTED_SAPISIDHASH]')
    .replace(
      /(\\"(?:set-cookie|cookie|authorization|x-goog-api-key)\\"\s*:\s*\\")([^"\r\n]*?)(\\")/gi,
      '$1[REDACTED]$3'
    )
    .replace(
      /("(?:set-cookie|cookie|authorization|x-goog-api-key)"\s*:\s*")((?:\\.|[^"\\\r\n])*)(")/gi,
      '$1[REDACTED]$3'
    )
    .replace(
      /('(?:set-cookie|cookie|authorization|x-goog-api-key)'\s*:\s*')((?:\\.|[^'\\\r\n])*)(')/gi,
      '$1[REDACTED]$3'
    )
    .replace(/(\b(?:set-cookie|cookie|authorization|x-goog-api-key)\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/([?&]key=)[^&\s"'\\]+/gi, '$1[REDACTED]')
    .replace(/https:\/\/[^\s"'\/]+\/u\/\d+\/home\/cid\/[\w-]+/gi, '[REDACTED_PORTAL_URL]')
    .replace(GOOGLE_COOKIE_RE, '$1[REDACTED]')
}

function sanitizeText(value, maxFieldChars) {
  if (typeof value !== 'string') return value
  const scrubbed = scrubTraceSecrets(value)
  if (typeof maxFieldChars === 'number' && maxFieldChars > 0 && scrubbed.length > maxFieldChars) {
    const suffix = '...[truncated]'
    if (maxFieldChars <= suffix.length) return scrubbed.slice(0, maxFieldChars)
    return scrubbed.slice(0, maxFieldChars - suffix.length) + suffix
  }
  return scrubbed
}

function sanitizeValue(value, maxFieldChars, seen = new Set(), depth = 0) {
  if (depth > MAX_DEPTH) return '[MaxDepth]'
  if (value == null) return value
  if (typeof value === 'string') return sanitizeText(value, maxFieldChars)
  if (typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, maxFieldChars, seen, depth + 1))
    }
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeValue(v, maxFieldChars, seen, depth + 1)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function sanitizeReason(reason) {
  const raw = String(reason || 'anomaly')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '')
    .slice(0, 48)
  return raw || 'anomaly'
}

function formatTimestamp(date) {
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-` +
    `${pad(date.getUTCMilliseconds(), 3)}`
  )
}

function clampMaxFiles(maxFiles) {
  const n = Number(maxFiles)
  if (!Number.isFinite(n)) return 50
  return Math.min(Math.max(1, Math.floor(n)), MAX_TRACE_FILES)
}

async function pruneOldTraces(dir, maxFiles) {
  const limit = clampMaxFiles(maxFiles)
  const entries = await readdir(dir, { withFileTypes: true })
  const jsonFiles = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const fullPath = join(dir, entry.name)
    try {
      const st = await lstat(fullPath)
      if (st.isSymbolicLink() || !st.isFile()) continue
      jsonFiles.push({ name: entry.name, fullPath, mtimeMs: st.mtimeMs })
    } catch {
      // Ignore files removed concurrently.
    }
  }
  if (jsonFiles.length <= limit) return
  jsonFiles.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  const toDelete = jsonFiles.length - limit
  for (let i = 0; i < toDelete; i++) {
    try {
      await unlink(jsonFiles[i].fullPath)
    } catch {
      // Ignore concurrent deletion errors.
    }
  }
}

export async function writeAnomalyTrace({
  dir,
  sessionKey,
  reason,
  model,
  prompt,
  reply,
  parsed,
  error,
  maxFiles = 50,
  maxFieldChars = 32768,
  logger,
} = {}) {
  let tmpPath = null
  try {
    if (!dir || typeof dir !== 'string') return null
    let dirStat = null
    try {
      dirStat = await lstat(dir)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    if (dirStat) {
      if (dirStat.isSymbolicLink()) {
        logger?.warn?.(`Refusing to write anomaly trace: trace directory is a symlink (${dir})`)
        return null
      }
      if (!dirStat.isDirectory()) {
        logger?.warn?.(`Refusing to write anomaly trace: trace path is not a directory (${dir})`)
        return null
      }
    } else {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const createdStat = await lstat(dir)
      if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
        logger?.warn?.(`Refusing to write anomaly trace: trace directory is a symlink (${dir})`)
        return null
      }
    }
    await chmod(dir, 0o700)

    const clampedMaxFiles = clampMaxFiles(maxFiles)
    const now = new Date()
    const ts = formatTimestamp(now)
    const cleanReason = sanitizeReason(reason)
    const shortHash = createHash('sha256')
      .update(`${ts}:${cleanReason}:${sessionKey ?? ''}:${randomBytes(4).toString('hex')}`)
      .digest('hex')
      .slice(0, 8)

    const filename = `${ts}-${cleanReason}-${shortHash}.json`
    const finalPath = join(dir, filename)
    tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)

    const cleanReply =
      reply && typeof reply === 'object'
        ? {
            ...sanitizeValue(reply, maxFieldChars),
            ...(reply.text !== undefined ? { text: sanitizeText(reply.text, maxFieldChars) } : {}),
            ...(reply.thought !== undefined ? { thought: sanitizeText(reply.thought, maxFieldChars) } : {}),
          }
        : sanitizeText(reply, maxFieldChars)

    const cleanError =
      error == null
        ? null
        : typeof error === 'string'
          ? sanitizeText(error, maxFieldChars)
          : {
              ...(error.name ? { name: sanitizeText(String(error.name), maxFieldChars) } : {}),
              ...(error.code !== undefined ? { code: sanitizeValue(error.code, maxFieldChars) } : {}),
              ...(error.status !== undefined ? { status: sanitizeValue(error.status, maxFieldChars) } : {}),
              ...(error.retryAfterMs !== undefined
                ? { retryAfterMs: sanitizeValue(error.retryAfterMs, maxFieldChars) }
                : {}),
              ...(error.message !== undefined ? { message: sanitizeText(String(error.message), maxFieldChars) } : {}),
              ...(error.stack ? { stack: sanitizeText(String(error.stack), maxFieldChars) } : {}),
            }

    const payload = {
      timestamp: now.toISOString(),
      sessionKey: sanitizeText(sessionKey, maxFieldChars),
      reason: sanitizeText(String(reason ?? ''), maxFieldChars),
      model: sanitizeText(model, maxFieldChars),
      prompt: sanitizeText(prompt, maxFieldChars),
      reply: cleanReply,
      parsed: sanitizeValue(parsed, maxFieldChars),
      error: cleanError,
    }

    const flags = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0)
    const fh = await open(tmpPath, flags, 0o600)
    try {
      await fh.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      await fh.chmod(0o600)
    } finally {
      await fh.close()
    }
    await rename(tmpPath, finalPath)
    tmpPath = null

    await pruneOldTraces(dir, clampedMaxFiles)
    return finalPath
  } catch (err) {
    if (tmpPath) {
      await unlink(tmpPath).catch(() => {})
    }
    logger?.warn?.(`Failed to write anomaly trace: ${err?.message ?? err}`)
    return null
  }
}
