/** Puts a studio together: its calls, the HTTP handler in front of them, and the same calls for the app. */
import type { Caller, CoreApi } from './api.ts'
import { CALLS, createDispatcher } from './calls.ts'
import { AppError } from './error.ts'
import { createHandler, type Handler } from './handler.ts'
import { checkAccess, isBuilding, type ReferenceOptions, type StudioOptions } from './options.ts'
import type { Asker, PluginApi, StudioPlugin } from './plugins.ts'

/** The studio's calls, and those its plugins add, for the app's own code. */
export type StudioApi<Plugins extends readonly StudioPlugin[] = readonly StudioPlugin[]> = CoreApi & PluginApi<Plugins>

export interface Studio<Plugins extends readonly StudioPlugin[] = readonly StudioPlugin[]> {
  /** The whole studio: a web `Request` in, a `Response` out. `context` goes to `auth`, `db` and plugins. */
  handler: Handler
  /** The same function under the name Cloudflare, Bun and Deno look for, so a studio can be a default export. */
  fetch: Handler
  /** The studio's calls without HTTP, with their types: `studio.api.rows({ schema: 'public', table: 'users', limit: 10 })`. */
  api: StudioApi<Plugins>
  /** One call by its name, for a page that reaches you over a socket or RPC (`mountStudio` in `stroke-studio/client`). */
  call(name: string, body?: unknown, by?: Caller): Promise<unknown>
  /** Closes connections the studio opened itself. */
  close(): Promise<void>
}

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
 * app.all('/studio/*', (c) => studio.handler(c.req.raw, c))
 * ```
 */
export function createStudio<Context = any, const Plugins extends readonly StudioPlugin[] = readonly StudioPlugin[]>(options: StudioOptions<Context, Plugins>): Studio<Plugins> {
  return create(options)
}

/**
 * Pages that explain the database, on a route of their own: every table and
 * column with what it is for, how they are linked, and the code to use them.
 * Nothing can be written through it, and no row is read unless `data` is on.
 *
 * ```ts
 * const docs = createReference({ db: process.env.DATABASE_URL, password: process.env.DOCS_PASSWORD })
 * app.all('/docs/*', (c) => docs.handler(c.req.raw, c))
 * ```
 */
export function createReference<Context = any, const Plugins extends readonly StudioPlugin[] = readonly StudioPlugin[]>(options: ReferenceOptions<Context, Plugins>): Studio<Plugins> {
  const { data = false, ...rest } = options
  // Whatever a caller without types adds, it stays read-only.
  return create({ ...rest, write: false, sql: false }, { data })
}

function create<Plugins extends readonly StudioPlugin[]>(given: StudioOptions<any, Plugins>, reference?: { data: boolean }): Studio<Plugins> {
  const options = settle(given, reference)
  try {
    checkAccess(options)
  } catch (error) {
    if (!isBuilding()) throw error
    const shut = async (): Promise<never> => { throw error }
    return { handler: shut, fetch: shut, api: {} as StudioApi<Plugins>, call: shut, close: async () => {} }
  }
  const rules = {
    write: options.write ?? false,
    sql: options.sql ?? !options.exclude?.length,
    bare: !!reference && !reference.data,
    signOut: !!(options.password || options.users?.length),
  }
  const calls = createDispatcher(options, rules, apiFor)

  /** Nobody may write in a reference, whatever `auth` or the caller says. */
  const may = (write: boolean | undefined) => !reference && (write ?? rules.write)

  /** For the app, its own errors as they were thrown. */
  async function call(name: string, body: unknown = {}, { write, user, signal, context }: Caller = {}): Promise<any> {
    try {
      return await calls.call(name, body, { write: may(write), user, signal, context })
    } catch (error) {
      throw error instanceof AppError ? error.cause : error
    }
  }
  /** The calls as functions. For a plugin, each as whoever is asking it. */
  function apiFor(asker?: Asker): CoreApi {
    const names = [...CALLS, ...calls.added]
    return Object.fromEntries(names.map((name) => [name, (body?: unknown, by?: Caller) => (asker ? calls.call(name, body ?? {}, { ...asker, signal: by?.signal ?? asker.signal }) : call(name, body, by))])) as unknown as CoreApi
  }

  const handler = createHandler(options, rules, { may, call: calls.call, reference: !!reference })
  return { handler, fetch: handler, api: apiFor() as StudioApi<Plugins>, call, close: calls.close }
}

/** The app's options, over those its plugins bring. */
function settle(given: StudioOptions, reference?: object): StudioOptions {
  const brought = (given.plugins ?? []).map((p) => p.init?.(given) ?? {})
  const set = Object.fromEntries(Object.entries(given).filter(([k, v]) => v !== undefined || k === 'password'))
  const options: StudioOptions = Object.assign({}, ...brought.toReversed(), set, { plugins: given.plugins })
  return reference ? { ...options, write: false, sql: false } : options
}
