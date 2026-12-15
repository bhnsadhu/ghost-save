import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, writeFile, symlink } from 'node:fs/promises'
import { allowedPath, readable, readCurrent, MAX_BYTES } from '../src/policy.js'

test('rejects unsafe or sensitive names and likely secrets in anonymous blobs', () => {
  for (const path of ['../foo', 'src/.env.local', '/var/tmp', 'x/.git/config', 'id_rsa', 'src/key.pem', 'a\\b', 'to/./path', '.npmrc']) {
    assert.equal(allowedPath(path), false, path)
  }
  assert(allowedPath(null))
  assert(allowedPath('src/components/Café.jsx'))
  for (const value of ['SECRET=foo', 'const apiKey = "very_private"', '-----BEGIN PRIVATE KEY-----', 'data\0', [0xff]]) {
    assert.equal(readable(Buffer.from(value)), false)
  }
  assert(!readable(Buffer.alloc(MAX_BYTES + 1, 'a')))
  assert(readable(Buffer.from('const π = Math.PI\n')))
})

test('never reads through symlinks or compares non-text data', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ghost-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'a'), 'text')
  await writeFile(join(root, 'b'), '\0')
  await symlink(root, join(root, 's'), 'dir')
  assert.equal((await readCurrent(root, 's/a')).state, 'excluded')
  assert.equal((await readCurrent(root, 'a')).content.toString(), 'text')
  assert.equal((await readCurrent(root, 'b')).state, 'unavailable')
  assert.equal((await readCurrent(root, 'lost')).state, 'missing')
})
