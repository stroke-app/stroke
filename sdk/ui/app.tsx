/** The whole studio: sidebar, tabs, and whatever is open. */
import { signal, useSignal, useSignalEffect } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks'
import type { SchemaTable } from '../src/protocol.ts'
import { Diagram } from './diagram.tsx'
import { Btn, Dialog, Icon, keys, Mark, Menu, menuUnder, openMenu, short, type MenuEntry } from './parts.tsx'
import type { IconName } from './icons.ts'
import { loadQueries, savedQueries, SqlTab } from './sql.tsx'
import { copyText, typed } from './export.ts'
import { Import, pickFile } from './import.tsx'
import { active, activeId, api, close, complain, drop, failure, findRef, host, idOf, info, load, needsLogin, openDiagram, openShared, openSql, openTable, overlay, reloadTables, schema, schemaPick, schemas, set, settings, tables, tabs, toast, toasts, unsaved, write, type Tab } from './state.ts'
import { TableTab } from './table.tsx'
import { themeMenu, THEMES } from './theme.ts'
import { score } from './text.ts'

const find = signal('')

export function App(): JSX.Element {
  // Before the first paint, so what is known from the last visit doesn't move in a frame later.
  useLayoutEffect(() => { loadQueries(); void load() }, [])
  useSignalEffect(() => {
    if (!info.value) return
    const t = active.value
    write(`${host.place}:tabs`, { tabs: tabs.value, active: activeId.value }, 'sessionStorage')
    if (host.address) {
      const u = new URL(location.href)
      t?.kind === 'table' && !t.view ? u.searchParams.set('table', `${t.schema}.${t.name}`) : u.searchParams.delete('table')
      if (u.href !== location.href) history.replaceState(history.state, '', u)
      document.title = `${t ? `${label(t)} · ` : ''}${info.value.name || info.value.database}`
    }
    host.live?.publish({ tab: where(t), cell: null, pointer: null })
  })
  useEffect(() => host.live?.onOpen((ref, by) => {
    const go = () => { const t = findRef(ref); if (t) { openTable(t.schema, t.name); toast(`${by} opened ${t.name}`) } return !!t }
    // A table made a moment ago isn't in the list yet.
    if (!go()) void reloadTables().then(go)
  }), [])
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement)?.tagName)
      if (mod && !e.shiftKey && e.code === 'KeyK') overlay.value = overlay.value === 'palette' ? null : 'palette'
      else if (document.querySelector('.sk dialog')) return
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
      } else if (e.key === '?' && !typing && (e.target as HTMLElement)?.getAttribute?.('role') !== 'grid') overlay.value = 'keys'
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

  if (needsLogin.value && !info.value) return <><main><Login /></main><Toasts /></>
  if (failure.value) return <Failed />
  const now = active.value
  return (
    <>
      <div class={`app${settings.value.sidebar ? '' : ' closed'}`} style={{ '--side': `${settings.value.side}px` }}>
        <Side />
        <main>
          <h1 class="sr">{now ? label(now) : 'Studio'}</h1>
          <Tabs />
          {tabs.value.map((t) => <Pane key={t.id} tab={t} />)}
          {info.value && !tabs.value.length && <div class="note"><p>{tables.value.length ? 'Pick a table on the left.' : 'This database has no tables yet.'}</p>{api.has('query') && <Btn icon="terminal" onClick={() => openSql()}>Open the SQL console</Btn>}</div>}
        </main>
      </div>
      {needsLogin.value && <Dialog title="Signed out" close={() => (needsLogin.value = false)} class="again"><Login again /></Dialog>}
      {overlay.value === 'palette' && <Palette />}
      {overlay.value === 'keys' && <Shortcuts />}
      <Import />
      <Menu />
      <Toasts />
    </>
  )
}

/** A tab is made when it is first looked at, and stays while it is open, with its place and its edits. */
function Pane({ tab }: { tab: Tab }) {
  const seen = useRef(false)
  const on = activeId.value === tab.id
  seen.current ||= on
  if (!seen.current) return null
  return <div class="view" hidden={!on} role="tabpanel" aria-label={label(tab)}>{tab.kind === 'table' ? <TableTab tab={tab} /> : tab.kind === 'sql' ? <SqlTab tab={tab} /> : <Diagram schema={tab.schema} />}</div>
}

const label = (t: Tab) => (t.kind === 'table' ? t.name : t.kind === 'sql' ? t.title : `${t.schema} diagram`)
const icon = (t: Tab): IconName => (t.kind === 'sql' ? 'terminal' : t.kind === 'diagram' ? 'workflow' : 'table')

