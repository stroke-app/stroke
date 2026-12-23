/**
 * A read-only studio against text that tries to end its transaction and write.
 * Each one has a place where a reader of SQL and the database can disagree
 * about where a comment, a string or a statement ends.
 */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import mysql from 'mysql2/promise'
import pg from 'pg'
import postgresJs from 'postgres'
import { mysql2 } from '../src/drivers/mysql.ts'
import { pgPool, postgresJs as postgresJsDriver } from '../src/drivers/postgres.ts'
import { createStudio } from '../src/index.ts'
import { fill, isCondition, kindOf, splitSql } from '../src/sql.ts'
import { MARIA, MYSQL, PG } from './help.ts'

const table = `attack_${process.pid}`
const write = `insert into ${table} values (1)`
const long = 'a'.repeat(70)
const inPostgres = [
  `1 --\r; commit; ${write}`,
  `1 -- \r\n; commit; ${write}`,
  `$é$ ' $é$; commit; ${write}; --'`,
  `$${long}$ ' $${long}$; commit; ${write}; --'`,
  `1 as "\`"; commit; ${write}; --\``,
  `'a\\''; commit; ${write}; --'`,
  `e'a\\''; commit; ${write}; --'`,
  `1 /* /* */; commit; ${write}; */ */`,
  `1; commit; ${write}`,
]
const inMysql = [
  `5--1; commit; ${write}`,
  `1 --\u00a0; commit; ${write}`,
  `'a\\'; commit; ${write}; -- '`,
  `"a\\"; commit; ${write}; -- "`,
  `1 /*!; commit; ${write} */`,
  `1 /*M!100000 ; commit; ${write} */`,
  `1 # \r; commit; ${write}`,
  `1; commit; ${write}`,
]

describe('a read-only studio', () => {
  const uri = (u: string) => u.replace(/^mariadb:/, 'mysql:').replace(/\?.*/, '')
  for (const [name, open, schema, list, ready] of [
    ['pg', () => { const db = new pg.Pool({ connectionString: PG }); return { db, run: (s: string) => db.query(s).then((r) => r.rows), end: () => db.end() } }, 'public', inPostgres, PG],
    ['postgres.js', () => { const db = postgresJs(PG, { max: 2, onnotice() {} }); return { db, run: (s: string) => db.unsafe(s), end: () => db.end() } }, 'public', inPostgres, PG],
    ['pglite', () => { const db = new PGlite(); return { db, run: (s: string) => db.query(s).then((r) => r.rows), end: () => db.close() } }, 'public', inPostgres, true],
    ...([['mysql', MYSQL], ['mariadb', MARIA]] as const).map(([n, u]) => [n, () => { const db = mysql.createPool({ uri: uri(u), multipleStatements: true }); return { db, run: (s: string) => db.query(s).then((r) => r[0]), end: () => db.end() } }, 'app', inMysql, u] as const),
    ['sqlite', () => { const db = new DatabaseSync(':memory:'); return { db, run: async (s: string) => (/^select/.test(s) ? db.prepare(s).all() : db.exec(s)), end: () => db.close() } }, 'main', [...inPostgres, ...inMysql], true],
  ] as const) {
    it(name, { skip: !ready }, async () => {
      const { db, run, end } = open() as { db: any; run: (s: string) => Promise<any>; end: () => unknown }
      const mine = `${table}_${name.replace('.', '')}`
      await run(`create table ${mine} (id int)`)
      const studio = createStudio({ db, auth: false })
      const got: string[] = []
      for (const text of list) {
        const attack = text.replaceAll(`into ${table} `, `into ${mine} `)
        for (const call of [() => studio.call('query', { sql: `select ${attack}` }), () => studio.call('rows', { schema, table: mine, limit: 5, where: `1 = 1 or 1 = ${attack}` })]) {
          await call().catch(() => {})
          const [{ n }] = await run(`select count(*) as n from ${mine}`)
          if (Number(n) > got.length) got.push(JSON.stringify(text))
        }
      }
      await end()
      assert.deepEqual(got, [], 'these wrote')
    })
  }
})

