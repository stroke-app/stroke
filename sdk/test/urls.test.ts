/** A connection string is enough: the driver is found and opened, and closed again. */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { createStudio } from '../src/index.ts'

const { TEST_PG_URL, TEST_MYSQL_URL, TEST_MARIADB_URL } = process.env
const file = join(mkdtempSync(join(tmpdir(), 'studio-')), 'a b.db')
new DatabaseSync(file).exec('create table t (id integer primary key); insert into t values (7)')

describe('connection strings', () => {
  for (const [name, url] of Object.entries({ postgres: TEST_PG_URL, mysql: TEST_MYSQL_URL, mariadb: TEST_MARIADB_URL?.replace(/^mysql:/, 'mariadb:'), path: file, 'file: with a query': `file:${file}?mode=rw`, 'sqlite://': `sqlite://${file}` })) {
    it(name, { skip: !url }, async () => {
      const studio = createStudio({ db: url!, auth: false })
      const info = (await studio.call('info')) as any
      assert.ok(info.version && info.database, JSON.stringify(info))
      assert.doesNotMatch(JSON.stringify(info), /pw/, 'no password in what the page gets')
      assert.deepEqual(((await studio.call('query', { sql: 'select 7 as n' })) as any).rows, [[7]])
      if (/db$|db\?/.test(url!)) assert.deepEqual(((await studio.call('rows', { schema: 'main', table: 't', limit: 5 })) as any).rows, [[7]])
      await studio.close()
    })
  }
  it('says what is wrong with the rest', async () => {
    const info = (db: any) => createStudio({ db, auth: false }).call('info')
    await assert.rejects(info('mongodb://localhost/x'), /isn't supported/)
    await assert.rejects(info(''), /empty/)
    await assert.rejects(info(undefined), /empty/)
    await assert.rejects(info({ hello: 1 }), /don't know this database client/)
  })
})
