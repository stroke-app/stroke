import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { loadPairing, pairUrl, makePairRoutes, dbId, configDir } from '../src/pair.js'
import { openSqlite } from '../src/engines.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'strokedb-pair-'))

/** A SQLite file with `n` orders. */
function fixture(dir, name, n) {
  const file = path.join(dir, name)
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT NOT NULL, total REAL)')
  const ins = db.prepare('INSERT INTO orders (id, customer, total) VALUES (?, ?, ?)')
  db.exec('BEGIN')
  for (let i = 1; i <= n; i++) ins.run(i, `customer-${i % 50}`, i * 1.5)
  db.exec('COMMIT')
  db.close()
  return file
}

test('configDir: XDG_CONFIG_HOME, else ~/.config', () => {
  assert.equal(configDir({ XDG_CONFIG_HOME: '/x/cfg' }), path.join('/x/cfg', 'strokedb'))
  assert.equal(configDir({}), path.join(os.homedir(), '.config', 'strokedb'))
})

test('loadPairing: saved once, reused, private, replaced by reset', () => {
  const dir = path.join(tmp(), 'strokedb')
  const first = loadPairing({ dir })
  assert.equal(first.created, true)
  for (const k of ['hostId', 'room', 'key', 'secret']) assert.match(first.pairing[k], /^[A-Za-z0-9_-]{16,64}$/)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(first.file).mode & 0o777, 0o600)
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  }
  const again = loadPairing({ dir })
  assert.equal(again.created, false)
  assert.deepEqual(again.pairing, first.pairing)
  const reset = loadPairing({ dir, reset: true })
  assert.equal(reset.created, true)
  assert.notEqual(reset.pairing.key, first.pairing.key)
  assert.notEqual(reset.pairing.room, first.pairing.room)
  // A damaged file is replaced, not trusted.
  fs.writeFileSync(first.file, '{"room":"x"}')
  assert.equal(loadPairing({ dir }).created, true)
})

test('pairUrl: everything in the fragment', () => {
  const pairing = { hostId: 'h'.repeat(16), room: 'r'.repeat(22), key: 'k'.repeat(43), secret: 's'.repeat(43) }
  const url = new URL(pairUrl({ origin: 'https://stroke.click', pairing, name: 'db box' }))
  assert.equal(url.origin + url.pathname, 'https://stroke.click/pair')
  assert.equal(url.search, '')
  const q = new URLSearchParams(url.hash.slice(1))
  assert.equal(q.get('v'), '1')
  assert.equal(q.get('host'), pairing.hostId)
  assert.equal(q.get('room'), pairing.room)
  assert.equal(q.get('key'), pairing.key)
  assert.equal(q.get('name'), 'db box')
  assert.equal(q.get('secret'), null, 'the host secret never leaves this machine')
})

test('dbId: stable, short, not the connection string', () => {
  assert.equal(dbId('postgres://a:secret@h/db'), dbId('postgres://a:secret@h/db'))
  assert.notEqual(dbId('postgres://a@h/one'), dbId('postgres://a@h/two'))
  assert.equal(dbId('postgres://a:secret@h/db').length, 12)
  assert.ok(!dbId('postgres://a:secret@h/db').includes('secret'))
})

test('makePairRoutes: one host, several databases, read-only', async () => {
  const dir = tmp()
  const shop = await openSqlite(fixture(dir, 'shop.db', 250), { readOnly: true })
  const logs = await openSqlite(fixture(dir, 'logs.db', 10), { readOnly: true })
  const routes = makePairRoutes({
    hostName: 'db-box',
    dbs: [
      { id: 'shop00000000', name: 'shop', engine: shop },
      { id: 'logs00000000', name: 'logs', engine: logs },
    ],
  })
  try {
    const info = /** @type {any} */ (await routes['/info']({}))
    assert.equal(info.pair, 1)
    assert.equal(info.hostName, 'db-box')
    assert.equal(info.readonly, true)
    assert.equal(info.connections, 2)

    const conns = /** @type {any[]} */ (await routes['/connections']({}))
    assert.deepEqual(conns.map((c) => [c.id, c.name, c.engine]), [['shop00000000', 'shop', 'sqlite'], ['logs00000000', 'logs', 'sqlite']])

    await assert.rejects(routes['/tables']({}), /Pick a database first/)
    await assert.rejects(routes['/tables']({ connection: 'gone00000000' }), /no longer on this host/)

    const tables = /** @type {any[]} */ (await routes['/tables']({ connection: 'shop00000000' }))
    assert.equal(tables.find((t) => t.name === 'orders')?.kind, 'table')

    const page = /** @type {any} */ (await routes['/rows']({ connection: 'shop00000000', schema: 'main', table: 'orders', limit: 50, offset: 200, sort: { column: 'id', dir: 'asc' } }))
    assert.equal(page.rows.length, 50)
    assert.equal(page.total, 250)
    assert.equal(page.rows[0][page.columns.indexOf('id')], 201)

    const small = /** @type {any} */ (await routes['/rows']({ connection: 'logs00000000', schema: 'main', table: 'orders', limit: 50, offset: 0 }))
    assert.equal(small.total, 10)

    const q = /** @type {any} */ (await routes['/query']({ connection: 'shop00000000', sql: 'select count(*) as n from orders' }))
    assert.deepEqual(q.rows, [[250]])
    await assert.rejects(routes['/query']({ connection: 'shop00000000', sql: 'delete from orders' }), /read-only/)
    await assert.rejects(routes['/query']({ connection: 'shop00000000', sql: 'with x as (select 1) delete from orders' }), /read-?only|readonly/i)

    for (const p of ['/update', '/insert', '/delete']) assert.equal(routes[p], undefined, `${p} isn't routed`)
  } finally {
    await shop.close()
    await logs.close()
  }
})

test('makePairRoutes: a single database needs no connection id', async () => {
  const dir = tmp()
  const db = await openSqlite(fixture(dir, 'one.db', 3), { readOnly: true })
  const routes = makePairRoutes({ hostName: 'h', dbs: [{ id: 'one000000000', name: 'one', engine: db }] })
  try {
    const page = /** @type {any} */ (await routes['/rows']({ schema: 'main', table: 'orders', limit: 10, offset: 0 }))
    assert.equal(page.total, 3)
  } finally {
    await db.close()
  }
})
