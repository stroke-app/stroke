import type { Cell, Dialect } from '../protocol.ts'

export interface Step {
  sql: string
  params?: unknown[]
  /** The rows this must change. Anything else undoes the whole run. */
  expect?: number
  /** None is fine too. A row to delete that is gone already is no reason to undo the rest. */
  orNone?: boolean
  /** Read this many rows and leave the rest in the database. */
  max?: number
}

/**
 * - `read`: one transaction the database itself keeps read-only, always rolled back.
 * - `write`: one transaction, committed when every step worked.
 * - `raw`: one connection and no transaction, for statements that refuse one (VACUUM, CREATE DATABASE).
 */
export type Mode = 'read' | 'write' | 'raw'

export interface RunOptions {
  mode: Mode
  /** Milliseconds a statement may take. SQLite runs in-process and can't be stopped. */
  timeout: number
  /** A `raw` statement leaves something on the connection (SET, BEGIN), so the app's pool must not get it back. */
  sticky?: boolean
  /** Aborted when nobody waits for the answer any more. */
  signal?: AbortSignal
}

export interface Raw {
  columns: string[]
  types: string[]
  rows: Cell[][]
  /** Rows changed, or null for a statement that gives rows. */
  changed: number | null
  command?: string
}

/** What the studio needs from a database. Pass an object like this as `db` to bring your own. */
export interface Driver {
  dialect: Dialect
  run(steps: Step[], options: RunOptions): Promise<Raw[]>
  /** Where the connection goes, for the page to show. Never credentials. */
  host?: string
  database?: string
  /** Said by the driver when the database won't say it. */
  version?: string
  /** No read-only mode in the database (D1): only what the statement's text says can be checked. */
  textOnly?: boolean
  /** Each `raw` statement has a session of its own, as over HTTP, so a BEGIN would hold nothing together. */
  apart?: boolean
  /** The studio opened these connections itself, so `studio.close()` closes them. */
  opened?: boolean
  close?(): Promise<void> | void
}

/**
 * Stops a statement from a second connection. Only while it runs: later, that
 * connection has the app's next query on it. So `end` says whether a stop went
 * out, after it has arrived, and such a connection is not given back.
 */
export function stopper(open: () => Promise<{ query(): Promise<unknown>; release(): void }>): { stop(): void; end(): Promise<boolean> } {
  let over = false
  let sent: Promise<unknown> | undefined
  return {
    stop() {
      open().then(async (k) => {
        // The pool may have had none free until now.
        if (!over) await (sent = k.query().catch(() => {}))
        k.release()
      }).catch(() => {})
    },
    async end() {
      over = true
      await sent
      return !!sent
    },
  }
}

export class ExpectError extends Error {
  constructor(want: number, got: number) {
    super(got === 0 ? 'That row is gone, or its key changed. Nothing was saved.' : `That would change ${got} rows, not ${want}. Nothing was saved.`)
  }
}

export function checkStep(step: Step, changed: number | null): void {
  if (step.expect !== undefined && changed !== step.expect && !(step.orNone && changed === 0)) throw new ExpectError(step.expect, changed ?? 0)
}

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'))
export function hex(bytes: Uint8Array): string {
  let out = '\\x'
  for (const b of bytes) out += HEX[b]
  return out
}

/** A number when a double holds it exactly, else its text. */
export function exact(v: bigint | string): number | string {
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : String(v)
}
