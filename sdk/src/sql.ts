/**
 * Just enough SQL reading for a console: split a text into statements and say
 * what each one does. Quotes, comments and dollar quotes are skipped, so a
 * `delete` inside a string is not a DELETE. This is not a parser. It decides
 * how to run a statement; the database's own read-only mode is what stops a
 * write.
 */
import type { Dialect } from './protocol.ts'

interface Token {
  /** Lower case word, or the punctuation itself. */
  t: string
  depth: number
  at: number
}

const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y

/** A dollar quote's opening, whose name can be of any length and in any alphabet. */
const TAG = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y

/** The end of a quoted run that starts at `i`. The quote doubled is the quote itself. */
function endQuote(s: string, i: number, q: string, backslash: boolean) {
  for (let j = i + 1; j < s.length; j++) {
    if (backslash && s[j] === '\\') j++
    else if (s[j] === q) {
      if (s[j + 1] === q) j++
      else return j + 1
    }
  }
  return s.length
}

function* tokens(s: string, dialect: Dialect): Generator<Token> {
  let depth = 0
  for (let i = 0; i < s.length; ) {
    const c = s[i]!
    if (/\s/.test(c)) i++
    // In MySQL `5--1` is a sum: a comment needs a space after the dashes.
    else if ((c === '-' && s[i + 1] === '-' && (dialect !== 'mysql' || /^[\0-\x20\x7f]?$/.test(s.slice(i + 2, i + 3)))) || (c === '#' && dialect === 'mysql')) {
      // Postgres ends one at a carriage return too.
      while (i < s.length && s[i] !== '\n' && (s[i] !== '\r' || dialect !== 'postgres')) i++
    } else if (c === '/' && s[i + 1] === '*') {
      // MySQL runs what is inside /*! ... */, so it has to be read, not skipped.
      if (dialect === 'mysql' && (s[i + 2] === '!' || s.startsWith('M!', i + 2))) {
        yield { t: '/*!', depth, at: i }
        i += 3
        continue
      }
      // Postgres nests comments.
      let level = 1
      let j = i + 2
      while (j < s.length && level) {
        if (s[j] === '*' && s[j + 1] === '/') { level--; j += 2 }
        else if (dialect === 'postgres' && s[j] === '/' && s[j + 1] === '*') { level++; j += 2 }
        else j++
      }
      i = j
    } else if (c === "'" || c === '"' || (c === '`' && dialect !== 'postgres')) {
      // In Postgres a backslash escapes only in E'...'; SQLite has none.
      const e = dialect === 'mysql' ? c !== '`' : dialect === 'postgres' && c === "'" && /(^|[^\w$])e$/i.test(s.slice(Math.max(0, i - 2), i))
      const end = endQuote(s, i, c, e)
      yield { t: c, depth, at: i }
      i = end
    } else if (c === '[' && dialect === 'sqlite') {
      const e = s.indexOf(']', i)
      yield { t: '"', depth, at: i }
      i = e < 0 ? s.length : e + 1
    } else if (c === '$' && dialect === 'postgres' && (TAG.lastIndex = i, TAG.test(s))) {
      const tag = s.slice(i, TAG.lastIndex)
      const e = s.indexOf(tag, i + tag.length)
      yield { t: "'", depth, at: i }
      i = e < 0 ? s.length : e + tag.length
    } else {
      WORD.lastIndex = i
      const w = WORD.exec(s)
      if (w) {
        yield { t: w[0].toLowerCase(), depth, at: i }
        i += w[0].length
      } else {
        if (c === ')') depth = Math.max(0, depth - 1)
        yield { t: c, depth, at: i }
        if (c === '(') depth++
        i++
      }
    }
  }
}

export interface Statement {
  text: string
  /** Where it starts in the text it came from. */
  from: number
  to: number
}

/**
 * Split on `;` outside quotes, comments and parentheses. A trigger body or a
 * stored procedure (BEGIN ... END) keeps its own semicolons.
 */
export function splitSql(text: string, dialect: Dialect): Statement[] {
  const out: Statement[] = []
  let from = -1
  let body = 0
  let first: string[] = []
  const push = (to: number) => {
    if (from >= 0) out.push({ text: text.slice(from, to).trimEnd(), from, to })
    from = -1
    body = 0
    first = []
  }
  for (const k of tokens(text, dialect)) {
    if (k.t === ';' && !body) {
      push(k.at)
      continue
    }
    if (from < 0) from = k.at
    if (first.length < 8) first.push(k.t)
    // Only CREATE TRIGGER / PROCEDURE / FUNCTION / EVENT has a body to keep whole.
    if (first[0] === 'create' && first.some((w) => w === 'trigger' || w === 'procedure' || w === 'function' || w === 'event')) {
      if (k.t === 'begin' || k.t === 'case') body++
      else if (k.t === 'end' && body) body--
    }
  }
  push(text.length)
  return out
}

