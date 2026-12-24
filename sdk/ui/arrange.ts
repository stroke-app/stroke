/** Where the tables of a diagram go, and the way of the lines between them. Only numbers, no page. */
import type { SchemaTable } from '../src/protocol.ts'

export const W = 236
export const HEAD = 32
export const LINE = 24
export const PAD = 4
/** Columns a table shows. The rest is a number. */
export const MAX = 14
export type Place = Record<string, readonly [number, number]>

export const high = (t: SchemaTable): number => HEAD + PAD * 2 + (Math.min(MAX, t.columns.length) + (t.columns.length > MAX ? 1 : 0)) * LINE
/** How far down a table a column is. */
const port = (t: SchemaTable, column: string) => HEAD + PAD + (Math.min(MAX, Math.max(0, t.columns.findIndex((c) => c.name === column))) + 0.5) * LINE

interface Item { id: string; t?: SchemaTable; h: number; y: number }
interface Link { a: Item; ay: number; b: Item; by: number }

/** Space between two in a column. A line that only passes needs less. */
const space = (a: Item, b: Item) => (a.t && b.t ? 32 : a.t || b.t ? 26 : 14)

/** As near as can be to where each wants to be, in this order and without touching: isotonic regression. */
function settle(col: Item[], want: number[]): void {
  const off: number[] = []
  col.forEach((it, i) => off.push(i ? off[i - 1]! + col[i - 1]!.h + space(col[i - 1]!, it) : 0))
  const runs: { sum: number; n: number }[] = []
  want.forEach((w, i) => {
    runs.push({ sum: w - off[i]!, n: 1 })
    while (runs.length > 1 && runs.at(-2)!.sum / runs.at(-2)!.n > runs.at(-1)!.sum / runs.at(-1)!.n) {
      const last = runs.pop()!
      runs.at(-1)!.sum += last.sum
      runs.at(-1)!.n += last.n
    }
  })
  let i = 0
  for (const r of runs) for (let k = 0; k < r.n; k++, i++) col[i]!.y = Math.round(r.sum / r.n + off[i]!)
}

