/** What a studio is made with, and what is wrong with it. */
import type { Person } from './access.ts'
import type { Ran } from './engine.ts'
import type { Look, ThemeName } from './look.ts'
import type { StudioPlugin } from './plugins.ts'

/** What `auth` can answer. `false` keeps the person out; a `Response` is sent as it is, such as a redirect to your sign-in page. */
export type AuthResult = boolean | { write?: boolean; user?: string } | Response

export interface QueryEvent {
  /** `query` is the SQL console, `save` an edit in the grid. */
  kind: 'query' | 'save'
  /** The statements, in order, with their parameters. */
  statements: Ran[]
  /** From `auth`, when it names one. */
  user?: string
  ms: number
  error?: string
}

export interface StudioOptions<Context = any, Plugins extends readonly StudioPlugin[] = readonly StudioPlugin[]> {
  /**
   * The database: a connection string, a client the app already has (a pool
   * from `pg`, `postgres`, `mysql2` or `mariadb`, a SQLite library, a D1
   * binding, Neon, PlanetScale, Drizzle, Prisma, TypeORM, Knex, Sequelize), or
   * a function that returns one, for example `(env) => env.DB` on Cloudflare.
   * Left out, it is the address in `DATABASE_URL`, `POSTGRES_URL`, `MYSQL_URL`
   * or `TURSO_DATABASE_URL`, whichever is set first.
   */
  db?: string | object | undefined | ((context: Context) => unknown)
  /**
   * Who gets in. Runs before every call. The second argument is what the
   * framework has: Hono's context, or the Node request with your session on it.
   * `false` turns the check off, for development or behind a proxy that signs
   * people in. Then whoever reaches the server gets in: a request made by hand
   * can claim any host. With none of `auth`, `password` and `users`, the
   * password is `STUDIO_PASSWORD`, and without that the studio doesn't start.
   */
  auth?: false | ((request: Request, context: Context) => AuthResult | Promise<AuthResult>)
  /** Or one password for the studio, at least 8 characters. The page asks for it and keeps a signed cookie for a week. */
  password?: string
  /**
   * Or people with a name, a password and rights of their own:
   * `[{ name: 'ana', password: process.env.ANA, write: true }, { name: 'bo', password: process.env.BO }]`.
   * The name is in the menu, and in what `onQuery` is told.
   */
  users?: Person[]
  /** Allow edits, and SQL that writes. Off by default. `auth` and `users` can decide it per person instead. */
  write?: boolean
  /** The SQL console and conditions written in SQL. On by default, and off when `exclude` is set. */
  sql?: boolean
  /** Tables nobody sees: names, `schema.name`, or patterns such as `auth.*`. */
  exclude?: string[]
  /** The name in the page's title, sidebar and sign-in. The database's own by default. */
  name?: string
  /** What there is to say about the database, in Markdown. It opens the reference. */
  about?: string
  /**
   * What tables and columns are for: `{ orders: 'One for each checkout.', 'orders.total': 'With tax.' }`.
   * They come before the comments in the database, and are the only ones SQLite has.
   */
  notes?: Record<string, string>
  /**
   * How it looks: `'dark'`, the name of a theme such as `'graphite'`, or a
   * whole look. Settings in the studio writes one for you to copy.
   */
  theme?: 'light' | 'dark' | ThemeName | Look
  /**
   * What agents and scripts can read next to the page: `llms.txt`,
   * `reference.md`, `reference.json`, `schema.sql`, and an MCP server at
   * `mcp`, which only ever reads. They sign in like everyone else. On by default.
   */
  agents?: boolean
  /** `false` takes the settings for the look away, so everyone sees `theme`. On by default. */
  customize?: boolean
  /** Hosts that may be used with `auth: false`. Without it: localhost and private addresses, and none when `NODE_ENV` is `production`. */
  hosts?: string[]
  /** Milliseconds a statement may run. 15,000 by default. */
  timeout?: number
  /** Rows the SQL console gives back. 1,000 by default. */
  maxRows?: number
  /** Called after every edit and every console statement, for a log of who did what. */
  onQuery?: (event: QueryEvent) => void
  /** What else it should do: hooks around its calls, and calls of its own. */
  plugins?: Plugins
}

/** What a reference takes: what a studio does, without the parts that write. */
export interface ReferenceOptions<Context = any, Plugins extends readonly StudioPlugin[] = readonly StudioPlugin[]> extends Omit<StudioOptions<Context, Plugins>, 'write' | 'sql' | 'maxRows' | 'onQuery'> {
  /** Let people read rows: the Run button. Off by default, so a reference says what the database is made of and nothing that is in it. */
  data?: boolean
}

/** The app's environment, on servers that have one. */
const env = (): Record<string, string | undefined> => (globalThis as any).process?.env ?? {}

/**
 * What was left out, from the environment. Only what was left out: a `db` or a
 * `password` that is there and empty is a variable that isn't set, and taking
 * another in its place could open the wrong database, or the right one to anybody.
 */
export function fromEnv(options: StudioOptions, given: StudioOptions): StudioOptions {
  const out = { ...options }
  if (!('db' in given) && out.db === undefined) {
    const { DATABASE_URL, POSTGRES_URL, MYSQL_URL, TURSO_DATABASE_URL, TURSO_AUTH_TOKEN } = env()
    out.db = DATABASE_URL || POSTGRES_URL || MYSQL_URL || (TURSO_DATABASE_URL && `${TURSO_DATABASE_URL}${TURSO_AUTH_TOKEN ? `?authToken=${encodeURIComponent(TURSO_AUTH_TOKEN)}` : ''}`)
    if (!out.db && !isBuilding()) throw new Error('stroke-studio: no database. Set DATABASE_URL, or pass one: `db: pool`, or `db: (env) => env.DB` on Cloudflare.')
  }
  if (!('password' in given) && out.auth === undefined && !out.password && !out.users) out.password = env().STUDIO_PASSWORD
  return out
}

/** Refuses what would leave the studio open by mistake, when it is made and not when somebody asks. */
/** Next.js runs every route while it builds, often on a machine that has no secrets. What it made there never serves anyone. */
export const isBuilding = (): boolean => (globalThis as any).process?.env?.NEXT_PHASE === 'phase-production-build'

export function checkAccess(options: Pick<StudioOptions, 'auth' | 'password' | 'users'>): void {
  const { auth, password, users } = options
  // A missing environment variable must not leave the studio open, so an
  // undefined password is an error even with nothing else set.
  if (auth === undefined && !password && !users?.length) throw new Error('stroke-studio: say who gets in. Set STUDIO_PASSWORD, or pass `password`, `users` or `auth: (request) => ...`. `auth: false` lets in everyone who reaches the route.')
  if ('password' in options && !password && auth !== false) throw new Error('stroke-studio: `password` is empty. Is the environment variable set?')
  if (password && password.length < 8) throw new Error('stroke-studio: `password` needs at least 8 characters.')
  if (password && users) throw new Error('stroke-studio: set `password` or `users`, not both.')
  for (const [i, p] of (users ?? []).entries()) {
    if (!p?.name || users!.findIndex((x) => x.name === p.name) !== i) throw new Error(`stroke-studio: \`users\` needs a name for each person, and each name once${p?.name ? ` (${p.name})` : ''}.`)
    if (typeof p.password !== 'string' || p.password.length < 8) throw new Error(`stroke-studio: the password of ${p.name} needs at least 8 characters. Is the environment variable set?`)
  }
}
