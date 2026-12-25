/** The rows of one table as the page holds them: loaded a part at a time, with edits kept apart until they are saved. */
import { batch, signal, type Signal } from '@preact/signals'
import type { Cell, Change, Column, Filter, RowsRequest, SchemaTable, Sort, Values } from '../src/protocol.ts'
import { ApiError } from './api.ts'
import { ident, literal } from './export.ts'
import { plural } from './parts.tsx'
import { api, complain, find, idOf, info, keyOf, learn, reloadTables, paging, tables, toast, toasts, tabs, unsaved, type TableView } from './state.ts'

const FIRST = 100
const NEXT = 400

/* Rows asked for before they are needed: the table under the pointer, the page after this one. */
type Answer = Awaited<ReturnType<typeof api.rows>>
let ahead: { text: string; at: number; busy: AbortController; rows: Promise<Answer> } | null = null
/** How old they may be when they are shown. */
const FRESH = 5000
/** Asks for them. One at a time: the pointer has moved on from what it asked for before, so that is called off, at the database too. */
function early(o: RowsRequest): void {
  const text = JSON.stringify(o)
  if (ahead?.text === text && Date.now() - ahead.at < FRESH) return
  ahead?.busy.abort()
  const busy = new AbortController()
  const mine = (ahead = { text, at: Date.now(), busy, rows: api.rows(o, busy.signal) })
  mine.rows.catch(() => { if (ahead === mine) ahead = null })
}
/** Those, when they were asked for with the same words, or a new answer. */
function ask(o: RowsRequest, signal: AbortSignal): Promise<Answer> {
  const got = ahead
  if (got?.text !== JSON.stringify(o) || Date.now() - got.at > FRESH) return api.rows(o, signal)
  ahead = null
  signal.addEventListener('abort', () => got.busy.abort(), { once: true })
  return got.rows.catch(() => { signal.throwIfAborted(); return api.rows(o, signal) })
}
/** The first rows of a table that is likely to be opened next. Not of a view, which may take long to work out. */
export function ready(t: SchemaTable): void {
  if (t.kind !== 'table' || !api.has('filters') || tabs.value.some((x) => x.id === idOf(t.schema, t.name))) return
  early(first(t.schema, t.name))
}
/** What a table's tab asks for when it opens. */
export const first = (schema: string, table: string): RowsRequest => ({ schema, table, limit: paging.value || FIRST, sort: [] })
/** They may have changed since. */
export const forget = (): void => { ahead?.busy.abort(); ahead = null }

export const LOST = 'That row is no longer in this list.'

export class Rows {
  id: string
  schema: string
  name: string
  columns: Column[] = []
  rows: Cell[][] = []
  /** `row,column` of values that are only here in part. */
  cut: Set<string> = new Set()
  done = false
  /** How many rows come before this page. */
  from: Signal<number> = signal(0)
  /** The last load kept its place in the list. */
  kept = false
  private busy: AbortController | null = null

  sort: Signal<Sort[]>
  filters: Signal<Filter[]>
  search: Signal<string> = signal('')
  where: Signal<string> = signal('')
  loading: Signal<boolean> = signal(true)
  error: Signal<string> = signal('')
  /** Goes up when the grid has to draw again. */
  tick: Signal<number> = signal(0)
  /** Goes up when the rows are other rows. */
  fresh: Signal<number> = signal(0)
  total: Signal<{ n: number; about: boolean } | null> = signal(null)

  /** Edits by row: a loaded row's number, and new rows from -1 down. */
  edits: Map<number, Values> = new Map()
  gone: Set<number> = new Set()
  added: number[] = []
  private undo: (() => void)[] = []
  private last = 0
  changes: Signal<number> = signal(0)
  saving: Signal<boolean> = signal(false)
  /** The key of the row someone is typing in: not an edit yet, but it may become one. */
  private typing = ''
  /** A newer list was there, but without a row that has edits. It is read once they are done with. */
  private stale = false

  constructor(id: string, schema: string, name: string, view: TableView = {}) {
    this.id = id
    this.schema = schema
    this.name = name
    this.sort = signal(view.sort ?? [])
    this.filters = signal(view.filters ?? [])
    this.columns = this.table?.columns ?? []
  }

