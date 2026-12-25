/** The whole studio: sidebar, tabs, and whatever is open. */
import { effect, signal, useSignal, useSignalEffect } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { SchemaTable } from '../src/protocol.ts'
import { Diagram } from './diagram.tsx'
import { Btn, Dialog, Ghosts, hold, Icon, isMac, keys, Mark, Menu, menuUnder, openMenu, short, type MenuEntry } from './parts.tsx'
import type { IconName } from './icons.ts'
import { ready as warmUp } from './editor.tsx'
import { loadQueries, savedQueries, SqlTab } from './sql.tsx'
import { Customize } from './customize.tsx'
import { copyText, typed } from './export.ts'
import { Import, pickFile } from './import.tsx'
import { THEMES } from './look.ts'
import { active, activeId, api, backward, close, forward, learn, travel, dressing, drop, failure, find as lookup, findRef, host, idOf, info, load, needsLogin, offline, openDiagram, openShared, openSql, openTable, overlay, reloadTables, schema, schemaPick, schemas, drawn, openReference, set, settings, side, open as shown, signOut, tables, tabs, toast, toasts, touched, unsaved, write, type Tab } from './state.ts'
import { TableTab } from './table.tsx'
import { Reference } from './reference.tsx'
import { first, forget, ready } from './rows.ts'
import { restyle } from './theme.ts'
import { score, tidy } from './text.ts'

const find = signal('')
/** The schema in the sidebar is folded away. */
const folded = signal(false)
/** Tables that show their columns. */
const wide = signal<Set<string>>(new Set())
const unfold = (t: SchemaTable) => {
  const id = idOf(t.schema, t.name)
  const next = new Set(wide.value)
  if (!next.delete(id)) { next.add(id); void learn(t.schema, t.name).catch(() => {}) }
  wide.value = next
}

export function App(): JSX.Element {
  // Before the first paint, so what is known from the last visit doesn't move in a frame later.
  useLayoutEffect(() => { loadQueries(); void load() }, [])
  useSignalEffect(() => {
    if (!info.value) return
    const t = active.value
    write(`${host.place}:tabs`, { tabs: tabs.value, active: activeId.value }, 'sessionStorage')
    if (host.address) {
      // The next visit asks for these before the script is here.
      write(`${host.place}:first`, t?.kind === 'table' && !t.view ? first(t.schema, t.name) : null, 'sessionStorage')
      const u = new URL(location.href)
      const at = host.reference ? activeId.value.slice(2) : t?.kind === 'table' && !t.view ? `${t.schema}.${t.name}` : ''
      at ? u.searchParams.set('table', at) : u.searchParams.delete('table')
      if (u.href !== location.href) history.replaceState(history.state, '', u)
      document.title = `${t ? `${label(t)} · ` : ''}${info.value.name || info.value.database}`
    }
    host.live?.publish({ tab: where(t), cell: null, pointer: null })
  })
  // The SQL editor comes once everything else is there, so the first console opens at once.
  useEffect(() => {
    if (!info.value || !api.has('query')) return
    const t = setTimeout(warmUp, 1200)
    return () => clearTimeout(t)
  }, [info.value])
  useEffect(() => effect(() => { touched.value; forget() }), [])
  useEffect(() => host.live?.onChanged(forget), [])
  useEffect(() => host.live?.onOpen((ref, by) => {
    const go = () => { const t = findRef(ref); if (t) { openTable(t.schema, t.name); toast(`${by} opened ${t.name}`) } return !!t }
    // A table made a moment ago isn't in the list yet.
    if (!go()) void reloadTables().then(go)
  }), [])
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement)?.tagName) || !!(e.target as HTMLElement)?.shadowRoot
      if (mod && !e.shiftKey && e.code === 'KeyK') overlay.value = overlay.value === 'palette' ? null : 'palette'
      else if (document.querySelector('.sk dialog')) return
      else if (mod && e.key === ',' && !host.fixed) dress()
      else if (host.reference && e.altKey) return
      else if (mod && e.code === 'KeyB' && !typing) set({ sidebar: !settings.value.sidebar })
      else if (e.altKey && !mod && e.code === 'KeyN') api.has('query') && openSql()
      else if (e.altKey && !mod && e.code === 'KeyW') close(activeId.value)
      else if (e.altKey && !mod && /^Digit[1-9]$/.test(e.code)) { const t = tabs.value[Number(e.code[5]) - 1]; if (t) activeId.value = t.id }
      else if (e.altKey && !mod && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
        const i = tabs.value.findIndex((t) => t.id === activeId.value) + (e.code === 'BracketRight' ? 1 : -1)
        activeId.value = tabs.value.at(i % tabs.value.length)?.id ?? ''
      } else if (e.key === '/' && !typing && !mod) {
        set({ sidebar: true })
        requestAnimationFrame(() => document.querySelector<HTMLElement>('.sk .side input')?.focus())
      } else if (e.key === '?' && !typing && (e.target as HTMLElement)?.getAttribute?.('role') !== 'grid') dressing.value = 'keys'
      else return
      e.preventDefault()
    }
    const leave = (e: BeforeUnloadEvent) => { if (Object.values(unsaved.value).some(Boolean)) e.preventDefault() }
    addEventListener('keydown', down)
    addEventListener('beforeunload', leave)
    return () => {
      removeEventListener('keydown', down)
      removeEventListener('beforeunload', leave)
    }
  }, [])

  if (needsLogin.value && !info.value) return <><Door><Login /></Door><Toasts /></>
  if (failure.value) return <Failed />
  const now = active.value
  return (
    <>
      <div class={`app${shown.value ? '' : ' closed'}`}>
        <Side />
        <main>
          <h1 class="sr">{now ? label(now) : 'Studio'}</h1>
          {!host.reference && <Tabs />}
          <div class="views">
          {host.reference && info.value && <><div class="view" hidden={drawn.value}><Reference /></div>{drawn.value && <div class="view"><Diagram schema={schema.value} /></div>}</>}
          {!info.value && !host.reference && <div class="tab"><div class="tools" /><div class="pane"><Ghosts /></div></div>}
          {tabs.value.map((t) => <Pane key={t.id} tab={t} />)}
          {info.value && !host.reference && !tabs.value.length && <div class="note"><p>{tables.value.length ? 'Pick a table in the sidebar.' : 'This database has no tables yet.'}</p>{api.has('query') && <Btn icon="terminal" onClick={() => openSql()}>Open the SQL console</Btn>}</div>}
          </div>
        </main>
      </div>
      {needsLogin.value && <Dialog title="Signed out" close={() => (needsLogin.value = null)} class="again"><Login again /></Dialog>}
      {overlay.value === 'palette' && <Palette />}
      {dressing.value && <Customize />}
      <Import />
      {/* A dialog stops the page behind it, so this one has the menu inside. */}
      {!dressing.value && <Menu />}
      <Toasts />
    </>
  )
}

