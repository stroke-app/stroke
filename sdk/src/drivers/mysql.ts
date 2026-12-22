import type { Cell } from '../protocol.ts'
import { checkStep, exact, hex, stopper, type Driver, type Raw } from './types.ts'

const NAMES: Record<number, string> = {
  0: 'decimal', 1: 'tinyint', 2: 'smallint', 3: 'int', 4: 'float', 5: 'double', 7: 'timestamp', 8: 'bigint', 9: 'mediumint', 10: 'date', 11: 'time',
  12: 'datetime', 13: 'year', 16: 'bit', 245: 'json', 246: 'decimal', 252: 'text', 253: 'varchar', 254: 'char',
}
const INT = new Set([1, 2, 3, 9, 13])
const STRING = new Set([15, 249, 250, 251, 252, 253, 254, 255, 16])

/** Bytes for the string types: whether they are text is on the field, which arrives apart. */
const typeCast = (field: any) => (/BLOB|STRING|VAR|BIT|GEOMETRY|CHAR/.test(field.type) ? field.buffer() : field.string('utf8'))

function toCell(v: unknown, f: any): Cell {
  if (v === null || v === undefined) return null
  const type: number = f.columnType ?? f.type
  if (v instanceof Uint8Array) {
    if (type === 16) return exact(BigInt(hex(v).replace('\\x', '0x')))
    if (STRING.has(type) && f.characterSet === 63) return hex(v)
    return new TextDecoder().decode(v)
  }
  const s = String(v)
  if (INT.has(type)) return Number(s)
  if (type === 8) return exact(s)
  if (type === 4 || type === 5) return Number(s)
  return s
}

/** `mysql2`, with callbacks or promises. */
export function mysql2(given: any): Driver {
  const pool = typeof given.promise === 'function' ? given.promise() : given
  const cfg = (given.pool ?? given).config?.connectionConfig ?? {}
  return {
    dialect: 'mysql',
    host: cfg.host,
    database: cfg.database,
    async run(steps, { mode, timeout, sticky, signal }) {
      const c = await pool.getConnection()
      if (signal?.aborted) {
        c.release()
        throw signal.reason
      }
      const { stop, end } = stopper(async () => {
        const k = await pool.getConnection()
        return { query: () => k.query(`KILL QUERY ${Number(c.threadId)}`), release: () => k.release() }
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
        if (mode !== 'raw') await c.query(mode === 'read' ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION')
        for (const s of steps) {
          // Such a pool would run `select 1; commit; delete ...` whole, and the transaction is what makes this a read.
          if (mode === 'read' && cfg.multipleStatements && s.sql.includes(';')) throw new Error('This connection takes several statements at once, so a read can\'t have a semicolon in it, not even in quotes.')
          if (s.max !== undefined) await c.query(`SET SESSION sql_select_limit = ${s.max}`)
          let answer
          try {
            answer = await c.query({ sql: s.sql, values: s.params, rowsAsArray: true, typeCast })
          } finally {
            if (s.max !== undefined) await c.query('SET SESSION sql_select_limit = DEFAULT').catch(() => (bad = true))
          }
          const [rows, fields] = answer
          if (Array.isArray(rows) && fields) {
            out.push({
              columns: fields.map((f: any) => f.name),
              types: fields.map((f: any) => (f.characterSet === 63 && STRING.has(f.columnType ?? f.type) && (f.columnType ?? f.type) !== 16 ? 'binary' : (NAMES[f.columnType ?? f.type] ?? ''))),
              rows: rows.map((r: unknown[]) => r.map((v, i) => toCell(v, fields[i]))),
              changed: null,
            })
          } else {
            const n = (rows as any)?.affectedRows ?? null
            checkStep(s, n)
            out.push({ columns: [], types: [], rows: [], changed: n })
          }
        }
        if (mode === 'write') await c.query('COMMIT')
        // The answer is here; only the connection waits for the end of a read.
        if (mode === 'read') closing = c.query('ROLLBACK').catch(() => (bad = true))
        return out
      } catch (e) {
        if (mode !== 'raw') await c.query('ROLLBACK').catch(() => (bad = true))
        if (late) throw new Error(`Stopped after ${timeout / 1000} s.`)
        throw e
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        if (await end()) bad = true
        void closing.then(() => (bad ? c.destroy() : c.release()))
      }
    },
    close: () => pool.end(),
  }
}
