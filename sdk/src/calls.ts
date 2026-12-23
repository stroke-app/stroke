/** Answers the studio's calls, whoever carries them here: HTTP, an agent, a socket or the app itself. */
import type { CoreApi } from './api.ts'
import { fromClient, fromUrl } from './drivers/open.ts'
import type { Driver } from './drivers/types.ts'
import { createEngine, type Engine, type Ran } from './engine.ts'
import { AppError, StudioError } from './error.ts'
import type { QueryEvent, StudioOptions } from './options.ts'
import { endpointsOf, type Asker, type HookCall, type HookResult } from './plugins.ts'
import type { CallName, Info, SchemaTable } from './protocol.ts'
import { VERSION } from './version.ts'

export const CALLS: readonly CallName[] = ['info', 'schema', 'indexes', 'structure', 'rows', 'count', 'cell', 'save', 'query']
/** What a reference without `data` answers. */
const BARE: readonly string[] = ['info', 'schema', 'indexes', 'structure']

export interface Rules {
  write: boolean
  sql: boolean
  /** No row may be read. */
  bare: boolean
  /** There is something to sign out of. */
  signOut: boolean
}

export interface Dispatcher {
  call(name: string, body: any, asker: Asker): Promise<any>
  /** The names plugins added. */
  added: readonly string[]
  close(): Promise<void>
}

export function createDispatcher(options: StudioOptions, { sql, bare, signOut }: Rules, apiFor: (asker: Asker) => CoreApi): Dispatcher {
  const { exclude = [], notes = {}, plugins = [], onQuery } = options
  const endpoints = endpointsOf(plugins, [...CALLS, 'login', 'logout'])
  const engine = enginesFor(options, exclude)

  /** What the database says about each table, with what the app says over it. */
  function noted(tables: SchemaTable[]): SchemaTable[] {
    const add = <T extends { comment?: string }>(x: T, ...ids: string[]): T => {
      const id = ids.find((i) => Object.hasOwn(notes, i))
      return id === undefined ? x : { ...x, comment: notes[id] }
    }
    return tables.map((t) => add({ ...t, ...(bare ? { rows: null } : {}), columns: t.columns.map((c) => add(c, `${t.schema}.${t.name}.${c.name}`, `${t.name}.${c.name}`)) }, `${t.schema}.${t.name}`, t.name))
  }

  /** Runs `fn` and tells `onQuery` what it did. */
  async function logged<T>(kind: QueryEvent['kind'], user: string | undefined, fn: (ran: (s: Ran[]) => void) => Promise<T>): Promise<T> {
    let statements: Ran[] | null = null
    const start = performance.now()
    const tell = (error?: string) => {
      if (!statements || !onQuery) return
      try {
        onQuery({ kind, statements, user, ms: Math.round(performance.now() - start), ...(error ? { error } : {}) })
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

  function allow(name: string, body: any, { write }: Asker) {
    if (!sql && (name === 'query' || body.where)) throw new StudioError('SQL is turned off in this studio.', 403)
    if (bare && !BARE.includes(name)) throw new StudioError('This reference shows no rows.', 403)
    if (!write && name === 'save') throw new StudioError('This studio is read-only.', 403)
  }

  async function answer(e: Engine, name: CallName, body: any, { write, user, signal }: Asker): Promise<unknown> {
    switch (name) {
      case 'info': {
        const i = await e.info()
        const features = ['schema', 'structure', 'indexes', 'filters', 'count', 'cell', ...(write ? ['save'] : ['readonly']), ...(sql ? ['query', 'where'] : [])]
        return { ...i, name: options.name || i.database || i.host, bridge: VERSION, features, readonly: !write, user, signOut: signOut || undefined, about: options.about, bare } satisfies Info
      }
      case 'schema': return { tables: noted((await e.schema()).tables) }
      case 'indexes': return e.indexes()
      case 'structure': return e.structure(body)
      // These stop when nobody waits for them. A save does not: closing the page right after it must not undo it.
      case 'rows': return e.rows(body, signal)
      case 'count': return e.count(body, signal)
      case 'cell': return e.cell(body)
      case 'save': return body.dry ? e.save(body, () => {}) : logged('save', user, (ran) => e.save(body, ran))
      case 'query': return logged('query', user, (ran) => e.query(body, write, ran, signal))
    }
  }

  return {
    added: [...endpoints.keys()],
    async call(name, body, asker) {
      if (!body || typeof body !== 'object') throw new StudioError('Expected an object.')
      const own = endpoints.get(name)
      if (own) {
        if (own.write && !asker.write) throw new StudioError('This studio is read-only.', 403)
        return ofApp(() => own.handler({ ...asker, body, api: apiFor(asker) }))
      }
      if (!CALLS.includes(name as CallName)) throw new StudioError('Not found.', 404)
      allow(name, body, asker)
      for (const { hooks } of plugins) {
        if (hooks?.before) body = (await ofApp(() => hooks.before!({ ...asker, name, body } as HookCall))) ?? body
      }
      let result: unknown
      try {
        result = await answer(await engine.of(asker.context), name as CallName, body, asker)
      } catch (error) {
        if (error && typeof error === 'object') said.add(error)
        throw error
      }
      for (const { hooks } of plugins) {
        if (hooks?.after) result = (await ofApp(() => hooks.after!({ ...asker, name, body, result } as HookResult))) ?? result
      }
      return result
    },
    close: engine.close,
  }
}

/** Errors of the database and the studio. A plugin that calls `api` passes them on. */
const said = new WeakSet<object>()

/** The app's code: only what it says with a `StudioError`, or what the database said through `api`, is for the page. */
export async function ofApp<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    throw error instanceof StudioError || error instanceof AppError || said.has(error as object) ? error : new AppError(error)
  }
}

/** An engine per connection string or client, so a Worker that gets a new `env` for each request doesn't start over. */
function enginesFor(options: StudioOptions, exclude: string[]) {
  const patterns = exclude.map((x) => new RegExp(`^${(x.includes('.') ? x : `*.${x}`).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'))
  const hidden = (schema: string, table: string) => patterns.some((p) => p.test(`${schema}.${table}`))
  const start = (driver: Driver) => createEngine(driver, { timeout: options.timeout ?? 15_000, maxRows: options.maxRows ?? 1000, hidden })
  const urls = new Map<string, Promise<Engine>>()
  const clients = new WeakMap<object, Promise<Engine>>()
  /** What the studio opened, and closes. */
  const ours = new Map<Engine, () => void>()

  async function of(context: unknown): Promise<Engine> {
    let db = options.db
    // Some clients are functions too, with their methods on them.
    if (typeof db === 'function' && !Object.keys(db).length) db = (await ofApp(() => (db as (c: unknown) => unknown)(context))) as object
    const url = typeof db === 'string' && db ? db : null
    const known = url !== null ? urls.get(url) : db ? clients.get(db as object) : undefined
    if (known) return known
    const forget = () => (url !== null ? urls.delete(url) : db && clients.delete(db as object))
    const opening = (url !== null ? fromUrl(url) : fromClient(db)).then((driver) => {
      const e = start(driver)
      if (url !== null || driver.opened) ours.set(e, forget)
      return e
    })
    if (url !== null) urls.set(url, opening)
    else if (db) clients.set(db as object, opening)
    // The next call tries again.
    opening.catch(forget)
    return opening
  }

  return {
    of,
    async close() {
      await Promise.allSettled(urls.values())
      const open = [...ours]
      ours.clear()
      await Promise.all(open.map(([e, forget]) => (forget(), e.close())))
    },
  }
}
