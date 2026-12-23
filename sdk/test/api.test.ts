/** The studio's calls for the app's own code, and what plugins add to them. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createReference, createStudio, StudioError, VERSION, type EndpointCall, type StudioPlugin } from '../src/index.ts'

function db() {
  const d = new DatabaseSync(':memory:')
  d.exec("create table users (id integer primary key, name text, password text); insert into users (name, password) values ('ada', 's3cret'), ('bo', 'hunter2')")
  return d
}
const users = { schema: 'main', table: 'users' }
const post = (name: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  new Request(`http://localhost:3000/studio/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const read = async (r: Response) => [r.status, await r.json()] as [number, any]
/** Only compiles when both types are the same. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
const typed = <T extends true>(_: T) => {}

it('says the version of the package', () => {
  assert.equal(VERSION, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
})

describe('studio.api', () => {
  it('has every call, with its types', async () => {
    const { api } = createStudio({ db: db(), auth: false, write: true })
    const info = await api.info()
    typed<Same<typeof info.engine, string>>(true)
    assert.equal(info.engine, 'sqlite')
    const { rows } = await api.rows({ ...users, limit: 1 })
    typed<Same<typeof rows, (string | number | boolean | null)[][]>>(true)
    assert.deepEqual(rows, [[1, 'ada', 's3cret']])
    const { rowCount } = await api.save({ changes: [{ op: 'update', ...users, key: { id: 1 }, set: { name: 'Ada' } }] })
    assert.equal(rowCount, 1)
    assert.equal((await api.cell({ ...users, key: { id: 1 }, column: 'name' })).value, 'Ada')
    // @ts-expect-error a table is not optional
    await assert.rejects(api.rows({ limit: 1 }))
  })

  it('takes the rights and the name of whom it is for', async () => {
    const seen: unknown[] = []
    const { api } = createStudio({ db: db(), auth: false, onQuery: (e) => seen.push(e.user) })
    const change = { changes: [{ op: 'delete' as const, ...users, key: { id: 1 } }] }
    await assert.rejects(api.save(change), { status: 403 })
    assert.equal((await api.save(change, { write: true, user: 'ana' })).rowCount, 1)
    assert.deepEqual(seen, ['ana'])
    await assert.rejects(createReference({ db: db(), auth: false }).api.save(change, { write: true }), { status: 403 })
  })

  it('gives db its context, and passes on what db throws', async () => {
    const d = db()
    const studio = createStudio({ db: (env: { DB?: DatabaseSync }) => { if (!env.DB) throw new TypeError('no binding'); return env.DB }, auth: false })
    assert.equal((await studio.api.count(users, { context: { DB: d } })).total, 2)
    await assert.rejects(studio.api.info({}, { context: {} }), TypeError)
    await assert.rejects(studio.handler(post('info'), {}), TypeError)
    assert.equal((await studio.fetch(post('info'), { DB: d })).status, 200)
  })
})

describe('plugins', () => {
  const stats = (options: { unit: string }) => ({
    id: 'stats',
    endpoints: {
      tableSizes: {
        handler: async ({ api, user, body }: EndpointCall<{ least?: number }>) => {
          const { tables } = await api.schema()
          return { user, unit: options.unit, sizes: tables.map((t) => ({ name: t.name, rows: t.rows ?? 0 })).filter((t) => t.rows >= (body.least ?? 0)) }
        },
      },
      wipe: { write: true, handler: async ({ api }: EndpointCall) => api.save({ changes: [{ op: 'delete', ...users, key: { id: 1 } }] }) },
      broken: { handler: () => { throw new Error('the token is abc') } },
    },
  }) satisfies StudioPlugin

  it('add calls, to the api and to the address', async () => {
    const studio = createStudio({ db: db(), auth: () => ({ user: 'ana' }), plugins: [stats({ unit: 'rows' })] })
    const got = await studio.api.tableSizes({ least: 1 }, { user: 'app' })
    assert.deepEqual(got, { user: 'app', unit: 'rows', sizes: [{ name: 'users', rows: 2 }] })
    typed<Same<typeof got.sizes, { name: string; rows: number }[]>>(true)
    assert.deepEqual(await read(await studio.handler(post('tableSizes'))), [200, { user: 'ana', unit: 'rows', sizes: [{ name: 'users', rows: 2 }] }])
    // It can do what whoever is asking can.
    assert.equal((await studio.handler(post('wipe'))).status, 403)
    assert.equal((await studio.api.wipe({}, { write: true })).rowCount, 1)
    const { api } = createStudio({ db: db(), auth: false })
    // @ts-expect-error nothing adds this one
    assert.equal(api.tableSizes, undefined)
  })

  it('need a sign-in like every call, and their own errors stay in the app', async () => {
    const closed = createStudio({ db: db(), password: 'correct horse', plugins: [stats({ unit: '' })] })
    assert.equal((await closed.handler(post('tableSizes'))).status, 401)
    const open = createStudio({ db: db(), auth: false, plugins: [stats({ unit: '' })] })
    await assert.rejects(open.handler(post('broken')), /the token is abc/)
    // What the database says through `api` is for the page.
    const wrong = createStudio({ db: db(), auth: false, plugins: [{ id: 'x', endpoints: { bad: { handler: ({ api }) => api.query({ sql: 'select nope' }) } } }] })
    const [status, { error }] = await read(await wrong.handler(post('bad')))
    assert.equal(status, 400)
    assert.match(error, /nope/)
  })

  it('refuse calls and change them, for the page and for agents', async () => {
    const guard = {
      id: 'guard',
      hooks: {
        before(call) {
          if (call.name === 'save' && call.body.changes.some((c) => c.op === 'delete')) throw new StudioError('Nothing is deleted here.', 403)
          if (call.name === 'rows') return { ...call.body, where: 'id = 2' }
        },
        after(call) {
          if (call.name !== 'rows') return
          const at = call.result.columns.indexOf('password')
          return { ...call.result, rows: call.result.rows.map((r) => r.with(at, '***')) }
        },
      },
    } satisfies StudioPlugin
    // With SQL turned off, what a hook adds still counts.
    const studio = createStudio({ db: db(), auth: false, write: true, sql: false, plugins: [guard] })
    assert.deepEqual((await studio.api.rows({ ...users, limit: 5 })).rows, [[2, 'bo', '***']])
    assert.deepEqual(await read(await studio.handler(post('save', { changes: [{ op: 'delete', ...users, key: { id: 1 } }] }))), [403, { error: 'Nothing is deleted here.' }])
    const mcp = new Request('http://localhost:3000/studio/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_rows', arguments: { table: 'users' } } }) })
    const said = JSON.stringify(await (await studio.handler(mcp)).json())
    assert.ok(said.includes('***') && !said.includes('hunter2') && !said.includes('s3cret'), said)
  })

  it('bring options, under those of the app', async () => {
    const seen: string[] = []
    const brings = (name: string): StudioPlugin => ({ id: name, init: (o) => (seen.push(String(o.name)), { name, auth: () => true }) })
    const of = (o: object) => createStudio({ db: db(), plugins: [brings('one'), brings('two')], ...o } as any).api.info()
    assert.equal((await of({})).name, 'one')
    assert.equal((await of({ name: 'mine' })).name, 'mine')
  })

  it('need names of their own', () => {
    const make = (...plugins: StudioPlugin[]) => () => createStudio({ db: db(), auth: false, plugins })
    const handler = () => 1
    assert.throws(make({ id: 'a' }, { id: 'a' }), /there twice/)
    assert.throws(make({ id: '' }), /id/)
    assert.throws(make({ id: 'a', endpoints: { rows: { handler } } }), /there already/)
    assert.throws(make({ id: 'a', endpoints: { login: { handler } } }), /there already/)
    assert.throws(make({ id: 'a', endpoints: { go: { handler } } }, { id: 'b', endpoints: { go: { handler } } }), /there already/)
    assert.throws(make({ id: 'a', endpoints: { 'a/b': { handler } } }), /letters/)
  })
})

// Not a dependency: TEST_MORE=<path to a node_modules with it>.
it('lets in whom Better Auth knows', { skip: process.env.TEST_MORE ? false : 'TEST_MORE is not set' }, async () => {
  const load = (name: string) => import(pathToFileURL(createRequire(`${process.env.TEST_MORE}/x.js`).resolve(name)).href)
  const [{ betterAuth }, { getMigrations }] = await Promise.all([load('better-auth'), load('better-auth/db/migration')])
  const options = { database: new DatabaseSync(':memory:'), baseURL: 'http://localhost:3000', secret: 'a secret that is only for this test', emailAndPassword: { enabled: true }, user: { additionalFields: { role: { type: 'string', required: false, input: true } } } }
  await (await getMigrations(options)).runMigrations()
  const auth = betterAuth(options)

  const studio = createStudio({
    db: db(),
    auth: async (request) => {
      const session = await auth.api.getSession({ headers: request.headers })
      return session?.user.role === 'admin' && { user: session.user.email, write: true }
    },
  })
  const cookieOf = async (email: string, role?: string) => {
    const r: Response = await auth.api.signUpEmail({ body: { email, password: 'correct horse', name: 'Ana', ...(role ? { role } : {}) }, asResponse: true })
    return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ')
  }
  assert.equal((await studio.handler(post('info'))).status, 401)
  assert.equal((await studio.handler(post('info', {}, { cookie: await cookieOf('bo@x.io') }))).status, 401)
  const [status, info] = await read(await studio.handler(post('info', {}, { cookie: await cookieOf('ana@x.io', 'admin') })))
  assert.deepEqual([status, info.user, info.readonly], [200, 'ana@x.io', false])
})
