import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { exportCopies } from '../src/export.js'

function entry(path, text = 'example', id = text) {
  const content = Buffer.from(text)
  const sha256 = createHash('sha256').update(content).digest('hex')
  return { id, path, content, sha256 }
}

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ghostsave-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const destination = join(root, 'project-exports')
  await mkdir(project)
  await mkdir(destination)
  return { project, destination, entries: [entry('foo.txt')] }
}

test('creates new private trees containing exact bytes and leaves the originals alone', async t => {
  const options = await setup(t)
  const bytes = Buffer.from([0xff, 0, 10, 13])
  options.entries = [entry('src/β.bin', bytes, 'one'), entry('src/app.js', '', 'two')]
  await writeFile(join(options.destination, 'existing'), 'keep')
  const [a, b] = await Promise.all([exportCopies(options), exportCopies(options)])
  assert.notEqual(a.directory, b.directory)
  assert.equal(dirname(a.directory), options.destination)
  assert.match(basename(a.directory), /^ghostsave-/)
  if (process.platform !== 'win32') assert.equal((await stat(a.directory)).mode & 0o777, 0o700)
  for (const [i, file] of a.files.entries()) {
    const { id, path, sha256, content } = options.entries[i]
    assert.deepEqual(file, { id, path: join(a.directory, path), sha256 })
    assert.deepEqual(await readFile(file.path), content)
    if (process.platform !== 'win32') assert.equal((await stat(file.path)).mode & 0o777, 0o600)
  }
  assert.equal(await readFile(join(options.destination, 'existing'), 'utf8'), 'keep')
  assert.deepEqual(await readdir(options.project), [])
})

test('file, folder, same-version and case-insensitive collisions never clobber one another', async t => {
  const options = await setup(t)
  options.entries = ['foo.md', 'foo.md', 'foo-2.md', 'FOO.md', 'foo.md/child', 'bar/file', 'bar']
    .map((path, i) => entry(path, String(i)))
  const { files } = await exportCopies(options)
  assert.equal(files.length, options.entries.length)
  for (const [i, file] of files.entries()) assert.equal(await readFile(file.path, 'utf8'), String(i))
})

test('untrusted paths and unknown names use content-derived filenames', async t => {
  const options = await setup(t)
  options.entries = [
    null, '', '.', '..', '../foo', 'a/../foo', 'a\\..\\foo', '/etc/passwd', 'C:\\temp\\foo',
    '\\\\server\\file', 'NUL.txt', 'abc\0.js', 'x'.repeat(300), '.git/config', 'foo\u202e.js',
  ].map((path, i) => entry(path, String(i)))
  const { directory, files } = await exportCopies(options)
  assert.equal(files.length, options.entries.length)
  for (const file of files) assert.equal(file.path, join(directory, 'recovered-' + file.sha256.slice(0, 12) + '.txt'))
})

test('forbids destinations in the project, known history paths and custom source trees', async t => {
  const options = await setup(t)
  const custom = join(options.destination, 'archive')
  options.protectedRoots = [custom, join(options.destination, 'missing')]
  for (const destination of [
    options.project, join(options.project, 'nested'), join(custom, 'history'),
    join(options.destination, 'Code/User/History/foo'), join(options.destination, '.claude/projects'),
  ]) {
    await mkdir(destination, { recursive: true })
    await assert.rejects(exportCopies({ ...options, destination }), /project|history/)
    assert.deepEqual(await readdir(destination), [])
  }
})

test('rejects symlink destinations and intermediate symlinks', async t => {
  const options = await setup(t)
  const alias = join(options.destination, 'link')
  await mkdir(join(options.project, 'nested'))
  await symlink(options.project, alias, 'junction')
  for (const destination of [alias, join(alias, 'nested')]) {
    await assert.rejects(exportCopies({ ...options, destination }), /symbolic links/)
  }
  assert.deepEqual(await readdir(join(options.project, 'nested')), [])
})

test('invalid content hashes leave no partial export and missing parents are not created', async t => {
  const options = await setup(t)
  options.entries.push({ ...entry('other'), sha256: '0'.repeat(64) })
  await assert.rejects(exportCopies(options), /verification/)
  await assert.rejects(exportCopies({ ...options, entries: [] }), /at least one/)
  await assert.rejects(exportCopies({ ...options, destination: join(options.destination, 'missing') }), { code: 'ENOENT' })
  assert.deepEqual(await readdir(options.destination), [])
})
