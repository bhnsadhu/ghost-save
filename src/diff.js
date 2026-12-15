// Limit both divergent edits and matching work on repetitive files. If a search
// hits either budget, the caller still has the shared prefix and suffix.
const MAX_EDITS = 256
const MAX_COMPARISONS = 1_000_000

// Myers' shortest edit path. Each frontier entry keeps only the contiguous
// matches on its path, so the search never allocates a line-by-line matrix.
function matchingRuns(before, after, start, oldEnd, newEnd) {
  if (start === oldEnd || start === newEnd || Math.abs(oldEnd - newEnd) > MAX_EDITS) return []
  let frontier = [{ x: start, run: null }]
  let budget = MAX_COMPARISONS
  for (let distance = 1; distance <= MAX_EDITS; distance++) {
    const next = []
    for (let i = 0; i <= distance; i++) {
      const add = frontier[i]
      const remove = frontier[i - 1]
      const insert = !remove || (add && remove.x < add.x)
      let { x, run } = insert ? add : remove
      if (!insert) x++
      let y = x - (2 * i - distance)
      const from = x
      while (x < oldEnd && y < newEnd && before[x] === after[y]) {
        if (--budget < 0) return []
        x++
        y++
      }
      if (x > from) run = { x: from, y: y - (x - from), length: x - from, previous: run }
      if (x === oldEnd && y === newEnd) {
        const matches = []
        for (; run; run = run.previous) matches.push(run)
        return matches.reverse()
      }
      next.push({ x, run })
    }
    frontier = next
  }
  return []
}

// Keep a final empty row for a trailing LF. Joining the rows for either
// version with LF reconstructs the original, including CRLF and blank lines.
export function diffLines(current, recovered) {
  const before = current === '' ? [] : current.split('\n')
  const after = recovered === '' ? [] : recovered.split('\n')
  let start = 0
  let oldEnd = before.length
  let newEnd = after.length
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--
    newEnd--
  }

  const runs = matchingRuns(before, after, start, oldEnd, newEnd)
  runs.unshift({ x: 0, y: 0, length: start })
  runs.push({ x: oldEnd, y: newEnd, length: before.length - oldEnd })
  const rows = []
  let old = 0
  let fresh = 0
  for (const { x, y, length } of runs) {
    while (old < x) rows.push({ kind: 'remove', text: before[old], oldLine: ++old, newLine: null })
    while (fresh < y) rows.push({ kind: 'add', text: after[fresh], oldLine: null, newLine: ++fresh })
    while (old < x + length) {
      rows.push({ kind: 'equal', text: before[old], oldLine: ++old, newLine: ++fresh })
    }
  }
  return rows
}
