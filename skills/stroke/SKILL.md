---
name: stroke
description: Look at, query, share or embed a database with Stroke. Use when someone wants to see their project's data in a browser, open a table, send a link to a database, let an agent query PostgreSQL, MySQL, MariaDB or SQLite over MCP, reach a database from a phone, or add an admin page or database studio to their own app (Next.js, Express, Hono, SvelteKit, Cloudflare Workers and others) with the stroke-studio SDK.
license: Apache-2.0
---

# Stroke

Stroke is a free, open source database client. It comes as a command, an npm package and a desktop app. Pick by what the person wants:

| They want to                                                | Use                         |
| ----------------------------------------------------------- | --------------------------- |
| See their project's data now                                | `npx -y strokedb`           |
| Send someone a link to it                                   | `npx -y strokedb --share`   |
| Let you query it, and see tables you open for them          | `npx -y strokedb mcp`       |
| Reach it from their phone                                   | `npx -y strokedb pair`      |
| Have a database page inside their own app                   | The `stroke-studio` package |
| Work with MongoDB, Redis, SQL Server or 28 databases in all | The desktop app             |

The command and the package open PostgreSQL, MySQL, MariaDB and SQLite.

## Rules

1. Ask before you share. A share link lets anyone who has it read the database. Say which database it opens.
2. Stay read-only. Add `--write` or `write: true` only when the person asks for edits.
3. Keep connection strings out of chat, code and commits. Let the tools read them from the environment or `.env`.
4. Give a share link only to the person who asked, and don't put it in a file, a commit or an issue. The part after `#` is the key.

## Open the database

Run it in the project's folder:

```sh
npx -y strokedb --web
```

It takes the first database it finds: an argument, then `DATABASE_URL` and names like it in the environment, then the same names in `.env` files, then a `.db` or `.sqlite` file. To name one, pass a file, or a variable that holds the address:

```sh
npx -y strokedb --web ./dev.db
npx -y strokedb --web "$STAGING_DATABASE_URL"
```

- The command keeps running while the studio is open, and Ctrl+C ends it. Start it in the background.
- `--table orders` opens on a table. `--no-open` prints the link and opens nothing.
- Without `--web` it opens the Stroke app when that is installed.
- That link works only on the computer the command runs on. If you run on another machine, share instead.
- Safari can't use the local link. Chrome, Edge and Firefox can.
- SQLite needs Node 22.5 or newer.

## Share a link

```sh
npx -y strokedb --share --no-open --json --table orders
```

It prints one line of JSON. Give the person `share`, which opens on any device. Everything else it says goes to stderr.

- The link works while the command runs, so keep it in the background. Stopping it ends the share, and a new run makes a new link.
- It is read-only and end-to-end encrypted. The relay at stroke.click passes on data it can't read.
- It needs Node 22 or newer.

## Query it yourself over MCP

Add the server once, in the project's folder:

```sh
claude mcp add strokedb -- npx -y strokedb mcp
codex mcp add strokedb -- npx -y strokedb mcp
```

Other clients:

```json
{ "mcpServers": { "strokedb": { "command": "npx", "args": ["-y", "strokedb", "mcp"] } } }
```

It has four tools: `list_tables`, `describe_table`, `query` (one statement, up to 100 rows) and `show_table`. When the person asks to see data, call `show_table` and give them the link. Later calls move the studio they have open to the next table.

When the desktop app is open, it can run an MCP server for the databases connected there. The person turns it on under MCP in the status bar, picks what agents may do, and copies the setup command: https://stroke.click/docs/mcp

## Reach it from a phone

```sh
npx -y strokedb pair
```

The person scans the QR code with the Stroke phone app. It is always read-only, and the command has to keep running.

## Put a studio in their app

In the backend's folder, look first, then write:

```sh
npx -y stroke-studio init --dry
npm install stroke-studio
npx -y stroke-studio init
```

`init` finds the framework and the database client, writes the studio and its route, and puts a password in the env file. Where a route is a line in the server, it prints the line and you add it. `--path /admin/db` puts the studio somewhere else. Then start the app and open `/studio`.

By hand, in Next.js:

```ts
// app/studio/[[...path]]/route.ts
import { studio } from "stroke-studio/next-js";

export const { GET, POST } = studio({
  db: process.env.DATABASE_URL, // or the app's own pool, Drizzle, Prisma, D1
  password: process.env.STUDIO_PASSWORD, // at least 8 characters
});
```

Both options can go: `studio()` reads `DATABASE_URL` and `STUDIO_PASSWORD`. Every framework has an entry like it: `stroke-studio/hono`, `/express`, `/fastify`, `/svelte-kit`, `/astro`, `/react-router`, `/tanstack-start`, `/solid-start` and `/node`. `node_modules/stroke-studio/AGENTS.md` has the whole API.

- It is read-only until you set `write: true`.
- On Vercel or Cloudflare, pass a client and not an address. A bundler can't see the driver the studio would import.
- Pass a pool, not one connection.
- If the app has a sign-in, use it: `auth: async (request) => ({ user, write })`, or return `false` to refuse. Never ship `auth: false`.
- `exclude: ['sessions', 'auth.*']` hides tables, and turns the SQL console off.
- Agents can use a mounted studio too, at `/studio/mcp`, with the password as a bearer token.

For the other frameworks, databases, options and plugins, read https://stroke.click/sdk/llms.txt

## When it fails

- **No database found.** Look for the name of the variable in the project and pass `"$THAT_NAME"`.
- **The page can't connect.** The command has stopped, the browser is Safari, or it is on another computer. Share a link instead.
- **A statement is refused.** It would write, and the studio is read-only. Ask before you change that.

More: https://stroke.click/llms.txt