/** Tables that point at each other, in columns: each to the right of what it points at, with as few crossings as a few passes find. */
function group(list: SchemaTable[]): { place: Place; w: number; h: number } {
  const by = new Map(list.map((t) => [t.name, t]))
  const refs = (t: SchemaTable) => t.foreignKeys.map((f) => ({ f, o: by.get(f.refTable) })).filter((x): x is { f: typeof x.f; o: SchemaTable } => !!x.o && x.o !== t)
  const depth = new Map<string, number>()
  const dive = (t: SchemaTable, path: Set<string>): number => {
    const known = depth.get(t.name)
    if (known !== undefined) return known
    path.add(t.name)
    const d = Math.max(-1, ...refs(t).filter((x) => !path.has(x.o.name)).map((x) => dive(x.o, path))) + 1
    path.delete(t.name)
    depth.set(t.name, d)
    return d
  }
  for (const t of list) dive(t, new Set())
  // One that points at nothing goes next to the first that needs it.
  for (const t of list) if (!refs(t).length) {
    const near = Math.min(...list.filter((x) => x !== t && x.foreignKeys.some((f) => f.refTable === t.name)).map((x) => depth.get(x.name)!))
    if (Number.isFinite(near) && near > 1) depth.set(t.name, near - 1)
  }
  const cols: Item[][] = Array.from({ length: Math.max(...depth.values()) + 1 }, () => [])
  const items = new Map<string, Item>()
  for (const t of list) { const it: Item = { id: t.name, t, h: high(t), y: 0 }; items.set(t.name, it); cols[depth.get(t.name)!]!.push(it) }
  const links: Link[] = []
  const trunks = cols.map(() => new Set<string>())
  for (const t of list) for (const { f, o } of refs(t)) {
    const [d0, d1] = [depth.get(o.name)!, depth.get(t.name)!]
    if (d0 >= d1) continue
    const key = `${o.name}.${f.refColumns[0]}`
    let from: Item = items.get(o.name)!
    let y = port(o, f.refColumns[0]!)
    for (let d = d0 + 1; d < d1; d++) {
      const id = `\n${key}\n${d}`
      let pass = items.get(id)
      if (!pass) { items.set(id, (pass = { id, h: 0, y: 0 })); cols[d]!.push(pass); links.push({ a: from, ay: y, b: pass, by: 0 }) }
      trunks[d - 1]!.add(key)
      from = pass
      y = 0
    }
    trunks[d1 - 1]!.add(key)
    links.push({ a: from, ay: y, b: items.get(t.name)!, by: port(t, f.columns[0]!) })
  }
  const left = new Map<Item, Link[]>()
  const right = new Map<Item, Link[]>()
  for (const l of links) { (left.get(l.b) ?? left.set(l.b, []).get(l.b)!).push(l); (right.get(l.a) ?? right.set(l.a, []).get(l.a)!).push(l) }

  // The order in each column: by the middle of what it is linked to, back and forth, and the best that came up is kept.
  const rank = new Map<Item, number>()
  const count = () => cols.forEach((c) => c.forEach((it, i) => rank.set(it, i)))
  const crossings = () => {
    let n = 0
    for (const col of cols) {
      const all = col.flatMap((it) => (right.get(it) ?? []).map((l) => [rank.get(l.a)! + l.ay / 1e4, rank.get(l.b)! + l.by / 1e4] as const))
      for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if ((all[i]![0] - all[j]![0]) * (all[i]![1] - all[j]![1]) < 0) n++
    }
    return n
  }
  count()
  if (links.length <= 400) {
    let best = crossings()
    let kept = cols.map((c) => [...c])
    for (let pass = 0; pass < 16 && best; pass++) {
      const down = pass % 2 === 0
      for (const col of down ? cols : cols.toReversed()) {
        const mid = new Map(col.map((it) => {
          const all = down ? (left.get(it) ?? []).map((l) => rank.get(l.a)! + l.ay / 1e4) : (right.get(it) ?? []).map((l) => rank.get(l.b)! + l.by / 1e4)
          return [it, all.length ? all.reduce((a, b) => a + b, 0) / all.length : rank.get(it)!]
        }))
        col.sort((a, b) => mid.get(a)! - mid.get(b)! || rank.get(a)! - rank.get(b)!)
        col.forEach((it, i) => rank.set(it, i))
      }
      const n = crossings()
      if (n < best) { best = n; kept = cols.map((c) => [...c]) }
    }
    kept.forEach((c, i) => (cols[i] = c))
  } else for (const col of cols) {
    const mid = (it: Item) => { const all = (left.get(it) ?? []).map((l) => rank.get(l.a)!); return all.length ? all.reduce((a, b) => a + b, 0) / all.length : 1e9 }
    const order = new Map(col.map((it) => [it, mid(it)]))
    col.sort((a, b) => order.get(a)! - order.get(b)!)
    col.forEach((it, i) => rank.set(it, i))
  }

  // A column much taller than the rest of the picture is better as a few.
  const area = list.reduce((n, t) => n + (high(t) + 32) * (W + 80), 0)
  const tall = Math.max(1600, Math.sqrt(area / 1.6))
  const parts: { of: number; items: Item[] }[] = []
  cols.forEach((col, of) => {
    let part: Item[] = []
    let h = 0
    parts.push({ of, items: part })
    for (const it of col) {
      if (h > tall) { parts.push({ of, items: (part = []) }); h = 0 }
      part.push(it)
      h += it.h + 32
    }
  })
  // Then up and down, so that linked columns stand at the same height and lines run straight.
  for (const p of parts) settle(p.items, p.items.map(() => 0))
  for (const p of parts) { const end = p.items.at(-1); const h = end ? end.y + end.h : 0; for (const it of p.items) it.y -= h / 2 }
  const mean = (all: number[], or: number) => (all.length ? all.reduce((a, b) => a + b, 0) / all.length : or)
  const pull = (p: Item[], l: boolean, r: boolean) => settle(p, p.map((it) => mean([
    ...(l ? (left.get(it) ?? []).map((x) => x.a.y + x.ay - x.by) : []),
    ...(r ? (right.get(it) ?? []).map((x) => x.b.y + x.by - x.ay) : []),
  ], it.y)))
  for (let i = 0; i < 6; i++) {
    for (const p of parts) pull(p.items, true, false)
    for (const p of parts.toReversed()) pull(p.items, false, true)
  }
  for (let i = 0; i < 4; i++) for (const p of parts) pull(p.items, true, true)

  const place: Place = {}
  const top = Math.min(...parts.flatMap((p) => p.items.map((it) => it.y)))
  let x = 0
  let h = 0
  parts.forEach((p, i) => {
    for (const it of p.items) if (it.t) { place[it.id] = [x, it.y - top]; h = Math.max(h, it.y - top + it.h) }
    x += W + (parts[i + 1]?.of === p.of ? 40 : Math.min(280, 72 + 14 * trunks[p.of]!.size))
  })
  return { place, w: Math.max(...Object.values(place).map((p) => p[0])) + W, h }
}

