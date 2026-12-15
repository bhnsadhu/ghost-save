import { constants } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_BYTES } from './policy.js'

function editorRoot() {
  const home = homedir()
  const config = process.platform === 'darwin' ? join(home, 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || join(home, '.config')
  return join(config, 'Code', 'User', 'History')
}

function unsafePath(path) {
  return typeof path !== 'string' || path.includes('\0') || /(^|[\\/])\.\.([\\/]|$)/.test(path)
}

function inProject(project, path) {
  if (unsafePath(path) || !isAbsolute(path) || (sep === '/' && path.includes('\\'))) return null
  const file = relative(project, path)
  if (!file || isAbsolute(file) || unsafePath(file) || file.includes(':')) return null
  return file.split(sep).join('/')
}

// Check ancestors as well as the leaf. Missing destinations are expected for lost files.
async function checkPath(root, components, destination = false) {
  let current = root
  for (const part of components) {
    current = join(current, part)
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink() || (!destination && !stat.isDirectory())) throw new Error('Unsafe path')
    } catch (error) {
      if (destination && error.code === 'ENOENT') return
      throw error
    }
  }
}

async function openSource(path) {
  const before = await lstat(path)
  if (!before.isFile() || before.nlink !== 1) throw new Error('Not an ordinary file')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (stat.ino !== before.ino || stat.dev !== before.dev || !stat.isFile()) throw new Error('File changed')
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

async function readSnapshot(path) {
  const file = await openSource(path)
  try {
    const { size } = await file.stat()
    if (size > MAX_BYTES) throw new Error('Snapshot too large')
    const data = Buffer.alloc(size)
    const { bytesRead } = await file.read(data, 0, size, 0)
    if (bytesRead !== size || (await file.stat()).size !== size) throw new Error('Incomplete snapshot')
    return data
  } finally {
    await file.close()
  }
}

function timestamp(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : value
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 8.64e15 ? ms : null
}

async function* editorEntries(bucket, { project, signal }) {
  // Buckets are opaque hashes. Read only metadata until the local file URI matches.
  if (!(await lstat(bucket)).isDirectory()) throw new Error('Invalid bucket')
  const metadata = await readSnapshot(join(bucket, 'entries.json'))
  const index = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(metadata))
  if (typeof index.resource !== 'string' || !/^file:\/\//i.test(index.resource)) return
  if (unsafePath(decodeURIComponent(index.resource)) || /[\\?#]/.test(index.resource)) return
  const url = new URL(index.resource)
  if (url.host) return
  const path = inProject(project, fileURLToPath(url))
  if (!path) return
  if (!Array.isArray(index.entries)) throw new Error('Invalid history index')
  await checkPath(project, path.split('/'), true)
  for (const entry of index.entries) {
    signal?.throwIfAborted()
    const id = entry?.id
    if (!id || unsafePath(id) || /[\\/:]/.test(id) || /^entries\.json$/i.test(id)) {
      yield null
      continue
    }
    try {
      const content = await readSnapshot(join(bucket, id))
      yield { path, content, timestamp: timestamp(entry.timestamp), detail: 'VS Code Local History' }
    } catch {
      yield null
    }
  }
}

// A session may be much larger than a snapshot. Skip oversized records without
// buffering an entire log or interpreting the tail of a truncated line as JSON.
async function* sessionLines(file, signal) {
  const maxLine = MAX_BYTES * 6 + 65536
  const decoder = new TextDecoder('utf8', { fatal: true })
  let parts = []
  let length = 0
  function parseLine() {
    try {
      if (length > maxLine) return null
      return JSON.parse(decoder.decode(Buffer.concat(parts, length)))
    } catch {
      return null
    } finally {
      parts = []
      length = 0
    }
  }
  for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end < 0 ? chunk.length : end)
      length += part.length
      if (length <= maxLine) parts.push(part)
      if (end < 0) break
      if (length) yield parseLine()
      start = end + 1
    }
  }
  if (length) yield parseLine()
}

function confirmed(record, block, project, item) {
  if (block.is_error !== undefined && block.is_error !== false) return false
  const receipt = record.toolUseResult
  if (receipt && typeof receipt === 'object') {
    return ['create', 'update'].includes(receipt.type)
      && inProject(project, receipt.filePath) === item.path
      && receipt.content === item.content.toString()
  }
  return block.is_error === false || block.content === `File created successfully at: ${join(project, item.path)}`
}

