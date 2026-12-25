/** The tables of a schema and the lines between them. */
import { useSignal } from '@preact/signals'
import { Component, type JSX } from 'preact'
import { useEffect, useMemo, useRef } from 'preact/hooks'
import type { SchemaTable } from '../src/protocol.ts'
import { arrange, high, MAX, W, wires, type Place } from './arrange.ts'
import { typed } from './export.ts'
import { Btn, Icon, short } from './parts.tsx'
import { api, host, openReference, openSql, openTable, read, tables, write } from './state.ts'
import { tidy } from './text.ts'

/** More tables than this and only those near the view are drawn, and only their names when small. */
const MANY = 60
interface View { x: number; y: number; k: number }
const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches

export function Diagram({ schema }: { schema: string }): JSX.Element {
  const list = useMemo(() => tables.value.filter((t) => t.schema === schema && t.kind === 'table'), [tables.value, schema])
  const key = `${host.place}:places:${schema}`
  const auto = useMemo(() => arrange(list), [list])
  const moved = useSignal<Place>(read(key, {}))
  const view = useSignal<View>({ x: 40, y: 40, k: 1 })
  /** The table or `table.column` under the pointer, and the table that was picked. */
  const hot = useSignal('')
  const pick = useSignal('')
  const box = useRef<HTMLDivElement>(null)
  const at = (n: string) => moved.value[n] ?? auto[n] ?? [0, 0]

  const many = list.length > MANY
  const least = many ? 0.04 : 0.15

  /* Motion. One thing moves the view at a time, and a hand on it always wins. */
  const frame = useRef(0)
  const run = (step: (ms: number, dt: number) => boolean) => {
    cancelAnimationFrame(frame.current)
    const from = performance.now()
    let was = from
    const go = (now: number) => {
      const more = step(now - from, Math.min(50, now - was))
      was = now
      frame.current = more ? requestAnimationFrame(go) : 0
    }
    frame.current = requestAnimationFrame(go)
  }
  const stop = () => { cancelAnimationFrame(frame.current); frame.current = 0 }
  useEffect(() => stop, [])
  /** Goes there as a spring without a bounce does: at once, and slower towards the end. */
  const aim = useRef<View | null>(null)
  const glide = (to: View) => {
    aim.current = to
    if (still()) { view.value = to; aim.current = null; return }
    run((_, dt) => {
      const v = view.value
      const a = 1 - Math.exp(-dt / 55)
      // The scale by its ratio, and the place so that what stays put on the screen does.
      const k = v.k * (to.k / v.k) ** a
      const s = Math.abs(to.k - v.k) < 1e-6 ? a : (k - v.k) / (to.k - v.k)
      const now = { k, x: v.x + (to.x - v.x) * s, y: v.y + (to.y - v.y) * s }
      const near = Math.abs(to.x - now.x) + Math.abs(to.y - now.y) < 0.5 && Math.abs(to.k - now.k) < 0.001
      view.value = near ? to : now
      if (near) aim.current = null
      return !near
    })
  }

  const around = (names: string[], most = 1): View | null => {
    const b = box.current!.getBoundingClientRect()
    const some = list.filter((t) => names.includes(t.name))
    if (!b.width || !some.length) return null
    const xs = some.map((t) => at(t.name)[0])
    const ys = some.map((t) => at(t.name)[1])
    const x0 = Math.min(...xs)
    const y0 = Math.min(...ys)
    const w = Math.max(...xs) + W - x0
    const h = Math.max(...some.map((t, i) => ys[i]! + high(t))) - y0
    const k = Math.min(most, Math.max(least, Math.min((b.width - 80) / w, (b.height - 112) / h)))
    return { k, x: (b.width - w * k) / 2 - x0 * k, y: (b.height - 32 - h * k) / 2 - y0 * k }
  }
  const all = () => list.map((t) => t.name)
  const fit = () => { const v = around(all()); if (v) glide(v) }
  useEffect(() => { const v = around(all()); if (v) view.value = v }, [schema])

  const zoom = (by: number, cx?: number, cy?: number, soft = true) => {
    const b = box.current!.getBoundingClientRect()
    const x = cx ?? b.width / 2
    const y = cy ?? b.height / 2
    const v = (soft && aim.current) || view.value
    const k = Math.min(2, Math.max(least, v.k * by))
    const to = { k, x: x - ((x - v.x) * k) / v.k, y: y - ((y - v.y) * k) / v.k }
    if (soft) return glide(to)
    stop()
    aim.current = null
    view.value = to
  }
  const pan = (dx: number, dy: number) => { stop(); aim.current = null; view.value = { ...view.value, x: view.value.x + dx, y: view.value.y + dy } }
  useEffect(() => {
    // Not passive, so the page behind doesn't zoom or go back.
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const b = box.current!.getBoundingClientRect()
      // A wheel with notches comes in large steps, which are smoothed. A touchpad is smooth by itself.
      if (e.ctrlKey || e.metaKey) zoom(Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) / (Math.abs(e.deltaY) >= 40 ? 420 : 160)), e.clientX - b.left, e.clientY - b.top, Math.abs(e.deltaY) >= 40)
      else pan(-e.deltaX, -e.deltaY)
    }
    box.current!.addEventListener('wheel', wheel, { passive: false })
    return () => box.current?.removeEventListener('wheel', wheel)
  }, [])

  /** Ends a drag where it is, when a second finger comes down. */
  const halt = useRef<(() => void) | null>(null)
  useEffect(() => {
    const el = box.current!
    const on = new Map<number, [number, number]>()
    const off = new AbortController()
    let was: [x: number, y: number, far: number] = [0, 0, 1]
    const spread = (): typeof was => { const [a, b] = [...on.values()] as [[number, number], [number, number]]; const o = el.getBoundingClientRect(); return [(a[0] + b[0]) / 2 - o.left, (a[1] + b[1]) / 2 - o.top, Math.max(20, Math.hypot(a[0] - b[0], a[1] - b[1]))] }
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return
      if (e.isPrimary) on.clear()
      on.set(e.pointerId, [e.clientX, e.clientY])
      if (on.size < 2) return
      e.preventDefault()
      e.stopPropagation()
      halt.current?.()
      if (on.size === 2) was = spread()
    }, { capture: true, signal: off.signal })
    addEventListener('pointermove', (e) => {
      if (!on.has(e.pointerId)) return
      on.set(e.pointerId, [e.clientX, e.clientY])
      if (on.size !== 2) return
      const now = spread()
      pan(now[0] - was[0], now[1] - was[1])
      zoom(now[2] / was[2], now[0], now[1], false)
      was = now
    }, { signal: off.signal })
    const up = (e: PointerEvent) => { on.delete(e.pointerId) }
    addEventListener('pointerup', up, { signal: off.signal })
    addEventListener('pointercancel', up, { signal: off.signal })
    return () => off.abort()
  }, [])

  const drag = (e: PointerEvent, name?: string) => {
    if (e.button) return
    e.preventDefault()
    e.stopPropagation()
    box.current!.focus({ preventScroll: true })
    // A hand on it stops it where it is.
    const flying = !!frame.current
    stop()
    aim.current = null
    const v = view.value
    const p = name ? at(name) : [0, 0]
    const x0 = e.clientX
    const y0 = e.clientY
    let far = false
    let last = e
    let due = 0
    let trail: [number, number, number][] = []
    const draw = () => {
      due = 0
      const dx = last.clientX - x0
      const dy = last.clientY - y0
      if (name) moved.value = { ...moved.value, [name]: [p[0]! + dx / v.k, p[1]! + dy / v.k] }
      else view.value = { ...v, x: v.x + dx, y: v.y + dy }
    }
    const move = (m: PointerEvent) => {
      last = m
      trail = [...trail.filter((t) => m.timeStamp - t[2] < 90), [m.clientX, m.clientY, m.timeStamp]]
      if (!far && Math.hypot(m.clientX - x0, m.clientY - y0) > 4) { far = true; box.current!.dataset.held = name ? 'table' : 'view' }
      if (far) due ||= requestAnimationFrame(draw)
    }
    const end = () => {
      halt.current = null
      removeEventListener('pointermove', move)
      removeEventListener('pointerup', up)
      removeEventListener('pointercancel', up)
      cancelAnimationFrame(due)
      if (box.current) delete box.current.dataset.held
    }
    const up = (m: PointerEvent) => {
      end()
      if (!box.current) return
      if (!far) { if (name) choose(name); else if (!flying) pick.value = ''; return }
      draw()
      if (name) return settle(name)
      // Let go while it moves, and it goes on a little.
      const [a] = trail
      const ms = a ? m.timeStamp - a[2] : 0
      if (!a || ms < 12 || still()) return
      let [vx, vy] = [(m.clientX - a[0]) / ms, (m.clientY - a[1]) / ms]
      if (Math.hypot(vx, vy) < 0.25) return
      run((_, dt) => {
        view.value = { ...view.value, x: view.value.x + vx * dt, y: view.value.y + vy * dt }
        const slow = Math.exp(-dt / 160)
        vx *= slow
        vy *= slow
        return Math.hypot(vx, vy) > 0.02
      })
    }
    halt.current = () => { end(); if (name && far) settle(name) }
    addEventListener('pointermove', move)
    addEventListener('pointerup', up)
    addEventListener('pointercancel', up)
  }
  /** From where it was let go to the nearest place on the grid. */
  const settle = (name: string) => {
    const [x, y] = at(name)
    const to = [Math.round(x! / 8) * 8, Math.round(y! / 8) * 8] as const
    travel({ [name]: to }, 90, () => write(key, moved.value))
  }
  /** Tables go to other places together, with their lines. */
  const travel = (to: Place, ms: number, done: () => void) => {
    const from = Object.fromEntries(Object.keys(to).map((n) => [n, at(n)]))
    if (many || still()) { moved.value = { ...moved.value, ...to }; return done() }
    run((t) => {
      const a = Math.min(1, t / ms)
      const s = 1 - (1 - a) ** 3
      moved.value = { ...moved.value, ...Object.fromEntries(Object.entries(to).map(([n, [x, y]]) => [n, [from[n]![0]! + (x - from[n]![0]!) * s, from[n]![1]! + (y - from[n]![1]!) * s] as const])) }
      if (a === 1) done()
      return a < 1
    })
  }
  const tidyUp = () => {
    const back = Object.fromEntries(Object.keys(moved.value).filter((n) => auto[n]).map((n) => [n, auto[n]!]))
    travel(back, 260, () => { moved.value = {}; write(key, {}); fit() })
  }

  const v = view.value
  // The view in steps of half a screen, so that moving it seldom changes what is drawn.
  const step = 800 / v.k
  const near = many ? [Math.floor(-v.x / v.k / step), Math.floor(-v.y / v.k / step), Math.round(Math.log2(v.k) * 2)].join() : ''
  const small = many && v.k < 0.4
  const shown = useMemo(() => {
    if (!many) return list
    const b = box.current?.getBoundingClientRect()
    if (!b?.width) return []
    const [w, h] = [b.width / v.k + step, b.height / v.k + step]
    const [x0, y0] = [-v.x / v.k - step, -v.y / v.k - step]
    return list.filter((t) => { const [x, y] = at(t.name); return x! + W > x0 && x! < x0 + w + step && y! + high(t) > y0 && y! < y0 + h + step })
  }, [auto, many && moved.value, near])

  const lines = useMemo(() => {
    const seen = new Set(shown)
    return wires(list, { ...auto, ...moved.value }, (t, o) => seen.has(t) || seen.has(o), many)
  }, [shown, moved.value])

  /** What to light up: the links of a table, or the one link of a column. */
  const mark = hot.value || pick.value
  const lit = useMemo(() => lines.flatMap((w) => w.links).filter((l) => l.from === mark || l.to === mark || l.from.startsWith(`${mark}.`) || l.to.startsWith(`${mark}.`)), [lines, mark])
  /** The columns those links end at. */
  const lits = lit.flatMap((l) => [l.from, l.to]).join('|')
  const beside = useMemo(() => {
    if (!pick.value) return null
    const n = new Set([pick.value])
    for (const w of lines) for (const l of w.links) {
      const [a, b] = [l.from, l.to].map((x) => x.slice(0, x.lastIndexOf('.'))) as [string, string]
      if (a === pick.value) n.add(b)
      if (b === pick.value) n.add(a)
    }
    return n
  }, [pick.value, lines])

  // Moving from one table to the next passes the space between them: what is lit stays lit for that long.
  const leave = useRef(0)
  const point = (id: string) => {
    clearTimeout(leave.current)
    if (id) hot.value = id
    else leave.current = window.setTimeout(() => (hot.value = ''), 90)
  }
  useEffect(() => () => clearTimeout(leave.current), [])

  const choose = (name: string) => { pick.value = pick.value === name ? '' : name }
  const show = (name: string) => { const t = list.find((x) => x.name === name); if (t) openTable(t.schema, t.name) }
  /** The nearest table that way. */
  const next = (dx: number, dy: number) => {
    const from = list.find((t) => t.name === pick.value)
    if (!from) return
    const mid = (t: SchemaTable) => [at(t.name)[0] + W / 2, at(t.name)[1] + high(t) / 2] as const
    const [x, y] = mid(from)
    let best: { t: SchemaTable; n: number } | null = null
    for (const t of list) {
      const [a, b] = mid(t)
      const ahead = (a - x) * dx + (b - y) * dy
      const aside = Math.abs((a - x) * dy) + Math.abs((b - y) * dx)
      if (t !== from && ahead > 20 && (!best || ahead + aside * 2 < best.n)) best = { t, n: ahead + aside * 2 }
    }
    if (!best) return
    pick.value = best.t.name
    // Only as far as it takes to have it on the screen.
    const s = (aim.current ?? view.value)
    const b = box.current!.getBoundingClientRect()
    const [px, py] = at(best.t.name)
    const [l, t, r, m] = [px! * s.k + s.x, py! * s.k + s.y, (px! + W) * s.k + s.x, (py! + high(best.t)) * s.k + s.y]
    const [gx, gy] = [l < 24 ? 24 - l : r > b.width - 24 ? b.width - 24 - r : 0, t < 24 ? 24 - t : m > b.height - 72 ? b.height - 72 - m : 0]
    if (gx || gy) glide({ ...s, x: s.x + gx, y: s.y + gy })
  }
  /** The picked table with everything it points at, as SQL. */
  const join = (name: string) => {
    const t = list.find((x) => x.name === name)!
    const names = 'abcdefghijklmnopqrstuvwxyz'
    const parts = t.foreignKeys.slice(0, 12).map((f, i) => `left join ${typed(f.refSchema || t.schema, f.refTable)} ${names[i + 1]} on ${f.columns.map((c, j) => `${names[i + 1]}.${typed('', f.refColumns[j]!)} = a.${typed('', c)}`).join(' and ')}`)
    openSql(`select a.*\nfrom ${typed(t.schema, t.name)} a\n${parts.length ? `${parts.join('\n')}\n` : ''}limit 100;\n`, name)
  }

  const act = useRef({ drag, point, show })
  act.current = { drag, point, show }
  const hand = useMemo<Hand>(() => ({ down: (e, n) => act.current.drag(e, n), over: (id) => act.current.point(id), open: (n) => act.current.show(n) }), [])
  // Kept between draws, so moving the view moves one element and nothing else, and moving a table draws only that one.
  const nodes = useMemo(() => {
    const on = lits.split('|')
    return shown.map((t) => {
      const [x, y] = at(t.name)
      return <Node key={t.name} t={t} x={x!} y={y!} small={small} hand={hand} picked={pick.value === t.name} aside={!!beside && !beside.has(t.name)} on={on.filter((l) => l.startsWith(`${t.name}.`)).map((l) => l.slice(t.name.length + 1)).join('|')} />
    })
  }, [shown, moved.value, small, lits, pick.value, beside])
  const chosen = pick.value ? list.find((t) => t.name === pick.value) : undefined
  return (
    <div class="diagram" ref={box} style={{ '--dots': v.k < 0.4 ? '0px' : '1px', backgroundSize: `${24 * v.k}px ${24 * v.k}px`, backgroundPosition: `${v.x}px ${v.y}px` }} tabIndex={0} role="group" aria-label={`Diagram of ${schema}`} onPointerDown={(e) => drag(e)} onDblClick={(e) => { if (e.target === e.currentTarget) fit() }} onKeyDown={(e) => {
      if (e.target !== e.currentTarget || e.altKey) return
      const d = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key]
      if (d && pick.value) next(d[0], d[1])
      else if (d) { const s = aim.current ?? view.value; glide({ ...s, x: s.x - d[0] * 90, y: s.y - d[1] * 90 }) }
      else if (e.key === '+' || e.key === '=') zoom(1.25)
      else if (e.key === '-') zoom(1 / 1.25)
      else if (e.key === '0') fit()
      else if (e.key === 'Enter' && chosen) show(chosen.name)
      else if (e.key === 'Escape' && pick.value) pick.value = ''
      else return
      e.preventDefault()
    }}>
      <div class={`world${beside ? ' some' : ''}`} style={{ transform: `translate(${v.x}px,${v.y}px) scale(${v.k})` }}>
        <svg aria-hidden="true">
          {/* A little of the background under each, so that where two cross it is clear which goes where. */}
          {many ? <path d={lines.map((w) => w.d).join('')} /> : lines.map((w) => <g key={w.key}><path d={w.d} class="under" /><path d={w.d + w.ends} /></g>)}
          {lit.map((l) => <path key={`${l.from}>${l.to}`} d={l.d} class="on" />)}
          {/* Wide and unseen: what the pointer finds of a thin line. */}
          {!many && lines.flatMap((w) => w.links).map((l) => <path key={`${l.from}<${l.to}`} d={l.d} class="hit" onPointerEnter={() => point(l.from)} onPointerLeave={() => point('')}><title>{`${l.from} points at ${l.to}`}</title></path>)}
        </svg>
        {nodes}
      </div>
      {!list.length && <div class="note"><p>No tables in {schema || 'this database'}.</p></div>}
      {chosen && <div class="picked" onPointerDown={(e) => e.stopPropagation()} role="toolbar" aria-label={chosen.name}>
        <b>{chosen.name}</b><small>{beside!.size > 1 ? `${beside!.size - 1} linked` : 'no links'}</small>
        <Btn icon="table" title="Enter" onClick={() => show(chosen.name)}>{host.reference ? 'Open' : 'Rows'}</Btn>
        {api.has('query') && !host.reference && <Btn icon="terminal" title="A query that joins what it points at" onClick={() => join(chosen.name)}>Query</Btn>}
        {!host.reference && <Btn icon="book-open" onClick={() => openReference(chosen)}>Reference</Btn>}
        <Btn icon="scan" label="Zoom to it" onClick={() => { const to = around([...beside!], 1.25); if (to) glide(to) }} />
        <Btn icon="x" label="Let go" onClick={() => (pick.value = '')} />
      </div>}
      <div class="zoom" onPointerDown={(e) => e.stopPropagation()}>
        <Btn icon="minus" label="Smaller" onClick={() => zoom(1 / 1.25)} /><button type="button" class="num" title="Full size" onClick={() => zoom(1 / (aim.current ?? view.value).k)}>{Math.round(v.k * 100)}%</button><Btn icon="plus" label="Larger" onClick={() => zoom(1.25)} />
        <Btn icon="scan" label="Fit all" onClick={fit} />
        <Btn title="Put every table back in its place" onClick={tidyUp}>Arrange</Btn>
      </div>
    </div>
  )
}

