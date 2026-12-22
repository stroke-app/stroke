/** The tables of a schema and the lines between them. */
import { useSignal } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useMemo, useRef } from 'preact/hooks'
import type { SchemaTable } from '../src/protocol.ts'
import { Btn, Icon } from './parts.tsx'
import { host, openTable, read, tables, write } from './state.ts'
import { tidy } from './text.ts'

const W = 220
const HEAD = 32
const LINE = 22
const MAX = 14
type Place = Record<string, [number, number]>
const high = (t: SchemaTable) => HEAD + Math.min(MAX, t.columns.length) * LINE + (t.columns.length > MAX ? LINE : 0) + 8

/** Tables in columns: each to the right of what it points at, most linked first, tables without links in rows below. */
function arrange(list: SchemaTable[]): Place {
  const by = new Map(list.map((t) => [t.name, t]))
  const to = (t: SchemaTable) => t.foreignKeys.map((f) => by.get(f.refTable)).filter((x): x is SchemaTable => !!x && x !== t)
  const linked = new Set<string>()
  for (const t of list) for (const x of to(t)) linked.add(t.name).add(x.name)
  const depth = new Map<string, number>()
  const dive = (t: SchemaTable, path: Set<string>): number => {
    const known = depth.get(t.name)
    if (known !== undefined) return known
    path.add(t.name)
    const d = Math.max(-1, ...to(t).filter((x) => !path.has(x.name)).map((x) => dive(x, path))) + 1
    path.delete(t.name)
    depth.set(t.name, d)
    return d
  }
  const layers: SchemaTable[][] = []
  for (const t of list) if (linked.has(t.name)) (layers[dive(t, new Set())] ??= []).push(t)
  const out: Place = {}
  let x = 0
  let bottom = 0
  const mid = new Map<string, number>()
  for (const layer of layers) {
    if (!layer) continue
    // Near the middle of what they point at, so lines cross less.
    const want = (t: SchemaTable) => { const m = to(t).map((k) => mid.get(k.name)).filter((v) => v !== undefined); return m.length ? m.reduce((a, b) => a + b, 0) / m.length : 1e9 }
    layer.sort((a, b) => want(a) - want(b) || a.name.localeCompare(b.name))
    let y = 0
    let wide = 0
    for (const t of layer) {
      if (y > 1500) { y = 0; wide++ }
      out[t.name] = [x + wide * (W + 40), y]
      mid.set(t.name, y + high(t) / 2)
      y += high(t) + 28
      bottom = Math.max(bottom, y)
    }
    x += (W + 40) * wide + W + 90
  }
  const rest = list.filter((t) => !linked.has(t.name))
  const per = Math.max(4, Math.floor(Math.max(x, 1200) / (W + 28)))
  const ys: number[] = Array(per).fill(linked.size ? bottom + 32 : 0)
  for (const t of rest) {
    const c = ys.indexOf(Math.min(...ys))
    out[t.name] = [c * (W + 28), ys[c]!]
    ys[c]! += high(t) + 28
  }
  return out
}

