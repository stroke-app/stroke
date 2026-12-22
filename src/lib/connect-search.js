/**
 * What the connect screen's one field finds.
 *
 * The same text is matched against saved connections, databases running on this
 * computer, and every engine and provider the app can connect to. Pure, so the
 * ranking can be tested without rendering the dialog.
 */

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
