/** The page's side of every call. */
import type { Change, Column, CountResult, ErrorBody, Info, QueryResult, Result, RowsRequest, RowsResult, SchemaTable, Scope, Structure, TableRef, Values } from '../src/protocol.ts'

/** Sends one call and gives the answer, or throws an `ApiError`. */
export type Transport = (name: string, body: unknown, signal?: AbortSignal) => Promise<any>

/** What went wrong, out of the JSON some services wrap it in: `D1 API error 400: {"errors":[{"message":"no such column: x"}]}`. */
function plain(message: string): string {
  const json = /\{[\s\S]*\}/.exec(message)?.[0]
  if (!json) return message
  try {
    const o = JSON.parse(json)
    const said = o.errors?.[0]?.message ?? o.error?.message ?? o.message ?? o.error
    return typeof said === 'string' && said ? said.replace(/(: | at offset \d+: )SQLITE_ERROR$/, '') : message
  } catch {
    return message
  }
}

export class ApiError extends Error {
  status: number
  info: Partial<ErrorBody>
  /** Nothing answered: the server stopped, or the network did. */
  offline: boolean
  constructor(message: string, status = 0, info: Partial<ErrorBody> = {}, offline = false) {
    super(plain(message))
    this.status = status
    this.info = info
    this.offline = offline
  }
}

/** What may be sent twice without doing anything twice. */
const READS = /^(info|schema|tables|columns|structure|indexes|rows|count|cell)$/
/** A wait that ends early when nobody is waiting any more. */
const rest = (ms: number, signal?: AbortSignal) => new Promise<void>((done) => {
  const t = setTimeout(done, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); done() }, { once: true })
})

/**
 * Calls `<base>/api/<name>` on the server that sent the page. `early`: answers
 * already on their way, by call and body, each used once. A read that gets no
 * answer, or a proxy's, is asked for twice more, a little later each time and
 * never all at one moment. A write never is.
 */
export function http(base: string, headers: Record<string, string> = {}, early: Record<string, Promise<Response>> = {}): Transport {
  return async (name, body, signal) => {
    const text = JSON.stringify(body)
    let sent: Promise<Response> | undefined = early[name + text]
    delete early[name + text]
    let r: Response
    for (let again = READS.test(name) ? 2 : 0; ; again--) {
      try {
        r = await (sent ?? fetch(`${base}api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: text, signal }))
        if (!again || r.status < 502 || r.status > 504) break
      } catch (e) {
        if (signal?.aborted) throw e
        if (!again) throw new ApiError("The server isn't answering.", 0, {}, true)
      }
      sent = undefined
      await rest((3 - again) * 250 * (0.5 + Math.random()), signal)
    }
    const data = await r.json().catch((e) => {
      if (signal?.aborted) throw e
      // Cut off on the way, or a page from something in between.
      if (r.ok) throw new ApiError("The server's answer can't be read.", 0, {}, true)
      return {}
    })
    if (!r.ok) throw new ApiError(data.error || `The server answered ${r.status}.`, r.status, data)
    return data
  }
}

const flat = <T extends Result>(r: T): T => {
  for (const row of r.rows ?? []) for (let i = 0; i < row.length; i++) if (row[i] !== null && typeof row[i] === 'object') row[i] = JSON.stringify(row[i])
  return r
}

/**
 * The calls as the page makes them. Bridges from before 0.4 and studios shared
 * from the desktop app know fewer: their `features` say so, and each missing
 * one is put together from what they have.
 */
export class Api {
  send: Transport
  features: Set<string> = new Set()
  constructor(send: Transport) {
    this.send = send
  }
  has(f: string): boolean {
    return this.features.has(f)
  }
  async info(): Promise<Info> {
    const i: Info = await this.send('info', {})
    this.features = new Set(i.features ?? [])
    // Every bridge has a console; only this package can turn it off.
    if (!this.has('schema')) this.features.add('query')
    return i
  }
  async schema(): Promise<SchemaTable[]> {
    if (this.has('schema')) return (await this.send('schema', {})).tables
    return ((await this.send('tables', {})) as TableRef[]).map((t) => ({ ...t, columns: [], foreignKeys: [] }))
  }
  async structure(schema: string, table: string): Promise<Structure> {
    if (this.has('structure')) return this.send('structure', { schema, table })
    const columns: Column[] = await this.send('columns', { schema, table })
    return { columns, indexes: [], foreignKeys: [] }
  }
  async rows(o: RowsRequest, signal?: AbortSignal): Promise<RowsResult & { total?: number | null; estimated?: boolean }> {
    if (this.has('filters')) return this.send('rows', o, signal)
    // Older ones take one sort, and send JSON columns as objects.
    return flat(await this.send('rows', { ...o, sort: o.sort?.[0] ?? null }, signal))
  }
  count(o: Scope & { exact?: boolean }, signal?: AbortSignal): Promise<CountResult> {
    return this.send('count', o, signal)
  }
  async save(changes: Change[], dry = false): Promise<{ rowCount: number; sql?: string[] }> {
    if (this.has('save')) return this.send('save', { changes, dry })
    let rowCount = 0
    for (const c of changes) {
      const at = { schema: c.schema, table: c.table }
      const r = c.op === 'insert' ? await this.send('insert', { ...at, values: c.values }) : c.op === 'update' ? await this.send('update', { ...at, key: c.key, set: c.set }) : await this.send('delete', { ...at, keys: [c.key] })
      rowCount += r.rowCount
    }
    return { rowCount }
  }
  async cell(schema: string, table: string, key: Values, column: string): Promise<Result['rows'][0][0]> {
    return (await this.send('cell', { schema, table, key, column })).value
  }
  async query(sql: string, signal?: AbortSignal): Promise<QueryResult> {
    const r = await this.send('query', { sql }, signal)
    return this.has('schema') ? r : flat(r)
  }
  get canEdit(): boolean {
    return this.has('save') || this.has('edit')
  }
}
