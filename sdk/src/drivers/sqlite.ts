import type { Cell } from '../protocol.ts'
import { checkStep, exact, ExpectError, hex, type Driver, type Raw, type Step } from './types.ts'

export function toCell(v: unknown): Cell {
  if (v === null || v === undefined) return null
  if (typeof v === 'bigint') return exact(v)
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v)
  if (v instanceof Uint8Array) return hex(v)
  if (v instanceof ArrayBuffer) return hex(new Uint8Array(v))
  if (Array.isArray(v)) return hex(Uint8Array.from(v as number[]))
  return v as Cell
}

/** SQLite has no booleans, and `undefined` can't be bound. */
export const bind = (params: unknown[] = []): unknown[] => params.map((v) => (typeof v === 'boolean' ? Number(v) : v === undefined ? null : v))

/** What the three in-process libraries do differently. Rows come one at a time, so a capped read stops early. */
interface Local {
  exec(sql: string): void
  /** `rows` is null for a statement that gives none. */
  step(sql: string, params: any[]): { columns: string[]; types: string[]; rows: Iterable<unknown[]> | null; run(): number }
}

function local(db: any, l: Local, file?: string): Driver {
  const one = (s: Step): Raw => {
    const st = l.step(s.sql, bind(s.params))
    if (!st.rows) {
      const changed = st.run()
      checkStep(s, changed)
      return { columns: [], types: [], rows: [], changed }
    }
    const rows: Cell[][] = []
    if (s.max !== 0) {
      for (const r of st.rows) {
        rows.push(r.map(toCell))
        if (rows.length === s.max) break
      }
    }
    return { columns: st.columns, types: st.types, rows, changed: null }
  }
  return {
    dialect: 'sqlite',
    host: 'local file',
    database: file && file !== ':memory:' ? file.split(/[\\/]/).pop() : file || 'memory',
    async run(steps, { mode }) {
      // Nothing here waits, so the app can't get in between on the shared connection.
      if (mode === 'raw') return steps.map(one)
      if (mode === 'read') {
        l.exec('PRAGMA query_only = 1')
        try {
          return steps.map(one)
        } finally {
          l.exec('PRAGMA query_only = 0')
        }
      }
      // A savepoint nests in a transaction the app has open; BEGIN would fail there.
      l.exec('SAVEPOINT stroke_studio')
      try {
        const out = steps.map(one)
        l.exec('RELEASE stroke_studio')
        return out
      } catch (e) {
        l.exec('ROLLBACK TO stroke_studio')
        l.exec('RELEASE stroke_studio')
        throw e
      }
    },
    close: () => db.close(),
  }
}

export function betterSqlite3(db: any): Driver {
  return local(db, {
    exec: (sql) => db.exec(sql),
    step(sql, params) {
      const st = db.prepare(sql)
      st.safeIntegers?.(true)
      const cols = st.reader ? st.columns() : []
      return {
        columns: cols.map((c: any) => c.name),
        types: cols.map((c: any) => (c.type ?? '').toLowerCase()),
        rows: st.reader ? st.raw(true).iterate(...params) : null,
        run: () => Number(st.run(...params).changes),
      }
    },
  }, db.name)
}

export function nodeSqlite(db: any): Driver {
  let file: string | undefined
  try { file = db.location?.() ?? undefined } catch { /* closed, or before Node 22.16 */ }
  return local(db, {
    exec: (sql) => db.exec(sql),
    step(sql, params) {
      const st = db.prepare(sql)
      st.setReadBigInts(true)
      const cols = st.columns()
      const names: string[] = cols.map((c: any) => c.name)
      const arrays = typeof st.setReturnArrays === 'function'
      if (arrays) st.setReturnArrays(true)
      return {
        columns: names,
        types: cols.map((c: any) => (c.type ?? '').toLowerCase()),
        rows: names.length ? (arrays ? st.iterate(...params) : map(st.iterate(...params), (o: any) => names.map((n) => o[n]))) : null,
        run: () => Number(st.run(...params).changes),
      }
    },
  }, file)
}

export function bunSqlite(db: any): Driver {
  return local(db, {
    exec: (sql) => db.run(sql),
    step(sql, params) {
      const st = db.prepare(sql)
      st.safeIntegers?.(true)
      const names: string[] = st.columnNames
      return {
        columns: names,
        types: names.map(() => ''),
        rows: names.length ? st.values(...params) : null,
        run: () => Number(st.run(...params).changes),
      }
    },
  }, db.filename)
}

