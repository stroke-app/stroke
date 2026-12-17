import { describe, expect, it } from 'vitest'
import {
  rowPrimaryKey,
  samePrimaryKey,
  requireMatchingPrimaryKey,
  findStagedRowConflict,
  patchCommittedRows,
} from './staged-row-keys.js'

const columns = [{ name: 'id' }, { name: 'tenant' }, { name: 'name' }]
const pk = ['id', 'tenant']

describe('staged-row-keys', () => {
  it('extracts and compares composite and big-int primary keys', () => {
    const row = ['9007199254740993', 'acme', 'Alice']
    const key = rowPrimaryKey(row, columns, pk)
    expect(key).toEqual({ id: '9007199254740993', tenant: 'acme' })
    expect(samePrimaryKey(key, { id: '9007199254740993', tenant: 'acme' })).toBe(true)
    expect(samePrimaryKey(key, { id: '9007199254740992', tenant: 'acme' })).toBe(false)
    expect(rowPrimaryKey(undefined, columns, pk)).toBeNull()
  })

  it('rejects a staged row when another session inserts ahead of it and shifts positions', () => {
    // Originally row 0 was id=10, row 1 was id=20.
    const origKey0 = rowPrimaryKey([10, 'a', 'Old'], columns, pk)
    const origKey1 = rowPrimaryKey([20, 'a', 'DropMe'], columns, pk)

    // Another session inserts id=5 ahead of both, shifting them to indices 1 and 2.
    const refreshedRows = [
      [5, 'a', 'InsertedAhead'],
      [10, 'a', 'Old'],
      [20, 'a', 'DropMe'],
    ]

    expect(() =>
      requireMatchingPrimaryKey(refreshedRows[0], columns, pk, origKey0, 'Staged edit')
    ).toThrow(/shifted after a refresh/i)

    const conflict = findStagedRowConflict(
      refreshedRows,
      columns,
      pk,
      [{ rowIdx: 0, primaryKey: origKey0 }],
      [1],
      new Map([[1, origKey1]]),
    )
    expect(conflict).toMatch(/shifted after a refresh/i)
  })

  it('detects evicted rows as a conflict instead of silently falling through', () => {
    const origKey = rowPrimaryKey([10, 'a', 'Old'], columns, pk)
    const sparse = []
    sparse[5] = [99, 'a', 'Other']
    const conflict = findStagedRowConflict(
      sparse,
      columns,
      pk,
      [{ rowIdx: 0, primaryKey: origKey }],
      [],
      new Map(),
    )
    expect(conflict).toMatch(/no longer loaded/i)
  })

  it('patches only resident rows whose primary key still matches after a committed write', () => {
    const rows = [
      [10, 'a', 'Before'],
      undefined, // evicted while write was in flight
      [99, 'a', 'DifferentRecord'], // shifted/replaced
    ]
    const patched = patchCommittedRows(rows, columns, pk, [
      { rowIdx: 0, primaryKey: { id: 10, tenant: 'a' }, values: { name: 'After' } },
      { rowIdx: 1, primaryKey: { id: 20, tenant: 'a' }, values: { name: 'Evicted' } },
      { rowIdx: 2, primaryKey: { id: 30, tenant: 'a' }, values: { name: 'WrongRow' } },
    ])
    expect(patched).toBe(1)
    expect(rows[0]).toEqual([10, 'a', 'After'])
    expect(rows[1]).toBeUndefined()
    expect(rows[2]).toEqual([99, 'a', 'DifferentRecord'])
  })
})
