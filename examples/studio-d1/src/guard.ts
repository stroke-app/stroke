/**
 * Lets strangers write SQL against a D1 database: only reads, only cheap ones,
 * and the same one is read once. A database that nobody can change can keep
 * its answers.
 */

/** Rows of the largest table. A plan names a table by its alias, so any scan counts as this one. */
const LARGEST = 6_000
/** Rows of `sqlite_master` here, with room to spare. */
const CATALOG = 20
/** Rows one statement may read. */
export const MOST = 200_000

export interface PlanRow { id: number; parent: number; detail: string }

/** About how many rows a statement reads, from its `EXPLAIN QUERY PLAN`. Too high rather than too low. */
export function estimate(plan: PlanRow[], largest = LARGEST): number {
  const under = (id: number) => plan.filter((r) => r.parent === id)
  const made = new Map<string, number>()
  const cost = (id: number): number => {
    let total = 0
    let loops = 1
    const perRow: number[] = []
    for (const { id: at, detail } of under(id)) {
      const name = /^(?:SCAN|SEARCH|MATERIALIZE|CO-ROUTINE) (\S+)/.exec(detail)?.[1] ?? ''
      if (/^RECURSIVE STEP/.test(detail)) return Infinity
      if (/^SCAN CONSTANT ROW/.test(detail)) continue
      if (/^(SCAN|SEARCH)/.test(detail)) {
        loops *= rowsOf(detail, made.get(name) ?? largest)
        total += loops
      } else if (/^(MATERIALIZE|CO-ROUTINE)/.test(detail)) {
        const c = cost(at)
        made.set(name, Math.max(c, 1))
        total += c
      } else if (/^CORRELATED/.test(detail)) perRow.push(cost(at))
      else total += cost(at)
    }
    for (const c of perRow) total += loops * c
    return total
  }
  return cost(0)
}

function rowsOf(detail: string, all: number): number {
  if (/VIRTUAL TABLE/.test(detail)) return 50
  // An index made for this query can match every row, and so can a range.
  if (/^SEARCH/.test(detail) && !/AUTOMATIC|[<>]/.test(detail)) return /PRIMARY KEY \(rowid=\?\)/.test(detail) ? 1 : 10
  return all
}

export class Refused extends Error {}

/** `take` is asked before rows are read, with how many. `false` means the day's rows are used up. */
export function guard(db: D1Database, take: (rows: number) => Promise<boolean>) {
  const statement = (sql: string, params: unknown[]) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    async raw(): Promise<unknown[]> {
      const cache = (caches as unknown as { default: Cache }).default
      const key = `https://demo.invalid/${await digest(JSON.stringify([sql, params]))}`
      const kept = await cache.match(key)
      if (kept) return kept.json()

      const run = (text: string) => db.prepare(text).bind(...params)
      if (!/^\s*(pragma|explain)\b/i.test(sql)) {
        const [plan, code] = await db.batch<any>([run(`EXPLAIN QUERY PLAN ${sql}`), run(`EXPLAIN ${sql}`)])
        if (code!.results.some((r) => r.opcode === 'Transaction' && r.p2 !== 0)) throw new Refused('This demo can only be read.')
        // Page 1 is `sqlite_master`. The studio joins it to find out what the tables are made of.
        const catalog = code!.results.every((r) => r.opcode !== 'OpenRead' || r.p2 === 1)
        const rows = estimate(plan!.results, catalog ? CATALOG : LARGEST)
        // Written so that anything that isn't a small number is refused.
        if (!(rows <= MOST)) throw new Refused('This statement reads too many rows for a shared demo. Join on a key, or add a condition.')
        if (!(await take(catalog ? CATALOG : rows))) throw new Refused("The demo has read its rows for today. It starts again at midnight UTC. The one on stroke.click/sdk runs in your own tab and has no limit.")
      }
      const rows = await run(sql).raw({ columnNames: true })
      await cache.put(key, Response.json(rows, { headers: { 'cache-control': 'max-age=86400' } }))
      return rows
    },
    run(): never {
      throw new Refused('This demo can only be read.')
    },
  })
  return {
    prepare: (sql: string) => statement(sql, []),
    batch(): never {
      throw new Refused('This demo can only be read.')
    },
  }
}

async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}
