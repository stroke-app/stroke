import { describe, expect, it, vi } from 'vitest'
import { selectAllRows, toggleSelection } from './row-selection.js'
import { readExportRows } from './table-export-rows.js'

function view() {
  return {
    rows: new Array(100_000),
    base: 300_000,
    selected: new Set([25, 7, 5]),
    bytesPerRow: 2_000_000,
    total: 1_000_000,
    current: () => true,
    read: vi.fn(async (limit, offset) => Array.from({ length: limit }, (_, i) => [offset + i])),
  }
}

describe('table export', () => {
  it('reads only selected spans with the displayed page offset', async () => {
    const v = view()
    expect(await readExportRows(v)).toEqual([[300005], [300007], [300025]])
    expect(v.read.mock.calls).toEqual([[3, 300005], [1, 300025]])
  })

  it('uses already loaded selected rows without a database round trip', async () => {
    const v = view()
    for (const i of v.selected) v.rows[i] = [i]
    expect(await readExportRows(v)).toEqual([[5], [7], [25]])
    expect(v.read).not.toHaveBeenCalled()
  })

  it('respects deselection and the end of the windowed page', async () => {
    const v = view()
    const selected = toggleSelection(selectAllRows(12), 2)
    const result = await readExportRows({ ...v, rows: new Array(12), selected })
    expect(result).toEqual([...selected].map(i => [v.base + i]))
    expect(v.read.mock.calls).toEqual([[10, v.base], [2, v.base + 10]])
  })

  it('exports the entire filtered table from zero without a selection', async () => {
    const v = view()
    v.selected.clear()
    v.total = 20
    const result = await readExportRows(v)
    expect(result).toHaveLength(20)
    expect(v.read.mock.calls).toEqual([[10, 0], [10, 10]])
  })

  it.each([true, false])('stops before mixing tables after a switch, selected=%s', async (withSelection) => {
    const v = view()
    if (!withSelection) v.selected.clear()
    v.current = () => v.read.mock.calls.length === 0
    await expect(readExportRows(v)).rejects.toThrow('table changed')
    expect(v.read).toHaveBeenCalledOnce()
  })

  it('refuses to omit a selected row after a short response', async () => {
    const v = view()
    v.read.mockResolvedValueOnce([[300005]])
    await expect(readExportRows(v)).rejects.toThrow('no longer available')
  })
})