/** Every table a place: groups that are linked side by side, and under them, in rows, the tables that point at nothing. */
export function arrange(list: SchemaTable[]): Place {
  const by = new Map(list.map((t) => [t.name, t]))
  const near = new Map<SchemaTable, SchemaTable[]>(list.map((t) => [t, []]))
  for (const t of list) for (const f of t.foreignKeys) { const o = by.get(f.refTable); if (o && o !== t) { near.get(t)!.push(o); near.get(o)!.push(t) } }
  const seen = new Set<SchemaTable>()
  const groups: ReturnType<typeof group>[] = []
  const alone: SchemaTable[] = []
  for (const t of list) {
    if (seen.has(t)) continue
    seen.add(t)
    const all = [t]
    for (const x of all) for (const y of near.get(x)!) if (!seen.has(y)) { seen.add(y); all.push(y) }
    if (all.length > 1) groups.push(group(all))
    else alone.push(t)
  }
  groups.sort((a, b) => b.w * b.h - a.w * a.h)
  const GAP = 72
  const area = groups.reduce((n, g) => n + (g.w + GAP) * (g.h + GAP), 0) + alone.reduce((n, t) => n + (high(t) + 32) * (W + 32), 0)
  const wide = Math.max(4 * W + 96, ...groups.map((g) => g.w), Math.sqrt(area * 1.7))
  const out: Record<string, [number, number]> = {}
  let [x, y, row, end] = [0, 0, 0, 0]
  for (const g of groups) {
    if (x && x + g.w > wide) { x = 0; y += row + GAP; row = 0 }
    for (const [name, p] of Object.entries(g.place)) out[name] = [x + p[0], y + p[1]]
    x += g.w + GAP
    row = Math.max(row, g.h)
    end = Math.max(end, x - GAP)
  }
  // The rest in columns, each table to the shortest one: below what is linked or beside it, whichever leaves the picture closer to the shape of a screen.
  const tall = groups.length ? y + row : 0
  const fill = (per: number, x0: number, y0: number) => {
    const ys: number[] = Array(per).fill(y0)
    const place: Record<string, [number, number]> = {}
    for (const t of alone) {
      const c = ys.indexOf(Math.min(...ys))
      place[t.name] = [x0 + c * (W + 32), ys[c]!]
      ys[c]! += high(t) + 32
    }
    return { place, size: Math.max(Math.max(end, x0 + per * (W + 32) - 32) / 1.45, tall, ...ys.map((v) => v - 32)) }
  }
  let best: ReturnType<typeof fill> | undefined
  const most = Math.min(alone.length, 40)
  for (let per = 1; per <= most; per++) for (const f of [fill(per, 0, groups.length ? tall + 56 : 0), ...(groups.length ? [fill(per, end + GAP, 0)] : [])]) if (!best || f.size < best.size) best = f
  return Object.assign(out, best?.place)
}

