/** The database for agents: files they can read, and a server they can ask (MCP). */
import { code, ddl, describe, facts, inOrder, many, markdown, nameOf, needed, pointing, tidy, type Link } from './markdown.ts'
import type { FilterOp, Index, Info, RowsResult, SchemaTable } from './protocol.ts'

/** One of the studio's own calls, as whoever is asking. */
export type Call = (name: string, body?: unknown) => Promise<any>
interface Known {
  info: Info
  tables: SchemaTable[]
  /** What is written out and linked to. */
  name: (schema: string, name: string) => string
}

async function known(call: Call): Promise<Known> {
  const [info, { tables }] = await Promise.all([call('info'), call('schema')]) as [Info, { tables: SchemaTable[] }]
  // MySQL calls the database a schema.
  return { info, tables: inOrder(tables), name: (s, n) => nameOf(s === info.database ? '' : s, n) }
}

const line = (s: string) => s.replace(/\s+/g, ' ').trim()
const short = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 3).trimEnd()}...` : s)
/** The first paragraph, in one line. */
const first = (s: string) => short(line(s.trim().split(/\n\s*\n/)[0]!), 200)

/** The table somebody means: `orders`, `billing.invoices`, in quotes or in other letters. */
function find({ tables, name }: Known, asked: unknown): SchemaTable {
  const want = String(asked ?? '').replace(/["`[\]]/g, '').trim()
  const low = want.toLowerCase()
  for (const same of [
    (t: SchemaTable) => `${t.schema}.${t.name}` === want, (t: SchemaTable) => name(t.schema, t.name) === want, (t: SchemaTable) => t.name === want,
    (t: SchemaTable) => t.name.toLowerCase() === low || `${t.schema}.${t.name}`.toLowerCase() === low,
  ]) {
    const all = tables.filter(same)
    if (all.length === 1) return all[0]!
    if (all.length) throw new Error(`There is more than one ${want}: ${all.map((t) => `${t.schema}.${t.name}`).join(', ')}.`)
  }
  const like = low ? tables.filter((t) => { const n = t.name.toLowerCase(); return n.includes(low.split('.').at(-1)!) || low.includes(n) }).slice(0, 5) : []
  throw new Error(`There is no table called ${want || '(nothing)'}.${like.length ? ` Is it ${like.map((t) => name(t.schema, t.name)).join(' or ')}?` : ''}`)
}

// Files

const TEXT = 'text/markdown; charset=utf-8'
export const FILES = /\/(llms\.txt|reference\.(?:md|json)|schema\.sql|tables\/(.+)\.(?:md|json))$/

/** One of the files, or null when there is none of that name. */
export async function file(path: string, call: Call, mcp: string[]): Promise<{ text: string; type: string } | null> {
  const [, which, table] = FILES.exec(path)!
  const [k, { indexes }] = await Promise.all([known(call), call('indexes')]) as [Known, { indexes: Record<string, Index[]> }]
  const { info, tables, name } = k
  const into = pointing(tables)
  const id = (t: SchemaTable) => `${t.schema}.${t.name}`
  const plain = (t: SchemaTable) => json(k, t, indexes[id(t)] ?? [], into.get(id(t)) ?? [])
  const asJson = (v: unknown) => ({ text: `${JSON.stringify(v, null, 2)}\n`, type: 'application/json; charset=utf-8' })
  if (which === 'reference.md') return { text: markdown(info, tables, indexes), type: TEXT }
  if (which === 'reference.json') return asJson({ name: info.name || info.database, about: info.about, engine: info.engine, version: info.version, database: info.database, tables: tables.map(plain) })
  if (which === 'schema.sql') return { text: sql(k, indexes), type: 'text/plain; charset=utf-8' }
  if (which === 'llms.txt') return { text: index(k, mcp), type: TEXT }
  let t
  try {
    t = find(k, decodeURIComponent(table!))
  } catch {
    return null
  }
  if (path.endsWith('.json')) return asJson(plain(t))
  const page = [
    `# ${name(t.schema, t.name)}`, `A ${t.kind} in ${info.name || info.database} (${info.version || info.engine}). [All tables](../llms.txt).`,
    ...describe(t, indexes[id(t)] ?? [], into.get(id(t)) ?? [], name, (n) => `${encodeURIComponent(n)}.md`),
  ]
  return { text: `${page.join('\n\n')}\n`, type: TEXT }
}

