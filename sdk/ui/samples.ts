/** Code for a table: how to read and change it from a few clients, a row of it, and its types. */
import { ddl as outline, needed, tidy } from '../src/markdown.ts'
import type { Column, SchemaTable } from '../src/protocol.ts'
import { ident, tableRef, typed } from './export.ts'
import { info } from './state.ts'
import { isBool } from './text.ts'

export type Client = 'sql' | 'drizzle' | 'prisma' | 'kysely' | 'node' | 'python'
export const CLIENTS: [label: string, id: Client][] = [['SQL', 'sql'], ['Drizzle', 'drizzle'], ['Prisma', 'prisma'], ['Kysely', 'kysely'], ['Node.js', 'node'], ['Python', 'python']]
export type Op = 'read' | 'insert' | 'update' | 'delete'
export const LIMIT = 10

const engine = () => info.value?.engine ?? ''
/** The code for a client is only known for these. The others get SQL. */
export const clients = (): typeof CLIENTS => (/^(postgres|mysql|sqlite)$/.test(engine()) ? CLIENTS : CLIENTS.slice(0, 1))

type Value = string | number | boolean | null | Value[] | { [k: string]: Value }
/** A value that could be in the column. */
export function sample(c: Column, n = 1): Value {
  const t = tidy(c.type)
  const name = c.name.toLowerCase()
  if (c.options?.length) return c.options[0]!
  if (/\[\]$/.test(t)) return []
  if (isBool(c)) return true
  if (/json/.test(t)) return {}
  if (/^uuid/.test(t)) return '0190a6e2-7c1b-7d3e-9f10-2b8c4d5e6f70'
  if (/^(timestamp|datetime)/.test(t)) return engine() === 'postgres' ? '2026-01-15T09:30:00Z' : '2026-01-15 09:30:00'
  if (/^date/.test(t)) return '2026-01-15'
  if (/^time/.test(t)) return '09:30:00'
  if (/int|serial/.test(t)) return /year/.test(name) ? 2026 : /quant|qty|count/.test(name) ? 2 : /rating|stars/.test(name) ? 5 : n
  if (/num|dec|float|real|double|money/.test(t)) return 19.9
  if (/bytea|blob|binary/.test(t)) return '\\x00'
  if (/inet/.test(t)) return '203.0.113.7'
  if (/mail/.test(name)) return 'ada@example.com'
  if (/url|link|website/.test(name)) return 'https://example.com'
  if (/phone/.test(name)) return '+1 555 0100'
  if (/country/.test(name)) return 'NP'
  if (/currency/.test(name)) return 'USD'
  if (/(^|_)(first_?name)$/.test(name)) return 'Ada'
  if (/(^|_)(last_?name|surname)$/.test(name)) return 'Lovelace'
  if (/name$/.test(name)) return 'Ada Lovelace'
  if (/slug/.test(name)) return 'an-example'
  return 'text'
}

const camel = (s: string) => s.replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ?? '').toUpperCase()).replace(/^[A-Z]/, (c) => c.toLowerCase())
const pascal = (s: string) => camel(s).replace(/^./, (c) => c.toUpperCase()).replace(/^(\d)/, '_$1')
const key = (s: string) => (/^[A-Za-z_$][\w$]*$/.test(s) ? s : `'${s.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`)
const js = (v: Value): string => (typeof v === 'string' ? `'${v.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'` : typeof v === 'object' && v ? JSON.stringify(v) : String(v))
/** Drizzle and Prisma take a moment as a Date. */
const dated = (v: Value) => (typeof v === 'string' && /^\d{4}-\d\d-\d\d[T ]\d/.test(v) ? `new Date('${v.replace(/ (.*)/, 'T$1Z')}')` : js(v))
const object = (o: [string, Value][], pad = '', put = js) => (o.length === 1 ? `{ ${key(o[0]![0])}: ${put(o[0]![1])} }` : `{\n${o.map(([k, v]) => `${pad}  ${key(k)}: ${put(v)},\n`).join('')}${pad}}`)
const sqlValue = (v: Value) => (typeof v === 'number' ? String(v) : typeof v === 'boolean' ? (engine() === 'postgres' ? String(v) : String(Number(v))) : v && typeof v === 'object' ? "'{}'" : v === null ? 'null' : `'${v.replaceAll("'", "''")}'`)
/** How a script passes it: JSON as text. */
const plain = (v: Value) => (v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v)
const py = (v: Value) => (v === null ? 'None' : v === true ? 'True' : v === false ? 'False' : JSON.stringify(v))

