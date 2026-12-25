import { made, type Given } from './shared.ts'

type Handle = (request: Request, context: any) => Promise<Response>

/**
 * For Next.js, in `app/studio/[[...path]]/route.ts`:
 *
 * ```ts
 * import { studio } from 'stroke-studio/next-js'
 *
 * export const { GET, POST } = studio({ db, password })
 * ```
 */
export function studio(options?: Given): { GET: Handle; POST: Handle } {
  const { handler } = made(options)
  const handle: Handle = (request, context) => handler(request, context)
  return { GET: handle, POST: handle }
}
/** The same, under the name it had first. */
export const toNextJsHandler: typeof studio = studio