/** The tabs looked at last. These few are kept drawn, so going back is one frame; each one more would slow the scrolling of the one in front. */
const warm = signal<string[]>([])
effect(() => { const id = activeId.value; warm.value = [id, ...warm.peek().filter((x) => x !== id)].slice(0, 4) })

/** A tab is made when it is first looked at, and stays while it is open, with its place and its edits. */
function Pane({ tab }: { tab: Tab }) {
  const seen = useRef(false)
  const on = activeId.value === tab.id
  seen.current ||= on
  if (!seen.current) return null
  return <div class={`view${on || warm.value.includes(tab.id) ? '' : ' far'}`} hidden={!on} role="tabpanel" aria-label={label(tab)}>{tab.kind === 'table' ? <TableTab tab={tab} /> : tab.kind === 'sql' ? <SqlTab tab={tab} /> : tab.kind === 'reference' ? <Reference /> : <Diagram schema={tab.schema} />}</div>
}

const label = (t: Tab) => (t.kind === 'table' ? t.name : t.kind === 'sql' ? t.title : t.kind === 'reference' ? 'Reference' : `${t.schema} diagram`)
const icon = (t: Tab): IconName => (t.kind === 'sql' ? 'terminal' : t.kind === 'diagram' ? 'workflow' : t.kind === 'reference' ? 'book-open' : lookup(t.schema, t.name)?.kind === 'view' ? 'eye' : 'table')

/** The least width of the sidebar, the one it starts with, and the most. */
const WIDTH = [180, 240, 480] as const

