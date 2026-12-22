/** The SQL console. */
import { batch, signal, useSignal, type Signal } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import type { QueryResult } from '../src/protocol.ts'
import { kindOf, splitSql } from '../src/sql.ts'
import { ApiError } from './api.ts'
import { Chart, plots } from './chart.tsx'
import { Editor, dialect, type EditorHandle } from './editor.tsx'
import { copyText, download, FORMATS, writer, type Format } from './export.ts'
import { Grid, show } from './grid.ts'
import { Btn, Icon, keys, menuUnder, openMenu, plural, type MenuEntry } from './parts.tsx'
import { activeId, api, complain, host, info, learnAll, read, reloadTables, tabs, toast, touched, write, type Tab } from './state.ts'
import { pretty, tidy } from './text.ts'

interface Kept { sql: string; name?: string }
const history = signal<Kept[]>([])
const saved: Signal<Kept[]> = signal([])
export function loadQueries(): void {
  history.value = read(`${host.place}:history`, [])
  saved.value = read(`${host.place}:saved`, [])
}
export const savedQueries: Signal<Kept[]> = saved
const remember = (sql: string) => {
  history.value = [{ sql }, ...history.value.filter((h) => h.sql !== sql)].slice(0, 100)
  write(`${host.place}:history`, history.value)
}

interface Ran { sql: string; result?: QueryResult; error?: ApiError; from: number }

export function SqlTab({ tab }: { tab: Extract<Tab, { kind: 'sql' }> }): JSX.Element {
  const store = `${host.place}:${tab.id}`
  const ed = useRef<EditorHandle | null>(null)
  const ran = useSignal<Ran[]>([])
  const pick = useSignal(0)
  const chart = useSignal(false)
  const busy = useSignal(false)
  const stop = useRef<AbortController | null>(null)
  const split = useSignal(read(`${host.store}:split`, 40))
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
  const drag = (e: MouseEvent) => {
    e.preventDefault()
    const b = root.current!.getBoundingClientRect()
    const move = (m: MouseEvent) => { split.value = Math.max(12, Math.min(85, ((m.clientY - b.top) / b.height) * 100)) }
    const up = () => {
      removeEventListener('mousemove', move)
      removeEventListener('mouseup', up)
      write(`${host.store}:split`, split.value)
    }
    addEventListener('mousemove', move)
    addEventListener('mouseup', up)
  }
  const r = ran.value[pick.value]
  const bad = r?.error?.info.position ? r.from + r.error.info.position - 1 : -1
  const code = info.value?.engine ?? ''

  return (
    <div class="tab sql" ref={root}>
      <div class="tools">
        <Btn class="main" icon="play" disabled={busy.value} title={`Run the selection, or the statement the cursor is in (${keys('Mod+Enter').replace('Enter', '↵')})`} onClick={() => void run(false)}>Run</Btn>
        <Btn disabled={busy.value} title={`${keys('Mod+Shift+Enter').replace('Enter', '↵')}`} onClick={() => void run(true)}>Run all</Btn>
        {/postgres|mysql|sqlite|cockroach|duckdb/.test(code) && <Btn disabled={busy.value} title="How the database would run it" onClick={() => void run(false, /sqlite/.test(code) ? 'EXPLAIN QUERY PLAN ' : 'EXPLAIN ')}>Explain</Btn>}
        {busy.value && <Btn icon="x" onClick={() => { stop.current?.abort(); busy.value = false }}>Stop</Btn>}
        <span class="gap" />
        <Btn icon="bookmark" label="Save this query" onClick={keep} />
        <Btn icon="history" label="Saved and earlier queries" onClick={(e) => menuUnder(e, older, true)} />
      </div>
      <div class="editor" style={{ height: `${split.value}%` }}>
        <Editor initial={read(store, tab.text ?? '', 'sessionStorage')} bad={bad} shared={tab.shared ? host.live?.text : undefined} handle={(h) => (ed.current = h)} onRun={(all) => void run(all)}
          onText={(t) => { if (!tab.shared) write(store, t, 'sessionStorage') }} />
      </div>
      <div class="grip" role="separator" aria-orientation="horizontal" onMouseDown={drag} />
      <div class={`results${busy.value ? ' busy' : ''}`}>
        {ran.value.length > 1 && <div class="seg small" role="tablist" aria-label="Results">{ran.value.map((x, i) => <button key={i} type="button" role="tab" aria-selected={i === pick.value} title={line(x.sql)} onClick={() => (pick.value = i)}>{x.error ? 'Error' : `Result ${i + 1}`}</button>)}</div>}
        {!r ? <div class="note"><p>Results show here. {keys('Mod+Enter').replace('Enter', '↵')} runs the statement the cursor is in.</p></div>
          : r.error ? <div class="note bad"><Icon name="triangle-alert" /><pre>{r.error.message}</pre>
            {r.error.info.detail && <p>{r.error.info.detail}</p>}{r.error.info.hint && <p>{r.error.info.hint}</p>}
            {bad >= 0 && <Btn onClick={() => ed.current!.show(bad)}>Go to line {ed.current!.text().slice(0, bad).split('\n').length}</Btn>}</div>
          : r.result!.columns.length ? <Results key={pick.value} r={r.result!} name={tab.title} chart={chart} />
          : <div class="note"><p>{r.result!.command ?? 'Done'}{r.result!.rowCount != null && `, ${plural(r.result!.rowCount, 'row')} changed`}</p></div>}
      </div>
      <footer>
        {r?.result && <span class="num">{r.result.columns.length > 0 && <>{r.result.more && 'First '}{plural(r.result.rows.length, 'row')} · </>}{r.result.durationMs < 1000 ? `${r.result.durationMs} ms` : `${(r.result.durationMs / 1000).toFixed(1)} s`}</span>}
        {busy.value && !r && <span>Running</span>}
        {r?.result && plots(r.result) && <div class="as" role="tablist" aria-label="Result as">{([['Table', false], ['Chart', true]] as const).map(([l, v]) => <button key={l} type="button" role="tab" aria-selected={chart.value === v} onClick={() => (chart.value = v)}>{l}</button>)}</div>}
        {info.value?.readonly && <span class="why"><Icon name="lock" /> Read-only</span>}
      </footer>
    </div>
  )
}

