/**
 * Console completion for the engines whose console is neither SQL nor a
 * shell the terminal already knows: Neo4j (Cypher), Elasticsearch and
 * OpenSearch (Dev Tools requests, `index.search({...})`, query DSL),
 * CouchDB (`db.find({...})` with Mango), Firestore (`users.where(...)`) and
 * InfluxDB's Flux. Each follows the syntax its backend parses (see the module
 * docs in src-tauri/src/db/{neo4j,elastic,couchdb,firestore,influx}.rs).
 *
 * `dslSuggest` returns `{ token, options }`, `{ sql: true }` when the text is
 * SQL the console also runs (Elasticsearch SQL, InfluxDB SQL and InfluxQL),
 * or null when there's nothing to offer.
 */

/** @typedef {import('$lib/sql-complete-data.js').SqlSchemaHints} SqlSchemaHints */
/** @typedef {{ label: string, type: string, detail?: string, apply?: string }} DslOption */
/** @typedef {{ token: string, options: DslOption[] } | { sql: true } | null} DslAnswer */

const CYPHER_KEYWORDS = [
  'MATCH', 'OPTIONAL MATCH', 'WHERE', 'RETURN', 'WITH', 'CREATE', 'MERGE', 'ON CREATE SET', 'ON MATCH SET',
  'SET', 'DELETE', 'DETACH DELETE', 'REMOVE', 'ORDER BY', 'SKIP', 'LIMIT', 'UNWIND', 'CALL', 'YIELD',
  'UNION', 'UNION ALL', 'DISTINCT', 'AS', 'AND', 'OR', 'XOR', 'NOT', 'IN', 'IS NULL', 'IS NOT NULL',
  'STARTS WITH', 'ENDS WITH', 'CONTAINS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'ASC', 'DESC',
  'EXPLAIN', 'PROFILE', 'SHOW INDEXES', 'SHOW CONSTRAINTS', 'SHOW DATABASES', 'EXISTS', 'COUNT',
  'true', 'false', 'null',
]
const CYPHER_FUNCTIONS = [
  'count', 'collect', 'sum', 'avg', 'min', 'max', 'elementId', 'id', 'labels', 'type', 'keys', 'properties',
  'size', 'length', 'nodes', 'relationships', 'startNode', 'endNode', 'coalesce', 'head', 'last', 'tail',
  'range', 'reverse', 'toInteger', 'toFloat', 'toString', 'toBoolean', 'toLower', 'toUpper', 'trim',
  'split', 'substring', 'replace', 'abs', 'round', 'ceil', 'floor', 'rand', 'timestamp', 'date',
  'datetime', 'duration', 'point', 'distance', 'shortestPath', 'allShortestPaths',
  'db.labels', 'db.relationshipTypes', 'db.propertyKeys', 'db.schema.visualization',
]

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD']
const ES_ROOT_PATHS = ['_cat/indices', '_cat/aliases', '_cat/health', '_cluster/health', '_search', '_count', '_mapping', '_aliases', '_sql']
const ES_INDEX_PATHS = ['_search', '_count', '_doc/', '_mapping', '_settings', '_stats']
const ES_SHELL_METHODS = ['search(', 'get(', 'count(']
const ES_DSL_KEYS = [
  'query', 'match', 'match_all', 'match_phrase', 'multi_match', 'query_string', 'simple_query_string',
  'term', 'terms', 'range', 'exists', 'prefix', 'wildcard', 'regexp', 'fuzzy', 'ids', 'bool', 'must',
  'should', 'must_not', 'filter', 'minimum_should_match', 'nested', 'path', 'gt', 'gte', 'lt', 'lte',
  'format', 'boost', 'aggs', 'aggregations', 'size', 'from', 'sort', 'order', '_source', 'fields',
  'track_total_hits', 'highlight', 'field', 'interval', 'calendar_interval', 'date_histogram',
  'histogram', 'avg', 'sum', 'min', 'max', 'cardinality', 'value_count', 'top_hits', 'composite',
]
const ES_SQL_START = /^\s*(SELECT|SHOW|DESCRIBE|DESC)\b/i

const COUCH_METHODS = ['find(', 'get(', 'all()']
const MANGO_OPERATORS = [
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$exists', '$type', '$regex', '$size',
  '$mod', '$and', '$or', '$nor', '$not', '$all', '$elemMatch', '$allMatch', '$keyMapMatch', '$beginsWith',
]
const COUCH_OPTIONS = ['limit', 'skip', 'sort', 'fields', 'use_index', 'bookmark', 'execution_stats']

const FIRESTORE_METHODS = ['where(', 'orderBy(', 'limit(', 'get(']
const FIRESTORE_OPERATORS = ['==', '!=', '<', '<=', '>', '>=', 'array-contains', 'array-contains-any', 'in', 'not-in']

