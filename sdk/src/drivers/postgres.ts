import type { Cell } from '../protocol.ts'
import { fill } from '../sql.ts'
import { checkStep, exact, stopper, type Driver, type Raw, type RunOptions, type Step } from './types.ts'

/** The built-in types worth a name in a result's header, as a table shows them. */
const NAMES: Record<number, string> = {
  16: 'boolean', 17: 'bytea', 20: 'bigint', 21: 'smallint', 23: 'integer', 25: 'text', 26: 'oid', 114: 'json', 700: 'real', 701: 'float8',
  1042: 'char', 1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz', 1186: 'interval', 1700: 'numeric', 2950: 'uuid', 3802: 'jsonb', 1007: 'integer[]', 1009: 'text[]', 1016: 'bigint[]',
}

/** Postgres sends text; only what JSON can hold without loss becomes a number or a boolean. */
function fromText(oid: number, v: string | null): Cell {
  if (v === null) return null
  if (oid === 16) return v === 't'
  if (oid === 21 || oid === 23 || oid === 26) return Number(v)
  if (oid === 20) return exact(v)
  if (oid === 700 || oid === 701) return Number.isFinite(Number(v)) ? Number(v) : v
  return v
}

export interface Answer {
  fields: { name: string; oid: number }[]
  rows: (string | null)[][]
  count: number | null
  command?: string
}

interface Conn {
  /** Several statements of my own. Gives the last one's `pid`, if it has one. */
  simple(sql: string): Promise<unknown>
  /** Exactly one statement: the extended protocol refuses `select 1; drop table x`. */
  one(sql: string, params?: unknown[]): Promise<Answer>
  /** The process the server named when this connected. A pooler in between makes one up. */
  pid?(): unknown
  /** A second connection, to stop what this one runs. */
  other?(): Promise<{ query(sql: string): Promise<unknown>; release(): void }>
}

export const raw = (a: Answer): Raw => ({
  columns: a.fields.map((f) => f.name),
  types: a.fields.map((f) => NAMES[f.oid] ?? ''),
  rows: a.rows.map((r) => r.map((v, i) => fromText(a.fields[i]!.oid, v))),
  changed: a.fields.length ? null : a.count,
  command: a.command,
})

async function step(c: Conn, s: Step): Promise<Raw> {
  if (s.max === undefined) {
    const a = await c.one(s.sql, s.params)
    // An UPDATE with RETURNING gives rows and still changed some.
    const out = raw(a)
    checkStep(s, a.count)
    return out
  }
  await c.one(`DECLARE stroke_studio NO SCROLL CURSOR FOR ${s.sql}`, s.params)
  const out = raw(await c.one(`FETCH ${s.max} FROM stroke_studio`))
  await c.one('CLOSE stroke_studio')
  return { ...out, command: 'SELECT' }
}

const all = async (c: Conn, steps: Step[]) => {
  const out: Raw[] = []
  for (const s of steps) out.push(await step(c, s))
  return out
}

/**
 * Runs the steps and gives the connection back through `release`. A read has
 * its answer before its transaction is closed, so the page doesn't wait for
 * that last trip to the database; the connection does.
 */
async function onConn(c: Conn, steps: Step[], { mode, timeout, signal }: RunOptions, release: (error?: unknown, drop?: boolean) => void): Promise<Raw[]> {
  if (signal?.aborted) {
    release()
    throw signal.reason
  }
  let pid: unknown
  const { stop, end } = stopper(async () => {
    const k = await c.other!()
    return { query: () => k.query(`SELECT pg_cancel_backend(${Number(pid)})`), release: k.release }
  })
  const listen = () => {
    if (!signal || !Number(pid)) return
    signal.addEventListener('abort', stop)
    if (signal.aborted) stop()
  }
  const ask = signal && c.other ? 'SELECT pg_backend_pid() AS pid' : ''
  try {
    let out: Raw[] = []
    if (mode === 'raw') {
      // With no transaction a pooler may run each statement in another process, so only the one that answered at the start will do.
      if (ask && (pid = await c.simple(ask)) !== c.pid?.()) pid = 0
      listen()
      for (const [step, s] of steps.entries()) {
        // Where an error is counts from its own statement, so which one that was goes with it.
        out.push(raw(await c.one(s.sql, s.params).catch((e) => { throw Object.assign(e, { step }) })))
      }
    } else {
      pid = await c.simple(`BEGIN${mode === 'read' ? ' READ ONLY' : ''}; SET LOCAL statement_timeout = ${Math.round(timeout)}; ${ask}`)
      listen()
      out = await all(c, steps)
      if (mode === 'write') await c.simple('COMMIT')
    }
    signal?.removeEventListener('abort', stop)
    if (await end()) release(undefined, true)
    else if (mode === 'read') void c.simple('ROLLBACK').then(() => release(), release)
    else release()
    return out
  } catch (e) {
    signal?.removeEventListener('abort', stop)
    const drop = await end()
    if (mode !== 'raw') await c.simple('ROLLBACK').catch(() => {})
    release(e, drop)
    throw e
  }
}

const text = { getTypeParser: () => (v: unknown) => v }

