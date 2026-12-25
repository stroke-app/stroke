/** What the page is showing. One studio per page, so plain module state. */
import type { IconName } from './icons.ts'
import { batch, computed, effect, signal, type ReadonlySignal, type Signal } from '@preact/signals'
import type { Look } from '../src/look.ts'
import type { Column, ErrorBody, Filter, Info, SchemaTable, Sort } from '../src/protocol.ts'
import { Api, ApiError, type Transport } from './api.ts'
import type { Live } from './live.ts'
import { clean } from './look.ts'

export interface TableView {
  sort?: Sort[]
  filters?: Filter[]
}
export type Tab =
  | { id: string; kind: 'table'; schema: string; name: string; view?: TableView }
  | { id: string; kind: 'sql'; title: string; text?: string; shared?: boolean }
  | { id: string; kind: 'diagram'; schema: string }
  | { id: string; kind: 'reference' }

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
  /** The look the app gave it. */
  look?: Look
  /** The person can't change the look. */
  fixed?: boolean
  /** The reference is the whole page: no tabs, and a table is a place in it. */
  reference?: boolean
  /** Keep the open table in the address, so a link opens the same one. */
  address?: boolean
  /** Loads the SQL editor. */
  code?: () => Promise<typeof import('./code.ts')>
}

export let api: Api = null as unknown as Api
export let host: Host = { store: 'stroke-studio', place: 'stroke-studio' }

export const info: Signal<Info | null> = signal(null)
export const tables: Signal<SchemaTable[]> = signal([])
export const failure: Signal<ApiError | null> = signal(null)
/** What the server said when it wanted a sign-in: whether it needs a name, and what the studio is called. */
export const needsLogin: Signal<Partial<ErrorBody> | null> = signal(null)
export const tabs: Signal<Tab[]> = signal([])
export const activeId: Signal<string> = signal('')
export const schemaPick: Signal<string> = signal('')
export const overlay: Signal<'palette' | null> = signal(null)
export type Page = 'look' | 'type' | 'rows' | 'more' | 'keys'
/** The page of the settings that is open. */
export const dressing: Signal<Page | ''> = signal('')

export const active: ReadonlySignal<Tab | undefined> = computed(() => tabs.value.find((t) => t.id === activeId.value))
export const schemas: ReadonlySignal<string[]> = computed(() => [...new Set(tables.value.map((t) => t.schema))])
export const schema: ReadonlySignal<string> = computed(() => {
  const all = schemas.value
  return all.includes(schemaPick.value) ? schemaPick.value : all.includes('public') ? 'public' : (all[0] ?? '')
})

/* Settings, kept in the browser. */
export interface Settings {
  look: Look
  sidebar: boolean
  side: number
  inspector: boolean
  /** Width of the row panel. */
  row: number
  /** Rows on a page. 0 is one long list that loads as it is scrolled. */
  page: number
  /** Which agent the reference says how to set up. */
  agent?: string
  /** Whose code the reference shows. */
  client?: string
}
const DEFAULTS: Settings = { look: {}, sidebar: true, side: 240, inspector: false, row: 300, page: 100 }
export const settings: Signal<Settings> = signal(DEFAULTS)
/**
 * The studio is as narrow as a phone. Then the sidebar and the row lie over the page, closed to begin
 * with, and whether they are open is not kept: a narrow window must not change what a wide one shows.
 */
