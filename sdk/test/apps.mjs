/**
 * Real apps, from nothing to an open studio: each is installed, gets
 * `stroke-studio init`, and is run as in development and then built and started.
 *
 *   DATABASE_URL=postgres://... node test/apps.mjs next astro
 *
 * It needs the network, a minute for each, and `npm run build` first.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REACT = ['react@19', 'react-dom@19', '@types/react@19', '@types/react-dom@19']
const NITRO = ['.output/server/index.mjs']
const strict = { target: 'ES2022', lib: ['dom', 'dom.iterable', 'esnext'], module: 'esnext', moduleResolution: 'bundler', strict: true, noEmit: true, skipLibCheck: true, jsx: 'react-jsx' }

/** What each needs to be an app at all. Nothing in here is about the studio, apart from `by` for what `init` leaves to a person. */
const APPS = {
  next: {
    deps: ['next@16', ...REACT],
    files: {
      'app/layout.tsx': `export default ({ children }: { children: React.ReactNode }) => <html><body>{children}</body></html>`,
      'app/page.tsx': `export default () => <p>home</p>`,
    },
    tsconfig: { plugins: [{ name: 'next' }] },
    dev: ['next', 'dev', '-p', 'PORT'], build: ['next', 'build'], start: ['next', 'start', '-p', 'PORT'],
  },
  'svelte-kit': {
    deps: ['@sveltejs/kit@3', '@sveltejs/adapter-node', '@sveltejs/vite-plugin-svelte', 'svelte@5', 'vite@8'],
    files: {
      'vite.config.js': `import { sveltekit } from '@sveltejs/kit/vite'\nimport adapter from '@sveltejs/adapter-node'\nexport default { plugins: [sveltekit({ adapter: adapter() })] }`,
      'src/app.html': `<!doctype html><html><head>%sveltekit.head%</head><body><div>%sveltekit.body%</div></body></html>`,
      'src/routes/+page.svelte': `<p>home</p>`,
    },
    // SvelteKit wants every variable in src/env.ts to be there in a build.
    secrets: true,
    dev: ['vite', 'dev', '--port', 'PORT'], build: ['vite', 'build'], start: ['build'],
  },
  astro: {
    deps: ['astro@7', '@astrojs/node@11'],
    files: {
      'astro.config.mjs': `import node from '@astrojs/node'\nexport default { adapter: node({ mode: 'standalone' }) }`,
      'src/pages/index.astro': `<p>home</p>`,
    },
    dev: ['astro', 'dev', '--ignore-lock', '--port', 'PORT'], build: ['astro', 'build'], start: ['dist/server/entry.mjs'],
  },
  nuxt: {
    deps: ['nuxt@4', 'vue@3', 'vue-router'],
    files: { 'nuxt.config.ts': `export default defineNuxtConfig({ telemetry: false, compatibilityDate: '2026-12-01' })`, 'app/app.vue': `<template><p>home</p></template>` },
    dev: ['nuxt', 'dev', '--port', 'PORT'], build: ['nuxt', 'build'], start: NITRO,
  },
  'react-router': {
    deps: ['react-router@8', '@react-router/dev@8', '@react-router/node@8', '@react-router/serve@8', '@react-router/fs-routes@8', 'isbot@5', 'vite@8', ...REACT],
    files: {
      'vite.config.ts': `import { reactRouter } from '@react-router/dev/vite'\nexport default { plugins: [reactRouter()] }`,
      'app/root.tsx': `import { Outlet, Scripts } from 'react-router'\nexport default () => <html><body><Outlet /><Scripts /></body></html>`,
      'app/routes/_index.tsx': `export default () => <p>home</p>`,
      'app/routes.ts': `import { flatRoutes } from '@react-router/fs-routes'\nexport default flatRoutes()`,
    },
    dev: ['react-router', 'dev', '--port', 'PORT'], build: ['react-router', 'build'], start: ['react-router-serve', 'build/server/index.js'],
  },
  'tanstack-start': {
    deps: ['@tanstack/react-start@1', '@tanstack/react-router@1', 'vite@8', '@vitejs/plugin-react', 'nitro@latest', ...REACT],
    files: {
      'vite.config.ts': `import { tanstackStart } from '@tanstack/react-start/plugin/vite'\nimport react from '@vitejs/plugin-react'\nimport { nitro } from 'nitro/vite'\nexport default { plugins: [tanstackStart(), nitro(), react()] }`,
      'src/router.tsx': `import { createRouter } from '@tanstack/react-router'\nimport { routeTree } from './routeTree.gen'\nexport const getRouter = () => createRouter({ routeTree })`,
      'src/routes/__root.tsx': `import { createRootRoute, HeadContent, Outlet, Scripts } from '@tanstack/react-router'\nexport const Route = createRootRoute({ component: () => <html><head><HeadContent /></head><body><Outlet /><Scripts /></body></html> })`,
      'src/routes/index.tsx': `import { createFileRoute } from '@tanstack/react-router'\nexport const Route = createFileRoute('/')({ component: () => <p>home</p> })`,
    },
    dev: ['vite', 'dev', '--port', 'PORT'], build: ['vite', 'build'], start: NITRO,
  },
  'solid-start': {
    deps: ['@solidjs/start@2', '@solidjs/router@0', 'solid-js@1', 'vite@8', 'nitro@latest'],
    tsconfig: { jsx: 'preserve', jsxImportSource: 'solid-js' },
    files: {
      'vite.config.ts': `import { solidStart } from '@solidjs/start/config'\nimport { nitro } from 'nitro/vite'\nexport default { plugins: [solidStart(), nitro()] }`,
      'src/app.tsx': `import { Router } from '@solidjs/router'\nimport { FileRoutes } from '@solidjs/start/router'\nimport { Suspense } from 'solid-js'\nexport default () => <Router root={(p) => <Suspense>{p.children}</Suspense>}><FileRoutes /></Router>`,
      'src/entry-client.tsx': `// @refresh reload\nimport { mount, StartClient } from '@solidjs/start/client'\nmount(() => <StartClient />, document.getElementById('app')!)`,
      'src/entry-server.tsx': `// @refresh reload\nimport { createHandler, StartServer } from '@solidjs/start/server'\nexport default createHandler(() => <StartServer document={({ assets, children, scripts }) => <html><head>{assets}</head><body><div id="app">{children}</div>{scripts}</body></html>} />)`,
      'src/routes/index.tsx': `export default () => <p>home</p>`,
    },
    dev: ['vite', 'dev', '--port', 'PORT'], build: ['vite', 'build'], start: NITRO,
  },
  // Its routes are code, so this is what a person does with the lines `init` prints.
  express: {
    deps: ['express@5', '@types/express@5', '@types/node', 'tsx@4'],
    files: { 'src/server.ts': `import express from 'express'\nimport { studio as mount } from 'stroke-studio/express'\nimport { studio } from './studio.js'\n\nconst app = express()\napp.use('/studio', mount(studio))\napp.listen(process.env.PORT)` },
    dev: ['tsx', '--env-file=.env', 'src/server.ts'], start: ['tsx', 'src/server.ts'],
  },
  hono: {
    deps: ['hono@5', '@hono/node-server', '@types/node', 'tsx@4'],
    files: { 'src/server.ts': `import { serve } from '@hono/node-server'\nimport { Hono } from 'hono'\nimport { studio as mount } from 'stroke-studio/hono'\nimport { studio } from './studio.js'\n\nconst app = new Hono()\napp.all('/studio/*', mount(studio))\nserve({ fetch: app.fetch, port: Number(process.env.PORT) })` },
    dev: ['tsx', '--env-file=.env', 'src/server.ts'], start: ['tsx', 'src/server.ts'],
  },
}