/** The way in, as https://llmstxt.org has it. */
function index({ info, tables, name }: Known, mcp: string[]): string {
  const list = (kind: string) => tables.filter((t) => t.kind === kind).map((t) => `- [${name(t.schema, t.name)}](tables/${encodeURIComponent(name(t.schema, t.name))}.md): ${t.comment ? first(t.comment) : `${short(t.columns.map((c) => c.name).join(', '), 120)}`}`)
  const views = list('view')
  return `${[
    `# ${info.name || info.database}`, `> The structure of a database: ${facts(info, tables)}.`,
    // Only the lists may have headings.
    ...(info.about ? [info.about.trim().replace(/^#+ +(.+)$/gm, '**$1**')] : []),
    'Each table has a page with its columns, what they are for, and what it is linked to.',
    '## Tables', list('table').join('\n') || 'None yet.', ...(views.length ? ['## Views', views.join('\n')] : []),
    '## All of it at once', ['- [reference.md](reference.md): every table in one page', '- [reference.json](reference.json): the same as JSON, with types, keys, links and indexes', '- [schema.sql](schema.sql): the same as `CREATE TABLE` statements'].join('\n'),
    '## Ask it', `- [mcp](mcp): an MCP server over Streamable HTTP, with ${mcp.map(code).join(', ')}. It signs in the way this file does.`,
  ].join('\n\n')}\n`
}

function json({ name }: Known, t: SchemaTable, indexes: Index[], into: Link[]) {
  return {
    name: name(t.schema, t.name), schema: t.schema, kind: t.kind, description: t.comment, rows: t.rows ?? undefined,
    primaryKey: t.columns.filter((c) => c.primaryKey).map((c) => c.name),
    columns: t.columns.map((c) => ({
      name: c.name, type: tidy(c.type), nullable: c.nullable, required: t.kind === 'table' && needed(c, t), default: c.default ?? undefined, generated: c.generated || undefined, values: c.options, description: c.comment,
    })),
    references: t.foreignKeys.map((f) => ({ columns: f.columns, table: name(f.refSchema || t.schema, f.refTable), to: f.refColumns })),
    referencedBy: into.map((l) => ({ table: name(l.from.schema, l.from.name), columns: l.columns, to: l.to })),
    indexes: indexes.filter((i) => !i.primary).map((i) => ({ name: i.name, columns: i.columns, unique: i.unique })),
  }
}

function sql({ info, tables, name }: Known, indexes: Record<string, Index[]>): string {
  const q = info.engine === 'mysql' ? '`' : '"'
  const ident = (s: string) => (/^[a-z_][a-z0-9_]*$/.test(s) ? s : q + s.replaceAll(q, q + q) + q)
  const ref = (schema: string, n: string) => (name(schema, n) === n ? ident(n) : `${ident(schema)}.${ident(n)}`)
  return `-- ${info.name || info.database}, ${facts(info, tables)}\n-- An outline to read, not a migration: checks, triggers and options are not in it.\n\n${tables.map((t) => {
    if (t.kind === 'view') return `-- View ${ref(t.schema, t.name)} (${t.columns.map((c) => `${c.name} ${tidy(c.type)}`).join(', ')})${t.comment ? `. ${line(t.comment)}` : ''}`
    const own = (indexes[`${t.schema}.${t.name}`] ?? []).filter((i) => !i.primary)
    // An index can be on an expression, which goes in as it is.
    return [ddl(t, ident, ref, true), ...own.map((i) => `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${ident(i.name)} ON ${ref(t.schema, t.name)} (${i.columns.map((c) => (t.columns.some((x) => x.name === c) ? ident(c) : c)).join(', ')});`)].join('\n')
  }).join('\n\n')}\n`
}

// MCP: https://modelcontextprotocol.io/specification/2026-07-28

const NOW = '2026-07-28'
/** Before 2026 a client said hello first (`initialize`). These still do. */
const BEFORE = ['2025-11-25', '2025-06-18', '2025-03-26']
/** Letters in one answer, so that one wide table doesn't fill what the agent can keep in mind. */
const MAX = 24_000
const ROWS = 100
const OPS: FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'notContains', 'startsWith', 'endsWith', 'in', 'null', 'notNull']

