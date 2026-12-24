/** The SQL each database needs: its catalog, a page of rows, a count, and changes by primary key. */
import type { Step } from './drivers/types.ts'
import type { Column, Dialect, Filter, ForeignKey, Index, RowsRequest, SchemaTable, Scope, Values } from './protocol.ts'

/** Longer text is cut in a list; the page asks for the whole value when it is opened. */
export const CUT = 1024
/** Bytes shown of a binary value. */
const CUT_BYTES = 32

export interface Table extends SchemaTable {
  byName: Map<string, Column>
  key: string[]
}

const dq = (id: string) => `"${id.replaceAll('"', '""')}"`
const bq = (id: string) => `\`${id.replaceAll('`', '``')}\``
export const quote = (d: Dialect, id: string): string => (d === 'mysql' ? bq(id) : dq(id))
const from = (d: Dialect, t: { schema: string; name: string }) => (d === 'sqlite' ? dq(t.name) : `${quote(d, t.schema)}.${quote(d, t.name)}`)

/** Collects parameters while the SQL that names them is written. */
class Params {
  list: unknown[] = []
  d: Dialect
  /** Write the values into the SQL, for a person to read before saving. It is never run. */
  plain: boolean
  constructor(d: Dialect, plain = false) {
    this.d = d
    this.plain = plain
  }
  /** As text: for LIKE. */
  text(v: string) {
    this.list.push(v)
    return this.d === 'postgres' ? `$${this.list.length}::text` : '?'
  }
  /**
   * As the column's own type. Postgres gets text and casts it, so an enum, an
   * array or a microsecond timestamp is read by the database and not by a
   * JavaScript driver.
   */
  value(v: unknown, c: Column) {
    if (this.plain) return literal(this.d, v, c)
    if (this.d === 'postgres') {
      this.list.push(v === null || v === undefined ? null : typeof v === 'object' ? JSON.stringify(v) : String(v))
      return `$${this.list.length}::text${castOf(c.type)}`
    }
    this.list.push(isHex(v, c) ? unhex(v) : v !== null && typeof v === 'object' ? JSON.stringify(v) : v)
    // SQLite drivers send every number as a double. Where the column doesn't turn it back, 5 would be stored as 5.0.
    return this.d === 'sqlite' && Number.isInteger(v) && (/^$|^any$/i.test(c.type) || (BIN.test(c.type) && !/int/i.test(c.type))) ? 'CAST(? AS INTEGER)' : '?'
  }
}

const BIN = /bytea|blob|binary|geom|point|linestring|polygon/i
/** Bytes as the page writes them, for a column that holds bytes. */
const isHex = (v: unknown, c: Column): v is string => typeof v === 'string' && /^\\x([0-9a-f]{2})*$/i.test(v) && (!c.type || BIN.test(c.type))

function literal(d: Dialect, v: unknown, c: Column) {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return d === 'sqlite' ? String(Number(v)) : String(v).toUpperCase()
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v)
  if (d !== 'postgres' && isHex(s, c)) return `X'${s.slice(2)}'`
  return `'${(d === 'mysql' ? s.replaceAll('\\', '\\\\') : s).replaceAll("'", "''")}'`
}

/**
 * The cast back to a column's type, without the length of a text type. A cast
 * to varchar(5) cuts a longer value and says nothing; storing it is an error.
 */
function castOf(type: string) {
  if (/^(character varying|text)(\(\d+\))?$/.test(type)) return ''
  // Padded text: without its own type, 'ab' and 'ab   ' are two values.
  if (/^character(\(\d+\))?$/.test(type)) return '::bpchar'
  return `::${type.replace(/^bit(\(\d+\))?$/, 'bit varying')}`
}

function unhex(s: string) {
  const out = typeof Buffer === 'undefined' ? new Uint8Array(s.length / 2 - 1) : Buffer.alloc(s.length / 2 - 1)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 + i * 2, 4 + i * 2), 16)
  return out
}

const col = (t: Table, name: unknown): Column => {
  const c = t.byName.get(String(name))
  if (!c) throw new Error(`${t.name} has no column ${String(name)}.`)
  return c
}

