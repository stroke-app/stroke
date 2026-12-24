/** What a plugin can be: options it brings, hooks around the studio's calls, and calls of its own. */
import type { Caller, CoreApi } from './api.ts'
import type { StudioOptions } from './options.ts'
import type { CallName, Calls } from './protocol.ts'

/** Who is asking, and with what. `context` is what the framework gave the studio. */
export interface Asker<Context = any> {
  write: boolean
  user?: string
  context: Context
  signal?: AbortSignal
}

/** One of the studio's own calls. Checking `name` tells TypeScript what is in `body`. */
export type HookCall<Context = any> = Asker<Context> & { [N in CallName]: { name: N; body: Calls[N]['body'] } }[CallName]
/** The same call when it has its answer. */
export type HookResult<Context = any> = Asker<Context> & { [N in CallName]: { name: N; body: Calls[N]['body']; result: Calls[N]['result'] } }[CallName]

export interface EndpointCall<Body = Record<string, unknown>, Context = any> extends Asker<Context> {
  /** What was sent. It comes from outside, so check it. */
  body: Body
  /** The studio's own calls, with the rights of whoever is asking. */
  api: CoreApi
}

export interface Endpoint<Body = any, Result = any> {
  /** Only for people who may write. */
  write?: boolean
  handler: (call: EndpointCall<Body>) => Result | Promise<Result>
}

/**
 * Adds to a studio. Wrap it in a function when it has options, and end with
 * `satisfies StudioPlugin`, so its endpoints keep their types in `studio.api`.
 *
 * ```ts
 * const noDeletes = () => ({
 *   id: 'no-deletes',
 *   hooks: {
 *     before(call) {
 *       if (call.name === 'save' && call.body.changes.some((c) => c.op === 'delete')) throw new StudioError('Nothing is deleted here.', 403)
 *     },
 *   },
 * }) satisfies StudioPlugin
 * ```
 */
export interface StudioPlugin {
  /** Its name, once per studio. */
  id: string
  /** Runs when the studio is made. The options it returns count where the app set none. */
  init?: (options: StudioOptions) => Partial<StudioOptions> | void
  hooks?: {
    /** Before a call reaches the database, in the order of `plugins`. Throw a `StudioError` to refuse it, or return another body for it. */
    before?: (call: HookCall) => object | void | Promise<object | void>
    /** After a call that worked. What it returns goes out in place of the result. A save is in the database by then. */
    after?: (call: HookResult) => object | void | Promise<object | void>
  }
  /** Calls of its own: `POST <mount>/api/<name>`, and `studio.api.<name>()` on the server. Everyone the studio lets in can use them. */
  endpoints?: Record<string, Endpoint>
}

type Union<T> = (T extends unknown ? (x: T) => void : never) extends (x: infer R) => void ? R : never
type EndpointsOf<P> = P extends { endpoints: infer E } ? E : never
/** The calls that plugins add, with the types of their handlers. */
export type PluginApi<P extends readonly StudioPlugin[]> = [EndpointsOf<P[number]>] extends [never] ? unknown : {
  [N in keyof Union<EndpointsOf<P[number]>>]: Union<EndpointsOf<P[number]>>[N] extends { handler: (call: infer C) => infer R } ? (body: C extends { body: infer B } ? B : object, by?: Caller) => Promise<Awaited<R>> : never
}

const NAME = /^[a-z]\w*$/i

/** The endpoints of all plugins by name, checked so that none hides another or a call of the studio. */
export function endpointsOf(plugins: readonly StudioPlugin[], taken: readonly string[]): Map<string, Endpoint> {
  const out = new Map<string, Endpoint>()
  const ids = new Set<string>()
  for (const p of plugins) {
    if (!p.id || ids.has(p.id)) throw new Error(`stroke-studio: every plugin needs an \`id\` of its own${p.id ? ` (${p.id} is there twice)` : ''}.`)
    ids.add(p.id)
    for (const [name, endpoint] of Object.entries(p.endpoints ?? {})) {
      if (!NAME.test(name)) throw new Error(`stroke-studio: the endpoint ${name} of ${p.id} needs a name of letters and digits.`)
      if (taken.includes(name) || out.has(name)) throw new Error(`stroke-studio: the endpoint ${name} of ${p.id} is there already.`)
      out.set(name, endpoint)
    }
  }
  return out
}
