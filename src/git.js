import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { MAX_BYTES } from './policy.js'

const execute = promisify(execFile)
const MAX_OBJECTS = 12_000
const MAX_STASHES = 20
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const rawDiff = ['--raw', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv',
  '--no-renames', '--ignore-submodules=all', '--no-color']

function timestamp(seconds) {
  const ms = Number(seconds) * 1000
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= 8.64e15 ? ms : null
}

function localGit(project, signal) {
  // Git for Windows understands /dev/null here and rejects the Node device path.
  // An inherited GIT_DIR, index or object store could point at an unrelated repo.
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  }
  return async (args, input = '') => {
    signal?.throwIfAborted()
    const result = execute('git', [
      '--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.commitGraph=false', '-c', 'core.multiPackIndex=false', ...args,
    ], { cwd: project, env, signal, encoding: 'buffer', maxBuffer: 4 * 1024 ** 2, timeout: 30_000 })
    // If git exits early, its exit status carries the error.
    result.child.stdin.on('error', () => {})
    result.child.stdin.end(input)
    return (await result).stdout
  }
}

// Size-check before inflating objects. Parse binary data by length, never by lines.
async function readObjects(git, ids, state, visit) {
  if (!ids.length) return
  if (ids.length > MAX_OBJECTS) throw new RangeError()
  const info = await git(['cat-file', '--batch-check'], ids.join('\n') + '\n')
  const rows = info.toString().trimEnd().split('\n')
  let batch = [], bytes = 0, total = 0
  async function flush() {
    if (!batch.length) return
    const buffer = await git(['cat-file', '--batch'], batch.map(item => item.id).join('\n') + '\n')
    let offset = 0
    for (const { id, type, size } of batch) {
      const start = buffer.indexOf(10, offset) + 1
      if (!start || buffer.toString('ascii', offset, start - 1) !== `${id} ${type} ${size}`
          || buffer[start + size] !== 10) throw new Error('Unreadable Git object')
      if (visit(id, type, buffer.subarray(start, start + size)) === false) {
        state.stopped = true
        return
      }
      offset = start + size + 1
    }
    batch = []
    bytes = 0
  }
  for (let i = 0; i < ids.length; i++) {
    const [id, type, length] = rows[i].split(' ')
    const size = Number(length)
    if (id !== ids[i] || !Number.isSafeInteger(size) || size < 0) throw new Error('Missing Git object')
    if (size > MAX_BYTES) {
      if (type !== 'blob') throw new RangeError()
      state.skipped++
      continue
    }
    if (bytes + size > MAX_BYTES || batch.length >= 256) await flush()
    if (state.stopped) return
    total += size
    if (total > 128 * 1024 ** 2) throw new RangeError()
    batch.push({ id, type, size })
    bytes += size
  }
  await flush()
}

function rememberDiff(candidates, data, detail, timestamp = null) {
  const records = data.toString().split('\0')
  for (let i = 0; i < records.length - 1; i += 2) {
    const [, mode, , id] = records[i].split(' ')
    const path = records[i + 1]
    if (/^100(644|755)$/.test(mode) && oidPattern.test(id) && !/^0+$/.test(id)
        && !candidates.has(id) && !path.includes('\uFFFD')) {
      candidates.set(id, { path, timestamp, detail })
    }
  }
}

async function rememberStashes(git, candidates, state) {
  const tip = await git(['rev-parse', '--verify', '--quiet', 'refs/stash']).catch(error => {
    if (error.code !== 1) throw error
  })
  if (!tip) return
  const log = await git(['log', '-g', '--no-color', '--no-show-signature', '--no-notes',
    '--no-patch', '--format=%H %P %ct', `-n${MAX_STASHES + 1}`, 'refs/stash', '--'])
  const entries = log.toString().trimEnd().split('\n')
  if (entries.length > MAX_STASHES) state.limited = true
  for (const entry of entries.slice(0, MAX_STASHES)) {
    const fields = entry.split(' ')
    const time = timestamp(fields.pop())
    const [work, base, index, untracked] = fields
    if (!index || !fields.every(id => oidPattern.test(id))) continue
    // Compare both working and staged snapshots to the stash base. A third
    // parent, when present, is a root commit containing the untracked files.
    const input = `${work} ${base}\n${index} ${base}\n` + (untracked ? untracked + '\n' : '')
    const data = await git(['diff-tree', '--stdin', '-r', '--root', '--no-commit-id', ...rawDiff], input)
    rememberDiff(candidates, data, `Stash ${work.slice(0, 10)}`, time)
  }
}

