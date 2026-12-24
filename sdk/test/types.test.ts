/**
 * Values of every kind, there and back: what the page shows, saved as it is
 * shown, has to leave the database as it was, and a filter for it has to find it.
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import mysql from 'mysql2/promise'
import pg from 'pg'
import { createStudio, type Studio } from '../src/index.ts'
import { MARIA, MYSQL, PG } from './help.ts'

type Kinds = Record<string, string[]>
interface Db { run: (sql: string) => Promise<unknown[][]>; studio: Studio; text: string; schema: string; close: () => unknown }

/** Types, each with values as SQL. */
const postgres: Kinds = {
  smallint: ['-32768'], bigint: ['9223372036854775807'], numeric: ["'NaN'"], 'numeric(30,10)': ['12345678901234567890.0123456789'], real: ["'3.4028235e38'", '1.1'], float8: ["'-Infinity'", '0.1::float8 + 0.2'], money: ["'$1,234.56'"], bool: ['false'],
  'char(5)': ["'ab'"], '"char"': ["'x'"], 'varchar(5)': ["''"], text: ["E'tab\\tnew\\nline \\\\ quote'' \u{1f600} \u00a0'"], bytea: ["'\\x00ff10'", "'\\x'"], uuid: ["'c52a2ff1-b3c8-4d7c-a512-7060baa4b60f'"],
  date: ["'infinity'", "'0044-03-15 BC'", "'2024-02-29'"], time: ["'23:59:59.123456'"], timetz: ["'23:59:59.5+05:45'"], timestamp: ["'2024-02-29 12:00:00.123456'", "'-infinity'"], timestamptz: ["'2024-02-29 12:00:00.123456+05:45'"], interval: ["'1 year 2 mons -3 days 04:05:06.789'"],
  json: [`'{"b":1,  "a":[1,2],"b":2}'`, "'[]'"], jsonb: [`'{"n":12345678901234567890.123}'`, "'null'", `'"str"'`], 'jsonb[]': [`array['{"a":1}'::jsonb]`],
  'int[]': ["'{1,NULL,3}'", "'{{1,2},{3,4}}'", "'[5:6]={1,2}'"], 'text[]': [`array['a,b','c"d','{x}','NULL',null,'','back\\slash']`, "'{}'"], 'bigint[]': ["'{9007199254740993}'"], 'bytea[]': ["array['\\x00ff'::bytea]"],
  mood: ["'it''s ok'"], 'mood[]': [`'{sad,"it''s ok"}'`], posint: ['5'], addr: [`row('Main "St", 1', 12)`], int4range: ["'[1,10)'"], tstzrange: ["'[2024-01-01,2024-02-01)'"], int4multirange: ["'{[1,2),[5,6)}'"],
  inet: ["'192.168.0.1/24'"], macaddr: ["'08:00:2b:01:02:03'"], point: ["'(1.5,2)'"], polygon: ["'((0,0),(1,1),(2,0))'"], circle: ["'<(1,2),3>'"], box: ["'((1,1),(0,0))'"], 'bit(4)': ["'1010'"], varbit: ["'10101'"], xml: ["'<a>b</a>'"], tsvector: ["to_tsvector('the quick fox')"], xid: ["'5'"],
}
const both: Kinds = {
  tinyint: ['-128'], 'tinyint(1)': ['1'], 'bigint unsigned': ['18446744073709551615'], bigint: ['-9223372036854775808'], 'decimal(40,10)': ["'123456789012345678901234567890.0123456789'"], float: ['1.1', '3.4e38', '-0.25'], double: ['0.1', '1.7976931348623157e308'], 'bit(10)': ["b'1000000001'"],
  'char(5)': ["'ab'"], 'varchar(40)': ["''", "'back\\\\slash ''q'' \u{1f600}'"], text: ["'a\\nb\\tc'"], 'binary(4)': ["x'00ff10aa'"], 'varbinary(9)': ["x'00ff'", "x''"], blob: ["x'deadbeef'"],
  date: ["'2024-02-29'"], 'datetime(6)': ["'2024-02-29 12:00:00.123456'"], 'timestamp(3)': ["'2024-02-29 12:00:00.123'"], 'time(3)': ["'-838:59:59'"], year: ['2024'], "enum('a','it''s')": ["'it''s'"], "set('a','b','c')": ["'a,c'"], json: [`'{"b":1.0,"a":[1,2]}'`, `'"str"'`, "'null'"],
}
const sqlite: Kinds = {
  integer: ['9223372036854775807', '-1', "'text in int'"], real: ['0.1', '2.0'], text: ["'007'", "'1e5'", "''", "'line' || char(10) || char(9)"], numeric: ["'1.50'", '1.0'], '': ['42', "'42'", "x'00ff'", '0.5'], blob: ["x'deadbeef'", "'text in blob'", '5', "x''"], boolean: ['1', "'true'"], datetime: ['1700000000'], json: [`'{"a":1}'`],
}