/** Types with no `=` or no order of their own in Postgres (a circle equals any other of its size). */
const NO_EQUAL = /^(json|xml|point|polygon|path|line|lseg|box|circle|xid|cid)(\[\])?$/

/** `ref` as text, in each database's words. */
const asText = (d: Dialect, ref: string) => (d === 'postgres' ? `${ref}::text` : d === 'mysql' ? `CAST(${ref} AS CHAR)` : `CAST(${ref} AS TEXT)`)
const like = (s: string) => s.replace(/[!%_]/g, (c) => `!${c}`)

function condition(d: Dialect, t: Table, f: Filter, p: Params): string {
  const c = col(t, f.column)
  const ref = `t.${quote(d, c.name)}`
  if (f.op === 'null') return `${ref} IS NULL`
  if (f.op === 'notNull') return `${ref} IS NOT NULL`
  const v = String(f.value ?? '')
  // Bytes are shown in hex, so that is how they are looked for.
  const hex = d !== 'postgres' && /^\\x/i.test(v) && (!c.type || BIN.test(c.type))
  const match = (pattern: string, not = '') => `${hex ? `HEX(${ref})` : asText(d, ref)} ${not}${d === 'postgres' ? 'ILIKE' : 'LIKE'} ${p.text(pattern)} ESCAPE '!'`
  const look = like(hex ? v.slice(2) : v)
  switch (f.op) {
    case 'contains': return match(`%${look}%`)
    case 'notContains': return `(${ref} IS NULL OR ${match(`%${look}%`, 'NOT ')})`
    case 'startsWith': return match(`${look}%`)
    case 'endsWith': return match(`%${look}`)
  }
  // A MySQL float is not the decimal it shows: 1.1 is equal to nothing but itself as text.
  const float = d === 'mysql' && /^float/.test(c.type) && /^(eq|neq|in)$/.test(f.op)
  const plain = float || (d === 'postgres' && NO_EQUAL.test(c.type))
  const value = (x: unknown) => (float ? p.text(String(Number(x)).replace('e+', 'e')) : plain ? p.text(String(x)) : d === 'mysql' && c.type === 'json' ? `CAST(${p.value(x, c)} AS JSON)` : p.value(x, c))
  const left = plain ? asText(d, ref) : ref
  if (f.op === 'in') {
    const list = Array.isArray(f.value) ? f.value : v.split(',').map((x) => x.trim())
    if (!list.length) return '1 = 0'
    if (list.length > 1000) throw new Error('A list filter takes at most 1,000 values.')
    return `${left} IN (${list.map(value).join(', ')})`
  }
  // "Not this" means the rows without a value too, which plain SQL leaves out.
  if (f.op === 'neq') return `(${ref} IS NULL OR ${left} <> ${value(f.value)})`
  const sign = { eq: '=', gt: '>', gte: '>=', lt: '<', lte: '<=' }[f.op as 'eq']
  if (!sign) throw new Error(`Unknown filter ${String(f.op)}.`)
  return `${left} ${sign} ${value(f.value)}`
}

function where(d: Dialect, t: Table, s: Scope, p: Params, more: string[] = []) {
  const all = [...(s.filters ?? []).map((f) => condition(d, t, f, p)), ...more]
  const search = s.search?.trim()
  if (search) {
    const cols = t.columns.filter((c) => !BIN.test(c.type))
    all.push(cols.length ? `(${cols.map((c) => condition(d, t, { column: c.name, op: 'contains', value: search }, p)).join(' OR ')})` : '1 = 0')
  }
  // On its own lines, so a comment at the end of it can't swallow the bracket.
  if (s.where?.trim()) all.push(`(\n${s.where}\n)`)
  return all.length ? ` WHERE ${all.join(' AND ')}` : ''
}