/** What a new row needs, or its first columns when it needs nothing. */
function given(t: SchemaTable): Column[] {
  const own = t.columns.filter((c) => !c.generated && !(c.primaryKey && !needed(c, t)))
  const must = own.filter((c) => needed(c, t))
  return must.length ? must : own.slice(0, 2)
}
const keyOf = (t: SchemaTable) => t.columns.filter((c) => c.primaryKey)
/** The column an update changes: one that says what state the row is in, else the first that isn't the key. */
const changed = (t: SchemaTable) => {
  const own = t.columns.filter((c) => !c.primaryKey && !c.generated && !t.foreignKeys.some((f) => f.columns.includes(c.name)))
  return own.find((c) => c.options) ?? own.find((c) => /status|state|name|title/.test(c.name)) ?? own[0]
}

export const ops = (t: SchemaTable): Op[] => (t.kind === 'view' ? ['read'] : !keyOf(t).length || !changed(t) ? ['read', 'insert'] : ['read', 'insert', 'update', 'delete'])

export function code(client: Client, op: Op, t: SchemaTable): string {
  const e = engine()
  const table = typed(t.schema, t.name)
  const col = (s: string) => typed('', s)
  const where = keyOf(t).map((c): [string, Value] => [c.name, sample(c)])
  const put = given(t).map((c): [string, Value] => [c.name, sample(c)])
  const to = changed(t)
  const set: [string, Value][] = to ? [[to.name, to.options?.[1] ?? sample(to)]] : []
  const script = client === 'node' || client === 'python'

  /** The statement, with the values in it or left for the driver to fill in. */
  const params: Value[] = []
  const mark = (v: Value) => {
    if (!script) return sqlValue(v)
    params.push(plain(v))
    return client === 'python' ? (e === 'sqlite' ? '?' : '%s') : e === 'postgres' ? `$${params.length}` : '?'
  }
  const back = e !== 'mysql' && op === 'insert' ? '\nreturning *' : ''
  const match = (glue: string) => where.map(([k, v]) => `${col(k)} = ${mark(v)}`).join(glue)
  const sql = () => op === 'read' ? `select *\nfrom ${table}\nlimit ${LIMIT}`
    : op === 'insert' ? `insert into ${table} (${put.map(([k]) => col(k)).join(', ')})\nvalues (${put.map(([, v]) => mark(v)).join(', ')})${back}`
    : op === 'update' ? `update ${table}\nset ${set.map(([k, v]) => `${col(k)} = ${mark(v)}`).join(', ')}\nwhere ${match(' and ')}`
    : `delete from ${table}\nwhere ${match(' and ')}`
  if (client === 'sql') return `${sql()};`

  if (script) {
    const s = sql()
    const lines = s.split('\n').map((l) => `  ${l}`).join('\n')
    const text = client === 'node' ? lines.replace(/[\\`]|\$\{/g, '\\$&') : lines
    // A name in SQL can end in quotes of its own.
    const quotes = lines.includes('"""') ? "'''" : '"""'
    if (client === 'python') {
      const run = `${e === 'sqlite' ? 'db' : 'cur'}.execute(${quotes}\n${text}\n${quotes}${params.length ? `, (${params.map(py).join(', ')}${params.length === 1 ? ',' : ''})` : ''})`
      const read = op === 'read' ? 'rows = ' : back ? 'row = ' : ''
      const fetch = op === 'read' ? 'fetchall()' : 'fetchone()'
      return `${!read ? run : e === 'sqlite' ? `${read}${run}.${fetch}` : `${run}\n${read}cur.${fetch}`}${op === 'read' ? '' : '\ndb.commit()'}`
    }
    const args = params.map(js)
    if (e === 'sqlite') return `const ${op === 'read' ? 'rows' : back ? 'row' : 'done'} = db.prepare(\`\n${text}\n\`).${op === 'read' ? 'all' : back ? 'get' : 'run'}(${args.join(', ')})`
    return `const ${e === 'mysql' ? (op === 'read' ? '[rows]' : '[done]') : op === 'read' || back ? '{ rows }' : '{ rowCount }'} = await pool.query(\`\n${text}\n\`${args.length ? `, [${args.join(', ')}]` : ''})`
  }

  if (client === 'drizzle') {
    const n = camel(t.name)
    // What is exact is a text there, so nothing is rounded on the way.
    const exact = (k: string) => e !== 'sqlite' && /^(num|dec)/.test(tidy(t.columns.find((c) => c.name === k)!.type))
    const names = (o: [string, Value][]) => o.map(([k, v]): [string, Value] => [camel(k), exact(k) ? String(v) : v])
    const eq = where.map(([k, v]) => `eq(${n}.${camel(k)}, ${js(v)})`)
    const on = `\n  .where(${eq.length > 1 ? `and(${eq.join(', ')})` : eq[0]})`
    if (op === 'read') return `const rows = await db\n  .select()\n  .from(${n})\n  .limit(${LIMIT})`
    if (op === 'insert') return `${back ? 'const [row] = ' : ''}await db\n  .insert(${n})\n  .values(${object(names(put), '  ', dated)})${back ? '\n  .returning()' : ''}`
    if (op === 'update') return `await db\n  .update(${n})\n  .set(${object(names(set), '  ', dated)})${on}`
    return `await db\n  .delete(${n})${on}`
  }
  if (client === 'prisma') {
    // `prisma db pull` gives what isn't a name in JavaScript one that is.
    const word = (x: string) => x.replace(/\W/g, '_')
    const [on1, put1, set1] = [where, put, set].map((o) => o.map(([k, v]): [string, Value] => [word(k), v])) as [[string, Value][], [string, Value][], [string, Value][]]
    const n = `prisma.${word(t.name.replace(/^[A-Z]/, (c) => c.toLowerCase()))}`
    // Prisma names a key of several columns after all of them.
    const on = on1.length > 1 ? `{\n    ${on1.map(([k]) => k).join('_')}: ${object(on1, '    ', dated)},\n  }` : object(on1, '', dated)
    if (op === 'read') return `const rows = await ${n}.findMany({\n  take: ${LIMIT},\n})`
    if (op === 'insert') return `const row = await ${n}.create({\n  data: ${object(put1, '  ', dated)},\n})`
    if (op === 'update') return `await ${n}.update({\n  where: ${on},\n  data: ${object(set1, '  ', dated)},\n})`
    return `await ${n}.delete({\n  where: ${on},\n})`
  }
  const n = js(/^(public|main|)$/.test(t.schema) || t.schema === info.value?.database ? t.name : `${t.schema}.${t.name}`)
  const on = where.map(([k, v]) => `\n  .where(${js(k)}, '=', ${js(v)})`).join('')
  if (op === 'read') return `const rows = await db\n  .selectFrom(${n})\n  .selectAll()\n  .limit(${LIMIT})\n  .execute()`
  if (op === 'insert') return `${back ? 'const row = ' : ''}await db\n  .insertInto(${n})\n  .values(${object(put, '  ')})${back ? '\n  .returningAll()\n  .executeTakeFirstOrThrow()' : '\n  .execute()'}`
  if (op === 'update') return `await db\n  .updateTable(${n})\n  .set(${object(set, '  ')})${on}\n  .execute()`
  return `await db\n  .deleteFrom(${n})${on}\n  .execute()`
}

/** How each client is given the connection. */
export function connect(client: Client): string {
  const e = engine()
  const i = info.value
  const url = 'process.env.DATABASE_URL'
  const file = i?.database && /\.\w+$/.test(i.database) ? i.database.split('/').pop()! : 'app.db'
  if (client === 'sql') return e === 'postgres' ? 'psql "$DATABASE_URL"' : e === 'mysql' ? `mysql -h "$DB_HOST" -u "$DB_USER" -p ${i?.database ?? ''}`.trim() : `sqlite3 ${file}`
  const pool = e === 'postgres' ? `import pg from 'pg'\n\nconst pool = new pg.Pool({\n  connectionString: ${url},\n})` : e === 'mysql' ? `import mysql from 'mysql2/promise'\n\nconst pool = mysql.createPool(${url})` : `import Database from 'better-sqlite3'\n\nconst db = new Database('${file}')`
  if (client === 'node') return pool
  if (client === 'python') return e === 'postgres' ? 'import os\nimport psycopg\n\ndb = psycopg.connect(os.environ["DATABASE_URL"])\ncur = db.cursor()' : e === 'mysql' ? `import os\nimport pymysql\n\ndb = pymysql.connect(\n    host=os.environ["DB_HOST"],\n    user=os.environ["DB_USER"],\n    password=os.environ["DB_PASSWORD"],\n    database="${i?.database ?? ''}",\n)\ncur = db.cursor()` : `import sqlite3\n\ndb = sqlite3.connect("${file}")`
  if (client === 'prisma') return `import { PrismaClient } from '@prisma/client'\n\n// The models: npx prisma db pull\nconst prisma = new PrismaClient()`
  if (client === 'drizzle') return e === 'sqlite' ? `import { drizzle } from 'drizzle-orm/better-sqlite3'\n\n// The tables: npx drizzle-kit pull\nconst db = drizzle('${file}')` : `import { drizzle } from 'drizzle-orm/${e === 'mysql' ? 'mysql2' : 'node-postgres'}'\n\n// The tables: npx drizzle-kit pull\nconst db = drizzle(${url}!)`
  const kysely = (more: string, dialect: string, given: string) => `${more}\nimport { Kysely, ${dialect} } from 'kysely'\n\nconst db = new Kysely<DB>({\n  dialect: new ${dialect}({\n    ${given},\n  }),\n})`
  // For MySQL it takes the package's callbacks, not its promises.
  return e === 'postgres' ? kysely("import pg from 'pg'", 'PostgresDialect', `pool: new pg.Pool({ connectionString: ${url} })`) : e === 'mysql' ? kysely("import { createPool } from 'mysql2'", 'MysqlDialect', `pool: createPool(${url}!)`) : kysely("import Database from 'better-sqlite3'", 'SqliteDialect', `database: new Database('${file}')`)
}

export type Agent = 'claude' | 'codex' | 'cursor' | 'code' | 'curl'
export const AGENTS: [label: string, id: Agent][] = [['Claude Code', 'claude'], ['Codex', 'codex'], ['Cursor', 'cursor'], ['VS Code', 'code'], ['curl', 'curl']]
/** How an agent is given the MCP server at `base`. `token`: the name of the variable the password is in, when there is one. */
export function agent(a: Agent, base: string, name: string, token: string): string {
  const url = `${base}mcp`
  const put = (v: unknown) => JSON.stringify(v, null, 2)
  const entry = (v: string, type?: string) => ({ [name]: { type, url, headers: token ? { Authorization: `Bearer ${v}` } : undefined } })
  if (a === 'claude') return `claude mcp add --transport http ${name} \\\n  ${url}${token && ` \\\n  --header "Authorization: Bearer $${token}"`}`
  if (a === 'codex') return `codex mcp add ${name} \\\n  --url ${url}${token && ` \\\n  --bearer-token-env-var ${token}`}`
  if (a === 'cursor') return `// .cursor/mcp.json\n${put({ mcpServers: entry(token) })}`
  if (a === 'code') return `// .vscode/mcp.json\n${put({ ...(token ? { inputs: [{ type: 'promptString', id: 'token', description: token, password: true }] } : {}), servers: entry('${input:token}', 'http') })}`
  return `curl ${token && `-H "Authorization: Bearer $${token}" \\\n  `}${base}llms.txt`
}

/** A row of the table as JSON, made up from its types. */
export const example = (t: SchemaTable): string => JSON.stringify(Object.fromEntries(t.columns.map((c) => [c.name, sample(c)])), null, 2)

/** What a driver gives back for the type: `pg` keeps what doesn't fit a number as text. */
function tsType(c: Column): string {
  const t = tidy(c.type)
  const e = engine()
  if (c.options) return c.options.map(js).join(' | ')
  if (/\[\]$/.test(t)) return `${tsType({ ...c, type: t.slice(0, -2) })}[]`
  if (isBool(c)) return e === 'postgres' ? 'boolean' : 'number'
  if (/json/.test(t)) return e === 'sqlite' ? 'string' : 'unknown'
  if (/^(timestamp|datetime|date)/.test(t)) return e === 'sqlite' ? 'string' : 'Date'
  if (/bytea|blob|binary/.test(t)) return e === 'sqlite' ? 'Uint8Array' : 'Buffer'
  if (/^interval/.test(t)) return 'unknown'
  if (/num|dec|money/.test(t) || (e === 'postgres' && /^(bigint|int8|bigserial)/.test(t))) return e === 'sqlite' ? 'number' : 'string'
  if (/int|serial|float|real|double/.test(t)) return 'number'
  return 'string'
}
export const typescript = (t: SchemaTable): string => `export interface ${pascal(t.name)} {\n${t.columns.map((c) => `${c.comment ? `  /** ${c.comment.replace(/\s+/g, ' ').replaceAll('*/', '* /')} */\n` : ''}  ${key(c.name)}: ${tsType(c)}${c.nullable && !c.primaryKey ? ' | null' : ''}\n`).join('')}}`

export const ddl = (t: SchemaTable): string => outline(t, ident, tableRef)

const WORDS = new Set('import from const await new export interface class return async let var select insert into update delete set where values limit returning and or not null create table primary key foreign references default true false None True False unique'.split(' '))
const PART = /((?<!:)\/\/[^\n]*|\/\*\*?[\s\S]*?\*\/|--(?!\w)[^\n]*)|("""|`|'(?:[^'\\\n]|\\.|'')*'|"(?:[^"\\\n]|\\.)*")|(\b\d+(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)/g
/** The code in coloured pieces. Code inside a text of several lines is coloured as well. */
export function pieces(text: string, names = false): [text: string, cls: string][] {
  const out: [string, string][] = []
  let at = 0
  for (const m of text.matchAll(PART)) {
    if (m.index > at) out.push([text.slice(at, m.index), ''])
    const w = m[0]
    at = m.index + w.length
    const next = /^\s*:/.test(text.slice(at, at + 3))
    out.push([w, m[1] ? 'c' : m[2] ? (names && next ? 'p' : 's') : m[3] ? 'n' : WORDS.has(w) || WORDS.has(w.toLowerCase()) && w === w.toUpperCase() ? 'k' : text[at] === '(' ? 'f' : ''])
  }
  out.push([text.slice(at), ''])
  return out
}
