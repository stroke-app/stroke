import { toEventHandlers, type EventHandlers, type Given } from './shared.ts'

/**
 * For TanStack Start, in `src/routes/studio.$.ts`:
 *
 * ```ts
 * import { studio } from 'stroke-studio/tanstack-start'
 *
 * export const Route = createFileRoute('/studio/$')({ server: { handlers: studio({ db, password }) } })
 * ```
 */
export const studio: (options?: Given) => EventHandlers = toEventHandlers
/** The same, under the name it had first. */
export const toTanStackStartHandler: typeof studio = studio
