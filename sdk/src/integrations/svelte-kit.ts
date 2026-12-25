import { toEventHandlers, type EventHandlers, type Given } from './shared.ts'

/**
 * For SvelteKit, in `src/routes/studio/[...path]/+server.ts`:
 *
 * ```ts
 * import { studio } from 'stroke-studio/svelte-kit'
 *
 * export const { GET, POST } = studio({ db, password })
 * ```
 */
export const studio: (options?: Given) => EventHandlers = toEventHandlers
/** The same, under the name it had first. */
export const toSvelteKitHandler: typeof studio = studio
