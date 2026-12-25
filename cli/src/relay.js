// Share the studio beyond this machine (Labs). The local bridge only answers
// 127.0.0.1; a share holds one WebSocket open to a room on the relay at
// stroke.click, and a studio page on any device sends its calls there.
//
// Everything is end-to-end encrypted: AES-256-GCM with a key that exists only
// in the share link's #fragment, which no browser sends to a server. The relay
// sees the room id and ciphertext. The same scheme is in stroke-web
// (src/lib/relay/relay-crypto.ts) and the desktop app (src/lib/studio-share.js).

import crypto from 'node:crypto'

const subtle = crypto.webcrypto.subtle

/** @param {Uint8Array | Buffer} b */
export const toB64u = (b) => Buffer.from(b).toString('base64url')
/** @param {string} s */
export const fromB64u = (s) => new Uint8Array(Buffer.from(s, 'base64url'))

/** A fresh share: a room on the relay, the link's key, and the host's claim on the room. */
export function newShare() {
  return {
    room: toB64u(crypto.randomBytes(16)),
    key: toB64u(crypto.randomBytes(32)),
    secret: toB64u(crypto.randomBytes(32)),
  }
}

/**
 * Where shared links open: the studio at an address of its own. The relay itself
 * stays on stroke.click, and so do links to a studio on this machine (the bridge
 * answers only that origin). STROKE_STUDIO_URL replaces both, for testing.
 */
export const sharePage = () => process.env.STROKE_STUDIO_URL || 'https://studio.stroke.click/'

/** The link someone else opens. Everything after # stays in their browser. */
export function shareUrl({ studio = sharePage(), room, key }) {
  return `${studio}#${new URLSearchParams({ relay: room, key })}`
}

/** @param {string} key */
export async function importKey(key) {
  return subtle.importKey('raw', fromB64u(key), 'AES-GCM', false, ['encrypt', 'decrypt'])
}

/** @param {CryptoKey} key @param {unknown} value */
export async function seal(key, value) {
  const iv = crypto.randomBytes(12)
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.from(JSON.stringify(value)))
  return { iv: toB64u(iv), ct: toB64u(new Uint8Array(ct)) }
}

/** @param {CryptoKey} key @param {{ iv: string, ct: string }} sealed */
export async function open(key, sealed) {
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(sealed.iv) }, key, fromB64u(sealed.ct))
  return JSON.parse(Buffer.from(pt).toString('utf8'))
}

/**
 * Answer a room's calls until closed. Reconnects with backoff if the socket
 * drops (laptop sleep, Wi-Fi change); the link keeps working when it's back.
 * @param {{
 *   routes: Record<string, (body: any) => Promise<unknown>>,
 *   room: string, key: string, secret: string,
 *   base?: string,
 *   onStatus?: (status: 'online' | 'offline', detail?: string) => void,
 * }} o
 */
