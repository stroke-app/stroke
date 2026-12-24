import { toEventHandlers, type EventHandlers, type Mountable } from './shared.ts'

/**
 * For SvelteKit, in `src/routes/studio/[...path]/+server.ts`:
 *
 * ```ts
 * export const { GET, POST } = toSvelteKitHandler(studio)
 * ```
 */
export const toSvelteKitHandler: (studio: Mountable) => EventHandlers = toEventHandlers