  get table(): SchemaTable | undefined {
    return find(this.schema, this.name)
  }
  get key(): string[] {
    return keyOf(this.columns)
  }
  get editable(): boolean {
    return api.canEdit && this.table?.kind === 'table' && this.key.length > 0
  }
  /** Why it can't be edited, for the person to read. */
  get why(): string {
    if (this.editable) return ''
    if (!api.canEdit) return 'This studio can only read'
    if (this.table?.kind === 'view') return 'A view, so read-only'
    return 'No primary key, so rows can only be changed with SQL'
  }

  /** Text to look for, as a condition: a bridge that doesn't search by itself takes one. */
  private wanted(): string {
    const e = info.value?.engine ?? ''
    const as = /mysql|maria/.test(e) ? 'CHAR' : /mssql/.test(e) ? 'NVARCHAR(4000)' : /oracle/.test(e) ? 'VARCHAR2(4000)' : /clickhouse|spanner|bigquery/.test(e) ? 'STRING' : 'TEXT'
    const text = this.search.value.trim().toLowerCase()
    const like = literal(`%${text.replace(/[%_!]/g, '!$&')}%`) + (/[%_!]/.test(text) ? " ESCAPE '!'" : '')
    const over = this.columns.filter((c) => !/blob|bytea|binary|image|vector|geo/i.test(c.type))
    return over.length ? `(${over.map((c) => `LOWER(CAST(${ident(c.name)} AS ${as})) LIKE ${like}`).join(' OR ')})` : ''
  }

  private scope() {
    const find = this.search.value.trim()
    if (find && !api.has('filters')) return { schema: this.schema, table: this.name, where: this.wanted() }
    return {
      schema: this.schema,
      table: this.name,
      ...(this.filters.value.length ? { filters: this.filters.value } : {}),
      ...(this.search.value.trim() ? { search: this.search.value } : {}),
      ...(this.where.value.trim() ? { where: this.where.value } : {}),
    }
  }

  /** From the start, or from row `from` on. With `keep`, the same page, or as many rows as there were, so the place in the list is still there. */
  async reload(keep = false, from = keep && paging.value ? this.from.value : 0, again = false): Promise<void> {
    this.busy?.abort()
    const busy = (this.busy = new AbortController())
    const page = paging.value
    const limit = page || (keep ? Math.min(1000, Math.max(FIRST, this.rows.length)) : FIRST)
    const turned = from !== this.from.value
    this.loading.value = true
    if (!this.columns.length) {
      try {
        this.columns = await learn(this.schema, this.name)
      } catch { /* the rows say what is wrong */ }
    }
    try {
      const o = this.page(from, limit)
      const r = await ask(o, busy.signal)
      if (busy.signal.aborted) return
      // Past the end: rows were deleted, or the last page was full.
      if (from && !r.rows.length) return void this.reload(false, again ? 0 : Math.max(0, from - limit), true)
      // Edits made while this was on its way belong to rows, not to places in the list.
      const held = [...new Set([...this.edits.keys(), ...this.gone])].filter((id) => id >= 0).map((id) => [id, this.keyText(this.rows[id]!)] as const)
      const now = new Map(r.rows.map((row, i) => [this.keyText(row, r.columns), i]))
      this.loading.value = false
      this.error.value = ''
      // A row may have sorted to where nothing is loaded. Better the list as it was than an edit thrown away.
      this.stale = held.some((h) => !now.has(h[1])) || (!!this.typing && !now.has(this.typing))
      if (this.stale) return void this.count(busy.signal)
      this.names = r.columns
      this.kept = keep
      this.rows = r.rows
      if (held.length) {
        const to = new Map(held.flatMap(([id, key]) => (now.has(key) ? [[id, now.get(key)!] as const] : [])))
        this.move(to)
        this.undo = []
        this.changed()
        if (to.size < held.length) complain('Not kept', LOST)
      }
      this.cut = new Set((r.cut ?? []).map((x) => x.join()))
      this.done = r.rows.length < limit
      batch(() => { this.from.value = from; this.fresh.value++ })
      if (this.done) this.total.value = { n: from + r.rows.length, about: false }
      else if (turned && !again && this.total.value) { /* counted already */ }
      else if (r.total != null) this.total.value = { n: r.total, about: !!r.estimated }
      else void this.count(busy.signal)
    } catch (e) {
      if (busy.signal.aborted) return
      this.loading.value = false
      this.error.value = e instanceof Error ? e.message : String(e)
      if ((e as any)?.status === 401) complain('Signed out', e)
    } finally {
      if (this.busy === busy) this.busy = null
    }
  }
  private page(from: number, limit: number): RowsRequest {
    return { ...this.scope(), limit, ...(!from ? { sort: this.sort.value } : from === this.from.value + this.rows.length ? this.next(from) : { sort: this.sort.value, offset: from }) }
  }
  /** The page that starts after `from` rows, asked for before it is turned to. */
  peek(from: number): void {
    if (paging.value && from >= 0 && !this.busy && api.has('filters')) early(this.page(from, paging.value))
  }
  /** Rows have other numbers now. What has none is gone, and new rows keep theirs. */
  private move(to: Map<number, number>) {
    this.edits = new Map([...this.edits].flatMap(([id, e]) => { return id < 0 ? [[id, e]] : to.has(id) ? [[to.get(id)!, e]] : [] }))
    this.gone = new Set([...this.gone].flatMap((id) => to.get(id) ?? []))
  }
  /** Columns as the rows have them, which for an older bridge may be all there is. */
  names: string[] = []

