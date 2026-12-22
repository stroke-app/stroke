/**
 * A database studio on a route of your own backend.
 *
 * ```ts
 * import { Hono } from 'hono'
 * import { createStudio } from 'stroke-studio'
 *
 * const studio = createStudio({ db: process.env.DATABASE_URL, password: process.env.STUDIO_PASSWORD, write: true })
 *
 * const app = new Hono()
 * app.all('/studio/*', (c) => studio.fetch(c.req.raw))
 * ```
 *
 * @module
 */
import { isLocalHost, passwordGate, sameSite } from './access.ts'
import type { Driver } from './drivers/types.ts'
import { fromClient, fromUrl } from './drivers/open.ts'
import { createEngine, StudioError, type Engine, type Ran } from './engine.ts'
import type { ErrorBody, Info } from './protocol.ts'

export type { Driver, Mode, Raw, RunOptions, Step } from './drivers/types.ts'
export type * from './protocol.ts'

export const VERSION = '0.1.0'

/** What `auth` can answer. `false` keeps the person out; a `Response` is sent as it is, such as a redirect to your sign-in page. */
export type AuthResult = boolean | { write?: boolean; user?: string } | Response

export interface QueryEvent {
  /** `query` is the SQL console, `save` an edit in the grid. */
  kind: 'query' | 'save'
  /** The statements, in order, with their parameters. */
  statements: Ran[]
  /** From `auth`, when it names one. */
  user?: string
  ms: number
  error?: string
}

export interface StudioOptions<Context = any> {
  /**
   * The database: a connection string, a client the app already has (`pg`,
   * `postgres`, `mysql2`, `better-sqlite3`, `node:sqlite`, `bun:sqlite`,
   * `@libsql/client`, PGlite, a D1 binding, Drizzle), or a function that
   * returns one, for example `(c) => c.env.DB` on Cloudflare.
   */
  db: string | object | undefined | ((context: Context) => unknown)
  /**
   * Who gets in. Runs before every call. The second argument is what the
   * framework has: Hono's context, or the Node request with your session on it.
   * `false` turns the check off, for development or behind a proxy that signs
   * people in. Then whoever reaches the server gets in: a request made by hand
   * can claim any host. One of `auth` and `password` is required.
   */
  auth?: false | ((request: Request, context: Context) => AuthResult | Promise<AuthResult>)
  /** Or one password for the studio, at least 8 characters. The page asks for it and keeps a signed cookie for a week. */
  password?: string
  /** Allow edits, and SQL that writes. Off by default. `auth` can decide it per person instead. */
  write?: boolean
  /** The SQL console and conditions written in SQL. On by default, and off when `exclude` is set. */
  sql?: boolean
  /** Tables nobody sees: names, `schema.name`, or patterns such as `auth.*`. */
  exclude?: string[]
  /** The name in the page's title and sidebar. The database's own by default. */
  name?: string
  /** Hosts that may be used with `auth: false`. Without it: localhost and private addresses, and none when `NODE_ENV` is `production`. */
  hosts?: string[]
  /** Milliseconds a statement may run. 15,000 by default. */
  timeout?: number
  /** Rows the SQL console gives back. 1,000 by default. */
  maxRows?: number
  /** Called after every edit and every console statement, for a log of who did what. */
  onQuery?: (event: QueryEvent) => void
}

type Handler = (request: Request, context?: any) => Promise<Response>

export interface Studio {
  /** The whole studio as one web-standard handler. Mount it on a path and everything under it. */
  fetch: Handler
  /** For `export const { GET, POST } = studio` in a Next.js route. */
  GET: Handler
  POST: Handler
  /** For Node servers: `app.use('/studio', studio.node)` in Express, Connect and NestJS. */
  node: (req: any, res: any, next?: (error?: unknown) => void) => void
  /** For Fastify: `app.register(studio.fastify, { prefix: '/studio' })`. */
  fastify: (app: any, options: unknown, done: () => void) => void
  /**
   * One call without HTTP, for a page that reaches you over a socket or RPC
   * (`mountStudio` in `stroke-studio/client` takes any transport). Nothing
   * checks who is asking: do that before you call it. `write` is the option
   * above unless it is given here, and `signal` stops a read or a statement.
   */
  call(name: string, body?: unknown, by?: { write?: boolean; user?: string; signal?: AbortSignal }, context?: any): Promise<unknown>
  /** Closes connections the studio opened itself. */
  close(): Promise<void>
}

