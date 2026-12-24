/** The database written out, for people and for agents. */
import type { Column, Index, Info, SchemaTable } from './protocol.ts'

/** A type as people write it, not as the catalog spells it. */
export const tidy = (t: string): string =>
  t.replace('timestamp with time zone', 'timestamptz').replace('timestamp without time zone', 'timestamp').replace('time without time zone', 'time').replace('character varying', 'varchar').replace(/^character\b/, 'char').replace('double precision', 'float8').replace(/^(enum|set)\(.*/i, '$1').toLowerCase()

/** `orders`, or `billing.invoices` where the schema says something. */
export const nameOf = (schema: string, name: string): string => (/^(public|main|dbo|)$/.test(schema) ? name : `${schema}.${name}`)
/** The schema most people mean first, then the others as they came. */
export const inOrder = <T extends { schema: string }>(tables: T[]): T[] => tables.toSorted((a, b) => Number(nameOf(b.schema, '') === '') - Number(nameOf(a.schema, '') === ''))
/** A default as people write it: PostgreSQL adds the type to it. A sequence is said in words. */
export const defaultOf = (c: Column): { text: string } | 'counted' | null => (c.default === null || c.generated ? null : /^nextval\(/i.test(c.default) ? 'counted' : { text: c.default.replace(/^('(?:[^']|'')*')::[\w ."[\]()]+$/, '$1') })
/** Has to be given when a row is added. A whole number that is the key is filled in by MySQL and SQLite. */
export const needed = (c: Column, t: SchemaTable): boolean => !c.nullable && c.default === null && !c.generated && !(c.primaryKey && /^(big|small|tiny|medium)?int/i.test(c.type) && t.columns.filter((x) => x.primaryKey).length === 1 && !t.foreignKeys.some((f) => f.columns.includes(c.name)))
export const many = (n: number, one: string, more: string = `${one}s`): string => `${n.toLocaleString('en')} ${n === 1 ? one : more}`

/** A table that points at another one. */
export interface Link { from: SchemaTable; columns: string[]; to: string[] }
/** What points at each table, by `schema.name`. */
export function pointing(tables: SchemaTable[]): Map<string, Link[]> {
  const out = new Map<string, Link[]>()
  for (const t of tables) for (const f of t.foreignKeys) {
    const id = `${f.refSchema || t.schema}.${f.refTable}`
    out.set(id, [...(out.get(id) ?? []), { from: t, columns: f.columns, to: f.refColumns }])
  }
  return out
}

const cell = (s: string) => s.replace(/\s+/g, ' ').replaceAll('|', '\\|').trim()
export const code = (s: string): string => `\`${cell(s).replaceAll('`', "'")}\``

/** One table, from what it is for to what points at it. `link` gives a page for a table, when each has its own. */
export function describe(t: SchemaTable, indexes: Index[], into: Link[], name: (schema: string, name: string) => string, link?: (name: string) => string): string[] {
  const out: string[] = []
  if (t.comment) out.push(t.comment.trim())
  const value = (c: Column) => { const d = defaultOf(c); return d === 'counted' ? 'Counts up by itself.' : d && `Default ${code(d.text)}.` }
  const at = (table: string, columns: string[]) => { const s = code(`${table}.${columns.join(', ')}`); return link ? `[${s}](${link(table)})` : s }
  out.push(['| Column | Type | Notes |', '| --- | --- | --- |', ...t.columns.map((c) => {
    const f = t.foreignKeys.find((x) => x.columns.includes(c.name))
    const says = [
      c.primaryKey && 'Primary key.', t.kind === 'table' && needed(c, t) && 'Required.', c.nullable && !c.primaryKey && t.kind === 'table' && 'Can be null.', c.generated && 'Computed.',
      value(c),
      f && `Points at ${at(name(f.refSchema || t.schema, f.refTable), [f.refColumns[f.columns.indexOf(c.name)] ?? ''])}.`,
      c.options && `One of ${c.options.map(code).join(', ')}.`, c.comment && cell(c.comment),
    ]
    return `| ${code(c.name)} | ${cell(tidy(c.type))} | ${says.filter(Boolean).join(' ')} |`
  })].join('\n'))
  const idx = indexes.filter((i) => !i.primary)
  if (idx.length) out.push(`Indexes: ${idx.map((i) => `${code(i.columns.join(', '))}${i.unique ? ' (unique)' : ''}`).join(', ')}.`)
  if (into.length) out.push(`Used by: ${into.map((l) => at(name(l.from.schema, l.from.name), l.columns)).join(', ')}.`)
  return out
}

/** `PostgreSQL 17.2, 9 tables, 1 view.` */
export const facts = (info: Info, tables: SchemaTable[]): string => [info.version || info.engine, ...(['table', 'view'] as const).map((k) => [k, tables.filter((t) => t.kind === k).length] as const).filter(([k, n]) => n || k === 'table').map(([k, n]) => many(n, k))].join(', ')

export function markdown(info: Info, tables: SchemaTable[], indexes: Record<string, Index[]> = {}): string {
  // MySQL calls the database a schema: nobody needs it in front of each name.
  const name = (schema: string, n: string) => nameOf(schema === info.database ? '' : schema, n)
  const into = pointing(tables)
  const out = [`# ${info.name || info.database}`, `${facts(info, tables)}.`]
  if (info.about) out.push(info.about.trim())
  for (const t of inOrder(tables)) {
    const id = `${t.schema}.${t.name}`
    out.push(`## ${name(t.schema, t.name)}${t.kind === 'view' ? ' (view)' : ''}`, ...describe(t, indexes[id] ?? [], into.get(id) ?? [], name))
  }
  return `${out.join('\n\n')}\n`
}

/** An outline in SQL: checks and options are not in it. `says` puts the descriptions behind the columns. */
export function ddl(t: SchemaTable, ident: (s: string) => string, ref: (schema: string, name: string) => string, says = false): string {
  const pk = t.columns.filter((c) => c.primaryKey).map((c) => ident(c.name))
  const line = (s: string) => s.replace(/\s+/g, ' ').trim()
  const lines: [string, string][] = t.columns.map((c) => [`${ident(c.name)} ${c.type}${c.nullable ? '' : ' NOT NULL'}${c.default && !c.generated ? ` DEFAULT ${c.default}` : ''}`, says ? line([c.options && !/^(enum|set)\(/i.test(c.type) && `One of ${c.options.join(', ')}.`, c.generated && 'Computed.', c.comment].filter(Boolean).join(' ')) : ''])
  if (pk.length) lines.push([`PRIMARY KEY (${pk.join(', ')})`, ''])
  for (const f of t.foreignKeys) lines.push([`FOREIGN KEY (${f.columns.map(ident).join(', ')}) REFERENCES ${ref(f.refSchema || t.schema, f.refTable)} (${f.refColumns.map(ident).join(', ')})`, ''])
  return `${says && t.comment ? `-- ${line(t.comment)}\n` : ''}CREATE TABLE ${ref(t.schema, t.name)} (\n${lines.map(([s, c], i) => `  ${s}${i < lines.length - 1 ? ',' : ''}${c && ` -- ${c}`}\n`).join('')});`
}