export const slim: Signal<boolean> = signal(false)
const wide = signal(1280)
const drawer = signal(false)
const sheet = signal(false)
export const showSide = (on = !open.value): void => { slim.value ? (drawer.value = on) : set({ sidebar: on }) }
export const showRow = (on = !inspector.value): void => { slim.value ? (sheet.value = on) : set({ inspector: on }) }
/** Something was picked: what lay over the page goes away. */
const tuck = () => { drawer.value = sheet.value = false }
/** Keeps an eye on how wide the studio is, which is not how wide the window is when it is part of a page. */
export function measure(root: HTMLElement): () => void {
  const look = () => {
    const w = root.clientWidth
    if (!w) return
    wide.value = w
    slim.value = w <= 720
  }
  look()
  const o = new ResizeObserver(look)
  o.observe(root)
  const stop = effect(() => {
    root.classList.toggle('slim', slim.value)
    root.classList.toggle('snug', slim.value || wide.value - (open.value ? side.value : 0) <= 700)
  })
  return () => { stop(); o.disconnect(); root.classList.remove('slim', 'snug') }
}
/** Only what the frame of the page needs: any other setting may change without drawing all of it. */
export const open: ReadonlySignal<boolean> = computed(() => slim.value ? drawer.value : settings.value.sidebar)
export const side: ReadonlySignal<number> = computed(() => settings.value.side)
export const inspector: ReadonlySignal<boolean> = computed(() => slim.value ? sheet.value : settings.value.inspector)
export const rowWide: ReadonlySignal<number> = computed(() => settings.value.row)
export const paging: ReadonlySignal<number> = computed(() => settings.value.page)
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

/** Where the reference is asked to go. A new object each time, so asking twice goes twice. Without an id, the top. */
export const goal: Signal<{ id: string } | null> = signal(null)
/** The diagram is open in place of the reference. */
export const drawn: Signal<boolean> = signal(false)
const go = (id: string) => batch(() => { drawn.value = false; activeId.value = id; goal.value = { id } })
export function openReference(t?: SchemaTable): void {
  tuck()
  const id = t ? idOf(t.schema, t.name) : ''
  if (host.reference) return go(id)
  batch(() => {
    if (!tabs.value.some((x) => x.id === 'r')) add({ id: 'r', kind: 'reference' })
    activeId.value = 'r'
    if (t) goal.value = { id }
  })
}

