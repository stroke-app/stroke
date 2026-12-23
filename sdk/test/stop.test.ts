/** A statement nobody waits for stops in the database, and never one of the app's own. */
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, describe, it } from 'node:test'
import mysql from 'mysql2/promise'
import pg from 'pg'
import postgres from 'postgres'
import { createStudio } from '../src/index.ts'
import { toNodeHandler } from '../src/integrations/node.ts'
import { MARIA, MYSQL, PG } from './help.ts'

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
interface Side { db: any; ask(sql: string): Promise<any[]>; close(): Promise<unknown> }
// The statement on show is a FETCH from its cursor, so these are found by their connection.
const PG_RUNNING = `select count(*)::int as n from pg_stat_activity where state = 'active' and wait_event = 'PgSleep' and application_name = 'stopping_${process.pid}'`
const MY_RUNNING = "select count(*) as n from information_schema.processlist where id <> connection_id() and info like '%MARK%'"

const kinds: Record<string, { url: string; sleep: string; running: string; open(max: number): Side }> = {
  pg: { url: PG, sleep: 'pg_sleep(8)', running: PG_RUNNING, open: (max) => { const db = new pg.Pool({ connectionString: PG, max, application_name: `stopping_${process.pid}` }); return { db, ask: async (q) => (await db.query(q)).rows, close: () => db.end() } } },
  'postgres.js': { url: PG, sleep: 'pg_sleep(8)', running: PG_RUNNING, open: (max) => { const db = postgres(PG, { max, onnotice: () => {}, connection: { application_name: `stopping_${process.pid}` } }); return { db, ask: async (q) => [...(await db.unsafe(q))], close: () => db.end() } } },
  mysql: { url: MYSQL, sleep: 'sleep(8)', running: MY_RUNNING, open: (max) => { const db = mysql.createPool({ uri: MYSQL, connectionLimit: max }); return { db, ask: async (q) => (await db.query(q))[0] as any[], close: () => db.end() } } },
  mariadb: { url: MARIA, sleep: 'sleep(8)', running: MY_RUNNING, open: (max) => { const db = mysql.createPool({ uri: MARIA.replace(/^mariadb/, 'mysql'), connectionLimit: max }); return { db, ask: async (q) => (await db.query(q))[0] as any[], close: () => db.end() } } },
}

for (const [name, k] of Object.entries(kinds)) {
  describe(`stopping, ${name}`, { skip: !k.url }, () => {
    const side = k.url ? k.open(4) : (null as never)
    const watch = k.url ? k.open(1) : (null as never)
    const studio = k.url ? createStudio({ db: side.db, auth: false, write: true }) : (null as never)
    after(async () => { if (k.url) await Promise.all([side.close(), watch.close()]) })
    const running = async (mark: string) => Number((await watch.ask(k.running.replace('MARK', mark)))[0].n)
    const until = async (mark: string, n: number, ms = 2500) => {
      const end = Date.now() + ms
      let now = -1
      while (Date.now() < end) { if ((now = await running(mark)) === n) return; await wait(30) }
      assert.equal(now, n, `${mark}: running`)
    }

    // A select has a transaction round it. Two statements have none.
    for (const [what, sql] of [['a select', `select ${k.sleep} /* MARK */`], ['statements that write', `select 1; select ${k.sleep} /* MARK */`]] as const) {
      it(`stops ${what}`, { skip: k.running === MY_RUNNING && sql.includes(';') }, async () => {
        const mark = `m${Math.random().toString(36).slice(2)}`
        const stop = new AbortController()
        const got = studio.call('query', { sql: sql.replace('MARK', mark) }, { signal: stop.signal }).then(() => 'ran', () => 'stopped')
        await until(mark, 1)
        stop.abort()
        await until(mark, 0)
        // MySQL's sleep() gives 1 when it is stopped, and no error.
        if (k.running !== MY_RUNNING) assert.equal(await got, 'stopped')
        else await got
        assert.equal((await side.ask('select 7 as n'))[0].n, 7)
      })
    }

    it('stops when the browser goes away', async () => {
      const server = createServer((q, r) => toNodeHandler(studio)(q, r)).listen(0)
      const mark = `m${Math.random().toString(36).slice(2)}`
      const body = JSON.stringify({ sql: `select ${k.sleep} /* ${mark} */` })
      const q = request({ port: (server.address() as AddressInfo).port, path: '/api/query', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length } })
      q.on('error', () => {})
      q.end(body)
      await until(mark, 1)
      q.destroy()
      await until(mark, 0)
      server.close()
    })

    it('waits for no second connection when the pool has one', async () => {
      const small = k.open(1)
      const s = createStudio({ db: small.db, auth: false, write: true, timeout: 1500 })
      const stop = new AbortController()
      const got = s.call('query', { sql: `select ${k.sleep.replace('8', '0.4')}` }, { signal: stop.signal }).then(() => 'ran', () => 'stopped')
      await wait(120)
      stop.abort()
      await got
      assert.equal((await small.ask('select 7 as n'))[0].n, 7)
      await small.close()
    })

    it("leaves the app's own queries alone", async () => {
      let stopped = 0
      const until = Date.now() + 1500
      const app = async () => {
        while (Date.now() < until) assert.equal(Number((await side.ask(`select 7 as n, ${k.sleep.replace('8', '0.003')} as s`))[0].n), 7)
      }
      const mine = async () => {
        while (Date.now() < until) {
          const stop = new AbortController()
          setTimeout(() => stop.abort(), Math.random() * 14)
          await studio.call('query', { sql: `select ${k.sleep.replace('8', '0.004')}` }, { signal: stop.signal }).catch(() => stopped++)
        }
      }
      await Promise.all([app(), app(), app(), mine(), mine(), mine()])
      assert.ok(stopped > 20, `stopped ${stopped}`)
    })
  })
}