function Side() {
  const i = info.value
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
    const all = [...list.current!.querySelectorAll<HTMLElement>('button')]
    const at = all.indexOf(document.activeElement as HTMLElement)
    if (at + d < 0) return list.current!.parentElement!.querySelector('input')!.focus()
    all[at + d]?.focus()
  }
  const row = (t: SchemaTable) => (
    <button key={idOf(t.schema, t.name)} type="button" data-id={idOf(t.schema, t.name)} title={t.name}
      // On press, not on release: the rows are asked for a tenth of a second earlier.
      onMouseDown={(e) => { if (e.button === 0 && !e.shiftKey) openTable(t.schema, t.name) }} onClick={(e) => { if (!e.detail) openTable(t.schema, t.name) }}
      onContextMenu={(e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, () => tableMenu(t)) }}>
      <Icon name={t.kind === 'view' ? 'eye' : 'table'} /><span>{q && t.schema !== schema.value && <i>{t.schema}.</i>}{t.name}</span>{t.rows != null && <small class="num">{short(t.rows)}</small>}
    </button>
  )
  // The same rows until the tables change, and the open one marked by hand: with thousands of tables, opening one touches two.
  const rows = useMemo(() => [plain.map(row), views.length > 0 && <h3>Views</h3>, views.map(row)], [tables.value, schema.value, q])
  useLayoutEffect(() => {
    list.current!.querySelector('[aria-current]')?.removeAttribute('aria-current')
    list.current!.querySelector(`[data-id=${JSON.stringify(activeId.value)}]`)?.setAttribute('aria-current', 'page')
  }, [activeId.value, rows])
  const size = (e: MouseEvent) => {
    e.preventDefault()
    const x = e.clientX - settings.value.side
    const go = (m: MouseEvent) => set({ side: Math.max(180, Math.min(480, m.clientX - x)) })
    const up = () => { removeEventListener('mousemove', go); removeEventListener('mouseup', up) }
    addEventListener('mousemove', go)
    addEventListener('mouseup', up)
  }
  return (
    <aside class="side" aria-label="Tables">
      <header>
        {host.home ? <a href={host.home} aria-label="Stroke"><Mark /></a> : <Mark />}
        <button type="button" class="db" title={i ? `${i.version}${i.host ? ` on ${i.host}` : ''}` : undefined} onClick={(e) => menuUnder(e, mainMenu)}>
          <b>{i ? i.name || i.database : '\u00a0'}</b><Icon name="chevron-down" />
        </button>
        <Btn icon="panel-left" label="Hide the sidebar" combo="Mod+B" onClick={() => set({ sidebar: false })} />
      </header>
      <label class="field"><Icon name="search" /><input autocomplete="off" placeholder="Find a table" aria-label="Find a table" value={find.value} spellcheck={false} onInput={(e) => (find.value = e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && hits[0] && q) { openTable(hits[0].schema, hits[0].name); find.value = ''; e.currentTarget.blur() }
          else if (e.key === 'Escape') { find.value = ''; e.currentTarget.blur() }
          else if (e.key === 'ArrowDown') { e.preventDefault(); list.current!.querySelector('button')?.focus() }
        }} /><kbd>/</kbd></label>
      {schemas.value.length > 1 && <button type="button" class="schema" onClick={(e) => menuUnder(e, () => schemas.value.map((s) => ({ label: s, hint: String(tables.value.filter((t) => t.schema === s).length), checked: s === schema.value, run: () => (schemaPick.value = s) })), schemas.value.length > 8)}><small>Schema</small><span>{schema.value}</span><Icon name="chevron-down" /></button>}
      {i?.shared && <p class="quiet">Shared with you{i.readonly && ', read-only'}</p>}
      <nav ref={list} onKeyDown={move}>
        {!i && Array.from({ length: 9 }, (_, n) => <p key={n} class="ghost" style={{ width: `${40 + ((n * 29) % 45)}%` }} />)}
        {rows}
        {i && !hits.length && <p class="quiet">{q ? 'No table matches.' : 'No tables here.'}</p>}
      </nav>
      <div class="foot">
        {(!i || api.has('query')) && <button type="button" disabled={!i} onClick={() => openSql()}><Icon name="terminal" /><span>SQL console</span><kbd>{keys('Alt+N')}</kbd></button>}
        {host.live?.text && <button type="button" onClick={openShared}><Icon name="terminal" /><span>Shared console</span></button>}
        {(!i || api.has('schema')) && <button type="button" disabled={!i} onClick={() => openDiagram(schema.value)}><Icon name="workflow" /><span>Diagram</span></button>}
      </div>
      <div class="size" onMouseDown={size} onDblClick={() => set({ side: 240 })} />
    </aside>
  )
}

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
  ...(api.has('query') ? [{ label: 'Query it', icon: 'terminal' as const, run: () => openSql(`select *\nfrom ${typed(t.schema, t.name)}\nlimit 100;\n`, t.name) }] : []),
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
async function signOut() {
  try {
    await api.send('logout', {})
    for (const k of Object.keys(sessionStorage)) if (k.startsWith(`${host.place}:`)) sessionStorage.removeItem(k)
    location.reload()
  } catch (e) {
    complain('Not signed out', e)
  }
}
const mainMenu = (): MenuEntry[] => [
  { title: [info.value?.version, info.value?.host].filter(Boolean).join(' on ') || 'Not connected' },
  ...(info.value?.user ? [{ title: `Signed in as ${info.value.user}` }] : []),
  { label: 'Go to anything', icon: 'search', hint: keys('Mod+K'), run: () => (overlay.value = 'palette') },
  { label: 'Reload the table list', icon: 'refresh-cw', run: () => void reloadTables() },
  ...(canDdl() ? [{ label: 'New table', icon: 'plus' as const, run: newTable }] : []),
  { label: 'Theme', icon: 'palette', run: () => openMenu({ x: 12, y: 48 }, themeMenu) },
  { label: 'Keyboard shortcuts', icon: 'keyboard', hint: '?', run: () => (overlay.value = 'keys') },
  ...(host.links ?? []).map((l) => ({ label: l.label, icon: 'arrow-up-right' as const, run: () => void open(l.href, '_blank', 'noopener') })),
  ...(info.value?.signOut ? ['-' as const, { label: 'Sign out', icon: 'log-out' as const, run: () => void signOut() }] : []),
  ...(host.leave ? ['-' as const, { label: host.leave.label, icon: 'log-out' as const, run: host.leave.run }] : []),
]

