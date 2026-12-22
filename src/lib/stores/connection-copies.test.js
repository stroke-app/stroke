import { describe, it, expect, beforeEach, vi } from 'vitest'

/** @type {any[]} */
let queries = []
/** @type {string[][]} */
const movedRows = []
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }))
vi.mock('./query-history.js', () => ({ loadSavedSnapshot: async () => {}, savedSnapshot: () => queries, clearQueryHistory: async () => {}, listSavedQueries: async () => [] }))
vi.mock('./studio-db.js', () => ({ STORES: {}, getStudioDb: async () => { throw new Error('none') }, moveConnectionRows: async (/** @type {string} */ a, /** @type {string} */ b) => { movedRows.push([a, b]) } }))

const map = new Map()
globalThis.localStorage = /** @type {any} */ ({
  getItem: (/** @type {string} */ k) => map.get(k) ?? null,
  setItem: (/** @type {string} */ k, /** @type {any} */ v) => void map.set(k, String(v)),
  removeItem: (/** @type {string} */ k) => void map.delete(k),
  key: (/** @type {number} */ i) => [...map.keys()][i] ?? null,
  get length() { return map.size },
})

const { exactCopies, mergeExactCopies } = await import('./connection-copies.js')
const { getLastConnectionId, loadSavedConnections, setLastConnectionId, upsertConnection } = await import('./connections.js')

const file = (/** @type {string} */ id, more = {}) => ({ id, type: 'sqlite', name: 'app', filePath: '/a/app.db', ...more })
const server = (/** @type {string} */ id, more = {}) => ({ id, type: 'postgres', name: 'prod', host: 'db', port: 5432, database: 'x', user: 'me', password: 'p', ...more })
const none = () => false

beforeEach(() => { map.clear(); queries = []; movedRows.length = 0 })

describe('exact copies of a saved connection', () => {
  it('keeps the same one whichever was used last', () => {
    expect(exactCopies([file('b', { lastConnectedAt: 1 }), file('a', { lastConnectedAt: 9 })], none)).toEqual([{ keep: 'a', drop: 'b' }])
    expect(exactCopies([file('b', { lastConnectedAt: 9 }), file('a', { lastConnectedAt: 1 })], none)).toEqual([{ keep: 'a', drop: 'b' }])
  })

  it('leaves rows that differ in anything a person set', () => {
    for (const more of [{ name: 'other' }, { workspaceId: 'w' }, { readOnly: true }, { color: 'red' }, { filePath: '/b/app.db' }]) {
      expect(exactCopies([file('a'), file('b', more)], none)).toEqual([])
    }
    expect(exactCopies([server('a'), server('b', { password: 'q' })], none)).toEqual([])
  })

  it('leaves servers without a password alone until the keychain was read', () => {
    const open = [server('a', { password: '' }), server('b', { password: '' })]
    expect(exactCopies(open, none)).toEqual([])
    expect(exactCopies(open, none, true)).toEqual([{ keep: 'a', drop: 'b' }])
    expect(exactCopies([server('a', { password: '' }), server('b')], none, true)).toEqual([])
    expect(exactCopies([server('a'), server('b')], none)).toHaveLength(1)
  })

  it('ignores the short token of a D1 sign-in, and no other token', () => {
    const d1 = (/** @type {string} */ id, more = {}) => ({ id, type: 'd1', name: 'app', accountId: 'x', databaseId: 'y', apiToken: id, ...more })
    expect(exactCopies([d1('a', { oauth: true }), d1('b', { oauth: true })], none)).toEqual([{ keep: 'a', drop: 'b' }])
    expect(exactCopies([d1('a'), d1('b')], none, true)).toEqual([])
    expect(exactCopies([d1('a', { oauth: true }), d1('b', { oauth: true, databaseId: 'z' })], none)).toEqual([])
  })

  it('keeps the one with saved work, and both when both have some', () => {
    expect(exactCopies([file('a'), file('b')], (id) => id === 'b')).toEqual([{ keep: 'b', drop: 'a' }])
    expect(exactCopies([file('a'), file('b')], () => true)).toEqual([])
  })

  it('moves what was filed under the dropped row', async () => {
    upsertConnection(/** @type {any} */ (file('a', { lastConnectedAt: 1 })))
    upsertConnection(/** @type {any} */ (file('b', { lastConnectedAt: 5 })))
    setLastConnectionId('b')
    for (const id of ['a', 'b']) localStorage.setItem(`stroke:chart-groups:${id}`, '["Default"]')
    localStorage.setItem('stroke:sql-tabs', JSON.stringify({ 'a::/a/app.db': [{ sql: 'one' }], 'b::/a/app.db': [{ sql: 'two', active: true }] }))
    localStorage.setItem('stroke:sql-drafts', JSON.stringify({ 'b::/a/app.db': 'two' }))
    expect(await mergeExactCopies({ files: true })).toBe(1)
    expect(loadSavedConnections().map((c) => [c.id, c.lastConnectedAt])).toEqual([['a', 5]])
    expect(getLastConnectionId()).toBe('a')
    expect(movedRows).toEqual([['b', 'a']])
    expect(JSON.parse(map.get('stroke:sql-tabs'))).toEqual({ 'a::/a/app.db': [{ sql: 'one' }, { sql: 'two', active: false }] })
    expect(JSON.parse(map.get('stroke:sql-drafts'))).toEqual({ 'a::/a/app.db': 'two' })
  })

  it('waits while one of them is open', async () => {
    upsertConnection(/** @type {any} */ (file('a')))
    upsertConnection(/** @type {any} */ (file('b')))
    expect(await mergeExactCopies({ files: true, openId: 'b' })).toBe(0)
    expect(loadSavedConnections()).toHaveLength(2)
  })
})
