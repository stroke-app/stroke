/**
 * A small SQL editor: a real text area, so typing, undo, selection, touch
 * keyboards and screen readers work as they do everywhere, with the coloured
 * text drawn behind it.
 */
import { useSignal } from '@preact/signals'
import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks'
import type { Dialect } from '../src/protocol.ts'
import { splitSql, type Statement } from '../src/sql.ts'
import type { Cursor, SharedText } from './live.ts'
import { isMac } from './parts.tsx'
import { info, schema, tables } from './state.ts'
import { score, tidy } from './text.ts'

const KEYWORDS = 'select from where and or not in is null as on join left right full inner outer cross group by order having limit offset union all distinct insert into values update set delete create table view index alter add column drop primary key foreign references unique default check constraint case when then else end exists between like ilike asc desc with recursive returning explain analyze begin commit rollback true false over partition using natural except intersect truncate if cascade trigger function interval cast lateral filter nulls first last conflict do nothing replace pragma show describe'.split(' ')
const FUNCTIONS = 'count sum avg min max coalesce nullif lower upper length substr substring trim replace round abs now date date_trunc extract to_char json_agg string_agg array_agg row_number rank lag lead concat group_concat strftime json_extract'.split(' ')
const KW = new Set(KEYWORDS)
const TOKEN = /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^'\\]|''|\\[\s\S])*(?:'|$)|\$(\w*)\$[\s\S]*?(?:\$\3\$|$))|("[^"]*"?|`[^`]*`?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)/g
const esc = (s: string) => s.replace(/[&<]/g, (c) => (c === '&' ? '&amp;' : '&lt;'))

/** The text in colour, in blocks of whole lines. A block with the same text gives the same string, so only the block being typed in is drawn again. */
function paint(text: string, bad: number): string[] {
  const lines = ['']
  const put = (s: string, cls = '') => s.split('\n').forEach((l, i) => {
    if (i) lines.push('')
    if (l) lines[lines.length - 1] += cls ? `<i class="${cls}">${esc(l)}</i>` : esc(l)
  })
  let at = 0
  // Longer than anyone types by hand: plain text keeps it quick.
  if (text.length < 400_000) for (const m of text.matchAll(TOKEN)) {
    put(text.slice(at, m.index))
    const w = m[0]
    at = m.index + w.length
    put(w, `${m[1] ? 'c' : m[2] ? 's' : m[4] ? 'q' : m[5] ? 'n' : KW.has(w.toLowerCase()) ? 'k' : text[at] === '(' ? 'f' : ''}${bad >= m.index && bad < at ? ' bad' : ''}`)
  }
  put(text.slice(at))
  const out: string[] = []
  for (let from = 0, i = 0; i < lines.length; i++) {
    if (i < lines.length - 1 && i - from < 40 && !lines[i]!.endsWith(';')) continue
    out.push(`${lines.slice(from, i + 1).join('\n')}\n`)
    from = i + 1
  }
  return out
}

let last: [string, Dialect, Statement[]] | null = null
/** The statements in the text. Asked for a few times for each key, and worked out once. */
function split(text: string): Statement[] {
  const d = dialect()
  if (last?.[0] !== text || last[1] !== d) last = [text, d, splitSql(text, d)]
  return last[2]
}

export const dialect = (): Dialect => {
  const e = info.value?.engine ?? ''
  return /mysql|maria|clickhouse|bigquery/.test(e) ? 'mysql' : /sqlite|libsql|d1/.test(e) ? 'sqlite' : 'postgres'
}

interface Option { text: string; note: string; from: number }

