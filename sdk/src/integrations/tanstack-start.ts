import { toEventHandlers, type EventHandlers, type Mountable } from './shared.ts'

/**
 * For TanStack Start, in `src/routes/studio.$.ts`:
 *
 * ```ts
 * export const Route = createFileRoute('/studio/$')({ server: { handlers: toTanStackStartHandler(studio) } })
 * ```
 */
export const toTanStackStartHandler: (studio: Mountable) => EventHandlers = toEventHandlers
