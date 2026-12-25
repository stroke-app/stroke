import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => { throw new Error('no tauri in tests') } }))
vi.mock('$lib/api.js', () => ({}))

const { startRelayHost, shareLink, STUDIO_ORIGIN } = await import('./studio-share.js')
const { seal, unseal } = await import('./relay-seal.js')

/** @type {FakeSocket[]} */
let sockets = []
class FakeSocket {
  /** @param {string} url */
  constructor(url) {
    this.url = url
    this.readyState = 0
    /** @type {string[]} */
    this.sent = []
    /** @type {any} */ this.onopen = null
    /** @type {any} */ this.onmessage = null
    /** @type {any} */ this.onclose = null
    sockets.push(this)
  }
  open() { this.readyState = 1; this.onopen?.() }
  /** @param {string} d */
  send(d) { this.sent.push(d) }
  close() { this.readyState = 3; this.onclose?.() }
  drop() { this.readyState = 3; this.onclose?.() }
}

const keyP = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
/** @param {FakeSocket} sock @param {number} id @param {string} path */
async function call(sock, id, path, body = {}) {
  sock.onmessage({ data: JSON.stringify({ id, ...(await seal(await keyP, { path, body })) }) })
}
/** @param {FakeSocket} sock */
async function replies(sock) {
  const key = await keyP
  return Promise.all(sock.sent.filter((s) => s.includes('"ct"')).map(async (s) => {
    const m = JSON.parse(s)
    return { id: m.id, ...(await unseal(key, m)) }
  }))
}
const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  sockets = []
  vi.stubGlobal('WebSocket', FakeSocket)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('shared link', () => {
  it('opens at studio.stroke.click, or at a local site under test', () => {
    expect(shareLink({ origin: STUDIO_ORIGIN, room: 'r', key: 'k' })).toBe('https://studio.stroke.click/#relay=r&key=k')
    expect(shareLink({ origin: 'http://localhost:3000', room: 'r', key: 'k' })).toBe('http://localhost:3000/studio#relay=r&key=k')
  })
})

describe('relay host loop', () => {
  it('stays stopped after stop: no reconnect', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const statuses = /** @type {string[]} */ ([])
    const host = startRelayHost({ origin: 'https://x.test', room: 'r', key: await keyP, secret: 's', routes: {}, onStatus: (s) => statuses.push(s) })
    sockets[0].open()
    host.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(sockets).toHaveLength(1)
    expect(statuses.at(-1)).toBe('offline')
  })

  it('reconnects with jittered backoff after a drop', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] })
    const host = startRelayHost({ origin: 'https://x.test', room: 'r', key: await keyP, secret: 's', routes: {} })
    sockets[0].open()
    sockets[0].drop()
    await vi.advanceTimersByTimeAsync(1_300)
    expect(sockets).toHaveLength(2)
    expect(sockets[1].url).toBe('wss://x.test/api/relay/r/host?secret=s')
    host.stop()
  })

  it('answers on the socket the call came in on, and 404s unknown routes', async () => {
    const host = startRelayHost({ origin: 'https://x.test', room: 'r', key: await keyP, secret: 's', routes: { '/ping': async (b) => ({ pong: b.n }) } })
    sockets[0].open()
    await call(sockets[0], 1, '/ping', { n: 7 })
    await call(sockets[0], 2, '/nope')
    await call(sockets[0], 3, 'constructor')
    await flush(); await flush()
    const r = await replies(sockets[0])
    expect(r.find((x) => x.id === 1)).toMatchObject({ status: 200, data: { pong: 7 } })
    expect(r.find((x) => x.id === 2)?.status).toBe(404)
    expect(r.find((x) => x.id === 3)?.status).toBe(404)
    host.stop()
  })

  it('limits work in flight and says busy past the queue', async () => {
    let running = 0
    let peak = 0
    /** @type {(() => void)[]} */
    const release = []
    const routes = {
      '/slow': () => new Promise((resolve) => {
        running++
        peak = Math.max(peak, running)
        release.push(() => { running--; resolve(1) })
      }),
    }
    const host = startRelayHost({ origin: 'https://x.test', room: 'r', key: await keyP, secret: 's', routes })
    sockets[0].open()
    for (let i = 0; i < 40; i++) await call(sockets[0], i, '/slow')
    await flush(); await flush()
    expect(peak).toBe(6)
    const busy = (await replies(sockets[0])).filter((x) => x.status === 503)
    expect(busy).toHaveLength(40 - 6 - 24)
    // Drain: every queued call still runs, never more than 6 at once.
    while (release.length) {
      release.shift()?.()
      await flush(); await flush(); await flush()
    }
    const ok = (await replies(sockets[0])).filter((x) => x.status === 200)
    expect(ok).toHaveLength(30)
    expect(peak).toBe(6)
    host.stop()
  })

  it('answers 504 when a route hangs, before the relay gives up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let entered = false
    const host = startRelayHost({ origin: 'https://x.test', room: 'r', key: await keyP, secret: 's', routes: { '/hang': () => { entered = true; return new Promise(() => {}) } } })
    sockets[0].open()
    await call(sockets[0], 9, '/hang')
    // WebCrypto settles on a real thread, outside the fake clock: wait for the
    // events themselves, not a fixed number of ticks (CI runners are slower).
    /** @param {() => boolean} done */
    const until = async (done) => {
      const end = performance.now() + 5000
      while (!done() && performance.now() < end) await new Promise((r) => setImmediate(r))
    }
    await until(() => entered)
    expect(entered).toBe(true)
    await vi.advanceTimersByTimeAsync(56_000)
    await until(() => sockets[0].sent.some((m) => m.includes('"ct"')))
    const r = await replies(sockets[0])
    expect(r[0]).toMatchObject({ id: 9, status: 504 })
    host.stop()
  })
})
