/** The SQL console. */
import { batch, signal, useSignal, type Signal } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import type { QueryResult } from '../src/protocol.ts'
import { kindOf, splitSql } from '../src/sql.ts'
import { ApiError } from './api.ts'
import { Chart, drawing, plots, type Drawn } from './chart.tsx'
import { coloured, dialect, Editor, type EditorHandle } from './editor.tsx'
import { copyText, download, FORMATS, typed, writer, type Format } from './export.ts'
import { Grid, show, type Pos } from './grid.ts'
import type { IconName } from './icons.ts'
import { asJson, Tree, type Json } from './json.tsx'
import { Peek, type Peeked } from './peek.tsx'
import { Btn, Choose, Ghosts, hold, Icon, keys, menuUnder, openMenu, plural, type MenuEntry } from './parts.tsx'
import { activeId, api, complain, host, info, learnAll, read, reloadTables, schema, tables, tabs, toast, touched, write, type Tab } from './state.ts'
import { pretty, tidy } from './text.ts'
import { openValue } from './value.ts'

interface Kept { sql: string; name?: string; at?: number }
const history = signal<Kept[]>([])
const saved: Signal<Kept[]> = signal([])
export function loadQueries(): void {
  history.value = read(`${host.place}:history`, [])
  saved.value = read(`${host.place}:saved`, [])
}
export const savedQueries: Signal<Kept[]> = saved
const remember = (sql: string) => {
  history.value = [{ sql, at: Date.now() }, ...history.value.filter((h) => h.sql !== sql)].slice(0, 100)
  write(`${host.place}:history`, history.value)
}

type View = 'table' | 'json' | 'chart'
interface Ran { sql: string; result?: QueryResult; error?: ApiError; from: number }

