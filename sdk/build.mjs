/**
 * Two steps. The page (`ui/`) becomes one script and one style, compressed
 * into `src/ui.ts`. Then the package itself: `dist/index.js` for servers and
 * `dist/client.js` for sites that bring their own page.
 */
import { createHash } from 'node:crypto'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import zopfli from '@gfx/zopfli'
import { transform } from 'lightningcss'
import { rolldown } from 'rolldown'

const dev = process.argv.includes('--dev')
const read = (f) => readFileSync(new URL(f, import.meta.url))

// Baseline of late 2024: `light-dark()` and nesting are in every browser since.
const { code } = transform({ filename: 'style.css', code: read('ui/style.css'), minify: true, targets: { chrome: 123 << 16, firefox: 120 << 16, safari: (17 << 16) | (5 << 8) } })
const css = code.toString()

// Under a name of its own, so nothing takes it for a style sheet to process.
const style = {
  name: 'style',
  resolveId: { filter: { id: /style\.css$/ }, handler: () => '\0style' },
  load: { filter: { id: /^\0style$/ }, handler: () => ({ code: `export default ${JSON.stringify(css)}`, moduleType: 'js' }) },
}
const common = { platform: 'browser', transform: { target: 'es2023' }, plugins: [style], treeshake: { moduleSideEffects: false } }

const ui = await rolldown({ ...common, input: 'ui/main.tsx', treeshake: true })
const { output } = await ui.generate({ format: 'esm', minify: !dev, codeSplitting: false })
// The notes for bundlers have done their work. After a word, as in `return`, a space has to stay.
const js = output[0].code.replace(/(\w?)\/\* @__PURE__ \*\/ /g, (_, word) => (word ? `${word} ` : ''))
// The same gzip, packed harder: 4% smaller for a second of build time.
const packed = Buffer.from(await zopfli.gzipAsync(Buffer.from(js), { numiterations: 15 }))
const name = `studio-${createHash('sha256').update(js).digest('hex').slice(0, 10)}.js`
const hash = `sha256-${createHash('sha256').update(css).digest('base64')}`
writeFileSync(new URL('src/ui.ts', import.meta.url), `// Written by build.mjs from ui/.
export const css: string = ${JSON.stringify(css)}
export const styleHash: string = ${JSON.stringify(hash)}
export const js: string = ${JSON.stringify(packed.toString('base64'))}
export const jsName: string = ${JSON.stringify(name)}
`)
if (process.argv.includes('--ui')) process.exit()

rmSync(new URL('dist', import.meta.url), { recursive: true, force: true })
const { build } = await import('tsdown')
await build({
  config: false, entry: { index: 'src/index.ts' }, outDir: 'dist', format: 'esm', platform: 'neutral', target: 'es2023', dts: { oxc: {} }, tsconfig: 'tsconfig.build.json', clean: false, minify: dev ? false : { compress: true, mangle: true, codegen: true }, logLevel: 'warn', fixedExtension: false,
  deps: { neverBundle: [/^node:/, /^bun:/, 'pg', 'postgres', 'mysql2', /^mysql2\//, 'better-sqlite3', /^@libsql\//] },
  outputOptions: { comments: { legal: false, annotation: true, jsdoc: false } },
})
await build({
  platform: 'browser', plugins: [style], config: false, entry: { client: 'ui/client.ts' }, outDir: 'dist', format: 'esm', target: 'es2023', dts: { oxc: {} }, tsconfig: 'tsconfig.build.json', clean: false, minify: !dev, logLevel: 'warn', fixedExtension: false, deps: { alwaysBundle: [/.*/] },
})
