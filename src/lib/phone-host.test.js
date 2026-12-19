import { describe, expect, it } from 'vitest'
import { makePhoneRoutes, pairUrl } from './phone-host.js'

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
})
