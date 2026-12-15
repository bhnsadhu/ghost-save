import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { scanEditor, scanSessions } from '../src/history.js'
import { MAX_BYTES } from '../src/policy.js'

const date = '2025-04-30T21:12:45.011Z'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ghost-history-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'Demo #1')
  const editor = join(root, 'History')
  const sessions = join(root, 'projects')
  const logs = join(sessions, project.replace(/[^a-zA-Z0-9]/g, '-'))
  await mkdir(project)
  await mkdir(editor)
  await mkdir(logs, { recursive: true })
  const file = join(project, 'src', 'café.ts')
  async function bucket(id, target, entries) {
    const dir = join(editor, id)
    await mkdir(dir)
    const resource = target.startsWith('file:') ? target : pathToFileURL(target).href
    await writeFile(join(dir, 'entries.json'), JSON.stringify({ version: 1, resource, entries }))
    return dir
  }
  async function log(rows, name = 'session.jsonl') {
    await writeFile(join(logs, name), rows.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n'))
  }
  const items = []
  const options = { project, emit: item => items.push(item) }
  return { root, project, editor, logs, sessions, bucket, log, file, items,
    readEditor: extra => scanEditor({ ...options, root: editor, ...extra }),
    readSessions: extra => scanSessions({ ...options, root: sessions, ...extra }) }
}

function request(id, file, content = 'saved\n', tool = 'Write') {
  const block = { type: 'tool_use', name: tool, id, input: { file_path: file, content } }
  return { type: 'assistant', timestamp: date, message: { role: 'assistant', content: [block] } }
}

function result(id, error = false) {
  const block = { type: 'tool_result', tool_use_id: id, is_error: error }
  return { type: 'user', message: { role: 'user', content: [block] } }
}

test('editor reads only matching local snapshots and preserves bytes and timestamps', async t => {
  const f = await fixture(t)
  const bucket = await f.bucket('-abc', f.file, [{ id: 'abc.ts', timestamp: Date.parse(date) }, { id: 'v2.ts' }])
  await writeFile(join(bucket, 'abc.ts'), 'á\r\n')
  await writeFile(join(bucket, 'v2.ts'), '')
  // Other buckets do not have payloads. Trying to read either would make this a partial scan.
  await f.bucket('neighbor', f.project + '-sibling/source.ts', [{ id: 'neighbor.ts' }])
  await f.bucket('remote', 'file://server/share/f.ts', [{ id: 'remote.ts' }])
  const report = await f.readEditor()
  assert.equal(report.status, 'done')
  assert.equal(report.skipped, 0)
  assert.deepEqual(f.items.map(x => [x.path, x.content.toString(), x.timestamp]), [
    ['src/café.ts', 'á\r\n', Date.parse(date)], ['src/café.ts', '', null],
  ])
  assert.ok(f.items.every(x => Buffer.isBuffer(x.content) && x.detail.includes('VS Code')))
})

test('editor ignores traversal, symlinks, oversized data and broken indexes without losing good entries', async t => {
  const f = await fixture(t)
  const bucket = await f.bucket('test', f.file,
    ['../outside', '..\\outside', 'entries.json', 'link', 'too-large', 'missing', 'ok'].map(id => ({ id })))
  const outside = join(f.editor, 'outside')
  await writeFile(outside, 'private')
  await symlink(outside, join(bucket, 'link'))
  await writeFile(join(bucket, 'too-large'), Buffer.alloc(MAX_BYTES + 1))
  await writeFile(join(bucket, 'ok'), 'fine')
  await symlink(bucket, join(f.editor, 'alias'), 'dir')
  const malformed = await f.bucket('broken', f.file, [])
  await writeFile(join(malformed, 'entries.json'), '{')
  const encoded = await f.bucket('traversal', pathToFileURL(f.project).href + '/sub/%2e%2e/edit', [{ id: 'escape' }])
  await writeFile(join(encoded, 'escape'), 'bad')
  const report = await f.readEditor()
  assert.equal(report.status, 'partial')
  assert.ok(report.skipped >= 8)
  assert.deepEqual(f.items.map(x => x.content.toString()), ['fine'])
})

