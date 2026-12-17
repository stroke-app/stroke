// Run with node --expose-gc scripts/bench-grid-windows.mjs
// Local JS operations only. Excludes database, IPC, Svelte and painting time.
import { windowRows, patchChangedRows } from '../src/lib/row-window.js'
import { computeColumnGeometry, colDrawnX, resizeColumns } from '../src/lib/canvas-table.js'

const count = 5_000_000
const columns = [{ name: 'id' }, { name: 'value' }]
const updates = new Map([[50, { value: 'edited' }]])
const probe = Array.from({ length: 100 }, (_, i) => [i, 'value'])
const seed = rows => {
  for (let i = 0; i < probe.length; i++) rows[i] = probe[i]
  return rows
}
const before = seed(new Array(count))
const after = seed(windowRows(count))
const geom = computeColumnGeometry({
  columns: Array.from({ length: 10_000 }, (_, i) => ({ name: String(i) })),
  widthOf: () => 100, isPinned: name => name === '0', gutterWidth: 48,
})
const scroll = geom.totalWidth - 1440
let sink
function median(run, times) {
  const samples = []
  for (let n = 0; n < 12; n++) {
    global.gc?.()
    const start = performance.now()
    for (let i = 0; i < times; i++) sink = run()
    if (n >= 3) samples.push((performance.now() - start) / times)
  }
  return samples.sort((a, b) => a - b)[4]
}
function compare(name, oldFn, newFn, oldRuns = 1, newRuns = 1000) {
  const oldMs = median(oldFn, oldRuns)
  const newMs = median(newFn, newRuns)
  console.log(name, oldMs.toFixed(5), '→', newMs.toFixed(5), 'ms')
}
compare('Allocate and seed 100 of 5M rows', () => seed(new Array(count)), () => seed(windowRows(count)))
for (let i = probe.length; i < 10_000; i++) before[i] = after[i] = [i, 'value']
compare('Apply one staged update among 10k loaded rows', () => before.map((row, i) => {
  const values = updates.get(i)
  return values ? columns.map((c, j) => c.name in values ? values[c.name] : row[j]) : row
}), () => {
  patchChangedRows(after, columns, updates)
  return after
})
compare('Find resize handles in 10k columns', () => {
  const visible = []
  for (const col of geom.cols) {
    const x = colDrawnX(col, geom, scroll) + col.w
    if ((!col.pinned && x < geom.frozenWidth - 6) || x > 1446) continue
    visible.push(col)
  }
  return visible
}, () => resizeColumns(geom, scroll, 1440), 100)
if (!sink.length) throw new Error('Expected visible handles')
