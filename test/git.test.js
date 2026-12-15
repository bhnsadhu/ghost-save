import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { scanGit } from '../src/git.js'
import { MAX_BYTES } from '../src/policy.js'

function fixture(t) {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'ghost-git-')))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_AUTHOR_DATE: '2023-11-14T22:13:20Z', GIT_COMMITTER_DATE: '2023-11-14T22:13:20Z',
  }
  const git = (...args) => execFileSync('git', args, { cwd: project, env, encoding: 'utf8' }).trim()
  const write = (name, data) => writeFileSync(join(project, name), data)
  git('init', '--quiet', '--template=')
  async function scan() {
    const drafts = []
    const result = await scanGit({ project, emit: draft => drafts.push(draft) })
    assert.equal(result.status, 'done', result.message)
    return { drafts, result }
  }
  return { project, git, write, scan }
}

test('an unborn repository retains a replaced staged blob with no invented name or date', async t => {
  const { project, git, write, scan } = fixture(t)
  write('draft.txt', 'lost\n')
  git('add', 'draft.txt')
  const objectId = git('rev-parse', ':draft.txt')
  write('draft.txt', 'staged\n')
  git('add', 'draft.txt')
  write('draft.txt', 'current\n')
  const index = readFileSync(join(project, '.git', 'index'))
  const { drafts } = await scan()
  assert.equal(drafts.length, 2)
  const lost = drafts.find(item => item.objectId === objectId)
  assert.deepEqual(lost.content, Buffer.from('lost\n'))
  assert.equal(lost.path, null)
  assert.equal(lost.timestamp, null)
  assert.equal(drafts.find(item => item.path === 'draft.txt').content.toString(), 'staged\n')
  assert.deepEqual(readFileSync(join(project, '.git', 'index')), index)
  assert.equal(readFileSync(join(project, 'draft.txt'), 'utf8'), 'current\n')
  assert.equal(existsSync(join(project, '.git', 'lost-found')), false)
})

test('reset commits recover the changed file, exact name and commit time without reachable history', async t => {
  const { project, git, write, scan } = fixture(t)
  mkdirSync(join(project, 'nested'))
  const name = process.platform === 'win32' ? 'nested/file λ.txt' : 'nested/tab\tand newline\nλ.txt'
  write('base', 'normal history')
  git('add', '.')
  git('commit', '-qm', 'base')
  write(name, 'lost content')
  git('add', '.')
  git('commit', '-qm', 'draft')
  const commit = git('rev-parse', 'HEAD')
  git('reset', '--hard', 'HEAD~1')
  const { drafts } = await scan()
  assert.equal(drafts.length, 1)
  assert.equal(drafts[0].path, name)
  assert.equal(drafts[0].timestamp, 1700000000000)
  assert.ok(drafts[0].detail.includes(commit.slice(0, 10)))
  assert.equal(drafts[0].content.toString(), 'lost content')
})

test('nested written trees preserve paths even without commits', async t => {
  const { project, git, write, scan } = fixture(t)
  mkdirSync(join(project, 'src'))
  write('src/old.js', 'lost content')
  git('add', '.')
  git('write-tree')
  write('src/old.js', 'second version')
  git('add', '.')
  const { drafts } = await scan()
  const old = drafts.find(item => item.content.toString() === 'lost content')
  assert.equal(old.path, 'src/old.js')
  assert.equal(old.timestamp, null)
})

test('stashes include worktree, index and untracked deltas only once', async t => {
  const { git, write, scan } = fixture(t)
  write('draft', 'initial')
  write('unchanged', 'ignore this')
  git('add', '.')
  git('commit', '-qm', 'base')
  write('draft', 'staged')
  git('add', '.')
  write('draft', 'unstaged')
  write('new draft', 'untracked')
  git('stash', 'push', '-qu')
  write('draft', 'second stash')
  git('stash', 'push', '-q')
  const { drafts } = await scan()
  assert.deepEqual(drafts.map(item => item.content.toString()).sort(), ['second stash', 'staged', 'unstaged', 'untracked'])
  assert.ok(drafts.every(item => item.detail.startsWith('Stash') && item.timestamp === 1700000000000))
  assert.equal(drafts.find(item => item.path === 'new draft').content.toString(), 'untracked')
})

test('large blobs are skipped and repository hooks or external diffs do not run', async t => {
  const { project, git, write, scan } = fixture(t)
  write('file', Buffer.alloc(MAX_BYTES + 1, 65))
  git('add', 'file')
  write('file', 'ok')
  git('add', 'file')
  git('config', 'core.fsmonitor', 'touch hook-ran')
  git('config', 'diff.external', 'touch external-ran')
  const { result, drafts } = await scan()
  assert.equal(result.skipped, 1)
  assert.equal(drafts.length, 1)
  assert.equal(existsSync(join(project, 'hook-ran')), false)
  assert.equal(existsSync(join(project, 'external-ran')), false)
})

test('respect project scope, halt on explicit limit and propagate cancellation', async t => {
  const { project, git, write } = fixture(t)
  const nested = join(project, 'nested')
  mkdirSync(nested)
  write('a', 'one')
  write('b', 'two')
  git('add', '.')
  const nestedResult = await scanGit({ project: nested, emit: assert.fail })
  assert.equal(nestedResult.status, 'missing')
  let count = 0
  const result = await scanGit({ project, emit() { count++; return false } })
  assert.equal(result.status, 'partial')
  assert.equal(count, 1)
  await assert.rejects(scanGit({ project, signal: AbortSignal.abort(), emit: assert.fail }), { name: 'AbortError' })
})

test('a Git alternate cannot contribute unrelated dangling objects', async t => {
  const first = fixture(t)
  const second = fixture(t)
  first.write('draft', 'private to first project')
  first.git('hash-object', '-w', 'draft')
  mkdirSync(join(second.project, '.git', 'objects', 'info'), { recursive: true })
  second.write('.git/objects/info/alternates', join(first.project, '.git', 'objects') + '\n')
  const result = await scanGit({ project: second.project, emit: assert.fail })
  assert.equal(result.status, 'partial')
  assert.match(result.message, /shared Git object store/)
})

test('do not follow a linked .git directory', { skip: process.platform === 'win32' }, async t => {
  const { project, git, write } = fixture(t)
  write('draft', 'private to outer project')
  git('hash-object', '-w', 'draft')
  const nested = join(project, 'nested')
  mkdirSync(nested)
  symlinkSync(join(project, '.git'), join(nested, '.git'))
  const result = await scanGit({ project: nested, emit: assert.fail })
  assert.equal(result.status, 'error')
})