function Side() {
  const i = info.value
  const name = i ? i.name || i.database : ''
  const list = useRef<HTMLDivElement>(null)
  const q = find.value.trim()
  const shown = tables.value.filter((t) => t.schema === schema.value)
  // What is looked for may be in another schema; it is shown with its schema's name.
  const hits = q ? tables.value.map((t) => ({ t, n: score(t.name, q) + (t.schema === schema.value ? 50 : 0) })).filter((x) => x.n > (x.t.schema === schema.value ? 50 : 0)).sort((a, b) => b.n - a.n).map((x) => x.t) : shown
  const views = q ? [] : hits.filter((t) => t.kind === 'view')
  const plain = q ? hits : hits.filter((t) => t.kind === 'table')
  const move = (e: KeyboardEvent) => {
    const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    if (!d) return
    e.preventDefault()
    const all = [...list.current!.querySelectorAll<HTMLElement>('button:not(.b)')]
    const at = all.indexOf(document.activeElement as HTMLElement)
    if (at + d < 0) return list.current!.parentElement!.querySelector('input')!.focus()
    all[at + d]?.focus()
  }
  const row = (t: SchemaTable) => {
    const id = idOf(t.schema, t.name)
    const open = wide.value.has(id)
    return [<button key={idOf(t.schema, t.name)} type="button" data-id={idOf(t.schema, t.name)} title={t.name}
      // On press, not on release: the rows are asked for a tenth of a second earlier.
      onMouseDown={(e) => { if (e.button === 1 || (!e.button && (e.metaKey || e.ctrlKey))) return void (e.preventDefault(), openTable(t.schema, t.name, undefined, true)); if (e.button) return; if ((e.target as Element).closest('.fold')) return void (e.preventDefault(), unfold(t)); if ((e.target as Element).closest('.more')) return void (e.preventDefault(), openMenu({ x: e.clientX, y: e.clientY + 8 }, () => tableMenu(t))); if (!e.shiftKey) openTable(t.schema, t.name) }} onClick={(e) => { if (!e.detail) openTable(t.schema, t.name) }}
      onContextMenu={(e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, () => tableMenu(t)) }}>
      <i class={`fold${open ? ' open' : ''}`}><Icon name={t.kind === 'view' ? 'eye' : 'table'} /><Icon name="chevron-right" /></i><span>{q && t.schema !== schema.value && <i>{t.schema}.</i>}{t.name}</span>{t.rows != null && <small class="num">{short(t.rows)}</small>}
      {/* Not a button inside a button: the press is looked at above. */}
      <Icon name="ellipsis" class="more" />
    </button>, open && <ul key={`${id}:`} class="cols">{t.columns.map((c) => <li key={c.name} title={`${c.name}  ${tidy(c.type)}`}><Icon name={c.primaryKey ? 'key-round' : t.foreignKeys.some((f) => f.columns.includes(c.name)) ? 'link' : 'minus'} class={c.primaryKey ? 'pk' : ''} /><span>{c.name}</span><small>{tidy(c.type)}</small></li>)}</ul>]
  }
  // One schema is open at a time, under its own name. Pressing the open one folds it.
  const folder = (name: string) => {
    const open = name === schema.value && !folded.value
    return <h3 key={`:${name}`}><button type="button" aria-expanded={open} onClick={() => { folded.value = open; schemaPick.value = name }}><Icon name="chevron-right" /><span>{schemas.value.length > 1 ? name : 'Tables'}</span><small class="num">{tables.value.filter((t) => t.schema === name).length}</small></button>
      {open && canDdl() && <Btn icon="plus" label="New table" onClick={newTable} />}
      {open && <Btn icon="refresh-cw" label="Reload the table list" onClick={() => void reloadTables()} />}</h3>
  }
  // The same rows until the tables change, and the open one marked by hand: with thousands of tables, opening one touches two.
  const rows = useMemo(() => q ? plain.map(row) : (schemas.value.length ? schemas.value : i ? [''] : []).map((s) => [folder(s), s === schema.value && !folded.value && [plain.map(row), views.map(row)]]), [tables.value, schema.value, folded.value, wide.value, i, q])
  useLayoutEffect(() => {
    list.current!.querySelector('[aria-current]')?.removeAttribute('aria-current')
    list.current!.querySelector(`[data-id=${JSON.stringify(activeId.value)}]`)?.setAttribute('aria-current', 'page')
  }, [activeId.value, rows])
  // While it is held only the frame moves, once for each picture on the screen. What it came to is kept when it is let go.
  const size = (e: PointerEvent) => {
    if (e.button) return
    e.preventDefault()
    const app = (e.currentTarget as Element).closest<HTMLElement>('.app')!
    const pane = app.querySelector<HTMLElement>('.side')!
    const free = hold(app, 'col-resize')
    const way = getComputedStyle(e.currentTarget as Element).left[0] === '-' ? -1 : 1
    const from = side.value
    const x0 = e.clientX
    let x = x0
    let frame = 0
    let to = from
    let shut = false
    const draw = () => {
      frame = 0
      const w = from + (x - x0) * way
      // Pushed well past its least width it goes away, and comes back when pulled out again.
      shut = w < WIDTH[0] * 0.6
      to = Math.abs(w - WIDTH[1]) < 6 ? WIDTH[1] : Math.round(Math.max(WIDTH[0], Math.min(WIDTH[2], w)))
      pane.style.width = `${to}px`
      app.classList.toggle('closed', shut)
    }
    const go = (m: PointerEvent) => { x = m.clientX; frame ||= requestAnimationFrame(draw) }
    const up = (m: PointerEvent) => {
      removeEventListener('pointermove', go)
      removeEventListener('pointerup', up)
      removeEventListener('pointercancel', up)
      cancelAnimationFrame(frame)
      if (m.type === 'pointerup') { x = m.clientX; draw() }
      app.classList.remove('closed')
      if (shut) pane.style.width = `${from}px`
      free()
      set(shut ? { sidebar: false } : { side: to })
    }
    addEventListener('pointermove', go)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', up)
  }
  const sizeKey = (e: KeyboardEvent) => {
    const d = e.key === 'ArrowRight' ? 16 : e.key === 'ArrowLeft' ? -16 : 0
    if (!d) return
    e.preventDefault()
    set({ side: Math.max(WIDTH[0], Math.min(WIDTH[2], side.value + d)) })
  }
  // Rows of the table under the pointer are asked for before it is pressed.
  const wait = useRef(0)
  const near = (e: Event) => {
    clearTimeout(wait.current)
    const id = (e.target as Element).closest?.<HTMLElement>('button[data-id]')?.dataset.id
    const t = id && id !== activeId.value && !host.reference ? tables.value.find((x) => idOf(x.schema, x.name) === id) : undefined
    if (t) wait.current = window.setTimeout(() => ready(t), 45)
  }
  return (
    <aside class="side" aria-label="Tables" style={{ width: `${side.value}px` }}>
      <header>
        {host.home && <a href={host.home} aria-label="Stroke"><Mark /></a>}
        <button type="button" class="db" title={i ? `${i.version}${i.host ? ` on ${i.host}` : ''}` : undefined} onClick={(e) => menuUnder(e, mainMenu)}>
          {!host.home && <Mark />}
          <span><b>{name || '\u00a0'}</b><small>{i ? `${engine(i.version)}${i.shared ? ', shared with you' : i.host ? ` on ${i.host}` : ''}` : '\u00a0'}</small></span><Icon name="chevrons-up-down" />
        </button>
        <Btn icon="x" class="shut" label="Close the sidebar" onClick={() => set({ sidebar: false })} />
      </header>
      <label class="field"><Icon name="search" /><input autocomplete="off" placeholder="Search tables" aria-label="Find a table" value={find.value} spellcheck={false} onInput={(e) => (find.value = e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && hits[0] && q) { openTable(hits[0].schema, hits[0].name); find.value = ''; e.currentTarget.blur() }
          else if (e.key === 'Escape') { find.value = ''; e.currentTarget.blur() }
          else if (e.key === 'ArrowDown') { e.preventDefault(); list.current!.querySelector('button')?.focus() }
        }} /><kbd>/</kbd></label>
      <div class="acts">
        {host.reference && <button type="button" disabled={!i} aria-current={!drawn.value && !activeId.value ? 'page' : undefined} onClick={() => openReference()}><Icon name="book-open" /><span>Overview</span></button>}
        {(i ? api.has('query') : !host.reference) && <button type="button" disabled={!i} onClick={() => openSql()}><Icon name="terminal" /><span>SQL console</span><kbd>{keys('Alt+N')}</kbd></button>}
        {host.live?.text && <button type="button" onClick={openShared}><Icon name="terminal" /><span>Shared console</span></button>}
        {(!i || api.has('schema')) && <button type="button" disabled={!i} aria-current={drawn.value ? 'page' : undefined} onClick={() => openDiagram(schema.value)}><Icon name="workflow" /><span>Diagram</span></button>}
        {(!i || api.has('schema')) && !host.reference && <button type="button" disabled={!i} onClick={() => openReference()}><Icon name="book-open" /><span>Reference</span></button>}
      </div>
      <nav ref={list} onKeyDown={move} onPointerOver={near} onPointerLeave={near} onFocusCapture={near}>
        {!i && Array.from({ length: 9 }, (_, n) => <p key={n} class="ghost"><i /><i style={{ width: `${34 + ((n * 29) % 40)}%` }} /></p>)}
        {rows}
        {i && !hits.length && <p class="quiet">{q ? 'No table matches.' : 'No tables here.'}</p>}
      </nav>
      <div class="foot">
        {!host.fixed && <button type="button" onClick={dress} title={`Settings (${keys('Mod+,')})`} aria-label="Settings"><Icon name="settings" /><span>Settings</span></button>}
        <span class="gap" />
        <Btn icon="keyboard" label="Keyboard shortcuts" combo="?" onClick={() => (dressing.value = 'keys')} />
      </div>
      <div class="size" role="separator" aria-orientation="vertical" aria-label="Width of the sidebar" aria-valuenow={side.value} aria-valuemin={WIDTH[0]} aria-valuemax={WIDTH[2]} tabIndex={0} onPointerDown={size} onKeyDown={sizeKey} onDblClick={() => set({ side: WIDTH[1] })} />
    </aside>
  )
}

