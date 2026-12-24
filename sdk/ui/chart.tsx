/** One measure of a result as a picture: a line over dates or numbers in order, bars for names. */
import { useComputed, useSignal } from '@preact/signals'
import type { JSX } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { Cell, QueryResult } from '../src/protocol.ts'
import { show } from './grid.ts'
import { plural } from './parts.tsx'

const num = (v: Cell | undefined): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN)
const DATE = /^\d{4}-\d\d(-\d\d([T ]\d\d:\d\d.*)?)?$/
const day = (v: Cell | undefined) => (typeof v === 'string' && DATE.test(v) ? Date.parse(v.replace(' ', 'T').replace(/(:\d\d.*[+-]\d\d)$/, '$1:00')) : NaN)
const all = (r: QueryResult, c: number, is: (v: Cell) => boolean) => {
  let some = false
  for (const row of r.rows) {
    const v = row[c]!
    if (v === null) continue
    if (!is(v)) return false
    some = true
  }
  return some
}
const MOST = 40

type Plots = { xs: number[]; ys: number[] } | null
const known = new WeakMap<QueryResult, Plots>()

/** The columns that can be measured, and what they can be set against. */
export function plots(r: QueryResult): Plots {
  if (r.rows.length < 2 || r.columns.length < 2) return null
  let p = known.get(r)
  if (p === undefined) {
    // Dates first, then names, then numbers such as a year.
    const rank = r.columns.map((_, c) => (all(r, c, (v) => day(v) === day(v)) ? 0 : all(r, c, (v) => Number.isFinite(num(v))) ? 2 : 1))
    const ys = [...rank.keys()].filter((c) => rank[c] === 2)
    p = ys.length ? { xs: [...rank.keys()].sort((a, b) => rank[a]! - rank[b]!), ys } : null
    known.set(r, p)
  }
  return p
}

/** Round steps, so the lines sit at numbers people say. */
function ticks(lo: number, hi: number): number[] {
  const raw = (hi - lo) / 4 || 1
  const p = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].find((m) => m * p >= raw)! * p
  const out = []
  for (let v = Math.floor(lo / step) * step; v < hi + step || out.length < 2; v += step) out.push(Math.round(v / step) * step)
  return out
}
const full = (v: number) => v.toLocaleString('en', { maximumFractionDigits: 6 })
const compact = (v: number) => (Math.abs(v) >= 1e4 ? new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(v) : full(+v.toPrecision(6)))

export function Chart({ r, can }: { r: QueryResult; can: { xs: number[]; ys: number[] } }): JSX.Element {
  const x = useSignal(can.xs[0]!)
  const y = useSignal(can.ys.find((c) => c !== can.xs[0] && !/(^|_)id$/i.test(r.columns[c]!)) ?? can.ys.find((c) => c !== can.xs[0]) ?? can.ys[0]!)
  const data = useComputed(() => {
    const c = x.value
    const dates = all(r, c, (v) => day(v) === day(v))
    const rows = r.rows.map((v) => ({ name: show(v[c]), at: dates ? day(v[c]) : num(v[c]), v: num(v[y.value]) })).filter((p) => p.v === p.v)
    const line = dates || (can.ys.includes(c) && rows.every((p) => p.at === p.at))
    return { line, rows: line ? rows.toSorted((a, b) => a.at - b.at) : rows }
  })
  const pick = (label: string, s: typeof x, list: number[]) => (
    <label>{label} <select value={s.value} onChange={(e) => { s.value = Number(e.currentTarget.value) }}>{list.map((c) => <option key={c} value={c}>{r.columns[c]}</option>)}</select></label>
  )
  return (
    <div class="chart">
      <div class="row">{pick('Show', y, can.ys)}{pick('by', x, can.xs)}</div>
      {data.value.line ? <Line rows={data.value.rows} name={r.columns[y.value]!} /> : <Bars rows={data.value.rows} />}
    </div>
  )
}

interface Point { name: string; at: number; v: number }

