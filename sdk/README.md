# stroke-studio

A database studio on a route of your own backend. Browse and edit rows, run SQL, and see how the tables connect, at a path you choose, behind the sign-in you already have. The same package makes [a reference](#a-reference-for-the-database): pages that explain the database, with code to copy. Both have [files and an MCP server for agents](#for-agents).

```sh
npx stroke-studio init
```

That finds your framework and your database client, writes the studio and its route, and puts a password in your env file. It changes no code you wrote: where a route is a line in your server, it prints the line. `--dry` shows what it would do, and `--path /admin/db` puts it somewhere else.

By hand it is `npm install stroke-studio` and two files:

```ts
// studio.ts
import { createStudio } from 'stroke-studio'

export const studio = createStudio({
  db: process.env.DATABASE_URL,
  password: process.env.STUDIO_PASSWORD,
  write: true,
})
```

```ts
// app/studio/[[...path]]/route.ts, in Next.js
import { toNextJsHandler } from 'stroke-studio/next-js'
import { studio } from '@/studio'

export const { GET, POST } = toNextJsHandler(studio)
```

Open `/studio`. There is no build step, there are no assets to copy, and it sends nothing anywhere.

- PostgreSQL, MySQL, MariaDB and SQLite, on your own server or [a host such as Neon, Supabase, PlanetScale, Turso or Cloudflare](#the-database).
- Node 20.19 and later, Bun, Deno and Cloudflare Workers.
- The client you have: a driver, [Drizzle, Prisma, TypeORM, Knex or Sequelize](#with-an-orm).
- [Typed functions](#from-your-own-code) for the same calls, and [plugins](#plugins).
- No dependencies. A server loads 22 KB gzipped to start. The page is 80 KB over the wire, plus 47 KB for its two typefaces, and the browser keeps them.

## Mount it

`studio.handler` takes a web `Request` and returns a `Response`. Frameworks that work that way need nothing else:

| | |
| --- | --- |
| Hono | `app.all('/studio/*', (c) => studio.handler(c.req.raw, c))` |
| Elysia | `new Elysia().mount('/studio', studio.handler)` |
| H3 2 | `app.all('/studio/**', (event) => studio.handler(event.req, event))` |
| Bun | `Bun.serve({ routes: { '/studio': studio.handler, '/studio/*': studio.handler } })` |
| Deno | `Deno.serve((request) => studio.handler(request))` |
| Cloudflare Workers | `export default studio` |

The others have an entry of their own:

| | Import | |
| --- | --- | --- |
| Next.js | `stroke-studio/next-js` | `export const { GET, POST } = toNextJsHandler(studio)` |
| Express, NestJS | `stroke-studio/node` | `app.use('/studio', toNodeHandler(studio))` |
| Fastify, NestJS on Fastify | `stroke-studio/fastify` | `app.register(toFastifyPlugin(studio), { prefix: '/studio' })` |
| node:http | `stroke-studio/node` | `createServer(toNodeHandler(studio))` |
| SvelteKit | `stroke-studio/svelte-kit` | `export const { GET, POST } = toSvelteKitHandler(studio)` |
| Astro | `stroke-studio/astro` | `export const { GET, POST } = toAstroHandler(studio)` |
| SolidStart | `stroke-studio/solid-start` | `export const { GET, POST } = toSolidStartHandler(studio)` |
| TanStack Start | `stroke-studio/tanstack-start` | `server: { handlers: toTanStackStartHandler(studio) }` |
| React Router | `stroke-studio/react-router` | `const { loader, action } = toReactRouterHandler(studio)` |

Where the file goes, in those that route by files:

| | |
| --- | --- |
| Next.js | `app/studio/[[...path]]/route.ts` |
| SvelteKit | `src/routes/studio/[...path]/+server.ts` |
| Astro | `src/pages/studio/[...path].ts`, with `export const prerender = false` |
| SolidStart | `src/routes/studio/[...path].ts`, and an `index.ts` beside it with `export { GET, POST } from './[...path]'` |
| TanStack Start | `src/routes/studio.$.ts`, with `createFileRoute('/studio/$')` |
| React Router | A resource route for `studio/*`. Its compiler refuses `export const { loader }`, so end with `export { loader, action }` on a line of its own |

Nuxt takes the handler as it is. Its catch-all doesn't answer `/studio` itself, so it needs two files:

```ts
// server/routes/studio/[...path].ts
export default defineEventHandler((event) => studio.handler(toWebRequest(event), event))

// server/routes/studio/index.ts
export { default } from './[...path]'
```

A build doesn't need the password on Next.js, Nuxt, Astro, React Router, TanStack Start and SolidStart. SvelteKit 3 wants every variable listed in `src/env.ts` to be set in a build too.

Koa writes an answer of its own unless told not to:

```ts
const handle = toNodeHandler(studio)

router.all(['/studio', '/studio/{*path}'], async (ctx) => {
  ctx.respond = false
  await handle(ctx.req, ctx.res)
})
```

Node closes a connection after 5 seconds of quiet, and the next click has to open one. For people far from the server, `server.keepAliveTimeout = 120_000` saves that trip.

## The database

`db` is a client the app already has, a connection string, or a function that gets the framework's context and returns either.

```ts
createStudio({ db: pool, ... })
createStudio({ db: process.env.DATABASE_URL, ... }) // needs a client from the table below installed
createStudio({ db: (env) => env.DB, ... })
```

| Database | Clients |
| --- | --- |
| PostgreSQL | `pg`, `postgres`, `@neondatabase/serverless`, PGlite, Bun's `SQL` |
| MySQL, MariaDB | `mysql2`, `mariadb`, `@planetscale/database` |
| SQLite | `better-sqlite3`, `node:sqlite`, `bun:sqlite`, `@libsql/client`, Cloudflare D1, a Durable Object's storage |

| Host | What to pass |
| --- | --- |
| Neon | `neon(url)`, a `Pool` from `@neondatabase/serverless`, or the address with `pg` |
| Supabase | A `pg` pool or the address, from Connect in the dashboard |
| Railway, Render, Amazon RDS, Google Cloud SQL | A `pg` or `mysql2` pool, or the address |
| PlanetScale | `new Client({ url })` from `@planetscale/database`, or a `mysql2` pool |
| Turso | `createClient({ url, authToken })` from `@libsql/client` |
| Cloudflare D1 | `(env) => env.DB` |
| Cloudflare Durable Objects | `this.ctx.storage` |
| Cloudflare Hyperdrive | `(env) => new Pool({ connectionString: env.HYPERDRIVE.connectionString })` |

Pass a pool and not a single connection. The studio runs transactions, and on one connection they would mix with the app's own queries.

On a platform that bundles your code (Vercel, Cloudflare), pass a client. A connection string makes the studio import the client by name when it runs, and a bundler can't see that import.

A whole Worker on D1:

```ts
import { createStudio } from 'stroke-studio'

export default createStudio({
  db: (env) => env.DB,
  auth: (request, env) => request.headers.get('authorization') === `Bearer ${env.STUDIO_TOKEN}`,
})
```

Over HTTP and in D1 each statement stands alone. Neon's `neon()`, PlanetScale, D1 and Durable Objects therefore refuse `BEGIN` in the SQL console. Edits in the grid are still saved together.

SQL Server, Oracle and MongoDB don't work yet.

### With an ORM

```ts
createStudio({ db: drizzle(pool), ... })
createStudio({ db: new PrismaClient({ adapter: new PrismaPg({ connectionString }) }), ... })
createStudio({ db: dataSource, ... })                       // TypeORM, after initialize()
createStudio({ db: knex({ client: 'pg', connection }), ... })
createStudio({ db: new Sequelize(url), ... })
```

The studio uses the client inside, so a decimal keeps its digits and a timestamp its microseconds. Prisma needs a driver adapter, which Prisma 7 always has. Kysely keeps its connections to itself: pass the pool you gave its dialect. `supabase-js` talks to Supabase's API and not to the database: pass the address.

## Who gets in

One of `password`, `users` and `auth` is required. The studio does not start without an answer.

```ts
// One password, at least 8 characters. The page asks for it and keeps a signed cookie for a week.
createStudio({ db, password: process.env.STUDIO_PASSWORD })

// People with a name, a password and rights of their own. Take someone off the list, or change a password,
// and that person is signed out.
createStudio({
  db,
  users: [
    { name: 'ana', password: process.env.STUDIO_ANA, write: true },
    { name: 'bo', password: process.env.STUDIO_BO },
  ],
})

// Your own session. The second argument is what the framework has: Hono's context, or the Node request.
createStudio({
  db,
  auth: async (request, req) => {
    if (!req.session?.user) return Response.redirect(new URL('/login', request.url))
    return { user: req.session.user.email, write: req.session.user.role === 'admin' }
  },
})

// Nobody checks: for development. It answers on localhost and private addresses, and not when NODE_ENV is
// production, unless you list the host in `hosts`. Whoever can reach the server then gets in.
createStudio({ db, auth: false })
```

With [Better Auth](https://better-auth.com):

```ts
createStudio({
  db,
  auth: async (request) => {
    const session = await auth.api.getSession({ headers: request.headers })
    return session?.user.role === 'admin' && { user: session.user.email, write: true }
  },
})
```

`auth` returns `true`, `false`, `{ user, write }`, or a `Response` that is sent as it is. An error it throws goes to the framework, like one from any other handler.

What else holds:

- Read-only is the default, and the database enforces it: PostgreSQL and MySQL run each read in a `READ ONLY` transaction, SQLite with `query_only` on. A function that writes fails too. D1, Durable Objects and PlanetScale's client have no such mode, so there the text of the statement decides.
- A statement nobody waits for stops in the database. Pressing Stop, closing the page or typing on in the search is enough, on PostgreSQL, MySQL and MariaDB. The app's own queries on the same pool are left alone.
- A save is one transaction. If a row you edited is gone, or the database refuses one, nothing is saved. An import of more than 1,000 rows goes in 1,000 at a time.
- Other sites can't call it from someone's browser, ten wrong passwords in a minute for one name stop further tries for it until the minute is over, and the page runs under a strict content security policy.

## Options

| Option | Default | |
| --- | --- | --- |
| `db` | | A connection string, a client, or a function that gets the context and returns one |
| `password` | | One password for everyone |
| `users` | | Or people: `{ name, password, write }` each |
| `auth` | | A function that decides per request, or `false` |
| `write` | `false` | Allow edits, imports and SQL that writes |
| `sql` | `true` | The SQL console. It is off when `exclude` is set, because SQL could read those tables |
| `exclude` | `[]` | Tables nobody sees: `'sessions'`, `'auth.*'` |
| `name` | the database's | The name in the title, sidebar and sign-in |
| `about` | | What there is to say about the database, in Markdown |
| `notes` | | What tables and columns are for. See [the reference](#a-reference-for-the-database) |
| `agents` | `true` | The files and the MCP server [for agents](#for-agents) |
| `theme` | `'stroke'` | [How it looks](#how-it-looks) |
| `customize` | `true` | Settings that change the look |
| `hosts` | localhost and private addresses | Hosts that may be used with `auth: false` |
| `timeout` | `15000` | Milliseconds a statement may run |
| `maxRows` | `1000` | Rows the console returns |
| `plugins` | `[]` | [Plugins](#plugins) |
| `onQuery` | | Called with every edit and console statement, its parameters, who ran it and how long it took |

```ts
createStudio({
  db: pool,
  auth: isAdmin,
  write: true,
  exclude: ['sessions', 'auth.*'],
  onQuery: ({ user, kind, statements, ms, error }) => log.info({ user, kind, statements, ms, error }, 'studio'),
})
```

## From your own code

`studio.api` has the studio's calls as functions, with their types. They skip HTTP and `auth`, so check who is asking first.

```ts
const { tables } = await studio.api.schema()
const { rows } = await studio.api.rows({
  schema: 'public',
  table: 'orders',
  filters: [{ column: 'status', op: 'eq', value: 'paid' }],
  limit: 20,
})
await studio.api.query({ sql: 'select count(*) from orders' }, { user: 'nightly report', signal })
```

The second argument says whom the call is for: `write`, `user`, `signal`, and `context` when `db` is a function. `studio.close()` ends the connections the studio opened itself.

## Plugins

A plugin has an `id`, and any of three parts: options it brings, hooks around the studio's calls, and calls of its own.

```ts
import { createStudio, StudioError, type EndpointCall, type StudioPlugin } from 'stroke-studio'

const rowCounts = () => ({
  id: 'row-counts',
  hooks: {
    before(call) {
      if (call.name === 'save' && call.body.changes.some((c) => c.op === 'delete')) {
        throw new StudioError('Rows are archived here, not deleted.', 403)
      }
    },
  },
  endpoints: {
    biggest: {
      async handler({ body, api }: EndpointCall<{ limit?: number }>) {
        const { tables } = await api.schema()
        return tables.sort((a, b) => (b.rows ?? 0) - (a.rows ?? 0)).slice(0, body.limit ?? 5).map((t) => t.name)
      },
    },
  },
}) satisfies StudioPlugin

const studio = createStudio({ db, auth: isAdmin, plugins: [rowCounts()] })

await studio.api.biggest({ limit: 3 }) // string[]
```

- `init(options)` returns options. They count where the app set none.
- `hooks.before` runs before a call reaches the database. It can throw a `StudioError` to refuse the call, or return another body for it.
- `hooks.after` gets the result, and what it returns goes out in its place. A save is in the database by then.
- An endpoint is `POST /studio/api/<name>` for people the studio lets in, and `studio.api.<name>()` on the server. With `write: true` it is only for those who may write. Its `api` has the rights of whoever is asking.

## A reference for the database

`createReference` makes pages that explain the database, for the people who build on it. Each table has what it is for, its columns, links and indexes, and code to read and change it with SQL, Drizzle, Prisma, Kysely, Node.js or Python.

```ts
import { createReference } from 'stroke-studio'

const docs = createReference({
  db: process.env.DATABASE_URL,
  password: process.env.DOCS_PASSWORD,
  about: 'The database behind the shop.\n\nTimes are in UTC.',
  notes: {
    orders: 'One for each checkout.',
    'orders.total': 'The sum of its items, with tax.',
  },
})

app.all('/docs/*', (c) => docs.handler(c.req.raw, c))
```

It mounts like the studio and takes the same options, apart from `write`, `sql`, `maxRows` and `onQuery`.

- It can't write, whatever `auth` or `users` say.
- It shows no rows, and not how many there are. With `data: true` a Run button reads the first 10 rows of a table.
- Descriptions are the comments in the database (`comment on table orders is '...'` in PostgreSQL, `comment` in MySQL). `notes` come before them, and are the only ones SQLite has.
- The studio has the same pages under Reference in its sidebar.

The code for Drizzle, Prisma and Kysely uses the names their own tools give to tables. If you renamed them, change them there too.

## For agents

A studio and a reference both answer these next to the page. The Reference page has the setup command for Claude Code, Codex, Cursor and VS Code, with its own address filled in.

| | |
| --- | --- |
| `/docs/llms.txt` | What the database is, and a link to a page for each table |
| `/docs/tables/orders.md` | One table: columns, types, allowed values, what it points at and what points at it. `.json` for the same as data |
| `/docs/reference.md` | Every table on one page |
| `/docs/reference.json` | Every table as JSON |
| `/docs/schema.sql` | `CREATE TABLE` for all of it, with the descriptions as comments |
| `/docs/mcp` | An MCP server over Streamable HTTP |

```sh
claude mcp add --transport http shop https://example.com/docs/mcp \
  --header "Authorization: Bearer $SHOP_TOKEN"
```

The token is the password, or `name:password` where people have names. The files take the same header, and `curl -u name:password`. With `auth`, your function gets the request and decides, so let a token of your own through there.

The MCP server has `list_tables`, which also searches columns, descriptions and enum values, and `describe_tables`. Where rows may be read it has `read_rows` and `count_rows`, and in a studio with SQL also `query`. It never writes, not even for someone who may, and `onQuery` hears about its queries. An answer stops at 100 rows or about 24,000 characters.

An agent that asks for the page with `Accept: text/markdown` gets `llms.txt`. `agents: false` turns all of this off.

## How it looks

The gear at the bottom of the sidebar opens Settings: light or dark, themes, colors, typefaces, text size, corners, row height, rows per page, lines, the side the sidebar is on, and CSS. Each person's changes stay in their browser.

Two colors make a theme, a background and an accent. The studio works out the others and keeps text readable on whatever you pick.

`theme` sets the look everyone starts with. It takes `'light'`, `'dark'`, a name (`stroke`, `black`, `graphite`, `paper`, `midnight`, `grove`, `ember`, `iris`, `rose`), or a whole look. Settings writes that for you: change what you like, open CSS and sharing, and press Copy.

```ts
createStudio({
  db,
  auth: isAdmin,
  theme: {
    theme: 'graphite',
    dark: { background: '#101418', accent: '#4cc38a' },
    font: 'Inter',
    density: 'compact',
    radius: 4,
  },
  customize: false, // takes those settings away, so everyone sees this
})
```

Adwaita Sans and Adwaita Mono come with the studio. Any other typeface has to be on the person's computer, or the system's is used. CSS can't load files: `url()` and `@import` are refused.

## In a page of your own

`stroke-studio/client` is the same page as a function. It draws into an element and takes any transport.

```ts
import { http, mountStudio } from 'stroke-studio/client'

const unmount = mountStudio(document.getElementById('studio')!, {
  transport: http('/studio/'),
  theme: 'dark',
})
```

`mountReference` takes the same options and draws the reference.

`theme` and `customize` work here too. `--sk-font` and `--sk-mono` on the element set its typefaces in place of the two it brings. To carry the calls over a socket or RPC, answer them with `studio.call(name, body, { write })`. It checks nothing about who is asking, so do that first.

## Development

```sh
npm run check   # types, with ts-rust
npm test        # SQLite and PGlite, no setup
npm run size    # fails when the page or the server goes over its limit
DATABASE_URL=postgres://... node test/apps.mjs next astro   # real apps, built and used
```

The code is in small files: `studio.ts` puts the parts together, `handler.ts` is HTTP, `calls.ts` decides who may do what, `engine.ts` runs it, `drivers/` has one file for each family of clients, `integrations/` one for each framework, and `init/` is the command.

Set `TEST_PG`, `TEST_MYSQL` and `TEST_MARIA` to addresses of empty databases to test those too, and `TEST_PLAYWRIGHT` to a folder of `playwright-core` for the page itself. `TEST_MORE` is a `node_modules` with the ORMs and frameworks, and `TEST_D1` the path of Miniflare 4. What isn't set is skipped.

Apache-2.0. The icons are from [Lucide](https://lucide.dev), under the ISC licence. The typefaces are from [GNOME](https://gitlab.gnome.org/GNOME/adwaita-fonts), under the SIL Open Font License, which is in `dist/fonts-LICENSE`.
