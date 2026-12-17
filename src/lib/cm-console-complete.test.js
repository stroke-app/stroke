import { describe, it, expect } from 'vitest'
import { EditorState } from '@codemirror/state'
import { CompletionContext } from '@codemirror/autocomplete'
import { consoleCompletionSource } from './cm-console-complete.js'
import { sqlCompletionSource } from './cm-sql-complete.js'
import { NOT_SQL, SQL_KW_SET } from './sql-complete-data.js'

/** @type {import('./sql-complete-data.js').SqlSchemaHints} */
const mongoHints = {
  tables: ['customers', 'orders', 'products'],
  columnsByTable: { customers: [{ name: 'name', type: 'string' }, { name: 'address.city', type: 'string' }, { name: 'age', type: 'int' }] },
}

/** Labels for `doc` with the caret at its end, or null for no list. */
async function labels(dialect, doc, { hints = mongoHints, explicit = false } = {}) {
  const src = consoleCompletionSource(() => hints, () => dialect)
  const r = await src(new CompletionContext(EditorState.create({ doc }), doc.length, explicit))
  return r ? r.options.map((o) => o.label) : null
}

describe('consoleCompletionSource', () => {
  it('completes mongosh: collections, methods, fields and operators', async () => {
    expect(await labels('mongodb', 'db.cu')).toContain('customers')
    expect(await labels('mongodb', 'db.')).toEqual(expect.arrayContaining(['customers', 'orders', 'products', 'getCollection(']))
    expect(await labels('mongodb', 'db.customers.f')).toEqual(expect.arrayContaining(['find(', 'findOne(']))
    expect(await labels('mongodb', 'db.customers.find({ na')).toEqual(['name'])
    expect(await labels('mongodb', 'db.customers.find({ address.')).toEqual(['address.city'])
    expect(await labels('mongodb', 'db.orders.aggregate([{ $m')).toEqual(expect.arrayContaining(['$match']))
    // A call spread over lines still knows its collection.
    expect(await labels('mongodb', 'db.customers.find({\n  ag')).toEqual(['age'])
  })

  it('loads a collection\'s fields the first time a filter on it is typed', async () => {
    let live = { tables: ['orders'], columnsByTable: {} }
    const calls = []
    live.loadColumns = async (t) => {
      calls.push(t)
      live = { ...live, columnsByTable: { orders: [{ name: 'total', type: 'double' }] } }
    }
    const src = consoleCompletionSource(() => live, () => 'mongodb')
    const doc = 'db.orders.find({ to'
    const ctx = () => new CompletionContext(EditorState.create({ doc }), doc.length, false)
    const r = await src(ctx())
    expect(r.options.map((o) => o.label)).toEqual(['total'])
    await src(ctx())
    expect(calls).toEqual([['orders']])
  })

  it('completes redis commands', async () => {
    expect(await labels('redis', 'HS')).toEqual(expect.arrayContaining(['HSET']))
    expect(await labels('valkey', 'hg')).toEqual(expect.arrayContaining(['HGET', 'HGETALL']))
  })

  it('never offers SQL on an engine without it', async () => {
    for (const dialect of NOT_SQL) {
      for (const doc of ['s', 'sel', 'SELECT', 'db.x', '']) {
        const got = (await labels(dialect, doc, { explicit: true })) ?? []
        const sql = got.filter((l) => SQL_KW_SET.has(l.toUpperCase()) && !['SET', 'GET', 'SELECT'].includes(l) || /^SELECT /.test(l))
        expect(sql, `${dialect}: ${doc}`).toEqual([])
        // Redis has its own SELECT (switch database); nothing else may.
        if (dialect !== 'redis' && dialect !== 'valkey') expect(got).not.toContain('SELECT')
      }
    }
  })

  it('keeps SQL completion on SQL engines', async () => {
    expect(await labels('postgres', 'SEL', { hints: { tables: [] } })).toContain('SELECT')
  })

  it('the SQL source itself stays quiet for every non-SQL dialect', () => {
    for (const dialect of NOT_SQL) {
      const src = sqlCompletionSource(() => ({ tables: ['t'] }), () => dialect)
      expect(src(new CompletionContext(EditorState.create({ doc: 'SEL' }), 3, true)), dialect).toBe(null)
    }
  })
})