export function SqlTab({ tab }: { tab: Extract<Tab, { kind: 'sql' }> }): JSX.Element {
  const store = `${host.place}:${tab.id}`
  const ed = useRef<EditorHandle | null>(null)
  const ran = useSignal<Ran[]>([])
  const pick = useSignal(0)
  const as = useSignal<View>('table')
  const busy = useSignal(false)
  const stop = useRef<AbortController | null>(null)
  const split = useSignal(read(`${host.store}:split`, 36))
  const root = useRef<HTMLDivElement>(null)

  async function run(all: boolean, wrap = '') {
    if (busy.value) return
    const whole = all ? { text: ed.current!.text(), from: 0 } : ed.current!.picked()
    const d = dialect()
    const list = splitSql(whole.text, d)
    if (!list.length) return
    busy.value = true
    const c = (stop.current = new AbortController())
    const out: Ran[] = []
    // Reads go one by one, each with its own result. Anything else goes as it
    // is, because BEGIN and COMMIT only mean something on one connection.
    const apart = list.length > 1 && list.every((s) => kindOf(s.text, d).reads)
    for (const s of apart ? list : [{ text: whole.text, from: 0 }]) {
      try {
        out.push({ sql: s.text, from: whole.from + s.from, result: await api.query(wrap + s.text, c.signal) })
      } catch (e) {
        if (c.signal.aborted) break
        const err = e instanceof ApiError ? e : new ApiError(String(e))
        if (err.status === 401) complain('Signed out', e)
        out.push({ sql: s.text, from: whole.from + s.from - wrap.length, error: err })
        break
      }
    }
    if (out.length) {
      batch(() => {
        ran.value = out
        pick.value = out.length - 1
      })
    }
    busy.value = false
    if (!wrap) remember(whole.text.trim())
    if (list.some((s) => /^(create|alter|drop|truncate|insert|delete|rename|comment)$/.test(kindOf(s.text, d).verb)) && !out.at(-1)?.error) {
      void reloadTables()
      touched.value++
      host.live?.changed('')
    }
  }

  const keep = () => {
    const sql = ed.current!.text().trim()
    if (!sql) return
    const name = prompt('Name this query', tab.title)
    if (!name) return
    saved.value = [{ name, sql }, ...saved.value.filter((s) => s.name !== name)]
    write(`${host.place}:saved`, saved.value)
    tabs.value = tabs.value.map((t) => (t.id === tab.id ? { ...tab, title: name } : t))
    toast('Saved in this browser')
  }
  const put = (k: Kept) => { ed.current!.set(k.sql); ed.current!.focus() }
  const line = (s: string) => s.replace(/\s+/g, ' ').slice(0, 90)
  const older = (): MenuEntry[] => [
    ...(saved.value.length ? [{ title: 'Saved' }, ...saved.value.map((s) => ({ label: s.name!, icon: 'bookmark' as const, run: () => put(s) })),
      { label: 'Remove a saved query', icon: 'trash-2' as const, run: () => openMenu({ x: innerWidth / 2 - 150, y: 120 }, () => saved.value.map((s) => ({ label: s.name!, bad: true, run: () => { saved.value = saved.value.filter((x) => x !== s); write(`${host.place}:saved`, saved.value) } }))) }] : []),
    { title: history.value.length ? 'Run before' : 'What you run is kept here, in this browser.' },
    ...history.value.map((h) => ({ label: line(h.sql), run: () => put(h) })),
  ]

  useEffect(() => { if (!api.has('schema')) void learnAll() }, [])
  const on = activeId.value === tab.id
  useLayoutEffect(() => {
    if (!on) return
    // At once, so the first letters aren't lost, and again after a dialog that closes gives focus back.
    ed.current!.focus()
    requestAnimationFrame(() => ed.current?.focus())
  }, [on])
  const drag = (e: PointerEvent) => {
    e.preventDefault()
    const b = root.current!.getBoundingClientRect()
    const free = hold(root.current!, 'row-resize')
    const pane = root.current!.querySelector<HTMLElement>('.editor')!
    let y = e.clientY
    let frame = 0
    const draw = () => { frame = 0; pane.style.height = `${at()}%` }
    const at = () => Math.max(12, Math.min(85, ((y - b.top) / b.height) * 100))
    const move = (m: PointerEvent) => { y = m.clientY; frame ||= requestAnimationFrame(draw) }
    const up = () => {
      cancelAnimationFrame(frame)
      free()
      split.value = at()
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      removeEventListener('pointercancel', up)
      write(`${host.store}:split`, split.value)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', up)
  }
  const r = ran.value[pick.value]
  const bad = r?.error?.info.position ? r.from + r.error.info.position - 1 : -1
  const code = info.value?.engine ?? ''

  const result = r?.result?.columns.length ? r.result : undefined
  const runs = keys('Mod+Enter').replace('Enter', '↵')

  return (
    <div class={`tab sql${ran.value.length ? '' : ' new'}`} ref={root}>
      <div class="tools">
        {busy.value ? <Btn class="main run" icon="square" onClick={() => { stop.current?.abort(); busy.value = false }}>Stop</Btn>
          : <Btn class="main run" icon="play" title="Run the selection, or the statement the cursor is in" onClick={() => void run(false)}>Run <kbd>{runs}</kbd></Btn>}
        <Btn class="line" disabled={busy.value} title={keys('Mod+Shift+Enter').replace('Enter', '↵')} onClick={() => void run(true)}>Run all</Btn>
        {/postgres|mysql|sqlite|cockroach|duckdb/.test(code) && <Btn class="line" disabled={busy.value} title="How the database would run it" onClick={() => void run(false, /sqlite/.test(code) ? 'EXPLAIN QUERY PLAN ' : 'EXPLAIN ')}>Explain</Btn>}
        <span class="gap" />
        <Btn icon="bookmark" label="Save this query" onClick={keep} />
        <Btn icon="history" label="Saved and earlier queries" onClick={(e) => menuUnder(e, older, true)} />
      </div>
      <div class="editor" style={{ height: `${split.value}%` }}><Editor initial={read(store, tab.text ?? '', 'sessionStorage')} bad={bad} shared={tab.shared ? host.live?.text : undefined} handle={(h) => (ed.current = h)} onRun={(all) => void run(all)}
        onText={(t) => { if (!tab.shared) write(store, t, 'sessionStorage') }} /></div>
      <div class="grip" role="separator" aria-orientation="horizontal" onPointerDown={drag} onDblClick={() => { split.value = 36; write(`${host.store}:split`, 36) }} />
      <div class={`results${busy.value ? ' busy' : ''}`}>
        {!r ? busy.value ? <Ghosts /> : <Start put={put} run={(k) => { put(k); void run(true) }} />
          : r.error ? <div class="note bad"><Icon name="triangle-alert" /><pre>{r.error.message}</pre>
            {r.error.info.detail && <p>{r.error.info.detail}</p>}{r.error.info.hint && <p>{r.error.info.hint}</p>}
            {bad >= 0 && <Btn onClick={() => ed.current!.show(bad)}>Go to line {ed.current!.text().slice(0, bad).split('\n').length}</Btn>}</div>
          : result ? <Results key={pick.value} r={result} as={as} />
          : <div class="note"><p>{r.result!.command ?? 'Done'}{r.result!.rowCount != null && `, ${plural(r.result!.rowCount, 'row')} changed`}</p></div>}
      </div>
      <footer>
        {ran.value.length > 1 && <Choose label="Result" now={pick.value} set={(i) => (pick.value = i)} of={ran.value.map((x, i) => [`${i + 1}. ${line(x.sql)}`, i] as const)}>{`${r?.error ? 'Error' : 'Result'} ${pick.value + 1} of ${ran.value.length}`}</Choose>}
        {r?.result && <span class="num">{result && <>{result.more && 'First '}{plural(result.rows.length, 'row')} · </>}{r.result.durationMs < 1000 ? `${r.result.durationMs} ms` : `${(r.result.durationMs / 1000).toFixed(1)} s`}</span>}
        {busy.value ? <span>Running</span> : !r && <span class="wide">{runs} runs the statement the cursor is in</span>}
        <span class="gap" />
        {info.value?.readonly && <span class="ro" title="Read-only"><Icon name="lock" /><span class="wide">Read-only</span></span>}
        {result && <div class="seg" role="tablist" aria-label="Result as">{([['Table', 'table'], ['JSON', 'json'], ...(plots(result) ? [['Chart', 'chart'] as const] : [])] as const).map(([l, v]) => <button key={l} type="button" role="tab" aria-selected={as.value === v} onClick={() => (as.value = v)}>{l}</button>)}</div>}
        {result && <Btn icon="download" label="Export the result" onClick={(e) => menuUnder(e, () => FORMATS.map((f) => ({ label: f.label, run: () => { const x = out(result, f.id, result.rows); download(`${tab.title}.${x.w.ext}`, [x.text], x.w.type) } })))} />}
      </footer>
    </div>
  )
}

/** `5 min ago`. */
const ago = (at?: number) => {
  const m = at ? Math.round((Date.now() - at) / 60_000) : -1
  return m < 0 ? '' : m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`
}

/** Before anything ran: what was run before, and a few queries made from the tables there are. */
function Start({ put, run }: { put: (k: Kept) => void; run: (k: Kept) => void }) {
  const own = tables.value.filter((t) => t.schema === schema.value && t.kind === 'table')
  const big = own.toSorted((a, b) => (b.rows ?? 0) - (a.rows ?? 0))[0]
  const from = own.find((t) => t.foreignKeys.length === 1 && t.foreignKeys[0]!.columns.length === 1)
  const fk = from?.foreignKeys[0]
  const made: Kept[] = [
    ...(own[0] ? [{ name: 'Look at the rows', sql: `select *\nfrom ${typed(own[0].schema, own[0].name)}\nlimit 100;` }] : []),
    ...(big ? [{ name: 'Count them', sql: `select count(*)\nfrom ${typed(big.schema, big.name)};` }] : []),
    ...(from && fk ? [{ name: 'Join two tables', sql: `select *\nfrom ${typed(from.schema, from.name)} a\njoin ${typed(fk.refSchema || from.schema, fk.refTable)} b on b.${typed('', fk.refColumns[0]!)} = a.${typed('', fk.columns[0]!)}\nlimit 100;` }] : []),
  ]
  const part = (title: string, icon: IconName, list: Kept[]) => list.length > 0 && <>
    <h2>{title}</h2>
    {list.map((k) => <div key={k.sql}>
      <button type="button" onClick={() => put(k)}><Icon name={icon} /><code dangerouslySetInnerHTML={{ __html: coloured(k.sql.replace(/\s+/g, ' ').slice(0, 200)) }} /><small>{icon === 'history' ? ago(k.at) : k.name}</small></button>
      <Btn icon="play" title="Put it in and run it" onClick={() => run(k)}>Run</Btn>
    </div>)}
  </>
  return <div class="start">
    {part('Saved', 'bookmark', saved.value.slice(0, 4))}
    {part('Recent', 'history', history.value.slice(0, 5))}
    {part('To begin with', 'terminal', made)}
  </div>
}

const out = (r: QueryResult, f: Format, rows: QueryResult['rows'], cols = r.columns.map((_, i) => i)) => {
  const w = writer(f, cols.map((c) => r.columns[c]!), cols.map((c) => tidy(r.types?.[c] ?? '')), 'result')
  return { w, text: w.head + w.rows(rows.map((x) => cols.map((c) => x[c]!)), true) + w.foot }
}

function Results({ r, as }: { r: QueryResult; as: Signal<View> }) {
  const peek = useSignal<Peeked | null>(null)
  const drawn = useRef<{ of: string; now: Signal<Drawn> } | null>(null)
  const can = plots(r)
  const holder = useRef<HTMLDivElement>(null)
  const grid = useRef<Grid | null>(null)
  const types = r.types?.map(tidy) ?? []
  const row = (y: number): Json => Object.fromEntries(r.columns.map((n, x) => [n, asJson(r.rows[y]![x], types[x])]))
  const look = (kind: Peeked['kind'], p: Pos) => {
    const from = `row ${p.r + 1}`
    const c = grid.current!.order[p.c]!
    peek.value = kind === 'row' ? { kind, value: row(p.r), from } : { kind: 'value', name: r.columns[c]!, type: types[c] ?? '', value: r.rows[p.r]![c], from }
  }
  const toggle = (kind: 'value' | 'row', p: Pos) => { peek.value?.kind === kind ? (peek.value = null) : look(kind, p) }
  useEffect(() => {
    const g = new Grid(holder.current!, {
      copy: (p) => copyText(show(r.rows[p.r]![p.c]), 'Copied'),
      move: (p) => { if (p && peek.peek()) look(peek.peek()!.kind, p) },
      key: (e, p) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'e' && p) toggle('value', p)
        else if (e.altKey && e.code === 'KeyJ' && p) toggle('row', p)
        else if (e.key === 'Escape' && peek.peek()) peek.value = null
        else return false
        return true
      },
      edit: (p, at) => {
        const v = r.rows[p.r]![p.c]
        openValue({ grid: g, at, end: g.numeric[g.order[p.c]!], text: v == null ? '' : pretty(show(v), types[p.c]), label: `${r.columns[p.c]}, row ${p.r + 1}`, locked: true, placeholder: v == null ? 'NULL' : '', done: () => g.root.focus({ preventScroll: true }) })
      },
      menu: (at, p, h) => openMenu(at, () => (h !== undefined ? [{ label: 'Copy name', icon: 'copy', run: () => copyText(r.columns[h]!) }, { label: 'Fit to the text', run: () => g.fit(h) }] : [
        { label: 'Copy', icon: 'copy', hint: keys('Mod+C'), run: () => copyText(g.text()) },
        { label: 'Copy as', icon: 'copy-plus', more: () => FORMATS.map((f) => ({ label: f.label, run: () => {
          const s = g.range!
          copyText(out(r, f.id, r.rows.slice(s.r0, s.r1 + 1), Array.from({ length: s.c1 - s.c0 + 1 }, (_, i) => s.c0 + i)).text)
        } })) },
        ...(p ? ['-' as const, { label: 'Expand value', icon: 'panel-bottom' as const, hint: keys('Mod+E'), run: () => look('value', p) }, { label: 'Row as JSON', icon: 'braces' as const, hint: keys('Alt+J'), run: () => look('row', p) }] : []),
      ])),
    }, 'Result')
    grid.current = g
    return () => g.destroy()
  }, [])
  useEffect(() => {
    grid.current!.setData(r.columns.map((n, i) => ({ name: n, type: types[i] ?? '' })), { count: () => r.rows.length, cell: (y, x) => r.rows[y]![x] })
  }, [r])
  // The same columns again keep the chart as it was made.
  const same = r.columns.join('\n')
  if (can && drawn.current?.of !== same) drawn.current = { of: same, now: signal(drawing(r, can)) }
  return <div class="pane"><div class="stage"><div class="holder" ref={holder} />
    {as.value === 'chart' && can && <Chart key={same} r={r} can={can} now={drawn.current!.now} />}
    {as.value === 'json' && r.rows.length > 0 && <div class="rows-json over"><Tree v={r.rows.map((_, y) => row(y))} bar /></div>}
    {!r.rows.length && <div class="note"><p>No rows.</p></div>}</div>
    {as.value === 'table' && peek.value && <Peek of={peek.value} close={() => { peek.value = null; grid.current!.root.focus({ preventScroll: true }) }} />}
  </div>
}
