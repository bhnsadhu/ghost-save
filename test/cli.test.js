import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import manifest from '../package.json' with { type: 'json' }

const cli = fileURLToPath(new URL('../bin/ghost-save.js', import.meta.url))
const execute = promisify(execFile)

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ghost-cli-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(home, 'my project')
  const temp = join(root, 'temp')
  await mkdir(cwd, { recursive: true })
  await mkdir(temp)
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, TMPDIR: temp, TEMP: temp, TMP: temp,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  }
  const run = (...args) => execute(process.execPath, [cli, ...args], { cwd, env, timeout: 15_000 })
  return { home, cwd, env, temp, run }
}

test('help and version exit without starting a scan', async t => {
  const { run } = await fixture(t)
  assert.match((await run('--help')).stdout, /ghost-save demo/)
  assert.equal((await run('--version')).stdout.trim(), manifest.version)
})

test('demo JSON is metadata only, includes all sample sources and removes its fixtures', async t => {
  const { run, temp } = await fixture(t)
  const { stdout, stderr } = await run('demo', '--json')
  const report = JSON.parse(stdout)
  assert.equal(stderr, '')
  assert.equal(report.name, 'corner-store')
  assert.deepEqual(report.sources.map(row => row.source), ['git', 'editor', 'sessions'])
  assert.ok(report.entries.some(row => row.path === 'src/receipt.js'))
  assert.ok(report.entries.every(row => row.sha256 && !('content' in row) && !('current' in row)))
  assert.doesNotMatch(stdout, /calculateTotal|127\.0\.0\.1/)
  assert.deepEqual(await readdir(temp), [])
})

test('implicit and explicit scan commands accept a folder or default to cwd', async t => {
  const { run, cwd, env } = await fixture(t)
  await execute('git', ['init', '-q', '--template='], { cwd, env })
  await writeFile(join(cwd, 'saved.js'), 'export const sample = 7')
  await execute('git', ['add', 'saved.js'], { cwd, env })
  await writeFile(join(cwd, 'saved.js'), 'export const sample = 8')
  for (const args of [[], [cwd], ['scan'], ['scan', cwd]]) {
    const { stdout } = await run(...args, '--git-only', '--json')
    const report = JSON.parse(stdout)
    assert.deepEqual(report.sources.map(row => row.source), ['git'])
    assert.deepEqual(report.entries.map(row => row.path), ['saved.js'])
    assert.doesNotMatch(stdout, /export const sample/)
  }
})

test('reject broad, invalid or unsafe selections before scanning', async t => {
  const { home, cwd, run } = await fixture(t)
  const cases = [
    [parse(cwd).root], [home], ['missing'], [cli], [cwd, cwd], ['--unknown'], ['--sessions'],
    ['--output', cwd], ['--output', 'missing'], ['--output'], ['demo', cwd],
  ]
  if (process.platform !== 'win32') {
    const alias = join(home, 'alias')
    await symlink(home, alias)
    cases.push([alias])
  }
  for (const args of cases) {
    await assert.rejects(run('--git-only', '--json', ...args), error => {
      assert.equal(error.code, 1)
      assert.equal(error.stdout, '')
      assert.match(error.stderr, /^GhostSave/)
      return true
    })
  }
})

test('local demo serves a preview and exports an exact copy',
  { timeout: 20_000 }, async t => {
    const { home, cwd, env, temp } = await fixture(t)
    const output = join(home, 'custom exports')
    await mkdir(output)
    const child = spawn(process.execPath, [cli, 'demo', '--no-open', '--output', output], { cwd, env })
    const exited = once(child, 'close')
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL') })
    const lines = createInterface({ input: child.stdout })
    let url
    for await (const line of lines) {
      if (line.startsWith('http://127.0.0.1:')) {
        url = new URL(line)
        break
      }
    }
    assert.ok(url?.hash)
    async function api(data) {
      const res = await fetch(url.origin + '/api', {
        method: 'POST', body: JSON.stringify(data),
        headers: { origin: url.origin, authorization: 'Bearer ' + url.hash.slice(1), 'content-type': 'application/json' },
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    let list = await api({ action: 'list' })
    while (list.pending) {
      await new Promise(resolve => setTimeout(resolve, 20))
      list = await api({ action: 'list' })
    }
    const { id, sha256 } = list.entries.find(entry => entry.path === 'src/invoice.js' && entry.size === 399)
    await api({ action: 'preview', id })
    const saved = await api({ action: 'export', id })
    assert.equal(dirname(saved.directory), output)
    // Windows terminates the process directly when a parent sends a signal.
    if (process.platform === 'win32') {
      child.kill()
      await exited
    } else {
      child.kill('SIGINT')
      assert.deepEqual(await exited, [0, null])
      assert.deepEqual(await readdir(temp), [])
    }
    const bytes = await readFile(saved.files[0].path)
    assert.match(bytes.toString(), /calculateTotal/)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256)
  })