export async function startRelayHost({ routes, room, key, secret, base = 'https://stroke.click', onStatus = () => {} }) {
  if (typeof WebSocket !== 'function') {
    throw new Error(`Sharing needs Node 22 or newer (this is ${process.version}).`)
  }
  const cryptoKey = await importKey(key)
  const url = `${base.replace(/^http/, 'ws')}/api/relay/${room}/host?${new URLSearchParams({ secret })}`
  let closed = false
  let delay = 1000
  /** @type {WebSocket | null} */
  let ws = null
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let ping

  /** @param {{ id: number, iv: string, ct: string }} msg */
  const answer = async (msg) => {
    let reply
    try {
      const { path, body } = await open(cryptoKey, msg)
      const route = typeof path === 'string' ? routes[path] : undefined
      reply = route
        ? { status: 200, data: await route(body ?? {}) }
        : { status: 404, error: 'Not available in this shared studio.' }
    } catch (e) {
      reply = { status: 400, error: e instanceof Error ? e.message : String(e) }
    }
    try {
      ws?.send(JSON.stringify({ id: msg.id, ...(await seal(cryptoKey, reply)) }))
    } catch {
      // the socket went; the caller times out and retries
    }
  }

  const connect = () => {
    if (closed) return
    const sock = new WebSocket(url)
    ws = sock
    sock.addEventListener('open', () => {
      delay = 1000
      onStatus('online')
      clearInterval(ping)
      ping = setInterval(() => sock.readyState === 1 && sock.send('{"ping":1}'), 25_000)
    })
    sock.addEventListener('message', (ev) => {
      let msg
      try {
        msg = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (typeof msg?.id === 'number' && typeof msg.iv === 'string' && typeof msg.ct === 'string') void answer(msg)
    })
    sock.addEventListener('close', (ev) => {
      clearInterval(ping)
      if (ws !== sock || closed) return
      if (ev.code === 1008 || ev.code === 4003) {
        onStatus('offline', 'The relay refused this share.')
        return
      }
      onStatus('offline', 'Reconnecting')
      setTimeout(connect, delay)
      delay = Math.min(delay * 2, 30_000)
    })
    sock.addEventListener('error', () => {
      // 'close' follows and reconnects
    })
  }
  connect()

  return {
    close() {
      closed = true
      clearInterval(ping)
      try {
        ws?.close(1000, 'Stopped sharing')
      } catch {
        // already closed
      }
    },
  }
}

/**
 * Join a share's presence as its host, so this side can show everyone on the
 * link a table (`strokedb mcp`'s show_table, an agent saying "show me users").
 * Same protocol as the studio page (stroke-web src/lib/relay/presence.ts) and
 * the desktop app (src/lib/share-presence.js); every message is sealed.
 * @param {{ room: string, key: string, base?: string, name: string }} o
 */
export async function joinPresenceHost({ room, key, base = 'https://stroke.click', name }) {
  const cryptoKey = await importKey(key)
  const url = `${base.replace(/^http/, 'ws')}/api/relay/${room}/presence`
  // Violet, so an agent reads as a different kind of participant at a glance.
  const me = { name, color: '#8e4ec6', role: 'host' }
  /** @type {{ tab: string | null }} */
  const state = { tab: null }
  let closed = false
  let delay = 1000
  /** @type {WebSocket | null} */
  let ws = null
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let ping
  /** How many others are on the link right now (by sender id). */
  const here = new Set()

  /** @param {unknown} msg */
  const send = async (msg) => {
    const sock = ws
    if (!sock || sock.readyState !== 1) return false
    sock.send(JSON.stringify(await seal(cryptoKey, msg)))
    return true
  }
  const sendState = () => send({ t: 'state', ...me, tab: state.tab, cell: null, pointer: null, editing: null })

  const connect = () => {
    if (closed) return
    const sock = new WebSocket(url)
    ws = sock
    sock.addEventListener('open', () => {
      delay = 1000
      void sendState()
      void send({ t: 'hello' })
      clearInterval(ping)
      ping = setInterval(() => void sendState(), 20_000)
    })
    sock.addEventListener('message', async (ev) => {
      let raw
      try {
        raw = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (typeof raw?.gone === 'number') return void here.delete(raw.gone)
      if (typeof raw?.from !== 'number' || typeof raw.iv !== 'string' || typeof raw.ct !== 'string') return
      let msg
      try {
        msg = await open(cryptoKey, raw)
      } catch {
        return
      }
      if (msg?.t === 'state') here.add(raw.from)
      if (msg?.t === 'hello') void sendState()
    })
    sock.addEventListener('close', () => {
      clearInterval(ping)
      here.clear()
      if (closed || ws !== sock) return
      setTimeout(connect, delay)
      delay = Math.min(delay * 2, 30_000)
    })
    sock.addEventListener('error', () => {})
  }
  connect()

  return {
    /** People on the link now. */
    get here() {
      return here.size
    },
    /**
     * Show everyone on the link this table (`schema.table` or a bare name).
     * @param {string} table
     */
    async openTable(table) {
      state.tab = table
      await sendState()
      return send({ t: 'open', table })
    },
    close() {
      closed = true
      clearInterval(ping)
      try {
        ws?.close(1000, 'Stopped sharing')
      } catch {
        // already closed
      }
    },
  }
}
