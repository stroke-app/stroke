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
    // Elasticsearch/OpenSearch SQL and InfluxDB SQL/InfluxQL run in those consoles.
    const runsSql = new Set(['elasticsearch', 'opensearch', 'influxdb'])
    for (const dialect of NOT_SQL) {
      if (runsSql.has(dialect)) continue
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

  it('completes Cypher: keywords, functions, labels and a bound label\'s properties', async () => {
    const hints = { tables: ['Person', 'Movie'], columnsByTable: { Person: [{ name: 'name', type: 'string' }, { name: 'born', type: 'int' }], Movie: [{ name: 'title', type: 'string' }] } }
    expect(await labels('neo4j', 'MAT', { hints })).toEqual(['MATCH'])
    expect(await labels('neo4j', 'MATCH (p:Pe', { hints })).toEqual(['Person'])
    expect(await labels('neo4j', 'MATCH (p:Person) WHERE p.', { hints })).toEqual(['name', 'born'])
    expect(await labels('neo4j', 'MATCH (p:Person) RETURN coll', { hints })).toEqual(['collect('])
    expect(await labels('neo4j', 'SEL', { hints })).toBe(null)
  })

  it('completes Elasticsearch requests, shell calls, query DSL and SQL', async () => {
    const hints = { tables: ['logs', 'metrics'], columnsByTable: { logs: [{ name: 'level', type: 'keyword' }, { name: 'msg', type: 'text' }] } }
    expect(await labels('elasticsearch', 'GE', { hints })).toEqual(['GET'])
    expect(await labels('elasticsearch', 'GET lo', { hints })).toEqual(['logs'])
    expect(await labels('elasticsearch', 'GET logs/_s', { hints })).toEqual(['_search', '_settings', '_stats'])
    expect(await labels('opensearch', 'logs.se', { hints })).toEqual(['search('])
    expect(await labels('elasticsearch', 'GET logs/_search\n{ "query": { "ma', { hints })).toEqual(['match', 'match_all', 'match_phrase', 'max'])
    expect(await labels('elasticsearch', 'logs.search({"query": {"term": {"le', { hints })).toEqual(['level'])
    expect(await labels('elasticsearch', 'SELECT level FR', { hints })).toContain('FROM')
  })

  it('completes CouchDB calls, Mango operators, fields and find options', async () => {
    const hints = { tables: ['products'], columnsByTable: { products: [{ name: 'price', type: 'number' }] } }
    expect(await labels('couchdb', 'prod', { hints })).toEqual(['products'])
    expect(await labels('couchdb', 'products.f', { hints })).toEqual(['find('])
    expect(await labels('couchdb', 'products.find({"pr', { hints })).toEqual(['price'])
    expect(await labels('couchdb', 'products.find({"price": {"$g', { hints })).toEqual(['$gt', '$gte'])
    expect(await labels('couchdb', 'products.find({"price": 1}, {"li', { hints })).toEqual(['limit'])
  })

  it('completes Firestore chains, fields and where() operators', async () => {
    const hints = { tables: ['users'], columnsByTable: { users: [{ name: 'age', type: 'integer' }] } }
    expect(await labels('firestore', 'us', { hints })).toEqual(['users'])
    expect(await labels('firestore', 'users.wh', { hints })).toEqual(['where('])
    expect(await labels('firestore', 'users.where("a', { hints })).toEqual(['age'])
    expect(await labels('firestore', 'users.where("age", "array', { hints })).toEqual(['array-contains', 'array-contains-any'])
  })

  it('completes Flux on InfluxDB, and SQL otherwise', async () => {
    const hints = { tables: ['cpu'], columnsByTable: { cpu: [{ name: 'usage', type: 'float' }] } }
    expect(await labels('influxdb', 'from(bucket: "b") |> ran', { hints })).toEqual(['range('])
    expect(await labels('influxdb', 'from(bucket: "b") |> filter(fn: (r) => r._measurement == "c', { hints })).toEqual(['cpu'])
    expect(await labels('influxdb', 'SELECT usage FR', { hints })).toContain('FROM')
  })
})