function Bars({ rows }: { rows: Point[] }) {
  const some = rows.slice(0, MOST)
  const lo = Math.min(0, ...some.map((p) => p.v))
  const hi = Math.max(0, ...some.map((p) => p.v))
  const at = (v: number) => ((v - lo) / (hi - lo || 1)) * 100
  return (
    <div class="bars">
      {some.map((p, i) => (
        <div key={i} title={`${p.name}: ${full(p.v)}`}>
          <span>{p.name}</span>
          <div><i class={p.v < 0 ? 'neg' : ''} style={{ marginInlineStart: `${at(Math.min(0, p.v))}%`, width: `${at(Math.abs(p.v) + lo)}%` }} /><b class="num">{compact(p.v)}</b></div>
        </div>
      ))}
      {rows.length > MOST && <p>The first {MOST} of {plural(rows.length, 'row')}.</p>}
    </div>
  )
}

function Line({ rows, name }: { rows: Point[]; name: string }) {
  const box = useRef<HTMLDivElement>(null)
  const size = useSignal({ w: 0, h: 0 })
  const on = useSignal(-1)
  useLayoutEffect(() => {
    const see = () => { size.value = { w: box.current!.clientWidth, h: box.current!.clientHeight } }
    see()
    const o = new ResizeObserver(see)
    o.observe(box.current!)
    return () => o.disconnect()
  }, [])
  const { w, h } = size.value
  const vs = rows.map((p) => p.v)
  const min = Math.min(...vs)
  const max = Math.max(...vs)
  // From zero, unless that would press the line flat against the top.
  const t = ticks(min >= 0 && min < max * 0.6 ? 0 : min, max)
  const [a, z] = [rows[0]!.at, rows.at(-1)!.at]
  const X = (v: number) => 52 + ((v - a) / (z - a || 1)) * (w - 76)
  const Y = (v: number) => h - 26 - ((v - t[0]!) / (t.at(-1)! - t[0]!)) * (h - 38)
  const p = rows[on.value]
  const move = (e: PointerEvent) => {
    const m = e.clientX - box.current!.getBoundingClientRect().left
    let best = 0
    rows.forEach((q, i) => { if (Math.abs(X(q.at) - m) < Math.abs(X(rows[best]!.at) - m)) best = i })
    on.value = best
  }
  // Names under the line: as many as fit, first and last always.
  const every = Math.max(1, Math.min(rows.length - 1, Math.floor((w - 76) / 130)))
  const marks = [...new Set(Array.from({ length: every + 1 }, (_, i) => Math.round((i / every) * (rows.length - 1))))]
  return (
    <div class="line" ref={box} tabIndex={0} role="img" aria-label={`${name}, from ${rows[0]!.name} to ${rows.at(-1)!.name}: lowest ${full(min)}, highest ${full(max)}`}
      onPointerMove={move} onPointerLeave={() => (on.value = -1)} onBlur={() => (on.value = -1)}
      onKeyDown={(e) => { const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (d) { e.preventDefault(); on.value = Math.max(0, Math.min(rows.length - 1, on.value + d)) } }}>
      {w > 0 && <svg width={w} height={h}>
        {t.map((v) => <g key={v}><path class="gl" d={`M52 ${Y(v)}H${w - 24}`} /><text x="44" y={Y(v) + 4} text-anchor="end">{compact(v)}</text></g>)}
        {marks.map((i, n) => <text key={i} x={X(rows[i]!.at)} y={h - 6} text-anchor={!n ? 'start' : n === marks.length - 1 ? 'end' : 'middle'}>{rows[i]!.name.replace(/[T ]00:00:00.*$/, '').slice(0, 19)}</text>)}
        <path class="ln" d={rows.map((q, i) => `${i ? 'L' : 'M'}${X(q.at).toFixed(1)} ${Y(q.v).toFixed(1)}`).join('')} />
        {p && <><path class="gl" d={`M${X(p.at)} 12V${h - 26}`} /><circle cx={X(p.at)} cy={Y(p.v)} r="5" /></>}
      </svg>}
      {p && <div class="tip" style={{ left: `${Math.min(X(p.at) + 12, w - 170)}px`, top: `${Math.max(4, Y(p.v) - 50)}px` }}><small>{p.name}</small><b class="num">{full(p.v)}</b></div>}
    </div>
  )
}
