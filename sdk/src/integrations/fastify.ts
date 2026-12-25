import { send, toRequest } from './node.ts'
import { made, type Given } from './shared.ts'

export type FastifyPlugin = (app: any, options: unknown, done: () => void) => void

/**
 * For Fastify, and NestJS on Fastify. Fastify's request goes to `auth`, with
 * what its plugins put there.
 *
 * ```ts
 * import { studio } from 'stroke-studio/fastify'
 *
 * app.register(studio({ db, password }), { prefix: '/studio' })
 * ```
 */
export function studio(options?: Given): FastifyPlugin {
  const { handler: answer } = made(options)
  return (app, _options, done) => {
    const handler = async (req: any, rep: any) => {
      // Fastify has read the body already.
      const r = await answer(await toRequest(req.raw, rep.raw, req.body), req)
      // Not before: until then an error is still Fastify's to answer.
      rep.hijack()
      await send(rep.raw, r).catch(() => rep.raw.destroy())
    }
    app.route({ method: ['GET', 'POST'], url: '/', handler })
    app.route({ method: ['GET', 'POST'], url: '/*', handler })
    done()
  }
}
/** The same, under the name it had first. */
export const toFastifyPlugin: typeof studio = studio