async function openPg(): Promise<Db> {
  const admin = new pg.Client(PG)
  await admin.connect()
  await admin.query('drop database if exists studio_types with (force)')
  await admin.query('create database studio_types')
  await admin.end()
  const url = new URL(PG)
  url.pathname = '/studio_types'
  const db = new pg.Pool({ connectionString: url.href })
  await db.query("create type mood as enum ('sad', 'it''s ok'); create domain posint as int check (value > 0); create type addr as (street text, n int)")
  return { run: async (sql) => (await db.query({ text: sql, rowMode: 'array' })).rows, studio: createStudio({ db, auth: false, write: true }), text: 'v::text', schema: 'public', close: () => db.end() }
}
async function openMysql(uri: string): Promise<Db> {
  const db = mysql.createPool(uri.replace(/^mariadb:/, 'mysql:').replace(/\?.*/, ''))
  await db.query('create database if not exists studio_types')
  const mine = mysql.createPool({ uri: uri.replace(/^mariadb:/, 'mysql:').replace(/\?.*/, '').replace(/\/[^/]*$/, '/studio_types') })
  await db.end()
  return { run: async (sql) => (await mine.query({ sql, rowsAsArray: true }))[0] as unknown[][], studio: createStudio({ db: mine, auth: false, write: true }), text: 'hex(v)', schema: 'studio_types', close: () => mine.end() }
}
async function openSqlite(): Promise<Db> {
  const db = new DatabaseSync(':memory:')
  return {
    run: async (sql) => (/^select/.test(sql) ? db.prepare(sql).all().map((r) => Object.values(r)) : (db.exec(sql), [])),
    studio: createStudio({ db, auth: false, write: true }), text: "typeof(v) || ' ' || quote(v)", schema: 'main', close: () => db.close(),
  }
}

for (const [name, kinds, open, ready] of [
  ['postgres', postgres, openPg, PG],
  ['mysql', { ...both, point: ['point(1, 2)'] }, () => openMysql(MYSQL), MYSQL],
  ['mariadb', both, () => openMysql(MARIA), MARIA],
  ['sqlite', sqlite, openSqlite, true],
] as const) {
  describe(`values in ${name}`, { skip: !ready }, async () => {
    const db = await open()
    after(() => db.close())
    let n = 0
    for (const [type, values] of Object.entries(kinds as Kinds)) for (const value of values) {
      const table = `t${n++}`
      it(`${type || 'no type'} ${value}`, async () => {
        await db.run(`drop table if exists ${table}`)
        await db.run(`create table ${table} (id int primary key, v ${type})`)
        await db.run(`insert into ${table} values (1, ${value}), (2, ${value}), (3, null)`)
        await db.studio.call('schema')
        const call = (what: string, body: object) => db.studio.call(what, { schema: db.schema, table, limit: 10, ...body }, { write: true }) as Promise<any>
        const ids = async (body: object) => (await call('rows', body)).rows.map((r: unknown[]) => r[0])
        const stored = async (id: number) => (await db.run(`select ${db.text} from ${table} where id = ${id}`))[0]![0]

        const was = await stored(1)
        const [, shown] = (await call('rows', {})).rows[0]
        assert.notEqual(shown, null)
        assert.deepEqual((await call('cell', { key: { id: 1 }, column: 'v' })).value, shown)
        assert.deepEqual((await call('query', { sql: `select v from ${table} where id = 1` })).rows[0][0], shown)

        await call('save', { changes: [{ op: 'update', schema: db.schema, table, key: { id: 1 }, set: { v: shown } }, { op: 'insert', schema: db.schema, table, values: { id: 4, v: shown } }] })
        assert.equal(await stored(1), was, 'saved as shown')
        assert.equal(await stored(4), was, 'added as shown')

        assert.deepEqual(await ids({ filters: [{ column: 'v', op: 'eq', value: shown }] }), [1, 2, 4])
        assert.deepEqual(await ids({ filters: [{ column: 'v', op: 'neq', value: shown }] }), [3])
        await ids({ search: 'a' })
        const pages = [...await ids({ limit: 2, sort: [{ column: 'v', dir: 'desc' }] }), ...await ids({ offset: 2, sort: [{ column: 'v', dir: 'desc' }] })]
        assert.deepEqual(pages.toSorted(), [1, 2, 3, 4], 'each row once, sorted by it')
        await db.run(`drop table ${table}`)
      })
    }
  })
}
it('finds and saves rows by a padded key', { skip: !PG }, async () => {
  const db = await openPg()
  await db.run("create table codes (code char(5) primary key, v text)")
  await db.run("insert into codes values ('ab', 'one')")
  const [[code]] = ((await db.studio.call('rows', { schema: 'public', table: 'codes', limit: 5 })) as any).rows
  await db.studio.call('save', { changes: [{ op: 'update', schema: 'public', table: 'codes', key: { code }, set: { v: 'two' } }] }, { write: true })
  assert.deepEqual(await db.run('select v from codes'), [['two']])
  await db.close()
})

// One at a time: they use the same database.
it('takes a unique index as the key when there is no primary one', { skip: !PG }, async () => {
  const db = await openPg()
  await db.run('create table uq (a int, b text not null, c text not null, v text); create unique index on uq (a); create unique index on uq (b, c) include (v); create unique index on uq (c) where v is null')
  await db.run('create table inc (id int, v text, primary key (id) include (v))')
  await db.run('create table none (a int unique)')
  const { tables } = (await db.studio.call('schema')) as any
  const key = (n: string) => tables.find((t: any) => t.name === n).columns.filter((c: any) => c.primaryKey).map((c: any) => c.name)
  assert.deepEqual([key('uq'), key('inc'), key('none')], [['b', 'c'], ['id'], []])
  await db.close()
})