/** `PostgreSQL` of `PostgreSQL 17.2 on x86_64`. */
const engine = (version = '') => /^[A-Za-z]+/.exec(version)?.[0] ?? ''
const dress = () => { dressing.value = 'look' }

/** Commands that change the database are written for you, not run. */
const ddl = (text: string, title: string) => () => openSql(`${text}\n`, title)
const newTable = (): void => {
  const e = info.value?.engine
  const id = e === 'postgres' ? 'bigint generated always as identity primary key' : e === 'mysql' ? 'bigint auto_increment primary key' : 'integer primary key'
  const at = e === 'postgres' ? 'timestamptz not null default now()' : `${e === 'mysql' ? 'datetime' : 'text'} not null default current_timestamp`
  ddl(`create table ${typed(schema.value, 'new_table')} (\n  id ${id},\n  name ${e === 'mysql' ? 'varchar(255)' : 'text'} not null,\n  created_at ${at}\n);`, 'New table')()
}
const canDdl = () => !!api?.canEdit && api.has('query') && /postgres|mysql|sqlite/.test(info.value?.engine ?? '')
const tableMenu = (t: SchemaTable): MenuEntry[] => [
  { label: 'Open', icon: 'table', run: () => openTable(t.schema, t.name) },
  { label: 'Open in the background', icon: 'plus', hint: isMac ? '⌘ click' : 'Ctrl+click', run: () => openTable(t.schema, t.name, undefined, true) },
  { label: wide.value.has(idOf(t.schema, t.name)) ? 'Hide its columns' : 'Show its columns', icon: 'columns-3', run: () => { unfold(t) } },
  ...(api.has('query') ? [{ label: 'Query it', icon: 'terminal' as const, run: () => openSql(`select *\nfrom ${typed(t.schema, t.name)}\nlimit 100;\n`, t.name) }] : []),
  ...(api.has('schema') && !host.reference ? [{ label: 'Show in the reference', icon: 'book-open' as const, run: () => openReference(t) }] : []),
  { label: 'Copy name', icon: 'copy', run: () => copyText(t.name) },
  ...(api.has('save') && t.kind === 'table' ? [{ label: 'Import CSV or JSON', icon: 'upload' as const, run: () => pickFile(t.schema, t.name) }] : []),
  ...(canDdl() ? [
    { title: 'Written as SQL for you to run' },
    ...(t.kind === 'table' ? [
      { label: 'Add a column', run: ddl(`alter table ${typed(t.schema, t.name)}\n  add column new_column text;`, `Alter ${t.name}`) },
      { label: 'Rename', run: ddl(`alter table ${typed(t.schema, t.name)}\n  rename to ${typed('', `${t.name}_new`)};`, `Rename ${t.name}`) },
      { label: 'Delete every row', bad: true, run: ddl(info.value?.engine === 'sqlite' ? `delete from ${typed(t.schema, t.name)};` : `truncate table ${typed(t.schema, t.name)};`, `Empty ${t.name}`) },
    ] : []),
    { label: `Drop the ${t.kind}`, bad: true, run: ddl(`drop ${t.kind} ${typed(t.schema, t.name)};`, `Drop ${t.name}`) },
  ] : []),
]
const mainMenu = (): MenuEntry[] => [
  { title: [info.value?.version, info.value?.host].filter(Boolean).join(' on ') || 'Not connected' },
  ...(info.value?.user ? [{ title: `Signed in as ${info.value.user}` }] : []),
  { label: 'Go to anything', icon: 'search', hint: keys('Mod+K'), run: () => (overlay.value = 'palette') },
  { label: 'Reload the table list', icon: 'refresh-cw', run: () => void reloadTables() },
  ...(canDdl() ? [{ label: 'New table', icon: 'plus' as const, run: newTable }] : []),
  ...(host.fixed ? [] : [{ label: 'Settings', icon: 'settings' as const, hint: keys('Mod+,'), run: dress }]),
  { label: 'Keyboard shortcuts', icon: 'keyboard', hint: '?', run: () => (dressing.value = 'keys') },
  ...(host.links ?? []).map((l) => ({ label: l.label, icon: 'arrow-up-right' as const, run: () => void open(l.href, '_blank', 'noopener') })),
  ...(info.value?.signOut ? ['-' as const, { label: 'Sign out', icon: 'log-out' as const, run: () => void signOut() }] : []),
  ...(host.leave ? ['-' as const, { label: host.leave.label, icon: 'log-out' as const, run: host.leave.run }] : []),
]