/** What may be asked for here. */
export const toolsFor = (o: { rows: boolean; sql: boolean }): string[] => ['list_tables', 'describe_tables', ...(o.rows ? ['read_rows', 'count_rows'] : []), ...(o.sql ? ['query'] : [])]

const TABLE = { type: 'string', description: 'The name of a table, such as `orders` or `billing.invoices`' }
const FILTERS = { type: 'array', description: 'All of them have to be true', items: { type: 'object', properties: { column: { type: 'string' }, op: { type: 'string', enum: OPS }, value: { description: 'Left out for `null` and `notNull`. A list for `in`.' } }, required: ['column', 'op'], additionalProperties: false } }
const TOOLS: Record<string, { title: string; description: string; properties?: object; required?: string[] }> = {
  list_tables: {
    title: 'List tables', description: 'The tables and views of the database, with what each is for and what it points at. Give `search` to find the ones about something: it looks at names, columns, descriptions and the values of enums.',
    properties: { search: { type: 'string', description: 'One or more words, such as `refund` or `customer email`' } },
  },
  describe_tables: {
    title: 'Describe tables', description: 'Everything about one or more tables: columns, types, keys, defaults, allowed values, descriptions, indexes, and links in both directions. Ask for all the tables of a query at once.',
    properties: { tables: { type: 'array', items: TABLE, minItems: 1, maxItems: 20 } }, required: ['tables'],
  },
  read_rows: {
    title: 'Read rows', description: `Rows of one table as JSON, 20 unless \`limit\` says otherwise, ${ROWS} at most.`,
    properties: {
      table: TABLE, columns: { type: 'array', items: { type: 'string' }, description: 'Only these. All of them when left out.' }, filters: FILTERS,
      sort: { type: 'array', items: { type: 'object', properties: { column: { type: 'string' }, dir: { type: 'string', enum: ['asc', 'desc'] } }, required: ['column', 'dir'], additionalProperties: false } },
      limit: { type: 'integer', minimum: 1, maximum: ROWS }, offset: { type: 'integer', minimum: 0 },
    }, required: ['table'],
  },
  count_rows: { title: 'Count rows', description: 'How many rows a table has, or how many match.', properties: { table: TABLE, filters: FILTERS }, required: ['table'] },
  query: { title: 'Run a query', description: `Runs one SQL statement that reads and gives up to ${ROWS} rows as JSON. Nothing can be written.`, properties: { sql: { type: 'string', description: 'One statement: SELECT, WITH, EXPLAIN or SHOW' } }, required: ['sql'] },
}
const listed = (names: string[]) => names.map((name) => {
  const { title, description, properties, required } = TOOLS[name]!
  return { name, title, description, inputSchema: { type: 'object', ...(properties ? { properties } : {}), ...(required ? { required } : {}), additionalProperties: false }, annotations: { title, readOnlyHint: true, openWorldHint: false } }
})

/** Rows as JSON, one to a line, and as many as fit. */
function rowsText(columns: string[], rows: unknown[][], end: boolean, only?: unknown): string {
  const want = Array.isArray(only) && only.length ? only.map((c) => { const i = columns.indexOf(String(c)); if (i < 0) throw new Error(`There is no column called ${c}. There are ${columns.join(', ')}.`); return i }) : columns.map((_, i) => i)
  const out: string[] = []
  let size = 0
  for (const r of rows) {
    const s = JSON.stringify(Object.fromEntries(want.map((i) => [columns[i], r[i]])))
    if (out.length && (size += s.length) > MAX) break
    out.push(s)
  }
  const cut = out.length < rows.length
  return `[\n${out.join(',\n')}\n]\n${out.length} ${out.length === 1 ? 'row' : 'rows'}${cut ? `, as many as fit in one answer. Ask for fewer columns to see more.` : end ? '.' : '. There are more.'}`
}