const FLUX_FUNCTIONS = [
  'from', 'range', 'filter', 'map', 'keep', 'drop', 'rename', 'group', 'sort', 'limit', 'tail', 'first',
  'last', 'mean', 'median', 'sum', 'count', 'min', 'max', 'distinct', 'unique', 'spread', 'stddev',
  'aggregateWindow', 'window', 'pivot', 'join', 'union', 'yield', 'fill', 'derivative', 'difference',
  'integral', 'movingAverage', 'timeShift', 'toFloat', 'toInt', 'toString', 'buckets', 'import',
]
const FLUX_PARAMS = ['bucket:', 'start:', 'stop:', 'fn:', 'columns:', 'every:', 'createEmpty:', 'n:', 'desc:']

// ── Helpers ─────────────────────────────────────────────────────────────────

/** @param {SqlSchemaHints} hints */
const tables = (hints) => hints?.tables ?? []

/** Columns (fields, properties) known for one table, label or index. @param {SqlSchemaHints} hints @param {string} name */
function fieldsOf(hints, name) {
  const lower = name.toLowerCase()
  for (const [k, cols] of Object.entries(hints?.columnsByTable ?? {})) {
    const kl = k.toLowerCase()
    if (kl === lower || kl.endsWith(`.${lower}`)) return cols.map((c) => c.name)
  }
  return []
}

/** Every known column of every table, deduplicated. @param {SqlSchemaHints} hints */
function allFields(hints) {
  return [...new Set(Object.values(hints?.columnsByTable ?? {}).flat().map((c) => c.name))]
}

/**
 * Options whose label starts with the token (case-insensitive), in list order.
 * @param {string} token @param {Array<[string[], string, string?]>} groups [labels, type, detail]
 * @returns {DslOption[]}
 */
function pick(token, groups) {
  const t = token.toLowerCase()
  const seen = new Set()
  /** @type {DslOption[]} */
  const out = []
  for (const [labels, type, detail] of groups) {
    for (const label of labels) {
      if (seen.has(label) || !label.toLowerCase().startsWith(t) || label === token) continue
      seen.add(label)
      out.push(detail ? { label, type, detail } : { label, type })
    }
  }
  return out
}

/** @param {string} token @param {DslOption[]} options @returns {DslAnswer} */
const answer = (token, options) => (options.length ? { token, options } : null)

/** True when the caret sits inside an unclosed `{` or `[`, outside a string. @param {string} text */
function insideJson(text) {
  let depth = 0
  let str = false
  let esc = false
  for (const c of text) {
    if (str) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') str = false
      continue
    }
    if (c === '"') str = true
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') depth = Math.max(0, depth - 1)
  }
  return depth > 0
}

// ── Engines ─────────────────────────────────────────────────────────────────