// The shortest way to write it: no options, so the address and the password come from the environment.
APPS['next-bare'] = { ...APPS.next, bare: ['app/studio/[[...path]]/route.ts', `import { studio } from 'stroke-studio/next-js'\n\nexport const { GET, POST } = studio()`] }
APPS['express-bare'] = { ...APPS.express, files: { 'src/server.ts': `import express from 'express'\nimport { studio } from 'stroke-studio/express'\n\nconst app = express()\napp.use('/studio', studio())\napp.listen(process.env.PORT)` } }

const sdk = fileURLToPath(new URL('..', import.meta.url))
const { DATABASE_URL, STUDIO_PASSWORD, ...clean } = process.env
if (!DATABASE_URL) throw new Error('Set DATABASE_URL to a PostgreSQL database. It is only read.')
const quiet = { ...clean, NEXT_TELEMETRY_DISABLED: '1', ASTRO_TELEMETRY_DISABLED: '1', NUXT_TELEMETRY_DISABLED: '1', CI: '1' }
const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(APPS)
const work = mkdtempSync(join(process.env.APPS_DIR ?? tmpdir(), 'stroke-apps-'))
const running = new Set()
process.on('exit', () => {
  for (const c of running) try { process.kill(-c.pid, 'SIGKILL') } catch { /* gone */ }
  if (process.env.KEEP) return
  try { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch (e) { console.log(`${work} is still there: ${e.message}`) }
})

const freePort = () => new Promise((done) => { const s = createServer().listen(0, () => { const { port } = s.address(); s.close(() => done(port)) }) })

/** Runs a command to its end, and gives what it said. */
const run = (cwd, [cmd, ...args], env = quiet) => new Promise((done, fail) => {
  const c = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  running.add(c)
  let out = ''
  for (const s of [c.stdout, c.stderr]) s.on('data', (d) => (out += d))
  c.on('close', (code) => (running.delete(c), code ? fail(new Error(`${cmd} ${args.join(' ')} ended with ${code}\n${out.slice(-2500)}`)) : done(out)))
})
const bin = (dir, [cmd, ...args], port) => [/[./]|^build$/.test(cmd) ? 'node' : join(dir, 'node_modules/.bin', cmd), ...(/[./]|^build$/.test(cmd) ? [cmd] : []), ...args].map((a) => (a === 'PORT' ? String(port) : a))

/** Starts the app, uses the studio as a browser does, and stops the app. */
async function use(dir, command, env, password) {
  const port = await freePort()
  const [cmd, ...args] = bin(dir, command, port)
  const c = spawn(cmd, args, { cwd: dir, env: { ...quiet, ...env, PORT: String(port), NITRO_PORT: String(port), ORIGIN: `http://localhost:${port}` }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  running.add(c)
  let out = ''
  for (const s of [c.stdout, c.stderr]) s.on('data', (d) => (out += d))
  try {
    const at = `http://localhost:${port}/studio`
    const ask = (path, body, headers = {}) => fetch(`${at}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(at).origin, ...headers }, body: JSON.stringify(body) })
    let page
    let html = ''
    // Nuxt answers with a page of its own until it is ready, so what counts is what comes in the end.
    for (const end = Date.now() + 45_000; !html.includes('<title>Studio') && Date.now() < end && c.exitCode === null; await new Promise((r) => setTimeout(r, 250))) {
      page = await fetch(at).catch(() => null)
      html = (await page?.text().catch(() => '')) ?? ''
      if (page?.status === 500) break
    }
    const check = (what, ok) => { if (!ok) throw new Error(`${what}: no\n${out.slice(-2000)}`) }
    check('the app answers', page)
    check(`${at} is the studio`, page.status === 200 && html.includes('<title>Studio'))
    check('a stranger is kept out', (await ask('api/schema', {})).status === 401)
    const signIn = await ask('api/login', { password })
    check('the password from the env file works', signIn.ok)
    const me = { cookie: signIn.headers.get('set-cookie').split(';')[0] }
    check('it lists tables', Array.isArray((await (await ask('api/schema', {}, me)).json()).tables))
    check('it runs SQL', (await (await ask('api/query', { sql: 'select 41 + 1 as n' }, me)).json()).rows?.[0]?.[0] === 42)
    check('it is read-only', !(await ask('api/query', { sql: 'create table stroke_apps_no (id int)' }, me)).ok)
    check('another site is refused', (await ask('api/schema', {}, { ...me, origin: 'https://evil.example' })).status === 403)
    check('an agent gets its index', (await fetch(`${at}/llms.txt`, { headers: { authorization: `Bearer ${password}` } })).ok)
  } finally {
    try { process.kill(-c.pid, 'SIGKILL') } catch { /* gone */ }
    running.delete(c)
  }
}

async function app(name) {
  const { deps, files, tsconfig, secrets, bare, dev, build, start } = APPS[name]
  const dir = join(work, name)
  const put = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), `${text}\n`) }
  put('package.json', JSON.stringify({ name: `app-${name}`, private: true, type: 'module' }))
  put('tsconfig.json', JSON.stringify({ compilerOptions: { ...strict, ...tsconfig }, include: ['**/*.ts', '**/*.tsx'], exclude: ['node_modules'] }))
  for (const [path, text] of Object.entries(files)) put(path, text)
  put('.env', `DATABASE_URL=${DATABASE_URL}`)
  await run(dir, ['npm', 'i', '--no-audit', '--no-fund', '--legacy-peer-deps', tarball, 'pg@8', '@types/pg', 'typescript@5', ...deps])

  await run(dir, [join(dir, 'node_modules/.bin/stroke-studio'), 'init'])
  if (bare) put(...bare)
  const env = Object.fromEntries(['.env', '.env.local'].flatMap((f) => { try { return readFileSync(join(dir, f), 'utf8').split('\n') } catch { return [] } }).filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))

  // Only the env file, as on the day somebody tries it.
  await use(dir, dev, {}, env.STUDIO_PASSWORD)
  // A build often has no secrets: the server gets them when it starts.
  for (const f of ['.env', '.env.local']) rmSync(join(dir, f), { force: true })
  if (build) await run(dir, bin(dir, build), secrets ? { ...quiet, ...env } : quiet)
  await use(dir, start, env, env.STUDIO_PASSWORD)
}

for (const n of names) if (!APPS[n]) throw new Error(`I don't know ${n}. There is ${Object.keys(APPS).join(', ')}.`)
const tarball = join(work, execFileSync('npm', ['pack', '--silent', '--pack-destination', work], { cwd: sdk, encoding: 'utf8' }).trim())
await Promise.all(names.map(async (name) => {
  const from = Date.now()
  try {
    await app(name)
    console.log(`ok    ${name.padEnd(15)} ${Math.round((Date.now() - from) / 1000)} s`)
  } catch (e) {
    console.log(`FAIL  ${name.padEnd(15)} ${e.message}\n`)
    process.exitCode = 1
  }
}))
process.exit()
