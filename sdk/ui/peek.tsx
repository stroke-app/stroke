/** Under the rows: the row a key points at, one value whole, or a row as JSON. It follows the selected cell. */
import { useSignal } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import type { Cell, Filter } from '../src/protocol.ts'
import { copyText } from './export.ts'
import { Grid, show } from './grid.ts'
import { asJson, jsonText, Tree, type Json } from './json.tsx'
import { Btn, hold, Icon, plural } from './parts.tsx'
import { api, find, host, learn, openTable, read, write } from './state.ts'
import { tidy } from './text.ts'

export type Peeked =
  | { kind: 'rows'; schema: string; table: string; filters: Filter[]; from: string }
  | { kind: 'value'; name: string; type: string; value: Cell | undefined; from: string }
  | { kind: 'row'; value: Json; from: string }

const LEAST = 96
export function Peek({ of, close }: { of: Peeked; close: () => void }): JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const high = useSignal(read(`${host.store}:peek`, 240))
  /** As low as its rows allow. */
  const need = useSignal(0)
  const drag = (e: PointerEvent) => {
    e.preventDefault()
    const free = hold(box.current!, 'row-resize')
    const y0 = e.clientY
    const h0 = box.current!.offsetHeight
    const room = box.current!.parentElement!.clientHeight - 120
    const move = (m: PointerEvent) => { need.value = 0; high.value = Math.max(LEAST, Math.min(room, h0 + y0 - m.clientY)) }
    const up = () => { free(); removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); write(`${host.store}:peek`, high.value) }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', up)
  }
  return <section class="peek" ref={box} aria-label="Preview" style={{ height: `${of.kind === 'rows' && need.value ? Math.min(need.value, high.value) : high.value}px` }}>
    <div class="grip" role="separator" aria-orientation="horizontal" onPointerDown={drag} />
    {of.kind === 'rows' ? <Points key={`${of.schema}.${of.table}`} of={of} need={need} close={close} /> : <Whole of={of} close={close} />}
  </section>
}

function Whole({ of, close }: { of: Exclude<Peeked, { kind: 'rows' }>; close: () => void }) {
  const v = of.kind === 'row' ? of.value : asJson(of.value, of.type)
  const tree = v !== null && typeof v === 'object'
  const text = of.kind === 'row' ? jsonText(v) : of.value == null ? '' : show(of.value)
  return <>
    <header><Icon name={tree ? 'braces' : 'panel-bottom'} /><b>{of.kind === 'row' ? 'JSON' : of.name}</b><span>{of.kind === 'value' && of.type ? `${of.type} · ` : ''}{of.from}{!tree && text.length > 80 ? ` · ${plural(text.length, 'character')}` : ''}</span><span class="gap" />
      <Btn icon="copy" label="Copy" onClick={() => copyText(tree ? jsonText(v) : text, 'Copied')} /><Btn icon="x" label="Close" onClick={close} /></header>
    {tree ? <Tree v={v} open={of.kind === 'row' ? 2 : 3} /> : <pre class={of.kind === 'value' && of.value == null ? 'dim' : ''} tabIndex={0}>{of.kind === 'value' && of.value == null ? 'NULL' : text}</pre>}
  </>
}

const MOST = 50
function Points({ of, need, close }: { of: Extract<Peeked, { kind: 'rows' }>; need: { value: number }; close: () => void }) {
  const holder = useRef<HTMLDivElement>(null)
  const grid = useRef<Grid | null>(null)
  const got = useSignal<{ names: string[]; types: string[]; rows: Cell[][] } | null>(null)
  const wrong = useSignal('')
  const which = JSON.stringify(of.filters)
  useEffect(() => {
    const g = (grid.current = new Grid(holder.current!, { copy: (p) => copyText(show(got.value?.rows[p.r]?.[g.order[p.c]!]), 'Copied') }, `Rows of ${of.table}`))
    return () => g.destroy()
  }, [])
  useEffect(() => {
    const stop = new AbortController()
    Promise.all([api.rows({ schema: of.schema, table: of.table, filters: of.filters, limit: MOST }, stop.signal), learn(of.schema, of.table).catch(() => [])]).then(([r, columns]) => {
      if (stop.signal.aborted) return
      const types = r.columns.map((n) => tidy(columns.find((c) => c.name === n)?.type ?? ''))
      const refs = new Set(find(of.schema, of.table)?.foreignKeys.flatMap((f) => f.columns))
      wrong.value = ''
      got.value = { names: r.columns, types, rows: r.rows }
      grid.current!.setData(r.columns.map((name, i) => ({ name, type: types[i]!, key: columns.find((c) => c.name === name)?.primaryKey, ref: refs.has(name) })), { count: () => r.rows.length, cell: (y, x) => r.rows[y]![x] })
      need.value = 36 + 31 + Math.max(1, Math.min(r.rows.length, 8)) * (parseFloat(getComputedStyle(holder.current!).getPropertyValue('--row')) || 28) + 14
    }, (e) => { if (!stop.signal.aborted) wrong.value = (e as Error).message })
    return () => stop.abort()
  }, [which])
  const g = got.value
  const json = (): Json => { const all = g!.rows.map((r): Json => Object.fromEntries(r.map((v, i) => [g!.names[i], asJson(v, g!.types[i])]))); return all.length === 1 ? all[0]! : all }
  return <>
    <header><Icon name="link" /><b>{of.table}</b><span>{of.from}{g && ` · ${g.rows.length === MOST ? 'first ' : ''}${plural(g.rows.length, 'row')}`}</span><span class="gap" />
      <Btn icon="copy" label="Copy as JSON" disabled={!g?.rows.length} onClick={() => copyText(jsonText(json()), 'Copied')} />
      <Btn icon="external-link" label={`Open ${of.table}`} onClick={() => openTable(of.schema, of.table, { filters: of.filters })} /><Btn icon="x" label="Close" onClick={close} /></header>
    <div class="holder" ref={holder} />
    {wrong.value ? <p class="none">{wrong.value}</p> : g && !g.rows.length && <p class="none">No row matches.</p>}
  </>
}