async function rememberUnreachable(git, candidates, state) {
  let output = await git(['fsck', '--no-progress', '--connectivity-only', '--unreachable', '--no-reflogs'])
  // With no refs, fsck only reports the tips of dangling trees and commits.
  // Enumerate their children too, while keeping the active index out of it.
  const indexed = new Set()
  if (/^dangling (tree|commit) /m.test(output.toString()) && !(await git(['rev-parse', '--all'])).length) {
    output = await git(['cat-file', '--batch-all-objects', '--batch-check=unreachable %(objecttype) %(objectname)'])
    const files = await git(['ls-files', '--stage', '-z'])
    for (const record of files.toString().split('\0')) indexed.add(record.split(' ', 2)[1])
  }
  const blobs = new Set(), metadata = new Set()
  for (const line of output.toString().split('\n')) {
    const [kind, type, id] = line.split(' ')
    if (!['dangling', 'unreachable'].includes(kind) || !oidPattern.test(id)) continue
    if (type === 'blob' && !indexed.has(id)) blobs.add(id)
    if (type === 'commit' || type === 'tree') metadata.add(id)
  }
  if (!blobs.size) return
  const roots = new Map(), parents = new Map()
  // Only keep links to lost objects. Traversing every full commit snapshot
  // would read ordinary history and repeatedly visit large unchanged trees.
  await readObjects(git, [...metadata], state, (id, type, data) => {
    if (type === 'commit') {
      const header = data.toString('utf8', 0, 4096)
      const tree = /^tree ([0-9a-f]+)\n/.exec(header)?.[1]
      const time = /^committer .* (\d+) [+-]\d{4}$/m.exec(header)?.[1]
      if (tree) roots.set(tree, { detail: `Unreachable commit ${id.slice(0, 10)}`, timestamp: timestamp(time) })
      return
    }
    // A binary tree record is "<mode> <name> NUL <raw object id>".
    for (let start = 0; start < data.length;) {
      const space = data.indexOf(32, start)
      const nul = data.indexOf(0, space + 1)
      const end = nul + 1 + id.length / 2
      if (space < 0 || nul < 0 || end > data.length) throw new Error('Invalid tree')
      const child = data.toString('hex', nul + 1, end)
      if (blobs.has(child) || metadata.has(child)) {
        const mode = data.toString('ascii', start, space)
        const name = data.toString('utf8', space + 1, nul)
        parents.set(child, { id, name, valid: /^(40000|100644|100755)$/.test(mode) && !name.includes('\uFFFD') })
      }
      start = end
    }
  })
  for (const id of blobs) {
    let current = id
    const parts = []
    while (parents.has(current) && !roots.has(current)) {
      const link = parents.get(current)
      if (!link.valid || parts.length > 128) break
      parts.push(link.name)
      current = link.id
    }
    if (parents.has(current) && !roots.has(current)) {
      state.skipped++
      continue
    }
    const detail = parts.length ? `Unreachable tree ${current.slice(0, 10)} · Tree-relative path` : 'Unreachable blob'
    candidates.set(id, { path: parts.length ? parts.reverse().join('/') : null, timestamp: null,
      detail, ...roots.get(current) })
  }
}

export async function scanGit({ project, emit, signal }) {
  signal?.throwIfAborted()
  const git = localGit(project, signal)
  const state = { skipped: 0, limited: false, stopped: false }
  const result = (status, message) => ({ status, message, skipped: state.skipped })
  const seen = new Set()
  async function collect(discover) {
    const candidates = new Map()
    await discover(git, candidates, state)
    await readObjects(git, [...candidates.keys()].filter(id => !seen.has(id)), state, (id, type, data) => {
      signal?.throwIfAborted()
      if (type !== 'blob') throw new Error('Expected a blob')
      seen.add(id)
      return emit({ ...candidates.get(id), objectId: id, content: Buffer.from(data) })
    })
  }
  try {
    const dotgit = await lstat(join(project, '.git')).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!dotgit) return result('missing', 'No Git worktree at this project root.')
    if (!dotgit.isDirectory() && !dotgit.isFile()) return result('error', 'Skipped a nonstandard Git directory.')
    const root = await git(['rev-parse', '--show-toplevel'])
    const worktree = resolve(root.toString().replace(/\n$/, ''))
    // Windows temp folders can use a short DOS name while Git prints the full path.
    if (worktree !== project && (process.platform !== 'win32' || await realpath(worktree) !== await realpath(project))) {
      return result('missing', 'Choose the Git worktree root.')
    }
    await collect(async (git, candidates) => {
      rememberDiff(candidates, await git(['diff', '--cached', ...rawDiff, '--']), 'Staged version')
    })
    if (!state.stopped) await collect(rememberStashes)
    if (!state.stopped) {
      // Shared clones can borrow objects from unrelated checkouts.
      const path = await git(['rev-parse', '--git-path', 'objects/info/alternates'])
      if (existsSync(resolve(project, path.toString().trimEnd()))) {
        return result('partial', 'Skipped unreachable objects in a shared Git object store.')
      }
      await collect(rememberUnreachable)
    }
    signal?.throwIfAborted()
    if (state.stopped || state.limited) return result('partial', 'Reached the Git scan limit.')
    return result('done', 'Checked the index, stashes and unreachable Git objects.')
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code === 'ENOENT') return result('missing', 'Git is unavailable.')
    if (error instanceof RangeError || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error.killed) {
      return result('partial', 'Reached the Git size or time limit.')
    }
    return result(seen.size ? 'partial' : 'error', 'Could not read all local Git objects.')
  }
}