  private async count(signal: AbortSignal) {
    if (!api.has('count')) return
    if (!this.kept) this.total.value = null
    try {
      const c = await api.count(this.scope(), signal)
      if (!signal.aborted) this.total.value = { n: c.total, about: c.estimated }
    } catch { /* the rows are what matters */ }
  }
  async countAll(): Promise<void> {
    try {
      const c = await api.count({ ...this.scope(), exact: true })
      this.total.value = { n: c.total, about: false }
    } catch (e) {
      complain('Not counted', e)
    }
  }

  async more(): Promise<void> {
    if (paging.value || this.done || this.busy || this.error.value || this.loading.value) return
    const busy = (this.busy = new AbortController())
    const from = this.rows.length
    try {
      const r = await api.rows({ ...this.scope(), ...this.next(from), limit: NEXT }, busy.signal)
      if (busy.signal.aborted) return
      for (const row of r.rows) this.rows.push(row)
      for (const [a, b] of r.cut ?? []) this.cut.add(`${a + from},${b}`)
      this.done = r.rows.length < NEXT
      if (this.done) this.total.value = { n: this.rows.length, about: false }
      this.tick.value++
    } catch (e) {
      // Not again and again while the list is at its end; a reload starts over.
      if (!busy.signal.aborted) {
        this.done = true
        complain('No more rows', e)
      }
    } finally {
      if (this.busy === busy) this.busy = null
    }
  }
  private next(from: number, rows = this.rows): Pick<RowsRequest, 'sort' | 'offset' | 'after'> {
    const last = rows.at(-1)
    const after = last && this.key.length && !this.sort.value.length ? this.keyFor(last) : undefined
    return { sort: this.sort.value, offset: from, ...(after ? { after } : {}) }
  }

  /* What the grid shows: new rows first, then the loaded ones. */
  count_(): number {
    return this.added.length + this.rows.length
  }
  /** The number edits are kept under, for row `r` of the grid. */
  row(r: number): number {
    return r < this.added.length ? this.added[r]! : r - this.added.length
  }
  original(id: number, c: number): Cell | undefined {
    return id < 0 ? undefined : this.rows[id]?.[c]
  }
  cell(r: number, c: number): Cell | undefined {
    const id = this.row(r)
    const e = this.edits.get(id)
    const n = this.names[c]!
    return e && n in e ? (e[n] as Cell) : this.original(id, c)
  }
  state(r: number, c: number): string {
    const id = this.row(r)
    return `${id < 0 ? 'n' : ''}${this.gone.has(id) ? 'x' : ''}${id >= 0 && this.edits.get(id)?.[this.names[c]!] !== undefined ? 'e' : ''}${this.cut.has(`${id},${c}`) ? 'c' : ''}`
  }
  label(r: number): string {
    const id = this.row(r)
    return id < 0 ? '+' : String(id + 1 + this.from.value)
  }
  private keyFor(row: Cell[]): Values {
    return Object.fromEntries(this.key.map((k) => [k, row[this.names.indexOf(k)]]))
  }

