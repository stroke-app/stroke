import type { Cell } from '../protocol.ts'
import { fill } from '../sql.ts'
import { checkStep, exact, hex, type Driver, type Raw } from './types.ts'

const NAMES: Record<string, string> = {
  INT8: 'tinyint', UINT8: 'tinyint', INT16: 'smallint', UINT16: 'smallint', INT24: 'mediumint', UINT24: 'mediumint', INT32: 'int', UINT32: 'int', INT64: 'bigint', UINT64: 'bigint',
  FLOAT32: 'float', FLOAT64: 'double', VARBINARY: 'binary', BLOB: 'binary', BINARY: 'binary',
}
const BYTES = /^(VARBINARY|BLOB|BINARY|BIT|GEOMETRY)$/

/** The driver gives every value as a string with one character for each byte. */
function cast({ type, charset }: { type: string; charset?: number }, v: string | null): Cell {
  if (v === null || v === undefined) return null
  if (/^U?INT64$/.test(type)) return exact(v)
  if (/^(U?INT(8|16|24|32)|YEAR|FLOAT(32|64))$/.test(type)) return Number(v)
  const bytes = Uint8Array.from(v, (c) => c.charCodeAt(0))
  if (type === 'BIT') return exact(BigInt(hex(bytes).replace('\\x', '0x')))
  return BYTES.test(type) && (charset ?? 63) === 63 ? hex(bytes) : new TextDecoder().decode(bytes)
}

/** A value in the SQL itself: since its version 2 the driver takes no parameters. As bytes a text has no quotes to escape. */
function literal(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v)
  const bytes = v instanceof Uint8Array ? v : new TextEncoder().encode(String(v))
  return `${v instanceof Uint8Array ? '' : '_utf8mb4 '}X'${hex(bytes).slice(2)}'`
}

const options = { as: 'array', cast }

/** `Client` from `@planetscale/database`: MySQL over HTTP, one session for each run. */
export function planetscale(client: any): Driver {
  let host = client.config?.host
  try {
    host ??= new URL(client.config.url).hostname
  } catch { /* made from separate fields */ }
  return {
    dialect: 'mysql',
    host,
    async run(steps, { mode }) {
      const c = client.connection()
      const out: Raw[] = []
      try {
        if (mode !== 'raw') await c.execute(mode === 'read' ? 'START TRANSACTION READ ONLY' : 'BEGIN')
        for (const s of steps) {
          if (s.max !== undefined) await c.execute(`SET SESSION sql_select_limit = ${s.max}`)
          const sql = fill(s.sql, 'mysql', (s.params ?? []).map(literal))
          // Version 1 has its options one place further.
          const r = await (c.execute.length > 1 ? c.execute(sql, options) : c.execute(sql, null, options))
          if (s.max !== undefined) await c.execute('SET SESSION sql_select_limit = DEFAULT')
          const changed = r.headers.length ? null : r.rowsAffected
          if (changed !== null) checkStep(s, changed)
          out.push({ columns: r.headers, types: r.fields.map((f: any) => NAMES[f.type] ?? f.type.toLowerCase()), rows: r.rows, changed })
        }
        if (mode === 'write') await c.execute('COMMIT')
        if (mode === 'read') await c.execute('ROLLBACK')
        return out
      } catch (e) {
        if (mode !== 'raw') await c.execute('ROLLBACK').catch(() => {})
        throw e
      }
    },
  }
}