/** PRAGMAs that only answer. Others can change the file, some with `(value)` instead of `=`. */
const READ_PRAGMA = /^(table_x?info|table_list|index_x?info|index_list|foreign_key_list|database_list|collation_list|function_list|module_list|pragma_list|compile_options)$/
const BARE_PRAGMA = /^(user_version|application_id|page_count|page_size|freelist_count|encoding|journal_mode|foreign_keys|schema_version|cache_size|synchronous|integrity_check|quick_check|foreign_key_check|data_version)$/

const READS = new Set(['select', 'values', 'table', 'show', 'explain', 'describe', 'desc'])
const WRITES = new Set(['insert', 'update', 'delete', 'merge', 'replace'])

export interface Kind {
  /** The word that says what it does: past a WITH, the statement's own. */
  verb: string
  /** Only reads, as far as its text says. */
  reads: boolean
  /** Gives rows and can be read a part at a time. */
  pages: boolean
}

export function kindOf(sql: string, dialect: Dialect): Kind {
  const all = [...tokens(sql, dialect)]
  // `(select 1) union (select 2)` starts with a parenthesis.
  const lead = all.find((k) => k.t !== '(')
  let verb = lead?.t ?? ''
  const words = all.map((k) => k.t)
  if (verb === 'with') {
    verb = all.find((k) => k.depth === 0 && (READS.has(k.t) || WRITES.has(k.t)) && k.at > lead!.at)?.t ?? 'with'
  }
  // A CTE that writes (Postgres), SELECT INTO, and MySQL's conditional comments.
  const hidden = words.some((w, i) => {
    if (w === '/*!') return true
    if (w === 'into') return true
    const next = words[i + 1]
    if (dialect === 'postgres' && words[i - 1] === '(') {
      if (w === 'insert') return next === 'into'
      if (w === 'delete') return next === 'from'
      if (w === 'merge') return next === 'into'
      if (w === 'update') return true
    }
    return false
  })
  let reads = READS.has(verb) && !hidden
  if (verb === 'explain' && dialect !== 'sqlite') {
    // EXPLAIN ANALYZE runs the statement it explains.
    const runs = words.includes('analyze') && words.some((w) => WRITES.has(w) || w === 'create')
    reads = !runs && !hidden
  }
  if (verb === 'pragma' && dialect === 'sqlite') {
    const i = words.indexOf('pragma')
    // `pragma main.table_info(x)`
    const at = words[i + 2] === '.' ? i + 3 : i + 1
    const name = words[at] ?? ''
    reads = !words.includes('=') && (READ_PRAGMA.test(name) || (BARE_PRAGMA.test(name) && !words.includes('(')))
  }
  return { verb, reads, pages: reads && (verb === 'select' || verb === 'values' || (verb === 'table' && dialect !== 'sqlite')) }
}

/** One condition that stays inside the brackets it is put in: no `;`, no `)` too many, no quote left open. */
export function isCondition(sql: string, dialect: Dialect): boolean {
  let open = 0
  for (const k of tokens(sql, dialect)) {
    if (k.t === ';' || k.t === '/*!') return false
    if (k.t === '(') open++
    if (k.t === ')' && --open < 0) return false
  }
  // An unclosed quote or comment would eat the bracket after it, so a marker put after it has to come out as a token.
  return open === 0 && [...tokens(`${sql}\n)`, dialect)].at(-1)?.t === ')'
}

/** The SQL with `values` where its `?` are, or `$1` in Postgres. One in quotes or a comment is only text. */
export function fill(sql: string, dialect: Dialect, values: readonly string[]): string {
  if (!values.length) return sql
  let out = ''
  let from = 0
  let n = 0
  const mark = dialect === 'postgres' ? '$' : '?'
  for (const { t, at } of tokens(sql, dialect)) {
    if (t !== mark) continue
    const nth = mark === '$' ? /^\d+/.exec(sql.slice(at + 1, at + 7))?.[0] : ''
    if (nth === undefined) continue
    const value = values[nth ? Number(nth) - 1 : n++]
    if (value === undefined) throw new Error('There are more places for values in that than values.')
    out += sql.slice(from, at) + value
    from = at + 1 + nth.length
  }
  return out + sql.slice(from)
}
