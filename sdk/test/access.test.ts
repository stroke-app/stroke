import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { createStudio, type QueryEvent, type StudioOptions } from '../src/index.ts'

const db = () => {
  const d = new DatabaseSync(':memory:')
  d.exec('create table users (id integer primary key, name text); insert into users (name) values (\'ada\'), (\'bob\'); create table secrets (id integer primary key, token text)')
  return d
}
const post = (name: string, body: unknown = {}, headers: Record<string, string> = {}, base = 'http://localhost/studio') =>
  new Request(`${base}/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const make = (o: Partial<StudioOptions>) => createStudio({ db: db(), ...o } as StudioOptions)

describe('who gets in', () => {
  it('has to be told', () => {
    assert.throws(() => make({}), /say who gets in/)
    assert.throws(() => make({ password: undefined }), /say who gets in/)
    assert.throws(() => make({ password: '' }), /say who gets in/)
    assert.throws(() => make({ password: '', auth: () => true }), /password.*empty/)
    assert.throws(() => make({ password: 'short' }), /8 characters/)
  })

  it('without a sign-in only answers on this machine', async () => {
    const s = make({ auth: false })
    assert.equal((await s.fetch(post('info'))).status, 200)
    assert.equal((await s.fetch(post('info', {}, {}, 'http://127.0.0.1:3000/x'))).status, 200)
    for (const h of ['http://192.168.1.4:3000/x', 'http://[::1]:3000/x', 'http://172.20.0.2/x']) assert.equal((await s.fetch(post('info', {}, {}, h))).status, 200, h)
    for (const h of ['http://shop.example.com/studio', 'http://localhost.evil.com/studio', 'http://127.0.0.1.nip.io/studio', 'http://203.0.113.9/studio', 'http://[2001:db8::1]/studio', 'http://172.32.0.1/studio']) assert.equal((await s.fetch(post('info', {}, {}, h))).status, 403, h)
    const named = make({ auth: false, hosts: ['shop.example.com'] })
    assert.equal((await named.fetch(post('info', {}, {}, 'http://shop.example.com/studio'))).status, 200)
    const was = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      assert.equal((await s.fetch(post('info'))).status, 403)
      assert.equal((await named.fetch(post('info', {}, {}, 'http://shop.example.com/studio'))).status, 200)
    } finally {
      if (was === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = was
    }
  })

  it('keeps other sites and forms out', async () => {
    const s = make({ auth: false })
    assert.equal((await s.fetch(post('info', {}, { 'sec-fetch-site': 'cross-site' }))).status, 403)
    assert.equal((await s.fetch(post('info', {}, { 'sec-fetch-site': 'same-site' }))).status, 403)
    assert.equal((await s.fetch(post('info', {}, { origin: 'https://evil.com' }))).status, 403)
    assert.equal((await s.fetch(post('info', {}, { origin: 'http://localhost' }))).status, 200)
    assert.equal((await s.fetch(new Request('http://localhost/studio/api/info', { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' } }))).status, 415)
    assert.equal((await s.fetch(new Request('http://localhost/studio/api/info'))).status, 200, 'a GET is the page, never a call')
    assert.match((await s.fetch(new Request('http://localhost/studio/api/info'))).headers.get('content-type')!, /html/)
  })

  it('sends long answers compressed, but not on this machine', async () => {
    const d = db()
    d.exec(Array.from({ length: 60 }, (_, i) => `create table t${i} (id integer primary key, a text, b text)`).join(';'))
    const s = createStudio({ db: d, auth: false })
    const gzip = { 'accept-encoding': 'gzip, br' }
    const far = await s.fetch(post('schema', {}, gzip, 'http://192.168.1.4/x'))
    assert.equal(far.headers.get('content-encoding'), 'gzip')
    const text = await new Response(far.body!.pipeThrough(new DecompressionStream('gzip'))).text()
    assert.equal(JSON.parse(text).tables.length, 62)
    for (const [headers, base] of [[gzip, 'http://localhost/x'], [{}, 'http://192.168.1.4/x']] as const) {
      const r = await s.fetch(post('schema', {}, headers, base))
      assert.equal(r.headers.get('content-encoding'), null)
      assert.equal(((await r.json()) as any).tables.length, 62)
    }
    assert.equal((await s.fetch(post('info', {}, gzip, 'http://192.168.1.4/x'))).headers.get('content-encoding'), null)
  })

  it('counts wrong passwords that come at the same moment', async () => {
    const s = make({ password: 'correct horse' })
    const all = await Promise.all(Array.from({ length: 60 }, (_, i) => s.fetch(post('login', { password: `guess ${i}` }))))
    assert.equal(all.filter((r) => r.status === 401).length, 10)
    assert.equal(all.filter((r) => r.status === 429).length, 50)
    const t = make({ password: 'correct horse' })
    for (let i = 0; i < 20; i++) assert.equal((await t.fetch(post('login', { password: 'correct horse' }))).status, 200, 'right ones are not counted')
  })

  it('leaves an error of the app to the app', async () => {
    const s = make({ auth: () => { throw new Error('jwt secret is abc') } })
    await assert.rejects(s.fetch(post('info')), /jwt secret/)
    await assert.rejects(s.fetch(new Request('http://localhost/studio')), /jwt secret/)
    // One from the database still goes to the page, which shows it.
    const r = await make({ auth: () => true }).fetch(post('query', { sql: 'select nope' }))
    assert.equal(r.status, 400)
    assert.match(await r.text(), /nope/)
  })

  it('keeps two studios on one host apart', async () => {
    const [a, b] = [make({ password: 'first password' }), make({ password: 'other password' })]
    const sign = async (s: typeof a, password: string) => (await s.fetch(post('login', { password }))).headers.get('set-cookie')!.split(';')[0]!
    const jar = new Map([await sign(a, 'first password'), await sign(b, 'other password')].map((c) => [c.split('=')[0], c]))
    const cookie = [...jar.values()].join('; ')
    assert.deepEqual([(await a.fetch(post('info', {}, { cookie }))).status, (await b.fetch(post('info', {}, { cookie }))).status], [200, 200])
  })

  it('refuses a body too large to be one of its own before it reads it', async () => {
    const s = make({ password: 'correct horse' })
    assert.equal((await s.fetch(post('login', { password: 'x' }, { 'content-length': String(5 << 20) }))).status, 413)
  })

  it('takes a password, and a cookie after it', async () => {
    const s = make({ password: 'correct horse' })
    const page = await s.fetch(new Request('http://db.example.com/studio'))
    assert.equal(page.status, 200)
    const no = await s.fetch(post('info'))
    assert.equal(no.status, 401)
    assert.equal(((await no.json()) as any).login, true)
    assert.equal((await s.fetch(post('login', { password: 'nope nope' }))).status, 401)
    assert.equal((await s.fetch(post('login', { password: ['correct horse'] }))).status, 401)
    const yes = await s.fetch(post('login', { password: 'correct horse' }, {}, 'https://db.example.com/studio'))
    const cookie = yes.headers.get('set-cookie')!
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Strict/)
    assert.match(cookie, /Secure/)
    const kept = cookie.split(';')[0]!
    assert.equal((await s.fetch(post('info', {}, { cookie: `a=1; ${kept}; b=2` }))).status, 200)
    const [name, value] = kept.split('=')
    const [until, sig] = value!.split('.')
    assert.equal((await s.fetch(post('info', {}, { cookie: `${name}=${Number(until) + 1}.${sig}` }))).status, 401, 'a longer one is not signed')
    assert.equal((await make({ password: 'another horse' }).fetch(post('info', {}, { cookie: kept }))).status, 401, 'another password ends it')
    assert.match((await s.fetch(post('logout'))).headers.get('set-cookie')!, /Max-Age=0/)
  })

  it('stops guessing', async () => {
    const s = make({ password: 'correct horse' })
    for (let i = 0; i < 10; i++) assert.equal((await s.fetch(post('login', { password: `guess ${i}` }))).status, 401)
    assert.equal((await s.fetch(post('login', { password: 'correct horse' }))).status, 429)
  })

  it('asks the app, per person', async () => {
    const seen: QueryEvent[] = []
    const s = make({
      onQuery: (e) => seen.push(e),
      auth: (r, ctx) => {
        const who = r.headers.get('x-user') ?? (ctx as any)?.user
        return who === 'ada' ? { write: true, user: 'ada' } : who === 'bob' ? { user: 'bob' } : who === 'eve' ? new Response(null, { status: 302, headers: { location: '/sign-in' } }) : false
      },
    })
    assert.equal((await s.fetch(new Request('http://x.dev/studio'))).status, 401)
    assert.equal((await s.fetch(new Request('http://x.dev/studio', { headers: { 'x-user': 'eve' } }))).headers.get('location'), '/sign-in')
    const change = { changes: [{ op: 'update', schema: 'main', table: 'users', key: { id: 1 }, set: { name: 'Ada' } }] }
    assert.equal((await s.fetch(post('save', change, { 'x-user': 'bob' }))).status, 403)
    assert.equal((await s.fetch(post('query', { sql: 'delete from users' }, { 'x-user': 'bob' }))).status, 403)
    assert.equal((await s.fetch(post('save', change, { 'x-user': 'ada' }))).status, 200)
    assert.equal((await s.fetch(post('info'), { user: 'bob' })).status, 200, 'from the framework context')
    assert.deepEqual(seen.map((e) => [e.kind, e.user, e.statements.length]), [['save', 'ada', 1]])
    assert.deepEqual(seen[0]!.statements[0]!.params, ['Ada', 1])
  })

  it('hides what is excluded, everywhere', async () => {
    const s = make({ auth: false, write: true, exclude: ['secrets'] })
    const j = async (n: string, b?: unknown) => { const r = await s.fetch(post(n, b)); return [r.status, await r.json()] as [number, any] }
    assert.deepEqual((await j('schema'))[1].tables.map((t: any) => t.name), ['users'])
    assert.equal((await j('rows', { schema: 'main', table: 'secrets', limit: 1 }))[0], 404)
    assert.equal((await j('save', { changes: [{ op: 'insert', schema: 'main', table: 'secrets', values: { token: 'x' } }] }))[0], 404)
    assert.equal((await j('query', { sql: 'select * from secrets' }))[0], 403, 'the console is off with it')
    assert.equal((await j('rows', { schema: 'main', table: 'users', limit: 1, where: '(select 1 from secrets)' }))[0], 403)
    assert.ok(!(await j('info'))[1].features.includes('query'))
  })

  it('answers bad calls plainly', async () => {
    const s = make({ auth: false })
    const status = async (r: Request) => (await s.fetch(r)).status
    assert.equal(await status(post('nothing')), 404)
    assert.equal(await status(post('rows', { schema: 'main', table: 'nope' })), 404)
    assert.equal(await status(new Request('http://localhost/studio/api/info', { method: 'POST', body: '{oops', headers: { 'content-type': 'application/json' } })), 400)
    assert.equal(await status(new Request('http://localhost/studio/api/info', { method: 'POST', body: 'null', headers: { 'content-type': 'application/json' } })), 400)
    assert.equal(await status(new Request('http://localhost/studio', { method: 'DELETE' })), 404)
    assert.equal(await status(new Request('http://localhost/studio', { method: 'POST' })), 404)
    const missing = createStudio({ db: undefined, auth: false })
    const r = await missing.fetch(post('info'))
    assert.equal(r.status, 400)
    assert.match(((await r.json()) as any).error, /db/)
  })

  it('serves the page and its script with headers that hold', async () => {
    const s = make({ auth: false })
    const r = await s.fetch(new Request('http://localhost/a/b/studio/'))
    const html = await r.text()
    const csp = r.headers.get('content-security-policy')!
    assert.match(csp, /default-src 'none'/)
    assert.doesNotMatch(csp, /unsafe/)
    const name = /studio-[\w]+\.js/.exec(html)![0]
    const js = await s.fetch(new Request(`http://localhost/a/b/studio/${name}`, { headers: { 'accept-encoding': 'gzip, br' } }))
    assert.equal(js.headers.get('content-encoding'), 'gzip')
    assert.match(js.headers.get('cache-control')!, /immutable/)
    const code = await new Response(js.body!.pipeThrough(new DecompressionStream('gzip'))).text()
    assert.equal(await (await s.fetch(new Request(`http://localhost/a/b/studio/${name}`))).text(), code)
    assert.equal((await s.fetch(new Request('http://localhost/a/b/studio/studio-0000000000.js'))).status, 404)
  })
})
