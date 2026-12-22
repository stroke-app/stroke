/**
 * One database saved twice. Stroke and Stroke Nightly share the saved list, and
 * a file opened in both at the same time was filed once by each, so the list
 * showed the same row two times.
 *
 * Only exact copies are merged: the same database, name, workspace, login and
 * settings. A read-only twin or one with another name was made on purpose.
 */
import {
  SECRET_FIELDS, connectionTargetKey, getLastConnectionId, loadSavedConnections, removeConnection, secretsRead, secretsReady, setLastConnectionId, upsertConnection,
} from './connections.js'
import { loadSavedSnapshot, savedSnapshot } from './query-history.js'
import { moveConnectionRows } from './studio-db.js'

/** These differ between two copies without making them two connections. */
const OWN = new Set(['id', 'lastConnectedAt', 'pinned'])

/** @param {any} conn */
const isFile = (conn) => conn.type === 'sqlite' || conn.type === 'duckdb'

/** @param {any} conn @param {boolean} known @returns {string} '' when a copy of it can't be told for sure */
function fingerprint(conn, known) {
  const target = connectionTargetKey(conn)
  if (!target || conn.origin) return ''
  // A D1 row made by signing in keeps that sign-in's token, which lasts ten
  // minutes and is replaced on connect: no two rows ever have the same one.
  const signedIn = conn.type === 'd1' && conn.oauth
  // No password on the row can also mean the keychain has not answered.
  if (!known && !isFile(conn) && !signedIn && !SECRET_FIELDS.some((f) => conn[f])) return ''
  return JSON.stringify(Object.keys(conn).filter((k) => !OWN.has(k) && !(signedIn && k === 'apiToken') && conn[k] != null && conn[k] !== '' && conn[k] !== false).sort().map((k) => [k, conn[k]]))
}

/**
 * Which rows to drop, and the one that stays for each.
 * @param {any[]} list
 * @param {(id: string) => boolean} holdsWork saved queries, charts or dashboards are filed under this id
 * @param {boolean} [known] the keychain was read, so a row without a password has none
 * @returns {{ keep: string, drop: string }[]}
 */
export function exactCopies(list, holdsWork, known = false) {
  /** @type {Map<string, any[]>} */
  const groups = new Map()
  for (const c of list) {
    const key = fingerprint(c, known)
    if (key) groups.set(key, [...(groups.get(key) ?? []), c])
  }
  /** @type {{ keep: string, drop: string }[]} */
  const out = []
  for (const rows of groups.values()) {
    if (rows.length < 2) continue
    // The same one on every device, whichever was used last on each: a deletion
    // syncs, and two devices that kept different copies would lose both.
    const ids = rows.map((r) => r.id).sort()
    const busy = ids.filter(holdsWork)
    const keep = busy[0] ?? ids[0]
    for (const id of ids) if (id !== keep && !busy.includes(id)) out.push({ keep, drop: id })
  }
  return out
}

const LIBRARY = ['saved-charts', 'chart-groups', 'dashboards', 'saved-diagrams', 'query-folders']
/** One value per connection, kept on this device. */
const LOCAL = ['recent-tabs', 'last-schema']
/** One object for all connections, keyed `<id>::<database>`. */
const BY_DATABASE = ['stroke:sql-drafts', 'stroke:sql-tabs', 'stroke:open-tabs']

/** Give the editor text and open tabs filed under one id to another, after its own. @param {string} from @param {string} to */
function moveEditors(from, to) {
  for (const store of BY_DATABASE) {
    try {
      const all = JSON.parse(localStorage.getItem(store) ?? '{}')
      let moved = false
      for (const key of Object.keys(all)) {
        if (key !== from && !key.startsWith(`${from}::`)) continue
        const next = to + key.slice(from.length)
        if (!(next in all)) all[next] = all[key]
        else if (store === 'stroke:sql-tabs' && Array.isArray(all[next]) && Array.isArray(all[key])) all[next] = [...all[next], ...all[key].map((/** @type {any} */ t) => ({ ...t, active: false }))]
        else continue
        delete all[key]
        moved = true
      }
      if (moved) localStorage.setItem(store, JSON.stringify(all))
    } catch { /* unreadable: left as it is */ }
  }
}

/**
 * Merge exact copies. What this device keeps for a dropped row (history, schema
 * snapshots, editor tabs) moves to the one that stays.
 * @param {{ files?: boolean, openId?: string }} [opts] `files` looks at SQLite and
 *   DuckDB files only, which need no answer from the keychain. `openId` is the
 *   open connection: its copies wait for the next start.
 * @returns {Promise<number>} how many rows went
 */
export async function mergeExactCopies({ files = false, openId = '' } = {}) {
  const rows = () => loadSavedConnections().filter((c) => !files || isFile(c))
  if (!files) await secretsReady()
  if (!exactCopies(rows(), () => false, secretsRead()).length) return 0
  await loadSavedSnapshot()
  const queries = new Set(savedSnapshot().map((q) => q.connectionId))
  // Every connection that was opened has the built-in chart group.
  const has = (/** @type {string} */ key) => !['', '[]', '{}', '["Default"]'].includes(localStorage.getItem(key) ?? '')
  const pairs = exactCopies(rows(), (id) => queries.has(id) || LIBRARY.some((k) => has(`stroke:${k}:${id}`)), secretsRead())
  let gone = 0
  for (const { keep, drop } of pairs) {
    if (drop === openId || keep === openId) continue
    // Moved first: removing a connection clears what is filed under it.
    await moveConnectionRows(drop, keep)
    moveEditors(drop, keep)
    for (const k of LOCAL) {
      const v = localStorage.getItem(`stroke:${k}:${drop}`)
      if (v && !localStorage.getItem(`stroke:${k}:${keep}`)) localStorage.setItem(`stroke:${k}:${keep}`, v)
    }
    const list = loadSavedConnections()
    const a = list.find((c) => c.id === keep), b = list.find((c) => c.id === drop)
    if (!a || !b) continue
    if ((b.lastConnectedAt ?? 0) > (a.lastConnectedAt ?? 0)) upsertConnection({ ...a, lastConnectedAt: b.lastConnectedAt })
    const last = getLastConnectionId() === drop
    removeConnection(drop)
    if (last) setLastConnectionId(keep)
    gone++
  }
  return gone
}
