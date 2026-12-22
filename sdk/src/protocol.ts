/**
 * What the studio page and the server say to each other. Every call is a POST
 * of JSON to `<mount>/api/<name>`. The shapes are a superset of what the
 * `npx strokedb` bridge and the desktop app's shared studio already answer, so
 * one page works with all of them; `Info.features` says what a server has.
 */

export type Dialect = 'postgres' | 'mysql' | 'sqlite'

/** A cell as it travels: dates, decimals and big integers are text, so nothing is rounded. */
export type Cell = string | number | boolean | null
export type Values = Record<string, unknown>

export interface Info {
  engine: string
  database: string
  host: string
  version: string
  name: string
  /** The server's version. */
  bridge?: string
  features?: string[]
  readonly?: boolean
  shared?: boolean
  /** Who `auth` said is looking, shown in the status bar. */
  user?: string
  /** Set when a password opened the studio, so there is something to sign out of. */
  signOut?: boolean
  quote?: string
  label?: string
}

export interface TableRef {
  schema: string
  name: string
  kind: 'table' | 'view'
  /** An estimate for large tables; null when nobody knows without counting. */
  rows?: number | null
}

export interface Column {
  name: string
  type: string
  nullable: boolean
  primaryKey: boolean
  default: string | null
  /** Computed by the database, so it can't be written. */
  generated?: boolean
  /** The values an enum allows. */
  options?: string[]
}

export interface ForeignKey {
  name: string
  columns: string[]
  refSchema: string
  refTable: string
  refColumns: string[]
}

export interface Index {
  name: string
  columns: string[]
  unique: boolean
  primary: boolean
}

export interface SchemaTable extends TableRef {
  columns: Column[]
  foreignKeys: ForeignKey[]
}

export interface Structure {
  columns: Column[]
  indexes: Index[]
  foreignKeys: ForeignKey[]
}

export interface Sort {
  column: string
  dir: 'asc' | 'desc'
}

export type FilterOp =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'contains' | 'notContains' | 'startsWith' | 'endsWith'
  | 'in' | 'null' | 'notNull'

export interface Filter {
  column: string
  op: FilterOp
  value?: unknown
}

export interface Scope {
  schema: string
  table: string
  filters?: Filter[]
  /** Text to look for in every column. */
  search?: string
  /** A condition in SQL. Refused when the server has `sql: false`. */
  where?: string
}

export interface RowsRequest extends Scope {
  limit: number
  offset?: number
  sort?: Sort[] | null
  /** The last row's key. With no sort of its own, the next page starts there instead of counting past `offset` rows. */
  after?: Values
  /** Long values whole, for an export. */
  full?: boolean
}

export interface Result {
  columns: string[]
  types?: string[]
  rows: Cell[][]
  rowCount?: number | null
  command?: string
}

export interface RowsResult extends Result {
  /** Values too long for a list, as [row, column]. `/cell` has the whole one. */
  cut?: [number, number][]
}

export interface CountResult {
  total: number
  estimated: boolean
}

export type Change =
  | { op: 'insert'; schema: string; table: string; values: Values }
  | { op: 'update'; schema: string; table: string; key: Values; set: Values }
  | { op: 'delete'; schema: string; table: string; key: Values }

export interface QueryResult extends Result {
  durationMs: number
  /** More rows were left behind than the console shows. */
  more?: boolean
}

export interface ErrorBody {
  error: string
  code?: string
  /** 1-based place in the SQL, when the database says where. */
  position?: number
  hint?: string
  detail?: string
  /** The page should ask for the password. */
  login?: boolean
}
