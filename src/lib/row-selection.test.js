import { describe, it, expect } from 'vitest'
import { selectAllRows, toggleSelection, extendSelection, sortedIndices } from './row-selection.js'
import { remapRowIndexSet } from './table-row-indices.js'
import { cloneTableTabState, createTableTabState } from './studio-tabs.js'

describe('compact grid selections', () => {
  it('captures a fixed extent, including holes, without selecting later arrivals', () => {
    const all = selectAllRows(1_000_000)
    expect(all.size).toBe(1_000_000)
    expect(all.has(-1)).toBe(false)
    expect(all.has(999_999)).toBe(true)
    expect(all.has(1_000_000)).toBe(false)
    const tab = cloneTableTabState({ ...createTableTabState('public', 'users'), selected: all })
    expect(tab.selected).toBe(all)
    const next = toggleSelection(tab.selected, 45)
    expect(next.has(45)).toBe(false)
    expect(next.size).toBe(999_999)
    expect(all.has(45)).toBe(true)
    expect(selectAllRows(0).size).toBe(0)
  })

  it('joins explicit selections with shift ranges and remaps deleted rows', () => {
    const merged = extendSelection(new Set([8, 1, 2, 6]), 3, 5)
    expect(sortedIndices(merged)).toEqual([1, 2, 3, 4, 5, 6, 8])
    expect([...remapRowIndexSet(merged, [0, 1, 3, 6, 7])]).toEqual([0, 1, 2, 3])
    expect([...remapRowIndexSet(selectAllRows(2), [0, 1])]).toEqual([])
  })

  it('matches an explicit Set across repeated splits, merges and deletions', () => {
    let seed = 42
    const pick = () => (seed = (seed * 16807) % 2147483647) % 80
    let selection = selectAllRows(50)
    let expected = new Set([...selection])
    for (let i = 0; i < 500; i++) {
      const a = pick(), b = pick()
      if (i % 11 === 0) {
        const removed = [...new Set([a, b])].sort((x, y) => x - y)
        selection = remapRowIndexSet(selection, removed)
        expected = remapRowIndexSet(expected, removed)
      } else if (i % 7 === 0) {
        selection = extendSelection(selection, Math.min(a, b), Math.max(a, b))
        for (let k = Math.min(a, b); k <= Math.max(a, b); k++) expected.add(k)
      } else {
        selection = toggleSelection(selection, a)
        if (!expected.delete(a)) expected.add(a)
      }
      expect(selection.size).toBe(expected.size)
      expect(selection.has(a)).toBe(expected.has(a))
      expect([...selection]).toEqual(sortedIndices(expected))
    }
  })
})