/** What could come next at `at`. */
function complete(text: string, at: number, asked: boolean): Option[] {
  const all = split(text)
  const now = all.find((s) => at >= s.from && at <= s.to)
  // Not inside a string or a comment.
  const start = now?.from ?? all.findLast((s) => s.to < at)?.to ?? 0
  for (const m of text.slice(start).matchAll(TOKEN)) {
    if (start + m.index >= at) break
    if (start + m.index + m[0].length >= at && (m[1] || m[2])) return []
  }
  // A name is shorter than this, and to look for one at the end of a long text takes long.
  const before = text.slice(Math.max(0, at - 200), at)
  const word = /[\w$\u0080-\uffff]*$/.exec(before)![0]
  const owner = /([\w$\u0080-\uffff]+|"[^"]+"|`[^`]+`)\.$/.exec(before.slice(0, before.length - word.length))?.[1]?.replace(/["`]/g, '')
  if (!word && !owner && !asked) return []
  if (/^\d/.test(word)) return []
  const here = now?.text ?? text
  const known = tables.value
  const alias = new Map<string, (typeof known)[number]>()
  for (const m of here.matchAll(/\b(?:from|join|update|into|,)\s+((?:[\w$]+|"[^"]+"|`[^`]+`)(?:\.(?:[\w$]+|"[^"]+"|`[^`]+`))?)(?:\s+(?:as\s+)?(?!(?:from|join|where|on|set|left|right|inner|full|cross|natural|group|order|limit|using|values|having|union|returning|select)\b)([a-z_]\w*))?/gi)) {
    const [name, s] = m[1]!.replace(/["`]/g, '').split('.').toReversed()
    const t = known.find((x) => x.name.toLowerCase() === name!.toLowerCase() && (!s || x.schema === s))
    if (!t) continue
    alias.set(t.name.toLowerCase(), t)
    if (m[2]) alias.set(m[2].toLowerCase(), t)
  }
  const from = at - word.length
  const found: (Option & { n: number })[] = []
  const add = (t: string, note: string, plus: number) => {
    const n = score(t, word)
    if (n) found.push({ text: t, note, from, n: n + plus })
  }
  // Names the database would fold or refuse have to be quoted.
  const q = (n: string) => (/^[a-z_][a-z0-9_]*$/.test(n) && !KW.has(n) ? n : dialect() === 'mysql' ? (/^\w+$/.test(n) ? n : `\`${n}\``) : `"${n}"`)
  if (owner) {
    const t = alias.get(owner.toLowerCase())
    if (t) for (const c of t.columns) add(q(c.name), tidy(c.type), 0)
    else for (const x of known) if (x.schema === owner) add(q(x.name), x.kind, 0)
  } else {
    const wantsTable = /\b(from|join|update|into|table)\s+$/i.test(before.slice(0, before.length - word.length))
    if (!wantsTable) {
      const seen = new Set<string>()
      for (const t of new Set(alias.values())) for (const c of t.columns) if (!seen.has(c.name)) { seen.add(c.name); add(q(c.name), t.name, 300) }
    }
    for (const t of known) add(t.schema === schema.value || t.schema === 'public' ? q(t.name) : `${q(t.schema)}.${q(t.name)}`, t.kind, wantsTable ? 400 : 150)
    if (!wantsTable && word) {
      const upper = word === word.toUpperCase() && /[A-Z]/.test(word)
      for (const k of KEYWORDS) if (k.startsWith(word.toLowerCase())) add(upper ? k.toUpperCase() : k, '', 200)
      for (const k of FUNCTIONS) if (k.startsWith(word.toLowerCase())) add(k, 'function', 100)
    }
  }
  const out = found.sort((a, b) => b.n - a.n || a.text.localeCompare(b.text)).slice(0, 40)
  return out.length === 1 && out[0]!.text === word ? [] : out
}

export interface EditorHandle {
  text(): string
  set(text: string): void
  /** The selection, or the statement the cursor is in. */
  picked(): { text: string; from: number }
  focus(): void
  show(at: number): void
}

const numbers = (from: number, to: number, cls = '') => <span class={cls}>{Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i).join('\n')}</span>

export function Editor({ initial, onText, onRun, bad, handle, shared }: { initial: string; onText: (t: string) => void; onRun: (all: boolean) => void; bad: number; handle: (h: EditorHandle) => void; shared?: SharedText }): JSX.Element {
  const ta = useRef<HTMLTextAreaElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const text = useSignal(shared?.get() ?? initial)
  const at = useSignal(0)
  const wrong = useSignal(-1)
  const pop = useSignal<{ options: Option[]; i: number; x: number; y: number } | null>(null)
  const kept = useRef(text.peek())
  wrong.value = bad

  const type = (t: string) => {
    if (shared) {
      // The one stretch that changed, for the others.
      const was = kept.current
      let a = 0
      while (a < t.length && a < was.length && t[a] === was[a]) a++
      let b = 0
      while (b < t.length - a && b < was.length - a && t.at(-1 - b) === was.at(-1 - b)) b++
      if (was !== t) shared.edit(a, was.length - a - b, t.slice(a, t.length - b))
    }
    kept.current = t
    text.value = t
    onText(t)
  }
  useEffect(() => shared?.watch((pos, remove, insert) => {
    ta.current!.setRangeText(insert, pos, pos + remove, 'preserve')
    kept.current = text.value = ta.current!.value
    onText(kept.current)
  }), [shared])
  const others = useSignal<Cursor[]>([])
  useEffect(() => shared?.cursors?.((all) => (others.value = all)), [shared])

  const cell = useMemo(() => {
    const c = document.createElement('canvas').getContext('2d')!
    return { c, w: 0 }
  }, [])
  /** One character's width: they are all the same. */
  const width = () => {
    if (!cell.w) {
      cell.c.font = getComputedStyle(ta.current!).font
      cell.w = cell.c.measureText('0'.repeat(100)).width / 100
    }
    return cell.w
  }
  const suggest = (asked = false) => {
    const e = ta.current!
    if (e.selectionStart !== e.selectionEnd) return (pop.value = null)
    const options = complete(e.value, e.selectionStart, asked)
    if (!options.length) return (pop.value = null)
    const lines = e.value.slice(0, options[0]!.from).split('\n')
    const o = e.getBoundingClientRect()
    const y = o.top + 12 + lines.length * 20
    pop.value = { options, i: 0, x: Math.max(6, Math.min(innerWidth - 330, o.left + 12 + lines.at(-1)!.length * width() - 8)), y: y + 236 > innerHeight ? y - 20 - Math.min(228, options.length * 26 + 8) : y + 2 }
  }
  const insert = (from: number, to: number, s: string) => {
    const e = ta.current!
    e.focus()
    e.setSelectionRange(from, to)
    // This one, old as it is, is the only way in that undo knows about.
    if (!document.execCommand('insertText', false, s)) {
      e.setRangeText(s, from, to, 'end')
      type(e.value)
    }
  }
  const take = (o: Option) => {
    pop.value = null
    insert(o.from, ta.current!.selectionEnd, o.text)
    pop.value = null
  }
  useEffect(() => {
    list.current?.children[pop.value?.i ?? 0]?.scrollIntoView({ block: 'nearest' })
  })

  const statement = () => {
    const pos = at.value
    const all = split(text.value)
    return all.find((s) => pos >= s.from && pos <= s.to + 1) ?? all.findLast((s) => s.to < pos) ?? all[0]
  }
  useLayoutEffect(() => handle({
    text: () => ta.current!.value,
    set: (s) => insert(0, ta.current!.value.length, s),
    picked() {
      const e = ta.current!
      const sel = e.value.slice(e.selectionStart, e.selectionEnd)
      if (sel.trim()) return { text: sel, from: e.selectionStart }
      const s = statement()
      return s ? { text: s.text, from: s.from } : { text: '', from: 0 }
    },
    focus: () => ta.current?.focus({ preventScroll: true }),
    show: (n) => {
      const e = ta.current!
      e.focus()
      e.setSelectionRange(n, n)
      box.current!.scrollTop = Math.max(0, (e.value.slice(0, n).split('\n').length - 4) * 20)
    },
  }), [])

  const blocks = useMemo(() => {
    const seen = new Map<string, number>()
    return paint(text.value, wrong.value).map((html) => {
      const n = (seen.get(html) ?? 0) + 1
      seen.set(html, n)
      return <div key={`${n} ${html}`} dangerouslySetInnerHTML={{ __html: html }} />
    })
  }, [text.value, wrong.value])
  const lines = text.value.split('\n').length
  const s = lines > 1 ? statement() : undefined
  const l0 = s ? text.value.slice(0, s.from).split('\n').length : 1
  const l1 = s ? l0 + s.text.split('\n').length - 1 : 1
  const moved = () => {
    // The key that closed the tab comes up after it is gone.
    if (!ta.current) return
    at.value = ta.current.selectionStart
    shared?.select?.(ta.current.selectionStart, ta.current.selectionEnd)
  }
  /** Where a place in the text is on the page. */
  const spot = (n: number) => {
    const before = text.value.slice(0, n).split('\n')
    return { left: `${4 + before.at(-1)!.length * width()}px`, top: `${12 + (before.length - 1) * 20}px` }
  }

  return (
    <div class="ed" ref={box} onMouseDown={(e) => { if (e.target === box.current) { e.preventDefault(); ta.current!.focus() } }}>
      <div class="nums" aria-hidden="true">{numbers(1, l0 - 1)}{numbers(l0, l1, 'on')}{numbers(l1 + 1, lines)}</div>
      <div class="code">
        <pre aria-hidden="true">{blocks}</pre>
        <textarea ref={ta} spellcheck={false} autocapitalize="off" autocomplete="off" wrap="off" aria-label="SQL" aria-autocomplete="list" aria-controls={pop.value ? 'sk-complete' : undefined} defaultValue={text.peek()}
          onInput={(e) => { type(e.currentTarget.value); moved(); suggest() }}
          onSelect={moved} onKeyUp={moved} onMouseUp={() => { moved(); pop.value = null }}
          onBlur={() => (pop.value = null)}
          onKeyDown={(e) => {
            const p = pop.value
            const mod = isMac ? e.metaKey : e.ctrlKey
            const el = e.currentTarget
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { pop.value = null; onRun(e.shiftKey) }
            else if (p && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) pop.value = { ...p, i: (p.i + (e.key === 'ArrowDown' ? 1 : -1) + p.options.length) % p.options.length }
            else if (p && (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && el.value.slice(p.options[p.i]!.from, el.selectionStart) !== p.options[p.i]!.text))) take(p.options[p.i]!)
            else if (p && e.key === 'Escape') { e.stopPropagation(); pop.value = null }
            else if (e.key === ' ' && e.ctrlKey) suggest(true)
            else if (e.key === 'Tab' && !e.shiftKey && !mod) insert(el.selectionStart, el.selectionEnd, '  ')
            else if (e.key === 'Enter' && !e.isComposing) {
              // The next line starts where this one does.
              const line = el.value.slice(el.value.lastIndexOf('\n', el.selectionStart - 1) + 1, el.selectionStart)
              const pad = /^\s*/.exec(line)![0]
              if (!pad) return
              insert(el.selectionStart, el.selectionEnd, `\n${pad}`)
            } else if (e.key === '/' && mod) {
              const a = el.value.lastIndexOf('\n', el.selectionStart - 1) + 1
              const z = el.value.indexOf('\n', Math.max(a, el.selectionEnd - 1))
              const b = z < 0 ? el.value.length : z
              const ls = el.value.slice(a, b).split('\n')
              const off = ls.every((x) => !x.trim() || /^\s*--/.test(x))
              insert(a, b, ls.map((x) => (off ? x.replace(/^(\s*)-- ?/, '$1') : x.trim() ? `-- ${x}` : x)).join('\n'))
            } else return
            e.preventDefault()
          }} />
        {others.value.map((o) => <span key={o.id} class={!text.value.slice(0, o.to).includes('\n') ? 'caret top' : 'caret'} style={{ ...spot(o.to), color: o.color }}><b style={{ background: o.color }}>{o.name}</b></span>)}
        {!text.value && <p class="hint">select * from {tables.value[0]?.name ?? 'table'}</p>}
      </div>
      {pop.value && <ul id="sk-complete" class="menu complete" role="listbox" ref={list} style={{ left: `${pop.value.x}px`, top: `${pop.value.y}px` }}>
        {pop.value.options.map((o, i) => <li key={o.text + o.note} role="option" aria-selected={i === pop.value!.i} onMouseDown={(e) => { e.preventDefault(); take(o) }}><span>{o.text}</span><small>{o.note}</small></li>)}
      </ul>}
    </div>
  )
}
