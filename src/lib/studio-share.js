/**
 * Share a connection as a web studio (Labs). The app answers the studio's
 * calls itself, on the connection it already has open, through the relay at
 * stroke.click: no strokedb, no Node, nothing to install on either side.
 *
 * Everything is end-to-end encrypted: AES-256-GCM with a key that exists only
 * in the share link's #fragment, which no browser sends to a server. The relay
 * sees the room id and ciphertext. Same scheme as strokedb (cli/src/relay.js)
 * and the studio page (stroke-web src/lib/relay/relay-crypto.ts).
 *
 * A read-only share runs every statement through `share_execute_sql`, which
 * is the MCP server's path: the access classifier, then the engine's read-only
 * transaction. Its links have no edit routes at all.
 */
import { invoke } from '@tauri-apps/api/core'
import { listSchemas, listTables, getTableColumnStructure, listIndexes, updateTableCell, insertTableRow, deleteTableRows } from '$lib/api.js'
import { odbcFlat } from '$lib/sql-ident.js'
import { studioEngine, studioQuote, studioPageSql } from '$lib/studio-sql.js'
import { engineLabel } from '$lib/db-capabilities.js'
import { joinPresence } from '$lib/share-presence.js'
import { toB64u, fromB64u, rand, seal, unseal } from '$lib/relay-seal.js'

export const STUDIO_ORIGIN = 'https://stroke.click'
/** Where a shared link opens: the studio at its own address. The relay stays on stroke.click. */
const SHARE_PAGE = 'https://studio.stroke.click/'

/** @param {{ origin: string, room: string, key: string }} o */
export function shareLink({ origin, room, key }) {
  const page = origin === STUDIO_ORIGIN ? SHARE_PAGE : `${origin}/studio`
  return `${page}#${new URLSearchParams({ relay: room, key })}`
}
const VERSION = '0.2.0'
const FEATURES = ['structure', 'where', 'edit', 'rowCounts']

export { studioEngine }

const SYSTEM_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'pg_toast', 'mysql', 'performance_schema', 'sys', 'crdb_internal', 'pg_extension'])

// ── the studio's routes, on the app's connection ────────────────────────────

/**
 * @param {{
 *   engine: string, label?: string,
 *   name: string, database: string, host: string,
 *   write: boolean,
 *   isLive: () => boolean,
 * }} o
 */
