/**
 * What the connect screen's one field finds.
 *
 * The same text is matched against saved connections, databases running on this
 * computer, and every engine and provider the app can connect to. Pure, so the
 * ranking can be tested without rendering the dialog.
 */
import { engineFamily } from '$lib/stores/connections.js'

/** Names people type that no label contains. @type {Record<string, string>} */
const ENGINE_ALIASES = {
  postgres: 'pg psql postgresql',
  cockroachdb: 'crdb cockroach',
  mssql: 'sqlserver tsql azure ms sql',
  mysql: 'my',
  mongodb: 'mongo atlas',
  elasticsearch: 'es elastic',
  opensearch: 'es elastic aws',
  dynamodb: 'aws dynamo ddb',
  bigquery: 'bq gcp google',
  spanner: 'gcp google',
  firestore: 'gcp google firebase',
  d1: 'cloudflare cf d1',
  libsql: 'turso libsql',
  clickhouse: 'ch',
  'sqlite-memory': 'sqlite memory scratch',
  'duckdb-memory': 'duckdb memory scratch',
}

/** @param {string} s */
const norm = (s) => String(s ?? '').toLowerCase()

/** Word starts count for more than the middle of a word: "or" is Orders before Majorca. */
const WORD_BREAK = /[\s._\-/:@·(]/

/**
 * How well one word matches one text: 3 at its start, 2 at a word's start,
 * 1 anywhere inside, 0 not at all.
 * @param {string} text already lower case @param {string} word already lower case
 */
export function wordScore(text, word) {
  let at = text.indexOf(word)
  if (at < 0) return 0
  if (at === 0) return 3
  while (at >= 0) {
    if (WORD_BREAK.test(text[at - 1])) return 2
    at = text.indexOf(word, at + 1)
  }
  return 1
}

/**
 * Every word of the query has to match somewhere. A match in the label ranks
 * above any match in the rest, so typing a name brings that name first.
 * @param {string} query @param {string} label @param {string} [rest]
 * @returns {number} 0 when it doesn't match
 */
export function matchScore(query, label, rest = '') {
  const words = norm(query).split(/\s+/).filter(Boolean)
  if (!words.length) return 1
  const l = norm(label)
  const r = norm(rest)
  let total = 0
  for (const w of words) {
    const s = wordScore(l, w) * 10 || wordScore(r, w)
    if (!s) return 0
    total += s
  }
  // The whole label typed out beats a longer label that starts the same way.
  return l === norm(query).trim() ? total + 100 : total
}

/**
 * The matches, best first. Equal scores keep the list's own order, which is
 * most recently used first for connections.
 * @template T
 * @param {T[]} items @param {string} query
 * @param {(item: T) => { label: string, rest?: string }} textOf
 * @returns {T[]}
 */
export function rankMatches(items, query, textOf) {
  if (!query.trim()) return items
  /** @type {{ item: T, score: number, i: number }[]} */
  const hits = []
  items.forEach((item, i) => {
    const { label, rest } = textOf(item)
    const score = matchScore(query, label, rest)
    if (score) hits.push({ item, score, i })
  })
  return hits.sort((a, b) => b.score - a.score || a.i - b.i).map((h) => h.item)
}

/** @param {{ value: string, label: string, keywords?: string[] }} e */
export const engineText = (e) => ({
  label: e.label,
  rest: `${ENGINE_ALIASES[e.value] ?? ''} ${(e.keywords ?? []).join(' ')}`,
})

/**
 * Where a pasted connection string goes, without its password or user: the row
 * that offers to connect prints this.
 * @param {string} uri
 */
export function uriTarget(uri) {
  const s = String(uri ?? '').trim()
  // Two letters or more, so a Windows path (C:\data\shop.db) is not a scheme.
  const m = s.match(/^[a-z][a-z0-9+.-]+:(?:\/\/)?(.*)$/i)
  if (!m) return s
  // Everything up to the last @ goes, wherever it is: a password with an
  // unescaped @, / or # must not leave its tail on screen.
  const rest = m[1].slice(m[1].lastIndexOf('@') + 1)
  // SQL Server strings carry `;user=…;password=…` after the host.
  return rest.replace(/[?#;].*$/, '').replace(/\/+$/, '')
}

/** @param {string} host */
const loopback = (host) => (/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i.test(host) ? 'localhost' : host.toLowerCase())

/**
 * Where a connection goes, as one comparable string; '' when it can't be told.
 * @param {any} c
 */
function targetOf(c) {
  if (c.filePath) return c.filePath === ':memory:' ? '' : `file:${c.filePath}`
  if (c.databaseId) return `d1:${c.databaseId}`
  const address = c.host ? `${c.host}:${c.port ?? ''}` : String(c.uri || c.url || c.endpoint || c.hosts || '')
  // host:port out of a URL, a bare address, or the first of several.
  const m = address.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^.*@/, '').match(/^(\[[^\]]+\]|[^:/,?]+)(?::(\d+))?/)
  return m ? `${loopback(m[1])}:${m[2] ?? ''}` : ''
}

/**
 * Whether a saved connection already opens a database found on this computer.
 * Another database on the same server is a different one. So is a tunnel that
 * happens to end on the same local port.
 * @param {any} saved @param {any} found
 */
export function sameTarget(saved, found) {
  if (saved.id && saved.id === found.id) return true
  if (saved.ssh || engineFamily(saved.type) !== engineFamily(found.type)) return false
  const at = targetOf(saved)
  if (!at || at !== targetOf(found)) return false
  const db = (/** @type {any} */ c) => String(engineFamily(c.type) === 'redis' ? Number(c.db) || 0 : c.database || '')
  return !db(found) || db(saved) === db(found)
}

/**
 * The row an arrow key goes to, by where the rows are drawn: up and down keep to
 * their column and wrap at the ends, left and right stay on their line.
 * @param {{ left: number, right: number, top: number, bottom: number }[]} cells in reading order
 * @param {number} at @param {'up' | 'down' | 'left' | 'right'} dir
 * @returns {number} an index into `cells`; `at` when there is nothing that way
 *   (left and right only), -1 when there are no cells
 */
export function nextInGrid(cells, at, dir) {
  const from = cells[at]
  if (!from) return cells.length ? 0 : -1
  /** The cell with the lowest [first, second] rank. @param {(c: typeof from) => [number, number] | null} rank */
  const best = (rank) => {
    let found = -1
    let low = [Infinity, Infinity]
    cells.forEach((c, i) => {
      const r = i === at ? null : rank(c)
      if (r && (r[0] < low[0] || (r[0] === low[0] && r[1] < low[1]))) { low = r; found = i }
    })
    return found
  }
  const sideways = (/** @type {typeof from} */ c) => Math.abs(c.left - from.left)
  if (dir === 'down') {
    const i = best((c) => (c.top >= from.bottom - 1 ? [c.top, sideways(c)] : null))
    return i >= 0 ? i : 0
  }
  if (dir === 'up') {
    const i = best((c) => (c.bottom <= from.top + 1 ? [-c.top, sideways(c)] : null))
    return i >= 0 ? i : cells.length - 1
  }
  const ahead = (/** @type {typeof from} */ c) => (dir === 'right' ? c.left >= from.right - 1 : c.right <= from.left + 1)
  const i = best((c) => (ahead(c) && Math.abs(c.top - from.top) < (from.bottom - from.top) / 2 ? [sideways(c), 0] : null))
  return i >= 0 ? i : at
}
