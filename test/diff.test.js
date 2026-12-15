import assert from 'node:assert/strict'
import test from 'node:test'
import { diffLines } from '../src/diff.js'

function verify(before, after) {
  const rows = diffLines(before, after)
  for (const [field, skip, expected] of [['oldLine', 'add', before], ['newLine', 'remove', after]]) {
    const lines = []
    for (const row of rows) {
      if (row.kind !== skip) lines.push(row.text)
      assert.equal(row[field], row.kind === skip ? null : lines.length)
    }
    assert.equal(lines.join('\n'), expected)
  }
  return rows
}

test('line diff emits a deletion before the replacement, with one-based numbers', () => {
  assert.deepEqual(diffLines('a\nold\nz', 'a\nnew\nz'), [
    { kind: 'equal', text: 'a', oldLine: 1, newLine: 1 },
    { kind: 'remove', text: 'old', oldLine: 2, newLine: null },
    { kind: 'add', text: 'new', oldLine: null, newLine: 2 },
    { kind: 'equal', text: 'z', oldLine: 3, newLine: 3 },
  ])
})

test('empty files, empty lines, CRLF, Unicode and trailing newlines round-trip', () => {
  assert.deepEqual(diffLines('', ''), [])
  assert.deepEqual(verify('a', 'a\n').at(-1), { kind: 'add', text: '', oldLine: null, newLine: 2 })
  for (const a of ['', '\n', 'a\n', '\na\n\nβ', 'a\r\nb\r\n', '🌱\nb\nβ']) {
    for (const b of ['', '\n', 'a', 'b\nβ\n', 'a\nb\n', 'a\nβ\nβ']) verify(a, b)
  }
})

test('repeated lines retain the longest shared subsequence', () => {
  const rows = verify('a\nb\na\nz\nc\nd', 'b\na\nc\nx\nd\ny')
  assert.deepEqual(rows.filter(row => row.kind === 'equal').map(row => row.text), ['b', 'a', 'c', 'd'])
})

test('distant edits in a long document keep the unchanged middle', () => {
  const middle = 'same\n'.repeat(30_000)
  const rows = verify('a\n' + middle + 'b', 'x\n' + middle + 'y')
  assert.equal(rows.filter(row => row.kind !== 'equal').length, 4)
})

test('very different inputs fall back without losing the shared edges', () => {
  const rows = verify('first\n' + 'old\n'.repeat(20_000) + 'last', 'first\n' + 'new\n'.repeat(20_000) + 'last')
  assert.equal(rows.length, 40_002)
  assert.equal(rows[0].kind, 'equal')
  assert.equal(rows.at(-1).kind, 'equal')
})