/** A column in a list: the start of it when it can be long. Null when it is always short. */
function short(d: Dialect, c: Column): string | null {
  const ref = `t.${quote(d, c.name)}`
  if (d === 'postgres') {
    if (c.type === 'bytea') return `substring(${ref} from 1 for ${CUT_BYTES + 1})`
    const n = /^character varying\((\d+)\)$/.exec(c.type)
    if (n ? Number(n[1]) > CUT : /^(text|character varying|jsonb?|xml|tsvector|geometry.*|geography.*|vector.*)$|\[\]$/.test(c.type)) return `left(${ref}::text, ${CUT + 1})`
    return null
  }
  if (d === 'mysql') {
    if (BIN.test(c.type)) return `LEFT(${ref}, ${CUT_BYTES + 1})`
    return /text|json/.test(c.type) ? `LEFT(${ref}, ${CUT + 1})` : null
  }
  // Any SQLite value can have any type, whatever the column says.
  return /int|real|floa|doub|bool|date|time|num|dec/i.test(c.type)
    ? null
    : `CASE typeof(${ref}) WHEN 'text' THEN substr(${ref}, 1, ${CUT + 1}) WHEN 'blob' THEN coalesce(substr(${ref}, 1, ${CUT_BYTES + 1}), x'') ELSE ${ref} END`
}

/** Shortens the values `short` fetched one past the limit, and says which. */
export function markCut(rows: unknown[][]): [number, number][] {
  const cut: [number, number][] = []
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!
    for (let c = 0; c < row.length; c++) {
      const v = row[c]
      if (typeof v !== 'string') continue
      const max = v.startsWith('\\x') ? 2 + CUT_BYTES * 2 : CUT
      if (v.length > max) {
        row[c] = v.slice(0, max)
        cut.push([r, c])
      }
    }
  }
  return cut
}

export function page(d: Dialect, t: Table, o: RowsRequest): Step {
  const p = new Params(d)
  const q = (n: string) => quote(d, n)
  const by = (c: Column) => (d === 'postgres' && NO_EQUAL.test(c.type) ? asText(d, `t.${q(c.name)}`) : `t.${q(c.name)}`)
  const sort = (o.sort ?? []).map((s) => `${by(col(t, s.column))} ${s.dir === 'desc' ? 'DESC' : 'ASC'}`)
  // Pages need an order that doesn't change between them: the key, last.
  const sorted = new Set((o.sort ?? []).map((s) => s.column))
  const order = [...sort, ...t.key.filter((k) => !sorted.has(k)).map((k) => `t.${q(k)}`)]
  const more: string[] = []
  // MySQL can't use an index for (a, b) > (x, y), so a wide key pages by offset there.
  const seek = !sort.length && o.after && t.key.length > 0 && (d !== 'mysql' || t.key.length === 1) && t.key.every((k) => o.after![k] != null)
  if (seek) {
    const vals = t.key.map((k) => p.value(o.after![k], col(t, k)))
    more.push(t.key.length === 1 ? `t.${q(t.key[0]!)} > ${vals[0]}` : `(${t.key.map((k) => `t.${q(k)}`).join(', ')}) > (${vals.join(', ')})`)
  }
  const list = t.columns.length
    ? t.columns.map((c) => {
        const ref = `t.${q(c.name)}`
        const s = o.full ? null : short(d, c)
        // D1 gives every number as a double, so one too big for that travels as text.
        const big = d === 'sqlite' && /int/i.test(c.type) ? `CASE WHEN typeof(${ref}) = 'integer' AND (${ref} > 9007199254740991 OR ${ref} < -9007199254740991) THEN CAST(${ref} AS TEXT) ELSE ${ref} END` : null
        return s || big ? `${s ?? big} AS ${q(c.name)}` : ref
      }).join(', ')
    : '*'
  const cond = where(d, t, o, p, more)
  const limit = clamp(o.limit, 1, 1000)
  const offset = seek ? 0 : clamp(o.offset ?? 0, 0, 1e12)
  return {
    sql: `SELECT ${list} FROM ${from(d, t)} AS t${cond}${order.length ? ` ORDER BY ${order.join(', ')}` : ''} LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ''}`,
    params: p.list,
  }
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.floor(Number(n) || 0)))