/** `behind` leaves the tab that is open in front. */
export function openTable(s: string, n: string, view?: TableView, behind = false): void {
  if (!behind) tuck()
  if (host.reference) return go(idOf(s, n))
  // A view of its own (rows that point at one row) gets its own tab.
  const id = view ? `${idOf(s, n)}?${JSON.stringify(view)}` : idOf(s, n)
  batch(() => {
    if (!tabs.value.some((t) => t.id === id)) add({ id, kind: 'table', schema: s, name: n, view })
    if (!behind) activeId.value = id
  })
}
export function openSql(text = '', title?: string): void {
  tuck()
  const n = tabs.value.filter((t) => t.kind === 'sql').length + 1
  const id = `q:${Date.now().toString(36)}`
  batch(() => {
    add({ id, kind: 'sql', title: title ?? `SQL ${n}`, text })
    activeId.value = id
  })
}
export function openDiagram(s: string): void {
  tuck()
  if (host.reference) {
    return batch(() => { drawn.value = true; activeId.value = '' })
  }
  const id = `d:${s}`
  batch(() => {
    if (!tabs.value.some((t) => t.id === id)) add({ id, kind: 'diagram', schema: s })
    activeId.value = id
  })
}
export const SHARED = 'q:shared'
export function openShared(): void {
  tuck()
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

/* Where one has been, tab by tab, so there is a way back. A closed tab opens again. */
const trail: Signal<{ all: Tab[]; at: number }> = signal({ all: [], at: -1 })
export const backward: ReadonlySignal<boolean> = computed(() => trail.value.at > 0)
export const forward: ReadonlySignal<boolean> = computed(() => trail.value.at < trail.value.all.length - 1)
effect(() => {
  const t = active.value
  const { all, at } = trail.peek()
  if (t && all[at]?.id !== t.id) trail.value = { all: [...all.slice(Math.max(0, at - 40), at + 1), t], at: Math.min(at, 40) + 1 }
})
export function travel(by: 1 | -1): void {
  const { all, at } = trail.value
  const t = all[at + by]
  if (!t) return
  batch(() => {
    trail.value = { all, at: at + by }
    if (!tabs.value.some((x) => x.id === t.id)) add(t)
    activeId.value = t.id
  })
}

/** Goes up when rows may have changed outside their own tab: an import, or SQL that writes. */
export const touched: Signal<number> = signal(0)
/** Tabs with edits that aren't saved say so before they close. */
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

/* Toasts. `left` is how long it still has, `n` how often it was said, and `gone` that it is on its way out. */
export interface Toast { id: number; text: string; detail?: string; icon?: IconName; bad?: boolean; action?: { label: string; run: () => void }; left: number; n: number; gone?: boolean }
export const toasts: Signal<Toast[]> = signal([])
let seq = 0
/** The same thing said again is the same toast with its time back, and not one more. */
export function toast(text: string, more: Partial<Toast> = {}): void {
  const same = toasts.value.find((t) => !t.gone && t.text === text && t.detail === more.detail && !t.bad === !more.bad)
  const t = { id: same?.id ?? ++seq, text, ...more, left: more.bad ? 9000 : more.action ? 6000 : 3000, n: (same?.n ?? 0) + 1 }
  toasts.value = [...toasts.value.filter((x) => x !== same).slice(-4), t]
}
export function drop(id: number): void {
  toasts.value = toasts.value.map((t) => (t.id === id ? { ...t, gone: true } : t))
  setTimeout(() => { toasts.value = toasts.value.filter((t) => t.id !== id || !t.gone) }, 200)
}
export function complain(what: string, e: unknown): void {
  if (e instanceof ApiError && e.status === 401) needsLogin.value = e.info.login ? e.info : null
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

export async function signOut(): Promise<void> {
  try {
    await api.send('logout', {})
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(`${host.place}:`)) sessionStorage.removeItem(k)
    location.reload()
  } catch (e) {
    complain('Not signed out', e)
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
    if (err.status === 401 && err.info.login) needsLogin.value = err.info
    else failure.value = err
  }
}

interface Seen { info: Info; tables: SchemaTable[] }
function show(s: Seen) {
  batch(() => {
    needsLogin.value = null
    info.value = s.info
    tables.value = s.tables
    // The reference stays where it went the first time.
    if (!tabs.value.length && !goal.value) restore()
  })
}

function restore() {
  if (host.reference) {
    const t = findRef(host.open ?? (host.address ? new URLSearchParams(location.search).get('table') : null) ?? '')
    if (t) openTable(t.schema, t.name)
    return
  }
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

/** Nothing answers at the moment. */
export const offline: Signal<boolean> = signal(false)
let retry = 0
/** Knocks until somebody answers: seldom after a while, and not every page in the same second. */
function knock(send: Transport, wait = 800) {
  clearTimeout(retry)
  retry = setTimeout(() => {
    // One that is lost on the way, as when a laptop wakes up elsewhere, is not waited for.
    send('info', {}, AbortSignal.timeout(5000)).then(() => back(), (e) => (e instanceof ApiError && !e.offline ? back() : knock(send, Math.min(15_000, wait * 1.8))))
  }, wait * (0.7 + Math.random() * 0.6)) as unknown as number
}
const back = () => {
  if (!offline.peek()) return
  clearTimeout(retry)
  // What could not be read while it was away is read now.
  batch(() => { offline.value = false; touched.value++ })
}
/** Notices from the calls themselves when the server goes away and when it is back. */
const watched = (send: Transport): Transport => async (name, body, signal) => {
  try {
    const r = await send(name, body, signal)
    back()
    return r
  } catch (e) {
    if (e instanceof ApiError && e.offline && info.peek() && !offline.peek()) { offline.value = true; knock(send) }
    throw e
  }
}

export function start(send: Transport, h: Host): void {
  clearTimeout(retry)
  offline.value = false
  api = new Api(watched(send))
  host = h
  batch(() => {
    info.value = null
    tables.value = []
    failure.value = null
    needsLogin.value = null
    tabs.value = []
    activeId.value = ''
    trail.value = { all: [], at: -1 }
    unsaved.value = {}
    toasts.value = []
    overlay.value = null
    tuck()
    dressing.value = ''
    drawn.value = false
    goal.value = null
    const kept = read<Partial<Settings>>(h.store, {})
    settings.value = { ...DEFAULTS, ...kept, look: h.fixed ? {} : clean(kept.look) }
  })
}