function Tabs() {
  const strip = useRef<HTMLDivElement>(null)
  useSignalEffect(() => {
    activeId.value
    tabs.value
    requestAnimationFrame(() => strip.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  })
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
    { label: 'Close the others', off: tabs.value.length < 2, run: () => tabs.value.filter((x) => x.id !== t.id).forEach((x) => close(x.id)) },
    { label: 'Close all', run: () => tabs.value.forEach((x) => close(x.id)) },
  ]
  return (
    <div class="tabs">
      {!settings.value.sidebar && <Btn icon="panel-left" label="Show the sidebar" combo="Mod+B" onClick={() => set({ sidebar: true })} />}
      <div class="strip" role="tablist" aria-label="Open tabs" ref={strip} onKeyDown={move} onMouseDownCapture={() => delete strip.current!.dataset.keys} onWheel={(e) => { if (!e.deltaX) strip.current!.scrollLeft += e.deltaY }}>
        {tabs.value.map((t) => (
          <div key={t.id} class="t" data-on={t.id === activeId.value || undefined} onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); close(t.id) } }} onContextMenu={(e) => { e.preventDefault(); openMenu({ x: e.clientX, y: e.clientY }, () => menu(t)) }}>
            <button type="button" role="tab" aria-selected={t.id === activeId.value} tabIndex={t.id === activeId.value ? 0 : -1} onMouseDown={(e) => { if (e.button === 0) activeId.value = t.id }} onClick={() => (activeId.value = t.id)}
              title={t.kind === 'table' ? `${t.schema}.${t.name}` : undefined}><Icon name={icon(t)} /><span>{label(t)}</span><Here tab={t} />{t.kind === 'table' && t.view && <Icon name="list-filter" class="dim" />}</button>
            <button type="button" class={`x${unsaved.value[t.id] ? ' dirty' : ''}`} tabIndex={-1} aria-hidden title={`Close ${label(t)}`} onClick={() => close(t.id)}><Icon name="x" /></button>
          </div>
        ))}
      </div>
      {api?.has('query') && <Btn icon="plus" label="New SQL console" combo="Alt+N" onClick={() => openSql()} />}
      <span class="gap" />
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
    { label: 'Reload the table list', icon: 'refresh-cw', run: () => void reloadTables() },
  ...(canDdl() ? [{ label: 'New table', icon: 'plus' as const, run: newTable }] : []),
    { label: 'Keyboard shortcuts', icon: 'keyboard', run: () => (overlay.value = 'keys') },
    { label: settings.value.sidebar ? 'Hide the sidebar' : 'Show the sidebar', icon: 'panel-left', run: () => set({ sidebar: !settings.value.sidebar }) },
    ...THEMES.map((t): Entry => ({ label: `Theme: ${t.label}`, icon: 'palette', run: () => set({ theme: t.id }) })),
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
    </Dialog>
  )
}
const entry = (t: SchemaTable, many: boolean): Entry => ({ label: t.name, note: many ? t.schema : t.kind === 'view' ? 'view' : t.rows != null ? short(t.rows) : undefined, icon: t.kind === 'view' ? 'eye' : 'table', run: () => openTable(t.schema, t.name) })

