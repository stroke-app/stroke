import type { Cell } from '../protocol.ts'
import { checkStep, exact, hex, stopper, type Driver, type Raw } from './types.ts'

const NAMES: Record<number, string> = {
  0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double', 7: 'timestamp', 8: 'bigint', 9: 'mediumint', 10: 'date', 11: 'time',
  12: 'datetime', 13: 'year', 16: 'bit', 245: 'json', 246: 'decimal', 252: 'text', 253: 'varchar', 254: 'char',
}
const INT = new Set([1, 2, 3, 9, 13])
const STRING = new Set([15, 249, 250, 251, 252, 253, 254, 255, 16])

interface Field {
  name: string
  /** MySQL's number for it. */
  type: number
  /** Bytes, not text. */
  binary: boolean
}
interface Answer {
  /** Null for a statement that gives no rows. */
  fields: Field[] | null
  rows: unknown[][]
  changed: number | null
}
/** One connection of a pool, whichever library it is from. */
interface Conn {
  threadId?: unknown
  /** One of my own statements. */
  plain(sql: string): Promise<unknown>
  /** Strings and bytes come as bytes, and the rest as text. */
  ask(sql: string, params?: unknown[]): Promise<Answer>
  release(): unknown
  destroy(): unknown
}

function toCell(v: unknown, { type, binary }: Field): Cell {
  if (v === null || v === undefined) return null
  if (v instanceof Uint8Array) {
    if (type === 16) return exact(BigInt(hex(v).replace('\\x', '0x')))
    if (STRING.has(type) && binary) return hex(v)
    return new TextDecoder().decode(v)
  }
  const s = String(v)
  if (INT.has(type)) return Number(s)
  if (type === 8) return exact(s)
  if (type === 4 || type === 5) return Number(s)
  return s
}

/** Runs steps on connections from `open`. `several` when they take more than one statement at once. */
function overPool(open: () => Promise<Conn>, several: boolean, rest: Pick<Driver, 'host' | 'database' | 'close'>): Driver {
  return {
    dialect: 'mysql',
    ...rest,
    async run(steps, { mode, timeout, sticky, signal }) {
      const c = await open()
      if (signal?.aborted) {
        c.release()
        throw signal.reason
      }
      const { stop, end } = stopper(async () => {
        const k = await open()
        return { query: () => k.plain(`KILL QUERY ${Number(c.threadId)}`), release: () => k.release() }
      })
      let bad = !!sticky
      let late = false
      let closing: Promise<unknown> = Promise.resolve()
      // The server has no limit that works for every statement in both MySQL and
      // MariaDB, so a late one is killed from another connection.
      const timer = setTimeout(() => {
        late = true
        stop()
      }, timeout)
      signal?.addEventListener('abort', stop)
      try {
        const out: Raw[] = []
        if (mode !== 'raw') await c.plain(mode === 'read' ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION')
        for (const s of steps) {
          // Such a pool would run `select 1; commit; delete ...` whole, and the transaction is what makes this a read.
          if (mode === 'read' && several && s.sql.includes(';')) throw new Error('This connection takes several statements at once, so a read can\'t have a semicolon in it, not even in quotes.')
          if (s.max !== undefined) await c.plain(`SET SESSION sql_select_limit = ${s.max}`)
          let a: Answer
          try {
            a = await c.ask(s.sql, s.params)
          } finally {
            if (s.max !== undefined) await c.plain('SET SESSION sql_select_limit = DEFAULT').catch(() => (bad = true))
          }
          const { fields, rows, changed } = a
          if (!fields) checkStep(s, changed)
          out.push({
            columns: fields?.map((f) => f.name) ?? [],
            types: fields?.map((f) => (f.binary && STRING.has(f.type) && f.type !== 16 ? 'binary' : (NAMES[f.type] ?? ''))) ?? [],
            rows: fields ? rows.map((r) => r.map((v, i) => toCell(v, fields[i]!))) : [],
            changed: fields ? null : changed,
          })
        }
        if (mode === 'write') await c.plain('COMMIT')
        // The answer is here; only the connection waits for the end of a read.
        if (mode === 'read') closing = c.plain('ROLLBACK').catch(() => (bad = true))
        return out
      } catch (e) {
        if (mode !== 'raw') await c.plain('ROLLBACK').catch(() => (bad = true))
        if (late) throw new Error(`Stopped after ${timeout / 1000} s.`)
        throw e
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        if (await end()) bad = true
        void closing.then(() => (bad ? c.destroy() : c.release()))
      }
    },
  }
}

/** Bytes for the string types: whether they are text is on the field, which arrives apart. */
const BYTES = /BLOB|STRING|VAR|BIT|GEOMETRY|CHAR|ENUM|SET/

/** `mysql2`, with callbacks or promises. */
export function mysql2(given: any): Driver {
  const pool = typeof given.promise === 'function' ? given.promise() : given
  const cfg = (given.pool ?? given).config?.connectionConfig ?? {}
  const typeCast = (field: any) => (BYTES.test(field.type) ? field.buffer() : field.string('utf8'))
  return overPool(async () => {
    const c = await pool.getConnection()
    return {
      threadId: c.threadId,
      plain: (sql) => c.query(sql),
      async ask(sql, values) {
        const [rows, fields] = await c.query({ sql, values, rowsAsArray: true, typeCast })
        if (!Array.isArray(rows) || !fields) return { fields: null, rows: [], changed: rows?.affectedRows ?? null }
        return { fields: fields.map((f: any) => ({ name: f.name, type: f.columnType ?? f.type, binary: f.characterSet === 63 })), rows, changed: null }
      },
      release: () => c.release(),
      destroy: () => c.destroy(),
    }
  }, !!cfg.multipleStatements, { host: cfg.host, database: cfg.database, close: () => pool.end() })
}

/** `mariadb`, the connector with promises. */
export function mariadb(pool: any, options: any = {}): Driver {
  const typeCast = (column: any) => (BYTES.test(column.type) ? column.buffer() : column.string())
  return overPool(async () => {
    const c = await pool.getConnection()
    return {
      threadId: c.threadId,
      plain: (sql) => c.query(sql),
      async ask(sql, params) {
        const [rows, fields] = await c.query({ sql, rowsAsArray: true, metaAsArray: true, checkDuplicate: false, typeCast }, params)
        if (!Array.isArray(rows)) return { fields: null, rows: [], changed: rows?.affectedRows ?? null }
        return { fields: fields.map((f: any) => ({ name: f.name(), type: f.columnType, binary: f.collation?.index === 63 })), rows, changed: null }
      },
      release: () => c.release(),
      destroy: () => c.destroy(),
    }
  }, !!options.multipleStatements, { host: options.host, database: options.database, close: () => pool.end() })
}
