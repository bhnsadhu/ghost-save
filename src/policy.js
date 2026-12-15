import { isUtf8 } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'

export const MAX_BYTES = 2 * 1024 * 1024

export function allowedPath(path) {
  if (path === null) return true
  if (!path || path.length > 1024 || /[:\\\0-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path)) return false
  return path.split('/').every(part => part && !/[. ]$/.test(part) &&
    !/^(?:\.git|\.hg|\.svn|node_modules|\.ssh|\.aws|\.gnupg|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|dsa|ed25519|ecdsa)|\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks)|(?:secrets?|credentials)(?:\..*)?)$/i.test(part))
}

// Even a pathless Git object can contain credentials. These are heuristics.
export function readable(data) {
  if (!Buffer.isBuffer(data) || data.length > MAX_BYTES || !isUtf8(data)) return false
  const text = data.toString()
  return !/[\x00-\x08\x0b\x0e-\x1f]/.test(text) &&
    !/-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_\w{20,}|github_pat_\w{20,}|sk-[\w-]{24,})/.test(text) &&
    !/(?:api[_-]?key|access[_-]?key|password|passwd|secret|token|database_url|private[_-]?key)["']?\s*[:=]\s*["']?[^\s"']{6}/i.test(text) &&
    !/^\s*(?:export\s+)?[A-Z][A-Z0-9_]*=[^\s]+/m.test(text)
}

export async function readCurrent(root, path) {
  if (path === null) return { state: 'unknown' }
  if (!allowedPath(path)) return { state: 'excluded' }
  let target = root
  try {
    const parts = path.split('/')
    for (const part of parts.slice(0, -1)) {
      target = join(target, part)
      if (!(await lstat(target)).isDirectory()) return { state: 'excluded' }
    }
    target = join(target, parts.at(-1))
    const stat = await lstat(target)
    if (!stat.isFile() || stat.nlink !== 1) return { state: 'excluded' }
    if (stat.size > MAX_BYTES) return { state: 'unavailable' }
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (info.ino !== stat.ino || info.dev !== stat.dev || info.size !== stat.size) return { state: 'excluded' }
      const content = Buffer.alloc(stat.size)
      const { bytesRead } = await file.read(content, 0, stat.size, 0)
      if (bytesRead !== stat.size || !readable(content)) return { state: 'unavailable' }
      return { state: 'changed', content }
    } finally {
      await file.close()
    }
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : 'excluded' }
  }
}