  private keyText(row: Cell[], names = this.names) {
    return JSON.stringify(this.key.map((k) => row[names.indexOf(k)]))
  }
  /** Says which row is being typed in, or that none is any more. */
  type(r: number | null): void {
    const row = r === null || !this.editable ? undefined : this.rows[this.row(r)]
    this.typing = row ? this.keyText(row) : ''
    this.settle()
  }
  private settle() {
    if (this.stale && !this.typing && !this.changes.peek() && !this.saving.peek()) void this.reload(true)
  }
  /** Follows a row while the list may be read again under it: gives where it is in the grid now, or -1. */
  hold(r: number): () => number {
    const id = this.row(r)
    const row = this.rows[id]
    const key = row && this.keyText(row)
    return () => {
      if (id < 0) return this.added.indexOf(id)
      const i = row ? this.rows.findIndex((x) => this.keyText(x) === key) : -1
      return i < 0 ? i : i + this.added.length
    }
  }

  /** The whole value, fetched when only the start of it is here. */
  async whole(r: number, c: number): Promise<Cell | undefined> {
    const id = this.row(r)
    if (this.cut.has(`${id},${c}`) && this.edits.get(id)?.[this.names[c]!] === undefined) {
      if (!this.key.length) throw new Error('Only the start of this value is loaded, and without a primary key the rest can only be read with SQL.')
      const row = this.rows[id]!
      row[c] = await api.cell(this.schema, this.name, this.keyFor(row), this.names[c]!)
      if (this.rows[id] === row) this.cut.delete(`${id},${c}`)
    }
    return this.cell(r, c)
  }

  /* Edits */
  private changed() {
    let n = this.gone.size
    for (const [id, e] of this.edits) if (id >= 0 && !this.gone.has(id)) n += Object.keys(e).length ? 1 : 0
    n += this.added.length
    this.changes.value = n
    this.tick.value++
    unsaved.value = { ...unsaved.value, [this.id]: n }
    this.settle()
  }
  /** Several cells at once are one step to undo. */
  put(cells: [r: number, c: number, v: Cell | undefined][]): void {
    const before: [number, string, boolean, unknown][] = []
    for (let [r, c, v] of cells) {
      const id = this.row(r)
      const n = this.names[c]
      const col = this.columns.find((x) => x.name === n)
      if (r < 0 || r >= this.count_() || !n || !col || col.generated) continue
      if (id < 0 && this.saving.peek()) return toast('That row is being saved')
      const e = this.edits.get(id) ?? {}
      before.push([id, n, n in e, e[n]])
      const was = this.original(id, c)
      // A SQLite column without a type keeps what it is given, so a number stays one.
      if (typeof was === 'number' && typeof v === 'string' && /^(any|blob)?$/i.test(col.type) && v === String(Number(v))) v = Number(v)
      // Back to what it was is not an edit.
      if (v === undefined || (id >= 0 && !this.cut.has(`${id},${c}`) && (v === was || (v !== null && was !== null && String(v) === String(was))))) delete e[n]
      else e[n] = v
      if (Object.keys(e).length) this.edits.set(id, e)
      else this.edits.delete(id)
    }
    if (!before.length) return
    this.undo.push(() => {
      for (const [id, n, had, v] of before) {
        const e = this.edits.get(id) ?? {}
        if (had) e[n] = v
        else delete e[n]
        if (Object.keys(e).length) this.edits.set(id, e)
        else this.edits.delete(id)
      }
    })
    this.changed()
  }
  add(values: Values = {}): void {
    const id = --this.last
    this.added = [id, ...this.added]
    if (Object.keys(values).length) this.edits.set(id, values)
    this.undo.push(() => {
      this.added = this.added.filter((x) => x !== id)
      this.edits.delete(id)
    })
    this.changed()
  }
  /** Marks rows to be deleted, or takes the mark off when all of them have it. */
  remove(rs: number[]): void {
    const ids = rs.map((r) => this.row(r))
    const real = ids.filter((id) => id >= 0)
    const off = real.length > 0 && real.every((id) => this.gone.has(id))
    const gone = new Set(this.gone)
    const added = this.added
    this.undo.push(() => {
      this.gone = gone
      this.added = added
    })
    this.gone = new Set(gone)
    for (const id of real) off ? this.gone.delete(id) : this.gone.add(id)
    this.added = added.filter((id) => !ids.includes(id))
    this.changed()
  }
  undoLast(): void {
    this.undo.pop()?.()
    this.changed()
  }
  discard(): void {
    this.edits.clear()
    this.gone.clear()
    this.added = []
    this.undo = []
    this.changed()
  }