interface Hand { down: (e: PointerEvent, name: string) => void; over: (id: string) => void; open: (name: string) => void }
interface NodeProps { t: SchemaTable; x: number; y: number; small: boolean; picked: boolean; aside: boolean; on: string; hand: Hand }
/** One table. Drawn again only when something about it changed. */
class Node extends Component<NodeProps> {
  override shouldComponentUpdate(next: NodeProps): boolean {
    return (Object.keys(next) as (keyof NodeProps)[]).some((k) => next[k] !== this.props[k])
  }
  override render({ t, x, y, small, picked, aside, on, hand }: NodeProps): JSX.Element {
    const fk = new Set(t.foreignKeys.flatMap((f) => f.columns))
    const lit = on.split('|')
    return <div class={`node${small ? ' small' : ''}${picked ? ' me' : ''}${aside ? ' aside' : ''}`} style={{ transform: `translate(${x}px,${y}px)`, width: `${W}px`, height: `${high(t)}px` }} onPointerDown={(e) => hand.down(e, t.name)} onDblClick={() => hand.open(t.name)} onPointerEnter={() => hand.over(t.name)} onPointerLeave={() => hand.over('')}>
    <b><span>{t.name}</span>{!small && <>{t.rows != null && <small class="num">{short(t.rows)}</small>}<button type="button" tabIndex={-1} title={`Open ${t.name}`} aria-label={`Open ${t.name}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => hand.open(t.name)}><Icon name="arrow-up-right" /></button></>}</b>
    {!small && t.columns.slice(0, MAX).map((c) => <p key={c.name} class={`${c.primaryKey || fk.has(c.name) ? 'key' : ''}${lit.includes(c.name) ? ' lit' : ''}`} onPointerEnter={fk.has(c.name) ? () => hand.over(`${t.name}.${c.name}`) : undefined} onPointerLeave={fk.has(c.name) ? () => hand.over(t.name) : undefined}>{c.primaryKey ? <Icon name="key-round" class="pk" /> : fk.has(c.name) ? <Icon name="link" /> : <i />}<span>{c.name}</span><small>{tidy(c.type)}</small></p>)}
    {!small && t.columns.length > MAX && <p><i /><small>and {t.columns.length - MAX} more</small></p>}
  </div>
  }
}