/** `pg` and `@neondatabase/serverless` pools. */
export function pgPool(pool: any): Driver {
  const o = pool.options ?? {}
  let host = o.host
  let database = o.database
  try {
    const u = new URL(o.connectionString)
    host = u.hostname
    database = decodeURIComponent(u.pathname.slice(1))
  } catch { /* made from separate fields */ }
  return {
    dialect: 'postgres',
    host,
    database,
    async run(steps, options) {
      const client = await pool.connect()
      const conn: Conn = {
        simple: async (sql) => [await client.query(sql)].flat().at(-1)?.rows?.[0]?.pid,
        pid: () => client.processID,
        other: () => pool.connect().then((k: any) => ({ query: (q: string) => k.query(q), release: () => k.release() })),
        one: async (sql, params) => {
          const r = await client.query({ text: sql, values: params, rowMode: 'array', types: text, queryMode: 'extended' })
          return { fields: r.fields.map((f: any) => ({ name: f.name, oid: f.dataTypeID })), rows: r.rows, count: r.rowCount, command: r.command }
        },
      }
      // Without an SQLSTATE the connection itself may have failed, and then the pool must not keep it.
      return onConn(conn, steps, options, (e: any, drop) => client.release(!!drop || !!options.sticky || (!!e && String(e.code ?? '').length !== 5 && /connection|socket|ECONN|terminat/i.test(e.message))))
    },
    close: () => pool.end(),
  }
}

/** A value as Postgres reads it in SQL, whatever `standard_conforming_strings` is set to. */
const literal = (v: unknown): string => {
  if (v === null || v === undefined) return 'NULL'
  const s = v instanceof Uint8Array ? `\\x${[...v].map((b) => b.toString(16).padStart(2, '0')).join('')}` : String(v)
  const quoted = `'${s.replaceAll("'", "''")}'`
  return s.includes('\\') ? ` E${quoted.replaceAll('\\', '\\\\')}` : quoted
}

/** The `postgres` package (postgres.js), and Bun's `SQL`, which copies it. */
export function postgresJs(sql: any): Driver {
  const o = sql.options ?? {}
  if (o.adapter && o.adapter !== 'postgres') throw new Error(`stroke-studio: Bun's SQL works here on Postgres. For ${o.adapter}, pass the address of the database, with ${o.adapter === 'sqlite' ? 'nothing to install' : 'mysql2 installed'}.`)
  return {
    dialect: 'postgres',
    host: Array.isArray(o.host) ? o.host[0] : (o.host ?? o.hostname),
    database: o.database,
    async run(steps, options) {
      const c = await sql.reserve()
      let pid: unknown
      const conn: Conn = {
        simple: async (q) => {
          const r = await c.unsafe(q).simple()
          const last = r.at(-1)
          pid = (last?.state ?? r.state)?.pid
          return last?.pid ?? last?.[0]?.pid
        },
        pid: () => pid,
        other: () => sql.reserve().then((k: any) => ({ query: (x: string) => k.unsafe(x), release: () => k.release() })),
        one: async (q, params = []) => {
          // Without this it sends a text with no parameters in the way that allows several statements.
          // Bun has raw values as text only when there are none, and in a binary form otherwise.
          const r = await (o.adapter ? c.unsafe(fill(q, 'postgres', params.map(literal)), [], { simple: false }) : c.unsafe(q, params, { simple: false })).raw()
          return {
            fields: (r.columns ?? []).map((f: any) => ({ name: f.name, oid: f.type })),
            rows: [...r].map((row: (Uint8Array | null)[]) => row.map((v) => (v === null ? null : new TextDecoder().decode(v)))),
            count: r.count ?? null,
            command: r.command,
          }
        },
      }
      return onConn(conn, steps, options, (_, drop) => {
        // postgres.js can't drop one connection, so what a SET or a stop left is cleared.
        if (options.sticky || drop) void c.unsafe('ROLLBACK; RESET ALL').simple().catch(() => {}).then(() => c.release())
        else c.release()
      })
    },
    close: () => sql.end(),
  }
}

/** PGlite: one connection, and its own queue in front of it. */
export function pglite(db: any): Driver {
  const parsers = new Proxy({}, { get: () => (v: string) => v, has: () => true })
  const conn = (q: any): Conn => ({
    simple: (sql) => q.exec(sql),
    one: async (sql, params) => {
      const r = await q.query(sql, params, { rowMode: 'array', parsers })
      return { fields: r.fields.map((f: any) => ({ name: f.name, oid: f.dataTypeID })), rows: r.rows, count: r.affectedRows ?? null }
    },
  })
  return {
    dialect: 'postgres',
    host: 'PGlite',
    async run(steps, { mode }) {
      if (mode === 'raw') {
        const out: Raw[] = []
        for (const s of steps) out.push(raw(await conn(db).one(s.sql, s.params)))
        return out
      }
      return db.transaction(async (tx: any) => {
        if (mode === 'read') await tx.exec('SET TRANSACTION READ ONLY')
        const out = await all(conn(tx), steps)
        if (mode === 'read') await tx.rollback()
        return out
      })
    },
    close: () => db.close(),
  }
}