interface Access {
  write: boolean
  user?: string
}

const JSON_TYPE = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
/**
 * An answer to a call. A long one goes compressed (a schema of 2,000 tables is
 * 2.7 MB, or 42 KB), but not on this machine, where that only costs time, and
 * not under Next.js, which does it itself.
 */
function answer(body: unknown, request: Request, host: string): Response {
  const text = JSON.stringify(body)
  if (text.length < 4096 || /^(localhost|127\.|\[::1\])/.test(host) || 'nextUrl' in request || !/\bgzip\b/.test(request.headers.get('accept-encoding') ?? '') || typeof CompressionStream === 'undefined')
    return new Response(text, { headers: JSON_TYPE })
  // Cloudflare would compress it a second time without `encodeBody`.
  return new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip')), { headers: { ...JSON_TYPE, 'content-encoding': 'gzip', vary: 'accept-encoding' }, encodeBody: 'manual' } as ResponseInit)
}
const reply = (body: unknown, status = 200, headers?: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: { ...JSON_TYPE, ...headers } })
const MAX_BODY = 4 << 20
class FromApp {
  error: unknown
  constructor(error: unknown) {
    this.error = error
  }
}

export function createStudio<Context = any>(options: StudioOptions<Context>): Studio {
  const { auth, password, exclude = [], write = false, timeout = 15_000, maxRows = 1000, onQuery } = options
  const sql = options.sql ?? !exclude.length
  // A missing environment variable must not leave the studio open, so an
  // undefined password is an error even with nothing else set.
  if (auth === undefined && !password) throw new Error('stroke-studio: say who gets in. Set `password`, or `auth: (request) => ...`, or `auth: false` for a studio anyone who reaches the route can use.')
  if ('password' in options && !password && auth !== false) throw new Error('stroke-studio: `password` is empty. Is the environment variable set?')
  if (password && password.length < 8) throw new Error('stroke-studio: `password` needs at least 8 characters.')

  const gate = password ? passwordGate(password) : null
  const patterns = exclude.map((x) => new RegExp(`^${(x.includes('.') ? x : `*.${x}`).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'))
  const hidden = (schema: string, table: string) => patterns.some((p) => p.test(`${schema}.${table}`))

  const engineFor = (driver: Driver) => createEngine(driver, { timeout, maxRows, hidden })
  /** Per connection string or client, so a Worker that gets a new `env` for each request doesn't start over. */
  const urls = new Map<string, Promise<Engine>>()
  const clients = new WeakMap<object, Engine>()
  async function engine(context: Context): Promise<Engine> {
    let db = options.db
    // Some clients are functions too, with their methods on them.
    if (typeof db === 'function' && !Object.keys(db).length) db = (await (db as (c: Context) => unknown)(context)) as object
    if (typeof db === 'string' && db) {
      const uri = db
      let e = urls.get(uri)
      if (!e) {
        urls.set(uri, (e = fromUrl(uri).then(engineFor)))
        // The next call tries again.
        e.catch(() => urls.delete(uri))
      }
      return e
    }
    let e = clients.get(db as object)
    if (!e) {
      e = engineFor(fromClient(db))
      clients.set(db as object, e)
    }
    return e
  }

  async function access(request: Request, context: Context): Promise<Access | Response | null> {
    if (gate && (await gate.ok(request))) return { write }
    if (!auth) return auth === false && !gate ? { write } : null
    let r
    try {
      r = await auth(request, context)
    } catch (error) {
      // The app's own error, for the app to answer: what it says is not for someone who isn't signed in.
      throw new FromApp(error)
    }
    if (r instanceof Response) return r
    if (!r) return null
    return r === true ? { write } : { write: r.write ?? write, user: r.user }
  }

  async function read(request: Request): Promise<unknown> {
    const text = await request.text()
    if (text.length > MAX_BODY) throw new StudioError('That is too large to send at once.', 413)
    try {
      return text ? JSON.parse(text) : {}
    } catch {
      throw new StudioError('The body is not JSON.')
    }
  }

  async function call(name: string, body: any, context: Context, who: Access, signal?: AbortSignal): Promise<unknown> {
    if (!body || typeof body !== 'object') throw new StudioError('Expected an object.')
    const e = await engine(context)
    if (!sql && (name === 'query' || body.where)) throw new StudioError('SQL is turned off in this studio.', 403)
    if (!who.write && name === 'save') throw new StudioError('This studio is read-only.', 403)

    /** Runs `fn` and tells `onQuery` what it did. */
    const logged = async <T>(kind: QueryEvent['kind'], fn: (ran: (s: Ran[]) => void) => Promise<T>): Promise<T> => {
      let statements: Ran[] | null = null
      const start = performance.now()
      const tell = (error?: string) => {
        if (!statements || !onQuery) return
        try {
          onQuery({ kind, statements, user: who.user, ms: Math.round(performance.now() - start), ...(error ? { error } : {}) })
        } catch { /* a log that fails must not fail the query it is about */ }
      }
      try {
        const out = await fn((s) => (statements = s.map(({ sql, params }) => ({ sql, params }))))
        tell()
        return out
      } catch (err) {
        tell(err instanceof Error ? err.message : String(err))
        throw err
      }
    }

    switch (name) {
      case 'info': {
        const i = await e.info()
        const features = ['schema', 'structure', 'filters', 'count', 'cell', ...(who.write ? ['save'] : ['readonly']), ...(sql ? ['query', 'where'] : [])]
        return { ...i, name: options.name || i.database || i.host, bridge: VERSION, features, readonly: !who.write, user: who.user, signOut: !!gate || undefined } satisfies Info
      }
      case 'schema': return e.schema()
      case 'structure': return e.structure(body)
      // These stop when nobody waits for them. A save does not: closing the page right after it must not undo it.
      case 'rows': return e.rows(body, signal)
      case 'count': return e.count(body, signal)
      case 'cell': return e.cell(body)
      case 'save': return body.dry ? e.save(body, () => {}) : logged('save', (ran) => e.save(body, ran))
      case 'query': return logged('query', (ran) => e.query(body, who.write, ran, signal))
      default: throw new StudioError('Not found.', 404)
    }
  }

  const fetch: Handler = async (request, context) => {
    const url = new URL(request.url)
    const host = request.headers.get('host') ?? url.host
    const live = (globalThis as any).process?.env?.NODE_ENV === 'production'
    if (auth === false && !gate && (live || !isLocalHost(host)) && !options.hosts?.some((h) => h === host || h === host.replace(/:\d+$/, '')))
      return new Response(`This studio has no sign-in (auth: false), so it only answers on this machine and its network${live ? ', and not in production' : ''}. To use it on ${host}, set \`password\` or \`auth\`, or add the name to \`hosts\`.\n`, { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } })

    const secure = url.protocol === 'https:' || /^https/.test(request.headers.get('x-forwarded-proto') ?? '')
    const api = /\/api\/(\w+)$/.exec(url.pathname)
    try {
      if (request.method === 'POST' && api) {
        if (!sameSite(request, request.headers.get('x-forwarded-host') ?? host)) return reply({ error: 'That came from another site.' }, 403)
        // A form can't send this type, so a page elsewhere can't post here without asking first.
        if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return reply({ error: 'Expected application/json.' }, 415)
        if (Number(request.headers.get('content-length')) > MAX_BODY) return reply({ error: 'That is too large to send at once.' }, 413)
        if (gate && api[1] === 'login') {
          const cookie = await gate.login(((await request.json()) as any)?.password, secure)
          if (cookie === 'slow') return reply({ error: 'Too many wrong passwords. Wait a minute.' }, 429)
          return cookie ? reply({ ok: true }, 200, { 'set-cookie': cookie }) : reply({ error: 'Wrong password.' }, 401)
        }
        if (gate && api[1] === 'logout') return reply({ ok: true }, 200, { 'set-cookie': await gate.logout(secure) })
        const who = await access(request, context)
        if (who instanceof Response) return who
        if (!who) return reply({ error: gate ? 'Enter the password.' : 'Not signed in.', login: !!gate } satisfies ErrorBody, 401)
        return answer(await call(api[1]!, await read(request), context, who, request.signal), request, host)
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return reply({ error: 'Not found.' }, 404)
      const { page, script } = await import('./page.ts')
      const code = script(request, url.pathname)
      if (code) return code
      // Behind a password the page itself is not a secret: it is the sign-in form.
      const who = gate ? null : await access(request, context)
      if (who instanceof Response) return who
      if (!gate && !who) return new Response('Not signed in.\n', { status: 401, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
      return page(request)
    } catch (err) {
      if (err instanceof FromApp) throw err.error
      return failure(err)
    }
  }

  const node: Studio['node'] = (req, res, next) => {
    void toRequest(req, res)
      .then((r) => fetch(r, req))
      .then((r) => send(res, r))
      .catch((err) => (next ? next(err) : res.headersSent ? res.destroy() : res.writeHead(500).end()))
  }

  return {
    fetch,
    GET: fetch,
    POST: fetch,
    node,
    fastify(app, _options, done) {
      const handle = async (req: any, rep: any) => {
        // Fastify has read the body already, and `request` is where its plugins put the session.
        const r = await fetch(await toRequest(req.raw, rep.raw, req.body), req)
        // Not before: until then an error is still Fastify's to answer.
        rep.hijack()
        await send(rep.raw, r).catch(() => rep.raw.destroy())
      }
      app.route({ method: ['GET', 'POST'], url: '/', handler: handle })
      app.route({ method: ['GET', 'POST'], url: '/*', handler: handle })
      done()
    },
    call: (name, body = {}, by, context) => call(name, body, context, { write: by?.write ?? write, user: by?.user }, by?.signal),
    async close() {
      await Promise.all([...urls.values()].map((e) => e.then((x) => x.close(), () => {})))
      urls.clear()
    },
  }
}

/** What the database said, without the stack or anything about the connection. */
function failure(err: unknown): Response {
  const e = err as any
  const message = e?.message || e?.code || String(err)
  const status = err instanceof StudioError ? err.status : 400
  return reply({
    error: String(message),
    ...(typeof e?.code === 'string' ? { code: e.code } : {}),
    ...(Number(e?.position) > 0 ? { position: Number(e.position) } : {}),
    ...(typeof e?.hint === 'string' ? { hint: e.hint } : {}),
    ...(typeof e?.detail === 'string' ? { detail: e.detail } : {}),
  } satisfies ErrorBody, status)
}

async function toRequest(req: any, res: any, parsed: unknown = req.body): Promise<Request> {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers as Record<string, string | string[] | undefined>)) {
    // `:authority` and friends, from HTTP/2.
    if (v === undefined || k.startsWith(':')) continue
    for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x)
  }
  const host = req.headers.host ?? req.headers[':authority'] ?? 'localhost'
  if (!headers.has('host')) headers.set('host', host)
  let body: string | undefined
  if (req.method === 'POST') {
    // express.json() and others read the stream before this; then the result is all there is.
    if (parsed !== undefined && (req.readableEnded || req.complete || typeof parsed === 'string' || Object.keys(parsed as object).length)) body = typeof parsed === 'string' ? parsed : JSON.stringify(parsed)
    else {
      const chunks: Uint8Array[] = []
      let size = 0
      for await (const c of req) {
        if ((size += c.length) > MAX_BODY) throw new StudioError('That is too large to send at once.', 413)
        chunks.push(c)
      }
      body = new TextDecoder().decode(await new Blob(chunks as BlobPart[]).arrayBuffer())
    }
  }
  const gone = new AbortController()
  res.on('close', () => res.writableEnded || gone.abort())
  return new Request(new URL(req.url || '/', `${req.socket?.encrypted ? 'https' : 'http'}://${host}`), { method: req.method, headers, body, signal: gone.signal })
}

async function send(res: any, r: Response) {
  res.statusCode = r.status
  r.headers.forEach((v, k) => res.setHeader(k, v))
  res.end(new Uint8Array(await r.arrayBuffer()))
}
