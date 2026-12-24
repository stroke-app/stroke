import { toEventHandlers, type EventHandlers, type Mountable } from './shared.ts'

/**
 * For Astro, in `src/pages/studio/[...path].ts`:
 *
 * ```ts
 * export const prerender = false
 * export const { GET, POST } = toAstroHandler(studio)
 * ```
 */
export const toAstroHandler: (studio: Mountable) => EventHandlers = toEventHandlers
