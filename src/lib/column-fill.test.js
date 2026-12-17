import { expect, it, vi } from 'vitest'
import { fillColumn } from './column-fill.js'
import { selectAllRows, toggleSelection } from './row-selection.js'

it('preserves unrelated edits, unstages restored values and skips previews and excluded rows', () => {
  const rows = [[1], [2], [3], [{ __strokeOversize: true }], [5]]
  const pending = new Map([
    ['0:0', { rowIdx: 0, colIdx: 0, value: null, original: 1 }],
    ['1:1', { rowIdx: 1, colIdx: 1, value: 42, original: 9 }],
  ])
  const result = fillColumn(rows, toggleSelection(selectAllRows(5), 2), pending, 0, 1)
  expect(result.count).toBe(3)
  expect([...result.edits.keys()]).toEqual(['1:1', '1:0', '4:0'])
  expect(result.edits.get('1:0')).toEqual({ rowIdx: 1, colIdx: 0, original: 2, value: 1 })
  expect(result.undo[0].oldValue).toBeNull()
  expect(pending.size).toBe(2)
  expect(pending.has('0:0')).toBe(true)
})

it('keeps the most recent 50 changes in undo order', () => {
  const rows = Array.from({ length: 153 }, (_, i) => [i])
  const result = fillColumn(rows, selectAllRows(153), new Map(), 0, 152)
  expect(result.count).toBe(152)
  expect(result.edits.size).toBe(152)
  expect(result.undo.map(e => e.rowIdx)).toEqual(Array.from({ length: 50 }, (_, i) => i + 102))
})

it('rejects unloaded targets before any document write', () => {
  const commit = vi.fn()
  const rows = new Array(1_000_000)
  rows[0] = [1]
  expect(fillColumn(rows, selectAllRows(rows.length), new Map(), 0, 3, commit)).toBeNull()
  expect(commit).not.toHaveBeenCalled()
})

it('preserves document callbacks in row order and skips unchanged values', () => {
  const commit = vi.fn()
  const pending = new Map()
  const result = fillColumn([[0], [1], [2]], new Set([2, 0, 1]), pending, 0, 1, commit)
  expect(commit.mock.calls).toEqual([[{ rowIdx: 0, colIdx: 0, value: 1 }], [{ rowIdx: 2, colIdx: 0, value: 1 }]])
  expect(result.edits).toBe(pending)
  expect(result.count).toBe(2)
})

it('checks row-specific edit restrictions before committing any document', () => {
  const commit = vi.fn()
  const blocked = row => row === 1 ? 'Nested value' : null
  expect(() => fillColumn([[1], [{}]], selectAllRows(2), new Map(), 0, 3, commit, blocked)).toThrow('Nested value')
  expect(commit).not.toHaveBeenCalled()
})
