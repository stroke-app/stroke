/**
 * The driver inside a library that was built on one. The studio needs values as
 * the database sends them: through an ORM a decimal is an object and a
 * timestamp has lost its microseconds.
 */
import type { Driver } from './types.ts'

type Open = (client: any) => Promise<Driver>
export const is = (o: any, ...methods: string[]): boolean => methods.every((m) => typeof o?.[m] === 'function')

/** A pool for the drivers, out of functions that lend one connection. */
interface Lender {
  dialect: string
  options: any
  take(): Promise<any>
  give(connection: any): unknown
}

/** What Knex and Sequelize lend is the bare connection of `pg`, `mysql2` or `mariadb`. */
function lent({ dialect, options, take, give }: Lender): any {
  if (/^(postgres|cockroach|redshift)/.test(dialect)) {
    return {
      options, totalCount: 0, query: () => {}, end: () => {},
      async connect() {
        const c = await take()
        const drop = () => {
          // How Knex marks one it must not lend again.
          c.__knex__disposed = 'Closed by the studio'
          c.end().catch(() => {})
        }
        return { get processID() { return c.processID }, query: (...a: unknown[]) => c.query(...a), release: (bad: boolean) => (bad && drop(), give(c)) }
      },
    }
  }
  return {
    config: { connectionConfig: options }, execute: () => {}, end: () => {},
    // The mark of `mariadb`, whose answers are shaped in another way.
    ...(dialect === 'mariadb' ? { batch: () => {}, options } : {}),
    async getConnection() {
      const c = await take()
      const q = is(c, 'promise') ? c.promise() : c
      return { threadId: c.threadId, query: (...a: unknown[]) => q.query(...a), release: () => give(c), destroy: () => (c.destroy(), give(c)) }
    },
  }
}

/** The driver for an ORM or a query builder, or null when it is neither. */
export async function fromOrm(db: any, open: Open): Promise<Driver | null> {
  // Drizzle keeps the client it was given.
  if (db.$client) return open(db.$client)

  // Prisma, or the adapter it was given.
  const adapter = is(db, '$queryRawUnsafe', '$transaction') ? db._engineConfig?.adapter : db
  if (adapter !== db && !is(adapter, 'connect')) throw new Error('stroke-studio: this Prisma client has no driver adapter. Pass the adapter itself, or the pool or address behind it.')
  if (is(adapter, 'connect') && typeof adapter.adapterName === 'string') {
    const connection = await adapter.connect()
    const client = connection.underlyingDriver?.() ?? connection.client
    if (!client) throw new Error(`stroke-studio: I can't reach the driver in ${adapter.adapterName}. Pass the pool or the address you gave it.`)
    return { ...(await open(client)), opened: true, close: () => connection.dispose() }
  }

  // TypeORM's DataSource.
  if (db.driver && is(db, 'createQueryRunner', 'initialize')) {
    if (!db.isInitialized) throw new Error('stroke-studio: this DataSource is not open yet. Call `initialize()` first.')
    const client = db.driver.master ?? db.driver.pool ?? db.driver.databaseConnection
    if (client) return open(client)
  }

  // Knex.
  if (is(db.client, 'acquireConnection', 'releaseConnection')) {
    const { client } = db
    const dialect = client.driverName === 'mariadb' ? 'mariadb' : client.dialect
    if (/sqlite/.test(dialect)) {
      const file = await client.acquireConnection()
      client.releaseConnection(file)
      return open(file)
    }
    return open(lent({ dialect, options: client.connectionSettings, take: () => client.acquireConnection(), give: (c) => client.releaseConnection(c) }))
  }

  // Sequelize.
  if (is(db.connectionManager, 'getConnection', 'releaseConnection') && is(db, 'getDialect')) {
    const m = db.connectionManager
    return open(lent({ dialect: db.getDialect(), options: db.config, take: () => m.getConnection({ type: 'write' }), give: (c) => m.releaseConnection(c) }))
  }

  if (is(db, 'selectFrom', 'insertInto')) throw new Error('stroke-studio: Kysely keeps its connections to itself. Pass the pool or database you gave its dialect.')
  if (is(db, 'from', 'rpc')) throw new Error('stroke-studio: supabase-js goes through Supabase\'s API. Pass the connection string of the database: it is under Connect in the dashboard.')
  return null
}
