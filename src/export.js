import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

function contains(root, target) {
  const tail = relative(root, target)
  return tail === '' || (tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail))
}

function isHistory(path) {
  return /(?:^|\/)(?:code\/user\/history|\.claude\/projects)(?:\/|$)/i.test(path.replaceAll('\\', '/'))
}

export async function checkParent(destination, project, protectedRoots) {
  // macOS exposes temporary paths under these system aliases. Resolve only
  // those aliases before checking each component for user-controlled links.
  let parent = resolve(destination)
  if (process.platform === 'darwin') {
    parent = parent.replace(/^\/(tmp|var)(?=\/|$)/, '/private/$1')
  }
  const { root } = parse(parent)
  let current = root
  for (const part of parent.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part)
    const info = await lstat(current)
    if (info.isSymbolicLink()) throw new Error('Export destination must not contain symbolic links.')
    if (!info.isDirectory()) throw new Error('Choose an existing folder for the export.')
  }
  parent = await realpath(parent)
  if (isHistory(parent)) throw new Error('Cannot export into a source history folder.')
  for (const rootPath of [project, ...protectedRoots]) {
    let canonical
    try {
      canonical = await realpath(rootPath)
    } catch (error) {
      if (rootPath !== project && error.code === 'ENOENT') continue
      throw error
    }
    if (contains(canonical, parent)) {
      throw new Error('Choose a destination outside the project and source history folders.')
    }
  }
  return parent
}

// Only reconstruct portable relative names. Unsupported paths still get
// their contents exported, under a filename derived from the verified bytes.
function outputParts(path, hash) {
  const fallback = ['recovered-' + hash.slice(0, 12) + '.txt']
  if (typeof path !== 'string' || Buffer.byteLength(path) > 768) return fallback
  const parts = path.split(/[\\/]/)
  if (parts.length > 32) return fallback
  for (const part of parts) {
    if (!part || /[. ]$/.test(part) || Buffer.byteLength(part) > 230) return fallback
    if (/[\x00-\x1f\x7f<>:"|?*\u202a-\u202e\u2066-\u2069]/u.test(part)) return fallback
    if (/^(?:\.git|\.svn|\.hg|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(part)) return fallback
  }
  return parts
}

// Claim each name atomically. A file in one version may be a directory in
// another, and some filesystems treat differently cased names as identical.
async function claim(versions, parent, name, create) {
  const key = join(parent, name)
  const { name: stem, ext } = parse(name)
  for (let version = versions.get(key) ?? 1; ; version++) {
    const candidate = version === 1 ? key : join(parent, stem + '-' + version + ext)
    try {
      await create(candidate)
      versions.set(key, version + 1)
      return candidate
    } catch (error) {
      if (error.code !== 'EEXIST' && error.code !== 'EISDIR') throw error
    }
  }
}

function digest(content) {
  return createHash('sha256').update(content).digest('hex')
}

export async function exportCopies({ project, destination, entries, protectedRoots = [] }) {
  if (!entries.length) throw new Error('Select at least one version to export.')
  const parent = await checkParent(destination, project, protectedRoots)
  const directory = await mkdtemp(join(parent, 'ghostsave-'))
  const folders = new Map()
  const versions = new Map()
  const files = []
  try {
    for (const { id, path, content, sha256 } of entries) {
      if (!Buffer.isBuffer(content) || digest(content) !== sha256) {
        throw new Error('Source content failed SHA-256 verification.')
      }
      const parts = outputParts(path, sha256)
      const filename = parts.pop()
      let folder = directory
      for (const part of parts) {
        const key = join(folder, part)
        if (!folders.has(key)) {
          folders.set(key, await claim(versions, folder, part, dir => mkdir(dir, { mode: 0o700 })))
        }
        folder = folders.get(key)
      }
      const file = await claim(versions, folder, filename, target =>
        writeFile(target, content, { flag: 'wx', mode: 0o600 }))
      if (digest(await readFile(file)) !== sha256) throw new Error('Export failed SHA-256 verification.')
      files.push({ id, path: file, sha256 })
    }
    return { directory, files }
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}
