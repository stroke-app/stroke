/** One table for the app's own code: rows as objects, found, added, changed and deleted. */
import type { Caller, CoreApi } from './api.ts'
import { StudioError } from './error.ts'
import type { Cell, Change, Filter, FilterOp, SchemaTable, Sort, Values } from './protocol.ts'

type Plain = string | number | bigint | boolean | Date | null
/**
 * Which rows. A value is what the column has to be, a list is one of them,
 * `null` is NULL, and an object compares: `{ status: 'paid', total: { gte: 100 } }`.
 */
export type Where = { [column: string]: Plain | readonly Plain[] | { [op in FilterOp]?: Plain | readonly Plain[] | true } }
export interface FindOptions {
  where?: Where
  /** Text to look for in every column. */
  search?: string
  /** A column, from low to high, or with a `-` in front from high to low: `'-created_at'`. Several in a list. */
  sort?: string | readonly string[]
  /** 100 by default, and 1,000 at most. For more, turn pages with `offset`. */
  limit?: number
  offset?: number
}
/** A key of one column as its value, and of several as an object. */
export type Key = string | number | bigint | Values

/**
 * ```ts
 * const orders = studio.table('orders')
 * await orders.find({ where: { status: 'paid' }, sort: '-created_at', limit: 20 })
 * await orders.update(42, { status: 'shipped' })
 * ```
 *
 * Dates, decimals and integers too big for a number come as text, so nothing is rounded.
 */
export interface Table<Row = Record<string, Cell>> {
  find(options?: FindOptions, by?: Caller): Promise<Row[]>
  /** The row with this key, or `null`. */
  get(key: Key, by?: Caller): Promise<Row | null>
  /** How many rows there are, counted and not estimated. */
  count(options?: Pick<FindOptions, 'where' | 'search'>, by?: Caller): Promise<number>
  /** Adds a row, or several in one transaction. Gives back how many. */
  create(values: Values | readonly Values[], by?: Caller): Promise<number>
  update(key: Key, set: Values, by?: Caller): Promise<number>
  delete(key: Key, by?: Caller): Promise<number>
}

const plain = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? String(v) : Array.isArray(v) ? v.map(plain) : v)
const filters = (where: Where = {}): Filter[] => Object.entries(where).flatMap(([column, v]): Filter[] => {
  // Left out by mistake it would match every row.
  if (v === undefined) throw new StudioError(`\`where.${column}\` is undefined. For NULL, say null.`)
  if (v === null) return [{ column, op: 'null' }]
  if (Array.isArray(v)) return [{ column, op: 'in', value: plain(v) }]
  if (typeof v !== 'object' || v instanceof Date) return [{ column, op: 'eq', value: plain(v) }]
  return Object.entries(v).map(([op, value]) => ({ column, op: op as FilterOp, value: plain(value) }))
})
const sorted = (sort: FindOptions['sort'] = []): Sort[] => [sort].flat().map((s) => (s.startsWith('-') ? { column: s.slice(1), dir: 'desc' } : { column: s as string, dir: 'asc' }))

export function tableOf(api: CoreApi, name: string): Table<any> {
  /** Found by its name. The schema only has to be said when two have a table of that name, and none of them is the usual one. */
  async function find(by?: Caller): Promise<SchemaTable> {
    const { tables } = await api.schema({}, by)
    const all = tables.filter((t) => `${t.schema}.${t.name}` === name || t.name === name)
    const one = all.length > 1 ? all.find((t) => `${t.schema}.${t.name}` === name) ?? all.find((t) => /^(public|main)$/.test(t.schema)) : all[0]
    if (one) return one
    if (all.length) throw new StudioError(`There are ${all.length} tables called ${name}. Say which: ${all.map((t) => `${t.schema}.${t.name}`).join(', ')}.`)
    throw new StudioError(`There is no table ${name}. There is ${tables.slice(0, 20).map((t) => t.name).join(', ') || 'none at all'}.`, 404)
  }
  const at = (t: SchemaTable) => ({ schema: t.schema, table: t.name })
  function keyOf(t: SchemaTable, key: Key): Values {
    if (key !== null && typeof key === 'object') return key
    const own = t.columns.filter((c) => c.primaryKey)
    if (own.length !== 1 || key === undefined) throw new StudioError(`${t.name} ${own.length ? `needs its key as an object: { ${own.map((c) => c.name).join(', ')} }` : 'has no primary key'}.`)
    return { [own[0]!.name]: plain(key) }
  }
  async function rows({ where, search, sort, limit = 100, offset }: FindOptions = {}, by?: Caller, t?: SchemaTable) {
    // Fewer rows than asked for, and nothing said, would look like all there is.
    if (limit > 1000) throw new StudioError('`limit` is 1,000 at most. Turn pages with `offset`.')
    t ??= await find(by)
    const r = await api.rows({ ...at(t), filters: filters(where), search, sort: sorted(sort), limit, offset, full: true }, by)
    return r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]!])))
  }
  const save = async (by: Caller | undefined, make: (t: SchemaTable) => Change[]) => (await api.save({ changes: make(await find(by)) }, by)).rowCount
  return {
    find: (o, by) => rows(o, by),
    async get(key, by) {
      const t = await find(by)
      return (await rows({ where: keyOf(t, key) as Where, limit: 1 }, by, t))[0] ?? null
    },
    count: async ({ where, search } = {}, by) => (await api.count({ ...at(await find(by)), filters: filters(where), search, exact: true }, by)).total,
    create: (values, by) => save(by, (t) => [values].flat().map((v) => ({ op: 'insert', ...at(t), values: v as Values }))),
    update: (key, set, by) => save(by, (t) => [{ op: 'update', ...at(t), key: keyOf(t, key), set }]),
    delete: (key, by) => save(by, (t) => [{ op: 'delete', ...at(t), key: keyOf(t, key) }]),
  }
}
