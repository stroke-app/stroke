/** What the page is showing. One studio per page, so plain module state. */
import { batch, computed, signal, type ReadonlySignal, type Signal } from '@preact/signals'
import type { Column, Filter, Info, SchemaTable, Sort } from '../src/protocol.ts'
import { Api, ApiError, type Transport } from './api.ts'
import type { Live } from './live.ts'

export interface TableView {
  sort?: Sort[]
  filters?: Filter[]
}
export type Tab =
  | { id: string; kind: 'table'; schema: string; name: string; view?: TableView }
  | { id: string; kind: 'sql'; title: string; text?: string; shared?: boolean }
  | { id: string; kind: 'diagram'; schema: string }

export interface Host {
  /** Where the browser keeps the settings. */
  store: string
  /** Where it keeps what belongs to this database: tabs, drafts, history. */
  place: string
  live?: Live
  /** A way out of the studio, shown when it can't open and in the menu. */
  leave?: { label: string; run: () => void }
  /** More for the menu, such as a link to an app. */
  links?: { label: string; href: string }[]
  /** What to say when it can't open. */
  trouble?: (error: ApiError) => { title: string; text: string }
  /** A table to show first: `schema.table` or a name. */
  open?: string
  /** Links on the logo and in the status bar. */
  home?: string
  /** The server is this package's own, so it knows every call. */
  new?: boolean
  /** Keep the open table in the address, so a link opens the same one. */
  address?: boolean
}

export let api: Api = null as unknown as Api
export let host: Host = { store: 'stroke-studio', place: 'stroke-studio' }

export const info: Signal<Info | null> = signal(null)
export const tables: Signal<SchemaTable[]> = signal([])
export const failure: Signal<ApiError | null> = signal(null)
export const needsLogin: Signal<boolean> = signal(false)
export const tabs: Signal<Tab[]> = signal([])
export const activeId: Signal<string> = signal('')
export const schemaPick: Signal<string> = signal('')
export const overlay: Signal<'palette' | 'keys' | null> = signal(null)

export const active: ReadonlySignal<Tab | undefined> = computed(() => tabs.value.find((t) => t.id === activeId.value))
export const schemas: ReadonlySignal<string[]> = computed(() => [...new Set(tables.value.map((t) => t.schema))])
export const schema: ReadonlySignal<string> = computed(() => {
  const all = schemas.value
  return all.includes(schemaPick.value) ? schemaPick.value : all.includes('public') ? 'public' : (all[0] ?? '')
})

/* Settings, kept in the browser. */
export interface Settings {
  theme: string
  sidebar: boolean
  side: number
  inspector: boolean
}
const DEFAULTS: Settings = { theme: '', sidebar: true, side: 240, inspector: false }
export const settings: Signal<Settings> = signal(DEFAULTS)
export function set(patch: Partial<Settings>): void {
  settings.value = { ...settings.value, ...patch }
  write(host.store, settings.value)
}

export function read<T>(key: string, or: T, where: 'localStorage' | 'sessionStorage' = 'localStorage'): T {
  try {
    const raw = globalThis[where].getItem(key)
    return raw ? (JSON.parse(raw) as T) : or
  } catch {
    return or
  }
}
export function write(key: string, value: unknown, where: 'localStorage' | 'sessionStorage' = 'localStorage'): void {
  try {
    globalThis[where].setItem(key, JSON.stringify(value))
  } catch { /* private mode, or full: it lasts until the page closes */ }
}

export const idOf = (s: string, n: string): string => `t:${s}.${n}`
export const find = (s: string, n: string): SchemaTable | undefined => tables.value.find((t) => t.schema === s && t.name === n)
/** `schema.table` exactly, else a table of that name anywhere: a person or an agent often says just "users". */
export function findRef(ref: string): SchemaTable | undefined {
  const l = ref.toLowerCase()
  const all = tables.value
  return all.find((t) => `${t.schema}.${t.name}` === ref) ?? all.find((t) => t.name === ref) ?? all.find((t) => t.name.toLowerCase() === l || `${t.schema}.${t.name}`.toLowerCase() === l)
}
export const keyOf = (columns: Column[]): string[] => columns.filter((c) => c.primaryKey).map((c) => c.name)

