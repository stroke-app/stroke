import type { StudioOptions } from '../options.ts'
import { createStudio, type Studio } from '../studio.ts'

/** A studio or a reference that is made already. */
export type Mountable = Pick<Studio, 'handler'>
/** What every `studio()` takes: options, a studio or reference made elsewhere, or nothing, for `DATABASE_URL` and `STUDIO_PASSWORD`. */
export type Given<Context = any> = StudioOptions<Context> | Mountable

export const made = (given: Given = {}): Mountable => (typeof (given as Mountable).handler === 'function' ? (given as Mountable) : createStudio(given as StudioOptions))

/** For frameworks whose routes get one event with the web `Request` on it. The event goes to `auth`, with the session the app put there. */
export interface EventHandlers {
  GET: (event: { request: Request }) => Promise<Response>
  POST: (event: { request: Request }) => Promise<Response>
}
export function toEventHandlers(given?: Given): EventHandlers {
  const { handler } = made(given)
  const handle = (event: { request: Request }) => handler(event.request, event)
  return { GET: handle, POST: handle }
}
