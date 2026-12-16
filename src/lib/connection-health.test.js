import { afterEach, expect, it, vi } from 'vitest'
import { connectionHealth } from './connection-health.js'

afterEach(() => vi.useRealTimers())

function setup() {
  vi.useFakeTimers()
  const options = {
    ping: vi.fn(async () => {}),
    current: () => true,
    hidden: () => false,
    lost: () => false,
    latency: vi.fn(),
    failed: vi.fn(),
  }
  const monitor = connectionHealth({
    ...options,
    current: () => options.current(),
    hidden: () => options.hidden(),
    lost: () => options.lost(),
  })
  return { monitor, options }
}

it('shares an active heartbeat across wake and manual probes and waits after completion', async () => {
  const { monitor, options } = setup()
  const gate = Promise.withResolvers()
  options.ping.mockReturnValueOnce(gate.promise)
  await vi.advanceTimersByTimeAsync(2500)
  const wake = monitor.check()
  expect(monitor.check()).toBe(wake)
  await vi.advanceTimersByTimeAsync(31000)
  expect(options.ping).toHaveBeenCalledTimes(1)
  expect(options.latency).toHaveBeenCalledExactlyOnceWith(null)
  gate.resolve()
  await wake
  expect(options.latency).toHaveBeenLastCalledWith(31000)
  await vi.advanceTimersByTimeAsync(30000)
  expect(options.ping).toHaveBeenCalledTimes(2)
  monitor.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

it('ignores stale latency timers and failures after switching databases', async () => {
  const { monitor, options } = setup()
  const gate = Promise.withResolvers()
  options.ping.mockReturnValueOnce(gate.promise)
  const pending = monitor.check()
  await vi.advanceTimersByTimeAsync(1)
  options.current = () => false
  await vi.advanceTimersByTimeAsync(3000)
  gate.reject(new Error('old pool'))
  await pending
  expect(options.failed).not.toHaveBeenCalled()
  expect(options.latency).not.toHaveBeenCalled()
  monitor.dispose()
})

it('discards a late success from a replaced pool without cancelling its new heartbeat', async () => {
  const { monitor, options } = setup()
  const gate = Promise.withResolvers()
  options.ping.mockReturnValueOnce(gate.promise)
  const pending = monitor.check()
  await vi.advanceTimersByTimeAsync(1)
  monitor.reset()
  gate.resolve()
  await pending
  expect(options.latency).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2500)
  expect(options.latency).toHaveBeenCalledTimes(1)
  monitor.dispose()
})

it('skips hidden startup and uses the shorter interval after failure', async () => {
  const { monitor, options } = setup()
  options.hidden = () => true
  await vi.advanceTimersByTimeAsync(32500)
  expect(options.ping).not.toHaveBeenCalled()
  options.hidden = () => false
  options.lost = () => true
  options.ping.mockRejectedValueOnce(new Error('offline'))
  await monitor.check()
  expect(options.failed).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(6000)
  expect(options.ping).toHaveBeenCalledTimes(2)
  monitor.dispose()
})