export function makeRoutes({ engine, label, name, database, host, write, isLive }) {
  const q = (/** @type {string} */ id) => studioQuote(engine, id)
  // Bare names where the engine has no schema to put in front: SQLite and its
  // kin, GoogleSQL Spanner's unnamed schema, a flat ODBC database.
  const bare = (/** @type {string} */ schema) =>
    engine === 'sqlite' || (engine === 'spanner' && schema === 'default') || (engine === 'odbc' && odbcFlat())
  const from = (/** @type {string} */ schema, /** @type {string} */ table) => (bare(schema) ? q(table) : `${q(schema)}.${q(table)}`)
  const str = (/** @type {unknown} */ v) => {
    if (typeof v !== 'string') throw new Error('Expected a string')
    return v
  }
  /** @param {string} sql @returns {Promise<{ columns: string[], rows: unknown[][], rowCount: number }>} */
  const run = async (sql) => {
    const r = JSON.parse(/** @type {string} */ (await invoke('share_execute_sql', { sql, readOnly: !write })))
    const columns = /** @type {string[]} */ (r.columns ?? [])
    const rows = (r.rows ?? []).map((/** @type {any} */ row) => (Array.isArray(row) ? row : columns.map((c) => row?.[c])))
    return { columns, rows, rowCount: Number(r.row_count ?? rows.length) }
  }
  const guard = () => {
    if (!isLive()) throw new Error('The shared database isn\'t open in Stroke right now.')
  }

  /** @type {Record<string, (b: any) => Promise<unknown>>} */
  const routes = {
    '/info': async () => ({
      engine,
      database,
      host,
      version: '',
      label: label || engineLabel(engine),
      quote: studioQuote(engine, 'x').slice(0, 1),
      name,
      bridge: VERSION,
      features: write ? FEATURES : [...FEATURES.filter((f) => f !== 'edit'), 'readonly'],
      shared: true,
      readonly: !write,
    }),
    '/tables': async () => {
      const schemas = engine === 'sqlite' ? ['main'] : (/** @type {string[]} */ (await listSchemas())).filter((s) => !SYSTEM_SCHEMAS.has(s))
      const out = []
      for (const schema of schemas) {
        const list = /** @type {any[]} */ (await listTables(schema))
        for (const t of list) {
          out.push({
            schema,
            name: t.name,
            kind: /view/.test(String(t.kind)) ? 'view' : 'table',
            rows: Number(t.rowCount) >= 0 ? Number(t.rowCount) : null,
          })
        }
      }
      return out
    },
    '/columns': async (b) => {
      const cols = /** @type {any[]} */ (await getTableColumnStructure(str(b.schema), str(b.table)))
      return cols.map((c) => ({ name: c.name, type: c.dataType, nullable: !!c.isNullable, primaryKey: !!c.isPrimaryKey, default: c.columnDefault ?? null }))
    },
    '/structure': async (b) => {
      const schema = str(b.schema)
      const table = str(b.table)
      const cols = /** @type {any[]} */ (await getTableColumnStructure(schema, table))
      const idx = /** @type {any[]} */ (await listIndexes(schema, table).catch(() => []))
      return {
        columns: cols.map((c) => ({ name: c.name, type: c.dataType, nullable: !!c.isNullable, primaryKey: !!c.isPrimaryKey, default: c.columnDefault ?? null })),
        indexes: idx
          .filter((i) => !i.tableName || i.tableName === table)
          .map((i) => ({ name: i.name, columns: String(i.columns || '').split(',').map((s) => s.trim()).filter(Boolean), unique: !!i.isUnique, primary: !!i.isPrimary })),
        foreignKeys: cols
          .filter((c) => c.foreignKey)
          .map((c) => {
            const parts = String(c.foreignKey).split('.')
            const refColumn = parts.pop() ?? ''
            const refTable = parts.pop() ?? ''
            return { name: c.fkConstraintName || `fk_${c.name}`, columns: [c.name], refSchema: parts.join('.') || schema, refTable, refColumns: [refColumn] }
          }),
      }
    },
    '/rows': async (b) => {
      guard()
      const schema = str(b.schema)
      const table = str(b.table)
      const limit = Math.min(Math.max(Number(b.limit) || 100, 1), 1000)
      const offset = Math.max(Number(b.offset) || 0, 0)
      const where = typeof b.where === 'string' && b.where.trim() ? ` WHERE ${b.where}` : ''
      const order = b.sort && typeof b.sort.column === 'string' ? ` ORDER BY ${q(b.sort.column)} ${b.sort.dir === 'desc' ? 'DESC' : 'ASC'}` : ''
      const base = `SELECT * FROM ${from(schema, table)}${where}`
      // An ODBC database's paging isn't known here: LIMIT first, then OFFSET/FETCH.
      const page = await run(studioPageSql(engine, base, order, limit, offset)).catch((e) =>
        engine === 'odbc' ? run(studioPageSql(engine, base, order, limit, offset, true)) : Promise.reject(e),
      )
      const count = await run(`SELECT COUNT(*) AS n FROM ${from(schema, table)}${where}`)
      return { columns: page.columns, rows: page.rows, rowCount: page.rows.length, total: Number(count.rows[0]?.[0] ?? 0), estimated: false }
    },
    '/query': async (b) => {
      guard()
      const t = performance.now()
      const r = await run(str(b.sql))
      return { columns: r.columns, rows: r.rows, rowCount: r.rowCount, command: '', durationMs: Math.round(performance.now() - t) }
    },
  }
  if (write) {
    routes['/update'] = async (b) => {
      guard()
      for (const [column, value] of Object.entries(b.set ?? {})) await updateTableCell(str(b.schema), str(b.table), b.key, column, value)
      return { rowCount: 1 }
    }
    routes['/insert'] = async (b) => {
      guard()
      await insertTableRow(str(b.schema), str(b.table), b.values ?? {})
      return { rowCount: 1 }
    }
    routes['/delete'] = async (b) => {
      guard()
      const n = await deleteTableRows(str(b.schema), str(b.table), Array.isArray(b.keys) ? b.keys : [])
      return { rowCount: Number(n) || 0 }
    }
  }
  return routes
}

// ── the share ───────────────────────────────────────────────────────────────

/**
 * Start sharing. Resolves once the link exists; `onStatus` reports the relay
 * connection as it comes and goes (sleep, Wi-Fi), and it reconnects by itself.
 * @param {{
 *   engine: string, label?: string,
 *   name: string, database: string, host: string,
 *   write: boolean,
 *   isLive: () => boolean,
 *   onStatus?: (s: 'connecting' | 'online' | 'offline') => void,
 *   origin?: string,
 *   me?: string,
 * }} o
 */
export async function startShare(o) {
  const origin = o.origin ?? STUDIO_ORIGIN
  const room = toB64u(rand(16))
  const keyText = toB64u(rand(32))
  const secret = toB64u(rand(32))
  const key = await crypto.subtle.importKey('raw', fromB64u(keyText), 'AES-GCM', false, ['encrypt', 'decrypt'])
  const host = startRelayHost({ origin, room, key, secret, routes: makeRoutes(o), onStatus: o.onStatus })
  // Who else has the link open, and where: shown on this side's grid too.
  const presence = joinPresence({ origin, room, key, name: o.me || 'Host', role: 'host' })
  // The console everyone on the link can edit together, this side included.
  // Yjs loads only once something is shared.
  const { createSharedConsole } = await import('$lib/share-console.js')
  const sharedConsole = createSharedConsole(presence, { name: o.me || 'Host', color: presence.color })

  return {
    link: shareLink({ origin, room, key: keyText }),
    write: o.write,
    presence,
    sharedConsole,
    stop() {
      sharedConsole.stop()
      presence.stop()
      host.stop()
    },
  }
}

