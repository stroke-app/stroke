/** The SQL editor and what it suggests. Until CodeMirror is here a plain text area takes what is typed. */
import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import type { Dialect } from '../src/protocol.ts'
import { splitSql, type Statement } from '../src/sql.ts'
import type { CodeHandle, CodeOptions } from './code.ts'
import { ICONS, type IconName } from './icons.ts'
import type { SharedText } from './live.ts'
import { isMac, short } from './parts.tsx'
import { find, findRef, host, info, openTable, schema, tables } from './state.ts'
import { score, tidy } from './text.ts'
import { worn } from './theme.ts'

const KEYWORDS = 'select from where and or not in is null as on join left right full inner outer cross group by order having limit offset union all distinct insert into values update set delete create table view index alter add column drop primary key foreign references unique default check constraint case when then else end exists between like ilike asc desc with recursive returning explain analyze begin commit rollback true false over partition using natural except intersect truncate if cascade trigger function interval cast lateral filter nulls first last conflict do nothing replace pragma show describe'.split(' ')
const FUNCTIONS = 'count sum avg min max coalesce nullif lower upper length substr substring trim replace round abs now date date_trunc extract to_char json_agg string_agg array_agg row_number rank lag lead concat group_concat strftime json_extract'.split(' ')
const KW = new Set(KEYWORDS)
const TOKEN = /(--[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:[^'\\]|''|\\[\s\S])*(?:'|$)|\$(\w*)\$[\s\S]*?(?:\$\3\$|$))|("[^"]*"?|`[^`]*`?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)/g
const esc = (s: string) => s.replace(/[&<]/g, (c) => (c === '&' ? '&amp;' : '&lt;'))

/** Coloured, for places that only show it. */
export function coloured(sql: string): string {
  let out = ''
  let at = 0
  for (const m of sql.matchAll(TOKEN)) {
    const w = m[0]
    out += esc(sql.slice(at, m.index))
    at = m.index + w.length
    const cls = m[1] ? 'c' : m[2] ? 's' : m[5] ? 'n' : KW.has(w.toLowerCase()) ? 'k' : sql[at] === '(' ? 'f' : ''
    out += cls ? `<i class="${cls}">${esc(w)}</i>` : esc(w)
  }
  return (out + esc(sql.slice(at))).trimEnd()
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

type Kind = 'table' | 'view' | 'key' | 'column' | 'word' | 'function'
interface Option { text: string; note: string; from: number; kind: Kind }
const LOOKS: Record<Kind, IconName> = { table: 'table', view: 'eye', key: 'key-round', column: 'columns-3', word: 'type', function: 'braces' }
/** What may come right after a table in FROM or JOIN. */
const AFTER = 'as join left right full inner cross on where group order having limit union'.split(' ')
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
  const lead = before.slice(0, before.length - word.length)
  // After AS comes a name that nobody knows yet, unless it is the type in a cast.
  if (/\bas\s+$/i.test(lead) && !/\bcast\s*\([^)]*$/i.test(lead)) return []
  if (word && /\b(from|join)\s+[\w$."`]+\s+$/i.test(lead)) {
    const big = word === word.toUpperCase()
    const next = AFTER.filter((k) => k.startsWith(word.toLowerCase()) && k !== word.toLowerCase())
    return next.map((k) => ({ text: big ? k.toUpperCase() : k, note: '', kind: 'word', from: at - word.length }))
  }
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
  // Letters scattered through a name only count once there are enough of them to mean it.
  const add = (t: string, note: string, plus: number, kind: Kind) => {
    const n = score(t, word)
    if (n && (!word || n > 200 || word.length > 2)) found.push({ text: t, note, from, kind, n: n + plus })
  }
  // Names the database would fold or refuse have to be quoted.
  const q = (n: string) => (/^[a-z_][a-z0-9_]*$/.test(n) && !KW.has(n) ? n : dialect() === 'mysql' ? (/^\w+$/.test(n) ? n : `\`${n}\``) : `"${n}"`)
  if (owner) {
    const t = alias.get(owner.toLowerCase())
    if (t) for (const c of t.columns) add(q(c.name), tidy(c.type), 0, c.primaryKey ? 'key' : 'column')
    else for (const x of known) if (x.schema === owner) add(q(x.name), x.rows != null ? short(x.rows) : '', 0, x.kind)
  } else {
    const wantsTable = /\b(from|join|update|into|table)\s+$/i.test(before.slice(0, before.length - word.length))
    if (!wantsTable) {
      const seen = new Set<string>()
      for (const t of new Set(alias.values())) for (const c of t.columns) if (!seen.has(c.name)) { seen.add(c.name); add(q(c.name), t.name, 300, c.primaryKey ? 'key' : 'column') }
    }
    for (const t of known) add(t.schema === schema.value || t.schema === 'public' ? q(t.name) : `${q(t.schema)}.${q(t.name)}`, t.rows != null ? short(t.rows) : t.kind === 'view' ? 'view' : '', wantsTable ? 400 : 150, t.kind)
    if (!wantsTable && word) {
      const upper = word === word.toUpperCase() && /[A-Z]/.test(word)
      for (const k of KEYWORDS) if (k.startsWith(word.toLowerCase())) add(upper ? k.toUpperCase() : k, '', 200, 'word')
      for (const k of FUNCTIONS) if (k.startsWith(word.toLowerCase())) add(k, '', 100, 'function')
    }
  }
  const out = found.sort((a, b) => b.n - a.n || (word ? a.text.localeCompare(b.text) : 0)).slice(0, 40)
  // A word that is whole needs no help, unless a longer one starts with it.
  const whole = out.some((o) => o.kind === 'word' && o.text.toLowerCase() === word.toLowerCase())
  const left = whole ? out.filter((o) => o.text.length > word.length && o.text.toLowerCase().startsWith(word.toLowerCase())) : out
  return left.length === 1 && left[0]!.text === word ? [] : left
}

export interface EditorHandle {
  text(): string
  set(text: string): void
  /** The selection, or the statement the cursor is in. */
  picked(): { text: string; from: number }
  focus(): void
  show(at: number): void
}

const statementAt = (text: string, at: number) => {
  const all = split(text)
  return all.find((s) => at >= s.from && at <= s.to + 1) ?? all.findLast((s) => s.to < at) ?? all[0]
}
/** A table by its name, as the console means it: in this schema first. */
const tableOf = (name: string) => find(schema.value, name) ?? findRef(name)

/** Asks for the editor before it is needed. */
export const ready = (): void => void host.code?.().catch(() => {})

export function Editor({ initial, onText, onRun, bad, handle, shared }: { initial: string; onText: (t: string) => void; onRun: (all: boolean) => void; bad: number; handle: (h: EditorHandle) => void; shared?: SharedText }): JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const code = useRef<CodeHandle | null>(null)
  const run = useRef(onRun)
  run.current = onRun

  useLayoutEffect(() => {
    /** What was asked for while the editor was on its way. */
    const plain = {
      text: () => area.current!.value,
      selection: () => ({ from: area.current!.selectionStart, to: area.current!.selectionEnd }),
      set: (t: string) => { area.current!.value = t; onText(t) },
      focus: () => area.current!.focus({ preventScroll: true }),
      show: (n: number) => { area.current!.focus(); area.current!.setSelectionRange(n, n) },
    }
    const now = () => code.current ?? plain
    handle({
      text: () => now().text(),
      set: (t) => now().set(t),
      focus: () => now().focus(),
      show: (n) => now().show(n),
      picked() {
        const text = now().text()
        const { from, to } = now().selection()
        if (text.slice(from, to).trim()) return { text: text.slice(from, to), from }
        const s = statementAt(text, from)
        return s ? { text: s.text, from: s.from } : { text: '', from: 0 }
      },
    })
    let gone = false
    let stop: (() => void) | undefined
    host.code?.().then(({ createCode }) => {
      if (gone) return
      const had = document.activeElement === area.current
      const first = (tables.value.find((t) => t.schema === schema.value) ?? tables.value[0])?.name
      const options: CodeOptions = {
        text: shared?.get() ?? plain.text(), ...plain.selection(),
        dialect: dialect(), mac: isMac, hint: `select * from ${first ?? 'table'}`, shared,
        onText, onRun: (all) => run.current(all),
        onMove: (from, to) => shared?.select?.(from, to),
        complete: (text, at, asked) => complete(text, at, asked).map((x) => ({ text: x.text, note: x.note, from: x.from, icon: ICONS[LOOKS[x.kind]], key: x.kind === 'key' })),
        statement: statementAt,
        isTable: (name) => !!tableOf(name),
        open: (name) => { const t = tableOf(name); if (t) openTable(t.schema, t.name) },
      }
      code.current = createCode(box.current!, options)
      stop = shared?.cursors?.((all) => code.current?.others(all))
      if (had) code.current.focus()
    }, () => { /* the text area stays, and works */ })
    return () => { gone = true; stop?.(); code.current?.destroy() }
  }, [shared])
  useEffect(() => { code.current?.bad(bad) }, [bad])
  const look = worn.value
  useEffect(() => { code.current?.resize() }, [look])

  return (
    <div class="ed" ref={box}>
      {/* In the light, where the shadow root covers it once the editor is there. */}
      <textarea ref={area} spellcheck={false} autocapitalize="off" autocomplete="off" wrap="off" aria-label="SQL" defaultValue={shared?.get() ?? initial} onInput={(e) => onText(e.currentTarget.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); run.current(e.shiftKey) } }} />
    </div>
  )
}
