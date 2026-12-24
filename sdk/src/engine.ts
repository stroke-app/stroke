/** Answers the page's calls from one database, whatever kind it is. */
import type { Driver, Raw, RunOptions, Step } from './drivers/types.ts'
import { catalogs, cell, count, highestRowid, indexes, insert, markCut, page, readIndexes, remove, sqliteCounts, update, version, type Table } from './dialects.ts'
import type { Cell, Change, CountResult, Dialect, Index, Info, QueryResult, RowsRequest, RowsResult, SchemaTable, Scope, Structure, Values } from './protocol.ts'
import { StudioError } from './error.ts'
import { isCondition, kindOf, splitSql } from './sql.ts'

/** How long the catalog is trusted to check a call against. The page asks for a fresh one when it loads or reloads. */
const FRESH = 30_000
/** Counting more rows than this makes every page wait, so the planner's estimate stands in. */
const EXACT = 100_000

export interface EngineOptions {
  timeout: number
  maxRows: number
  /** Tables the studio must not show. */
  hidden: (schema: string, table: string) => boolean
}

export interface Ran {
  sql: string
  params?: unknown[]
}

export interface Engine {
  dialect: Dialect
  info(): Promise<Pick<Info, 'engine' | 'database' | 'host' | 'version'>>
  schema(): Promise<{ tables: SchemaTable[] }>
  structure(b: Scope): Promise<Structure>
  indexes(): Promise<{ indexes: Record<string, Index[]> }>
  rows(b: RowsRequest, signal?: AbortSignal): Promise<RowsResult & { total: null; estimated: boolean }>
  count(b: Scope & { exact?: boolean }, signal?: AbortSignal): Promise<CountResult>
  cell(b: { schema: string; table: string; key: Values; column: string }): Promise<{ value: Cell }>
  save(b: { changes: Change[]; dry?: boolean }, ran: (s: Ran[]) => void): Promise<{ rowCount: number; sql?: string[] }>
  query(b: { sql: string; max?: number }, write: boolean, ran: (s: Ran[]) => void, signal?: AbortSignal): Promise<QueryResult>
  close(): Promise<void> | void
}

