import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const invoice = 'src/invoice.js'

const draft = `export function calculateTotal(items, discount = 0) {
  const subtotal = items.reduce(
    (sum, item) => sum + item.price * item.quantity, 0
  )
  return Math.max(0, subtotal - discount)
}
`

const original = `export function calculateTotal(items, discount = 0) {
  const subtotal = items.reduce(
    (sum, item) => sum + item.price * item.quantity, 0
  )
  const savings = Math.min(subtotal, Math.max(0, discount))
  const balance = subtotal - savings

  // Free shipping on orders of $75 or more, after discounts.
  const shipping = balance >= 7500 || !items.length ? 0 : 595

  return balance + shipping
}
`

const current = `export function calculateTotal(items) {
  return items.reduce(
    (sum, item) => sum + item.price * item.quantity, 0
  )
}
`

const cart = `export function updateQuantity(items, sku, quantity) {
  if (quantity <= 0) return items.filter(item => item.sku !== sku)
  return items.map(item =>
    item.sku === sku ? { ...item, quantity } : item
  )
}
`

const receipt = `const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
})

export function formatReceipt(total) {
  return 'Total paid: ' + dollars.format(total / 100)
}
`

async function buildRepository(project) {
  // The demo must never inherit an index, object store, template or hook
  // from the shell or the repository the user launched it from.
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: project,
    GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
  }
  const git = (...args) => run('git', ['-c', 'core.hooksPath=' + devNull, ...args],
    { cwd: project, env, timeout: 15_000 })
  await mkdir(join(project, 'src'), { recursive: true })
  await git('init', '--quiet', '--template=')
  const negative = join(project, 'src/discount.js')
  await writeFile(negative, 'export const launchDiscount = 1500\n')
  await writeFile(join(project, invoice), original)
  await git('add', '--', invoice)
  await writeFile(join(project, invoice), current)
  await git('add', '--', invoice)
  await rm(negative)
}

async function saveEditorHistory(project, root, path, versions) {
  const bucket = join(root, path.split('/').at(-1))
  await mkdir(bucket, { recursive: true })
  const entries = []
  for (const [id, time, text] of versions) {
    await writeFile(join(bucket, id), text)
    entries.push({ id, timestamp: Date.parse(time) })
  }
  const resource = pathToFileURL(join(project, path)).href
  await writeFile(join(bucket, 'entries.json'), JSON.stringify({ version: 1, resource, entries }))
}

async function saveSession(project, root) {
  const folder = join(root, project.replace(/[^a-zA-Z0-9]/g, '-'))
  await mkdir(folder, { recursive: true })
  const filePath = join(project, 'src/receipt.js')
  const write = { type: 'tool_use', name: 'Write', id: 'w1', input: { file_path: filePath, content: receipt } }
  const result = { type: 'tool_result', tool_use_id: 'w1', is_error: false }
  const records = [
    { type: 'assistant', cwd: project, timestamp: '2026-12-14T15:21:00Z',
      message: { role: 'assistant', content: [write] } },
    { type: 'user', cwd: project, timestamp: '2026-12-14T15:21:01Z',
      message: { role: 'user', content: [result] },
      toolUseResult: { type: 'create', filePath, content: receipt } },
  ]
  await writeFile(join(folder, 'store.jsonl'), records.map(row => JSON.stringify(row)).join('\n') + '\n')
}

export async function createDemo() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ghostsave-demo-'))
  const cleanup = () => rm(root, { recursive: true, force: true })
  const project = join(root, 'corner-store')
  const editorRoot = join(root, 'History')
  const sessionsRoot = join(root, 'projects')
  try {
    await buildRepository(project)
    await saveEditorHistory(project, editorRoot, invoice, [
      ['Ij18.js', '2026-12-14T15:10:00Z', draft],
      ['Kp42.js', '2026-12-14T15:48:00Z', original],
    ])
    await saveEditorHistory(project, editorRoot, 'src/cart.js', [
      ['Ts39.js', '2026-12-14T15:32:00Z', cart],
    ])
    await saveSession(project, sessionsRoot)
    return { project, editorRoot, sessionsRoot, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}
