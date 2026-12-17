import { valuesEqual } from './cell-format.js'

/**
 * Extract the primary-key map for one loaded grid row, or null when the row is
 * unloaded or the table has no usable primary key.
 * @param {unknown[] | undefined} row
 * @param {Array<{ name: string }>} columns
 * @param {string[]} primaryKey
 * @returns {Record<string, unknown> | null}
 */
export function rowPrimaryKey(row, columns, primaryKey) {
  if (!row || !Array.isArray(primaryKey) || primaryKey.length === 0) return null
  /** @type {Record<string, unknown>} */
  const pk = {}
  for (const key of primaryKey) {
    const idx = columns.findIndex((c) => c.name === key)
    if (idx < 0) return null
    pk[key] = row[idx]
  }
  return pk
}

/**
 * Exact equality for two primary-key maps.
 * @param {Record<string, unknown> | null | undefined} a
 * @param {Record<string, unknown> | null | undefined} b
 */
export function samePrimaryKey(a, b) {
  if (!a || !b) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length || ka.length === 0) return false
  for (const k of ka) {
    if (!Object.hasOwn(b, k)) return false
    if (!valuesEqual(a[k], b[k])) return false
  }
  return true
}

/**
 * Verify that `row` at a staged position is still loaded and still carries the
 * primary key it had when the change was staged. Throws a clear conflict error
 * when the row was evicted or shifted after a refresh so writes can never land
 * on a different record.
 * @param {unknown[] | undefined} row
 * @param {Array<{ name: string }>} columns
 * @param {string[]} primaryKey
 * @param {Record<string, unknown> | null | undefined} expectedPk
 * @param {string} [label]
 * @returns {Record<string, unknown>}
 */
export function requireMatchingPrimaryKey(row, columns, primaryKey, expectedPk, label = 'A staged row') {
  const actual = rowPrimaryKey(row, columns, primaryKey)
  if (!actual) {
    throw new Error(`${label} is no longer loaded. Refresh and try again.`)
  }
  if (expectedPk && !samePrimaryKey(actual, expectedPk)) {
    throw new Error(`${label} shifted after a refresh and no longer matches its original row key. Reset and re-stage your changes.`)
  }
  return expectedPk ?? actual
}

/**
 * Check all staged edits and deletes against the current grid rows before
 * building review SQL or executing writes. Returns an error message on the
 * first evicted or shifted row, or null when every staged row still matches.
 * @param {Array<unknown[] | undefined>} rows
 * @param {Array<{ name: string }>} columns
 * @param {string[]} primaryKey
 * @param {Iterable<{ rowIdx: number, primaryKey?: Record<string, unknown> | null }>} edits
 * @param {Iterable<number>} deletes
 * @param {Map<number, Record<string, unknown>> | null | undefined} deleteKeys
 * @returns {string | null}
 */
export function findStagedRowConflict(rows, columns, primaryKey, edits, deletes, deleteKeys) {
  if (!primaryKey.length) return null
  const deleteSet = new Set(deletes)
  for (const edit of edits) {
    if (deleteSet.has(edit.rowIdx)) continue
    if (!edit.primaryKey) continue
    try {
      requireMatchingPrimaryKey(rows[edit.rowIdx], columns, primaryKey, edit.primaryKey, 'A staged edit')
    } catch (e) {
      return String(/** @type {any} */ (e)?.message ?? e)
    }
  }
  for (const rowIdx of deleteSet) {
    const expected = deleteKeys?.get(rowIdx)
    if (!expected) continue
    try {
      requireMatchingPrimaryKey(rows[rowIdx], columns, primaryKey, expected, 'A staged delete')
    } catch (e) {
      return String(/** @type {any} */ (e)?.message ?? e)
    }
  }
  return null
}

/**
 * Patch only rows that are still resident in `rows` AND still match their
 * committed primary key. Safe to call after an async write when a row may have
 * been evicted or replaced while the request was in flight.
 * @param {Array<unknown[] | undefined>} rows
 * @param {Array<{ name: string }>} columns
 * @param {string[]} primaryKey
 * @param {Array<{ rowIdx: number, primaryKey: Record<string, unknown>, values: Record<string, unknown> }>} applied
 * @returns {number} count of local rows patched
 */
export function patchCommittedRows(rows, columns, primaryKey, applied) {
  let patched = 0
  for (const item of applied) {
    const row = rows[item.rowIdx]
    if (!row) continue
    const actual = rowPrimaryKey(row, columns, primaryKey)
    if (!samePrimaryKey(actual, item.primaryKey)) continue
    rows[item.rowIdx] = columns.map((c, j) => (Object.hasOwn(item.values, c.name) ? item.values[c.name] : row[j]))
    patched++
  }
  return patched
}
