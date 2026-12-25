import { made, type Given } from './shared.ts'

type Handle = (args: { request: Request }) => Promise<Response>

/**
 * For React Router in framework mode, as a resource route for `studio/*`:
 *
 * ```ts
 * const { loader, action } = studio({ db, password })
 * export { loader, action }
 * ```
 *
 * On two lines, because its compiler refuses `export const { loader }`.
 */
export function studio(options?: Given): { loader: Handle; action: Handle } {
  const { handler } = made(options)
  const handle: Handle = (args) => handler(args.request, args)
  return { loader: handle, action: handle }
}
/** The same, under the name it had first. */
export const toReactRouterHandler: typeof studio = studio
