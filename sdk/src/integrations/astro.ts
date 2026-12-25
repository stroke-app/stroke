import { toEventHandlers, type EventHandlers, type Given } from './shared.ts'

/**
 * For Astro, in `src/pages/studio/[...path].ts`:
 *
 * ```ts
 * import { studio } from 'stroke-studio/astro'
 *
 * export const prerender = false
 * export const { GET, POST } = studio({ db, password })
 * ```
 */
export const studio: (options?: Given) => EventHandlers = toEventHandlers
/** The same, under the name it had first. */
export const toAstroHandler: typeof studio = studio