function Results({ r, name, chart }: { r: QueryResult; name: string; chart: Signal<boolean> }) {
  const can = plots(r)
  const holder = useRef<HTMLDivElement>(null)
  const grid = useRef<Grid | null>(null)
  const types = r.types?.map(tidy) ?? []
  const out = (f: Format, rows: QueryResult['rows'], cols: number[]) => {
    const w = writer(f, cols.map((c) => r.columns[c]!), cols.map((c) => types[c] ?? ''), 'result')
    return { w, text: w.head + w.rows(rows.map((x) => cols.map((c) => x[c]!)), true) + w.foot }
  }
  const all = r.columns.map((_, i) => i)
  useEffect(() => {
    const g = new Grid(holder.current!, {
      edit: (p, box) => {
        const v = r.rows[p.r]![p.c]
        const area = document.createElement('textarea')
        area.autocomplete = 'off'
        area.className = 'edit long'
        area.readOnly = true
        area.value = v == null ? '' : pretty(show(v), types[p.c])
        const w = Math.max(box.width, 380)
        Object.assign(area.style, { left: `${Math.min(box.x, Math.max(52, g.root.scrollLeft + g.root.clientWidth - w - 8))}px`, top: `${Math.min(box.y, Math.max(0, g.root.scrollTop + g.root.clientHeight - 230))}px`, width: `${w}px`, height: '190px' })
        area.addEventListener('blur', () => area.remove())
        area.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); g.root.focus({ preventScroll: true }) } })
        g.layer.append(area)
        area.focus({ preventScroll: true })
      },
      menu: (at, p, h) => openMenu(at, () => (h !== undefined ? [{ label: 'Copy name', icon: 'copy', run: () => copyText(r.columns[h]!) }, { label: 'Fit to the text', run: () => g.fit(h) }] : [
        { label: 'Copy', icon: 'copy', hint: keys('Mod+C'), run: () => copyText(g.text()) },
        ...FORMATS.map((f) => ({ label: `Copy as ${f.label}`, run: () => {
          const s = g.range!
          copyText(out(f.id, r.rows.slice(s.r0, s.r1 + 1), all.slice(s.c0, s.c1 + 1)).text)
        } })),
        ...(p ? ['-' as const, { label: 'Show the whole value', hint: '↵', run: () => g.startEdit(p) }] : []),
      ])),
    }, 'Result')
    grid.current = g
    return () => g.destroy()
  }, [])
  useEffect(() => {
    grid.current!.setData(r.columns.map((n, i) => ({ name: n, type: types[i] ?? '' })), { count: () => r.rows.length, cell: (y, x) => r.rows[y]![x] })
  }, [r])
  return <div class="pane"><div class="holder" ref={holder} />
    {chart.value && can && <Chart key={r.columns.join()} r={r} can={can} />}
    {!r.rows.length && <div class="note"><p>No rows.</p></div>}
    <Btn class="float" icon="download" label="Export the result" onClick={(e) => menuUnder(e, () => FORMATS.map((f) => ({ label: f.label, run: () => { const x = out(f.id, r.rows, all); download(`${name}.${x.w.ext}`, [x.text], x.w.type) } })))} />
  </div>
}
