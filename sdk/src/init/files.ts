/** What to write for each framework: a file with the studio, the route, and what is left to do by hand. */
import { posix } from 'node:path'
import type { Client, Project } from './project.ts'

export interface Plan {
  files: [path: string, text: string][]
  /** Lines for a file of the app. Nothing here edits code that somebody wrote. */
  add?: { where: string; code: string }
  /** The file for the password. */
  env: string
  /** Packages that are missing. */
  install: string[]
}

/** How a server reads a variable. Vite keeps `.env` to itself, so on SvelteKit and Astro `process.env` doesn't have it. */
function envOf(p: Project): { from: string; get: (name: string) => string } {
  if (p.framework === 'astro') return { from: `import { getSecret } from 'astro:env/server'`, get: (name) => `getSecret('${name}')` }
  if (p.framework !== 'svelte-kit') return { from: '', get: (name) => `process.env.${name}` }
  if (p.major('@sveltejs/kit') < 3) return { from: `import { env } from '$env/dynamic/private'`, get: (name) => `env.${name}` }
  return { from: `import { ${variablesOf(p).join(', ')} } from '$app/env/private'`, get: (name) => name }
}
const variablesOf = (p: Project) => [p.variable, ...(p.client === '@libsql/client' ? ['TURSO_AUTH_TOKEN'] : []), 'STUDIO_PASSWORD']

const OPEN: Record<Client, { from: string; make: (url: string, get: (name: string) => string) => string }> = {
  '@neondatabase/serverless': { from: `import { neon } from '@neondatabase/serverless'`, make: (url) => `neon(${url})` },
  '@planetscale/database': { from: `import { Client } from '@planetscale/database'`, make: (url) => `new Client({ url: ${url} })` },
  '@libsql/client': { from: `import { createClient } from '@libsql/client'`, make: (url, get) => `createClient({ url: ${url}, authToken: ${get('TURSO_AUTH_TOKEN')} })` },
  pg: { from: `import pg from 'pg'`, make: (url) => `new pg.Pool({ connectionString: ${url}, max: 3 })` },
  postgres: { from: `import postgres from 'postgres'`, make: (url) => `postgres(${url}, { max: 3 })` },
  mysql2: { from: `import mysql from 'mysql2/promise'`, make: (url) => `mysql.createPool({ uri: ${url}, connectionLimit: 3 })` },
  mariadb: { from: `import mariadb from 'mariadb'`, make: (url) => `mariadb.createPool(${url})` },
  'better-sqlite3': { from: `import Database from 'better-sqlite3'`, make: (url) => `new Database(${url}.replace(/^file:/, ''))` },
  '@prisma/adapter-pg': { from: `import { PrismaPg } from '@prisma/adapter-pg'`, make: (url) => `new PrismaPg({ connectionString: ${url} })` },
}

/** The studio, in a file of its own or, for a framework whose routes stay on the server, in the route. */
function studioFile(p: Project, route?: { entry: string; before?: string }): string {
  const env = envOf(p)
  const sure = p.typescript ? '!' : ''
  const imports = [route ? `import { studio } from 'stroke-studio/${route.entry}'` : `import { createStudio } from 'stroke-studio'`]
  let db: string
  let password = env.get('STUDIO_PASSWORD')
  if (p.d1) {
    // On Workers the database and the password are both in the environment that is bound to it.
    imports.unshift(`import { env } from 'cloudflare:workers'`)
    password = 'env.STUDIO_PASSWORD'
    db = `env.${p.d1}`
  } else {
    const { from, make } = OPEN[p.client ?? 'pg']
    imports.unshift(from)
    if (env.from) imports.unshift(env.from)
    db = make(env.get(p.variable) + sure, env.get)
  }
  return `${imports.join('\n')}

${route ? `${route.before ?? ''}export const { GET, POST } = studio` : 'export const studio = createStudio'}({
  db: ${db},
  password: ${password},
  // People can look and run SELECT. This lets them edit too:
  // write: true,
})
`
}

/** From one file to another, as an import. */
const between = (from: string, to: string) => {
  const path = posix.relative(posix.dirname(from), to).replace(/\.[jt]s$/, '')
  return path.startsWith('.') ? path : `./${path}`
}

