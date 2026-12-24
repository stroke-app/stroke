import type { Mountable } from './shared.ts'

type Handle = (request: Request, context: any) => Promise<Response>

/**
 * For Next.js, in `app/studio/[[...path]]/route.ts`:
 *
 * ```ts
 * export const { GET, POST } = toNextJsHandler(studio)
 * ```
 */
export function toNextJsHandler(studio: Mountable): { GET: Handle; POST: Handle } {
  const handle: Handle = (request, context) => studio.handler(request, context)
  return { GET: handle, POST: handle }
}