/** An exact count, or with `limit` a count that stops there. */
export function count(d: Dialect, t: Table, s: Scope, limit?: number): Step {
  const p = new Params(d)
  const rows = `FROM ${from(d, t)} AS t${where(d, t, s, p)}`
  return { sql: limit ? `SELECT count(*) FROM (SELECT 1 AS x ${rows} LIMIT ${limit}) AS c` : `SELECT count(*) ${rows}`, params: p.list }
}

function byKey(d: Dialect, t: Table, key: Values, p: Params, alias = '') {
  if (!t.key.length) throw new Error(`${t.name} has no primary key, so a row can only be changed with SQL.`)
  const given = Object.keys(key)
  // The whole key and nothing else, so it can only ever be one row.
  if (given.length !== t.key.length || !t.key.every((k) => k in key && key[k] != null)) throw new Error(`Expected the primary key of ${t.name}: ${t.key.join(', ')}.`)
  return t.key.map((k) => `${alias}${quote(d, k)} = ${p.value(key[k], col(t, k))}`).join(' AND ')
}

export function cell(d: Dialect, t: Table, key: Values, column: string): Step {
  const p = new Params(d)
  const ref = quote(d, col(t, column).name)
  return { sql: `SELECT ${ref} FROM ${from(d, t)} WHERE ${byKey(d, t, key, p)}`, params: p.list }
}

const writable = (t: Table, v: Values) => {
  const names = Object.keys(v)
  for (const n of names) if (col(t, n).generated) throw new Error(`${n} is computed by the database.`)
  return names
}

/** One statement for all of `list`, which has the same columns in every row. */
export function insert(d: Dialect, t: Table, list: Values[], plain?: boolean): Step {
  const p = new Params(d, plain)
  const names = writable(t, list[0]!)
  const into = `INSERT INTO ${from(d, t)}`
  if (!names.length) return { sql: `${into} ${d === 'mysql' ? '() VALUES ()' : 'DEFAULT VALUES'}`, params: [], expect: 1 }
  const cols = names.map((n) => col(t, n))
  const rows = list.map((v) => `(${names.map((n, i) => p.value(v[n], cols[i]!)).join(', ')})`)
  return { sql: `${into} (${names.map((n) => quote(d, n)).join(', ')}) VALUES ${rows.join(list.length > 1 && plain ? ',\n  ' : ', ')}`, params: p.list, expect: list.length }
}

export function update(d: Dialect, t: Table, key: Values, set: Values, plain?: boolean): Step {
  const p = new Params(d, plain)
  const names = writable(t, set)
  if (!names.length) throw new Error('Nothing to change.')
  const vals = names.map((n) => `${quote(d, n)} = ${p.value(set[n], col(t, n))}`)
  return { sql: `UPDATE ${from(d, t)} SET ${vals.join(', ')} WHERE ${byKey(d, t, key, p)}`, params: p.list, expect: 1 }
}

export function remove(d: Dialect, t: Table, key: Values, plain?: boolean): Step {
  const p = new Params(d, plain)
  return { sql: `DELETE FROM ${from(d, t)} WHERE ${byKey(d, t, key, p)}`, params: p.list, expect: 1, orNone: true }
}

type Rows = unknown[][]

/** One table of another, keyed so columns and foreign keys find it. */
function assemble(tables: SchemaTable[], columns: [string, string, Column][], fks: [string, string, ForeignKey][]): Table[] {
  const out = tables.map((t) => ({ ...t, byName: new Map<string, Column>(), key: [] as string[] }))
  const at = new Map(out.map((t) => [`${t.schema}\0${t.name}`, t]))
  for (const [s, n, c] of columns) at.get(`${s}\0${n}`)?.columns.push(c)
  for (const [s, n, f] of fks) at.get(`${s}\0${n}`)?.foreignKeys.push(f)
  for (const t of out) {
    for (const c of t.columns) t.byName.set(c.name, c)
    t.key = t.columns.filter((c) => c.primaryKey).map((c) => c.name)
  }
  return out
}

const json = (v: unknown): any => (typeof v === 'string' ? JSON.parse(v) : (v ?? []))
const num = (v: unknown) => (v == null ? null : Number(v))

export interface Catalog {
  steps: Step[]
  read(results: Rows[]): Table[]
}

