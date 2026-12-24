/** The same checks for every client the studio takes, each on a real database. */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SchemaTable } from '../src/protocol.ts'
import { code, connect, CLIENTS, ops, typescript, type Client, type Op } from '../ui/samples.ts'
import { info } from '../ui/state.ts'
import { neonProxy, planetscaleApi } from './stands.ts'
import { client, fresh, liteSeed, MARIA, mySeed, MYSQL, PG, pgSeed } from './help.ts'

type Kind = 'postgres' | 'mysql' | 'sqlite'
interface Made { db: any; seed(sql: string[]): Promise<void>; ask(sql: string): Promise<any[]>; close(): unknown }
const file = () => join(mkdtempSync(join(tmpdir(), 'studio-')), 'app.db')

const makers: Record<string, [Kind, () => Promise<Made>]> = {
  pg: ['postgres', async () => {
    const { default: pg } = await import('pg')
    const db = new pg.Pool({ connectionString: await fresh(PG, 't_pg'), max: 3 })
    return { db, seed: async (s) => { for (const x of s) await db.query(x) }, ask: async (q) => (await db.query(q)).rows, close: () => db.end() }
  }],
  postgres: ['postgres', async () => {
    const { default: postgres } = await import('postgres')
    const db = postgres(await fresh(PG, 't_postgres'), { max: 3, onnotice: () => {} })
    return { db, seed: async (s) => { for (const x of s) await db.unsafe(x) }, ask: async (q) => [...(await db.unsafe(q))], close: () => db.end() }
  }],
  pglite: ['postgres', async () => {
    const { PGlite } = await import('@electric-sql/pglite')
    const db = new PGlite()
    return { db, seed: async (s) => { for (const x of s) await db.exec(x) }, ask: async (q) => (await db.query(q)).rows as any[], close: () => db.close() }
  }],
  drizzle: ['postgres', async () => {
    const { drizzle } = await import('drizzle-orm/node-postgres')
    const d = drizzle(await fresh(PG, 't_drizzle'))
    return { db: d, seed: async (s) => { for (const x of s) await d.$client.query(x) }, ask: async (q) => (await d.$client.query(q)).rows, close: () => (d.$client as any).end() }
  }],
  'mysql2 on MySQL': ['mysql', async () => my(await fresh(MYSQL, 't_studio'))],
  'mysql2 callbacks on MariaDB': ['mysql', async () => my(await fresh(MARIA, 't_studio'), true)],
  'node:sqlite': ['sqlite', async () => {
    const db = new DatabaseSync(file())
    return { db, seed: async (s) => { for (const x of s) db.exec(x) }, ask: async (q) => db.prepare(q).all(), close: () => db.close() }
  }],
  'better-sqlite3': ['sqlite', async () => {
    const { default: B } = await import('better-sqlite3')
    const db = new B(file())
    return { db, seed: async (s) => { for (const x of s) db.exec(x) }, ask: async (q) => db.prepare(q).all(), close: () => db.close() }
  }],
  libsql: ['sqlite', async () => {
    const { createClient } = await import('@libsql/client')
    const db = createClient({ url: `file:${file()}`, intMode: 'bigint' })
    return { db, seed: async (s) => { for (const x of s) await db.execute(x) }, ask: async (q) => (await db.execute(q)).rows as any[], close: () => db.close() }
  }],
}

// Cloudflare's runtime is 100 MB, so it is not a dependency: TEST_D1=<path to miniflare 4> runs this too.
if (process.env.TEST_D1) {
  makers.D1 = ['sqlite', async () => {
    const { Miniflare } = await import(process.env.TEST_D1!)
    const mf = new Miniflare({ modules: [{ type: 'ESModule', path: 'w.js', contents: 'export default {}' }], compatibilityDate: '2025-06-01', d1Databases: { DB: 'test' } })
    const db = await mf.getD1Database('DB')
    return { db, seed: async (s) => { for (const x of s) await db.prepare(x).run() }, ask: async (q) => (await db.prepare(q).all()).results, close: () => mf.dispose() }
  }]
}

