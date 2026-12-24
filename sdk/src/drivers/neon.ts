import type { Driver, Raw, Step } from './types.ts'
import { ExpectError } from './types.ts'
import { raw } from './postgres.ts'

const types = { getTypeParser: () => (v: unknown) => v }

/**
 * `neon()` from `@neondatabase/serverless`: SQL over HTTP. A transaction goes
 * out whole, so what each step has to change is checked inside it, by a
 * statement that fails when the number is another.
 */
export function neonHttp(sql: any): Driver {
  const options = { arrayMode: true, fullResults: true, types }
  // Each query says how it wants its values: what a transaction says about types is ignored, and they would come rounded.
  const ask = (text: string, params: unknown[] = []) => sql.query(text, params, options)
  const checked = (s: Step) => {
    const fine = [s.expect!, ...(s.orNone ? [0] : [])].map((n) => `WHEN ${Number(n)} THEN ${Number(n)}`).join(' ')
    return `WITH stroke_studio AS (${s.sql} RETURNING 1) SELECT CASE count(*) ${fine} ELSE ('stroke_studio:' || count(*))::int END FROM stroke_studio`
  }
  const answer = (r: any): Raw => raw({ fields: r.fields.map((f: any) => ({ name: f.name, oid: f.dataTypeID })), rows: r.rows, count: r.rowCount, command: r.command })
  return {
    dialect: 'postgres',
    host: 'Neon',
    apart: true,
    async run(steps, { mode, timeout }) {
      if (mode === 'raw') {
        const out: Raw[] = []
        for (const [step, s] of steps.entries()) out.push(answer(await ask(s.sql, s.params).catch((e: any) => { throw Object.assign(e, { step }) })))
        return out
      }
      const queries = [ask(`SET LOCAL statement_timeout = ${Math.round(timeout)}`)]
      /** Where the answer of each step will be. */
      const at = steps.map((s) => {
        if (s.max !== undefined) {
          queries.push(ask(`DECLARE stroke_studio NO SCROLL CURSOR FOR ${s.sql}`, s.params), ask(`FETCH ${s.max} FROM stroke_studio`), ask('CLOSE stroke_studio'))
          return queries.length - 2
        }
        queries.push(ask(s.expect === undefined ? s.sql : checked(s), s.params))
        return queries.length - 1
      })
      const done = await sql.transaction(queries, { readOnly: mode === 'read' }).catch((e: any) => {
        const got = /stroke_studio:(\d+)/.exec(e?.message)
        throw got ? new ExpectError(steps.find((s) => s.expect !== undefined)!.expect!, Number(got[1])) : e
      })
      return steps.map((s, i): Raw => {
        const a = answer(done[at[i]!])
        if (s.expect !== undefined) return { columns: [], types: [], rows: [], changed: Number(a.rows[0]![0]) }
        return s.max === undefined ? a : { ...a, command: 'SELECT' }
      })
    },
  }
}