export function Diagram({ schema }: { schema: string }): JSX.Element {
  const list = tables.value.filter((t) => t.schema === schema && t.kind === 'table')
  const key = `${host.place}:diagram:${schema}`
  const auto = useMemo(() => arrange(list), [tables.value, schema])
  const moved = useSignal<Place>(read(key, {}))
  const view = useSignal({ x: 40, y: 40, k: 1 })
  const hot = useSignal('')
  const box = useRef<HTMLDivElement>(null)
  const at = (n: string) => moved.value[n] ?? auto[n] ?? [0, 0]

  const fit = () => {
    const b = box.current!.getBoundingClientRect()
    if (!b.width || !list.length) return
    const xs = list.map((t) => at(t.name)[0])
    const ys = list.map((t) => at(t.name)[1])
    const x0 = Math.min(...xs)
    const y0 = Math.min(...ys)
    const w = Math.max(...xs) + W - x0
    const h = Math.max(...list.map((t, i) => ys[i]! + high(t))) - y0
    const k = Math.min(1, Math.max(0.15, Math.min((b.width - 64) / w, (b.height - 64) / h)))
    view.value = { k, x: (b.width - w * k) / 2 - x0 * k, y: (b.height - h * k) / 2 - y0 * k }
  }
  useEffect(fit, [schema])
  const zoom = (by: number, cx?: number, cy?: number) => {
    const b = box.current!.getBoundingClientRect()
    const x = cx ?? b.width / 2
    const y = cy ?? b.height / 2
    const v = view.value
    const k = Math.min(2, Math.max(0.15, v.k * by))
    view.value = { k, x: x - ((x - v.x) * k) / v.k, y: y - ((y - v.y) * k) / v.k }
  }
  useEffect(() => {
    // Not passive, so the page behind doesn't zoom or go back.
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const b = box.current!.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) zoom(Math.exp(-e.deltaY / 200), e.clientX - b.left, e.clientY - b.top)
      else view.value = { ...view.value, x: view.value.x - e.deltaX, y: view.value.y - e.deltaY }
    }
    box.current!.addEventListener('wheel', wheel, { passive: false })
    return () => box.current?.removeEventListener('wheel', wheel)
  }, [])

  const drag = (e: PointerEvent, name?: string) => {
    if (e.button) return
    e.preventDefault()
    e.stopPropagation()
    box.current!.focus({ preventScroll: true })
    const from = [e.clientX, e.clientY] as const
    const v = view.value
    const p = name ? at(name) : [0, 0]
    let far = false
    const move = (m: PointerEvent) => {
      const dx = m.clientX - from[0]
      const dy = m.clientY - from[1]
      far ||= Math.hypot(dx, dy) > 4
      if (!far) return
      if (name) moved.value = { ...moved.value, [name]: [p[0]! + dx / v.k, p[1]! + dy / v.k] }
      else view.value = { ...v, x: v.x + dx, y: v.y + dy }
    }
    const up = () => {
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      if (name) far ? write(key, moved.value) : openTable(schema, name)
    }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
  }

  const v = view.value
  const lines = list.flatMap((t) => t.foreignKeys.flatMap((f) => {
    const o = list.find((x) => x.name === f.refTable)
    if (!o) return []
    const row = (x: SchemaTable, c: string) => HEAD + (Math.min(MAX, Math.max(0, x.columns.findIndex((k) => k.name === c))) + 0.5) * LINE
    const [ax, ay] = at(t.name)
    const [bx, by] = at(o.name)
    const y1 = ay! + row(t, f.columns[0]!)
    const y2 = by! + row(o, f.refColumns[0]!)
    const right = ax! + W / 2 < bx! + W / 2 - 1
    const own = t === o
    const x1 = right || own ? ax! + W : ax!
    const x2 = own ? bx! + W : right ? bx! : bx! + W
    const pull = own ? 40 : Math.max(36, Math.abs(x2 - x1) / 2)
    return [{ id: `${t.name}.${f.name}.${f.columns}`, on: hot.value === t.name || hot.value === o.name, d: `M${x1} ${y1}C${right || own ? x1 + pull : x1 - pull} ${y1} ${own ? x2 + pull : right ? x2 - pull : x2 + pull} ${y2} ${x2} ${y2}` }]
  }))
  return (
    <div class="diagram" ref={box} tabIndex={0} role="group" aria-label={`Diagram of ${schema}`} onPointerDown={(e) => drag(e)} onKeyDown={(e) => {
      const d = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[e.key]
      if (d) view.value = { ...v, x: v.x + d[0]!, y: v.y + d[1]! }
      else if (e.key === '+' || e.key === '=') zoom(1.2)
      else if (e.key === '-') zoom(1 / 1.2)
      else if (e.key === '0') fit()
      else return
      e.preventDefault()
    }}>
      <div class="world" style={{ transform: `translate(${v.x}px,${v.y}px) scale(${v.k})` }}>
        <svg aria-hidden="true">{lines.map((l) => <path key={l.id} d={l.d} class={l.on ? 'on' : ''} />)}</svg>
        {list.map((t) => {
          const [x, y] = at(t.name)
          const fk = new Set(t.foreignKeys.flatMap((f) => f.columns))
          return <div key={t.name} class="node" style={{ transform: `translate(${x}px,${y}px)`, width: `${W}px` }} onPointerDown={(e) => drag(e, t.name)} onMouseEnter={() => (hot.value = t.name)} onMouseLeave={() => (hot.value = '')}>
            <b>{t.name}</b>
            {t.columns.slice(0, MAX).map((c) => <p key={c.name} class={fk.has(c.name) ? 'fk' : ''}>{c.primaryKey && <Icon name="key-round" class="pk" />}<span>{c.name}</span><small>{tidy(c.type)}</small></p>)}
            {t.columns.length > MAX && <p><small>and {t.columns.length - MAX} more</small></p>}
          </div>
        })}
      </div>
      {!list.length && <div class="note"><p>No tables in {schema || 'this database'}.</p></div>}
      <div class="zoom" onPointerDown={(e) => e.stopPropagation()}>
        <Btn icon="minus" label="Smaller" onClick={() => zoom(1 / 1.25)} /><span class="num">{Math.round(v.k * 100)}%</span><Btn icon="plus" label="Larger" onClick={() => zoom(1.25)} />
        <Btn icon="scan" label="Fit all" onClick={fit} />
        {Object.keys(moved.value).length > 0 && <Btn onClick={() => { moved.value = {}; write(key, {}); requestAnimationFrame(fit) }}>Arrange again</Btn>}
      </div>
    </div>
  )
}
