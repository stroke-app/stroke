import { expect, it } from 'vitest'
import { colAtX, colDrawnX, computeColumnGeometry, firstColumnIndex, resizeColAtX } from './canvas-table.js'

it('matches paint order and resize priority across pinned, narrow and scrolled columns', () => {
  const geom = computeColumnGeometry({
    columns: Array.from({ length: 80 }, (_, i) => ({ name: String(i), dataType: 'int' })),
    widthOf: name => 4 + (Number(name) * 37) % 93,
    isPinned: name => ['1', '5', '31'].includes(name),
    gutterWidth: 46,
  })
  const pinned = geom.cols.filter(col => col.pinned)
  const normal = geom.cols.filter(col => !col.pinned)
  const hitOrder = [...pinned].reverse().concat(normal)
  const resizeOrder = pinned.concat(normal)
  for (const scroll of [0, 47, 152, 1500, geom.totalWidth - 200]) {
    for (let x = 0; x < 256; x++) {
      const hit = hitOrder.find(col => {
        const left = colDrawnX(col, geom, scroll)
        return x >= left && x < left + col.w
      })
      const resize = resizeOrder.find(col => {
        const edge = colDrawnX(col, geom, scroll) + col.w
        return edge >= 0 && Math.abs(edge - x) <= 5
      })
      expect(colAtX(x, geom, scroll, 0)?.col).toBe(hit)
      expect(resizeColAtX(x, geom, scroll, 5, 0)).toBe(resize?.name ?? null)
    }
  }
})

it('locates a deep viewport without scanning the hidden columns', () => {
  let reads = 0
  const cols = Array.from({ length: 10000 }, (_, i) => ({
    get contentX() { reads++; return i * 100 }, w: 100,
  }))
  expect(firstColumnIndex(cols, 990000)).toBe(9900)
  expect(reads).toBeLessThanOrEqual(14)
  expect(firstColumnIndex(cols, 990000, true)).toBe(9899)
  expect(firstColumnIndex(cols, 1000000)).toBe(cols.length)
})