export function createEngine(driver: Driver, o: EngineOptions): Engine {
  const d = driver.dialect
  let catalog: Promise<Map<string, Table>> | null = null
  let at = 0

  const run = async (steps: Step[], mode: RunOptions['mode'], signal?: AbortSignal, sticky = false) => {
    signal?.throwIfAborted()
    return driver.run(steps, { mode, timeout: o.timeout, sticky, signal })
  }
  const one = async (step: Step, signal?: AbortSignal) => (await run([step], 'read', signal))[0]!

  function load(force = false) {
    if (!force && catalog && Date.now() - at < FRESH) return catalog
    at = Date.now()
    const mine: Promise<Map<string, Table>> = (async () => {
      const c = catalogs[d]
      const tables = c.read((await run(c.steps, 'read')).map((r) => r.rows)).filter((t) => !o.hidden(t.schema, t.name))
      return new Map(tables.map((t) => [`${t.schema}\0${t.name}`, t]))
    })()
    catalog = mine
    mine.catch(() => {
      if (catalog === mine) catalog = null
    })
    return mine
  }

  async function table(schema: unknown, name: unknown): Promise<Table> {
    const id = `${String(schema)}\0${String(name)}`
    // Made since the catalog was read, perhaps: look once more before saying no.
    const t = (await load()).get(id) ?? (Date.now() - at > 1000 ? (await load(true)).get(id) : undefined)
    if (!t) throw new StudioError(`No table ${String(schema)}.${String(name)}.`, 404)
    return t
  }

  function check(s: Scope) {
    if (s.where?.trim() && !isCondition(s.where, d)) throw new StudioError('That is not one condition: check the brackets and quotes, and leave out any semicolon.')
  }

  async function sqliteRows(tables: Table[]) {
    if (!tables.length) return
    const few = (await run(sqliteCounts(tables), 'read')).flatMap((r) => r.rows[0] ?? [])
    const real = tables.filter((t) => t.kind === 'table')
    const big = real.filter((t, i) => (t.rows = Number(few[i] ?? 0)) > 200)
    await Promise.all(big.map((t) => one(highestRowid(t)).then((r) => (t.rows = Number(r.rows[0]?.[0] ?? 201)), () => (t.rows = null))))
  }

  const writeTo = async (c: Change) => {
    const t = await table(c.schema, c.table)
    if (t.kind === 'view') throw new StudioError(`${t.name} is a view.`)
    return t
  }
  const changeStep = async (c: Change, plain?: boolean): Promise<Step> => {
    const t = await writeTo(c)
    if (c.op === 'update') return update(d, t, obj(c.key), obj(c.set), plain)
    if (c.op === 'delete') return remove(d, t, obj(c.key), plain)
    throw new StudioError('Unknown change.')
  }

  return {
    dialect: d,
    async info(): Promise<Pick<Info, 'engine' | 'database' | 'host' | 'version'>> {
      const [db, v] = driver.version ? [] : ((await one(version[d])).rows[0] ?? [])
      const text = String(v ?? '')
      return {
        engine: d,
        database: String(db || driver.database || ''),
        host: driver.host ?? '',
        version: driver.version ?? (d === 'postgres' ? `PostgreSQL ${text.split(' ')[0]}` : d === 'sqlite' ? `SQLite ${text}` : /maria/i.test(text) ? `MariaDB ${text.split('-')[0]}` : `MySQL ${text.split('-')[0]}`),
      }
    },
    async schema(): Promise<{ tables: SchemaTable[] }> {
      const tables = [...(await load(true)).values()]
      if (d === 'sqlite') await sqliteRows(tables)
      return { tables: tables.map(({ byName: _b, key: _k, ...t }) => t) }
    },
    async structure(b: Scope): Promise<Structure> {
      const t = await table(b.schema, b.table)
      const idx = readIndexes(d, (await one(indexes(d, t))).rows)
      return { columns: t.columns, indexes: Object.values(idx)[0] ?? [], foreignKeys: t.foreignKeys }
    },
    async indexes() {
      const [seen, r] = await Promise.all([load(), one(indexes(d))])
      const all = readIndexes(d, r.rows)
      // Only of the tables this studio shows.
      return { indexes: Object.fromEntries([...seen.values()].map((t) => `${t.schema}.${t.name}`).filter((id) => all[id]).map((id) => [id, all[id]!])) }
    },
    async rows(b: RowsRequest, signal?: AbortSignal): Promise<RowsResult & { total: null; estimated: boolean }> {
      check(b)
      const t = await table(b.schema, b.table)
      const r = await one(page(d, t, b), signal)
      const cut = b.full ? [] : markCut(r.rows)
      return { columns: r.columns, types: t.columns.length ? t.columns.map((c) => c.type) : r.types, rows: r.rows, total: null, estimated: false, ...(cut.length ? { cut } : {}) }
    },
    async count(b: Scope & { exact?: boolean }, signal?: AbortSignal): Promise<CountResult> {
      check(b)
      const t = await table(b.schema, b.table)
      const plain = !b.filters?.length && !b.search?.trim() && !b.where?.trim()
      if (b.exact) return { total: Number((await one(count(d, t, b), signal)).rows[0]![0]), estimated: false }
      if (plain && t.kind === 'table' && (t.rows ?? 0) > EXACT) return { total: t.rows!, estimated: true }
      const n = Number((await one(count(d, t, b, EXACT + 1), signal)).rows[0]![0])
      return n > EXACT ? { total: EXACT, estimated: true } : { total: n, estimated: false }
    },
    async cell(b: { schema: string; table: string; key: Values; column: string }) {
      const t = await table(b.schema, b.table)
      const r = await one(cell(d, t, obj(b.key), String(b.column)))
      if (!r.rows.length) throw new StudioError('That row is gone.', 404)
      return { value: r.rows[0]![0]! }
    },
    async save(b: { changes: Change[]; dry?: boolean }, ran: (s: Ran[]) => void): Promise<{ rowCount: number; sql?: string[] }> {
      if (!Array.isArray(b.changes) || !b.changes.length) throw new StudioError('Expected changes.')
      if (b.changes.length > 5000) throw new StudioError('Save at most 5,000 changes at once.')
      const steps: Step[] = []
      // Rows with the same columns go in together: a file of 1,000 is a few round trips, not 1,000.
      const most = driver.textOnly ? 100 : d === 'sqlite' ? 900 : 5000
      let batch: Values[] = []
      let at = ''
      let into: Change | undefined
      const flush = async () => {
        if (batch.length) steps.push(insert(d, await writeTo(into!), batch, b.dry))
        batch = []
      }
      for (const x of b.changes) {
        const c = obj(x) as unknown as Change
        if (c.op !== 'insert') {
          await flush()
          steps.push(await changeStep(c, b.dry))
          continue
        }
        const names = Object.keys(obj(c.values))
        const same = JSON.stringify([c.schema, c.table, names])
        if (same !== at || !names.length || (batch.length + 1) * names.length > most) await flush()
        at = same
        into = c
        batch.push(c.values)
      }
      await flush()
      if (b.dry) return { sql: steps.map((s) => s.sql), rowCount: 0 }
      ran(steps)
      const done = await run(steps, 'write')
      return { rowCount: done.reduce((n, r) => n + (r.changed ?? 0), 0) }
    },
    async query(b: { sql: string; max?: number }, write: boolean, ran: (s: Ran[]) => void, signal?: AbortSignal): Promise<QueryResult> {
      if (typeof b.sql !== 'string') throw new StudioError('Expected sql.')
      const list = splitSql(b.sql, d)
      if (!list.length) throw new StudioError('Nothing to run.')
      const kinds = list.map((s) => kindOf(s.text, d))
      if (!write) {
        if (list.length > 1) throw new StudioError('This studio is read-only: run one statement at a time.')
        if (!kinds[0]!.reads) throw new StudioError('This studio is read-only: run SELECT, WITH, EXPLAIN or SHOW.', 403)
      }
      if (driver.apart && kinds.some((k) => /^(begin|start|savepoint)$/.test(k.verb))) throw new StudioError('This database gets each statement on its own, so a transaction can\'t be opened here. Edits in the grid are saved together.')
      ran(list.map((s) => ({ sql: s.text })))
      const max = Math.min(o.maxRows, Math.max(1, Math.floor(Number(b.max)) || o.maxRows))
      const steps: Step[] = list.map((s, i) => ({ sql: s.text, ...(kinds[i]!.pages ? { max: max + 1 } : {}) }))
      const start = performance.now()
      let last: Raw
      const failed = (e: any, from: number) => {
        // The database counts from its own statement; the editor from the whole text.
        const shift = kinds[0]!.pages && list.length === 1 && d === 'postgres' ? 'DECLARE stroke_studio NO SCROLL CURSOR FOR '.length : 0
        let n = Number(e?.position) - shift
        // SQLite and MySQL quote the text they stopped at. Where it is there once, that is the place.
        const near = /near (?:"([^"]+)"|'([\s\S]+)' at line)/.exec(e?.message)
        const word = near?.[1] ?? near?.[2]
        const text = list.length === 1 ? list[0]!.text : b.sql
        if (!n && word && text.indexOf(word) === text.lastIndexOf(word)) n = text.indexOf(word) + 1
        if (n > 0) Object.defineProperty(e, 'position', { value: n + from, configurable: true })
        return e
      }
      try {
        if (list.length === 1 && kinds[0]!.reads) last = (await run(steps, write && kinds[0]!.verb !== 'explain' ? 'write' : 'read', signal))[0]!
        else {
          // A row limit here would need a transaction, which the text may be managing itself.
          const sticky = kinds.some((k) => /^(set|begin|start|prepare|listen|lock|use|declare|discard|reset|load|savepoint|handler|create)$/.test(k.verb))
          last = (await run(steps.map((s) => ({ sql: s.sql })), 'raw', signal, sticky)).at(-1)!
          catalog = null
        }
      } catch (e) {
        throw failed(e, list.length === 1 ? list[0]!.from : (list[(e as any)?.step]?.from ?? 0))
      }
      const more = last.rows.length > max
      return {
        columns: last.columns,
        types: last.types,
        rows: more ? last.rows.slice(0, max) : last.rows,
        rowCount: last.changed,
        command: last.command ?? kinds.at(-1)!.verb.toUpperCase(),
        durationMs: Math.round((performance.now() - start) * 10) / 10,
        ...(more ? { more } : {}),
      }
    },
    close: () => driver.close?.(),
  }
}

function obj(v: unknown): Values {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new StudioError('Expected an object.')
  return v as Values
}