// ── the relay host loop ─────────────────────────────────────────────────────

const RECONNECT_MIN_MS = 1000
const RECONNECT_MAX_MS = 30_000
/** Under the relay's own 60 s call timeout, so the caller gets a real answer. */
const ROUTE_TIMEOUT_MS = 55_000
const MAX_ACTIVE = 6
/** The relay holds 32 calls per room; past this many queued, say busy. */
const MAX_WAITING = 24

/**
 * Hold the host side of a relay room: answer each sealed call with `routes`,
 * reconnect after sleep or a Wi-Fi drop, and report the state on `onStatus`.
 * Shared with the phone host (phone-host.js), which keeps one room for good.
 * @param {{
 *   origin: string, room: string, key: CryptoKey, secret: string,
 *   routes: Record<string, (b: any) => Promise<unknown>>,
 *   onStatus?: (s: 'connecting' | 'online' | 'offline') => void,
 *   notFound?: string,
 * }} o
 */
export function startRelayHost({ origin, room, key, secret, routes, onStatus = () => {}, notFound = 'Not available in this shared studio.' }) {
  const url = `${origin.replace(/^http/, 'ws')}/api/relay/${room}/host?${new URLSearchParams({ secret })}`
  let closed = false
  let delay = RECONNECT_MIN_MS
  /** @type {WebSocket | null} */
  let ws = null
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let ping
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retry
  // Backpressure: a few routes run at once, the rest wait their turn, and past
  // that the caller hears "busy" at once instead of timing out in a queue.
  let active = 0
  /** @type {(() => void)[]} */
  const waiting = []

  /** @param {unknown} msgPath @param {any} body */
  const run = async (msgPath, body) => {
    const route = typeof msgPath === 'string' && Object.hasOwn(routes, msgPath) ? routes[msgPath] : undefined
    if (!route) return { status: 404, error: notFound }
    // Liveness: answer before the relay gives up on the call (60 s), even if
    // the route is stuck behind a prompt on this computer.
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ status: 504, error: 'This took too long on the computer. Try again.' }), ROUTE_TIMEOUT_MS)
    })
    try {
      return await Promise.race([Promise.resolve(route(body ?? {})).then((data) => ({ status: 200, data })), late])
    } finally {
      clearTimeout(timer)
    }
  }

  /** @param {WebSocket} sock @param {{ id: number, iv: string, ct: string }} msg */
  const answer = async (sock, msg) => {
    if (active >= MAX_ACTIVE) {
      if (waiting.length >= MAX_WAITING) {
        await reply(sock, msg.id, { status: 503, error: 'The computer is busy. Try again in a moment.' })
        return
      }
      await new Promise((/** @type {(v?: unknown) => void} */ go) => waiting.push(go))
    }
    active++
    let out
    try {
      const { path, body } = await unseal(key, msg)
      out = await run(path, body)
    } catch (e) {
      out = { status: 400, error: e instanceof Error ? e.message : String(e) }
    } finally {
      active--
      waiting.shift()?.()
    }
    await reply(sock, msg.id, out)
  }

  /** Reply on the socket the call came in on: ids belong to that connection. @param {WebSocket} sock @param {number} id @param {unknown} out */
  const reply = async (sock, id, out) => {
    try {
      const sealed = await seal(key, out)
      if (sock.readyState === 1) sock.send(JSON.stringify({ id, ...sealed }))
    } catch { /* the socket went; the caller retries */ }
  }

  const schedule = () => {
    clearTimeout(retry)
    // Full jitter: after a relay restart every host comes back spread out
    // rather than all in the same second.
    retry = setTimeout(connect, RECONNECT_MIN_MS / 4 + Math.random() * delay)
    delay = Math.min(delay * 2, RECONNECT_MAX_MS)
  }

  // Back on the network: try now instead of waiting out the backoff.
  const onOnline = () => {
    if (closed || ws?.readyState === 1 || ws?.readyState === 0) return
    delay = RECONNECT_MIN_MS
    clearTimeout(retry)
    connect()
  }
  if (typeof window !== 'undefined') window.addEventListener('online', onOnline)

  const connect = () => {
    if (closed) return
    onStatus('connecting')
    const sock = new WebSocket(url)
    ws = sock
    sock.onopen = () => {
      delay = RECONNECT_MIN_MS
      onStatus('online')
      clearInterval(ping)
      ping = setInterval(() => sock.readyState === 1 && sock.send('{"ping":1}'), 25_000)
    }
    sock.onmessage = (ev) => {
      let msg
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (typeof msg?.id === 'number' && typeof msg.iv === 'string' && typeof msg.ct === 'string') void answer(sock, msg)
    }
    sock.onclose = () => {
      clearInterval(ping)
      if (ws !== sock || closed) return
      onStatus('offline')
      schedule()
    }
  }
  connect()

  return {
    stop() {
      closed = true
      if (typeof window !== 'undefined') window.removeEventListener('online', onOnline)
      clearInterval(ping)
      clearTimeout(retry)
      try { ws?.close(1000, 'Stopped sharing') } catch { /* closed */ }
      onStatus('offline')
    },
  }
}
