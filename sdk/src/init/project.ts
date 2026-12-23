/** Reads what a project is made of: its framework, its database client, and where things go. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const FRAMEWORKS = {
  next: 'Next.js',
  'svelte-kit': 'SvelteKit',
  nuxt: 'Nuxt',
  astro: 'Astro',
  'solid-start': 'SolidStart',
  'tanstack-start': 'TanStack Start',
  'react-router': 'React Router',
  nest: 'NestJS',
  hono: 'Hono',
  elysia: 'Elysia',
  fastify: 'Fastify',
  express: 'Express',
  koa: 'Koa',
  workers: 'Cloudflare Workers',
  bun: 'Bun',
} as const
export type Framework = keyof typeof FRAMEWORKS

/** The package that gives each away. Those that route by files come first: an app on one may have Express next to it. */
const PACKAGES: [pkg: string, framework: Framework][] = [
  ['next', 'next'], ['@sveltejs/kit', 'svelte-kit'], ['nuxt', 'nuxt'], ['astro', 'astro'], ['@solidjs/start', 'solid-start'],
  ['@tanstack/react-start', 'tanstack-start'], ['@tanstack/solid-start', 'tanstack-start'], ['@react-router/dev', 'react-router'],
  ['@nestjs/core', 'nest'], ['hono', 'hono'], ['elysia', 'elysia'], ['fastify', 'fastify'], ['express', 'express'], ['koa', 'koa'],
]

/** Clients the studio can use, the more particular first: a project on Neon may have `pg` too. */
export const CLIENTS = ['@neondatabase/serverless', '@planetscale/database', '@libsql/client', 'pg', 'postgres', 'mysql2', 'mariadb', 'better-sqlite3', '@prisma/adapter-pg'] as const
export type Client = (typeof CLIENTS)[number]

export interface Project {
  root: string
  framework: Framework | null
  client: Client | null
  /** The name of a D1 database, on Cloudflare. */
  d1: string | null
  /** The variable that has the address of the database. */
  variable: string
  typescript: boolean
  /** The major version of a package, or 0. */
  major: (name: string) => number
  /** `stroke-studio` is a dependency already. */
  installed: boolean
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun'
  /** Names of variables in the env files. Their values are never kept. */
  variables: Set<string>
  has: (path: string) => boolean
  read: (path: string) => string
}

const VARIABLES = ['DATABASE_URL', 'POSTGRES_URL', 'MYSQL_URL', 'TURSO_DATABASE_URL', 'DB_URL']

export function readProject(root: string): Project {
  const has = (path: string) => existsSync(join(root, path))
  const read = (path: string) => (has(path) ? readFileSync(join(root, path), 'utf8') : '')
  if (!has('package.json')) throw new Error('There is no package.json here. Run this in the folder of your app.')
  const pkg = JSON.parse(read('package.json'))
  const deps = { ...pkg.devDependencies, ...pkg.dependencies }
  const variables = new Set(['.env', '.env.local', '.env.development', '.dev.vars'].flatMap((f) => [...read(f).matchAll(/^\s*(?:export\s+)?(\w+)\s*=/gm)].map((m) => m[1]!)))
  const wrangler = read('wrangler.toml') || read('wrangler.jsonc') || read('wrangler.json')
  const d1 = /d1_databases[\s\S]*?binding"?\s*[=:]\s*"(\w+)"/.exec(wrangler)?.[1] ?? null
  return {
    root, has, read, d1, variables,
    // What is installed says more than a range, or than `catalog:`.
    major: (name) => Number(/\d+/.exec(JSON.parse(read(`node_modules/${name}/package.json`) || '{}').version ?? deps[name] ?? '')?.[0] ?? 0),
    framework: PACKAGES.find(([name]) => name in deps)?.[1] ?? (wrangler ? 'workers' : has('bun.lock') || has('bun.lockb') ? 'bun' : null),
    client: CLIENTS.find((name) => name in deps) ?? null,
    variable: VARIABLES.find((name) => variables.has(name)) ?? 'DATABASE_URL',
    typescript: has('tsconfig.json'),
    installed: 'stroke-studio' in deps,
    manager: managerOf(root),
  }
}

/** By its lock file, here or at the top of a workspace. */
function managerOf(root: string): Project['manager'] {
  for (let dir = root; ; dir = join(dir, '..')) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm'
    if (existsSync(join(dir, 'yarn.lock'))) return 'yarn'
    if (existsSync(join(dir, 'bun.lock')) || existsSync(join(dir, 'bun.lockb'))) return 'bun'
    if (existsSync(join(dir, 'package-lock.json')) || dir === join(dir, '..')) return 'npm'
  }
}

/** Whether git keeps this file to itself, or there is no git here. */
export function isPrivate(root: string, path: string): boolean {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })
  try {
    git('rev-parse', '--git-dir')
  } catch {
    return true
  }
  try {
    git('check-ignore', '-q', path)
    return true
  } catch {
    return false
  }
}
