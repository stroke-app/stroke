import { made, type Given } from './shared.ts'

/**
 * For Hono. Its context goes to `auth` and `db`, with what your middleware put there:
 *
 * ```ts
 * import { studio } from 'stroke-studio/hono'
 *
 * app.all('/studio/*', studio({ db, password }))
 * ```
 */
export function studio(options?: Given): (c: any) => Promise<Response> {
  const { handler } = made(options)
  return (c) => handler(c.req.raw, c)
}