const KEYS: [string, [string, string][]][] = [
  ['Anywhere', [['Mod+K', 'Go to anything'], ['/', 'Find a table'], ['Mod+B', 'Show or hide the sidebar'], ['Alt+N', 'New SQL console'], ['Alt+W', 'Close the tab'], ['Alt+1', 'First tab, and so on to 9'], ['Alt+[', 'Tab before, and ] for the next']]],
  ['Rows', [['↵', 'Edit the cell'], ['Space', 'Row details, or flip a true or false'], ['Mod+C', 'Copy the selection'], ['Mod+V', 'Paste into cells'], ['⌫', 'Clear to NULL'], ['Mod+⌫', 'Delete the rows'], ['Mod+Z', 'Undo an edit'], ['Mod+S', 'Save the edits'], ['Alt+↵', 'Open the row it points at'], ['Mod+F', 'Search rows']]],
  ['SQL', [['Mod+↵', 'Run the statement or the selection'], ['Mod+Shift+↵', 'Run everything'], ['Ctrl+Space', 'Suggest'], ['Mod+/', 'Comment the line']]],
]
function Shortcuts() {
  return <Dialog title="Keyboard shortcuts" class="keys" close={() => (overlay.value = null)}>
    {KEYS.map(([t, list]) => <section key={t}><h2>{t}</h2><dl>{list.map(([k, d]) => <div key={k}><dt>{d}</dt><dd><kbd>{keys(k)}</kbd></dd></div>)}</dl></section>)}
  </Dialog>
}

function Login({ again }: { again?: boolean }) {
  const error = useSignal('')
  const busy = useSignal(false)
  const go = async (e: SubmitEvent) => {
    e.preventDefault()
    const password = new FormData(e.currentTarget as HTMLFormElement).get('password')
    busy.value = true
    try {
      await api.send('login', { password })
      if (again) needsLogin.value = false
      else await load()
    } catch (x) {
      error.value = (x as Error).message
      ;(e.target as HTMLFormElement).querySelector('input')?.select()
    }
    busy.value = false
  }
  return (
    <form class="login" onSubmit={(e) => void go(e)}>
      <Mark />
      <h1>{again ? 'You are signed out' : 'Studio'}</h1>
      <label for="sk-pw">Password</label>
      <input id="sk-pw" class="box" name="password" type="password" autocomplete="current-password" autofocus required aria-invalid={!!error.value} aria-describedby="sk-pw-error" onInput={() => (error.value = '')} />
      <p id="sk-pw-error" role="alert">{error.value}</p>
      <button type="submit" class="b main" disabled={busy.value}>Open</button>
    </form>
  )
}

function Failed() {
  const f = failure.value!
  const { title, text } = host.trouble?.(f) ?? { title: f.offline ? "The studio isn't answering" : f.status === 401 ? 'Not signed in' : "The database didn't open", text: f.message }
  return <div class="failed"><Mark /><h1>{title}</h1><p>{text}</p>
    <div class="row"><Btn class="main" onClick={() => void load()}>Try again</Btn>{host.leave && <Btn onClick={host.leave.run}>{host.leave.label}</Btn>}</div></div>
}

function Toasts() {
  return <div class="toasts" role="status">{toasts.value.map((t) => <div key={t.id} class={t.bad ? 'bad' : ''}>
    <Icon name={t.bad ? 'triangle-alert' : 'check'} /><p><b>{t.text}</b>{t.detail && <span>{t.detail}</span>}</p>
    {t.action && <Btn onClick={() => { t.action!.run(); drop(t.id) }}>{t.action.label}</Btn>}<Btn icon="x" label="Dismiss" onClick={() => drop(t.id)} /></div>)}</div>
}