/** What to write for this project, with the studio at `mount`, such as `/studio`. */
export function planFor(p: Project, mount: string): Plan {
  const ext = p.typescript ? 'ts' : 'js'
  const at = mount.slice(1)
  const src = p.has('src') ? 'src/' : ''
  const install = [...(p.installed ? [] : ['stroke-studio']), ...(p.client || p.d1 ? [] : ['pg'])]
  const plan = (studio: string, files: [string, (studio: string) => string][], more: Partial<Plan> = {}): Plan => ({
    files: [[studio, studioFile(p)], ...files.map(([path, text]): [string, string] => [path, `${text(between(path, studio))}\n`])],
    env: p.d1 ? '.dev.vars' : '.env',
    install,
    ...more,
  })
  /** The studio and its route in one file. */
  const whole = (path: string, entry: string, before?: string, files: [string, string][] = [], more: Partial<Plan> = {}): Plan => ({ files: [[path, studioFile(p, { entry, before })], ...files], env: p.d1 ? '.dev.vars' : '.env', install, ...more })
  /** A route next to it, where the bundler has to be able to leave the studio out of the page. */
  const route = (entry: string, line = 'export const { GET, POST } = mount(studio)') => (studio: string) => `import { studio as mount } from 'stroke-studio/${entry}'\nimport { studio } from '${studio}'\n\n${line}`
  /** For apps whose routes are code: the lines, and nothing written into it. */
  const byHand = (code: string, where = 'the file where your app is made') => plan(`${src}studio.${ext}`, [], { add: { where, code } })
  const own = `import { studio } from './studio.js'\n`
  const node = (entry = 'node') => `import { studio as mount } from 'stroke-studio/${entry}'\n${own}\n`

  switch (p.framework) {
    case 'next': {
      const app = p.has('src/app') || (p.has('src') && !p.has('app')) ? 'src/' : ''
      return whole(`${app}app/${at}/[[...path]]/route.${ext}`, 'next-js', '', [], { env: '.env.local' })
    }
    case 'svelte-kit': {
      // SvelteKit 3 has only the variables that are listed in this file.
      const list = variablesOf(p).map((name) => `  ${name}: {},\n`).join('')
      const listed = p.major('@sveltejs/kit') < 3 || p.has('src/env.ts') || p.has('src/env.js')
      return whole(`src/routes/${at}/[...path]/+server.${ext}`, 'svelte-kit', '',
        listed ? [] : [[`src/env.${ext}`, `import { defineEnvVars } from '@sveltejs/kit/env'\n\nexport const variables = defineEnvVars({\n${list}})\n`]],
        p.major('@sveltejs/kit') >= 3 && listed ? { add: { where: `defineEnvVars() in src/env.${ext}, unless they are there`, code: list.replace(/^ {2}/gm, '').trimEnd() } } : {})
    }
    case 'astro':
      return whole(`src/pages/${at}/[...path].${ext}`, 'astro', 'export const prerender = false\n')
    case 'nuxt':
      return plan(`server/utils/studio.${ext}`, [
        [`server/routes/${at}/[...path].${ext}`, () => 'export default defineEventHandler((event) => studio.handler(toWebRequest(event), event))'],
        [`server/routes/${at}/index.${ext}`, () => `// The route next to this one doesn't answer ${mount} itself.\nexport { default } from './[...path]'`],
      ])
    case 'solid-start':
      return plan(`src/lib/studio.${ext}`, [
        [`src/routes/${at}/[...path].${ext}`, route('solid-start')],
        [`src/routes/${at}/index.${ext}`, () => `// The route next to this one doesn't answer ${mount} itself.\nexport { GET, POST } from './[...path]'`],
      ])
    case 'tanstack-start': {
      const router = p.read('package.json').includes('"@tanstack/solid-start"') ? '@tanstack/solid-router' : '@tanstack/react-router'
      return plan(`src/lib/studio.${ext}`, [[`src/routes/${at}/$.${ext}`, (studio) => `import { createFileRoute } from '${router}'
import { studio as mount } from 'stroke-studio/tanstack-start'
import { studio } from '${studio}'

export const Route = createFileRoute('${mount}/$')({ server: { handlers: mount(studio) } })`]])
    }
    case 'react-router': {
      const file = `app/routes/${at.replaceAll('/', '.')}.$.${ext}`
      const routes = `app/routes.${ext}`
      return plan(`app/studio.server.${ext}`, [[file, route('react-router', 'const { loader, action } = mount(studio)\nexport { loader, action }')]],
        p.read(routes).includes('flatRoutes') ? {} : { add: { where: routes, code: `route('${at}/*', '${file.slice(4)}'),` } })
    }
    case 'nest':
      return byHand(`${node('express')}app.use('${mount}', mount(studio))`, `src/main.${ext}, before app.listen()`)
    case 'express':
      return byHand(`${node('express')}app.use('${mount}', mount(studio))`)
    case 'koa':
      return byHand(`${node()}const handle = mount(studio)\nrouter.all(['${mount}', '${mount}/{*path}'], async (ctx) => {\n  ctx.respond = false\n  await handle(ctx.req, ctx.res)\n})`)
    case 'fastify':
      return byHand(`import { studio as mount } from 'stroke-studio/fastify'\n${own}\napp.register(mount(studio), { prefix: '${mount}' })`)
    case 'hono':
      return byHand(`import { studio as mount } from 'stroke-studio/hono'\n${own}\napp.all('${mount}/*', mount(studio))`)
    case 'elysia':
      return byHand(`${own}\napp.mount('${mount}', studio.handler)`)
    case 'bun':
      return byHand(`${own}\nBun.serve({\n  routes: { '${mount}': studio.handler, '${mount}/*': studio.handler },\n})`)
    case 'workers':
      return byHand(`${own}\n// In fetch(request, env, ctx), before anything else:\nif (new URL(request.url).pathname.startsWith('${mount}')) return studio.handler(request, env)`, 'your Worker')
    default:
      return byHand(`${node()}createServer(mount(studio)).listen(3000)`, 'your server')
  }
}