/** A phone: the sidebar covers the page, so it goes away once something is picked. */
const narrow = () => innerWidth <= 720

export function openTable(s: string, n: string, view?: TableView): void {
  if (narrow() && settings.value.sidebar) set({ sidebar: false })
  // A view of its own (rows that point at one row) gets its own tab.
  const id = view ? `${idOf(s, n)}?${JSON.stringify(view)}` : idOf(s, n)
  batch(() => {
    if (!tabs.value.some((t) => t.id === id)) add({ id, kind: 'table', schema: s, name: n, view })
    activeId.value = id
  })
}
export function openSql(text = '', title?: string): void {
  const n = tabs.value.filter((t) => t.kind === 'sql').length + 1
  const id = `q:${Date.now().toString(36)}`
  batch(() => {
    add({ id, kind: 'sql', title: title ?? `SQL ${n}`, text })
    activeId.value = id
  })
}
export function openDiagram(s: string): void {
  const id = `d:${s}`
  batch(() => {
    if (!tabs.value.some((t) => t.id === id)) add({ id, kind: 'diagram', schema: s })
    activeId.value = id
  })
}
export const SHARED = 'q:shared'
export function openShared(): void {
  batch(() => {
    if (!tabs.value.some((t) => t.id === SHARED)) add({ id: SHARED, kind: 'sql', title: 'Shared console', shared: true })
    activeId.value = SHARED
  })
}
/** Next to the tab it was opened from. */
function add(t: Tab) {
  const at = tabs.value.findIndex((x) => x.id === activeId.value)
  tabs.value = at < 0 ? [...tabs.value, t] : tabs.value.toSpliced(at + 1, 0, t)
}

/** Tabs with edits that aren't saved say so before they close. */
/** Goes up when rows may have changed outside their own tab: an import, or SQL that writes. */
export const touched: Signal<number> = signal(0)
export const unsaved: Signal<Record<string, number>> = signal({})
export function close(id: string): void {
  const n = unsaved.value[id]
  if (n && !confirm(`Close without saving ${n} change${n === 1 ? '' : 's'}?`)) return
  const i = tabs.value.findIndex((t) => t.id === id)
  if (i < 0) return
  batch(() => {
    const next = tabs.value.toSpliced(i, 1)
    tabs.value = next
    if (activeId.value === id) activeId.value = next[Math.min(i, next.length - 1)]?.id ?? ''
    const { [id]: _gone, ...rest } = unsaved.value
    unsaved.value = rest
  })
  try { sessionStorage.removeItem(`${host.place}:${id}`) } catch { /* nothing kept */ }
}

/** Older bridges list tables without their columns. They are read when a view needs them, and kept with the table. */
const asked = new Map<string, Promise<Column[]>>()
export function learn(s: string, n: string): Promise<Column[]> {
  const t = find(s, n)
  if (t?.columns.length) return Promise.resolve(t.columns)
  const id = `${s}.${n}`
  let p = asked.get(id)
  if (!p) {
    p = api.structure(s, n).then((r) => {
      tables.value = tables.value.map((x) => (x.schema === s && x.name === n ? { ...x, columns: r.columns, foreignKeys: r.foreignKeys } : x))
      return r.columns
    })
    asked.set(id, p)
    p.catch(() => {}).then(() => asked.delete(id))
  }
  return p
}
/** Names for the SQL editor to suggest: a few tables at a time, and not without end. */
export async function learnAll(): Promise<void> {
  const list = tables.value.filter((t) => !t.columns.length).slice(0, 80)
  for (let i = 0; i < list.length; i += 6) await Promise.allSettled(list.slice(i, i + 6).map((t) => learn(t.schema, t.name)))
}