const PG_SCHEMAS = `n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_(toast|temp)'`
/** Tables an extension brought (PostGIS's spatial_ref_sys) aren't the project's. */
const PG_OWN = `not exists (select from pg_depend x where x.classid = 'pg_class'::regclass and x.objid = c.oid and x.deptype = 'e')`

/**
 * What tells the rows of a table apart: its primary key or, as MySQL has it
 * too, a unique index that can't hold NULL. Columns an index only carries
 * (`include`) are not part of it.
 */
const PG_KEY = `lateral (select (x.indkey::int2[])[0:x.indnkeyatts - 1] k from pg_index x
              where x.indrelid = c.oid and x.indisunique and x.indisvalid and x.indimmediate and x.indpred is null and x.indexprs is null
                and (x.indisprimary or not exists (select from pg_attribute y where y.attrelid = c.oid and y.attnum = any((x.indkey::int2[])[0:x.indnkeyatts - 1]) and not y.attnotnull))
              order by x.indisprimary desc, x.indnkeyatts, x.indexrelid limit 1)`

const postgres: Catalog = {
  steps: [
    {
      sql: `select n.nspname, c.relname, c.relkind in ('v', 'm'),
              case when c.relkind in ('r', 'p') then coalesce(nullif(c.reltuples, -1)::bigint, pg_stat_get_live_tuples(c.oid)) end, obj_description(c.oid, 'pg_class')
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition and ${PG_SCHEMAS} and ${PG_OWN} order by 1, 2`,
    },
    {
      sql: `select n.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod), not a.attnotnull, coalesce(a.attnum = any(i.k), false),
              pg_get_expr(d.adbin, d.adrelid), a.attgenerated <> '' or a.attidentity = 'a',
              case when t.typtype = 'e' then (select json_agg(e.enumlabel order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid) end, col_description(c.oid, a.attnum)
            from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace join pg_type t on t.oid = a.atttypid
            left join ${PG_KEY} i on true left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
            where c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition and a.attnum > 0 and not a.attisdropped and ${PG_SCHEMAS} and ${PG_OWN} order by 1, 2, a.attnum`,
    },
    {
      sql: `select n.nspname, t.relname, con.conname, rn.nspname, rt.relname,
              (select json_agg(a.attname order by k.o) from unnest(con.conkey) with ordinality k(n, o) join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.n),
              (select json_agg(a.attname order by k.o) from unnest(con.confkey) with ordinality k(n, o) join pg_attribute a on a.attrelid = con.confrelid and a.attnum = k.n)
            from pg_constraint con join pg_class t on t.oid = con.conrelid join pg_namespace n on n.oid = t.relnamespace
            join pg_class rt on rt.oid = con.confrelid join pg_namespace rn on rn.oid = rt.relnamespace
            where con.contype = 'f' and con.conparentid = 0 and ${PG_SCHEMAS} order by 1, 2, 3`,
    },
  ],
  read: ([t = [], c = [], f = []]) =>
    assemble(
      t.map((r) => ({ schema: r[0] as string, name: r[1] as string, kind: r[2] ? 'view' : 'table', rows: num(r[3]), ...said(r[4]), columns: [], foreignKeys: [] })),
      c.map((r) => [r[0] as string, r[1] as string, column(r[2], r[3], r[4], r[5], r[6], r[7], r[8] ? json(r[8]) : undefined, r[9])]),
      f.map((r) => [r[0] as string, r[1] as string, { name: r[2] as string, refSchema: r[3] as string, refTable: r[4] as string, columns: json(r[5]), refColumns: json(r[6]) }]),
    ),
}

const said = (comment: unknown) => (comment ? { comment: String(comment) } : {})
function column(name: unknown, type: unknown, nullable: unknown, primaryKey: unknown, dflt: unknown, generated: unknown, options?: string[], comment?: unknown): Column {
  return {
    name: String(name),
    type: String(type ?? ''),
    nullable: !!nullable,
    primaryKey: !!primaryKey,
    default: dflt == null ? null : String(dflt),
    ...(generated ? { generated: true } : {}),
    ...(options ? { options } : {}),
    ...said(comment),
  }
}

