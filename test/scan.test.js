import test from 'node:test'
import assert from 'node:assert/strict'
import { scanProject } from '../src/scan.js'
import { createDemo } from '../src/demo.js'

test('isolated demo searches content, compares against disk, keeps opt-in session history separate', async t => {
  const demo = await createDemo()
  t.after(demo.cleanup)
  const scan = await scanProject(demo)
  assert.equal(scan.list().entries.length, 4)
  assert.equal(scan.list().unchanged, 1)
  assert.equal(scan.search('SHIPPING').length, 2)
  assert.equal(scan.search('formatReceipt').length, 0)
  assert.equal(scan.search('launchDiscount').length, 0)
  assert.equal(scan.list().entries[0].path, 'src/invoice.js')
  assert.equal(scan.preview('1').state, 'changed')
  assert(scan.preview('1').rows.some(row => row.kind === 'add' && row.text.includes('shipping')))
  assert.equal(scan.preview('invalid'), undefined)
  assert.equal(scan.get('invalid'), undefined)
  assert(!JSON.stringify(scan.list()).includes('calculateTotal'))
  const full = await scanProject({ ...demo, sessions: true })
  assert.equal(full.list().entries.length, 5)
  assert.equal(full.search('formatReceipt').length, 1)
  assert.equal(full.get('5').path, null)
  assert.deepEqual(full.get('1').content, full.get('5').content)
})