function Tabs() {
  const strip = useRef<HTMLDivElement>(null)
  useSignalEffect(() => {
    activeId.value
    tabs.value
    requestAnimationFrame(() => { strip.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); fade() })
  })
  /** Says at which end there are more. */
  const fade = () => {
    const s = strip.current
    if (!s) return
    s.toggleAttribute('data-before', s.scrollLeft > 1)
    s.toggleAttribute('data-after', s.scrollLeft < s.scrollWidth - s.clientWidth - 1)
  }
  useEffect(() => { const o = new ResizeObserver(fade); o.observe(strip.current!); return () => o.disconnect() }, [])
  /** Held and moved, a tab changes places with the one under the pointer. */
  const carry = (e: MouseEvent, id: string) => {
    const x0 = e.clientX
    let free: (() => void) | undefined
    const go = (m: MouseEvent) => {
      if (!free && Math.abs(m.clientX - x0) < 6) return
      free ??= hold(strip.current!, 'grabbing')
      const all = [...strip.current!.children]
      const from = tabs.value.findIndex((t) => t.id === id)
      const own = all[from]!.getBoundingClientRect()
      const to = all.findIndex((b) => { const r = b.getBoundingClientRect(); return m.clientX >= r.left && m.clientX < r.right })
      if (to < 0 || to === from) return
      // Not until it would lie under the pointer there too, or two of different widths would swap back and forth.
      const r = all[to]!.getBoundingClientRect()
      if (to > from ? m.clientX < r.right - own.width : m.clientX > r.left + own.width) return
      const next = tabs.value.toSpliced(from, 1)
      next.splice(to, 0, tabs.value[from]!)
      tabs.value = next
    }
    const up = () => { free?.(); removeEventListener('mousemove', go); removeEventListener('mouseup', up) }
    addEventListener('mousemove', go)
    addEventListener('mouseup', up)
  }
  const everyTab = (): MenuEntry[] => [
    ...tabs.value.map((t) => ({ label: label(t), icon: icon(t), hint: t.id === activeId.value ? 'open' : unsaved.value[t.id] ? 'not saved' : undefined, run: () => { activeId.value = t.id } })),
    '-', { label: 'Close all', icon: 'x', run: () => tabs.value.forEach((x) => close(x.id)) },
  ]
  const move = (e: KeyboardEvent) => {
    strip.current!.dataset.keys = ''
    const i = tabs.value.findIndex((t) => t.id === activeId.value)
    const to = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.value.length - 1 : -1
    if (e.key === 'Delete') close(activeId.value)
    else if (tabs.value[to]) activeId.value = tabs.value[to].id
    else return
    e.preventDefault()
    requestAnimationFrame(() => strip.current?.querySelector<HTMLElement>('[aria-selected=true]')?.focus())
  }
  const menu = (t: Tab): MenuEntry[] => [
    { label: 'Close', icon: 'x', hint: keys('Alt+W'), run: () => close(t.id) },
    { label: 'Close those after it', off: tabs.value.at(-1)?.id === t.id, run: () => tabs.value.slice(tabs.value.findIndex((x) => x.id === t.id) + 1).forEach((x) => close(x.id)) },
    { label: 'Close the others', off: tabs.value.length < 2, run: () => tabs.value.filter((x) => x.id !== t.id).forEach((x) => close(x.id)) },
    { label: 'Close all', run: () => tabs.value.forEach((x) => close(x.id)) },
  ]
  return (
    <div class="tabs">
      <Btn icon="panel-left" label={`${shown.value ? 'Hide' : 'Show'} the sidebar`} combo="Mod+B" onClick={() => set({ sidebar: !settings.value.sidebar })} />
      <span class="ways"><Btn icon="chevron-left" label="Back" disabled={!backward.value} onClick={() => travel(-1)} /><Btn icon="chevron-right" label="Forward" disabled={!forward.value} onClick={() => travel(1)} /></span>
      <div class="strip" role="tablist" aria-label="Open tabs" ref={strip} onScroll={fade} onKeyDown={move} onMouseDownCapture={() => delete strip.current!.dataset.keys} onWheel={(e) => { if (!e.deltaX) strip.current!.scrollLeft += e.deltaY }}>
        {tabs.value.map((t) => (
          <div key={t.id} class="t" data-on={t.id === activeId.value || undefined} onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); close(t.id) } else if (!e.button && !(e.target as Element).closest('.x')) carry(e, t.id) }} onContextMenu={(e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, () => menu(t)) }}>
            <button type="button" role="tab" aria-selected={t.id === activeId.value} tabIndex={t.id === activeId.value ? 0 : -1} onMouseDown={(e) => { if (e.button === 0) activeId.value = t.id }} onClick={() => (activeId.value = t.id)}
              title={t.kind === 'table' ? `${t.schema}.${t.name}` : undefined}><Icon name={icon(t)} /><span>{label(t)}</span><Here tab={t} />{t.kind === 'table' && t.view && <Icon name="list-filter" class="dim" />}</button>
            <button type="button" class={`x${unsaved.value[t.id] ? ' dirty' : ''}`} tabIndex={-1} aria-hidden title={`Close ${label(t)}`} onClick={() => close(t.id)}><Icon name="x" /></button>
          </div>
        ))}
      </div>
      {api?.has('query') && <Btn icon="plus" label="New SQL console" combo="Alt+N" onClick={() => openSql()} />}
      <span class="gap" />
      {tabs.value.length > 1 && <Btn icon="chevron-down" label="All open tabs" onClick={(e) => menuUnder(e, everyTab, tabs.value.length > 8)} />}
      {offline.value && <span class="badge spin" role="status"><Icon name="refresh-cw" />Reconnecting</span>}
      <People />
      <Btn icon="search" class="go" label="Go to anything" combo="Mod+K" onClick={() => (overlay.value = 'palette')} />
    </div>
  )
}

