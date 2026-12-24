/** What agents read: the files next to the page, and the MCP server. */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { createReference, createStudio } from '../src/index.ts'

const NOW = '2026-07-28'
const db = () => {
  const d = new DatabaseSync(':memory:')
  d.exec(`create table users (id integer primary key, name text not null, mail text);
    create table orders (id integer primary key, user_id integer not null references users(id), total numeric default 0);
    create unique index mail_once on users (mail); create table "odd/na me|x" (a text); create table secrets (token text); create view totals as select 1 as n;
    insert into users (name, mail) values ('ada', 'a@x'), ('bob', 'b@x'), ('cy', null); insert into orders (user_id, total) values (1, 5), (1, 7)`)
  return d
}
const notes = { orders: 'One for each checkout.\n\nMore about it.', 'orders.total': 'With tax.' }
const docs = (o: object = {}, d = db()) => createReference({ db: d, name: 'Shop', about: '# Hello\n\nAll of it.', notes, exclude: ['secrets'], auth: false, ...o } as any)
const get = (s: ReturnType<typeof docs>, path: string, headers = {}) => s.fetch(new Request(`http://localhost/docs${path}`, { headers }))
let n = 0
/** A message as clients have sent it since 2026, or, with `old`, before that. */
const ask = async (s: ReturnType<typeof docs>, method: string, params: any = {}, o: { old?: boolean; headers?: Record<string, string>; meta?: object } = {}) => {
  const id = ++n
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(o.old ? {} : { 'mcp-protocol-version': NOW, 'mcp-method': method, ...(params.name ? { 'mcp-name': params.name } : {}) }), ...o.headers }
  for (const k in headers) if (headers[k] === '') delete headers[k]
  const _meta = o.old ? undefined : { 'io.modelcontextprotocol/protocolVersion': NOW, 'io.modelcontextprotocol/clientCapabilities': {}, ...o.meta }
  const r = await s.fetch(new Request('http://localhost/docs/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta } }) }))
  const text = await r.text()
  const body = r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text
  if (body.id) assert.equal(body.id, id)
  return { status: r.status, body, result: body.result, code: body.error?.code }
}
const use = async (s: ReturnType<typeof docs>, name: string, args: object = {}) => {
  const { result } = await ask(s, 'tools/call', { name, arguments: args })
  return `${result.isError ? 'ERROR ' : ''}${result.content[0].text}` as string
}

describe('files for agents', () => {
  it('start at llms.txt, which leads to every table', async () => {
    const s = docs()
    const r = await get(s, '/llms.txt')
    assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('x-robots-tag')], [200, 'text/markdown; charset=utf-8', 'noindex'])
    const text = await r.text()
    assert.match(text, /^# Shop\n\n> The structure of a database: SQLite [\d.]+, 3 tables, 1 view\.\n\n\*\*Hello\*\*\n\nAll of it\.\n/)
    assert.equal(text.match(/^# /gm)!.length, 1)
    assert.match(text, /^- \[orders\]\(tables\/orders\.md\): One for each checkout\.$/m)
    assert.match(text, /^- \[users\]\(tables\/users\.md\): id, name, mail$/m)
    assert.ok(!/secrets/.test(text))
    // Each link goes somewhere.
    const links = [...text.matchAll(/^- \[.*?\]\((.+?)\):/gm)].map((m) => m[1]!)
    assert.equal(links.length, 8)
    for (const l of links) assert.equal((await get(s, `/${l}`)).status, l === 'mcp' ? 405 : 200, l)
  })

  it('has a page and JSON for each table', async () => {
    const s = docs({ data: true })
    const page = await (await get(s, '/tables/users.md')).text()
    assert.match(page, /^# users\n\nA table in Shop \(SQLite/)
    assert.match(page, /Indexes: `mail` \(unique\)\./)
    assert.match(page, /Used by: \[`orders\.user_id`\]\(orders\.md\)\./)
    assert.match(await (await get(s, '/tables/orders.md')).text(), /\| `user_id` \| integer \| Required\. Points at \[`users\.id`\]\(users\.md\)\. \|/)
    const o: any = await (await get(s, '/tables/orders.json')).json()
    assert.deepEqual([o.name, o.kind, o.rows, o.primaryKey, o.references], ['orders', 'table', 2, ['id'], [{ columns: ['user_id'], table: 'users', to: ['id'] }]])
    assert.deepEqual(o.columns.map((c: any) => [c.name, c.required, c.description]), [['id', false, undefined], ['user_id', true, undefined], ['total', false, 'With tax.']])
    assert.equal((await get(s, `/tables/${encodeURIComponent('odd/na me|x')}.md`)).status, 200)
    for (const p of ['/tables/secrets.md', '/tables/nothing.json', '/tables/%E0%A4%A.md']) assert.equal((await get(s, p)).status, 404, p)
    // How many rows there are is not for a bare one to say.
    assert.equal(((await (await get(docs(), '/reference.json')).json()) as any).tables[0].rows, undefined)
  })

  it('writes the outline as SQL that runs', async () => {
    const sql = await (await get(docs(), '/schema.sql')).text()
    assert.match(sql, /-- One for each checkout\. More about it\.\nCREATE TABLE orders \(/)
    assert.match(sql, /total numeric DEFAULT 0, -- With tax\./i)
    const d = new DatabaseSync(':memory:')
    d.exec(sql)
    assert.deepEqual(d.prepare("select name from sqlite_schema where name not like 'sqlite%' order by name").all().map((r) => r.name), ['mail_once', 'odd/na me|x', 'orders', 'users'])
  })

  it('can be found from the page, and be turned off', async () => {
    const s = docs()
    for (const [at, link] of [['', 'docs/llms.txt'], ['/', 'llms.txt']] as const) {
      const r = await get(s, at)
      assert.equal(r.headers.get('link'), `<${link}>; rel="describedby"; type="text/markdown"`)
      assert.equal(new URL(link, `http://localhost/docs${at}`).pathname, '/docs/llms.txt')
      assert.match(await r.text(), /<noscript>[^<]+llms\.txt/)
      const text = await get(s, at, { accept: 'text/markdown, */*' })
      assert.match(await text.text(), /^# Shop/)
      assert.match(text.headers.get('vary') ?? 'accept', /accept/)
    }
    assert.match((await get(s, '', { accept: 'text/html, text/markdown' })).headers.get('content-type')!, /html/)
    const told = async (x: typeof s) => ((await (await x.fetch(new Request('http://localhost/docs/api/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))).json()) as any).agents
    const off = docs({ agents: false })
    assert.deepEqual([await told(s), await told(off), ((await s.call('info')) as any).agents], [true, undefined, undefined])
    const r = await get(off, '/llms.txt', { accept: 'text/markdown' })
    assert.match(r.headers.get('content-type')!, /html/)
    assert.equal(r.headers.get('link'), null)
    assert.ok(!/llms/.test(await r.text()))
    assert.equal((await ask(off, 'server/discover')).status, 404)
  })
})

describe('the MCP server', () => {
  it('talks to clients of today', async () => {
    const s = docs({ data: true })
    const { status, result } = await ask(s, 'server/discover')
    assert.equal(status, 200)
    assert.deepEqual([result.resultType, result.supportedVersions[0], result.capabilities, result.cacheScope], ['complete', NOW, { tools: {} }, 'private'])
    assert.match(result.instructions, /^Shop: a database .+All of it\.$/s)
    const list = (await ask(s, 'tools/list')).result
    assert.deepEqual(list.tools.map((t: any) => t.name), ['list_tables', 'describe_tables', 'read_rows', 'count_rows'])
    for (const t of list.tools) assert.deepEqual([t.inputSchema.type, t.inputSchema.additionalProperties, t.annotations.readOnlyHint], ['object', false, true])
    assert.ok(list.ttlMs >= 0)
    assert.equal((await ask(s, 'resources/list')).code, -32601)
    assert.equal((await ask(s, 'resources/list')).status, 404)
    assert.deepEqual(await ask(s, 'tools/call', { name: 'drop_tables' }).then((r) => [r.status, r.code]), [400, -32602])
    // What the headers say has to be what the body says.
    const bad = async (o: Parameters<typeof ask>[3], method = 'tools/list', params = {}) => { const r = await ask(s, method, params, o); return [r.status, r.code] }
    assert.deepEqual(await bad({ headers: { 'mcp-method': 'ping' } }), [400, -32020])
    assert.deepEqual(await bad({ headers: { 'mcp-method': '' } }), [400, -32020])
    assert.deepEqual(await bad({ headers: { 'mcp-protocol-version': '2025-11-25' } }), [400, -32020])
    assert.deepEqual(await bad({ headers: { 'mcp-name': 'count_rows' } }, 'tools/call', { name: 'list_tables' }), [400, -32020])
    assert.deepEqual(await bad({ headers: { 'mcp-name': `=?base64?${btoa('list_tables')}?=` } }, 'tools/call', { name: 'list_tables' }), [200, undefined])
    assert.deepEqual(await bad({ meta: { 'io.modelcontextprotocol/clientCapabilities': undefined } }), [400, -32602])
    const next = await ask(s, 'tools/list', {}, { headers: { 'mcp-protocol-version': '2099-01-01' }, meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } })
    assert.deepEqual([next.status, next.code, next.body.error.data.requested, next.body.error.data.supported[0]], [400, -32022, '2099-01-01', NOW])
  })

  it('talks to clients from before 2026', async () => {
    const s = docs()
    const hello = await ask(s, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } }, { old: true })
    assert.deepEqual([hello.result.protocolVersion, hello.result.serverInfo.name, hello.result.resultType], ['2025-06-18', 'stroke-studio', undefined])
    assert.equal((await ask(s, 'initialize', { protocolVersion: '1999-01-01' }, { old: true })).result.protocolVersion, '2025-11-25')
    assert.deepEqual((await ask(s, 'ping', {}, { old: true })).result, {})
    const r = await ask(s, 'tools/call', { name: 'list_tables', arguments: { search: 'tax' } }, { old: true, headers: { 'mcp-protocol-version': '2025-06-18' } })
    assert.equal(r.result.content[0].text, 'orders (points at users; columns total): One for each checkout.')
    assert.deepEqual(await ask(s, 'nothing', {}, { old: true }).then((x) => [x.status, x.code]), [200, -32601])
    const send = (body: string, headers: object = {}, method = 'POST') => s.fetch(new Request('http://localhost/docs/mcp', { method, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body } : {}) }))
    const quiet = await send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
    assert.deepEqual([quiet.status, await quiet.text()], [202, ''])
    assert.equal((await send('{')).status, 400)
    assert.equal((await send('[]')).status, 400)
    assert.equal((await send('{}', { 'content-type': 'text/plain' })).status, 415)
    for (const h of [{ origin: 'https://evil.com' }, { 'sec-fetch-site': 'cross-site' }]) assert.equal((await send('{}', h)).status, 403)
    for (const m of ['GET', 'DELETE']) assert.deepEqual(await send('', {}, m).then((x) => [x.status, x.headers.get('allow')]), [405, 'POST'])
  })

  it('reads, and says what went wrong', async () => {
    const s = docs({ data: true })
    assert.match(await use(s, 'list_tables'), /^odd\/na me\|x \(0 rows\)\norders \(2 rows; points at users\): One for each checkout\.\n/)
    assert.match(await use(s, 'list_tables', { search: 'zebra' }), /^Nothing about zebra/)
    const two = await use(s, 'describe_tables', { tables: ['ORDERS', 'main.users'] })
    assert.match(two, /^## orders\n[\s\S]+\n## users\n/)
    assert.match(two, /Used by: `orders\.user_id`\./)
    assert.equal(await use(s, 'describe_tables', { tables: ['order'] }), 'ERROR There is no table called order. Is it orders?')
    assert.match(await use(s, 'describe_tables', {}), /^ERROR/)
    assert.equal(await use(s, 'read_rows', { table: 'users', columns: ['name'], sort: [{ column: 'id', dir: 'desc' }], limit: 2 }), '[\n{"name":"cy"},\n{"name":"bob"}\n]\n2 rows. There are more.')
    assert.match(await use(s, 'read_rows', { table: 'users', filters: [{ column: 'mail', op: 'null' }] }), /"name":"cy","mail":null}\n]\n1 row\.$/)
    assert.equal(await use(s, 'count_rows', { table: 'users', filters: [{ column: 'mail', op: 'notNull' }] }), '2')
    assert.match(await use(s, 'read_rows', { table: 'users', columns: ['nope'] }), /^ERROR There is no column called nope\. There are id, name, mail\./)
    for (const t of ['read_rows', 'count_rows']) assert.match(await use(s, t, { table: 'secrets' }), /^ERROR There is no table called secrets\.$/)
    // One wide table doesn't fill all an agent can keep in mind.
    const d = db()
    for (let i = 0; i < 90; i++) d.prepare('insert into users (name) values (?)').run('x'.repeat(900))
    const long = await use(docs({ data: true }, d), 'read_rows', { table: 'users', limit: 100 })
    assert.ok(long.length < 26_000 && /as many as fit/.test(long))
  })

  it('never writes, and reads only what the page may', async () => {
    const bare = docs()
    assert.deepEqual((await ask(bare, 'tools/list')).result.tools.map((t: any) => t.name), ['list_tables', 'describe_tables'])
    for (const name of ['read_rows', 'count_rows', 'query']) assert.equal((await ask(bare, 'tools/call', { name, arguments: { table: 'users', sql: 'select 1' } })).code, -32602)
    assert.ok(!/rows/.test(await use(bare, 'list_tables')))
    const d = db()
    const seen: any[] = []
    const s = createStudio({ db: d, auth: () => ({ write: true, user: 'ana' }), onQuery: (e) => seen.push([e.kind, e.user, e.statements[0]!.sql]) })
    assert.equal(await use(s, 'query', { sql: 'select count(*) as n from users' }), '[\n{"n":3}\n]\n1 row.')
    for (const sql of ['delete from users', 'select 1; delete from users', 'with x as (select 1) delete from users', '']) assert.match(await use(s, 'query', { sql }), /^ERROR/, sql)
    assert.match(await use(s, 'query', { sql: 'select nope from users' }), /^ERROR no such column: nope/)
    assert.equal(d.prepare('select count(*) n from users').get()!.n, 3)
    assert.deepEqual(seen[0], ['query', 'ana', 'select count(*) as n from users'])
    assert.ok(!(await ask(createStudio({ db: d, auth: false, sql: false }), 'tools/list')).result.tools.some((t: any) => t.name === 'query'))
  })

  it('takes a password with each request', async () => {
    const s = docs({ auth: undefined, password: 'pass:word 9' })
    const code = async (x: typeof s, authorization?: string, method = 'server/discover') => (await ask(x, method, {}, { headers: authorization ? { authorization } : {} })).status
    const none = await s.fetch(new Request('http://localhost/docs/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))
    assert.deepEqual([none.status, none.headers.get('www-authenticate')], [401, 'Bearer'])
    assert.match(await none.text(), /Authorization: Bearer <password>/)
    assert.equal(await code(s, 'Bearer pass:word 9'), 200)
    assert.equal(await code(s, `Basic ${btoa('any:pass:word 9')}`), 200)
    assert.equal(await code(s, 'Bearer word 9'), 401)
    const people = docs({ auth: undefined, users: [{ name: 'ana', password: 'correct: horse' }, { name: 'bo', password: 'battery staple' }] })
    assert.equal(await code(people, 'Bearer ana:correct: horse'), 200)
    for (const wrong of ['Bearer correct: horse', 'Bearer bo:correct: horse', 'Bearer ', 'Digest x']) assert.equal(await code(people, wrong), 401, wrong)
    // Many at once are fine, and guesses are counted.
    assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 40 }, () => code(people, 'Bearer ana:correct: horse'))))], [200])
    for (let i = 0; i < 10; i++) await code(people, `Bearer ana:${i}`)
    assert.equal(await code(people, 'Bearer ana:correct: horse'), 429)
    assert.equal(await code(people, 'Bearer bo:battery staple'), 200)
  })
})