it('sends one statement at a time even if the reader of SQL is wrong', { skip: !PG || !MYSQL }, async () => {
  const two = [{ sql: 'select 1; select 2' }]
  const read = { mode: 'read', timeout: 5000 } as const
  const my = mysql.createPool({ uri: MYSQL.replace(/\?.*/, ''), multipleStatements: true })
  const js = postgresJs(PG, { max: 1, onnotice() {} })
  const pool = new pg.Pool({ connectionString: PG })
  await assert.rejects(mysql2(my).run(two, read), /several statements/)
  await assert.rejects(postgresJsDriver(js).run(two, read), /multiple commands/)
  await assert.rejects(pgPool(pool).run(two, read), /multiple commands/)
  await Promise.all([my.end(), js.end(), pool.end()])
})

describe('reading SQL', () => {
  const split = (sql: string, d: any = 'postgres') => splitSql(sql, d).map((s) => s.text)
  it('splits where the database does', () => {
    assert.deepEqual(split("select ';' ; select 2;; -- ;\n"), ["select ';'", 'select 2'])
    assert.deepEqual(split('do $x$ begin perform 1; end $x$; select 1'), ['do $x$ begin perform 1; end $x$', 'select 1'])
    assert.deepEqual(split('select $é$;$é$; select 1'), ['select $é$;$é$', 'select 1'])
    assert.deepEqual(split('select 1 -- a\rselect ;2'), ['select 1 -- a\rselect', '2'])
    assert.deepEqual(split('select 5--1; select 2', 'mysql'), ['select 5--1', 'select 2'])
    assert.deepEqual(split('select 5 -- 1; select 2', 'mysql'), ['select 5 -- 1; select 2'])
    assert.deepEqual(split("select 'it\\'s;'; select 2", 'mysql'), ["select 'it\\'s;'", 'select 2'])
    assert.deepEqual(split('select [a;b]; select 2', 'sqlite'), ['select [a;b]', 'select 2'])
    assert.equal(split('create trigger t after insert on a begin update b set c = case when 1 then 2 end; delete from d; end; select 1', 'sqlite').length, 2)
  })
  it('knows what only reads', () => {
    const reads = (sql: string, d: any = 'postgres') => kindOf(sql, d).reads
    for (const sql of ['select 1', '(select 1) union (select 2)', 'with a as (select 1) select * from a', 'explain select 1', "select 'delete from x'", 'values (1)', 'table users', 'show all']) assert.equal(reads(sql), true, sql)
    for (const sql of ['delete from x', 'with a as (delete from x returning *) select * from a', 'select * into y from x', 'explain analyze delete from x', 'create table x ()', 'call f()', 'do $$ $$', 'copy x to stdout', '']) assert.equal(reads(sql), false, sql)
    assert.equal(reads('pragma table_info(x)', 'sqlite'), true)
    assert.equal(reads('pragma user_version = 3', 'sqlite'), false)
  })
  it('keeps a condition inside its brackets', () => {
    for (const ok of ["a = ')'", '(a = 1) or (b = 2)', 'a = 1 -- note', "a = 'x;y'"]) assert.equal(isCondition(ok, 'postgres'), true, ok)
    for (const no of ['a = 1) or (1 = 1', 'a = 1; delete from x', "a = 'x", 'a = 1 /* x', '(a = 1']) assert.equal(isCondition(no, 'postgres'), false, no)
  })
})

describe('values written into the SQL', () => {
  it('go where a value goes, and not into quotes, names or comments', () => {
    assert.equal(fill("select ?, '?' /* ? */ -- ?\n, `?`, ?", 'mysql', ["'a'", '2']), "select 'a', '?' /* ? */ -- ?\n, `?`, 2")
    assert.equal(fill(`select $2, $1, $1, '$1', "$1", $a$ $1 $a$, /* $1 */ $12`, 'postgres', [...'abcdefghijkl']), `select b, a, a, '$1', "$1", $a$ $1 $a$, /* $1 */ l`)
    assert.throws(() => fill('select $2', 'postgres', ['1']), /more places/)
    assert.throws(() => fill('select ?, ?', 'mysql', ['1']), /more places/)
  })
})
