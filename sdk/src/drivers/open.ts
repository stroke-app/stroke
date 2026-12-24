/** Finds the driver for whatever `db` is. */
import { mariadb, mysql2 } from './mysql.ts'
import { neonHttp } from './neon.ts'
import { fromOrm, is } from './orm.ts'
import { planetscale } from './planetscale.ts'
import { pglite, pgPool, postgresJs } from './postgres.ts'
import { betterSqlite3, bunSqlite, d1, durableObject, libsql, nodeSqlite } from './sqlite.ts'
import type { Driver } from './types.ts'

/** How to tell each client by what it can do, in this order: some can do what another can, and more. */
const CLIENTS: [test: (db: any) => boolean, driver: (db: any) => Driver][] = [
  [(db) => is(db, 'unsafe', 'begin'), postgresJs],
  [(db) => typeof db === 'function' && is(db, 'query', 'transaction'), neonHttp],
  [(db) => db.waitReady && is(db, 'query', 'transaction'), pglite],
  [(db) => is(db, 'prepare', 'batch'), d1],
  [(db) => is(db, 'transactionSync') && is(db.sql, 'exec'), durableObject],
  [(db) => is(db, 'execute', 'batch', 'transaction'), libsql],
  [(db) => is(db, 'execute', 'transaction', 'connection'), planetscale],
  [(db) => is(db, 'prepare', 'pragma'), betterSqlite3],
  [(db) => is(db, 'prepare', 'query', 'run'), bunSqlite],
  [(db) => is(db, 'prepare', 'exec'), nodeSqlite],
  [(db) => is(db, 'getConnection', 'execute', 'batch'), (db) => mariadb(db, db.options)],
  // The pool of `mysql` looks alike and can't `execute`.
  [(db) => is(db, 'getConnection', 'execute'), mysql2],
  [(db) => is(db, 'connect', 'query') && 'totalCount' in db, pgPool],
]

/** The driver for a client the app already has. */
export async function fromClient(db: any): Promise<Driver> {
  if (!db) throw new Error('stroke-studio: `db` is empty. Is the environment variable set?')
  if (db.dialect && is(db, 'run')) return db
  // First, because they can do what clients can: a Drizzle database has `execute` and `transaction` too.
  const inside = await fromOrm(db, fromClient)
  if (inside) return inside
  const found = CLIENTS.find(([test]) => test(db))
  if (found) return found[1](db)
  // Cloudflare's Hyperdrive, and the settings of a pool.
  if (typeof db.connectionString === 'string') return fromUrl(db.connectionString)
  if (is(db, 'connect', 'query') || (is(db, 'query', 'execute') && !is(db, 'getConnection')))
    throw new Error('stroke-studio: `db` is one connection. Pass a pool: the studio runs transactions, and they would mix with your app\'s queries.')
  throw new Error('stroke-studio: I don\'t know this database client. Pass a connection string, a client from the list at https://stroke.click/sdk, or a driver of your own.')
}

/** Out of a bundler's sight: only the one that is used has to be installed. */
const load = (name: string): Promise<any> => import(/* @vite-ignore */ /* webpackIgnore: true */ name)

async function first(names: string[], uri: string): Promise<[string, any]> {
  for (const name of names) {
    try {
      return [name, await load(name)]
    } catch (e: any) {
      if (!/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_UNKNOWN_BUILTIN_MODULE/.test(e?.code ?? '') && !/Cannot find|not found|No such built-in|No such module/i.test(e?.message ?? '')) throw e
    }
  }
  throw new Error(`stroke-studio: install ${names.filter((n) => !n.includes(':')).join(' or ')} to open a ${uri.split(':')[0]} database. Where your code is bundled, as on Cloudflare and Vercel, pass a client instead of a connection string.`)
}

/** What only Prisma reads. postgres.js sends it to the server, which refuses, and mysql2 warns. */
const PRISMA = /(?<=[?&])(schema|connection_limit|pool_timeout|pgbouncer|sslaccept|socket_timeout|statement_cache_size)=[^&]*&?/g

/** A connection string, opened with whichever library is installed. Three connections at most. */
export async function fromUrl(uri: string): Promise<Driver> {
  uri = uri.replace(PRISMA, '')
  if (/^postgres(ql)?:/i.test(uri)) {
    const [name, m] = await first(['pg', 'postgres'], uri)
    if (name === 'postgres') return postgresJs(m.default(uri, { max: 3, idle_timeout: 20, onnotice: () => {} }))
    const pool = new (m.default?.Pool ?? m.Pool)({ connectionString: uri, max: 3, connectionTimeoutMillis: 15_000, allowExitOnIdle: true })
    // An idle connection the server closes is an event, and an unheard 'error' event ends the process.
    pool.on('error', () => {})
    return pgPool(pool)
  }
  if (/^(mysql2?|mariadb):/i.test(uri)) {
    const [name, m] = await first(['mysql2/promise', 'mariadb'], uri)
    if (name === 'mariadb') {
      const u = new URL(uri)
      const options = { host: u.hostname, port: Number(u.port) || 3306, user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: decodeURIComponent(u.pathname.slice(1)) }
      return mariadb((m.default ?? m).createPool({ ...options, connectionLimit: 3, connectTimeout: 15_000 }), options)
    }
    return mysql2(m.createPool({ uri: uri.replace(/^(mariadb|mysql2):/i, 'mysql:'), connectionLimit: 3, connectTimeout: 15_000 }))
  }
  if (/^(libsql|https?|wss?):/i.test(uri)) {
    const [, m] = await first(['@libsql/client'], uri)
    const u = new URL(uri)
    const authToken = u.searchParams.get('authToken') ?? undefined
    u.searchParams.delete('authToken')
    return { ...libsql(m.createClient({ url: u.href, authToken })), host: u.hostname }
  }
  if (/^[a-z][a-z0-9+.-]+:\/\//i.test(uri) && !/^(file|sqlite):/i.test(uri)) throw new Error(`stroke-studio: ${uri.split(':')[0]} isn't supported. Use PostgreSQL, MySQL, MariaDB or SQLite.`)
  const file = uri.replace(/^(file|sqlite):(\/\/(?=\/))?/i, '').replace(/\?.*$/, '')
  const [name, m] = await first([...('Bun' in globalThis ? ['bun:sqlite'] : []), 'better-sqlite3', 'node:sqlite'], 'sqlite')
  if (name === 'bun:sqlite') return bunSqlite(new m.Database(file))
  if (name === 'node:sqlite') return nodeSqlite(new m.DatabaseSync(file))
  return betterSqlite3(new m.default(file, { fileMustExist: file !== ':memory:' }))
}
