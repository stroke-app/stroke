# A studio on D1

[demo.stroke.click](https://demo.stroke.click): a Worker that is only a studio, over a made-up coffee shop in Cloudflare D1.

```sh
npm install
npm run seed
npm run dev
```

`npm test` checks the guard below. It needs Node.js 22.18 or newer.

## A studio of your own

Most of a studio on D1 is this:

```ts
import { env } from 'cloudflare:workers'
import { createStudio } from 'stroke-studio'

export default createStudio({
  db: env.DB,
  password: env.STUDIO_PASSWORD,
})
```

`src/index.ts` lets everyone in with `auth: () => true`. That is right for made-up rows and wrong for real ones.

## What the open demo adds

D1 counts the rows an account reads in a day, and here strangers write the SQL. `src/guard.ts` stands between the studio and the binding:

- It asks SQLite for the plan first and refuses a statement that could read more than 200,000 rows, or one that writes.
- It keeps each answer for a day, so the same read is counted once.
- A Durable Object counts the rows read today and stops at 3 million.

The Worker also takes 200 calls a minute from one address.

## Deploy

Make a database with `npx wrangler d1 create studio-demo`. Put its id in `wrangler.jsonc` and change the route to a domain of yours. Then:

```sh
npx wrangler d1 execute studio-demo --remote --file seed.sql
npm run deploy
```
