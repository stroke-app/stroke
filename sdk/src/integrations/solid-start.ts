import { toEventHandlers, type EventHandlers, type Mountable } from './shared.ts'

/**
 * For SolidStart, in `src/routes/studio/[...path].ts`:
 *
 * ```ts
 * export const { GET, POST } = toSolidStartHandler(studio)
 * ```
 *
 * That route doesn't answer `/studio` itself, so next to it goes an `index.ts`
 * with `export { GET, POST } from './[...path]'`.
 */
export const toSolidStartHandler: (studio: Mountable) => EventHandlers = toEventHandlers