const MY_SCHEMAS = `= coalesce(database(), table_schema) and table_schema not in ('mysql', 'information_schema', 'performance_schema', 'sys')`
const mysql: Catalog = {
  steps: [
    { sql: `select table_schema, table_name, table_type like '%VIEW', table_rows, case when table_type like '%VIEW' then '' else table_comment end from information_schema.tables where table_schema ${MY_SCHEMAS} order by 1, 2` },
    { sql: `select table_schema, table_name, column_name, column_type, is_nullable = 'YES', column_key = 'PRI', column_default, extra, column_comment from information_schema.columns where table_schema ${MY_SCHEMAS} order by 1, 2, ordinal_position` },
    {
      sql: `select table_schema, table_name, constraint_name, referenced_table_schema, referenced_table_name, column_name, referenced_column_name
            from information_schema.key_column_usage where table_schema ${MY_SCHEMAS} and referenced_table_name is not null order by 1, 2, 3, ordinal_position`,
    },
  ],
  read: ([t = [], c = [], f = []]) => {
    const fks = new Map<string, [string, string, ForeignKey]>()
    for (const r of f) {
      const id = `${r[0]}\0${r[1]}\0${r[2]}`
      let fk = fks.get(id)
      if (!fk) fks.set(id, (fk = [r[0] as string, r[1] as string, { name: r[2] as string, refSchema: r[3] as string, refTable: r[4] as string, columns: [], refColumns: [] }]))
      fk[2].columns.push(r[5] as string)
      fk[2].refColumns.push(r[6] as string)
    }
    return assemble(
      t.map((r) => ({ schema: r[0] as string, name: r[1] as string, kind: r[2] ? 'view' : 'table', rows: num(r[3]), ...said(r[4]), columns: [], foreignKeys: [] })),
      c.map((r) => {
        const type = String(r[3])
        const options = /^enum\(/i.test(type) ? [...type.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1]!.replaceAll("''", "'")) : undefined
        // DEFAULT_GENERATED is a default that is an expression, not a computed column.
        return [r[0] as string, r[1] as string, column(r[2], type, r[4], r[5], r[6] === 'NULL' ? null : r[6], /(VIRTUAL|STORED|PERSISTENT) GENERATED/i.test(String(r[7])), options, r[8])]
      }),
      [...fks.values()],
    )
  },
}

const LITE = `type in ('table', 'view') and name not like 'sqlite\\_%' escape '\\' and name not like '\\_cf\\_%' escape '\\'`
const LITE_M = LITE.replaceAll(' name', ' m.name')
const sqlite: Catalog = {
  steps: [
    { sql: `select name, type = 'view', sql like 'create virtual%' from sqlite_master where ${LITE} order by name` },
    { sql: `select m.name, c.name, c.type, c."notnull", c.pk, c.dflt_value, c.hidden from sqlite_master m join pragma_table_xinfo(m.name) c where m.${LITE_M} and c.hidden <> 1 order by m.name, c.cid` },
    { sql: `select m.name, f.id, f."table", f."from", f."to" from sqlite_master m join pragma_foreign_key_list(m.name) f where m.${LITE_M} order by m.name, f.id, f.seq` },
  ],
  read: ([t = [], c = [], f = []]) => {
    const fks = new Map<string, [string, string, ForeignKey]>()
    for (const r of f) {
      const id = `${r[0]}\0${r[1]}`
      let fk = fks.get(id)
      if (!fk) fks.set(id, (fk = ['main', r[0] as string, { name: `fk_${r[1]}`, refSchema: 'main', refTable: r[2] as string, columns: [], refColumns: [] }]))
      fk[2].columns.push(r[3] as string)
      if (r[4] != null) fk[2].refColumns.push(r[4] as string)
    }
    // What a full-text or spatial index keeps its data in.
    const shadow = new Set(t.filter((r) => r[2]).flatMap((r) => ['config', 'content', 'data', 'docsize', 'idx', 'node', 'parent', 'rowid', 'segdir', 'segments', 'stat'].map((x) => `${r[0]}_${x}`)))
    const out = assemble(
      t.filter((r) => !shadow.has(String(r[0]))).map((r) => ({ schema: 'main', name: r[0] as string, kind: r[1] ? 'view' : 'table', rows: null, columns: [], foreignKeys: [] })),
      c.map((r) => ['main', r[0] as string, column(r[1], r[2], !r[3], Number(r[4]) > 0, r[5], Number(r[6]) > 1)]),
      [...fks.values()],
    )
    // `references users` with no column means the key of users.
    const named = new Map(out.map((x) => [x.name.toLowerCase(), x]))
    for (const x of out) for (const k of x.foreignKeys) if (!k.refColumns.length) k.refColumns = named.get(k.refTable.toLowerCase())?.key ?? []
    return out
  },
}

