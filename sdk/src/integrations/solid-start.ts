import { toEventHandlers, type EventHandlers, type Given } from './shared.ts'

/**
 * For SolidStart, in `src/routes/studio/[...path].ts`:
 *
 * ```ts
 * import { studio } from 'stroke-studio/solid-start'
 *
 * export const { GET, POST } = studio({ db, password })
 * ```
 *
 * That route doesn't answer `/studio` itself, so next to it goes an `index.ts`
 * with `export { GET, POST } from './[...path]'`.
 */
export const studio: (options?: Given) => EventHandlers = toEventHandlers
/** The same, under the name it had first. */
export const toSolidStartHandler: typeof studio = studio
