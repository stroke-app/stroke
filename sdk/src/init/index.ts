#!/usr/bin/env node
/** `npx stroke-studio init`: adds a studio to the app in this folder. It writes new files and changes none, but for a password at the end of the env file. */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { planFor, type Plan } from './files.ts'
import { FRAMEWORKS, isPrivate, readProject, type Framework, type Project } from './project.ts'

const HELP = `Adds a database studio to the app in this folder.

  npx stroke-studio init [options]

  --path /studio      Where it goes in your app
  --framework <name>  ${Object.keys(FRAMEWORKS).join(', ')}
  --dry               Show what it would do, and write nothing
  --no-install        Leave the packages to me
  --cwd <folder>      The folder of the app
`

export interface Options { path?: string; framework?: string; dry?: boolean; install?: boolean; cwd?: string }

const ADD: Record<Project['manager'], string[]> = { npm: ['install'], pnpm: ['add'], yarn: ['add'], bun: ['add'] }

export function init(o: Options, say: (line: string) => void): Plan {
  const mount = `/${(o.path ?? '/studio').replace(/^\/+|\/+$/g, '')}`
  if (!/^(\/[\w-]+)+$/.test(mount)) throw new Error(`${o.path} can't be a path here. Use letters, digits, - and _, as in /admin/studio.`)
  if (o.framework && !(o.framework in FRAMEWORKS)) throw new Error(`I don't know ${o.framework}. It can be ${Object.keys(FRAMEWORKS).join(', ')}.`)
  const root = resolve(o.cwd ?? '.')
  const project = readProject(root)
  if (o.framework) project.framework = o.framework as Framework
  const plan = planFor(project, mount)
  const { framework, client, d1, variable, variables, manager } = project
  say(`${framework ? FRAMEWORKS[framework] : 'No framework I know, so for node:http'}, with ${d1 ? `the D1 database ${d1}` : (client ?? 'pg, since there is no database client yet')}.\n`)

  for (const [path, text] of plan.files) {
    const there = existsSync(join(root, path))
    say(`  ${there ? 'kept    ' : o.dry ? 'would write' : 'wrote   '} ${path}${there ? ' (it was there already)' : ''}`)
    if (there || o.dry) continue
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }

  const todo: string[] = []
  if (!variables.has('STUDIO_PASSWORD')) {
    const file = join(root, plan.env)
    if (o.dry) say(`  would add a password to ${plan.env}`)
    // A password must not end up in a commit.
    else if (isPrivate(root, plan.env)) {
      const before = existsSync(file) ? readFileSync(file, 'utf8') : ''
      appendFileSync(file, `${before && !before.endsWith('\n') ? '\n' : ''}STUDIO_PASSWORD=${randomBytes(15).toString('base64url')}\n`)
      say(`  wrote    STUDIO_PASSWORD to ${plan.env}`)
    } else todo.push(`Git would commit ${plan.env}, so I wrote no password to it. Set STUDIO_PASSWORD yourself, with at least 8 characters.`)
  }
  if (!d1 && !variables.has(variable)) todo.push(`Set ${variable} to the address of your database.`)

  if (plan.install.length) {
    const command = [manager, ...ADD[manager], ...plan.install]
    if (o.dry || o.install === false) todo.push(`Install what is missing: ${command.join(' ')}`)
    else {
      say(`\n${command.join(' ')}`)
      const { status } = spawnSync(command[0]!, command.slice(1), { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
      if (status !== 0) todo.push(`The install didn't work. Try it again: ${command.join(' ')}`)
    }
  }
  if (plan.add) todo.push(`Add this to ${plan.add.where}:\n\n${plan.add.code.replace(/^(?=.)/gm, '     ')}\n`)
  todo.push(`Start your app and open ${mount}. The password is STUDIO_PASSWORD${plan.env ? ` in ${plan.env}` : ''}. Set it on your server too.`)
  say(`\nLeft to do:\n${todo.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`)
  return plan
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true, allowNegative: true,
    options: { path: { type: 'string' }, framework: { type: 'string' }, cwd: { type: 'string' }, dry: { type: 'boolean' }, install: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  })
  if (values.help || positionals.length !== 1 || positionals[0] !== 'init') {
    console.log(HELP)
    process.exitCode = values.help || !positionals.length ? 0 : 1
    return
  }
  init(values, console.log)
}

// Run as a command, which may be through a link in node_modules/.bin.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main()
  } catch (e) {
    console.error((e as Error).message)
    process.exitCode = 1
  }
}
