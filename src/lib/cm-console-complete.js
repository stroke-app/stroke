import { sqlCompletionSource } from '$lib/cm-sql-complete.js'
import { isSqlDialect } from '$lib/sql-complete-data.js'
import { suggest } from '$lib/terminal-complete.js'

/**
 * Completion for the query console, by engine. SQL engines get the
 * statement-aware SQL source. MongoDB and Redis get their own shell's
 * vocabulary (the terminal's suggester: mongosh's `db.<coll>.<method>`,
 * operators and sampled fields; redis-cli's commands). Any other non-SQL
 * engine gets nothing: offering SELECT on Elasticsearch is worse than silence.
 */

/** @typedef {import('$lib/sql-complete-data.js').SqlSchemaHints} SqlSchemaHints */

/** The terminal suggester's kinds as the editor's completion dots. */
const KIND = /** @type {Record<string, string>} */ ({
  command: 'keyword', meta: 'keyword', table: 'table', column: 'column', function: 'function', translate: 'snippet',
})

/** How long a field lookup may hold the list (the SQL source's column wait). */
const FIELD_WAIT_MS = 1500

/** @param {string} dialect */
function shellFor(dialect) {
  if (dialect === 'mongodb') return 'mongosh'
  if (dialect === 'redis' || dialect === 'valkey') return 'redis-cli'
  return null
}

/**
 * The text the shell suggester reads: the current line for redis-cli (one
 * command per line); for mongosh the statement back to a blank line, joined
 * onto one line, since a call's arguments often span several.
 * @param {import('@codemirror/state').EditorState} state @param {number} pos @param {string} shell
 */
function shellLine(state, pos, shell) {
  const line = state.doc.lineAt(pos)
  if (shell !== 'mongosh') return state.sliceDoc(line.from, pos)
  let from = line.from
  for (let n = line.number - 1; n >= 1; n--) {
    const prev = state.doc.line(n)
    if (!prev.text.trim()) break
    from = prev.from
  }
  return state.sliceDoc(from, pos).replace(/\s*\n\s*/g, ' ')
}

/** The collection a mongosh field position reads: `db.users.find({ na`. @param {string} text */
function fieldCollection(text) {
  const m = /\bdb\.(?:getCollection\(['"]([\w.-]+)['"]\)|([\w-]+))\.\w+\([^)]*[{,]\s*['"]?[\w.]*$/.exec(text)
  return m ? (m[1] ?? m[2]) : null
}

/** @param {SqlSchemaHints} hints @param {string} coll */
function hasFields(hints, coll) {
  const lower = coll.toLowerCase()
  return Object.keys(hints.columnsByTable ?? {}).some((k) => k.toLowerCase() === lower || k.toLowerCase().endsWith(`.${lower}`))
}

/**
 * @param {() => SqlSchemaHints} getHints
 * @param {() => string} getDialect
 * @returns {import('@codemirror/autocomplete').CompletionSource}
 */
export function consoleCompletionSource(getHints, getDialect) {
  const sqlSource = sqlCompletionSource(getHints, getDialect)
  /** Collections whose fields were asked for once; kept per editor, not per hints object. */
  const asked = new Set()

  return (context) => {
    const dialect = getDialect() || 'postgres'
    if (isSqlDialect(dialect)) return sqlSource(context)
    const shell = shellFor(dialect)
    if (!shell) return null
    const text = shellLine(context.state, context.pos, shell)

    const answer = () => {
      const { items, token } = suggest({ client: shell, line: text, hints: getHints() ?? {} })
      const options = items
        .filter((i) => !i.replaceLine && !i.run)
        .map((i) => ({ label: i.label, apply: i.insert, detail: i.detail, type: KIND[i.kind] ?? 'keyword' }))
      if (!options.length) return null
      // In the suggester's order (most used first), already filtered by what was typed.
      return { from: context.pos - token.length, options, filter: false }
    }

    // Field names come from the collection's sampled schema: load it the
    // first time a filter on it is typed, then answer.
    const coll = shell === 'mongosh' ? fieldCollection(text) : null
    const hints = getHints() ?? {}
    if (coll && !hasFields(hints, coll) && hints.loadColumns && !asked.has(coll.toLowerCase())) {
      asked.add(coll.toLowerCase())
      return Promise.race([hints.loadColumns([coll]), new Promise((r) => setTimeout(r, FIELD_WAIT_MS))])
        .catch(() => {})
        .then(() => (context.aborted ? null : answer()))
    }
    return answer()
  }
}