async function* sessionEntries(source, { project, signal }) {
  const file = await openSource(source)
  const pending = new Map()
  let bytes = 0
  try {
    for await (const record of sessionLines(file, signal)) {
      if (!record) { yield null; continue }
      // Different working directories can map to the same encoded directory name.
      if (record.cwd && (unsafePath(record.cwd) || !isAbsolute(record.cwd) ||
          (relative(project, record.cwd) && !inProject(project, record.cwd)))) return
      const blocks = record.message?.content
      if (!Array.isArray(blocks)) continue
      for (const block of blocks) {
        if (record.type === 'assistant' && block?.type === 'tool_use' && block.name === 'Write') {
          const { file_path: target, content } = block.input ?? {}
          const path = inProject(project, target)
          if (!path || typeof content !== 'string' || typeof block.id !== 'string' || !block.id) continue
          const size = Buffer.byteLength(content)
          if (!content.isWellFormed() || size > MAX_BYTES || bytes + size > MAX_BYTES * 8 ||
              path.length > 32768 || block.id.length > 256 || pending.size >= 128 || pending.has(block.id)) {
            yield null
            continue
          }
          pending.set(block.id, { path, content: Buffer.from(content), timestamp: timestamp(record.timestamp) })
          bytes += size
        } else if (record.type === 'user' && block?.type === 'tool_result') {
          const item = pending.get(block.tool_use_id)
          if (!item) continue
          pending.delete(block.tool_use_id)
          bytes -= item.content.length
          if (!confirmed(record, block, project, item)) { yield null; continue }
          try {
            await checkPath(project, item.path.split('/'), true)
            yield { ...item, timestamp: timestamp(record.timestamp) ?? item.timestamp, detail: 'Session history · Confirmed write' }
          } catch {
            yield null
          }
        }
      }
    }
    for (const _ of pending) yield null
  } finally {
    await file.close()
  }
}

async function scan(root, label, options, matches, entries) {
  const { emit, signal } = options
  let skipped = 0
  const result = (status, message) => ({ status, message, skipped })
  const stopped = () => result('partial', 'Scan stopped before all history was checked.')
  if (signal?.aborted) return stopped()
  if (unsafePath(root) || !isAbsolute(root)) return result('error', 'Invalid history folder.')
  // macOS spells temporary directories using the system /var and /tmp aliases.
  if (process.platform === 'darwin') root = root.replace(/^\/(var|tmp)\//, '/private/$1/')
  let directory
  try {
    const base = parse(root).root
    await checkPath(base, root.slice(base.length).split(sep).filter(Boolean))
    directory = await opendir(root)
  } catch (error) {
    if (error.code === 'ENOENT') return result('missing', `${label} was not found.`)
    return result('error', `Could not open ${label}.`)
  }
  try {
    for await (const entry of directory) {
      if (signal?.aborted) return stopped()
      if (entry.isSymbolicLink()) { skipped++; continue }
      if (!matches(entry)) continue
      try {
        for await (const candidate of entries(join(root, entry.name), options)) {
          if (signal?.aborted) return stopped()
          if (!candidate) skipped++
          else if (emit(candidate) === false) return stopped()
        }
      } catch {
        if (signal?.aborted) return stopped()
        skipped++
      }
    }
  } catch {
    return result('partial', `Could not finish reading ${label}.`)
  }
  return skipped ? result('partial', 'Some history was incomplete or could not be read safely.')
    : result('done', `${label} checked.`)
}

export function scanEditor(options) {
  return scan(options.root ?? editorRoot(), 'VS Code Local History', options,
    entry => entry.isDirectory(), editorEntries)
}

export function scanSessions(options) {
  const projects = options.root ?? join(homedir(), '.claude', 'projects')
  const slug = options.project.replace(/[^a-zA-Z0-9]/g, '-')
  const root = unsafePath(projects) ? null : join(projects, slug)
  return scan(root, 'Session history', options,
    entry => entry.isFile() && entry.name.endsWith('.jsonl'), sessionEntries)
}
