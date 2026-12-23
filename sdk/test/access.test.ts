import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { createReference, createStudio, type QueryEvent, type StudioOptions } from '../src/index.ts'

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

  it('lets people in by name, each with their own rights', async () => {
    const users = [{ name: 'ana', password: 'correct horse', write: true }, { name: 'bo é', password: 'battery staple' }]
    for (const [bad, says] of [[[{ name: '', password: '12345678' }], /name for each/], [[users[0], users[0]], /each name once \(ana\)/], [[{ name: 'ana', password: undefined }], /password of ana/], [[{ name: 'ana', password: 'short' }], /password of ana/], [[], /say who gets in/]] as const) assert.throws(() => make({ users: bad as any }), says)
    assert.throws(() => make({ users, password: 'correct horse' }), /not both/)

    const events: QueryEvent[] = []
    const s = make({ users, name: 'Shop', onQuery: (e) => events.push(e) })
    const first = await s.fetch(post('info'))
    assert.equal(first.status, 401)
    assert.deepEqual(await first.json(), { error: 'Sign in first.', login: 'name', title: 'Shop' })
    const login = async (name: unknown, password: unknown, of = s) => { const r = await of.fetch(post('login', { name, password })); return { status: r.status, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '' } }
    for (const [n, p] of [['ana', 'battery staple'], ['bo é', 'correct horse'], ['', 'correct horse'], [undefined, 'correct horse'], ['nobody', 'correct horse'], ['ana', undefined], ['ana', { a: 1 }]]) assert.equal((await login(n, p)).status, 401, String(n))
    const ana = (await login('ana', 'correct horse')).cookie
    const bo = (await login('bo é', 'battery staple')).cookie
    const info = async (cookie: string, of = s) => { const r = await of.fetch(post('info', {}, { cookie })); return r.status === 200 ? (await r.json()) as any : null }
    assert.deepEqual([(await info(ana)).user, (await info(ana)).readonly], ['ana', false])
    assert.deepEqual([(await info(bo)).user, (await info(bo)).readonly], ['bo é', true])
    const change = { changes: [{ op: 'insert', schema: 'main', table: 'users', values: { name: 'cy' } }] }
    assert.equal((await s.fetch(post('save', change, { cookie: bo }))).status, 403)
    assert.equal((await s.fetch(post('save', change, { cookie: ana }))).status, 200)
    assert.equal(events.at(-1)!.user, 'ana')

    // A cookie is for one person: the name in it can't be swapped, nor the time.
    const [name, value] = ana.split('=') as [string, string]
    const [until, , sign] = value.split('.') as [string, string, string]
    const other = bo.split('=')[1]!.split('.')[1]
    for (const v of [`${until}.${other}.${sign}`, `${Number(until) + 1}.${value.split('.')[1]}.${sign}`, `${until}..${sign}`, `1.${value.split('.')[1]}.${sign}`]) assert.equal(await info(`${name}=${v}`), null, v)
    // Another password signs ana out and nobody else, and so does leaving the list.
    const later = make({ users: [{ ...users[0]!, password: 'new password' }, users[1]!] })
    assert.equal(await info(ana, later), null)
    assert.equal((await info(bo, later)).user, 'bo é')
    assert.equal(await info(ana, make({ users: [users[1]!] })), null)
  })

  it('counts wrong passwords for each name on its own', async () => {
    const s = make({ users: [{ name: 'ana', password: 'correct horse' }, { name: 'bo', password: 'battery staple' }] })
    const login = async (name: string, password: string) => (await s.fetch(post('login', { name, password }))).status
    for (let i = 0; i < 10; i++) assert.equal(await login('ana', `guess ${i}`), 401)
    assert.equal(await login('ana', 'correct horse'), 429)
    assert.equal(await login('bo', 'battery staple'), 200, 'the others still get in')
    for (let i = 0; i < 10; i++) assert.equal(await login('nobody', `guess ${i}`), 401)
    assert.equal(await login('nobody', 'x'), 429, 'and a name that is not there acts the same')
    for (let i = 0; i < 600; i++) await login(`n${i}`, 'x')
    assert.equal(await login('one more', 'x'), 429)
  })
})

