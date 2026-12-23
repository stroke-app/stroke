/** The same studio in each framework, over real HTTP. */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { serve } from '@hono/node-server'
import express from 'express'
import Fastify from 'fastify'
import { Hono } from 'hono'
import { createStudio } from '../src/index.ts'
import { toNodeHandler } from '../src/integrations/node.ts'
import { toFastifyPlugin } from '../src/integrations/fastify.ts'
import { toNextJsHandler } from '../src/integrations/next-js.ts'
import { toAstroHandler } from '../src/integrations/astro.ts'
import { toReactRouterHandler } from '../src/integrations/react-router.ts'
import { toSolidStartHandler } from '../src/integrations/solid-start.ts'
import { toSvelteKitHandler } from '../src/integrations/svelte-kit.ts'
import { toTanStackStartHandler } from '../src/integrations/tanstack-start.ts'

const db = new DatabaseSync(':memory:')
db.exec("create table users (id integer primary key, name text); insert into users (name) values ('ada')")
const closers: (() => unknown)[] = []
after(() => Promise.all(closers.map((c) => c())))
const port = (s: Server) => new Promise<number>((r) => { const go = () => r((s.address() as any).port); s.listening ? go() : s.once('listening', go) })

async function check(base: string, extra: Record<string, string> = {}) {
  const page = await fetch(base, { headers: extra })
  assert.equal(page.status, 200)
  const name = /studio-\w+\.js/.exec(await page.text())![0]
  // For agents, wherever the framework says the route begins.
  assert.equal(new URL(/<(.+?)>/.exec(page.headers.get('link')!)![1]!, base).pathname, `${new URL(base).pathname.replace(/\/$/, '')}/llms.txt`)
  const mcp = await fetch(`${base.replace(/\/$/, '')}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_tables"}}' })
  assert.equal(((await mcp.json()) as any).result.content[0].text, 'users (1 row)')
  // The browser looks next to the page, with or without a slash at the end of its address.
  const js = await fetch(`${base.replace(/\/$/, '')}/${name}`, { headers: extra })
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type')!, /javascript/)
  assert.ok((await js.text()).length > 1000)
  const call = async (n: string, b: unknown) => {
    const r = await fetch(`${base.replace(/\/$/, '')}/api/${n}`, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(b) })
    return [r.status, await r.json()] as [number, any]
  }
  assert.equal((await call('info', {}))[1].engine, 'sqlite')
  const [status, r] = await call('rows', { schema: 'main', table: 'users', limit: 5 })
  assert.equal(status, 200)
  assert.deepEqual(r.rows, [[1, 'ada']])
  assert.equal((await call('nope', {}))[0], 404)
}

describe('frameworks', () => {
  const studio = createStudio({ db, auth: false })

  it('hono', async () => {
    const app = new Hono()
    app.all('/studio/*', (c) => studio.handler(c.req.raw))
    app.route('/admin', new Hono().all('/db/*', (c) => studio.handler(c.req.raw)))
    // What a proxy or Hono 4's mount() does: the studio never sees the path it is on.
    app.all('/cut/*', (c) => studio.handler(new Request(c.req.url.replace('/cut', ''), c.req.raw)))
    const s = serve({ fetch: app.fetch, port: 0 }) as Server
    closers.push(() => s.close())
    const at = await port(s)
    await check(`http://127.0.0.1:${at}/studio`)
    await check(`http://127.0.0.1:${at}/studio/`)
    await check(`http://127.0.0.1:${at}/admin/db/`)
    await check(`http://127.0.0.1:${at}/cut/`)
  })

  it('express, before and after its body parser', async () => {
    const app = express()
    app.use('/studio', toNodeHandler(studio))
    app.use(express.json())
    app.use('/after', toNodeHandler(studio))
    const s = app.listen(0)
    closers.push(() => s.close())
    const at = await port(s)
    await check(`http://127.0.0.1:${at}/studio`)
    await check(`http://127.0.0.1:${at}/after/`)
  })

  it('express, with the session of the app', async () => {
    const own = createStudio({ db, auth: (_r, req) => req.user === 'ada' && { user: req.user } })
    const app = express()
    app.use((req: any, _res, next) => { req.user = req.headers['x-user']; next() })
    app.use('/studio', toNodeHandler(own))
    const s = app.listen(0)
    closers.push(() => s.close())
    const at = await port(s)
    assert.equal((await fetch(`http://127.0.0.1:${at}/studio`)).status, 401)
    await check(`http://127.0.0.1:${at}/studio`, { 'x-user': 'ada' })
  })

  it('fastify', async () => {
    const app = Fastify()
    app.register(toFastifyPlugin(studio), { prefix: '/studio' })
    app.get('/', async () => 'mine')
    await app.listen({ port: 0 })
    closers.push(() => app.close())
    const at = (app.server.address() as any).port
    await check(`http://127.0.0.1:${at}/studio`)
    await check(`http://127.0.0.1:${at}/studio/`)
    assert.equal(await (await fetch(`http://127.0.0.1:${at}/`)).text(), 'mine')
  })

  it('fastify answers an error of the app', async () => {
    const app = Fastify()
    app.setErrorHandler((e: any, _req, rep) => rep.code(418).send(e.message))
    app.register(toFastifyPlugin(createStudio({ db, auth: () => { throw new Error('mine') } })), { prefix: '/studio' })
    await app.listen({ port: 0 })
    closers.push(() => app.close())
    const r = await fetch(`http://127.0.0.1:${(app.server.address() as any).port}/studio`)
    assert.deepEqual([r.status, await r.text()], [418, 'mine'])
  })

  it('node:http', async () => {
    const s = createServer((req, res) => (req.url!.startsWith('/studio') ? toNodeHandler(studio)(req, res) : res.end('mine'))).listen(0)
    closers.push(() => s.close())
    await check(`http://127.0.0.1:${await port(s)}/studio`)
  })

  it('routes that get an event', async () => {
    const seen: unknown[] = []
    const own = createStudio({ db, auth: (_r, event) => (seen.push(event.locals?.user), true) })
    const ask = (path: string, init?: RequestInit) => new Request(`http://localhost:3000/studio${path}`, init)
    for (const to of [toSvelteKitHandler, toSolidStartHandler, toAstroHandler, toTanStackStartHandler]) {
      const { GET, POST } = to(own)
      assert.equal((await GET({ request: ask(''), locals: { user: 'ada' } } as any)).status, 200)
      assert.equal((await POST({ request: ask('/api/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), locals: { user: 'ada' } } as any)).status, 200)
    }
    assert.deepEqual(new Set(seen), new Set(['ada']))
  })

  // Not dependencies: TEST_MORE=<path to a node_modules with them> runs these too.
  describe('and the ones that are not installed here', { skip: process.env.TEST_MORE ? false : 'TEST_MORE is not set' }, () => {
    const load = (name: string) => import(pathToFileURL(createRequire(`${process.env.TEST_MORE}/x.js`).resolve(name)).href)

    it('koa', async () => {
      const [{ default: Koa }, { default: Router }] = await Promise.all([load('koa'), load('@koa/router')])
      const node = toNodeHandler(studio)
      const router = new Router().all(['/studio', '/studio/{*path}'], async (ctx: any) => {
        ctx.respond = false
        await node(ctx.req, ctx.res)
      })
      const s = new Koa().use(router.routes()).listen(0)
      closers.push(() => s.close())
      const at = await port(s)
      await check(`http://127.0.0.1:${at}/studio`)
      await check(`http://127.0.0.1:${at}/studio/`)
    })

    it('elysia', async () => {
      const { Elysia } = await load('elysia')
      const app = new Elysia().mount('/studio', studio.handler)
      const s = serve({ fetch: (r) => app.handle(r), port: 0 }) as Server
      closers.push(() => s.close())
      await check(`http://127.0.0.1:${await port(s)}/studio/`)
    })

    it('h3', async () => {
      const { H3 } = await load('h3')
      const app = new H3().all('/studio', (event: any) => studio.handler(event.req, event)).all('/studio/**', (event: any) => studio.handler(event.req, event))
      const s = serve({ fetch: (r) => app.fetch(r), port: 0 }) as Server
      closers.push(() => s.close())
      const at = await port(s)
      await check(`http://127.0.0.1:${at}/studio`)
      await check(`http://127.0.0.1:${at}/studio/`)
    })

    it('nestjs', async () => {
      await load('reflect-metadata')
      const [{ NestFactory }, { Module }] = await Promise.all([load('@nestjs/core'), load('@nestjs/common')])
      class App {}
      Module({})(App)
      const app = await NestFactory.create(App, { logger: false })
      app.use('/studio', toNodeHandler(studio))
      await app.listen(0)
      closers.push(() => app.close())
      await check(`${(await app.getUrl()).replace('[::1]', 'localhost')}/studio`)
    })

    it('react router', async () => {
      const { createRequestHandler } = await load('react-router')
      const { loader, action } = toReactRouterHandler(studio)
      const root = { id: 'root', path: '', module: { default: () => null } }
      const route = { id: 'studio', parentId: 'root', path: 'studio/*', module: { loader, action } }
      const handle = createRequestHandler({ routes: { root, studio: route }, entry: { module: { default: () => new Response('') } }, assets: { entry: { imports: [], module: '' }, routes: {}, url: '', version: '' }, publicPath: '/', assetsBuildDirectory: '', future: {}, ssr: true, isSpaMode: false, prerender: [], routeDiscovery: { mode: 'initial' }, allowedActionOrigins: false } as any, 'production')
      const s = serve({ fetch: (r) => handle(r), port: 0 }) as Server
      closers.push(() => s.close())
      await check(`http://127.0.0.1:${await port(s)}/studio`)
    })
  })

  it('a Next.js route, and anything else that takes a Request', async () => {
    const { GET, POST } = toNextJsHandler(studio)
    const ctx = { params: Promise.resolve({ path: ['api', 'info'] }) }
    assert.equal((await GET(new Request('http://localhost:3000/studio'), ctx)).status, 200)
    const r = await POST(new Request('http://localhost:3000/studio/api/info', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), ctx)
    assert.equal(((await r.json()) as any).engine, 'sqlite')
    // It drops content-encoding from a route's answer, so its script has to come as plain text.
    const name = /studio-\w+\.js/.exec(await (await GET(new Request('http://localhost:3000/studio'), ctx)).text())![0]
    const ask = () => new Request(`http://localhost:3000/studio/${name}`, { headers: { 'accept-encoding': 'gzip, br' } })
    assert.equal((await GET(ask(), ctx)).headers.get('content-encoding'), 'gzip')
    const plain = await GET(Object.assign(ask(), { nextUrl: new URL('http://localhost:3000') }), ctx)
    assert.equal(plain.headers.get('content-encoding'), null)
    assert.match(await plain.text(), /^[\x20-\x7e]{100}/)
  })
})
