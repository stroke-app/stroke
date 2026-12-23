# stroke-studio

A database studio on a route of your own backend. Browse and edit rows, run SQL, and see how the tables connect, at a path you choose, behind the sign-in you already have.

```sh
npm install stroke-studio
```

```ts
import { Hono } from 'hono'
import { createStudio } from 'stroke-studio'

const studio = createStudio({
  db: process.env.DATABASE_URL,
  password: process.env.STUDIO_PASSWORD,
  write: true,
})

const app = new Hono()
app.all('/studio/*', (c) => studio.fetch(c.req.raw))
```

Open `/studio`. That is the whole setup: there is no build step, there are no assets to copy, and it sends nothing anywhere.

- PostgreSQL, MySQL, MariaDB, SQLite, libSQL, PGlite and Cloudflare D1.
- Node 20.19 and later, Bun, Deno and Cloudflare Workers.
- No dependencies. The server code is 17 KB gzipped and the page is 52 KB over the wire, once. After that the browser has it cached.

## Mount it

`studio.fetch` takes a web `Request` and returns a `Response`. `studio.node` takes Node's `(req, res, next)`. I tested the lines below with the real frameworks.

| | |
| --- | --- |
| Hono | `app.all('/studio/*', (c) => studio.fetch(c.req.raw))` |
| Express, NestJS | `app.use('/studio', studio.node)` |
| Fastify, NestJS on Fastify | `app.register(studio.fastify, { prefix: '/studio' })` |
| Elysia | `.mount('/studio', studio.fetch)` |
| H3 | `app.all('/studio/**', (event) => studio.fetch(event.req))` |
| Bun | `Bun.serve({ routes: { '/studio': studio.fetch, '/studio/*': studio.fetch } })` |
| Deno | `Deno.serve(studio.fetch)` |
| node:http | `createServer((req, res) => studio.node(req, res))` |

Next.js, in `app/studio/[[...path]]/route.ts`:

```ts
import { createStudio } from 'stroke-studio'
import { pool } from '@/lib/db'

export const { GET, POST } = createStudio({ db: pool, password: process.env.STUDIO_PASSWORD })
```

Cloudflare Workers with D1:

```ts
import { env } from 'cloudflare:workers'
import { createStudio } from 'stroke-studio'

const studio = createStudio({ db: env.DB, password: env.STUDIO_PASSWORD })

export default { fetch: studio.fetch }
```

## The database

`db` is a connection string, or a client the app already has:

```ts
createStudio({ db: process.env.DATABASE_URL, ... }) // needs pg, postgres, mysql2, @libsql/client or better-sqlite3 installed
createStudio({ db: pool, ... })                     // pg, postgres, mysql2, better-sqlite3, node:sqlite, bun:sqlite, @libsql/client, PGlite, D1
createStudio({ db: drizzleDb, ... })                // Drizzle: it uses the client inside
createStudio({ db: (context) => context.env.DB, ... })
```

With Prisma, Kysely, Knex or TypeORM, pass the address or the pool you gave them.

Pass a pool and not a single connection. The studio runs transactions, and on one connection they would mix with the app's own queries.

On a platform that bundles your code (Vercel, Cloudflare), pass a client. A connection string makes the studio import the driver by name when it runs, and a bundler can't see that import.

## Who gets in

One of `password` and `auth` is required. The studio does not start without an answer.

```ts
// One password, at least 8 characters. The page asks for it and keeps a signed cookie for a week.
createStudio({ db, password: process.env.STUDIO_PASSWORD })

// Your own session. The second argument is what the framework has: Hono's context if you pass it, or the Node request.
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

`auth` returns `true`, `false`, `{ user, write }`, or a `Response` that is sent as it is. An error it throws goes to the framework, like one from any other handler.

What else holds:

- Read-only is the default, and the database enforces it: PostgreSQL and MySQL run each read in a `READ ONLY` transaction, SQLite with `query_only` on. A function that writes fails too. D1 has no such mode, so there the text of the statement decides.
- A statement nobody waits for stops in the database. Pressing Stop, closing the page or typing on in the search is enough, on PostgreSQL, MySQL and MariaDB. The app's own queries on the same pool are left alone.
- A save is one transaction. If a row you edited is gone, or the database refuses one, nothing is saved. An import of more than 1,000 rows goes in 1,000 at a time.
- Other sites can't call it from someone's browser, ten wrong passwords in a minute stop further tries until the minute is over, and the page runs under a strict content security policy.

## Options

| Option | Default | |
| --- | --- | --- |
| `db` | | A connection string, a client, or a function that gets the context and returns one |
| `password` | | One password for everyone |
| `auth` | | A function that decides per request, or `false` |
| `write` | `false` | Allow edits, imports and SQL that writes |
| `sql` | `true` | The SQL console. It is off when `exclude` is set, because SQL could read those tables |
| `exclude` | `[]` | Tables nobody sees: `'sessions'`, `'auth.*'` |
| `name` | the database's | The name in the title and sidebar |
| `hosts` | localhost and private addresses | Hosts that may be used with `auth: false` |
| `timeout` | `15000` | Milliseconds a statement may run |
| `maxRows` | `1000` | Rows the console returns |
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

## In a page of your own

`stroke-studio/client` is the same page as a function. It draws into an element and takes any transport.

```ts
import { http, mountStudio } from 'stroke-studio/client'

const unmount = mountStudio(document.getElementById('studio')!, {
  transport: http('/studio/'),
  theme: 'dark',
})
```

`--sk-font` and `--sk-mono` on the element set its typefaces. To carry the calls over a socket or RPC, answer them with `studio.call(name, body, { write })`. It checks nothing about who is asking, so do that first.

## Development

```sh
npm run check   # types, with ts-rust
npm test        # SQLite and PGlite, no setup
npm run size    # fails when the page or the server goes over its limit
```

Set `TEST_PG`, `TEST_MYSQL` and `TEST_MARIA` to addresses of empty databases to test those too, and `TEST_PLAYWRIGHT` to a folder of `playwright-core` for the page itself. What isn't set is skipped.

Apache-2.0. The icons are from [Lucide](https://lucide.dev), under the ISC licence.