export const catalogs: Record<Dialect, Catalog> = { postgres, mysql, sqlite }

/** SQLite keeps no row counts. Up to 200 rows are counted; past that the highest rowid is close enough for a sidebar. */
export function sqliteCounts(tables: Table[]): Step[] {
  const steps: Step[] = []
  const list = tables.filter((t) => t.kind === 'table')
  for (let i = 0; i < list.length; i += 40) {
    steps.push({ sql: `SELECT ${list.slice(i, i + 40).map((t) => `(SELECT count(*) FROM (SELECT 1 FROM ${dq(t.name)} LIMIT 201))`).join(', ')}` })
  }
  return steps
}
export const highestRowid = (t: Table): Step => ({ sql: `SELECT max(rowid) FROM ${dq(t.name)}` })

/** The indexes of one table, or of all of them: schema, table, name, unique, primary, and the columns. */
export function indexes(d: Dialect, t?: Table): Step {
  if (d === 'postgres')
    return {
      sql: `select n.nspname, t.relname, i.relname, x.indisunique, x.indisprimary, (select json_agg(coalesce(a.attname, pg_get_indexdef(x.indexrelid, k.o::int, true)) order by k.o) from unnest(x.indkey) with ordinality k(n, o) left join pg_attribute a on a.attrelid = t.oid and a.attnum = k.n and k.n > 0)
            from pg_index x join pg_class t on t.oid = x.indrelid join pg_class i on i.oid = x.indexrelid join pg_namespace n on n.oid = t.relnamespace
            where ${t ? 'n.nspname = $1 and t.relname = $2' : PG_SCHEMAS} order by 5 desc, 3`,
      ...(t ? { params: [t.schema, t.name] } : {}),
    }
  if (d === 'mysql')
    return { sql: `select table_schema, table_name, index_name, non_unique = 0, index_name = 'PRIMARY', coalesce(column_name, '(expression)') from information_schema.statistics where ${t ? 'table_schema = ? and table_name = ?' : `table_schema ${MY_SCHEMAS}`} order by 5 desc, 3, seq_in_index`, ...(t ? { params: [t.schema, t.name] } : {}) }
  return { sql: `select 'main', m.name, l.name, l."unique", l.origin = 'pk', coalesce(i.name, '(expression)') from sqlite_master m join pragma_index_list(m.name) l join pragma_index_info(l.name) i where m.${LITE_M}${t ? ' and m.name = ?' : ''} order by 5 desc, 3, i.seqno`, ...(t ? { params: [t.name] } : {}) }
}

/** By `schema.table`. */
export function readIndexes(d: Dialect, rows: Rows): Record<string, Index[]> {
  const out = new Map<string, Map<string, Index>>()
  for (const r of rows) {
    const id = `${r[0]}.${r[1]}`
    const name = String(r[2])
    if (!out.has(id)) out.set(id, new Map())
    const of = out.get(id)!
    if (!of.has(name)) of.set(name, { name, unique: !!r[3], primary: !!r[4], columns: [] })
    of.get(name)!.columns.push(...(d === 'postgres' ? json(r[5]) : [String(r[5])]))
  }
  return Object.fromEntries([...out].map(([k, v]) => [k, [...v.values()]]))
}

export const version: Record<Dialect, Step> = {
  postgres: { sql: `select current_database(), current_setting('server_version')` },
  mysql: { sql: `select database(), version()` },
  sqlite: { sql: `select '', sqlite_version()` },
}
