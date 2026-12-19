// Stroke Pair: keep this machine's databases reachable from the Stroke phone
// app, from anywhere, through the relay at stroke.click.
//
//   npx strokedb pair [connection...]
//
// It prints a link and a QR code. The phone scans it once and keeps it: the
// pairing (relay room, room key and the room's host secret) is saved in
// ~/.config/strokedb/pair.json, so restarting this command, or the server it
// runs on, doesn't break the phone. `--reset` makes a new pairing and cuts
// every paired phone off.
//
// Read-only, always: each database gets its own read-only connection (the
// same one `--share` uses), and the routes have no way to write. The relay
// sees the room id and ciphertext only; the key is in the link's #fragment.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeRoutes, BRIDGE_VERSION } from './bridge.js'
import { startRelayHost, toB64u } from './relay.js'

export const PAIR_VERSION = 1

/**
 * @typedef {{ id: string, name: string, engine: import('./engines.js').Engine }} PairedDb
 * @typedef {{ hostId: string, room: string, key: string, secret: string }} Pairing
 */

/** Where the pairing lives: $XDG_CONFIG_HOME/strokedb, else ~/.config/strokedb. */
export function configDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config')
  return path.join(base, 'strokedb')
}

/** A fresh pairing: a stable host id, a relay room, its key and the host's claim on it. */
export function newPairing() {
  return {
    hostId: toB64u(crypto.randomBytes(12)),
    room: toB64u(crypto.randomBytes(16)),
    key: toB64u(crypto.randomBytes(32)),
    secret: toB64u(crypto.randomBytes(32)),
  }
}

/** @param {unknown} v @returns {v is Pairing} */
function isPairing(v) {
  const p = /** @type {Record<string, unknown>} */ (v ?? {})
  return ['hostId', 'room', 'key', 'secret'].every((k) => typeof p[k] === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(/** @type {string} */ (p[k])))
}

/**
 * The saved pairing, or a new one saved for next time. The file holds the
 * room key, so only this user can read it (0600 in a 0700 folder).
 * @param {{ dir?: string, reset?: boolean }} [o]
 * @returns {{ pairing: Pairing, file: string, created: boolean }}
 */
export function loadPairing({ dir = configDir(), reset = false } = {}) {
  const file = path.join(dir, 'pair.json')
  if (!reset) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (isPairing(saved)) return { pairing: saved, file, created: false }
    } catch {
      // missing or unreadable: make a new one
    }
  }
  const pairing = newPairing()
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(pairing, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, file)
  return { pairing, file, created: true }
}

/**
 * The link the phone scans. Everything after # stays on the device that
 * opens it; opened in a browser, stroke.click/pair says to scan it instead.
 * @param {{ origin: string, pairing: Pairing, name: string }} o
 */
export function pairUrl({ origin, pairing, name }) {
  const q = new URLSearchParams({ v: String(PAIR_VERSION), host: pairing.hostId, room: pairing.room, key: pairing.key, name })
  return `${origin}/pair#${q}`
}

/** A short, stable id for a database, from its connection string (never the string itself). */
export function dbId(uri) {
  return crypto.createHash('sha256').update(uri).digest('base64url').slice(0, 12)
}

/**
 * The routes a paired phone may call. `/info` and `/connections` describe
 * this host; every other route is the shared studio's read-only route on the
 * database named by `connection` (optional when there is only one).
 * @param {{ dbs: PairedDb[], hostName: string }} o
 * @returns {Record<string, (body: any) => Promise<unknown>>}
 */
export function makePairRoutes({ dbs, hostName }) {
  const byId = new Map(dbs.map((d) => [d.id, { ...d, routes: makeRoutes({ engine: d.engine, name: d.name, shared: true, write: false }) }]))
  /** @param {any} body */
  const pick = (body) => {
    const id = typeof body?.connection === 'string' ? body.connection : null
    const db = id ? byId.get(id) : byId.size === 1 ? [...byId.values()][0] : undefined
    if (!db) throw new Error(id ? 'That database is no longer on this host. Pull to refresh.' : 'Pick a database first.')
    return db
  }
  /** @type {Record<string, (body: any) => Promise<unknown>>} */
  const routes = {
    '/info': async () => ({
      pair: PAIR_VERSION,
      bridge: BRIDGE_VERSION,
      hostName,
      kind: 'server',
      readonly: true,
      connections: byId.size,
    }),
    '/connections': async () =>
      Promise.all(
        [...byId.values()].map(async (d) => {
          const info = await d.engine.info().catch(() => null)
          return {
            id: d.id,
            name: d.name,
            engine: d.engine.engine,
            database: info?.database ?? '',
            host: info?.host ?? '',
            version: info?.version ?? '',
          }
        }),
      ),
  }
  for (const path of ['/tables', '/columns', '/structure', '/rows', '/query']) {
    routes[path] = async (body) => {
      const route = pick(body).routes[path]
      if (!route) throw new Error('Not available on a paired phone.')
      return route(body)
    }
  }
  return routes
}

/**
 * Serve paired phones until closed.
 * @param {{ dbs: PairedDb[], hostName: string, pairing: Pairing, base: string, onStatus?: (s: 'online' | 'offline', detail?: string) => void }} o
 */
export function startPairHost({ dbs, hostName, pairing, base, onStatus }) {
  return startRelayHost({
    routes: makePairRoutes({ dbs, hostName }),
    room: pairing.room,
    key: pairing.key,
    secret: pairing.secret,
    base,
    onStatus,
  })
}
