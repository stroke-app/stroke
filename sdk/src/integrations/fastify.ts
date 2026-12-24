import { send, toRequest } from './node.ts'
import type { Mountable } from './shared.ts'

export type FastifyPlugin = (app: any, options: unknown, done: () => void) => void

/**
 * For Fastify, and NestJS on Fastify. Fastify's request goes to `auth`, with
 * what its plugins put there.
 *
 * ```ts
 * app.register(toFastifyPlugin(studio), { prefix: '/studio' })
 * ```
 */
export function toFastifyPlugin(studio: Mountable): FastifyPlugin {
  return (app, _options, done) => {
    const handler = async (req: any, rep: any) => {
      // Fastify has read the body already.
      const r = await studio.handler(await toRequest(req.raw, rep.raw, req.body), req)
      // Not before: until then an error is still Fastify's to answer.
      rep.hijack()
      await send(rep.raw, r).catch(() => rep.raw.destroy())
    }
    app.route({ method: ['GET', 'POST'], url: '/', handler })
    app.route({ method: ['GET', 'POST'], url: '/*', handler })
    done()
  }
}
