import type { Driver } from './types.ts'
import { mysql2 } from './mysql.ts'
import { pglite, pgPool, postgresJs } from './postgres.ts'
import { betterSqlite3, bunSqlite, d1, libsql, nodeSqlite } from './sqlite.ts'

const is = (o: any, ...methods: string[]) => methods.every((m) => typeof o?.[m] === 'function')

/** The driver for a client the app already has, told apart by what it can do. */
export function fromClient(db: any): Driver {
  if (!db) throw new Error('stroke-studio: `db` is empty. Is the environment variable set?')
  if (db.dialect && is(db, 'run')) return db
  // Drizzle keeps the client it was given.
  if (db.$client) return fromClient(db.$client)
  if (is(db, 'unsafe', 'begin')) return postgresJs(db)
  if (db.waitReady && is(db, 'query', 'transaction')) return pglite(db)
  if (is(db, 'prepare', 'batch')) return d1(db)
  if (is(db, 'execute', 'batch', 'transaction')) return libsql(db)
  if (is(db, 'prepare', 'pragma')) return betterSqlite3(db)
  if (is(db, 'prepare', 'query', 'run')) return bunSqlite(db)
  if (is(db, 'prepare', 'exec')) return nodeSqlite(db)
  // The pools of `mysql` and `mariadb` look alike and answer differently.
  if (is(db, 'getConnection', 'execute') && !is(db, 'batch')) return mysql2(db)
  if (is(db, 'connect', 'query') && 'totalCount' in db) return pgPool(db)
  if (is(db, 'connect', 'query') || (is(db, 'query', 'execute') && !is(db, 'getConnection')))
    throw new Error('stroke-studio: `db` is one connection. Pass a pool: the studio runs transactions, and they would mix with your app\'s queries.')
  throw new Error('stroke-studio: I don\'t know this database client. Pass a connection string, or a pool from pg, postgres, mysql2, better-sqlite3, node:sqlite, bun:sqlite, @libsql/client, PGlite, D1 or Drizzle. With Prisma, Kysely or another ORM, that is the pool or the address you gave it.')
}

/** Out of a bundler's sight: only the one that is used has to be installed. */
const load = (name: string): Promise<any> => import(/* @vite-ignore */ /* webpackIgnore: true */ name)

async function first(names: string[], uri: string): Promise<[string, any]> {
  for (const name of names) {
    try {
      return [name, await load(name)]
    } catch (e: any) {
      if (!/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_UNKNOWN_BUILTIN_MODULE/.test(e?.code ?? '') && !/Cannot find|not found|No such built-in/i.test(e?.message ?? '')) throw e
    }
  }
  throw new Error(`stroke-studio: install ${names.filter((n) => !n.includes(':')).join(' or ')} to open a ${uri.split(':')[0]} database.`)
}

/** A connection string, opened with whichever library is installed. Three connections at most. */
export async function fromUrl(uri: string): Promise<Driver> {
  // Prisma's own settings. postgres.js sends them to the server, which refuses, and mysql2 warns.
  uri = uri.replace(/(?<=[?&])(schema|connection_limit|pool_timeout|pgbouncer|sslaccept|socket_timeout|statement_cache_size)=[^&]*&?/g, '')
  if (/^postgres(ql)?:/i.test(uri)) {
    const [name, m] = await first(['pg', 'postgres'], uri)
    if (name === 'postgres') return postgresJs(m.default(uri, { max: 3, idle_timeout: 20, onnotice: () => {} }))
    const pool = new (m.default?.Pool ?? m.Pool)({ connectionString: uri, max: 3, connectionTimeoutMillis: 15_000, allowExitOnIdle: true })
    // An idle connection the server closes is an event, and an unheard 'error' event ends the process.
    pool.on('error', () => {})
    return pgPool(pool)
  }
  if (/^(mysql2?|mariadb):/i.test(uri)) {
    const [, m] = await first(['mysql2/promise'], uri)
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