  pending(): Change[] {
    const at = { schema: this.schema, table: this.name }
    const out: Change[] = []
    for (const id of this.gone) out.push({ op: 'delete', ...at, key: this.keyFor(this.rows[id]!) })
    for (const [id, set] of this.edits) if (id >= 0 && !this.gone.has(id)) out.push({ op: 'update', ...at, key: this.keyFor(this.rows[id]!), set })
    for (const id of this.added.toReversed()) out.push({ op: 'insert', ...at, values: this.edits.get(id) ?? {} })
    return out
  }
  async save(): Promise<boolean> {
    const changes = this.pending()
    if (!changes.length || this.saving.value) return false
    this.saving.value = true
    forget()
    // What was wrong the last time is no longer news.
    toasts.value = toasts.value.filter((t) => !t.bad)
    const sent = new Map([...this.edits].map(([id, e]) => [id, { ...e }]))
    const { gone, added, rows } = this
    try {
      await api.save(changes)
      const counted = changes.some((c) => c.op !== 'update')
      // Only what was sent is done with. What was typed since stays. In another list by now, nothing of it is left.
      if (this.rows === rows) {
        for (const [id, was] of sent) {
          const row = rows[id]
          const e = this.edits.get(id) ?? {}
          for (const n in was) {
            const c = this.names.indexOf(n)
            if (!(n in e)) e[n] = row?.[c]
            else if (e[n] === was[n]) delete e[n]
            if (row) row[c] = was[n] as Cell
          }
          if (row && Object.keys(e).length) this.edits.set(id, e)
          else this.edits.delete(id)
        }
        this.without(gone)
      }
      this.added = this.added.filter((id) => !added.includes(id))
      this.undo = []
      this.changed()
      await this.reload(true)
      toast(`Saved ${plural(changes.length, 'change')}`)
      if (counted) void reloadTables()
      return true
    } catch (e) {
      // With no answer, or a proxy's, the save may have gone through before the line broke. Only new rows would be there twice.
      const twice = e instanceof ApiError && (e.offline || e.status > 501) && changes.some((c) => c.op === 'insert')
      complain(twice ? 'Perhaps not saved' : 'Not saved', twice ? `${e.message} The new rows may be in the table already: look before you save again.` : e)
      return false
    } finally {
      this.saving.value = false
      this.settle()
    }
  }
  /** Takes deleted rows out of the list. The ones below move up, with their edits. */
  private without(ids: Set<number>) {
    const to = new Map<number, number>()
    this.rows = this.rows.filter((_, id) => !ids.has(id) && to.set(id, to.size))
    this.move(to)
    this.cut = new Set([...this.cut].flatMap((x) => { const [id, c] = x.split(','); return to.has(+id!) ? `${to.get(+id!)},${c}` : [] }))
  }

  /** Every row that matches, read in parts straight from the database. */
  async *all(): AsyncGenerator<Cell[][]> {
    let last: Cell[][] = []
    for (let from = 0; ; from += last.length) {
      const o: RowsRequest = { ...this.scope(), ...(from ? this.next(from, last) : { sort: this.sort.value }), limit: 1000, full: true }
      last = (await api.rows(o)).rows
      yield last
      if (last.length < 1000) return
    }
  }

  /** Tables that point at this one, and the filter that finds the rows for row `id`. */
  pointers(id: number): { schema: string; name: string; columns: string[]; filters: Filter[] }[] {
    if (id < 0 || !this.rows[id]) return []
    const out = []
    for (const t of tables.value) {
      for (const f of t.foreignKeys) {
        if (f.refTable !== this.name || (f.refSchema || t.schema) !== this.schema) continue
        const filters: Filter[] = f.columns.map((column, i) => ({ column, op: 'eq', value: this.rows[id]![this.names.indexOf(f.refColumns[i] ?? '')] }))
        if (filters.every((x) => x.value != null)) out.push({ schema: t.schema, name: t.name, columns: f.columns, filters })
      }
    }
    return out
  }
}