// The same database twice: what is under test, and a plain pool to fill it and look into it.
const besides = async (uri: string, db: any, close: () => unknown = () => {}): Promise<Made> => {
  const side = /^mysql/.test(uri) ? await my(uri) : await pgSide(uri)
  return { ...side, db, close: async () => { await close(); await side.close() } }
}
async function pgSide(uri: string): Promise<Made> {
  const db = new (await import('pg')).default.Pool({ connectionString: uri, max: 3 })
  return { db, seed: async (s) => { for (const x of s) await db.query(x) }, ask: async (q) => (await db.query(q)).rows, close: () => db.end() }
}
const parts = (uri: string) => {
  const u = new URL(uri)
  return { host: u.hostname, port: Number(u.port), user: u.username, password: u.password, database: u.pathname.slice(1) }
}
Object.assign(makers, {
  'neon over HTTP on pg': ['postgres', async () => {
    const uri = await fresh(PG, 't_neon')
    const { neon, neonConfig } = await import('@neondatabase/serverless')
    const proxy = neonProxy(uri)
    neonConfig.fetchFunction = proxy.fetch
    return besides(uri, neon('postgres://user:pass@ep-one.eu.neon.tech/app'), proxy.close)
  }],
  'planetscale on MySQL': ['mysql', async () => {
    const uri = await fresh(MYSQL, 't_studio_ps')
    const { Client } = await import('@planetscale/database')
    const api = planetscaleApi(uri)
    return besides(uri, new Client({ url: 'https://u:p@aws.connect.psdb.cloud', fetch: api.fetch }), api.close)
  }],
  ...Object.fromEntries((['MySQL', 'MariaDB'] as const).map((on) => [`mariadb on ${on}`, ['mysql', async () => {
    const uri = await fresh(on === 'MySQL' ? MYSQL : MARIA, 't_studio_maria')
    const pool = (await import('mariadb')).createPool({ ...parts(uri), connectionLimit: 3, allowPublicKeyRetrieval: true })
    return besides(uri, pool, () => pool.end())
  }]])),
} satisfies typeof makers)

// Bun's own client: `ONLY=Bun bun test test/drivers.test.ts`.
if (process.versions.bun) {
  Object.assign(makers, { 'Bun SQL on pg': ['postgres', async () => {
    const uri = await fresh(PG, 't_studio_bun')
    const { SQL } = await import('bun' as string)
    const db = new SQL(uri, { max: 3 })
    return besides(uri, db, () => db.close())
  }] })
}

// These are large, so they are not dependencies: TEST_MORE=<path to a node_modules with them> runs them too.
if (process.env.TEST_MORE) {
  const load = (name: string) => import(createRequire(`${process.env.TEST_MORE}/x.js`).resolve(name))
  Object.assign(makers, {
    'prisma on pg': ['postgres', async () => {
      const uri = await fresh(PG, 't_prisma')
      return besides(uri, new (await load('@prisma/adapter-pg')).PrismaPg({ connectionString: uri }))
    }],
    'prisma on MariaDB': ['mysql', async () => {
      const uri = await fresh(MARIA, 't_studio_prisma')
      return besides(uri, new (await load('@prisma/adapter-mariadb')).PrismaMariaDb({ ...parts(uri), connectionLimit: 3 }))
    }],
    'typeorm on pg': ['postgres', async () => {
      const uri = await fresh(PG, 't_typeorm')
      const source = await new (await load('typeorm')).DataSource({ type: 'postgres', url: uri }).initialize()
      return besides(uri, source, () => source.destroy())
    }],
    'typeorm on MySQL': ['mysql', async () => {
      const uri = await fresh(MYSQL, 't_studio_typeorm')
      const source = await new (await load('typeorm')).DataSource({ type: 'mysql', url: uri }).initialize()
      return besides(uri, source, () => source.destroy())
    }],
    'knex on pg': ['postgres', async () => {
      const uri = await fresh(PG, 't_knex')
      const knex = (await load('knex')).default({ client: 'pg', connection: uri, pool: { min: 0, max: 3 } })
      return besides(uri, knex, () => knex.destroy())
    }],
    'knex on MySQL': ['mysql', async () => {
      const uri = await fresh(MYSQL, 't_studio_knex')
      const knex = (await load('knex')).default({ client: 'mysql2', connection: uri, pool: { min: 0, max: 3 } })
      return besides(uri, knex, () => knex.destroy())
    }],
    'sequelize on pg': ['postgres', async () => {
      const uri = await fresh(PG, 't_sequelize')
      const db = new (await load('sequelize')).Sequelize(uri, { logging: false, pool: { max: 3 } })
      return besides(uri, db, () => db.close())
    }],
    'sequelize on MySQL': ['mysql', async () => {
      const uri = await fresh(MYSQL, 't_studio_sequelize')
      const db = new (await load('sequelize')).Sequelize(uri, { logging: false, pool: { max: 3 } })
      return besides(uri, db, () => db.close())
    }],
  } satisfies typeof makers)
}