test('sessions require a complete successful Write in the same project and transcript', async t => {
  const f = await fixture(t)
  const text = '🙂'.repeat(40_000)
  const valid = request('confirmed', f.file, text)
  valid.cwd = f.project
  await f.log([
    request('failed', f.file), result('failed', true),
    request('no-result', f.file), request('edit', f.file, 'fragment', 'Edit'), result('edit'),
    request('missing-flag', f.file), result('missing-flag', null),
    request('neighbor', f.project + '-extra/src/file'), result('neighbor'),
    request('traversal', f.project + '/src/../user'), result('traversal'),
    request('huge', f.file, 'x'.repeat(MAX_BYTES + 1)), result('huge'),
    '{"type":', valid, result('confirmed'),
  ])
  await f.log([result('no-result')], 'other.jsonl')
  await f.log([{ ...request('collision', f.file), cwd: f.project.replace('#', '-') }, result('collision')], 'collision.jsonl')
  await f.log([valid, result('confirmed')], 'ignored.json')
  const report = await f.readSessions()
  assert.equal(report.status, 'partial')
  assert.equal(f.items.length, 1)
  assert.equal(f.items[0].path, 'src/café.ts')
  assert.deepEqual(f.items[0].content, Buffer.from(text))
  assert.equal(f.items[0].timestamp, Date.parse(date))
  assert.match(f.items[0].detail, /confirmed/i)
})

test('sessions skip other projects, linked logs and linked parents in the destination', async t => {
  const f = await fixture(t)
  const rows = [request('w1', f.file), result('w1')]
  const sibling = join(f.sessions, 'different-project')
  await mkdir(sibling)
  await writeFile(join(sibling, 'log.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'))
  assert.equal((await f.readSessions()).status, 'done')
  assert.equal(f.items.length, 0)
  await symlink(join(sibling, 'log.jsonl'), join(f.logs, 'alias.jsonl'))
  assert.equal((await f.readSessions()).status, 'partial')
  assert.equal(f.items.length, 0)
  await symlink(f.editor, join(f.project, 'src'), 'dir')
  await f.log(rows)
  await f.readSessions()
  assert.equal(f.items.length, 0)
  const alias = join(f.root, 'linked-history')
  await symlink(f.sessions, alias, 'dir')
  assert.equal((await f.readSessions({ root: alias })).status, 'error')
})

test('structured write receipts confirm the exact content and target when no error flag was stored', async t => {
  const f = await fixture(t)
  const receipt = (id, filePath, content) => ({
    type: 'user', cwd: f.project, timestamp: date,
    message: { content: [{ type: 'tool_result', tool_use_id: id }] },
    toolUseResult: { type: 'create', filePath, content },
  })
  await f.log([
    request('wrong-text', f.file), receipt('wrong-text', f.file, 'different'),
    request('wrong-path', f.file), receipt('wrong-path', f.file + 'x', 'saved\n'),
    request('good', f.file), receipt('good', f.file, 'saved\n'),
  ])
  assert.equal((await f.readSessions()).skipped, 2)
  assert.deepEqual(f.items.map(item => item.content.toString()), ['saved\n'])
})

test('both readers report absent history, honor cancellation and stop at the first rejected emit', async t => {
  const f = await fixture(t)
  await f.log([request('a', f.file), result('a'), request('b', f.file), result('b')])
  const bucket = await f.bucket('abc', f.file, [{ id: 'one' }, { id: 'two' }])
  await writeFile(join(bucket, 'one'), 'one')
  await writeFile(join(bucket, 'two'), 'two')
  for (const read of [f.readEditor, f.readSessions]) {
    assert.equal((await read({ root: join(f.root, 'absent') })).status, 'missing')
    assert.equal((await read({ signal: AbortSignal.abort() })).status, 'partial')
    let count = 0
    const report = await read({ emit() { count++; return false } })
    assert.equal(report.status, 'partial')
    assert.equal(count, 1)
  }
  assert.equal(f.items.length, 0)
})
