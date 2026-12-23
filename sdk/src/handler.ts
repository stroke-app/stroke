/**
 * The studio over HTTP. Everything is found by the end of its address, because
 * a framework may cut the front off: `/api/<name>` is a call, `/mcp` and
 * `/llms.txt` are for agents, and the rest is the page.
 */
import { isLocalHost, passwordGate, sameSite, type Person } from './access.ts'
import type { Dispatcher, Rules } from './calls.ts'
import { ofApp } from './calls.ts'
import { AppError, StudioError } from './error.ts'
import type { StudioOptions } from './options.ts'
import type { Asker } from './plugins.ts'
import type { ErrorBody, Info } from './protocol.ts'
import { failure, MAX_BODY, pack, PLAIN, reply, say } from './respond.ts'
import { VERSION } from './version.ts'

export type Handler = (request: Request, context?: any) => Promise<Response>

type Access = Pick<Asker, 'write' | 'user'>
interface Parts {
  may(write: boolean | undefined): boolean
  call: Dispatcher['call']
  reference: boolean
}

/** Files for agents, as they end an address. */
const FILE = /\/(llms\.txt|schema\.sql|(reference|tables\/.+)\.(md|json))$/

export function createHandler(options: StudioOptions, { write, sql, bare }: Rules, { may, call, reference }: Parts): Handler {
  const { auth, password, users, agents = true } = options
  const gate = password ? passwordGate([{ name: '', password }]) : users?.length ? passwordGate(users) : null
  const look = options.theme || options.customize === false || reference ? JSON.stringify([options.theme, options.customize === false, reference]) : ''

  /** Who is asking: what they may do, null for nobody, or the app's own answer. */
  async function access(request: Request, context: unknown): Promise<Access | Response | null> {
    const person = await gate?.who(request)
    if (person) return as(person)
    if (!auth) return auth === false && !gate ? { write } : null
    const r = await ofApp(() => auth(request, context))
    if (r instanceof Response) return r
    if (!r) return null
    return r === true ? { write } : { write: may(r.write), user: r.user }
  }
  const as = (p: Person): Access => ({ write: may(p.write), user: p.name || undefined })

  /** For scripts and agents: they send the password with each request, where a page has its cookie. */
  async function script(request: Request, context: unknown): Promise<Access | Response> {
    const person = await gate?.header(request)
    if (person === 'slow') return say('Too many tries. Wait a minute.', 429)
    const who = person ? as(person) : await access(request, context)
    if (who) return who
    // Not `Basic`: a browser would ask for a name and then send it with every call.
    return gate ? say(`Not signed in. Send the header Authorization: Bearer <${users ? 'name:password' : 'password'}>.`, 401, { 'www-authenticate': 'Bearer' }) : say('Not signed in.', 401)
  }

  /** With no sign-in, a public address must not show the database to everyone. */
  function exposed(host: string): Response | null {
    if (auth !== false || gate) return null
    const live = (globalThis as any).process?.env?.NODE_ENV === 'production'
    if ((!live && isLocalHost(host)) || options.hosts?.some((h) => h === host || h === host.replace(/:\d+$/, ''))) return null
    return new Response(`This studio has no sign-in (auth: false), so it only answers on this machine and its network${live ? ', and not in production' : ''}. To use it on ${host}, set \`password\` or \`auth\`, or add the name to \`hosts\`.\n`, { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }

  /** What is wrong with a POST before anything in it is read. */
  function refused(request: Request, host: string): Response | null {
    if (!sameSite(request, request.headers.get('x-forwarded-host') ?? host)) return reply({ error: 'That came from another site.' }, 403)
    // A form can't send this type, so a page elsewhere can't post here without asking first.
    if (!/^application\/json\b/i.test(request.headers.get('content-type') ?? '')) return reply({ error: 'Expected application/json.' }, 415)
    if (Number(request.headers.get('content-length')) > MAX_BODY) return tooLarge()
    return null
  }

  async function signIn(request: Request, secure: boolean): Promise<Response> {
    const cookie = await gate!.login(await body(request), secure)
    if (cookie === 'slow') return reply({ error: 'Too many tries. Wait a minute.' }, 429)
    return cookie ? reply({ ok: true }, 200, { 'set-cookie': cookie }) : reply({ error: users ? 'Wrong name or password.' : 'Wrong password.' }, 401)
  }

  async function answer(name: string, request: Request, context: unknown, host: string, secure: boolean): Promise<Response> {
    if (gate && name === 'login') return signIn(request, secure)
    if (gate && name === 'logout') return reply({ ok: true }, 200, { 'set-cookie': await gate.logout(secure) })
    const who = await access(request, context)
    if (who instanceof Response) return who
    if (!who) return reply({ error: gate ? 'Sign in first.' : 'Not signed in.', login: users ? 'name' : !!gate, title: gate ? options.name : undefined } satisfies ErrorBody, 401)
    const out = await call(name, await body(request), { ...who, context, signal: request.signal })
    // Said here and not in the call: over a socket there are no files next to the page.
    return pack(JSON.stringify(agents && name === 'info' ? { ...(out as Info), agents } : out ?? null), request, host)
  }

  async function mcp(request: Request, context: unknown, host: string): Promise<Response> {
    const who = await script(request, context)
    if (who instanceof Response) return who
    const [{ mcp: ask, toolsFor }, text] = await Promise.all([import('./agents.ts'), request.text()])
    if (text.length > MAX_BODY) return tooLarge()
    // Whoever it is, it only reads.
    const r = await ask(text, request.headers, { version: VERSION, tools: toolsFor({ rows: !bare, sql }), call: (name, args = {}) => call(name, args, { ...who, write: false, context, signal: request.signal }) })
    if (!r.body) return new Response(null, { status: r.status })
    return r.status === 200 ? pack(JSON.stringify(r.body), request, host) : reply(r.body, r.status)
  }

  async function file(path: string, request: Request, context: unknown, host: string): Promise<Response> {
    const who = await script(request, context)
    if (who instanceof Response) return who
    const { file: write, toolsFor } = await import('./agents.ts')
    const f = await write(path, (name, args = {}) => call(name, args, { ...who, context, signal: request.signal }), toolsFor({ rows: !bare, sql }))
    if (!f) return say('There is no table of that name. The list is in llms.txt.', 404)
    const headers = { ...PLAIN, 'content-type': f.type, 'x-robots-tag': 'noindex' }
    return request.method === 'HEAD' ? new Response(null, { headers }) : pack(f.text, request, host, headers)
  }

  async function page(path: string, request: Request, context: unknown): Promise<Response> {
    const { page: draw, asset } = await import('./page.ts')
    const code = await asset(request, path)
    if (code) return code
    // Behind a password the page itself is not a secret: it is the sign-in form.
    const who = gate ? null : await access(request, context)
    if (who instanceof Response) return who
    if (!gate && !who) return say('Not signed in.', 401)
    return draw(request, look, agents ? path.slice(path.lastIndexOf('/') + 1) : null)
  }

  async function route(request: Request, context: unknown): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname
    const host = request.headers.get('host') ?? url.host
    const closed = exposed(host)
    if (closed) return closed

    const name = /\/api\/(\w+)$/.exec(path)?.[1]
    const forAgent = agents && !name && path.endsWith('/mcp')
    if (request.method === 'POST' && (name || forAgent)) {
      const no = refused(request, host)
      if (no) return no
      if (!name) return mcp(request, context, host)
      return answer(name, request, context, host, url.protocol === 'https:' || /^https/.test(request.headers.get('x-forwarded-proto') ?? ''))
    }
    if (forAgent) return reply({ error: 'This is an MCP server: it takes POST.' }, 405, { allow: 'POST' })
    if (request.method !== 'GET' && request.method !== 'HEAD') return reply({ error: 'Not found.' }, 404)
    if (agents) {
      if (FILE.test(path)) return file(path, request, context, host)
      // An agent that asks for the page itself gets the way in as text.
      const accept = request.headers.get('accept') ?? ''
      if (/\btext\/markdown\b/.test(accept) && !/\btext\/html\b/.test(accept)) return file(`${path.replace(/\/$/, '')}/llms.txt`, request, context, host)
    }
    return page(path, request, context)
  }

  return async (request, context) => {
    try {
      return await route(request, context)
    } catch (error) {
      if (error instanceof AppError) throw error.cause
      return failure(error)
    }
  }
}

const tooLarge = () => reply({ error: 'That is too large to send at once.' }, 413)

async function body(request: Request): Promise<any> {
  const text = await request.text()
  if (text.length > MAX_BODY) throw new StudioError('That is too large to send at once.', 413)
  try {
    return text ? JSON.parse(text) : {}
  } catch {
    throw new StudioError('The body is not JSON.')
  }
}
