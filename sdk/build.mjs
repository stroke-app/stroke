/**
 * Two steps. The page (`ui/`) becomes one script and one style, compressed
 * into `src/ui.ts`. Then the package itself: `dist/index.js` for servers, a file
 * for each framework next to it, and `dist/client.js` for sites that bring
 * their own page.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import zopfli from '@gfx/zopfli'
import { Features, transform } from 'lightningcss'
import { rolldown } from 'rolldown'
import { colours } from './ui/look.ts'

const dev = process.argv.includes('--dev')
const read = (f) => readFileSync(new URL(f, import.meta.url))

// Baseline of late 2024: `light-dark()` is in every browser since. Nesting is too, but browsers can't tell
// from a nested `&:hover` whom it is for and try it on every element, so it is written out: styles take a third of the time.
const { code } = transform({ filename: 'style.css', code: Buffer.from(read('ui/style.css').toString().replace('/* colours */', colours({}).map(([k, v]) => `${k}: ${v};`).join(' '))), minify: true, include: Features.Nesting, targets: { chrome: 123 << 16, firefox: 120 << 16, safari: (17 << 16) | (5 << 8) } })
const css = code.toString()

// Under a name of its own, so nothing takes it for a style sheet to process.
const style = {
  name: 'style',
  resolveId: { filter: { id: /style\.css$/ }, handler: () => '\0style' },
  load: { filter: { id: /^\0style$/ }, handler: () => ({ code: `export default ${JSON.stringify(css)}`, moduleType: 'js' }) },
}
const common = { platform: 'browser', transform: { target: 'es2023' }, plugins: [style], treeshake: { moduleSideEffects: false } }

const small = (code) => code.replace(/(\w?)\/\* @__PURE__ \*\/ /g, (_, word) => (word ? `${word} ` : ''))
const tag = (b) => createHash('sha256').update(b).digest('hex').slice(0, 10)
// The editor is a file of its own, loaded with the first SQL console.
const cm = small((await (await rolldown({ ...common, input: 'ui/code.ts', treeshake: true })).generate({ format: 'esm', minify: !dev, codeSplitting: false })).output[0].code)
const codeName = `studio-code-${tag(cm)}.js`

const ui = await rolldown({ ...common, input: 'ui/main.tsx', treeshake: true, transform: { ...common.transform, define: { CODE: JSON.stringify(codeName) } } })
const { output } = await ui.generate({ format: 'esm', minify: !dev, codeSplitting: false })
// The notes for bundlers have done their work. After a word, as in `return`, a space has to stay.
const js = small(output[0].code)
// The same gzip, packed harder: 4% smaller for a second of build time.
const [packed, packedCode] = await Promise.all([js, cm].map(async (x) => Buffer.from(await zopfli.gzipAsync(Buffer.from(x), { numiterations: dev ? 1 : 15 }))))
const name = `studio-${tag(js)}.js`
// The typefaces are a file of their own: a site that sets others never loads them, and `index.js` and `client.js` share it.
const faces = { sans: read('ui/fonts/sans.woff2'), mono: read('ui/fonts/mono.woff2') }
const fonts = (type) => `// Adwaita Sans and Adwaita Mono, from GNOME. SIL Open Font License 1.1: https://openfontlicense.org\n${Object.entries(faces).map(([k, b]) => `export const ${k}${type} = ${JSON.stringify(b.toString('base64'))}\n`).join('')}`
writeFileSync(new URL('src/fonts.ts', import.meta.url), fonts(': string'))
const editor = (type) => `// The SQL editor: CodeMirror 6, MIT, https://codemirror.net. Written by build.mjs from ui/code.ts.\nexport const code${type} = ${JSON.stringify(packedCode.toString('base64'))}\n`
writeFileSync(new URL('src/code.ts', import.meta.url), editor(': string'))
const hash = `sha256-${createHash('sha256').update(css).digest('base64')}`
writeFileSync(new URL('src/ui.ts', import.meta.url), `// Written by build.mjs from ui/.
export const css: string = ${JSON.stringify(css)}
export const styleHash: string = ${JSON.stringify(hash)}
export const js: string = ${JSON.stringify(packed.toString('base64'))}
export const jsName: string = ${JSON.stringify(name)}
export const codeName: string = ${JSON.stringify(codeName)}
export const fontNames: { sans: string; mono: string } = ${JSON.stringify(Object.fromEntries(Object.entries(faces).map(([k, b]) => [k, `studio-${k}-${tag(b)}.woff2`])))}
`)
if (process.argv.includes('--ui')) process.exit()

rmSync(new URL('dist', import.meta.url), { recursive: true, force: true })
const { build } = await import('tsdown')
/** What is loaded only when it is needed stays a file of its own. */
const apart = (code) => ({ name: 'apart', resolveId: { filter: { id: /\/(fonts|code)\.ts$/ }, handler: (id) => ({ id: id.endsWith('fonts.ts') ? './fonts.js' : code, external: 'relative' }) } })
const integrations = readdirSync(new URL('src/integrations', import.meta.url)).filter((f) => f !== 'shared.ts').map((f) => [f.replace('.ts', ''), `src/integrations/${f}`])
await build({
  plugins: [apart('./code.js')], config: false, entry: { index: 'src/index.ts', ...Object.fromEntries(integrations) }, outDir: 'dist', format: 'esm', platform: 'neutral', target: 'es2023', dts: { oxc: {} }, tsconfig: 'tsconfig.build.json', clean: false, minify: dev ? false : { compress: true, mangle: true, codegen: true }, logLevel: 'warn', fixedExtension: false,
  deps: { neverBundle: [/^node:/, /^bun:/, 'pg', 'postgres', 'mysql2', /^mysql2\//, 'better-sqlite3', /^@libsql\//] },
  outputOptions: { comments: { legal: false, annotation: true, jsdoc: false } },
})
// The command, `npx stroke-studio init`.
await build({
  config: false, entry: { init: 'src/init/index.ts' }, outDir: 'dist', format: 'esm', platform: 'node', target: 'node20', dts: false, tsconfig: 'tsconfig.build.json', clean: false, minify: !dev, logLevel: 'warn', fixedExtension: false,
})
await build({
  platform: 'browser', plugins: [style, apart('./editor.js')], config: false, entry: { client: 'ui/client.ts' }, outDir: 'dist', format: 'esm', target: 'es2023', dts: { oxc: {} }, tsconfig: 'tsconfig.build.json', clean: false, minify: !dev, logLevel: 'warn', fixedExtension: false, deps: { alwaysBundle: [/.*/] },
})
writeFileSync(new URL('dist/fonts.js', import.meta.url), fonts(''))
// For the server, packed; and for `stroke-studio/client`, where a site's bundler takes it as it is.
writeFileSync(new URL('dist/code.js', import.meta.url), editor(''))
writeFileSync(new URL('dist/editor.js', import.meta.url), cm)
copyFileSync(new URL('ui/fonts/LICENSE', import.meta.url), new URL('dist/fonts-LICENSE', import.meta.url))
