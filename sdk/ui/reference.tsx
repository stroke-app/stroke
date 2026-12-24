/** The database explained: every table with what it is for, its columns and links, and the code to use it. */
import { useSignal, type Signal } from '@preact/signals'
import type { ComponentChildren, JSX } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks'
import { defaultOf, describe, inOrder, many, markdown, nameOf, needed, pointing, tidy, type Link } from '../src/markdown.ts'
import type { Cell, Index, SchemaTable } from '../src/protocol.ts'
import { copyText, download, typed } from './export.ts'
import { Btn, Choose, Icon, menuUnder, short } from './parts.tsx'
import { agent, AGENTS, clients, code, connect, ddl, example, LIMIT, ops, pieces, typescript, type Agent, type Client } from './samples.ts'
import { activeId, api, find, goal, host, idOf, info, openSql, openTable, set, settings, signOut, tables } from './state.ts'

const refOf = (t: SchemaTable) => nameOf(t.schema === info.value?.database ? '' : t.schema, t.name)

/** Markdown, as much of it as a description needs. Nothing in it is ever HTML. */
function Text({ children: text }: { children: string }): JSX.Element {
  const line = (s: string): ComponentChildren[] => s.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/).map((p) => {
    const link = /^\[(.+)\]\((.+)\)$/.exec(p)
    return link ? <a href={link[2]} target="_blank" rel="noopener noreferrer">{link[1]}</a> : /^`.+`$/.test(p) ? <code>{p.slice(1, -1)}</code> : /^\*\*.+\*\*$/.test(p) ? <b>{p.slice(2, -2)}</b> : p
  })
  return <div class="text">{text.trim().split(/\n\s*\n/).map((b) => (/^#+ /.test(b) ? <h3>{line(b.replace(/^#+ /, ''))}</h3> : /^[-*] /.test(b) ? <ul>{b.split(/\n(?=[-*] )/).map((l) => <li>{line(l.slice(2))}</li>)}</ul> : <p>{line(b)}</p>))}</div>
}

function Code({ text, names }: { text: string; names?: boolean }): JSX.Element {
  return useMemo(() => <pre tabIndex={0}><code>{pieces(text, names).map(([s, c]) => (c ? <i class={c}>{s}</i> : s))}</code></pre>, [text])
}

const label = { read: 'Read', insert: 'Insert', update: 'Update', delete: 'Delete' } as const
type Shown = 'row' | 'types' | 'create' | 'result'

/** The code for a table, and under it a row, its types and what came back. */
function Panel({ t, client }: { t: SchemaTable; client: Signal<Client> }): JSX.Element {
  const op = useSignal<ReturnType<typeof ops>[0]>('read')
  const shown = useSignal<Shown>('row')
  const result = useSignal<{ text: string; note: string; bad?: boolean } | null>(null)
  const busy = useSignal(false)
  const all = ops(t)
  const sample = code(client.value, op.value, t)
  const below = shown.value === 'result' ? (result.value?.text ?? '') : shown.value === 'types' ? typescript(t) : shown.value === 'create' ? ddl(t) : example(t)
  const run = async () => {
    busy.value = true
    const from = performance.now()
    try {
      const r = await api.rows({ schema: t.schema, table: t.name, limit: LIMIT })
      // Only what was asked for: older bridges send one more row to say there are more.
      const rows = r.rows.slice(0, LIMIT)
      const value = (v: Cell, i: number) => {
        if (typeof v === 'string' && /json/i.test(t.columns[i]?.type ?? '')) try { return JSON.parse(v) } catch { /* not JSON after all */ }
        return v
      }
      result.value = { text: JSON.stringify(rows.map((x) => Object.fromEntries(r.columns.map((c, i) => [c, value(x[i]!, i)]))), null, 2), note: `${many(rows.length, 'row')} in ${Math.round(performance.now() - from)} ms` }
    } catch (e) {
      result.value = { text: (e as Error).message, note: 'Not run', bad: true }
    }
    busy.value = false
    shown.value = 'result'
  }
  const tab = (v: Shown, text: string) => <button type="button" role="tab" aria-selected={shown.value === v} onClick={() => (shown.value = v)}>{text}</button>
  return (
    <div class="codes">
      <div class="ex">
        <header>
          <div class="words" role="tablist" aria-label="What to do">{all.map((o) => <button key={o} type="button" role="tab" aria-selected={op.value === o} onClick={() => (op.value = o)}>{label[o]}</button>)}</div>
          <span class="gap" />
          <Which client={client} />
          <Btn icon="copy" label="Copy the code" onClick={() => copyText(sample, 'Copied')} />
        </header>
        <Code text={sample} />
        {(!info.value?.bare && op.value === 'read' || api.has('query')) && <div class="do">
          {!info.value?.bare && op.value === 'read' && <Btn icon="play" disabled={busy.value} onClick={() => void run()}>Run</Btn>}
          {api.has('query') && <Btn icon="terminal" onClick={() => openSql(`${code('sql', op.value, t)}\n`, t.name)}>Open in the console</Btn>}
        </div>}
      </div>
      <div class="ex">
        <header>
          <div class="words" role="tablist" aria-label="What it looks like">{tab('row', 'Example')}{tab('types', 'TypeScript')}{tab('create', 'SQL')}{result.value && tab('result', 'Result')}</div>
          <span class="gap" />
          {shown.value === 'result' && <small class="num">{result.value?.note}</small>}
          <Btn icon="copy" label="Copy this" onClick={() => copyText(below, 'Copied')} />
        </header>
        {shown.value === 'result' && result.value?.bad ? <pre class="wrong" role="alert">{below}</pre> : <Code text={below} names={shown.value === 'row' || shown.value === 'result'} />}
      </div>
    </div>
  )
}

function Which({ client }: { client: Signal<Client> }) {
  return clients().length > 1 ? <Choose label="Code for" now={client.value} of={clients()} set={(v) => (client.value = v)} /> : <small>SQL</small>
}

/** How an agent reads all of this: a command with this page's own address in it. */
function Agents(): JSX.Element {
  const i = info.value!
  const to = AGENTS.find(([, a]) => a === settings.value.agent)?.[1] ?? 'claude'
  const name = (i.name || i.database).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'database'
  const token = i.signOut ? `${name.replaceAll('-', '_').toUpperCase().replace(/^(?=\d)/, 'DB_')}_TOKEN` : ''
  const text = agent(to, document.baseURI, name, token)
  return <div class="ex">
    <header><h2>Agents</h2><span class="gap" /><Choose label="Set up" now={to} of={AGENTS} set={(agent: Agent) => set({ agent })} /><Btn icon="copy" label="Copy how to add it" onClick={() => copyText(text, 'Copied')} /></header>
    <Code text={text} names />
    {token && <p>The token is {i.user ? `${i.user}:password` : 'the password'}.</p>}
  </div>
}
const FILES = [['llms.txt', 'the way in, for an agent'], ['reference.md', 'every table, as Markdown'], ['reference.json', 'types, keys and links, as JSON'], ['schema.sql', 'every table, as CREATE TABLE']] as const

/** What a table is: what it is for, its columns, its indexes, and what points at it. */
export function About({ t, indexes, into, go, names }: { t: SchemaTable; indexes: Index[]; into: Link[]; go: (t: SchemaTable) => void; names?: boolean }): JSX.Element {
  const other = indexes.filter((i) => names || !i.primary)
  const to = (x: SchemaTable | undefined, text: string) => (x ? <button type="button" class="link mono" onClick={() => go(x)}>{text}</button> : <span class="mono">{text}</span>)
  const undescribed = api.canEdit && api.has('query') && info.value?.engine === 'postgres' && !t.comment
  return (
    <>
      {t.comment ? <Text>{t.comment}</Text> : undescribed && <p><button type="button" class="ask" onClick={() => openSql(`comment on ${t.kind} ${typed(t.schema, t.name)}\n  is 'What ${t.name.replaceAll("'", "''")} is for.';\n`, `Describe ${t.name}`)}>Say what it is for</button></p>}
      <ul class="columns">{t.columns.map((c) => {
        const f = t.foreignKeys.find((x) => x.columns.includes(c.name))
        const d = defaultOf(c)
        return <li key={c.name}>
          <b class="mono">{c.name}</b><span class="mono dim">{tidy(c.type)}</span>
          <div>
            <p>
              {c.primaryKey && <em><Icon name="key-round" class="pk" />primary key</em>}
              {!c.primaryKey && t.kind === 'table' && needed(c, t) && <em class="must">required</em>}
              {c.nullable && !c.primaryKey && t.kind === 'table' && <em>nullable</em>}
              {c.generated && <em>computed</em>}
              {d === 'counted' && <em>counts up by itself</em>}
              {d && d !== 'counted' && <em>default <code>{d.text}</code></em>}
              {f && <em class="to"><Icon name="link" />{to(find(f.refSchema || t.schema, f.refTable), `${nameOf(f.refSchema === t.schema ? '' : f.refSchema, f.refTable)}.${f.refColumns[f.columns.indexOf(c.name)] ?? ''}`)}</em>}
            </p>
            {c.options && <p class="one">{c.options.map((o) => <code key={o}>{o}</code>)}</p>}
            {c.comment && <Text>{c.comment}</Text>}
          </div>
        </li>
      })}</ul>
      {other.length > 0 && <><h3>Indexes</h3><ul class="more">{other.map((i) => <li key={i.name} title={i.name}><span class="mono">{i.columns.join(', ')}</span>{i.primary ? <em>primary key</em> : i.unique && <em>unique</em>}{names && <em class="mono">{i.name}</em>}</li>)}</ul></>}
      {into.length > 0 && <><h3>Used by</h3><ul class="more">{into.map(({ from: x, columns }) => <li key={`${x.schema}.${x.name}.${columns}`}>{to(x, `${nameOf(x.schema === t.schema ? '' : x.schema, x.name)}.${columns.join(', ')}`)}</li>)}</ul></>}
    </>
  )
}

/** About as tall as the section will be, so the scroll bar is nearly right before it is drawn. */
const guess = (t: SchemaTable) => Math.max(500, 170 + t.columns.length * 34 + (t.foreignKeys.length ? 80 : 0))

function Section({ t, indexes, into, client, near }: { t: SchemaTable; indexes: Index[]; into: Link[]; client: Signal<Client>; near: (el: Element, seen: () => void) => () => void }): JSX.Element {
  const box = useRef<HTMLElement>(null)
  const seen = useSignal(false)
  const tall = useRef(0)
  useLayoutEffect(() => near(box.current!, () => { tall.current = box.current!.offsetHeight; seen.value = true }), [])
  // Drawn above what is being read: that stays where it is. Not every browser does this by itself, so none is asked to.
  useLayoutEffect(() => {
    const b = box.current!.parentElement!
    const { top, height } = box.current!.getBoundingClientRect()
    if (seen.value && top + tall.current <= b.getBoundingClientRect().top + 1) b.scrollTop += height - tall.current
  }, [seen.value])
  const id = idOf(t.schema, t.name)
  if (!seen.value) return <section ref={box} data-id={id} style={{ minHeight: `${guess(t)}px` }} />
  return (
    <section ref={box} data-id={id} aria-label={refOf(t)}>
      <div class="says">
        <header>
          <h2>{refOf(t)}</h2>{t.kind === 'view' && <span class="badge"><Icon name="eye" />View</span>}{t.rows != null && <small class="num" title={many(t.rows, 'row')}>{short(t.rows)} rows</small>}
          <span class="gap" />
          <Btn icon="copy" class="quiet" label="Copy as Markdown" onClick={() => copyText(`${[`# ${refOf(t)}`, ...describe(t, indexes, into, (s, n) => nameOf(s === info.value!.database ? '' : s, n))].join('\n\n')}\n`, 'Copied as Markdown')} />
          {host.address && <Btn icon="link" class="quiet" label="Copy a link to here" onClick={() => { const u = new URL(location.href); u.searchParams.set('table', `${t.schema}.${t.name}`); copyText(u.href, 'Link copied') }} />}
          {!host.reference && <Btn icon="table" onClick={() => openTable(t.schema, t.name)}>Open</Btn>}
        </header>
        <About t={t} indexes={indexes} into={into} go={jump} />
      </div>
      <Panel t={t} client={client} />
    </section>
  )
}

/** To the section of a table in this reference. */
const jump = (t: SchemaTable) => (host.reference ? openTable(t.schema, t.name) : (goal.value = { id: idOf(t.schema, t.name) }))

export function Reference(): JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const client = useSignal<Client>(clients().find(([, c]) => c === settings.value.client)?.[1] ?? 'sql')
  const indexes = useSignal<Record<string, Index[]> | null>(null)
  const here = useSignal('')
  const i = info.value!
  const list = useMemo(() => inOrder(tables.value), [tables.value])
  useEffect(() => {
    // Older bridges can't say, and then the indexes are left out.
    if (!api.has('indexes')) return void (indexes.value = {})
    api.send('indexes', {}).then((r) => (indexes.value = r.indexes), () => (indexes.value = {}))
  }, [list])
  useEffect(() => { if (client.value !== settings.value.client) set({ client: client.value }) }, [client.value])

  // A section is drawn when it comes near, and stays.
  const calls = useRef(new Map<Element, () => void>())
  const eye = useRef<IntersectionObserver | null>(null)
  const near = (el: Element, seen: () => void) => {
    eye.current ??= new IntersectionObserver((all) => all.forEach((e) => { if (e.isIntersecting) { calls.current.get(e.target)?.(); eye.current!.unobserve(e.target) } }), { root: box.current, rootMargin: '900px 0px' })
    calls.current.set(el, seen)
    eye.current.observe(el)
    return () => { calls.current.delete(el); eye.current?.unobserve(el) }
  }
  useEffect(() => () => eye.current?.disconnect(), [])

  const into = useMemo(() => pointing(list), [list])

  // Sections on the way are drawn as it goes, and get taller or shorter: it follows until they are still.
  const going = useRef<object | null>(null)
  const ready = !!indexes.value && list.length > 0
  useEffect(() => {
    const g = goal.value
    const b = box.current
    if (!g || !ready || !b) return
    going.current = g
    let left = 24
    const step = () => {
      const el = g.id ? b.querySelector(`[data-id=${JSON.stringify(g.id)}]`) : b.firstElementChild
      if (going.current !== g) return
      if (!el || !left--) { going.current = null; return look() }
      b.scrollTop += el.getBoundingClientRect().top - b.getBoundingClientRect().top
      requestAnimationFrame(step)
    }
    step()
  }, [goal.value, ready])
  const stop = () => { going.current = null }

  const look = () => {
    const b = box.current
    if (!b?.clientHeight) return
    const top = b.getBoundingClientRect().top + 80
    const all = b.querySelectorAll<HTMLElement>('[data-id]')
    // The last one that starts above the line. They are in order, so half of them can be left out each time.
    let lo = 0
    let hi = all.length
    while (lo < hi) { const mid = (lo + hi) >> 1; all[mid]!.getBoundingClientRect().top <= top ? (lo = mid + 1) : (hi = mid) }
    const at = all[lo - 1]?.dataset.id ?? ''
    here.value = at
    if (host.reference && !going.current) activeId.value = at
  }
  const at = list.find((t) => idOf(t.schema, t.name) === here.value)
  const text = () => markdown(i, list, indexes.value ?? {})
  const count = (kind: string) => list.filter((t) => t.kind === kind).length
  const views = count('view')
  return (
    <div class="tab">
      <div class="tools">
        {host.reference && <Btn icon="panel-left" label={`${settings.value.sidebar ? 'Hide' : 'Show'} the sidebar`} combo="Mod+B" onClick={() => set({ sidebar: !settings.value.sidebar })} />}
        <button type="button" class="b jump" aria-haspopup="menu" title="Go to a table" onClick={(e) => menuUnder(e, () => [{ label: 'Overview', checked: !at, run: () => (goal.value = { id: '' }) }, ...list.map((t) => ({ label: refOf(t), checked: t === at, run: () => jump(t) }))], true)}><span>{at ? refOf(at) : 'Overview'}</span><Icon name="chevron-down" /></button>
        <span class="gap" />
        <Btn icon="copy" title="The whole database as Markdown, for an agent or a document" onClick={() => copyText(text(), 'Copied as Markdown')}>Copy as Markdown</Btn>
        <Btn icon="download" label="Download the Markdown" onClick={() => download(`${i.name || i.database || 'database'}.md`, [text()], 'text/markdown')} />
      </div>
      <div class="book" ref={box} tabIndex={0} role="group" aria-label="Reference" onScroll={look} onWheel={stop} onPointerDown={stop} onKeyDown={(e) => {
        stop()
        // Safari glides there, and what is drawn on the way would stop it.
        if (e.key === 'Home' && e.target === e.currentTarget) { e.preventDefault(); goal.value = { id: '' } }
      }}>
        {ready && <>
          <section class="first">
            <div class="says">
              <h1>{i.name || i.database}</h1>
              <p class="facts">{[i.version || i.engine, many(count('table'), 'table'), views && many(views, 'view')].filter(Boolean).join(', ')}</p>
              <Text>{i.about || 'Every table and column, how they are linked, and the code to use them.'}</Text>
              {i.agents && host.address && <><h2 class="h3">For agents and scripts</h2><ul class="files">{FILES.map(([f, says]) => <li key={f}><a class="mono" href={f} target="_blank" rel="noopener">{f}</a><span>{says}</span></li>)}</ul></>}
            </div>
            <div class="codes">
              {/^(postgres|mysql|sqlite)$/.test(i.engine) && <div class="ex">
                <header><h2>Connect</h2><span class="gap" /><Which client={client} /><Btn icon="copy" label="Copy the code" onClick={() => copyText(connect(client.value), 'Copied')} /></header>
                <Code text={connect(client.value)} />
              </div>}
              {i.agents && host.address && <Agents />}
              {(i.user || i.signOut) && <div class="who">
                <Icon name={i.readonly ? 'lock' : 'pencil'} />
                <p><b>{i.user ?? 'Signed in'}</b><span>{i.bare ? 'Can see the structure' : i.readonly ? 'Can read' : 'Can read and edit'}</span></p>
                {i.signOut && <Btn onClick={() => void signOut()}>Sign out</Btn>}
              </div>}
            </div>
          </section>
          {list.map((t) => <Section key={idOf(t.schema, t.name)} t={t} indexes={indexes.value![`${t.schema}.${t.name}`] ?? []} into={into.get(`${t.schema}.${t.name}`) ?? []} client={client} near={near} />)}
        </>}
        {!list.length && <div class="note"><p>This database has no tables yet.</p></div>}
      </div>
    </div>
  )
}