async function use(tool: string, a: any, call: Call): Promise<string> {
  if (tool === 'query') {
    if (typeof a.sql !== 'string' || !a.sql.trim()) throw new Error('`sql` is empty.')
    const r = await call('query', { sql: a.sql, max: ROWS })
    return rowsText(r.columns, r.rows, !r.more)
  }
  const k = await known(call)
  const { tables, name } = k
  const ref = (t: SchemaTable) => name(t.schema, t.name)
  if (tool === 'list_tables') {
    const words = String(a.search ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    const has = (s: string | undefined, w: string) => !!s?.toLowerCase().includes(w)
    const inColumn = (c: SchemaTable['columns'][0], w: string) => has(c.name, w) || has(c.comment, w) || !!c.options?.some((o) => has(o, w))
    const found = tables.map((t) => {
      const cols = t.columns.filter((c) => words.some((w) => inColumn(c, w)))
      const all = words.every((w) => has(ref(t), w) || has(t.comment, w) || t.columns.some((c) => inColumn(c, w)))
      // Those named after it first.
      return { t, cols, all, score: words.filter((w) => has(t.name, w)).length }
    }).filter((x) => x.all)
    if (words.length) found.sort((x, y) => y.score - x.score)
    if (!found.length) return words.length ? `Nothing about ${words.join(' ')} in ${tables.length} tables and views. Try another word.` : 'There are no tables yet.'
    const lines = found.map(({ t, cols }) => {
      const to = [...new Set(t.foreignKeys.map((f) => name(f.refSchema || t.schema, f.refTable)))]
      const more = [t.kind === 'view' && 'view', t.rows != null && many(t.rows, 'row'), to.length && `points at ${to.join(', ')}`, cols.length && `columns ${cols.map((c) => c.name).join(', ')}`].filter(Boolean).join('; ')
      return `${ref(t)}${more && ` (${more})`}${t.comment ? `: ${first(t.comment)}` : ''}`
    })
    let size = 0
    const fit = lines.filter((l) => (size += l.length + 1) <= MAX)
    return `${fit.join('\n')}${fit.length < lines.length ? `\n${lines.length - fit.length} more. Use \`search\` to find the ones about something.` : ''}`
  }
  if (tool === 'describe_tables') {
    const asked: unknown[] = Array.isArray(a.tables) ? a.tables : typeof a.tables === 'string' ? [a.tables] : []
    if (!asked.length || asked.length > 20) throw new Error('`tables` is a list of 1 to 20 names.')
    const all = [...new Set(asked.map((x) => find(k, x)))]
    const { indexes } = (await call('indexes')) as { indexes: Record<string, Index[]> }
    const into = pointing(tables)
    return all.map((t) => [`## ${ref(t)}${t.kind === 'view' ? ' (view)' : ''}`, ...describe(t, indexes[`${t.schema}.${t.name}`] ?? [], into.get(`${t.schema}.${t.name}`) ?? [], name)].join('\n\n')).join('\n\n')
  }
  const t = find(k, a.table)
  const at = { schema: t.schema, table: t.name, filters: a.filters }
  if (tool === 'count_rows') {
    const r = await call('count', at)
    return `${r.estimated ? 'About ' : ''}${r.total}`
  }
  const limit = Math.min(ROWS, Math.max(1, Math.trunc(Number(a.limit)) || 20))
  // One more, to know whether there are more.
  const r: RowsResult = await call('rows', { ...at, sort: a.sort, offset: Math.max(0, Math.trunc(Number(a.offset)) || 0), limit: limit + 1 })
  return rowsText(r.columns, r.rows.slice(0, limit), r.rows.length <= limit, a.columns)
}

/** What to answer: a status, and a body unless there is nothing to say. */
export interface Answer { status: number; body?: unknown }
export interface Server { version: string; tools: string[]; call: Call }

