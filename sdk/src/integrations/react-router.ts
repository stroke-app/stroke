import type { Mountable } from './shared.ts'

type Handle = (args: { request: Request }) => Promise<Response>

/**
 * For React Router in framework mode, as a resource route for `studio/*`:
 *
 * ```ts
 * const { loader, action } = toReactRouterHandler(studio)
 * export { loader, action }
 * ```
 *
 * On two lines, because its compiler refuses `export const { loader }`.
 */
export function toReactRouterHandler(studio: Mountable): { loader: Handle; action: Handle } {
  const handle: Handle = (args) => studio.handler(args.request, args)
  return { loader: handle, action: handle }
}