/* Toasts */
export interface Toast { id: number; text: string; detail?: string; bad?: boolean; action?: { label: string; run: () => void } }
export const toasts: Signal<Toast[]> = signal([])
let seq = 0
export function toast(text: string, more: Partial<Toast> = {}): void {
  const t = { id: ++seq, text, ...more }
  toasts.value = [...toasts.value.slice(-2), t]
  setTimeout(() => drop(t.id), more.bad ? 9000 : 4000)
}
export const drop = (id: number): void => { toasts.value = toasts.value.filter((t) => t.id !== id) }
export function complain(what: string, e: unknown): void {
  if (e instanceof ApiError && e.status === 401) needsLogin.value = !!e.info.login
  toast(what, { detail: e instanceof Error ? e.message : String(e), bad: true })
}

export async function reloadTables(): Promise<void> {
  try {
    const known = new Map(tables.value.map((t) => [idOf(t.schema, t.name), t]))
    const next = await api.schema()
    tables.value = api.has('schema') ? next : next.map((t) => ({ ...t, columns: known.get(idOf(t.schema, t.name))?.columns ?? [], foreignKeys: known.get(idOf(t.schema, t.name))?.foreignKeys ?? [] }))
  } catch (e) {
    complain('Tables not reloaded', e)
  }
}

export async function load(): Promise<void> {
  failure.value = null
  try {
    // What it was the last time shows at once, and the rows are asked for right
    // away. The answers then correct whatever changed.
    const last = read<Seen | null>(`${host.place}:seen`, null, 'sessionStorage')
    if (last && !info.value) {
      api.features = new Set(last.info.features)
      show(last)
    }
    // Only an older bridge has to say what it is before it is asked for more.
    const [i, t] = host.new ? await Promise.all([api.info(), api.send('schema', {}).then((r) => r.tables as SchemaTable[])]) : [await api.info(), await api.schema()]
    show({ info: i, tables: t })
    write(`${host.place}:seen`, { info: i, tables: t }, 'sessionStorage')
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError(String(e))
    try { sessionStorage.removeItem(`${host.place}:seen`) } catch { /* nothing kept */ }
    info.value = null
    if (err.status === 401 && err.info.login) needsLogin.value = true
    else failure.value = err
  }
}

interface Seen { info: Info; tables: SchemaTable[] }
function show(s: Seen) {
  batch(() => {
    needsLogin.value = false
    info.value = s.info
    tables.value = s.tables
    if (!tabs.value.length) restore()
  })
}

function restore() {
  const kept = read<{ tabs: Tab[]; active: string }>(`${host.place}:tabs`, { tabs: [], active: '' }, 'sessionStorage')
  const good = kept.tabs.filter((t) => (t.kind === 'table' ? find(t.schema, t.name) : t.kind === 'sql' ? api.has('query') && !t.shared : true))
  const asked = host.open ?? (host.address ? new URLSearchParams(location.search).get('table') : null)
  const first = asked ? findRef(asked) : undefined
  tabs.value = good
  activeId.value = good.some((t) => t.id === kept.active) ? kept.active : (good[0]?.id ?? '')
  if (first) openTable(first.schema, first.name)
  else if (!good.length) {
    const t = tables.value.find((x) => x.schema === schema.value && x.kind === 'table') ?? tables.value[0]
    if (t) openTable(t.schema, t.name)
  }
}

export function start(send: Transport, h: Host): void {
  api = new Api(send)
  host = h
  batch(() => {
    info.value = null
    tables.value = []
    failure.value = null
    needsLogin.value = false
    tabs.value = []
    activeId.value = ''
    unsaved.value = {}
    toasts.value = []
    overlay.value = null
    settings.value = { ...DEFAULTS, ...read<Partial<Settings>>(h.store, {}), ...(narrow() ? { sidebar: false } : {}) }
  })
}