/** One message to the MCP server. It keeps nothing between two of them, so any instance of the app can answer. */
export async function mcp(text: string, headers: Headers, o: Server): Promise<Answer> {
  let m: any
  try {
    m = JSON.parse(text)
  } catch {
    return { status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'The body is not JSON.' } } }
  }
  const wrong = (status: number, code: number, message: string, data?: unknown): Answer => ({ status, body: { jsonrpc: '2.0', id: m?.id ?? null, error: { code, message, ...(data ? { data } : {}) } } })
  if (!m || typeof m !== 'object' || Array.isArray(m) || m.jsonrpc !== '2.0') return wrong(400, -32600, 'Expected one JSON-RPC 2.0 message.')
  // A notification, or an answer to something nobody asked.
  if (m.id === undefined || typeof m.method !== 'string') return m.id !== undefined && !('result' in m) && !('error' in m) ? wrong(400, -32600, 'Expected a method.') : { status: 202 }

  const meta = m.params?._meta
  const asked = meta?.['io.modelcontextprotocol/protocolVersion']
  const header = headers.get('mcp-protocol-version')
  const modern = asked !== undefined || header === NOW || m.method === 'server/discover'
  const supported = [NOW, ...BEFORE]
  if (modern) {
    if (typeof asked !== 'string' || !meta['io.modelcontextprotocol/clientCapabilities']) return wrong(400, -32602, '`_meta` needs `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities`.')
    const named = m.method === 'tools/call' || m.method === 'prompts/get' ? m.params.name : m.method === 'resources/read' ? m.params.uri : undefined
    for (const [k, v] of [['MCP-Protocol-Version', asked], ['Mcp-Method', m.method], ...(named === undefined ? [] : [['Mcp-Name', named]])] as [string, unknown][]) if (plain(headers.get(k)) !== v) return wrong(400, -32020, `The header ${k} doesn't match the body.`)
    if (asked !== NOW) return wrong(400, -32022, 'That version is not supported.', { supported, requested: asked })
  } else if (m.method !== 'initialize' && header && !BEFORE.includes(header)) return wrong(400, -32022, 'That version is not supported.', { supported, requested: header })

  const serverInfo = { name: 'stroke-studio', version: o.version }
  const done = (result: object, keep = false): Answer => ({ status: 200, body: { jsonrpc: '2.0', id: m.id, result: modern ? { resultType: 'complete', ...result, ...(keep ? { ttlMs: 300_000, cacheScope: 'private' } : {}), _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } } : result } })
  const hello = async () => {
    const i: Info = await o.call('info')
    return { capabilities: { tools: {} }, instructions: `${i.name || i.database}: a database (${i.version || i.engine}) to read. ${o.tools.includes('query') ? 'Find tables with list_tables, look at them with describe_tables before writing SQL, then use query.' : o.tools.includes('read_rows') ? 'Find tables with list_tables and look at them with describe_tables. read_rows and count_rows read what is in them.' : 'Find tables with list_tables and look at them with describe_tables. What is in them can\'t be read here.'} Nothing can be written.${i.about ? `\n\n${short(i.about.trim(), 2000)}` : ''}` }
  }
  switch (m.method) {
    case 'server/discover': return done({ supportedVersions: supported, ...(await hello()) }, true)
    case 'tools/list': return done({ tools: listed(o.tools) }, true)
    case 'tools/call': {
      const { name, arguments: args = {} } = m.params ?? {}
      if (!o.tools.includes(name)) return wrong(modern ? 400 : 200, -32602, `Unknown tool: ${name}`)
      const say = (text: string, isError?: true) => done({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) })
      try {
        if (!args || typeof args !== 'object') throw new Error('`arguments` is not an object.')
        return say(await use(name, args, o.call))
      } catch (e: any) {
        // For the agent to read and try again.
        return say([e?.message || e?.code || String(e), e?.hint && `Hint: ${e.hint}`].filter(Boolean).join('\n'), true)
      }
    }
  }
  if (!modern && m.method === 'initialize') return done({ protocolVersion: BEFORE.includes(m.params?.protocolVersion) ? m.params.protocolVersion : BEFORE[0], serverInfo, ...(await hello()) })
  if (!modern && m.method === 'ping') return done({})
  return wrong(modern ? 404 : 200, -32601, `There is no method ${m.method}.`)
}

/** A header that couldn't be written in plain letters comes as `=?base64?...?=`. */
function plain(v: string | null): string | null {
  const b = v && /^=\?base64\?(.*)\?=$/.exec(v)
  if (!b) return v
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(b[1]!), (c) => c.charCodeAt(0)))
  } catch {
    return null
  }
}