describe('a reference', () => {
  const docs = (o: object = {}, d = db()) => createReference({ db: d, auth: false, ...o } as any)
  const ask = async (s: ReturnType<typeof docs>, name: string, body: unknown = {}, headers = {}) => { const r = await s.fetch(post(name, body, headers)); return { status: r.status, body: (await r.json()) as any } }
  const users = { schema: 'main', table: 'users' }
  const save = { changes: [{ op: 'delete', schema: 'main', table: 'users', key: { id: 1 } }] }

  it('shows no rows unless it is told to, and never writes', async () => {
    const d = db()
    const s = docs({}, d)
    const i = (await ask(s, 'info')).body
    assert.deepEqual([i.readonly, i.bare, i.features.includes('query'), i.features.includes('save')], [true, true, false, false])
    assert.equal((await ask(s, 'schema')).body.tables.find((t: any) => t.name === 'users').rows, null, 'not even how many')
    for (const [n, b] of [['rows', { ...users, limit: 5 }], ['count', users], ['cell', { ...users, key: { id: 1 }, column: 'name' }], ['query', { sql: 'select 1' }], ['save', save]] as const) assert.equal((await ask(s, n, b)).status, 403, n)
    assert.equal((await ask(s, 'nothing')).status, 404)
    // Whatever else is asked for.
    for (const o of [{ data: true }, { data: true, write: true, sql: true }, { data: true, write: true, auth: () => ({ write: true, user: 'ana' }) }]) {
      const open = docs(o, d)
      assert.equal((await ask(open, 'rows', { ...users, limit: 5 })).body.rows.length, 2)
      for (const [n, b] of [['query', { sql: 'select 1' }], ['save', save], ['rows', { ...users, limit: 5, where: '1 = 1' }]] as const) assert.equal((await ask(open, n, b)).status, 403, n)
    }
    const named = docs({ data: true, users: [{ name: 'ana', password: 'correct horse', write: true }] }, d)
    const cookie = (await named.fetch(post('login', { name: 'ana', password: 'correct horse' }))).headers.get('set-cookie')!.split(';')[0]!
    assert.equal((await ask(named, 'save', save, { cookie })).status, 403)
    await assert.rejects(named.call('save', save, { write: true }), /read-only/)
    assert.equal(d.prepare('select count(*) n from users').get()!.n, 2)
  })

  it('says what the notes say', async () => {
    const s = docs({ name: 'Shop', about: 'All of **it**.', notes: { users: 'People | all', 'users.name': 'As they\nwrite it', 'main.users.id': 'Counted' }, exclude: ['secrets'] })
    assert.equal((await ask(s, 'info')).body.about, 'All of **it**.')
    const { tables } = (await ask(s, 'schema')).body
    assert.deepEqual(tables.map((t: any) => [t.name, t.comment, t.columns.map((c: any) => c.comment)]), [['users', 'People | all', ['Counted', 'As they\nwrite it']]])
    const get = async (path: string, headers = {}) => { const r = await s.fetch(new Request(`http://localhost/docs/${path}`, { headers })); return [r.status, r.headers.get('content-type'), await r.text()] as const }
    const [status, type, text] = await get('reference.md')
    assert.deepEqual([status, type], [200, 'text/markdown; charset=utf-8'])
    assert.match(text, /^# Shop\n\nSQLite [\d.]+, 1 table\.\n\nAll of \*\*it\*\*\.\n\n## users\n\nPeople \| all\n/)
    assert.match(text, /\| `name` \| text \| Can be null\. As they write it \|/)
    assert.ok(!/secrets/.test(text))
  })

  it('gives its text to a script that signs in', async () => {
    const get = (s: ReturnType<typeof docs>, who?: string) => s.fetch(new Request('http://localhost/docs/reference.md', { headers: who ? { authorization: `Basic ${Buffer.from(who).toString('base64')}` } : {} }))
    const s = docs({ auth: undefined, users: [{ name: 'ana', password: 'correct: horse' }] })
    assert.equal((await get(s)).status, 401)
    assert.equal((await get(s)).headers.get('www-authenticate'), 'Bearer', 'not Basic: a browser must not start to send it with every call')
    assert.equal((await get(s, 'ana:wrong')).status, 401)
    assert.equal((await get(s, 'ana:correct: horse')).status, 200)
    for (let i = 0; i < 9; i++) await get(s, `ana:${i}`)
    assert.equal((await get(s, 'ana:correct: horse')).status, 429, 'guessing here is counted too')
    assert.equal((await get(docs({ auth: undefined, password: 'correct horse' }), 'x:correct horse')).status, 200)
    // Only for the text: a call still needs the cookie.
    assert.equal((await docs({ auth: undefined, password: 'correct horse' }).fetch(post('info', {}, { authorization: `Basic ${btoa('x:correct horse')}` }))).status, 401)
  })
})
