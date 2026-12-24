/** The studio's calls as functions. */
import type { CallName, Calls } from './protocol.ts'

/** Whom a call from the app is for. Nothing checks who is asking, so do that first. */
export interface Caller {
  /** What `write` says for the studio when left out. */
  write?: boolean
  /** The name `onQuery` and plugins are told. */
  user?: string
  /** Stops a read or a statement. */
  signal?: AbortSignal
  /** What `db` gets, when it is a function. */
  context?: any
}

/** Every call of the studio itself. One that needs no body can go without. */
export type CoreApi = {
  [N in CallName]: object extends Calls[N]['body']
    ? (body?: Calls[N]['body'], by?: Caller) => Promise<Calls[N]['result']>
    : (body: Calls[N]['body'], by?: Caller) => Promise<Calls[N]['result']>
}
