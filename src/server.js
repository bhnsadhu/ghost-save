import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { exportCopies } from './export.js'

const MAX_BODY = 16 * 1024
const assets = new Map([
  ['/', ['app/index.html', 'text/html; charset=utf-8']],
  ['/app/', ['app/index.html', 'text/html; charset=utf-8']],
  ['/app/app.js', ['app/app.js', 'text/javascript; charset=utf-8']],
  ['/app/app.css', ['app/app.css', 'text/css; charset=utf-8']],
  ['/app/ghost.webp', ['app/ghost.webp', 'image/webp']],
  ['/app/scan.webp', ['app/scan.webp', 'image/webp']],
  ['/app/puzzled.webp', ['app/puzzled.webp', 'image/webp']],
  ['/app/logo.png', ['app/logo.png', 'image/png']],
  ['/app/favicon.png', ['app/favicon.png', 'image/png']],
])
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
}

function json(res, data, status = 200) {
  const body = JSON.stringify(data)
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}

function fail(res, status, error) {
  res.shouldKeepAlive = false
  json(res, { error }, status)
}

function header(req, name) {
  const values = req.headersDistinct[name]
  return values?.length === 1 ? values[0] : ''
}

function authorized(req, expected) {
  const actual = Buffer.from(header(req, 'authorization'))
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

async function readRequest(req) {
  if (Number(req.headers['content-length']) > MAX_BODY) throw new RangeError()
  const parts = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_BODY) throw new RangeError()
    parts.push(chunk)
  }
  const data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(parts)))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new TypeError()
  const { action, id, query } = data
  const keys = Object.keys(data).length
  if (action === 'list' && keys === 1) return data
  if (action === 'search' && keys === 2 && typeof query === 'string') return data
  if ((action === 'preview' || action === 'export') && keys === 2 &&
      typeof id === 'string' && id.length > 0 && id.length <= 256) return data
  throw new TypeError()
}

export async function startServer({ scan, destination, onClose, idleMs = 30 * 60 * 1000 }) {
  const token = randomBytes(32).toString('hex')
  const bearer = Buffer.from('Bearer ' + token)
  const reviewed = new Set()
  let host, origin, timer, closing, result
  let pending = true
  Promise.resolve(scan).then(value => {
    result = value
    pending = false
  }, () => { pending = false })

  function close() {
    if (!closing) {
      clearTimeout(timer)
      closing = new Promise(resolve => server.close(resolve)).then(() => onClose?.())
    }
    return closing
  }

  function resetIdleTimer() {
    if (closing) return
    clearTimeout(timer)
    timer = setTimeout(() => close().catch(() => {}), idleMs)
    timer.unref()
  }

  async function handle(req, res) {
    if (header(req, 'host') !== host) return fail(res, 403, 'Invalid local address.')
    if (req.method === 'GET' && assets.has(req.url)) {
      const [file, type] = assets.get(req.url)
      const data = await readFile(new URL('../public/' + file, import.meta.url))
      res.writeHead(200, { ...headers, 'Content-Type': type })
      return res.end(data)
    }
    if (req.url !== '/api') return fail(res, 404, 'Page not found.')
    if (req.method !== 'POST') return fail(res, 405, 'Send a POST request.')
    if (header(req, 'origin') !== origin || !authorized(req, bearer)) {
      return fail(res, 403, 'Open the original link from your terminal.')
    }
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(header(req, 'content-type'))) {
      return fail(res, 415, 'Send JSON data.')
    }
    let body
    try {
      body = await readRequest(req)
    } catch (error) {
      if (error instanceof RangeError) return fail(res, 413, 'Request is too large.')
      return fail(res, 400, 'Invalid request.')
    }
    resetIdleTimer()
    const { action, id, query } = body
    if (pending) {
      if (action === 'list') return json(res, { pending: true })
      return fail(res, 409, 'Wait for the scan to finish.')
    }
    if (!result) return fail(res, 500, 'The scan failed. Start a new scan from your terminal.')
    if (action === 'list') return json(res, result.list())
    if (action === 'search') return json(res, { ids: result.search(query) })
    if (action === 'preview') {
      const preview = result.preview(id)
      if (!preview) return fail(res, 404, 'Version not found.')
      json(res, preview)
      reviewed.add(id)
      return
    }
    if (!reviewed.has(id)) return fail(res, 409, 'Preview this version before exporting it.')
    const entry = result.get(id)
    if (!entry) return fail(res, 404, 'Version not found.')
    try {
      const saved = await exportCopies({ project: result.project, destination, entries: [entry] })
      json(res, saved)
    } catch {
      fail(res, 500, 'Could not export a copy. Choose a writable folder outside the project.')
    }
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) res.destroy()
      else fail(res, 500, 'Could not complete the request.')
    })
  })
  server.setTimeout(15_000)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      host = '127.0.0.1:' + server.address().port
      origin = 'http://' + host
      resolve()
    })
  })
  resetIdleTimer()
  return { url: origin + '/#' + token, close }
}
