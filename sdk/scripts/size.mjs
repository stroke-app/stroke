/** What an install weighs, and what the browser and the server load. */
import { readdirSync, readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
const dist = new URL('../dist/', import.meta.url)
const kb = (n) => `${(n / 1024).toFixed(1)} KB`.padStart(9)
const files = readdirSync(dist).filter((f) => !f.endsWith('.map')).sort()
let sum = 0
for (const f of files) {
  const b = readFileSync(new URL(f, dist))
  sum += b.length
  console.log(f.padEnd(22), kb(b.length), 'gzip', kb(gzipSync(b, { level: 9 }).length))
}
console.log('installed'.padEnd(22), kb(sum))
const { js, css } = await import('../src/ui.ts')
const page = Buffer.from(js, 'base64').length + gzipSync(css).length
console.log('page, over the wire'.padEnd(22), kb(page))
/** What a server loads to start: the file, and what it imports before it runs. */
const needs = (f, seen = new Set()) => {
  if (seen.has(f)) return seen
  seen.add(f)
  for (const [, next] of readFileSync(new URL(f, dist), 'utf8').matchAll(/(?:from|import)\s*["']\.\/([\w.-]+)["']/g)) needs(next, seen)
  return seen
}
const loads = (f) => [...needs(f)].reduce((n, x) => n + gzipSync(readFileSync(new URL(x, dist)), { level: 9 }).length, 0)
const server = loads('index.js')
console.log('server, to start'.padEnd(22), kb(server))
// The limits this package keeps to. A change that breaks one has to say why.
// The server's went from 17 to 17.5 for stopping statements nobody waits for, and to 19 for people with names and the reference.
// The page's went from 52 to 59 for the look a person can change and the colours it works out, and to 63 for its settings, pages of rows and the card a value opens in.
// And to 74 for the diagram that lays itself out and the reference: its pages, and code for six clients.
// And to 80 for the diagram that moves under the hand, the start page of the console, and nested rules written out, which cost 1 KB and make styling three times as fast.
// The server's went to 24 for Neon, PlanetScale, `mariadb`, Durable Objects, the ORMs, and plugins.
// And to 92 for the panel under the rows, JSON that folds, menus in menus, pinned columns, and charts with several series.
// And to 94 for phones: a drawer, menus from the bottom edge, long presses, and two fingers on the diagram.
// The SQL editor is a file of its own, loaded after the page.
// What agents ask for is a file of its own, loaded the first time one asks.
// Its typefaces are 46 KB more, in a file of their own that a site with others doesn't load.
const over = [['server', server, 24 * 1024], ['page', page, 94 * 1024]].filter(([, n, max]) => n > max)
for (const [what, n, max] of over) console.error(`${what} is ${kb(n).trim()}, over its limit of ${kb(max).trim()}`)
process.exit(over.length ? 1 : 0)
