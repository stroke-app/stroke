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
const server = gzipSync(readFileSync(new URL('index.js', dist)), { level: 9 }).length
// The limits this package keeps to. A change that breaks one has to say why.
// The server's went from 17 to 17.5 for stopping statements nobody waits for.
const over = [['server', server, 17.5 * 1024], ['page', page, 52 * 1024]].filter(([, n, max]) => n > max)
for (const [what, n, max] of over) console.error(`${what} is ${kb(n).trim()}, over its limit of ${kb(max).trim()}`)
process.exit(over.length ? 1 : 0)