export interface Wire {
  /** The column all of it points at. */
  key: string
  tables: Set<string>
  d: string
  /** The signs at the ends: a bar at the one, a fork at the many. */
  ends: string
  /** Each link by itself: `table.column` at both ends, and its own way. */
  links: { from: string; to: string; d: string }[]
}
interface Turn { way: number; lo: number; hi: number; key: string; from: number; to: number; x: number }

/** Lines with right angles. All that point at one column leave it as one line and part where they have to. */
export function wires(list: SchemaTable[], place: Place, only?: (t: SchemaTable, o: SchemaTable) => boolean, plain = false): Wire[] {
  const by = new Map(list.map((t) => [t.name, t]))
  const at = (t: SchemaTable) => place[t.name] ?? [0, 0]
  const linked = new Set(list.flatMap((t) => t.foreignKeys.flatMap((f) => [t.name, f.refTable])))
  const turns: Turn[] = []
  const gaps = new Map<string, string[]>()
  const lines: { key: string; column: string; t: SchemaTable; o: SchemaTable; way: number; x0: number; y0: number; x1: number; y1: number; bends: Turn[] }[] = []
  for (const t of list) for (const f of t.foreignKeys) {
    const o = by.get(f.refTable)
    if (!o || (only && !only(t, o))) continue
    const key = `${o.name}.${f.refColumns[0]}`
    const [ox, oy] = at(o)
    const [tx, ty] = at(t)
    const y0 = oy + port(o, f.refColumns[0]!)
    const y1 = ty + port(t, f.columns[0]!)
    const way = tx >= ox + W + 24 ? 1 : ox >= tx + W + 24 ? -1 : 0
    const line = { key, column: f.columns[0]!, t, o, way, x0: way < 0 ? ox : ox + W, y0, x1: way > 0 ? tx : tx + W, y1, bends: [] as Turn[] }
    lines.push(line)
    if (!way) {
      // One above the other, or the table itself: around the right side.
      const out = Math.max(line.x0, line.x1)
      const turn = { way: 1, lo: out, hi: out + 56, key, from: y0, to: y1, x: 0 }
      line.bends.push(turn)
      turns.push(turn)
      continue
    }
    let [x, y] = [line.x0, y0]
    const bend = (hi: number, to: number) => {
      const turn = { way, lo: Math.min(x, hi), hi: Math.max(x, hi), key, from: y, to, x: 0 }
      line.bends.push(turn)
      turns.push(turn)
      y = to
    }
    // Tables that are linked to nothing only count where the line would run into them.
    let between = plain ? [] : list.filter((k) => linked.has(k.name) || (at(k)[1] < Math.max(y0, y1) + 60 && at(k)[1] + high(k) > Math.min(y0, y1) - 60)).map((k) => ({ x: at(k)[0], y: at(k)[1], h: high(k) })).filter((k) => (way > 0 ? k.x > x && k.x + W < line.x1 : k.x + W < x && k.x > line.x1)).sort((a, b) => way * (a.x - b.x))
    while (between.length) {
      const first = between[0]!.x
      const col = between.filter((k) => Math.abs(k.x - first) < W)
      between = between.filter((k) => Math.abs(k.x - first) >= W)
      const [l, r] = [Math.min(...col.map((k) => k.x)), Math.max(...col.map((k) => k.x)) + W]
      const edge = way > 0 ? l : r
      // Through the middle of the space nearest to where the line would go anyway.
      const wish = y + ((y1 - y) * (edge + (way * W) / 2 - x)) / (line.x1 - x)
      const spans = col.map((k) => [k.y - 10, k.y + k.h + 10] as const).sort((a, b) => a[0] - b[0])
      const free: number[] = [spans[0]![0] - 6]
      let low = spans[0]![1]
      for (const [a, b] of spans) { if (a > low) free.push((a + low) / 2); low = Math.max(low, b) }
      free.push(low + 6)
      if (!spans.some(([a, b]) => wish > a - 6 && wish < b + 6)) free.push(wish)
      let to = free.reduce((a, b) => (Math.abs(b - wish) < Math.abs(a - wish) ? b : a))
      const gap = `${l},${Math.round(to)}`
      const others = gaps.get(gap) ?? gaps.set(gap, []).get(gap)!
      if (!others.includes(key)) others.push(key)
      const n = others.indexOf(key)
      to += 7 * Math.ceil(n / 2) * (n % 2 ? 1 : -1)
      bend(edge, to)
      x = way > 0 ? r : l
    }
    bend(line.x1, y1)
  }

  // Lines that turn in the same space each get their own way down it, in the order that crosses least.
  const spaces = new Map<string, Turn[]>()
  for (const v of turns) { const k = `${v.way},${v.lo},${v.hi}`; (spaces.get(k) ?? spaces.set(k, []).get(k)!).push(v) }
  for (const all of spaces.values()) {
    const lanes = [...Map.groupBy(all, (v) => v.key).values()].map((of) => {
      const ys = of.flatMap((v) => [v.from, v.to])
      return { of, a: Math.min(...ys), b: Math.max(...ys), ins: new Set(of.map((v) => v.from)), outs: of.map((v) => v.to) }
    }).sort((p, q) => q.a - p.a)
    type Lane = (typeof lanes)[number]
    const cost = (p: Lane, q: Lane) => p.outs.filter((y) => y > q.a && y < q.b).length + [...q.ins].filter((y) => y > p.a && y < p.b).length
    for (let again = true, n = 0; again && n < lanes.length; n++) {
      again = false
      for (let i = 1; i < lanes.length; i++) if (cost(lanes[i]!, lanes[i - 1]!) < cost(lanes[i - 1]!, lanes[i]!)) { [lanes[i - 1], lanes[i]] = [lanes[i]!, lanes[i - 1]!]; again = true }
    }
    const { lo, hi, way } = all[0]!
    const step = Math.min(14, Math.max(2, (hi - lo - 36) / lanes.length))
    lanes.forEach((l, i) => { for (const v of l.of) v.x = Math.round((lo + hi) / 2 + way * (i - (lanes.length - 1) / 2) * step) })
  }

  const out = new Map<string, Wire>()
  for (const l of lines) {
    const w = out.get(l.key) ?? out.set(l.key, { key: l.key, tables: new Set(), d: '', ends: '', links: [] }).get(l.key)!
    w.tables.add(l.t.name).add(l.o.name)
    const pts: [number, number][] = [[l.x0, l.y0]]
    let y = l.y0
    for (const v of l.bends) { if (Math.abs(v.to - y) > 1) pts.push([v.x, y], [v.x, v.to]); else if (v.to !== y) pts.push([v.x, y], [v.x, v.to]); y = v.to }
    pts.push([l.x1, l.y1])
    const d = rounded(pts)
    w.d += d
    const link = { from: `${l.t.name}.${l.column}`, to: l.key, d }
    w.links.push(link)
    if (!plain) {
      const a = l.way || 1
      const b = l.way || -1
      const bar = `M${l.x0 + a * 7} ${l.y0 - 4}v8`
      if (!w.ends.includes(bar)) w.ends += bar
      const fork = `M${l.x1 - b * 8} ${l.y1}l${b * 8} -4m0 8l${-b * 8} -4`
      w.ends += fork
      link.d += bar + fork
    }
  }
  return [...out.values()]
}

/** Through these points, with the corners taken off. */
function rounded(pts: [number, number][]): string {
  let d = `M${pts[0]![0]} ${pts[0]![1]}`
  for (let i = 1; i < pts.length - 1; i++) {
    const [[ax, ay], [x, y], [bx, by]] = [pts[i - 1]!, pts[i]!, pts[i + 1]!]
    const [p, q] = [Math.hypot(x - ax, y - ay), Math.hypot(bx - x, by - y)]
    const r = Math.min(8, p / 2, q / 2)
    if (r < 0.5) { d += `L${x} ${y}`; continue }
    d += `L${x - ((x - ax) / p) * r} ${y - ((y - ay) / p) * r}Q${x} ${y} ${x + ((bx - x) / q) * r} ${y + ((by - y) / q) * r}`
  }
  return `${d}L${pts.at(-1)![0]} ${pts.at(-1)![1]}`
}
