/**
 * Stroke Pair, the desktop host: the phone app browses this computer's saved
 * connections through the stroke.click relay, from anywhere. Same protocol as
 * `strokedb pair` (cli/src/pair.js), so the phone treats both alike.
 *
 * The pairing (room, key, host secret) comes from the keychain vault through
 * `pair_pairing`, so a paired phone keeps working after a restart. The relay
 * sees the room id and ciphertext; the key is only in the QR's #fragment.
 *
 * Read-only, always: data routes are the shared studio's with `write: false`,
 * which runs every statement through `share_execute_sql` (the MCP access
 * classifier, then a read-only transaction). No edit route exists here.
 */

export const PAIR_VERSION = 1
const BRIDGE_VERSION = '0.2.0'
const DATA_ROUTES = ['/tables', '/columns', '/structure', '/rows', '/query']

/**
 * @typedef {{ hostId: string, room: string, key: string, secret: string }} Pairing
 * @typedef {{ id: string, name: string, engine: string, database: string, host: string }} PhoneConnection
 * @typedef {{
 *   hostName: string,
 *   connections: () => PhoneConnection[],
 *   activeId: () => string | null,
 *   open: (id: string) => Promise<void>,
 *   routesFor: (id: string) => Record<string, (b: any) => Promise<unknown>>,
 * }} PhoneHostDeps
 */

/**
 * The link the phone scans. Everything after # stays on the phone; opened in
 * a browser, stroke.click/pair says to scan it with the app instead.
 * @param {{ origin: string, pairing: Pairing, name: string }} o
 */
export function pairUrl({ origin, pairing, name }) {
  const q = new URLSearchParams({ v: String(PAIR_VERSION), host: pairing.hostId, room: pairing.room, key: pairing.key, name })
  return `${origin}/pair#${q}`
}

/**
 * The routes a paired phone may call. `/info` and `/connections` describe this
 * computer; the data routes act on the connection named by `connection`, which
 * Stroke opens first if another one is active (one connect at a time).
 * @param {PhoneHostDeps} deps
 * @returns {Record<string, (b: any) => Promise<unknown>>}
 */
export function makePhoneRoutes(deps) {
  /** @type {Promise<unknown>} */
  let queue = Promise.resolve()

  /** @param {any} body */
  const ready = (body) => {
    const list = deps.connections()
    const asked = typeof body?.connection === 'string' ? body.connection : null
    const id = asked ?? deps.activeId() ?? (list.length === 1 ? list[0].id : null)
    if (!id) return Promise.reject(new Error('Pick a database first.'))
    if (!list.some((c) => c.id === id)) return Promise.reject(new Error('That database is no longer in Stroke. Pull to refresh.'))
    // Calls queue behind an open in progress, so two phones (or two taps)
    // never race the switch.
    const step = queue.then(async () => {
      if (deps.activeId() !== id) await deps.open(id)
      return id
    })
    queue = step.catch(() => {})
    return step
  }

  /** @type {Record<string, (b: any) => Promise<unknown>>} */
  const routes = {
    '/info': async () => ({
      pair: PAIR_VERSION,
      bridge: BRIDGE_VERSION,
      hostName: deps.hostName,
      kind: 'desktop',
      readonly: true,
      connections: deps.connections().length,
    }),
    '/connections': async () => deps.connections().map((c) => ({ ...c, version: '' })),
  }
  for (const path of DATA_ROUTES) {
    routes[path] = async (body) => {
      const id = await ready(body)
      const route = deps.routesFor(id)[path]
      if (!route) throw new Error('Not available on a paired phone.')
      return route(body)
    }
  }
  return routes
}

/**
 * Serve paired phones until stopped. Resolves once the relay loop runs.
 * @param {PhoneHostDeps & { pairing: Pairing, origin: string, onStatus?: (s: 'connecting' | 'online' | 'offline') => void }} o
 */
export async function startPhoneHost(o) {
  const { startRelayHost } = await import('$lib/studio-share.js')
  const { fromB64u } = await import('$lib/relay-seal.js')
  const key = await crypto.subtle.importKey('raw', fromB64u(o.pairing.key), 'AES-GCM', false, ['encrypt', 'decrypt'])
  const host = startRelayHost({
    origin: o.origin,
    room: o.pairing.room,
    key,
    secret: o.pairing.secret,
    routes: makePhoneRoutes(o),
    onStatus: o.onStatus,
    notFound: 'Not available on a paired phone.',
  })
  return {
    link: pairUrl({ origin: o.origin, pairing: o.pairing, name: o.hostName }),
    stop: () => host.stop(),
  }
}
