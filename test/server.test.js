import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startServer } from '../src/server.js'

async function fixture(t, overrides = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ghost-server-')))
  const project = join(root, 'repo')
  const destination = join(root, 'exports')
  await mkdir(project)
  await mkdir(destination)
  const content = Buffer.from('function number() { return 9 }\n')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const entry = { id: 'abc', path: 'src/number.js', content, sha256 }
  const result = {
    project,
    list: () => ({ files: [{ id: entry.id, path: entry.path }] }),
    preview: id => id === entry.id ? { text: content.toString() } : undefined,
    get: id => id === entry.id ? entry : undefined,
    search: query => content.includes(query) ? [entry.id] : [],
  }
  const app = await startServer({ scan: Promise.resolve(result), destination, ...overrides })
  t.after(async () => {
    await app.close()
    await rm(root, { recursive: true, force: true })
  })
  const url = new URL(app.url)
  const headers = { Origin: url.origin, Authorization: 'Bearer ' + url.hash.slice(1), 'Content-Type': 'application/json' }
  const api = (data, extraHeaders) => fetch(url.origin + '/api', {
    method: 'POST', headers: { ...headers, ...extraHeaders },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  })
  // Send the exact host and raw path, without the URL normalization performed by fetch.
  const send = (path, options = {}, chunks = []) => new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path, ...options }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    for (const chunk of chunks) req.write(chunk)
    req.end()
  })
  return { app, url, headers, api, send, destination, result, entry }
}

test('serves only listed static assets on loopback with a private capability in the fragment', async t => {
  const { url, send } = await fixture(t)
  assert.equal(url.hostname, '127.0.0.1')
  assert.match(url.hash, /^#[a-f0-9]{64}$/)
  assert.equal(url.search, '')
  const asset = await fetch(url.origin + '/app/ghost.webp')
  assert.equal(asset.status, 200)
  assert.equal(asset.headers.get('content-type'), 'image/webp')
  assert.equal(asset.headers.get('cache-control'), 'no-store')
  assert.match(asset.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.match(asset.headers.get('content-security-policy'), /connect-src 'self'/)
  const html = await (await fetch(url.origin)).text()
  for (const [name, size] of [['logo', 192], ['favicon', 64]]) {
    const path = '/app/' + name + '.png'
    assert.ok(html.includes(path))
    const image = await fetch(url.origin + path)
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/png')
    const png = Buffer.from(await image.arrayBuffer())
    assert.equal(png.readUInt32BE(16), size)
    assert.equal(png.readUInt32BE(20), size)
  }
  assert.equal(asset.headers.get('access-control-allow-origin'), null)
  assert.ok((await asset.arrayBuffer()).byteLength > 0)
  for (const path of ['/app/../../src/server.js', '/app/%2e%2e/app/logo.png', '/robots.txt', '/app/app.js?query']) {
    assert.equal(await send(path), 404)
  }
  assert.equal(await send('/app/ghost.webp', { headers: { Host: 'other.test' } }), 403)
  assert.equal(await send('/api'), 405)
  assert.equal(await send('/api', { method: 'OPTIONS' }), 405)
})

test('requires exact origin, host, credentials and bounded JSON requests', async t => {
  const { api, headers, send } = await fixture(t)
  const list = { action: 'list' }
  for (const override of [{ Origin: '' }, { Origin: headers.Origin + '.other' },
    { Authorization: '' }, { Authorization: 'Bearer ' + 'a'.repeat(64) }]) {
    const res = await api(list, override)
    assert.equal(res.status, 403)
    assert.equal(res.headers.get('access-control-allow-origin'), null)
    assert.equal(res.headers.get('cache-control'), 'no-store')
  }
  assert.equal(await send('/api', { method: 'POST', headers: { ...headers, Host: 'localhost' } }, [JSON.stringify(list)]), 403)
  assert.equal((await api(list, { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await api(list, { 'Content-Type': 'application/json; charset=utf-8' })).status, 200)
  for (const data of ['{', 'null', [], { action: 'unknown' }, { action: 'preview', id: 1 }, { action: 'search', query: {} }]) {
    assert.equal((await api(data)).status, 400)
  }
  const large = 'x'.repeat(20 * 1024)
  assert.equal((await api({ action: 'search', query: large })).status, 413)
  assert.equal(await send('/api', { method: 'POST', headers }, ['{"action":"search","query":"', large, '"}']), 413)
})

test('pending list becomes metadata, with search and preview scoped to known IDs', async t => {
  const scan = Promise.withResolvers()
  const { api, result, entry } = await fixture(t, { scan: scan.promise })
  assert.deepEqual(await (await api({ action: 'list' })).json(), { pending: true })
  assert.equal((await api({ action: 'preview', id: entry.id })).status, 409)
  scan.resolve(result)
  assert.deepEqual(await (await api({ action: 'list' })).json(), result.list())
  assert.deepEqual(await (await api({ action: 'search', query: 'return 9' })).json(), { ids: [entry.id] })
  assert.deepEqual(await (await api({ action: 'search', query: 'no match' })).json(), { ids: [] })
  assert.equal((await api({ action: 'preview', id: 'missing' })).status, 404)
  assert.equal((await api({ action: 'export', id: 'missing' })).status, 409)
})

test('exports only the reviewed version to the server-chosen directory', async t => {
  const { api, result, entry, destination } = await fixture(t)
  const save = { action: 'export', id: entry.id }
  assert.equal((await api(save)).status, 409)
  assert.deepEqual(await (await api({ action: 'preview', id: entry.id })).json(), result.preview(entry.id))
  assert.equal((await api({ ...save, destination: result.project })).status, 400)
  assert.equal((await api({ ...save, path: 'bad' })).status, 400)
  assert.deepEqual(await readdir(destination), [])
  const res = await api(save)
  assert.equal(res.status, 200)
  const { directory, files } = await res.json()
  assert.equal(directory, join(destination, (await readdir(destination))[0]))
  assert.equal(files[0].path, join(directory, entry.path))
  assert.deepEqual(await readFile(files[0].path), entry.content)
  assert.deepEqual(await readdir(result.project), [])
})

test('scan and export errors expose no internal details', async t => {
  const scan = Promise.withResolvers()
  const failed = await fixture(t, { scan: scan.promise })
  scan.reject(new Error('private location'))
  const response = await failed.api({ action: 'list' })
  assert.equal(response.status, 500)
  assert.doesNotMatch((await response.json()).error, /private location/)
  const { api, entry } = await fixture(t)
  await api({ action: 'preview', id: entry.id })
  entry.sha256 = 'bad'
  const res = await api({ action: 'export', id: entry.id })
  assert.equal(res.status, 500)
  assert.doesNotMatch((await res.json()).error, /SHA|hash|Error:/)
})

test('idle expiration closes the listener and calls asynchronous cleanup exactly once', { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers()
  let calls = 0
  const { app, url } = await fixture(t, {
    idleMs: 40,
    async onClose() {
      calls++
      await new Promise(resolve => setImmediate(resolve))
      closed.resolve()
    },
  })
  await closed.promise
  await Promise.all([app.close(), app.close()])
  assert.equal(calls, 1)
  await assert.rejects(fetch(url.origin))
})
