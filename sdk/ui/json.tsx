/** A value as a tree that opens and folds. */
import { useSignal } from '@preact/signals'
import type { ComponentChildren, JSX } from 'preact'
import type { Cell } from '../src/protocol.ts'
import { copyText } from './export.ts'
import { Btn, Icon, plural } from './parts.tsx'

/** A number with more digits than JavaScript keeps, as it was written. */
class Big { text: string; constructor(text: string) { this.text = text } }
export type Json = null | boolean | number | string | Big | Json[] | { [k: string]: Json }

const MARK = '\u0000'
/** JSON read without rounding a number. Nothing when it isn't JSON. */
export function parse(text: string): Json | undefined {
  try {
    const safe = /\d{16}/.test(text) ? text.replace(/"(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]{15,}/g, (m) => (m[0] === '"' ? m : `"\\u0000${m}"`)) : text
    return JSON.parse(safe, (_, v) => (typeof v === 'string' && v[0] === MARK ? new Big(v.slice(1)) : v))
  } catch {
    return undefined
  }
}
/** A cell as JSON: a document as what is in it, and anything else as it is. */
export const asJson = (v: Cell | undefined, type = ''): Json => {
  if (typeof v !== 'string') return v ?? null
  const text = v.trim()
  if (/json/i.test(type) || /^[[{][\s\S]*[\]}]$/.test(text)) return parse(text) ?? v
  return v
}
const text = (v: Json, deep = 0): string => {
  if (v instanceof Big) return v.text
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  const pad = '  '.repeat(deep + 1)
  const all = Array.isArray(v) ? v.map((x) => pad + text(x, deep + 1)) : Object.entries(v).map(([k, x]) => `${pad}${JSON.stringify(k)}: ${text(x, deep + 1)}`)
  const [a, b] = Array.isArray(v) ? '[]' : '{}'
  return all.length ? `${a}\n${all.join(',\n')}\n${'  '.repeat(deep)}${b}` : `${a}${b}`
}
export const jsonText = (v: Json): string => text(v)

const nested = (v: Json): v is Json[] | { [k: string]: Json } => v !== null && typeof v === 'object' && !(v instanceof Big)
const Leaf = ({ v }: { v: Json }) => {
  if (v instanceof Big || typeof v === 'number') return <i class="n">{v instanceof Big ? v.text : String(v)}</i>
  if (v === null || typeof v === 'boolean') return <i class="k">{String(v)}</i>
  const s = JSON.stringify(v)
  return typeof v === 'string' && /^https?:\/\/\S+$/.test(v) ? <a href={v} target="_blank" rel="noopener noreferrer">{s}</a> : <i class="s">{s}</i>
}
/** The start of what is folded away. */
const brief = (v: Json[] | { [k: string]: Json }): ComponentChildren => {
  if (Array.isArray(v)) return <small>{plural(v.length, 'item')}</small>
  const some = Object.entries(v).slice(0, 5)
  return <>{some.map(([k, x], i) => <>{i > 0 && ', '}<b>{k}</b>: {nested(x) ? (Array.isArray(x) ? '[…]' : '{…}') : <Leaf v={typeof x === 'string' && x.length > 36 ? `${x.slice(0, 36)}…` : x} />}</>)}{Object.keys(v).length > some.length && ', …'}</>
}

/** `all` says what every branch was last told to do, and when. */
interface Order { open: boolean; n: number }
const MANY = 100

function Node({ name, v, depth, open: deep, order, last }: { name?: string | number; v: Json; depth: number; open: number; order: Order | null; last: boolean }): JSX.Element {
  const said = useSignal<{ open: boolean; n: number } | null>(null)
  const most = useSignal(MANY)
  const own = said.value && (!order || said.value.n >= order.n) ? said.value.open : order ? order.open : depth < deep
  const label = name === undefined ? null : typeof name === 'number' ? <em>{name}</em> : <><b>{name}</b>: </>
  const pad = { paddingInlineStart: `${depth * 16 + 22}px` }
  const comma = last ? '' : ','
  if (!nested(v)) return <div class="jl" style={pad}>{label}<Leaf v={v} />{comma}</div>
  const list = Array.isArray(v)
  const [a, b] = list ? '[]' : '{}'
  const all: [string | number, Json][] = list ? v.map((x, i) => [i, x]) : Object.entries(v)
  if (!all.length) return <div class="jl" style={pad}>{label}{a}{b}{comma}</div>
  return <>
    <button type="button" class="jl" aria-expanded={own} style={pad} onClick={() => (said.value = { open: !own, n: order?.n ?? 0 })}>
      <Icon name="chevron-right" />{label}{a}{own ? '' : <>{' '}<span class="brief">{brief(v)}</span>{' '}{b}{comma}</>}
    </button>
    {own && <>
      {all.slice(0, most.value).map(([k, x], i) => <Node key={k} name={k} v={x} depth={depth + 1} open={deep} order={order} last={i === all.length - 1} />)}
      {all.length > most.value && <button type="button" class="jl link" style={{ paddingInlineStart: `${depth * 16 + 38}px` }} onClick={() => (most.value += MANY)}>{plural(all.length - most.value, list ? 'more item' : 'more field')}</button>}
      <div class="jl" style={pad}>{b}{comma}</div>
    </>}
  </>
}

/** The tree, `open` levels deep at first. `bar` puts the buttons for all of it above. */
export function Tree({ v, open = 2, bar }: { v: Json; open?: number; bar?: ComponentChildren | true }): JSX.Element {
  const order = useSignal<Order | null>(null)
  const tell = (o: boolean) => () => { order.value = { open: o, n: (order.value?.n ?? 0) + 1 } }
  return <div class="json">
    {bar && <div class="jbar">{bar !== true && bar}<span class="gap" />
      <Btn icon="unfold-vertical" label="Expand all" onClick={tell(true)} />
      <Btn icon="fold-vertical" label="Collapse all" onClick={tell(false)} />
      <Btn icon="copy" label="Copy as JSON" onClick={() => copyText(jsonText(v), 'Copied')} /></div>}
    <div class="jtree"><Node v={v} depth={0} open={open} order={order.value} last /></div>
  </div>
}