async function my(uri: string, callbacks = false): Promise<Made> {
  const p = (await import('mysql2/promise')).default.createPool({ uri, connectionLimit: 3 })
  const db = callbacks ? (await import('mysql2')).default.createPool({ uri, connectionLimit: 3 }) : p
  const c = await p.getConnection()
  return {
    db,
    seed: async (s) => { for (const x of s) await c.query(x) },
    ask: async (q) => (await p.query(q))[0] as any[],
    close: async () => { c.release(); await p.end(); if (callbacks) await new Promise((r) => (db as any).end(r)) },
  }
}

const only = process.env.ONLY
for (const [name, [kind, make]] of Object.entries(makers)) {
  if (only && !name.includes(only)) continue
  const missing = /MySQL/.test(name) ? !MYSQL && 'TEST_MYSQL' : /MariaDB/.test(name) ? !MARIA && 'TEST_MARIA' : /^(pg|postgres|drizzle)$| on pg$/.test(name) && !PG && 'TEST_PG'
  describe(name, { skip: missing ? `${missing} is not set` : false }, () => {
    let made: Made
    let call: ReturnType<typeof client>['call']
    let ro: ReturnType<typeof client>
    let rw: ReturnType<typeof client>
    let schema = kind === 'postgres' ? 'public' : 'main'
    const T = { schema, table: 'users' }
    before(async () => {
      made = await make()
      if (kind === 'mysql') T.schema = schema = Object.values((await made.ask('select database() as db'))[0]!)[0] as string
      await made.seed(kind === 'postgres' ? pgSeed : kind === 'mysql' ? mySeed : liteSeed)
      rw = client({ db: made.db, auth: false, write: true, timeout: 1500 })
      call = rw.call
      ro = client({ db: made.db, auth: false, timeout: 1500 })
    })
    const odd = kind === 'mysql' ? 'odd `name' : 'Odd "Name'
    const cd = kind === 'mysql' ? 'c`d' : 'c"d'
    const col = (r: any, n: string, i = 0) => r.rows[i][r.columns.indexOf(n)]
    after(async () => {
      await Promise.all([ro.studio.close(), rw.studio.close()])
      await made.close()
    })

    it('says what it is', async () => {
      const i = await call('info')
      assert.equal(i.engine, kind)
      assert.match(i.version, name === 'D1' ? /^SQLite$/ : /^(PostgreSQL|MySQL|MariaDB|SQLite) \d+\.\d+/)
      assert.ok(i.features.includes('save'))
      assert.equal((await ro.call('info')).readonly, true)
    })

    it('reads the catalog', async () => {
      const { tables } = await call('schema')
      const users = tables.find((t: any) => t.name === 'users' && t.schema === schema)
      const by = Object.fromEntries(users.columns.map((c: any) => [c.name, c]))
      assert.equal(by.id.primaryKey, true)
      assert.equal(by.email.nullable, false)
      assert.equal(by.up.generated, true)
      assert.ok(Math.abs(users.rows - 302) < 40, `rows ${users.rows}`)
      if (kind !== 'sqlite') assert.deepEqual(by.mood.options, ['ok', "it's bad"])
      assert.deepEqual(tables.find((t: any) => t.name === 'orders').foreignKeys.map((f: any) => [f.columns, f.refTable, f.refColumns]), [[['user_id'], 'users', ['id']]])
      assert.equal(tables.find((t: any) => t.name === 'v_users').kind, 'view')
      assert.deepEqual(tables.find((t: any) => t.name === odd).columns.filter((c: any) => c.primaryKey).map((c: any) => c.name), ['a b', cd])
      const s = await call('structure', T)
      assert.ok(s.indexes.some((i: any) => i.unique && i.columns[0] === 'email'))
    })

    it('knows every index, and what the comments say', async () => {
      const { indexes } = await call('indexes')
      const users = await call('structure', T)
      assert.deepEqual(indexes[`${schema}.users`], users.indexes)
      assert.ok(users.indexes.some((i: any) => i.primary) || kind === 'sqlite')
      assert.ok(users.indexes.some((i: any) => i.unique && i.columns.join() === 'email'))
      assert.deepEqual(indexes[`${schema}.${odd}`].find((i: any) => i.primary).columns, ['a b', cd])
      if (kind === 'sqlite') return
      await made.seed(kind === 'postgres'
        ? ["comment on table nokey is 'It''s | odd'", "comment on column nokey.v is 'A value'"]
        : ["alter table nokey comment 'It''s | odd'", "alter table nokey modify v int comment 'A value'"])
      const { tables } = await call('schema')
      const t = tables.find((x: any) => x.name === 'nokey')
      assert.equal(t.comment, "It's | odd")
      assert.equal(t.columns[0].comment, 'A value')
      assert.ok(tables.filter((x: any) => x.name !== 'nokey').every((x: any) => !('comment' in x)), 'and nothing where there is none, such as on a view')
    })

    it('has code that runs, as SQL and from the driver', async () => {
      info.value = await call('info')
      const { tables } = await call('schema')
      const of = (n: string): SchemaTable => tables.find((t: any) => t.name === n && t.schema === schema)
      const Async = (async () => {}).constructor as any
      // What each client's code calls its connection.
      const driver = name === 'pg' || name === 'mysql2 on MySQL' ? 'pool' : /sqlite/.test(name) ? 'db' : ''
      const run = async (c: Client, op: Op, t: string) => {
        const text = code(c, op, of(t))
        try {
          return c === 'sql' ? (await call('query', { sql: text })).rows : await new Async(driver, `${text}\nreturn typeof rows !== 'undefined' ? rows : typeof row !== 'undefined' ? [row] : []`)(made.db)
        } catch (e) {
          throw new Error(`${text}\n${(e as Error).message}`)
        }
      }
      for (const c of ['sql', ...(driver ? ['node'] : [])] as Client[]) {
        // The view, since one number in the table is more than node:sqlite reads.
        assert.equal((await run(c, 'read', c === 'sql' ? 'users' : 'v_users')).length, 10)
        await run(c, 'insert', 'users')
        const [ada] = await made.ask("select count(*) as n from users where email = 'ada@example.com'")
        assert.equal(Number(ada.n), 1)
        await made.seed(["delete from users where email = 'ada@example.com'"])
        await run(c, 'update', 'users')
        // One with a list of values where there is one: SQLite has none.
        const [one] = await made.ask('select mood, email from users where id = 1')
        assert.deepEqual([one.mood, one.email], kind === 'sqlite' ? ['ok', 'ada@example.com'] : ["it's bad", 'a@x.io'])
        await made.seed(["update users set mood = 'ok', email = 'a@x.io' where id = 1"])
        assert.deepEqual(ops(of('nokey')), ['read', 'insert'])
        await run(c, 'insert', 'nokey')
        await made.seed([kind === 'sqlite' ? 'delete from nokey where rowid > 2' : 'delete from nokey', ...(kind === 'sqlite' ? [] : ['insert into nokey values (1), (1)'])])
        // Names that need quotes, and a key of two columns.
        for (const op of ['read', 'update', 'delete'] as Op[]) await run(c, op, odd)
      }
      assert.deepEqual(ops(of('v_users')), ['read'])
      // The others can't run here, but they have to be JavaScript.
      for (const t of tables as SchemaTable[]) for (const [, c] of CLIENTS) if (!['sql', 'python'].includes(c)) for (const op of ops(t)) assert.doesNotThrow(() => new Async(code(c, op, t)), code(c, op, t))
      assert.match(connect('drizzle'), kind === 'postgres' ? /node-postgres/ : kind === 'mysql' ? /mysql2/ : /better-sqlite3/)
      assert.match(typescript(of('users')), kind === 'sqlite' ? /mood: string \| null/ : /mood: 'ok' \| 'it\\'s bad' \| null/)
    })

    it('gives values without loss, and cuts long ones', async () => {
      const r = await call('rows', { ...T, limit: 2 })
      assert.equal(col(r, 'big'), '9007199254740993')
      assert.equal(col(r, 'big', 1), 5)
      assert.match(String(col(r, 'price')), kind === 'sqlite' ? /^1\.5$/ : /^1\.1000$/)
      assert.match(col(r, 'at'), /03:04:05\.123456/)
      assert.equal(col(r, 'pic'), '\\xdeadbeef')
      assert.deepEqual(JSON.parse(col(r, 'meta')), { k: 1 })
      if (kind === 'postgres') assert.equal(col(r, 'tags'), '{a,"b c"}')
      const n = r.columns.indexOf('note')
      assert.deepEqual(r.cut, [[0, n]])
      assert.equal(r.rows[0][n].length, 1024)
      assert.equal((await call('cell', { ...T, key: { id: 1 }, column: 'note' })).value.length, 5000)
      assert.equal(col(r, 'note', 1), null)
    })

    it('pages by key and by offset, always in the same order', async () => {
      const a = await call('rows', { ...T, limit: 100 })
      const b = await call('rows', { ...T, limit: 100, after: { id: col(a, 'id', 99) } })
      const c = await call('rows', { ...T, limit: 100, offset: 100 })
      assert.deepEqual(b.rows, c.rows)
      const o1 = await call('rows', { schema, table: odd, limit: 1 })
      const o2 = await call('rows', { schema, table: odd, limit: 5, offset: 1, after: { 'a b': 1, [cd]: 'x' } })
      assert.deepEqual([...o1.rows, ...o2.rows].map((x: any) => x[2]), ['one', 'two', 'three'])
      const s = await call('rows', { ...T, limit: 2, sort: [{ column: 'id', dir: 'desc' }] })
      assert.ok(col(s, 'id') > col(s, 'id', 1))
      assert.equal((await call('rows', { schema, table: 'v_users', limit: 3 })).rows.length, 3)
      assert.equal((await call('rows', { schema, table: 'nokey', limit: 3 })).rows.length, 2)
    })

    it('filters, searches and counts', async () => {
      const ids = async (o: any) => (await call('rows', { ...T, limit: 1000, ...o })).rows.length
      const f = (column: string, op: string, value?: unknown) => ({ filters: [{ column, op, value }] })
      assert.equal(await ids(f('email', 'eq', 'a@x.io')), 1)
      assert.equal(await ids(f('email', 'contains', '%_!')), 1)
      assert.equal(await ids(f('email', 'startsWith', 'U1')), 111)
      assert.equal(await ids(f('id', 'in', '1, 2,3')), 3)
      assert.equal(await ids(f('id', 'lte', 10)), 10)
      assert.equal(await ids(f('big', 'eq', '9007199254740993')), 1)
      assert.equal(await ids(f('big', 'null')), 300)
      assert.equal(await ids(f('big', 'neq', 5)), 301)
      assert.equal(await ids(f('mood', 'eq', 'ok')), 302)
      assert.equal(await ids({ search: 'X.IO' }), 302)
      assert.equal(await ids({ search: 'u300@' }), 1)
      assert.equal(await ids({ where: 'id > 2 -- the rest' }), 300)
      if (kind === 'postgres') assert.equal(await ids(f('raw', 'eq', '{"z":1, "a":2}')), 1)
      assert.deepEqual(await call('count', { ...T, ...f('id', 'gt', 2) }), { total: 300, estimated: false })
      await assert.rejects(ids(f('nope', 'eq', 1)), /no column nope/)
      for (const where of ['1=1) or (1=1', 'id = 1; drop table orders', "id = '1", 'id = 1 /*', 'id = 1)) union select 1 --']) await assert.rejects(ids({ where }), /one condition/)
    })

    it('shows SQL that does what the save does', async () => {
      const key = { id: 7 }
      const set = { note: "it's \\ a $1 ? test", big: '9007199254740993', active: true, pic: '\\xdeadbeef' }
      const { sql } = await call('save', { dry: true, changes: [{ op: 'update', ...T, key, set }] })
      await call('query', { sql: sql[0] })
      const r = await call('rows', { ...T, limit: 1, filters: [{ column: 'id', op: 'eq', value: 7 }] })
      assert.equal(col(r, 'note'), set.note)
      assert.equal(col(r, 'big'), set.big)
      assert.equal(col(r, 'pic'), set.pic)
    })

    it('saves several changes together or not at all', async () => {
      const changes = [
        { op: 'update', ...T, key: { id: 1 }, set: { email: "o'hara", big: '9007199254740995', active: false, note: null } },
        { op: 'insert', ...T, values: { email: 'new@x.io', at: '2025-05-06 07:08:09.654321', pic: '\\x00ff' } },
        { op: 'delete', schema, table: odd, key: { 'a b': 2, [cd]: 'x' } },
      ]
      const dry = await call('save', { changes, dry: true })
      assert.equal(dry.sql.length, 3)
      assert.match(dry.sql[0], /'o''hara'/)
      assert.match(dry.sql[0], /WHERE .id. = '?1'?$/)
      assert.equal((await made.ask('select count(*) as n from users'))[0].n.toString(), '302')
      assert.equal((await call('save', { changes })).rowCount, 3)
      const r = await call('rows', { ...T, limit: 1 })
      assert.equal(col(r, 'email'), "o'hara")
      assert.equal(col(r, 'big'), '9007199254740995')
      assert.ok([false, 0].includes(col(r, 'active')))
      const added = await call('rows', { ...T, limit: 1, filters: [{ column: 'email', op: 'eq', value: 'new@x.io' }] })
      assert.match(col(added, 'at'), /07:08:09\.654321/)
      assert.equal(col(added, 'pic'), '\\x00ff')

      await assert.rejects(call('save', { changes: [{ op: 'update', ...T, key: { id: 2 }, set: { note: 'half' } }, { op: 'update', ...T, key: { id: 2 }, set: { email: 'new@x.io' } }] }))
      await assert.rejects(call('save', { changes: [{ op: 'update', ...T, key: { id: 2 }, set: { note: 'half' } }, { op: 'update', ...T, key: { id: 99999 }, set: { note: 'x' } }] }), /gone/)
      assert.equal(col(await call('rows', { ...T, limit: 1, offset: 1 }), 'note'), null)
      // Gone already, as after a save whose answer got lost: the rest is saved.
      await call('save', { changes: [{ op: 'update', ...T, key: { id: 2 }, set: { note: 'kept' } }, { op: 'delete', ...T, key: { id: 99999 } }] })
      assert.equal(col(await call('rows', { ...T, limit: 1, offset: 1 }), 'note'), 'kept')
      await call('save', { changes: [{ op: 'update', ...T, key: { id: 2 }, set: { note: null } }] })
      if (kind !== 'sqlite') await assert.rejects(call('save', { changes: [{ op: 'update', ...T, key: { id: 2 }, set: { email: 'far too long to fit in here' } }] }), /too long/i)
      await assert.rejects(call('save', { changes: [{ op: 'delete', ...T, key: {} }] }), /primary key/)
      await assert.rejects(call('save', { changes: [{ op: 'delete', schema, table: 'nokey', key: { v: 1 } }] }), /no primary key/)
      await assert.rejects(call('save', { changes: [{ op: 'update', ...T, key: { id: 2 }, set: { up: 'x' } }] }), /computed/)
      await assert.rejects(call('save', { changes: [{ op: 'delete', schema, table: 'v_users', key: { id: 1 } }] }), /view/)
    })

    it('puts many rows in with few statements, all or none', async () => {
      const add = (n: number, email: (i: number) => string) => Array.from({ length: n }, (_, i) => ({ op: 'insert', ...T, values: { email: email(i), ...(i % 400 === 399 ? { note: 'odd one out' } : {}) } }))
      const before = (await call('count', { ...T, exact: true })).total
      const start = performance.now()
      assert.equal((await call('save', { changes: add(1000, (i) => `many${i}@x.io`) })).rowCount, 1000)
      assert.ok(performance.now() - start < 3000)
      assert.equal((await call('count', { ...T, exact: true })).total, before + 1000)
      await assert.rejects(call('save', { changes: add(600, (i) => (i === 580 ? 'many1@x.io' : `more${i}@x.io`)) }))
      assert.equal((await call('count', { ...T, exact: true })).total, before + 1000)
      const dry = await call('save', { changes: add(3, (i) => `${i}`), dry: true })
      assert.equal(dry.sql.length, 1)
      await call('query', { sql: `delete from ${kind === 'postgres' ? `"${schema}".` : ''}users where email like 'many%'` })
    })

    it('runs SQL and stops at the row limit', async () => {
      const r = await call('query', { sql: 'select id, email from users order by id;', max: 5 })
      assert.equal(r.rows.length, 5)
      assert.equal(r.more, true)
      assert.deepEqual(r.columns, ['id', 'email'])
      assert.equal((await call('query', { sql: "insert into nokey values (7)" })).rowCount, 1)
      assert.equal((await call('query', { sql: 'delete from nokey where v = 7; select count(*) as n from nokey' })).rows[0][0], 2)
      assert.equal((await call('query', { sql: 'with a as (select 1 as x) select x from a -- end' })).rows[0][0], 1)
      if (kind !== 'mysql' && name !== 'libsql' && name !== 'D1') await call('query', { sql: 'vacuum' })
      const bad: any = await call('query', { sql: '\n\nselect nope from users' }).catch((e) => e)
      assert.match(bad.message, /nope/)
      if (kind === 'postgres' && name !== 'pglite') assert.equal(bad.data.position, 10)
      const second: any = await call('query', { sql: 'select 1;\nselect 2 3 4;' }).catch((e) => e)
      if (name !== 'pglite') assert.equal(second.data.position, 20, 'where it is, counted from the start of the text')
    })

    it('makes a read-only studio read-only', async () => {
      const q = (sql: string) => ro.call('query', { sql })
      assert.equal((await q('select count(*) from users')).rows.length, 1)
      const tries = ['delete from orders', 'select 1; delete from orders', 'with x as (select 1) delete from orders', "/* select */ update users set note = 'x'", 'drop table orders', 'explain analyze delete from orders']
      if (kind === 'postgres') tries.push('with x as (delete from orders returning *) select * from x', "copy orders to program 'true'", "do $$ begin delete from orders; end $$", 'select * into copy_of from users', "select setval('users_id_seq', 1)")
      if (kind === 'mysql') tries.push("select 1 /*! into outfile '/tmp/x' */", "select * from users into outfile '/tmp/x'", 'select 1 for update; commit')
      if (kind === 'sqlite') tries.push('pragma query_only = 0', 'pragma user_version(5)', "attach 'x.db' as x", 'pragma writable_schema = 1')
      for (const sql of tries) await assert.rejects(q(sql), `ran: ${sql}`)
      await assert.rejects(ro.call('save', { changes: [{ op: 'delete', ...T, key: { id: 1 } }] }), /read-only/)
      assert.equal(Number(Object.values((await made.ask('select count(*) as n from orders'))[0])[0]), 2)
      // The app's own writes still work on the client it lent.
      await made.seed(['insert into nokey values (9)', 'delete from nokey where v = 9'])
    })

    if (kind !== 'sqlite' && name !== 'pglite' && !/^planetscale/.test(name)) {
      it('stops a slow statement and keeps the pool clean', async () => {
        const slow = kind === 'mysql' ? 'select count(*) from information_schema.columns a, information_schema.columns b, information_schema.columns c' : 'select pg_sleep(5)'
        const t = Date.now()
        await assert.rejects(call('query', { sql: slow }))
        assert.ok(Date.now() - t < 4000)
        if (kind === 'postgres') {
          await call('query', { sql: 'set search_path = other' })
          // Where each statement has a session of its own, that would delete for good.
          await (name.startsWith('neon') ? assert.rejects(call('query', { sql: 'begin; delete from orders' }), /on its own/) : call('query', { sql: 'begin; delete from orders' }))
          for (let i = 0; i < 4; i++) assert.match((await made.ask('show search_path'))[0].search_path, /public/)
        } else {
          await call('query', { sql: "set session sql_mode = 'ANSI'; set autocommit = 0; delete from orders" })
        }
        assert.equal(Number(Object.values((await made.ask('select count(*) as n from orders'))[0])[0]), 2)
      })
    }
  })
}
