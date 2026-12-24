/**
 * Stand-ins for two services that take SQL over HTTP. The clients are the real
 * ones, and so is the database behind: only the service between them is mine.
 */
import mysql from 'mysql2/promise'
import pg from 'pg'

/** What Neon's proxy does, for `neonConfig.fetchFunction`. */
export function neonProxy(uri: string): { fetch: (url: string, init: any) => Promise<Response>; close: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString: uri, max: 3 })
  const ask = async (c: pg.PoolClient, q: { query: string; params?: unknown[] }) => {
    const r = await c.query({ text: q.query, values: q.params ?? [], rowMode: 'array', types: { getTypeParser: () => (v: unknown) => v }, queryMode: 'extended' } as any)
    return { command: r.command, rowCount: r.rowCount, rows: r.rows, fields: r.fields }
  }
  return {
    async fetch(_url, { headers, body }) {
      const sent = JSON.parse(body)
      const h = new Headers(headers)
      const c = await pool.connect()
      try {
        if (!sent.queries) return Response.json(await ask(c, sent))
        await c.query(`BEGIN${h.get('neon-batch-read-only') === 'true' ? ' READ ONLY' : ''}`)
        const results = []
        for (const q of sent.queries) results.push(await ask(c, q))
        await c.query('COMMIT')
        return Response.json({ results })
      } catch (e: any) {
        await c.query('ROLLBACK').catch(() => {})
        return Response.json({ message: e.message, code: e.code, position: e.position, detail: e.detail, hint: e.hint }, { status: 400 })
      } finally {
        // Nothing a statement leaves behind is there for the next.
        c.release(true)
      }
    },
    close: () => pool.end(),
  }
}

const TYPES: Record<number, string> = { 1: 'INT8', 2: 'INT16', 3: 'INT32', 9: 'INT24', 8: 'INT64', 4: 'FLOAT32', 5: 'FLOAT64', 246: 'DECIMAL', 245: 'JSON', 7: 'TIMESTAMP', 10: 'DATE', 11: 'TIME', 12: 'DATETIME', 13: 'YEAR', 16: 'BIT', 253: 'VARCHAR', 254: 'CHAR', 252: 'TEXT' }
const BYTES: Record<number, string> = { 252: 'BLOB', 253: 'VARBINARY', 254: 'BINARY' }

/** What PlanetScale does, for the `fetch` of its client: a session is a connection that stays. */
export function planetscaleApi(uri: string): { fetch: (url: string, init: any) => Promise<any>; close: () => Promise<void> } {
  const pool = mysql.createPool({ uri, connectionLimit: 20 })
  const sessions = new Map<string, mysql.PoolConnection>()
  return {
    async fetch(_url, { body }) {
      const { query, session } = JSON.parse(body)
      const id = session?.id ?? crypto.randomUUID()
      let c = sessions.get(id)
      if (!c) sessions.set(id, (c = await pool.getConnection()))
      const send = (data: object) => new Response(JSON.stringify({ session: { id }, timing: 0.001, ...data }))
      try {
        const [rows, fields] = (await c.query({ sql: query, rowsAsArray: true, typeCast: (f: any) => f.buffer() } as any)) as any
        // A session ends with its transaction here, so the pool never runs dry.
        if (/^(commit|rollback)$/i.test(query)) {
          sessions.delete(id)
          c.destroy()
        }
        if (!Array.isArray(rows) || !fields) return send({ result: { rowsAffected: String(rows?.affectedRows ?? 0), insertId: '0' } })
        return send({
          result: {
            fields: fields.map((f: any) => ({ name: f.name, charset: f.characterSet, type: (f.characterSet === 63 && BYTES[f.columnType]) || TYPES[f.columnType] || 'VARCHAR' })),
            rows: rows.map((r: (Buffer | null)[]) => ({ lengths: r.map((v) => String(v ? v.length : -1)), values: Buffer.concat(r.filter((v) => v !== null)).toString('base64') })),
          },
        })
      } catch (e: any) {
        return send({ error: { message: `target: app.primary: vttablet: ${e.message} (errno ${e.errno})`, code: 'INVALID_ARGUMENT' } })
      }
    },
    async close() {
      for (const c of sessions.values()) c.destroy()
      await pool.end()
    },
  }
}
