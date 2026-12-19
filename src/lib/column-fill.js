import { valuesEqual } from './cell-format.js'
import { oversizeCellInfo } from './cell-value.js'
import { inDisplayOrder, rowsAreLoaded } from './row-selection.js'

/** @typedef {import('./stores/pending-table-edits.js').StagedEdit} StagedEdit */

/** @param {number} rowIdx @param {number} colIdx */
export const editKey = (rowIdx, colIdx) => `${rowIdx}:${colIdx}`

/** @param {Map<string, StagedEdit>} edits @param {StagedEdit} edit */
export function setStagedValue(edits, edit) {
  const key = editKey(edit.rowIdx, edit.colIdx)
  if (valuesEqual(edit.value, edit.original)) edits.delete(key)
  else edits.set(key, edit)
}

/** Copy the pending map once per fill. Keep only the last 50 undo records.
 * Validate the whole selection before any immediate document writes.
 * @param {unknown[][]} rows
 * @param {import('./row-selection.js').RowSelection} selected
 * @param {Map<string, StagedEdit>} pending
 * @param {number} colIdx @param {unknown} value
 * @param {null | ((edit: {rowIdx: number, colIdx: number, value: unknown}) => void)} [commit]
 * @param {null | ((row: number, column: number) => string | null)} [blocked]
 * @param {null | ((row: number) => Record<string, unknown> | null)} [primaryKeyFor]
 */
export function fillColumn(rows, selected, pending, colIdx, value, commit = null, blocked = null, primaryKeyFor = null) {
  const targets = inDisplayOrder(selected)
  if (!rowsAreLoaded(rows, targets)) return null
  if (blocked) {
    for (const row of targets) {
      const reason = blocked(row, colIdx)
      if (reason) throw new Error(reason)
    }
  }
  let edits = pending
  const undo = []
  let count = 0
  for (const rowIdx of targets) {
    const original = rows[rowIdx][colIdx]
    if (oversizeCellInfo(original)) continue
    const prior = pending.get(editKey(rowIdx, colIdx))
    const oldValue = prior ? prior.value : original
    if (valuesEqual(oldValue, value)) continue
    if (commit) {
      if (!valuesEqual(value, original)) commit({ rowIdx, colIdx, value })
    } else {
      if (edits === pending) edits = new Map(pending)
      const primaryKey = prior?.primaryKey ?? primaryKeyFor?.(rowIdx) ?? null
      const nextEdit = primaryKey ? { rowIdx, colIdx, value, original, primaryKey } : { rowIdx, colIdx, value, original }
      setStagedValue(edits, nextEdit)
    }
    undo[count++ % 50] = { rowIdx, colIdx, oldValue, newValue: value }
  }
  const start = count % 50
  return { edits, count, undo: count > 50 ? undo.slice(start).concat(undo.slice(0, start)) : undo }
}