/** A dot for each person on this tab. */
function Here({ tab }: { tab: Tab }) {
  usePeople()
  const at = where(tab)
  const all = at ? (host.live?.peers() ?? []).filter((p) => p.tab === at) : []
  return all.length ? <span class="here" title={all.map((p) => p.name).join(', ')}>{all.slice(0, 3).map((p) => <i key={p.id} style={{ background: p.color }} />)}</span> : null
}
/** How a tab is named to the others. */
const where = (t?: Tab) => (t?.kind === 'table' ? `${t.schema}.${t.name}` : t?.kind === 'sql' && t.shared ? 'console' : null)
/** Draws again when someone came, left or went to another tab, and not each time a pointer moves. */
function usePeople() {
  const seen = useSignal('')
  useEffect(() => {
    const look = () => { seen.value = (host.live?.peers() ?? []).map((p) => `${p.id}${p.name}${p.tab}`).join() }
    look()
    return host.live?.watch(look)
  }, [])
  return seen.value
}

/** Who else is here. A click goes to what they look at. */
function People() {
  usePeople()
  const all = host.live?.peers() ?? []
  if (!all.length) return null
  return <div class="people">{all.slice(0, 5).map((p) => <button key={p.id} type="button" style={{ background: p.color }} title={`${p.name}${p.tab ? `, in ${p.tab.split('.').pop()}` : ''}`} aria-label={`Go to ${p.name}`} onClick={() => { if (p.tab === 'console') return openShared(); const t = p.tab && findRef(p.tab); if (t) openTable(t.schema, t.name) }}>{p.name[0]}</button>)}{all.length > 5 && <span>+{all.length - 5}</span>}</div>
}

