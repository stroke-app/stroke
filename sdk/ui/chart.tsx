/** A result as a picture: columns, bars, lines, areas or dots. */
import { useComputed, useSignal, type Signal } from '@preact/signals'
import type { JSX } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { Cell, QueryResult } from '../src/protocol.ts'
import { show } from './grid.ts'
import type { IconName } from './icons.ts'
import { Btn, Choose, Icon, menuUnder, plural } from './parts.tsx'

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

/** The columns that can be measured, what they can be set against, and which of them are dates. */
export type Plots = { xs: number[]; ys: number[]; days: Set<number> } | null
const known = new WeakMap<QueryResult, Plots>()
export function plots(r: QueryResult): Plots {
  if (r.rows.length < 2 || r.columns.length < 2) return null
  let p = known.get(r)
  if (p === undefined) {
    // Dates first, then names, then numbers such as a year.
    const rank = r.columns.map((_, c) => (all(r, c, (v) => day(v) === day(v)) ? 0 : all(r, c, (v) => Number.isFinite(num(v))) ? 2 : 1))
    const ys = [...rank.keys()].filter((c) => rank[c] === 2)
    p = ys.length ? { xs: [...rank.keys()].sort((a, b) => rank[a]! - rank[b]!), ys, days: new Set([...rank.keys()].filter((c) => !rank[c])) } : null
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

type Kind = 'line' | 'area' | 'column' | 'bar' | 'dots'
const KINDS: [Kind, string, IconName][] = [['line', 'Lines', 'chart-line'], ['area', 'Areas', 'chart-area'], ['column', 'Columns', 'chart-column'], ['bar', 'Bars', 'chart-bar'], ['dots', 'Dots', 'chart-scatter']]
const HOW = [['Every row', ''], ['Sum', 'sum'], ['Average', 'avg'], ['Count', 'count'], ['Lowest', 'min'], ['Highest', 'max']] as const
type How = (typeof HOW)[number][1]
const join = (vs: number[], how: How) => (how === 'count' ? vs.length : how === 'min' ? vs.reduce((a, b) => Math.min(a, b)) : how === 'max' ? vs.reduce((a, b) => Math.max(a, b)) : vs.reduce((a, b) => a + b, 0) / (how === 'avg' ? vs.length : 1))

/** The most of each that can still be told apart. */
const MOST = { bar: 40, column: 60, series: 8, dots: 3 }
interface Point { name: string; at: number; v: number }
interface Series { name: string; points: Point[] }

/** What was picked. It outlives one result, so that running a query again keeps its picture. */
export interface Drawn { kind?: Kind; x: number; ys: number[]; by: number; how: How; stack: boolean }

function gather(r: QueryResult, can: NonNullable<Plots>, d: Drawn, kind: Kind): { series: Series[]; how: How } {
  const at = can.days.has(d.x) ? (row: Cell[]) => day(row[d.x]) : (row: Cell[]) => num(row[d.x])
  const ordered = can.days.has(d.x) || can.ys.includes(d.x)
  const split = d.by >= 0
  // Rows that share a place and a name can only be drawn as one.
  const how: How = split && !d.how && kind !== 'dots' ? 'sum' : d.how
  const least = kind === 'dots' ? MOST.dots : MOST.series
  let names: string[] = split ? [] : d.ys.map((c) => r.columns[c]!)
  let rest = false
  if (split) {
    const size = new Map<string, number>()
    for (const row of r.rows) { const k = show(row[d.by]); size.set(k, (size.get(k) ?? 0) + Math.abs(num(row[d.ys[0]!]) || 0)) }
    names = [...size].sort((a, b) => b[1] - a[1]).map((x) => x[0])
    rest = names.length > least
    if (rest) names = [...names.slice(0, least - 1), 'Other']
  }
  const has = new Set(names)
  const series = names.map((name, i): Series => {
    const c = split ? d.ys[0]! : d.ys[i]!
    const rows = split ? r.rows.filter((row) => { const k = show(row[d.by]); return k === name || (rest && name === 'Other' && !has.has(k)) }) : r.rows
    let points = rows.map((row): Point => ({ name: show(row[d.x]), at: at(row), v: num(row[c]) })).filter((p) => (p.v === p.v || how === 'count') && (kind !== 'dots' || p.at === p.at))
    if (how) {
      const by = new Map<string, Point[]>()
      for (const p of points) { const l = by.get(p.name); l ? l.push(p) : by.set(p.name, [p]) }
      points = [...by.values()].map((l) => ({ ...l[0]!, v: join(l.map((p) => p.v), how) }))
    }
    return { name, points: ordered ? points.toSorted((a, b) => a.at - b.at) : points }
  })
  return { series: series.filter((s) => s.points.length), how }
}

export const drawing = (r: QueryResult, can: NonNullable<Plots>): Drawn => {
  const x = can.xs[0]!
  return { x, ys: [can.ys.find((c) => c !== x && !/(^|_)id$/i.test(r.columns[c]!)) ?? can.ys.find((c) => c !== x) ?? can.ys[0]!], by: -1, how: '', stack: true }
}

export function Chart({ r, can, now }: { r: QueryResult; can: NonNullable<Plots>; now: Signal<Drawn> }): JSX.Element {
  const set = (p: Partial<Drawn>) => (now.value = { ...now.value, ...p })
  const d = now.value
  const measured = can.days.has(d.x) || can.ys.includes(d.x)
  const kind: Kind = d.kind ?? (measured ? 'line' : 'bar')
  const data = useComputed(() => gather(r, can, now.value, kind)).value
  const many = data.series.length > 1
  const name = (c: number) => r.columns[c]!
  const names = can.xs.filter((c) => !can.ys.includes(c) && c !== d.x)
  const stacks = many && /area|column|bar/.test(kind)
  return (
    <div class="chart">
      <div class="row">
        <div class="seg" role="radiogroup" aria-label="Kind of chart">{KINDS.map(([k, l, icon]) => <button key={k} type="button" role="radio" aria-checked={k === kind} aria-label={l} title={k === 'dots' && !measured ? 'Dots need a number or a date below' : l} disabled={k === 'dots' && !measured} onClick={() => set({ kind: k })}><Icon name={icon} /></button>)}</div>
        <button type="button" class="choose" aria-haspopup="menu" title="What is measured" onClick={(e) => menuUnder(e, () => can.ys.map((c) => ({ label: name(c), checked: now.value.ys.includes(c), stay: d.by < 0, run: () => { const { ys, by } = now.value; set({ ys: by >= 0 ? [c] : !ys.includes(c) ? [...ys, c].slice(-MOST.series) : ys.length > 1 ? ys.filter((x) => x !== c) : ys }) } })))}>
          <span>{d.ys.length > 2 ? `${d.ys.length} columns` : d.ys.map(name).join(', ')}</span><Icon name="chevrons-up-down" /></button>
        <small>by</small><Choose label="Along" now={d.x} of={can.xs.map((c) => [name(c), c] as const)} set={(x) => set({ x, by: d.by === x ? -1 : d.by, ...(kind === 'dots' ? { kind: undefined } : {}) })} />
        {names.length > 0 && <Choose label="Split by" now={d.by} of={[['Not split', -1], ...names.map((c) => [name(c), c] as const)]} set={(by) => set({ by, ...(by >= 0 ? { ys: d.ys.slice(0, 1) } : {}) })}>{d.by < 0 ? 'Not split' : `Split by ${name(d.by)}`}</Choose>}
        {kind !== 'dots' && <Choose label="Rows at the same place" now={data.how} of={d.by >= 0 ? HOW.slice(1) : HOW} set={(how) => set({ how })} />}
        {stacks && <Btn class="line" on={d.stack} onClick={() => set({ stack: !d.stack })}>Stacked</Btn>}
      </div>
      {many && <ul class="legend">{data.series.map((s, i) => <li key={s.name}><i style={{ background: hue(i, true) }} />{s.name}</li>)}</ul>}
      {!data.series.length ? <div class="note"><p>Nothing here can be drawn.</p></div>
        : kind === 'bar' ? <Bars series={data.series} stack={d.stack} />
        : <Plot series={data.series} kind={kind} stack={d.stack && stacks} measured={measured} dates={can.days.has(d.x)} />}
    </div>
  )
}
/** One series wears the accent. More have colours of their own, always in the same order. */
const hue = (i: number, many: boolean) => (many ? `var(--c${i + 1})` : 'var(--ring)')

/** Every place there is a value at, in order, with one value of each series or none. */
function places(series: Series[]) {
  if (series.length === 1) return series[0]!.points.map((p) => ({ name: p.name, at: p.at, vs: [p.v] as (number | undefined)[] }))
  const by = new Map<string, { name: string; at: number; vs: (number | undefined)[] }>()
  series.forEach((s, i) => s.points.forEach((p) => {
    let q = by.get(p.name)
    if (!q) by.set(p.name, (q = { name: p.name, at: p.at, vs: series.map(() => undefined) }))
    q.vs[i] ??= p.v
  }))
  const out = [...by.values()]
  return out.every((p) => p.at === p.at) ? out.sort((a, b) => a.at - b.at) : out
}
/** From where to where each value goes. Below zero they pile up downwards. */
const pile = (vs: (number | undefined)[], stack: boolean) => {
  let up = 0
  let down = 0
  return vs.map((v): [number, number] | null => {
    if (v === undefined) return null
    if (!stack) return [Math.min(0, v), Math.max(0, v)]
    return v < 0 ? [down += v, down - v] : [up, up += v]
  })
}
const least = (vs: number[]) => vs.reduce((a, b) => Math.min(a, b), Infinity)
const most = (vs: number[]) => vs.reduce((a, b) => Math.max(a, b), -Infinity)

function Bars({ series, stack }: { series: Series[]; stack: boolean }) {
  const many = series.length > 1
  const every = places(series)
  const some = every.slice(0, MOST.bar)
  const piles = some.map((p) => pile(p.vs, stack && many))
  const ends = piles.flat().filter((x) => x !== null).flat()
  const lo = Math.min(0, least(ends))
  const hi = Math.max(0, most(ends))
  const at = (v: number) => ((v - lo) / (hi - lo || 1)) * 100
  const thin = many && !stack
  return (
    <div class="bars">
      {some.map((p, i) => (
        <div key={i} style={thin ? { height: `${series.length * 10 + 12}px` } : undefined} title={many ? `${p.name}\n${series.map((s, n) => p.vs[n] === undefined ? '' : `${s.name}: ${full(p.vs[n])}`).filter(Boolean).join('\n')}` : `${p.name}: ${full(p.vs[0]!)}`}>
          <span>{p.name}</span>
          <div class="track">{piles[i]!.map((x, n) => x && <i key={n} style={{ left: `${at(x[0])}%`, width: `${at(x[1]) - at(x[0])}%`, background: hue(n, many), ...(thin ? { top: `${n * 10}px`, height: '8px' } : {}) }} />)}
            {!thin && <b class="num" style={{ left: `${at(Math.max(0, ...piles[i]!.map((x) => x?.[1] ?? 0)))}%` }}>{compact(p.vs.reduce<number>((a, v) => a + (v ?? 0), 0))}</b>}</div>
        </div>
      ))}
      {every.length > some.length && <p>The first {some.length} of {plural(every.length, 'value')}.</p>}
    </div>
  )
}

const LEFT = 52
const RIGHT = 24
const FOOT = 26
function Plot({ series, kind, stack, measured, dates }: { series: Series[]; kind: Kind; stack: boolean; measured: boolean; dates: boolean }) {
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
  const many = series.length > 1
  const columns = kind === 'column'
  const dots = kind === 'dots'
  const every = dots ? series.flatMap((s, i) => s.points.map((p) => ({ name: p.name, at: p.at, vs: series.map((_, n) => (n === i ? p.v : undefined)) }))) : places(series)
  const all = columns ? every.slice(0, MOST.column) : every
  // An area on another needs something to lie on where a value is missing.
  const piles = all.map((p) => pile(stack && kind === 'area' ? p.vs.map((v) => v ?? 0) : p.vs, stack))
  const ends = piles.flat().filter((x) => x !== null)
  const vs = all.flatMap((p) => p.vs).filter((v) => v !== undefined)
  const min = least(vs)
  const max = stack ? most(ends.map((x) => x[1])) : most(vs)
  // From zero, unless that would press a line flat against the top.
  const filled = columns || kind === 'area'
  const t = ticks(filled ? Math.min(0, least(ends.map((x) => x[0]))) : min >= 0 && min < max * 0.6 ? 0 : min, filled ? Math.max(0, max) : max)
  // Columns stand side by side, and so do names. Dates and numbers are where they are.
  const spread = measured && !columns
  const [a, z] = spread ? [least(all.map((p) => p.at)), most(all.map((p) => p.at))] : [0, all.length - 1]
  const band = (w - LEFT - RIGHT) / all.length
  const X = (i: number) => (columns ? LEFT + band * (i + 0.5) : LEFT + (((spread ? all[i]!.at : i) - a) / (z - a || 1)) * (w - LEFT - RIGHT))
  const Y = (v: number) => h - FOOT - ((v - t[0]!) / (t.at(-1)! - t[0]!)) * (h - FOOT - 12)
  const move = (e: PointerEvent) => {
    const b = box.current!.getBoundingClientRect()
    const [mx, my] = [e.clientX - b.left, e.clientY - b.top]
    const far = (i: number) => (dots ? Math.hypot(X(i) - mx, Y(all[i]!.vs.find((v) => v !== undefined)!) - my) : Math.abs(X(i) - mx))
    let best = 0
    all.forEach((_, i) => { if (far(i) < far(best)) best = i })
    on.value = best
  }
  const p = all[on.value]
  const short = (s: string) => (dates ? s.replace(/[T ]00:00:00.*$/, '') : s).slice(0, 19)
  // Names under it: as many as fit, first and last always.
  const long = most(all.map((q) => short(q.name).length)) * 6.5 + 20
  const steps = Math.max(1, Math.min(all.length - 1, Math.floor((w - LEFT - RIGHT) / Math.max(columns ? long : long * 1.4, 40))))
  /** Where a name begins and ends. The outer ones of a line stay inside it. */
  const span = (i: number) => { const n = short(all[i]!.name).length * 6.5; const l = X(i) - (columns ? n / 2 : !i ? 0 : i === all.length - 1 ? n : n / 2); return [l, l + n] as const }
  const marks: number[] = []
  for (const i of new Set(Array.from({ length: steps + 1 }, (_, i) => Math.round((i / steps) * (all.length - 1))))) {
    const last = i === all.length - 1
    // The last one makes room for itself.
    if (last) while (marks.length > 1 && span(marks.at(-1)!)[1] + 10 > span(i)[0]) marks.pop()
    if (!marks.length || span(marks.at(-1)!)[1] + 10 <= span(i)[0]) marks.push(i)
  }
  const step = Math.min(38, band * 0.72)
  const wide = stack || !many ? step : Math.max(1, step / series.length - 2)
  /** The line of one series, broken where it has no value. */
  const path = (n: number, end: 0 | 1 = 1, back = false) => {
    const at = all.map((_, i) => i).filter((i) => (stack && kind === 'area') || all[i]!.vs[n] !== undefined)
    if (back) at.reverse()
    return at.map((i, k) => `${k || back ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(filled ? (stack || !(all[i]!.vs[n]! < 0) ? piles[i]![n]![end] : piles[i]![n]![1 - end]!) : all[i]!.vs[n]!).toFixed(1)}`).join('')
  }
  const shown = p ? series.map((s, i) => ({ s, i, v: p.vs[i] })).filter((x) => x.v !== undefined) : []
  const tipX = p ? X(on.value) : 0
  return (
    <div class="line" ref={box} tabIndex={0} role="img" aria-label={`${series.map((s) => s.name).join(', ')}, from ${all[0]!.name} to ${all.at(-1)!.name}: lowest ${full(min)}, highest ${full(max)}`}
      onPointerMove={move} onPointerLeave={() => (on.value = -1)} onBlur={() => (on.value = -1)}
      onKeyDown={(e) => { const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (d) { e.preventDefault(); on.value = Math.max(0, Math.min(all.length - 1, on.value + d)) } }}>
      {w > 0 && <svg width={w} height={h}>
        {t.map((v) => <g key={v}><path class={v === 0 && filled ? 'gl zero' : 'gl'} d={`M${LEFT} ${Y(v)}H${w - RIGHT}`} /><text x="44" y={Y(v) + 4} text-anchor="end">{compact(v)}</text></g>)}
        {marks.map((i) => <text key={i} x={X(i)} y={h - 6} text-anchor={columns ? 'middle' : !i ? 'start' : i === all.length - 1 ? 'end' : 'middle'}>{short(all[i]!.name)}</text>)}
        {columns ? all.map((q, i) => piles[i]!.map((x, n) => x && <Column key={`${i}.${n}`} x={X(i) - step / 2 + (stack || !many ? 0 : n * (wide + 2))} w={wide} a={Y(x[1])} b={Y(x[0])} down={q.vs[n]! < 0} cap={!stack || !piles[i]!.slice(n + 1).some((y, k) => y && (q.vs[n + 1 + k]! < 0) === (q.vs[n]! < 0))} dim={on.value >= 0 && on.value !== i} fill={hue(n, many)} />))
          : dots ? all.map((q, i) => q.vs.map((v, n) => v !== undefined && <circle key={i} cx={X(i)} cy={Y(v)} r="4" style={{ fill: hue(n, many) }} />))
          : series.map((s, n) => <g key={s.name}>
            {kind === 'area' && <path class="fill" d={`${path(n)}${path(n, 0, true)}Z`} style={{ fill: hue(n, many), fillOpacity: stack ? 0.28 : 0.14 }} />}
            <path class="ln" d={path(n)} style={{ stroke: hue(n, many) }} /></g>)}
        {p && !columns && <>{!dots && <path class="gl" d={`M${tipX} 12V${h - FOOT}`} />}{shown.map(({ i, v }) => <circle key={i} cx={tipX} cy={Y(stack ? piles[on.value]![i]![1] : v!)} r={dots ? 6 : 5} style={{ fill: hue(i, many) }} />)}</>}
      </svg>}
      {p && <div class="tip" style={{ ...(tipX > w / 2 ? { right: `${w - tipX + 14}px` } : { left: `${tipX + 14}px` }), top: `${Math.max(4, Math.min(h - 40 - shown.length * 20, Y(most(shown.map((x) => x.v!))) - 40))}px` }}><small>{short(p.name)}</small>{shown.map(({ s, i, v }) => many ? <p key={i}><i style={{ background: hue(i, true) }} /><span>{s.name}</span><b class="num">{full(v!)}</b></p> : <b key={i} class="num">{full(v!)}</b>)}</div>}
      {every.length > all.length && <p class="cut">The first {all.length} of {plural(every.length, 'value')}</p>}
    </div>
  )
}
/** Round at the end that says the value, and flat where it stands. */
function Column({ x, w, a, b, down, cap, dim, fill }: { x: number; w: number; a: number; b: number; down: boolean; cap: boolean; dim: boolean; fill: string }) {
  // A gap of one pixel between two that touch.
  const h = Math.max(1, b - a - (cap ? 0 : 1))
  const r = cap ? Math.min(4, w / 2, h) : 0
  const top = b - h
  const d = down ? `M${x} ${top}h${w}v${h - r}q0 ${r} ${-r} ${r}h${2 * r - w}q${-r} 0 ${-r} ${-r}z` : `M${x} ${top + h}v${r - h}q0 ${-r} ${r} ${-r}h${w - 2 * r}q${r} 0 ${r} ${r}v${h - r}z`
  return <path d={d} style={{ fill, opacity: dim ? 0.5 : 1 }} />
}
