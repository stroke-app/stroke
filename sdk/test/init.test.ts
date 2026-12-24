import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import { createStudio } from '../src/index.ts'
import { init, type Options } from '../src/init/index.ts'

const made: string[] = []
after(() => made.forEach((d) => rmSync(d, { recursive: true, force: true })))

function app(deps: string[], files: Record<string, string> = {}, git = false) {
  const root = mkdtempSync(join(tmpdir(), 'stroke-init-'))
  made.push(root)
  const put = (path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  put('package.json', JSON.stringify({ dependencies: Object.fromEntries(deps.map((d) => { const at = d.lastIndexOf('@'); return at > 0 ? [d.slice(0, at), d.slice(at + 1)] : [d, '1'] })) }))
  for (const [path, text] of Object.entries(files)) put(path, text)
  if (git) execFileSync('git', ['init', '-q'], { cwd: root })
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  const run = (o: Options = {}) => { const said: string[] = []; const plan = init({ cwd: root, install: false, ...o }, (l) => said.push(l)); return { ...plan, paths: plan.files.map(([p]) => p), said: said.join('\n') } }
  return { root, read, run }
}

describe('stroke-studio init', () => {
  it('puts each file where its framework looks for it', () => {
    const at = (deps: string[], files: Record<string, string> = { 'tsconfig.json': '{}', 'src/x': '' }, path?: string) => app(deps, files).run({ path }).paths
    assert.deepEqual(at(['next', 'pg'], { 'tsconfig.json': '{}', 'app/page.tsx': '' }), ['lib/studio.ts', 'app/studio/[[...path]]/route.ts'])
    assert.deepEqual(at(['next', 'pg'], { 'src/app/page.jsx': '' }), ['src/lib/studio.js', 'src/app/studio/[[...path]]/route.js'])
    assert.deepEqual(at(['next', 'pg'], { 'src/app/page.jsx': '' }, 'admin/db/'), ['src/lib/studio.js', 'src/app/admin/db/[[...path]]/route.js'])
    assert.deepEqual(at(['@sveltejs/kit@^2.5.0', 'pg']), ['src/lib/server/studio.ts', 'src/routes/studio/[...path]/+server.ts'])
    assert.deepEqual(at(['@sveltejs/kit@^3.0.0', 'pg']), ['src/lib/server/studio.ts', 'src/routes/studio/[...path]/+server.ts', 'src/env.ts'])
    assert.deepEqual(at(['nuxt', 'pg']), ['server/utils/studio.ts', 'server/routes/studio/[...path].ts', 'server/routes/studio/index.ts'])
    assert.deepEqual(at(['@react-router/dev', 'pg'], {}, '/admin/db'), ['app/studio.server.js', 'app/routes/admin.db.$.js'])
    // An app on Next.js with a server of its own is still one on Next.js.
    assert.deepEqual(at(['express', 'next', 'pg'], {}), ['lib/studio.js', 'app/studio/[[...path]]/route.js'])
    assert.deepEqual(at(['express', 'pg']), ['src/studio.ts'])
  })

  it('imports the studio from where it wrote it', () => {
    const { run, read } = app(['next', 'pg'], { 'src/app/page.jsx': '' })
    run({ path: '/admin/db' })
    assert.match(read('src/app/admin/db/[[...path]]/route.js'), /from '\.\.\/\.\.\/\.\.\/\.\.\/lib\/studio'/)
  })

  it('uses the client and the variable that are there', () => {
    const studio = (deps: string[], files: Record<string, string> = {}) => { const a = app(['express', ...deps], files); a.run(); return a.read('studio.js') }
    assert.match(studio(['pg', '@neondatabase/serverless']), /db: neon\(process\.env\.DATABASE_URL\)/)
    assert.match(studio(['mysql2'], { '.env': 'MYSQL_URL=mysql://x' }), /uri: process\.env\.MYSQL_URL/)
    assert.match(studio(['@libsql/client'], { '.env': 'TURSO_DATABASE_URL=x' }), /createClient\(\{ url: process\.env\.TURSO_DATABASE_URL, authToken: process\.env\.TURSO_AUTH_TOKEN \}\)/)
    assert.match(studio(['hono', 'pg'], { 'wrangler.jsonc': '{ "d1_databases": [{ "binding": "MAIN", "database_id": "x" }] }' }), /db: env\.MAIN,\n {2}password: env\.STUDIO_PASSWORD/)
    assert.deepEqual(app(['express', 'stroke-studio']).run().install, ['pg'])
  })

  it('is read-only until somebody changes that', () => {
    const a = app(['express', 'pg'])
    a.run()
    assert.match(a.read('studio.js'), /^ {2}\/\/ write: true,$/m)
  })

  it('leaves what is there as it is, however often it runs', () => {
    const a = app(['next', 'pg'], { 'lib/studio.js': 'mine', '.env.local': 'A=1' })
    assert.match(a.run().said, /kept +lib\/studio\.js/)
    assert.equal(a.read('lib/studio.js'), 'mine')
    const env = a.read('.env.local')
    assert.match(env, /^A=1\nSTUDIO_PASSWORD=[\w-]{20}\n$/)
    a.run()
    assert.equal(a.read('.env.local'), env)
  })

  it('writes nothing with --dry', () => {
    const a = app(['next', 'pg'])
    assert.match(a.run({ dry: true }).said, /would write lib\/studio\.js/)
    assert.throws(() => a.read('lib/studio.js'))
    assert.throws(() => a.read('.env.local'))
  })

  it('puts no password where git would commit it, and never says one', () => {
    const open = app(['express', 'pg'], { '.env': 'DATABASE_URL=postgres://u:hunter2@h/db' }, true)
    const { said } = open.run()
    assert.match(said, /Git would commit \.env/)
    assert.equal(open.read('.env'), 'DATABASE_URL=postgres://u:hunter2@h/db')
    const shut = app(['express', 'pg'], { '.gitignore': '.env\n', '.env': 'DATABASE_URL=postgres://u:hunter2@h/db' }, true)
    const done = shut.run().said
    const password = /STUDIO_PASSWORD=(.+)/.exec(shut.read('.env'))![1]!
    assert.ok(!done.includes(password) && !(said + done).includes('hunter2'))
  })

  it('says what is wrong with what it was given', () => {
    assert.throws(() => app(['express']).run({ path: '/a b' }), /can't be a path/)
    assert.throws(() => app(['express']).run({ path: '/../x' }), /can't be a path/)
    assert.throws(() => app(['express']).run({ framework: 'rails' }), /don't know rails/)
    assert.throws(() => init({ cwd: tmpdir() + '/stroke-nothing-here' }, () => {}), /no package\.json/)
  })
})

it('lets Next.js build without the password, and serves nothing without one', async () => {
  const make = () => createStudio({ db: {}, password: undefined })
  assert.throws(make, /say who gets in/)
  process.env.NEXT_PHASE = 'phase-production-build'
  try {
    await assert.rejects(make().handler(new Request('http://localhost/studio')), /say who gets in/)
    await assert.rejects(make().call('schema'), /say who gets in/)
  } finally {
    delete process.env.NEXT_PHASE
  }
})