interface Entry { label: string; note?: string; icon: IconName; run: () => void; n?: number }
function Palette() {
  const q = useSignal('')
  const at = useSignal(0)
  const list = useRef<HTMLDivElement>(null)
  const shut = () => (overlay.value = null)
  const s = q.value.trim()
  const acts: Entry[] = [
    ...(api?.has('query') ? [{ label: 'New SQL console', icon: 'terminal' as const, run: () => openSql() }] : []),
    { label: `Diagram of ${schema.value}`, icon: 'workflow', run: () => openDiagram(schema.value) },
    { label: host.reference ? 'Overview' : 'Reference', icon: 'book-open', run: () => openReference() },
    { label: 'Reload the table list', icon: 'refresh-cw', run: () => void reloadTables() },
    ...(canDdl() ? [{ label: 'New table', icon: 'plus' as const, run: newTable }] : []),
    { label: 'Keyboard shortcuts', icon: 'keyboard', run: () => (dressing.value = 'keys') },
    { label: settings.value.sidebar ? 'Hide the sidebar' : 'Show the sidebar', icon: 'panel-left', run: () => set({ sidebar: !settings.value.sidebar }) },
    ...(host.fixed ? [] : [
      { label: 'Settings', icon: 'settings' as const, run: dress },
      ...([['Light', 'light'], ['Dark', 'dark'], ['Same as the system', undefined]] as const).map(([l, mode]): Entry => ({ label: `Mode: ${l}`, icon: 'palette', run: () => restyle({ mode }) })),
      ...Object.entries(THEMES).map(([id, t]): Entry => ({ label: `Theme: ${t.label}`, icon: 'palette', run: () => restyle({ theme: id as keyof typeof THEMES, light: {}, dark: {} }) })),
    ]),
    ...schemas.value.filter((x) => x !== schema.value).map((x): Entry => ({ label: `Schema: ${x}`, icon: 'list-tree', run: () => (schemaPick.value = x) })),
    ...(host.leave ? [{ label: host.leave.label, icon: 'log-out' as const, run: host.leave.run }] : []),
  ]
  const many = schemas.value.length > 1
  let found: Entry[]
  if (!s) {
    const open = new Set(tabs.value.map((t) => t.id))
    const near = tables.value.filter((t) => t.schema === schema.value)
    found = [...near.filter((t) => open.has(idOf(t.schema, t.name))), ...near.filter((t) => !open.has(idOf(t.schema, t.name)))].slice(0, 8).map((t) => entry(t, many))
    found.push(...acts.slice(0, 4))
  } else {
    found = [
      ...tables.value.map((t) => ({ ...entry(t, many), n: score(t.name, s) * 1.2 })),
      ...savedQueries.value.map((x): Entry => ({ label: x.name!, note: 'saved query', icon: 'bookmark', run: () => openSql(x.sql, x.name), n: score(x.name!, s) })),
      ...acts.map((a) => ({ ...a, n: score(a.label, s) * 0.9 })),
      // A column by its name, for "which table had that again".
      ...(s.length > 1 ? tables.value.flatMap((t) => t.columns.filter((c) => c.name.toLowerCase().includes(s.toLowerCase())).map((c): Entry => ({ label: `${t.name}.${c.name}`, note: 'column', icon: 'columns-3', run: () => openTable(t.schema, t.name), n: score(c.name, s) * 0.5 }))) : []),
    ].filter((x) => x.n! > 0).sort((a, b) => b.n! - a.n!).slice(0, 50)
  }
  const i = Math.min(at.value, found.length - 1)
  useEffect(() => { list.current?.children[i]?.scrollIntoView({ block: 'nearest' }) })
  return (
    <Dialog title="Go to anything" close={shut} class="palette">
      <label class="field"><Icon name="search" /><input autofocus autocomplete="off" role="combobox" aria-expanded="true" aria-controls="sk-found" aria-activedescendant={`sk-f${i}`} placeholder="Tables, columns, queries, commands" aria-label="Go to anything" spellcheck={false} value={q.value} onInput={(e) => { q.value = e.currentTarget.value; at.value = 0 }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') at.value = (i + 1) % found.length
          else if (e.key === 'ArrowUp') at.value = (i - 1 + found.length) % found.length
          else if (e.key === 'Enter') { shut(); found[i]?.run() }
          else return
          e.preventDefault()
        }} /></label>
      <div class="items" role="listbox" id="sk-found" ref={list}>
        {found.map((f, n) => <button key={n} id={`sk-f${n}`} type="button" role="option" tabIndex={-1} aria-selected={n === i} onMouseMove={() => (at.value = n)} onClick={() => { shut(); f.run() }}><Icon name={f.icon} /><span>{f.label}</span>{f.note && <small>{f.note}</small>}</button>)}
        {!found.length && <p class="quiet">Nothing matches.</p>}
      </div>
      <div class="tips" aria-hidden="true"><span><kbd>↑↓</kbd>Move</span><span><kbd>↵</kbd>Open</span><span><kbd>Esc</kbd>Close</span></div>
    </Dialog>
  )
}
const entry = (t: SchemaTable, many: boolean): Entry => ({ label: t.name, note: many ? t.schema : t.kind === 'view' ? 'view' : t.rows != null ? short(t.rows) : undefined, icon: t.kind === 'view' ? 'eye' : 'table', run: () => openTable(t.schema, t.name) })

/** The way in, and what is there when it stays shut. Beside it, rows still to be seen. */
function Door({ children }: { children: JSX.Element }) {
  return <main class="door"><div>{children}</div><aside aria-hidden="true"><Ghosts /></aside></main>
}

function Login({ again }: { again?: boolean }) {
  const error = useSignal('')
  const busy = useSignal(false)
  const seen = useSignal(false)
  const form = useRef<HTMLFormElement>(null)
  const go = async (e: SubmitEvent) => {
    e.preventDefault()
    const given = Object.fromEntries(new FormData(e.currentTarget as HTMLFormElement))
    busy.value = true
    try {
      await api.send('login', given)
      if (again) needsLogin.value = null
      else await load()
    } catch (x) {
      error.value = (x as Error).message
      form.current?.querySelector<HTMLInputElement>('[name=password]')?.select()
    }
    busy.value = false
  }
  const named = needsLogin.value?.login === 'name'
  const wrong = { 'aria-invalid': !!error.value, 'aria-describedby': 'sk-pw-error', onInput: () => (error.value = '') }
  return (
    <form class="login" ref={form} onSubmit={(e) => void go(e)}>
      <Mark />
      <h1>{again ? 'You are signed out' : `Sign in${needsLogin.value?.title ? ` to ${needsLogin.value.title}` : ''}`}</h1>
      <p>{again ? 'Sign in again to go on. What you were doing is still here.' : named ? 'With the name and password you were given.' : 'With the password of this studio.'}</p>
      {named && <><label for="sk-name">Name</label><input id="sk-name" class="box" name="name" autocomplete="username" autocapitalize="none" spellcheck={false} autofocus required {...wrong} /></>}
      <label for="sk-pw">Password</label>
      <div class="secret">
        <input id="sk-pw" class="box" name="password" type={(seen.value ? 'text' : 'password') as 'password'} autocomplete="current-password" autocapitalize="none" spellcheck={false} autofocus={!named} required {...wrong} />
        <Btn icon={seen.value ? 'eye-off' : 'eye'} label={seen.value ? 'Hide the password' : 'Show the password'} onClick={() => { seen.value = !seen.value; form.current!.querySelector<HTMLInputElement>('[name=password]')!.focus() }} />
      </div>
      <button type="submit" class="b main" disabled={busy.value}>{busy.value ? 'Signing in' : 'Sign in'}</button>
      <p id="sk-pw-error" role="alert">{error.value && <><Icon name="triangle-alert" />{error.value}</>}</p>
    </form>
  )
}

