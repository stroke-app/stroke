/**
 * A database studio on a route of your own backend. `createStudio` makes one,
 * `createReference` makes pages that explain the database, and the entries next
 * to this one (`stroke-studio/next-js`, `stroke-studio/node` and so on) fit
 * their handler to a framework.
 *
 * @module
 */
export { createReference, createStudio, type Studio, type StudioApi } from './studio.ts'
export type { Caller, CoreApi } from './api.ts'
export { StudioError } from './error.ts'
export { VERSION } from './version.ts'
export type { Handler } from './handler.ts'
export type { AuthResult, QueryEvent, ReferenceOptions, StudioOptions } from './options.ts'
export type { Asker, Endpoint, EndpointCall, HookCall, HookResult, StudioPlugin } from './plugins.ts'
export type { Person } from './access.ts'
export type { Driver, Mode, Raw, RunOptions, Step } from './drivers/types.ts'
export type { Look, Paint, ThemeName } from './look.ts'
export type * from './protocol.ts'
