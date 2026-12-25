/**
 * For Express, Connect and NestJS:
 *
 * ```ts
 * import { studio } from 'stroke-studio/express'
 *
 * app.use('/studio', studio({ db, password }))
 * ```
 *
 * @module
 */
export { studio, type NodeHandler } from './node.ts'
