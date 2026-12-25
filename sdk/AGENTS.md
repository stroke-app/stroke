# stroke-studio, for coding agents

A database studio on a route of the app's own backend, for PostgreSQL, MySQL, MariaDB and SQLite. This page is the whole API. Types are in `dist/index.d.ts`.

## Add it

1. Run `npx stroke-studio init --dry`. It finds the framework and the database client, and says what it would write.
2. Run it without `--dry`. It leaves existing files alone and puts a generated `STUDIO_PASSWORD` in the env file.
3. If it prints lines to add, add them. It never edits code.
4. Start the app and open `/studio`.

By hand, import `studio` from the entry of the framework. It takes options, a studio made with `createStudio`, or nothing.

| Framework | File or place | Code |
| --- | --- | --- |
| Next.js | `app/studio/[[...path]]/route.ts` | `import { studio } from 'stroke-studio/next-js'`, `export const { GET, POST } = studio()` |
| SvelteKit | `src/routes/studio/[...path]/+server.ts` | `stroke-studio/svelte-kit`, same line. Pass `db` and `password` |
| Astro | `src/pages/studio/[...path].ts` | `stroke-studio/astro`, same line, and `export const prerender = false`. Pass `db` and `password` |
| SolidStart | `src/routes/studio/[...path].ts` | `stroke-studio/solid-start`, same line. Also `index.ts` beside it: `export { GET, POST } from './[...path]'` |
| TanStack Start | `src/routes/studio/$.ts` | `stroke-studio/tanstack-start`, `createFileRoute('/studio/$')({ server: { handlers: studio() } })` |
| React Router | `app/routes/studio.$.ts` | `stroke-studio/react-router`, `const { loader, action } = studio()`, then `export { loader, action }` on its own line |
| Hono | server | `stroke-studio/hono`, `app.all('/studio/*', studio())` |
| Express, NestJS | server | `stroke-studio/express`, `app.use('/studio', studio())` |
| Fastify | server | `stroke-studio/fastify`, `app.register(studio(), { prefix: '/studio' })` |
| node:http | server | `stroke-studio/node`, `createServer(studio())` |
| Nuxt | `server/routes/studio/[...path].ts` | `defineEventHandler((event) => studio.handler(toWebRequest(event), event))` with a `createStudio()`. Also `index.ts` beside it: `export { default } from './[...path]'` |
| Bun, Deno, Workers, Elysia, H3 | server | `createStudio()` from `stroke-studio`, then `studio.handler(request, context)` |

## Options

```ts
studio({
  db: pool,             // a client, an ORM instance, an address, or (context) => either. Default: DATABASE_URL
  password: '...',      // one password for everyone, 8 characters or more. Default: STUDIO_PASSWORD
  users: [{ name, password, write }],
  auth: (request, context) => boolean | { user, write } | Response,
  write: false,         // true lets people edit
  exclude: ['sessions', 'auth.*'],
})
```

Use one of `password`, `users` and `auth`. The others are `sql`, `name`, `about`, `notes`, `agents`, `theme`, `customize`, `hosts`, `timeout`, `maxRows`, `plugins` and `onQuery`.

## Rules

- Reuse the client the app has. If it is a single connection, make a pool: `new pg.Pool({ connectionString, max: 3 })`.
- On Vercel and Cloudflare pass a client as `db`, not an address. A bundler can't see the import that an address needs.
- SvelteKit and Astro keep `.env` out of `process.env`. Read the variables their way and pass them.
- Never set `auth: false` to get past an error. It is for development, and answers on localhost and private addresses only.
- Never write a password in code. An option that is there but `undefined` is an error on purpose.
- Leave `write` off unless the person asked for editing.
- If the app has a sign-in, use `auth` with its session and check for an admin. `true` for everyone who is signed in shows customers the database.

## Tables from the app's own code

```ts
import { createStudio } from 'stroke-studio'

export const studio = createStudio()
const orders = studio.table<Order>('orders')

await orders.find({ where: { status: 'paid', total: { gte: 100 } }, sort: '-created_at', limit: 20, offset: 0 })
await orders.get(42)                        // the row, or null
await orders.count({ where: { note: null } })
await orders.create({ status: 'new' })      // or a list. Gives back how many
await orders.update(42, { status: 'paid' })
await orders.delete(42)
```

- `where`: a value matches, a list is one of them, `null` is NULL, an object compares with `neq` `gt` `gte` `lt` `lte` `contains` `notContains` `startsWith` `endsWith` `in` `notNull`.
- `limit` is 100 unless set, and 1,000 at most.
- A key of several columns is an object: `{ order_id: 1, line: 2 }`.
- The last argument is who it is for: `{ user, write, signal, context }`. Changes need `write: true` there or on the studio.
- These skip `auth`. Check who is asking before you call them from a route.
- `studio.api.schema()`, `.rows()`, `.save()` and `.query({ sql })` are the calls beneath.

## When something is wrong

| What it says or does | What to do |
| --- | --- |
| `no database. Set DATABASE_URL` | The variable isn't in `process.env`. Pass `db`, or load the env file: `node --env-file=.env` |
| `say who gets in` | Set `STUDIO_PASSWORD`, or pass `password`, `users` or `auth` |
| `/studio` is a 404 and `/studio/x` isn't | Next.js needs double brackets, `[[...path]]`. Nuxt and SolidStart need the `index.ts` |
| It can't find `pg` in production | Pass a client as `db` |
| Edits are refused | `write: true` on the studio, and from `auth` or for that user |

More: https://stroke.click/docs/sdk, and as text https://stroke.click/sdk/llms.txt
