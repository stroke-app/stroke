import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import { createStudio } from '../src/index.ts'
import { studio as express } from '../src/integrations/express.ts'
import { studio as hono } from '../src/integrations/hono.ts'
import { studio as next, toNextJsHandler } from '../src/integrations/next-js.ts'

const db = () => {
  const d = new DatabaseSync(':memory:')
  d.exec(`create table orders (id integer primary key, status text, total real, note text);
    create table pairs (a int, b text, v text, primary key (a, b)); create table nokey (v text);
    insert into orders (status, total, note) values ('paid', 10, null), ('open', 250, 'x'), ('paid', 300, 'y');
    insert into pairs values (1, 'x', 'one'), (1, 'y', 'two')`)
  return d
}

describe('studio.table', () => {
  const make = (write = true) => createStudio({ db: db(), auth: false, write })
  it('finds rows as objects', async () => {
    const orders = make().table<{ id: number; status: string; total: number }>('orders')
    assert.deepEqual((await orders.find({ where: { status: 'paid' }, sort: '-total' })).map((o) => o.id), [3, 1])
    assert.deepEqual((await orders.find({ where: { total: { gte: 100, lt: 300 } } })).map((o) => o.id), [2])
    assert.deepEqual((await orders.find({ where: { id: [1, 3] }, sort: ['status', '-id'], limit: 1 })).map((o) => o.id), [3])
    assert.deepEqual((await orders.find({ where: { note: null } })).map((o) => o.id), [1])
    assert.equal((await orders.get(2))?.total, 250)
    assert.equal(await orders.get(99), null)
    assert.equal(await orders.count({ where: { status: 'paid' } }), 2)
  })
  it('adds, changes and deletes', async () => {
    const s = make()
    const orders = s.table('orders')
    assert.equal(await orders.create([{ status: 'new', total: 1 }, { status: 'new', total: 2 }]), 2)
    assert.equal(await orders.update(4, { status: 'paid' }), 1)
    assert.equal((await orders.get(4))?.status, 'paid')
    assert.equal(await orders.delete(4), 1)
    assert.equal(await orders.get(4), null)
    await s.table('pairs').update({ a: 1, b: 'y' }, { v: 'three' })
    assert.equal((await s.table('main.pairs').get({ a: 1, b: 'y' }))?.v, 'three')
    await assert.rejects(orders.update(99, { status: 'x' }))
  })
  it('says what is wrong, and never takes a mistake for everything', async () => {
    const s = make()
    await assert.rejects(s.table('order').find(), /no table order\. There is .*orders/)
    await assert.rejects(s.table('pairs').get(1), /key as an object: \{ a, b \}/)
    await assert.rejects(s.table('nokey').delete(1), /no primary key/)
    await assert.rejects(s.table('orders').find({ where: { status: undefined as any } }), /undefined/)
    await assert.rejects(s.table('orders').delete(undefined as any), /key/)
    await assert.rejects(s.table('orders').delete({} as any))
    await assert.rejects(s.table('orders').find({ limit: 5000 }), /1,000/)
    assert.equal(await s.table('orders').count(), 3)
    await assert.rejects(make(false).table('orders').delete(1), /read-only/)
    assert.equal(await make(false).table('orders').delete(1, { write: true }), 1)
  })
})

describe('without options', () => {
  const kept = { ...process.env }
  after(() => { process.env = kept })
  const env = (e: Record<string, string>) => { for (const k of ['DATABASE_URL', 'POSTGRES_URL', 'MYSQL_URL', 'TURSO_DATABASE_URL', 'STUDIO_PASSWORD']) delete process.env[k]; Object.assign(process.env, e) }
  const code = (s: { fetch: any }) => s.fetch(new Request('https://x.com/studio/api/info', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).then((r: Response) => r.status)
  it('takes the address and the password from the environment, and stays shut without them', async () => {
    env({})
    assert.throws(() => createStudio(), /no database\. Set DATABASE_URL/)
    env({ DATABASE_URL: ':memory:' })
    assert.throws(() => createStudio(), /say who gets in\. Set STUDIO_PASSWORD/)
    env({ DATABASE_URL: ':memory:', STUDIO_PASSWORD: 'short' })
    assert.throws(() => createStudio(), /8 characters/)
    env({ DATABASE_URL: ':memory:', STUDIO_PASSWORD: 'correct horse' })
    assert.equal(await code(createStudio()), 401)
  })
  it('never puts one in the place of a value that was given and is empty', async () => {
    env({ DATABASE_URL: ':memory:', STUDIO_PASSWORD: 'correct horse' })
    assert.throws(() => createStudio({ password: undefined }), /say who gets in/)
    await assert.rejects(createStudio({ db: undefined, auth: false }).api.info(), /`db` is empty/)
    assert.equal(await code(createStudio({ auth: () => false })), 401, 'auth alone decides')
  })
})

describe('studio() of a framework', () => {
  it('takes options, a studio, or nothing', async () => {
    const s = createStudio({ db: db(), auth: false })
    const get = () => new Request('http://localhost/studio/')
    for (const h of [next({ db: db(), auth: false }), next(s), toNextJsHandler(s)]) assert.equal((await h.GET(get(), {})).status, 200)
    const seen: unknown[] = []
    const c = { req: { raw: get() }, user: 'ana' }
    assert.equal((await hono({ db: db(), auth: (_r, x) => { seen.push(x); return true } })(c)).status, 200)
    assert.equal(typeof express(s), 'function')
    assert.throws(() => next({ db: db() }), /say who gets in/)
  })
})