/** @param {string} text @param {SqlSchemaHints} hints @returns {DslAnswer} */
function cypher(text, hints) {
  // `(n:Pe` or `-[:KNO` → labels (relationship types aren't in the hints).
  const label = /:([A-Za-z_]\w*)?$/.exec(text)
  if (label && /[([][\w\s]*:[\w]*$/.test(text)) {
    const token = label[1] ?? ''
    return answer(token, pick(token, [[tables(hints), 'table', 'label']]))
  }
  // `n.na` → properties of n's label when the pattern bound one, else all known.
  const prop = /\b([A-Za-z_]\w*)\.(\w*)$/.exec(text)
  if (prop && prop[1] !== 'db') {
    const bound = new RegExp(`\\(\\s*${prop[1]}\\s*:\\s*([A-Za-z_]\\w*)`).exec(text)
    const fields = bound ? fieldsOf(hints, bound[1]) : []
    return answer(prop[2], pick(prop[2], [[fields.length ? fields : allFields(hints), 'column']]))
  }
  const token = /[\w.]*$/.exec(text)?.[0] ?? ''
  if (!token) return null
  return answer(token, pick(token, [
    [CYPHER_KEYWORDS, 'keyword'],
    [CYPHER_FUNCTIONS.map((f) => (f.startsWith('db.') ? `${f}()` : `${f}(`)), 'function'],
  ]))
}

/** @param {string} text @param {SqlSchemaHints} hints @returns {DslAnswer} */
function elastic(text, hints) {
  if (ES_SQL_START.test(text)) return { sql: true }
  const lines = text.split('\n')
  const first = lines[0]
  // Dev Tools style: `GET index/_search` then a JSON body.
  const req = /^\s*(GET|POST|PUT|DELETE|HEAD)\s+\/?(\S*)$/i.exec(first)
  if (lines.length === 1 && req) {
    const path = req[2]
    const slash = path.lastIndexOf('/')
    if (slash < 0) return answer(path, pick(path, [[tables(hints), 'table', 'index'], [ES_ROOT_PATHS, 'keyword']]))
    const token = path.slice(slash + 1)
    return answer(token, pick(token, [[ES_INDEX_PATHS, 'keyword']]))
  }
  // Shell style: `logs.se` → search(, get(, count(
  const call = lines.length === 1 ? /^\s*([\w.*-]+)\.(\w*)$/.exec(first) : null
  if (call) return answer(call[2], pick(call[2], [[ES_SHELL_METHODS, 'function']]))
  if (insideJson(text)) {
    const key = /"([\w.]*)$/.exec(text) ?? /[{,]\s*([\w.]*)$/.exec(text)
    if (!key) return null
    const index = /^\s*(?:(?:GET|POST)\s+\/?([\w.*-]+)|([\w.*-]+)\.\w+\()/i.exec(first)
    const name = index ? (index[1] ?? index[2]) : null
    const fields = name ? fieldsOf(hints, name) : []
    return answer(key[1], pick(key[1], [[ES_DSL_KEYS, 'keyword'], [fields, 'column']]))
  }
  if (lines.length === 1) {
    const token = /^\s*([\w.*-]*)$/.exec(first)?.[1]
    if (token === undefined) return null
    return answer(token, pick(token, [[HTTP_METHODS, 'keyword'], [tables(hints), 'table', 'index'], [['SELECT'], 'keyword', 'SQL']]))
  }
  return null
}

/** @param {string} text @param {SqlSchemaHints} hints @returns {DslAnswer} */
function couch(text, hints) {
  const call = /^\s*([\w$-]+)\.(\w*)$/.exec(text)
  if (call) return answer(call[2], pick(call[2], [[COUCH_METHODS, 'function']]))
  if (insideJson(text)) {
    const op = /"?(\$\w*)$/.exec(text)
    if (op) return answer(op[1], pick(op[1], [[MANGO_OPERATORS, 'keyword']]))
    const key = /"([\w.]*)$/.exec(text) ?? /[{,]\s*([\w.]*)$/.exec(text)
    if (!key) return null
    const db = /^\s*([\w$-]+)\.find\(/.exec(text)?.[1]
    // The second argument is the options object.
    const options = /\}\s*,\s*\{[^}]*$/.test(text) ? COUCH_OPTIONS : []
    return answer(key[1], pick(key[1], [[options, 'keyword'], [db ? fieldsOf(hints, db) : [], 'column']]))
  }
  const token = /^\s*([\w$-]*)$/.exec(text)?.[1]
  return token === undefined ? null : answer(token, pick(token, [[tables(hints), 'table', 'database']]))
}

/** @param {string} text @param {SqlSchemaHints} hints @returns {DslAnswer} */
function firestore(text, hints) {
  const coll = /^\s*"?([\w/-]+?)"?\s*\./.exec(text)?.[1]
  const method = /\.(\w*)$/.exec(text)
  if (method && !/\(\s*"[^"]*$/.test(text)) return answer(method[1], pick(method[1], [[FIRESTORE_METHODS, 'function']]))
  // Inside a string argument: field names first, operators in where()'s second slot.
  const str = /\.(where|orderBy)\(([^)]*?)"([^"]*)$/.exec(text)
  if (str) {
    const token = str[3]
    const second = str[1] === 'where' && /^\s*"[^"]*"\s*,\s*$/.test(str[2])
    const fields = coll ? fieldsOf(hints, coll.split('/').pop() ?? coll) : []
    return answer(token, second
      ? pick(token, [[FIRESTORE_OPERATORS, 'keyword']])
      : pick(token, [[fields, 'column'], ...(str[1] === 'orderBy' && str[2].includes(',') ? [/** @type {[string[], string]} */ ([['asc', 'desc'], 'keyword'])] : [])]))
  }
  const token = /^\s*([\w/-]*)$/.exec(text)?.[1]
  return token === undefined ? null : answer(token, pick(token, [[tables(hints), 'table', 'collection']]))
}

/** @param {string} text @param {SqlSchemaHints} hints @returns {DslAnswer} */
function influx(text, hints) {
  const flux = /\|>|^\s*(from|import|buckets)\s*\(|^\s*import\b/.test(text)
  if (!flux) return /^\s*influxql:/i.test(text) || /\S/.test(text) ? { sql: true } : null
  const field = /r\._(?:field|measurement)\s*==\s*"([\w-]*)$/.exec(text)
  if (field) return answer(field[1], pick(field[1], [[/_measurement/.test(text.slice(-40)) ? tables(hints) : allFields(hints), 'column']]))
  const token = /[\w]*$/.exec(text)?.[0] ?? ''
  if (!token) return null
  return answer(token, pick(token, [[FLUX_FUNCTIONS.map((f) => (f === 'import' ? f : `${f}(`)), 'function'], [FLUX_PARAMS, 'keyword']]))
}

/** Engines this module completes. */
export const DSL_ENGINES = new Set(['neo4j', 'elasticsearch', 'opensearch', 'couchdb', 'firestore', 'influxdb'])

/**
 * @param {string} dialect
 * @param {string} text the statement up to the caret
 * @param {SqlSchemaHints} hints
 * @returns {DslAnswer}
 */
export function dslSuggest(dialect, text, hints) {
  switch (dialect) {
    case 'neo4j': return cypher(text, hints)
    case 'elasticsearch': case 'opensearch': return elastic(text, hints)
    case 'couchdb': return couch(text, hints)
    case 'firestore': return firestore(text, hints)
    case 'influxdb': return influx(text, hints)
    default: return null
  }
}
