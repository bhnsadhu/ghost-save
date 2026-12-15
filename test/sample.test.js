import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createDemo } from '../src/demo.js'
import { scanProject } from '../src/scan.js'

const response = value => JSON.parse(JSON.stringify(value))

test('public sample reproduces a fresh local scan with identical download bytes', async t => {
  const fixture = await createDemo()
  t.after(fixture.cleanup)
  const scan = await scanProject({ ...fixture, sessions: true })
  const { previews, ...sample } = JSON.parse(await readFile(new URL('../public/app/sample.json', import.meta.url)))
  assert.deepEqual(sample, response(scan.list()))
  for (const { id } of sample.entries) {
    assert.deepEqual(previews[id], response(scan.preview(id)))
    const download = previews[id].rows.filter(row => row.kind !== 'remove').map(row => row.text).join('\n')
    assert.deepEqual(Buffer.from(download), scan.get(id).content)
  }
})