function* map<A, B>(it: Iterable<A>, fn: (a: A) => B) {
  for (const a of it) yield fn(a)
}

/** Remote SQLite can't stop part-way, so the limit goes into the statement. */
const capped = (s: Step) => (s.max === undefined ? s.sql : `SELECT * FROM (${s.sql}\n) LIMIT ${s.max}`)

/** `@libsql/client`: Turso, or a file. */
export function libsql(db: any): Driver {
  const raw = (r: any): Raw => ({
    columns: r.columns,
    types: r.columnTypes ?? [],
    rows: r.rows.map((row: any) => r.columns.map((_: string, i: number) => toCell(row[i]))),
    changed: r.columns.length ? null : r.rowsAffected,
  })
  const args = (s: Step) => ({ sql: capped(s), args: bind(s.params) })
  return {
    dialect: 'sqlite',
    host: 'libSQL',
    apart: db.protocol !== 'file',
    async run(steps, { mode }) {
      if (mode === 'raw') {
        const out: Raw[] = []
        for (const s of steps) out.push(raw(await db.execute(args(s))))
        return out
      }
      if (mode === 'read') return (await db.batch(steps.map(args), 'read')).map(raw)
      const tx = await db.transaction('write')
      try {
        const out: Raw[] = []
        for (const s of steps) {
          const r = raw(await tx.execute(args(s)))
          checkStep(s, r.changed)
          out.push(r)
        }
        await tx.commit()
        return out
      } finally {
        tx.close()
      }
    },
    close: () => db.close(),
  }
}

/** A Cloudflare D1 binding. */
export function d1(db: any): Driver {
  const prep = (s: Step) => db.prepare(capped(s)).bind(...bind(s.params).map((v) => (v instanceof Uint8Array ? [...v] : v)))
  const read = async (s: Step): Promise<Raw> => {
    const [columns = [], ...rows] = await prep(s).raw({ columnNames: true })
    return { columns, types: [], rows: rows.map((r: unknown[]) => r.map(toCell)), changed: null }
  }
  return {
    dialect: 'sqlite',
    host: 'Cloudflare D1',
    version: 'SQLite',
    textOnly: true,
    apart: true,
    async run(steps, { mode }) {
      if (mode === 'read') return Promise.all(steps.map(read))
      // One console statement: a batch would lose the names of its columns.
      if (mode === 'raw' || steps.every((s) => s.expect === undefined)) {
        const out: Raw[] = []
        for (const s of steps) {
          if (/^\s*(select|with|pragma|explain|values)\b/i.test(s.sql) || /\breturning\b/i.test(s.sql)) out.push(await read(s))
          else out.push({ columns: [], types: [], rows: [], changed: (await prep(s).run()).meta?.changes ?? null })
        }
        return out
      }
      // A batch is one transaction, and only an error undoes it. So each change is
      // followed by a statement that fails when it changed anything but its row.
      try {
        const done = await db.batch(steps.flatMap((s) => [prep(s), db.prepare(`SELECT CASE changes() WHEN ${Number(s.expect)} THEN 1 ${s.orNone ? 'WHEN 0 THEN 1 ' : ''}ELSE json('{') END`)]))
        return steps.map((_, i) => ({ columns: [], types: [], rows: [], changed: done[i * 2].meta?.changes ?? null }))
      } catch (e) {
        if (/malformed JSON/.test(String(e))) throw new ExpectError(1, 0)
        throw e
      }
    },
  }
}

/** The storage of a Cloudflare Durable Object. Every run is a transaction, and one that only reads is undone. */
export function durableObject(storage: any): Driver {
  const undo = {}
  const one = (s: Step): Raw => {
    const cursor = storage.sql.exec(s.sql, ...bind(s.params))
    const rows: Cell[][] = []
    if (s.max !== 0) {
      for (const r of cursor.raw()) {
        rows.push(r.map(toCell))
        if (rows.length === s.max) break
      }
    }
    if (cursor.columnNames.length) return { columns: cursor.columnNames, types: [], rows, changed: null }
    const changed = Number([...storage.sql.exec('SELECT changes()').raw()][0][0])
    checkStep(s, changed)
    return { columns: [], types: [], rows, changed }
  }
  return {
    dialect: 'sqlite',
    host: 'Durable Object',
    version: 'SQLite',
    apart: true,
    async run(steps, { mode }) {
      let out: Raw[] = []
      try {
        storage.transactionSync(() => {
          out = steps.map(one)
          if (mode === 'read') throw undo
        })
      } catch (e) {
        if (e !== undo) throw e
      }
      return out
    },
  }
}
