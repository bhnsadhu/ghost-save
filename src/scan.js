import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { allowedPath, readCurrent, readable } from './policy.js'
import { scanGit } from './git.js'
import { scanEditor, scanSessions } from './history.js'
import { diffLines } from './diff.js'

function excerpt(text) {
  return text.slice(0, 160_000).split('\n', 1200).join('\n')
}

export async function scanProject({ project, editorRoot, sessionsRoot, sessions = false, gitOnly = false, signal }) {
  const found = new Map()
  const sources = []
  let bytes = 0
  let filtered = 0
  let unchanged = 0

  async function collect(source, reader, root) {
    const emit = ({ path, content, timestamp, detail, objectId }) => {
      if (!allowedPath(path) || !readable(content) || !content.length) {
        filtered++
        return true
      }
      const sha256 = createHash('sha256').update(content).digest('hex')
      const key = JSON.stringify([path, sha256])
      const previous = found.get(key)
      if (previous) {
        if (!previous.origins.some(item => item.source === source)) previous.origins.push({ source, detail, objectId })
        previous.timestamp = Math.max(previous.timestamp, timestamp) || null
        return true
      }
      if (found.size >= 500 || bytes + content.length > 48 * 1024 ** 2) return false
      bytes += content.length
      found.set(key, { path, content, sha256, timestamp, origins: [{ source, detail, objectId }] })
      return true
    }
    const report = await reader({ project, root, emit, signal })
    sources.push({ source, ...report })
  }

  await collect('git', scanGit)
  if (!gitOnly) await collect('editor', scanEditor, editorRoot)
  if (sessions) await collect('sessions', scanSessions, sessionsRoot)
  const currents = new Map()
  const results = new Map()
  let currentBytes = 0
  const sorted = [...found.values()].sort((a, b) => b.timestamp - a.timestamp || a.sha256.localeCompare(b.sha256))
  for (const entry of sorted) {
    signal?.throwIfAborted()
    const { path, content, ...info } = entry
    if (!currents.has(path)) {
      const current = await readCurrent(project, path)
      if (current.content) {
        currentBytes += current.content.length
        if (currentBytes > 48 * 1024 ** 2) {
          current.state = 'unavailable'
          delete current.content
        }
      }
      currents.set(path, current)
    }
    const current = currents.get(path)
    if (current.state === 'excluded') { filtered++; continue }
    if (current.content?.equals(content)) { unchanged++; continue }
    const id = String(results.size + 1)
    const metadata = { id, path, ...info, size: content.length, state: current.state }
    results.set(id, { metadata, content, current })
  }

  return {
    project,
    list() {
      return { name: basename(project), sources, filtered, unchanged,
        entries: Array.from(results.values(), row => row.metadata) }
    },
    search(query) {
      const needle = query.trim().toLowerCase()
      return [...results.values()].filter(({ metadata, content }) =>
        [metadata.path, metadata.sha256, ...metadata.origins.map(o => o.detail + ' ' + (o.objectId || ''))]
          .some(item => item?.toLowerCase().includes(needle)) || content.toString().toLowerCase().includes(needle)
      ).map(({ metadata }) => metadata.id)
    },
    preview(id) {
      const row = results.get(id)
      if (!row) return
      const before = row.current.content?.toString() || ''
      const after = row.content.toString()
      const oldText = excerpt(before)
      const newText = excerpt(after)
      return { ...row.metadata, rows: diffLines(oldText, newText),
        truncated: before !== oldText || after !== newText }
    },
    get(id) {
      const row = results.get(id)
      if (row) return { ...row.metadata, content: row.content }
    },
  }
}