function Failed() {
  const f = failure.value!
  const { title, text } = host.trouble?.(f) ?? { title: f.offline ? "The studio isn't answering" : f.status === 401 ? 'Not signed in' : "The database didn't open", text: f.message }
  return <Door><div class="login failed"><Mark /><h1>{title}</h1><p>{text}</p>
    <div class="row"><Btn class="main" onClick={() => void load()}>Try again</Btn>{host.leave && <Btn onClick={host.leave.run}>{host.leave.label}</Btn>}</div></div></Door>
}

/**
 * The newest in front, or what went wrong, and the others folded behind it, until the pointer or the
 * keyboard is on them. Their time stands still then, and while the page is hidden.
 */
function Toasts() {
  // What went wrong stays in front of what went well.
  const list = [...toasts.value].reverse().sort((a, b) => +!!b.bad - +!!a.bad)
  const box = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [sizes, setSizes] = useState<Record<number, [number, number]>>({})
  const pull = useRef<{ id: number; x: number; at: number; el: HTMLElement } | null>(null)
  useLayoutEffect(() => {
    const now: typeof sizes = {}
    for (const el of box.current!.children as unknown as HTMLElement[]) { const c = el.firstElementChild as HTMLElement; now[+el.dataset.id!] = [c.offsetWidth, c.offsetHeight] }
    if (JSON.stringify(now) !== JSON.stringify(sizes)) setSizes(now)
    if (open && !list.length) setOpen(false)
  }, [toasts.value])
  useEffect(() => {
    if (open || !list.length) return
    const every = setInterval(() => {
      if (document.hidden || pull.current) return
      for (const t of toasts.value) if (!t.gone && (t.left -= 100) <= 0) drop(t.id)
    }, 100)
    return () => clearInterval(every)
  }, [open, !list.length])
  const move = (e: PointerEvent) => {
    const p = pull.current
    if (!p) return
    const by = Math.max(0, e.clientX - p.x)
    // A press that hardly moves is a press, and leaves it where it is.
    if (!p.el.classList.contains('pulled')) { if (by < 4) return; p.el.setPointerCapture(e.pointerId); p.el.classList.add('pulled') }
    p.el.style.translate = `${by}px`
  }
  const letGo = (e: PointerEvent) => {
    const p = pull.current
    if (!p) return
    pull.current = null
    p.el.classList.remove('pulled')
    const by = e.clientX - p.x
    // Far enough, or thrown.
    if (e.type === 'pointerup' && (by > 80 || by > 12 && by / (e.timeStamp - p.at) > .4)) { p.el.style.translate = '120%'; drop(p.id) } else p.el.style.translate = ''
  }
  const [w, h] = sizes[list[0]?.id ?? 0] ?? [0, 0]
  let live = 0
  let up = 0
  return <div ref={box} class={`toasts${unsaved.value[activeId.value] ? ' up' : ''}${open ? ' open' : ''}`} role="status"
    onPointerOver={(e) => e.pointerType === 'mouse' && setOpen(true)} onPointerLeave={() => setOpen(false)} onFocusIn={() => setOpen(true)} onFocusOut={() => setOpen(false)}>
    {list.map((t) => {
      const [own, tall] = sizes[t.id] ?? [0, 0]
      const i = live
      const y = up
      if (!t.gone) { live++; up += tall + 6 }
      return <div key={t.id} data-id={t.id} class={`${t.bad ? 'bad' : ''}${t.gone ? ' gone' : ''}${i ? ' back' : ''}${i > 2 ? ' deep' : ''}`}
        style={{ '--i': i, '--y': `${-y}px`, '--w': `${own}px`, '--h': `${tall}px`, '--fw': `${w}px`, '--fh': `${h}px`, zIndex: 9 - i }}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); drop(t.id) } }}
        onPointerDown={(e) => {
          if (e.button || (e.target as Element).closest('button, span')) return
          pull.current = { id: t.id, x: e.clientX, at: e.timeStamp, el: e.currentTarget }
        }} onPointerMove={move} onPointerUp={letGo} onPointerCancel={letGo}>
        <div>
          <Icon key={t.n} name={t.icon ?? (t.bad ? 'triangle-alert' : 'check')} /><p><b>{t.text}</b>{t.detail && <span>{t.detail}</span>}</p>
          {t.action && <button type="button" class="do" onClick={() => { t.action!.run(); drop(t.id) }}>{t.action.label}</button>}
          <button type="button" class="off" aria-label="Dismiss" onClick={() => drop(t.id)}><Icon name="x" /></button>
        </div>
      </div>
    })}
  </div>
}
