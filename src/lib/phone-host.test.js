import { describe, expect, it, vi } from 'vitest'
import { makePhoneRoutes, pairUrl, OPEN_COOLDOWN_MS, OPEN_TIMEOUT_MS } from './phone-host.js'

const conns = [
  { id: 'a', name: 'Prod', engine: 'postgres', database: 'app', host: 'db.example.com' },
  { id: 'b', name: 'Local', engine: 'sqlite', database: 'dev.db', host: 'local file' },
]

/** A fake shell: `open` switches the active id after a tick, and records the calls. */
function shell(active = /** @type {string | null} */ ('a')) {
  const opened = /** @type {string[]} */ ([])
  const deps = {
    hostName: 'Laptop',
    connections: () => conns,
    activeId: () => active,
    open: async (/** @type {string} */ id) => {
      opened.push(id)
      await new Promise((r) => setTimeout(r, 5))
      if (id === 'broken') throw new Error('Connection refused')
      active = id
    },
    routesFor: (/** @type {string} */ id) => ({
      '/tables': async () => [{ on: id, active }],
      '/rows': async (/** @type {any} */ b) => ({ on: id, offset: b.offset }),
    }),
  }
  return { deps, opened }
}

describe('phone host routes', () => {
  it('describes the host like strokedb pair, read-only', async () => {
    const r = makePhoneRoutes(shell().deps)
    expect(await r['/info']({})).toEqual({ pair: 1, bridge: '0.2.0', hostName: 'Laptop', kind: 'desktop', readonly: true, connections: 2 })
    const list = /** @type {any[]} */ (await r['/connections']({}))
    expect(list.map((c) => c.id)).toEqual(['a', 'b'])
    expect(r['/update']).toBeUndefined()
    expect(r['/insert']).toBeUndefined()
    expect(r['/delete']).toBeUndefined()
  })

  it('answers on the active connection without switching', async () => {
    const { deps, opened } = shell('a')
    const r = makePhoneRoutes(deps)
    expect(await r['/tables']({ connection: 'a' })).toEqual([{ on: 'a', active: 'a' }])
    expect(await r['/tables']({})).toEqual([{ on: 'a', active: 'a' }])
    expect(opened).toEqual([])
  })

  it('opens the asked connection first, once, even for calls at the same time', async () => {
    const { deps, opened } = shell('a')
    const r = makePhoneRoutes(deps)
    const [t, p] = await Promise.all([r['/tables']({ connection: 'b' }), r['/rows']({ connection: 'b', offset: 50 })])
    expect(t).toEqual([{ on: 'b', active: 'b' }])
    expect(p).toEqual({ on: 'b', offset: 50 })
    expect(opened).toEqual(['b'])
  })

  it('refuses unknown connections and routes, and passes a failed open on', async () => {
    const { deps } = shell(null)
    const r = makePhoneRoutes(deps)
    await expect(r['/tables']({ connection: 'gone' })).rejects.toThrow(/no longer in Stroke/)
    await expect(r['/tables']({})).rejects.toThrow(/Pick a database/)
    await expect(r['/structure']({ connection: 'a' })).rejects.toThrow(/Not available/)
    const withBroken = makePhoneRoutes({ ...deps, connections: () => [...conns, { ...conns[0], id: 'broken' }] })
    await expect(withBroken['/tables']({ connection: 'broken' })).rejects.toThrow(/Connection refused/)
    // A failed open doesn't jam the queue.
    expect(await withBroken['/tables']({ connection: 'b' })).toEqual([{ on: 'b', active: 'b' }])
  })

  it('builds the same link as the CLI', () => {
    const link = pairUrl({ origin: 'https://stroke.click', pairing: { hostId: 'h'.repeat(16), room: 'r'.repeat(22), key: 'k'.repeat(43), secret: 's'.repeat(43) }, name: 'My Mac' })
    const u = new URL(link)
    expect(u.pathname).toBe('/pair')
    const q = new URLSearchParams(u.hash.slice(1))
    expect(Object.fromEntries(q)).toEqual({ v: '1', host: 'h'.repeat(16), room: 'r'.repeat(22), key: 'k'.repeat(43), name: 'My Mac' })
    expect(link).not.toContain('s'.repeat(43))
  })
  it('fails fast for a while after a failed open, then tries again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { deps } = shell(null)
      let opens = 0
      const r = makePhoneRoutes({
        ...deps,
        connections: () => [{ ...conns[0], id: 'broken' }],
        open: async () => { opens++; throw new Error('Connection refused') },
      })
      await expect(r['/tables']({ connection: 'broken' })).rejects.toThrow(/refused/)
      await expect(r['/tables']({ connection: 'broken' })).rejects.toThrow(/refused/)
      expect(opens).toBe(1)
      vi.advanceTimersByTime(OPEN_COOLDOWN_MS + 1)
      await expect(r['/tables']({ connection: 'broken' })).rejects.toThrow(/refused/)
      expect(opens).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up on an open that hangs, and the next call still runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      let active = /** @type {string | null} */ (null)
      const { deps } = shell(null)
      const r = makePhoneRoutes({
        ...deps,
        activeId: () => active,
        open: (id) => (id === 'a' ? new Promise(() => {}) : Promise.resolve().then(() => { active = id })),
      })
      const hung = r['/tables']({ connection: 'a' })
      const next = r['/tables']({ connection: 'b' })
      const both = Promise.allSettled([hung, next])
      await vi.advanceTimersByTimeAsync(OPEN_TIMEOUT_MS + 1)
      const [h, n] = await both
      expect(h.status).toBe('rejected')
      expect(n).toMatchObject({ status: 'fulfilled', value: [{ on: 'b' }] })
      expect(active).toBe('b')
    } finally {
      vi.useRealTimers()
    }
  })
})
