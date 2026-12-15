import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { devNull } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createDemo } from '../src/demo.js'
import { scanGit } from '../src/git.js'
import { scanEditor, scanSessions } from '../src/history.js'

async function collect(read, options) {
  const found = []
  const report = await read({ ...options, emit: item => found.push(item) })
  assert.equal(report.status, 'done', report.message)
  assert.equal(report.skipped, 0)
  return found
}

test('demo recovers a real dangling blob, two invoice versions and two deleted files', async t => {
  const { project, editorRoot, sessionsRoot, cleanup } = await createDemo()
  t.after(cleanup)
  const git = args => promisify(execFile)('git', args, {
    cwd: project, env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1',
    },
  })
  assert.equal((await git(['rev-list', '--all', '--count'])).stdout.trim(), '0')
  assert.equal((await git(['ls-files'])).stdout.trim(), 'src/invoice.js')
  assert.deepEqual(await readdir(join(project, 'src')), ['invoice.js'])
  const current = await readFile(join(project, 'src/invoice.js'))
  const objects = await collect(scanGit, { project })
  const editor = await collect(scanEditor, { project, root: editorRoot })
  const sessions = await collect(scanSessions, { project, root: sessionsRoot })
  const invoices = editor.filter(item => item.path === 'src/invoice.js')
  assert.equal(invoices.length, 2)
  assert.ok(invoices[0].timestamp < invoices[1].timestamp)
  assert.equal(invoices[1].timestamp, Date.parse('2026-12-14T15:48:00Z'))
  assert.notDeepEqual(invoices[0].content, invoices[1].content)
  assert.equal(objects.length, 2)
  assert.deepEqual(objects.find(item => item.path === 'src/invoice.js').content, current)
  const lost = objects.find(item => item.path === null)
  assert.deepEqual(lost.content, invoices[1].content)
  assert.notDeepEqual(lost.content, current)
  assert.match(lost.content.toString(), /function calculateTotal.*discount.*shipping/s)
  assert.doesNotMatch(current.toString(), /shipping|discount/)
  assert.equal(editor.filter(item => item.path === 'src/cart.js').length, 1)
  assert.deepEqual(sessions.map(item => item.path), ['src/receipt.js'])
  const recovered = [...objects, ...editor, ...sessions].filter(item => !item.content.equals(current))
  assert.equal(recovered.length, 5)
  for (const item of recovered) {
    assert.notEqual(item.path, 'src/discount.js')
    assert.doesNotMatch(item.content.toString(), /launchDiscount/)
  }
})

test('demo cleanup removes only its own disposable repository and history folders', async t => {
  const a = await createDemo()
  t.after(a.cleanup)
  const b = await createDemo()
  t.after(b.cleanup)
  assert.notEqual(a.project, b.project)
  await a.cleanup()
  for (const key of ['project', 'editorRoot', 'sessionsRoot']) {
    await assert.rejects(stat(a[key]), { code: 'ENOENT' })
    assert.ok((await stat(b[key])).isDirectory())
  }
})
