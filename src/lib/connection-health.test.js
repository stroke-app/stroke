import { afterEach, expect, it, vi } from 'vitest'
import { connectionHealth } from './connection-health.js'

afterEach(() => vi.useRealTimers())

function setup(extra = {}) {
  vi.useFakeTimers()
  const options = {
    ping: vi.fn(async () => 'verified'),
    current: () => true,
    hidden: () => false,
    lost: () => false,
    latency: vi.fn(),
    failed: vi.fn(),
    ...extra,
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
  await vi.advanceTimersByTimeAsync(5000)
  expect(options.ping).toHaveBeenCalledTimes(1)
  expect(options.latency).toHaveBeenCalledExactlyOnceWith(null)
  gate.resolve('verified')
  await wake
  expect(options.latency).toHaveBeenLastCalledWith(5000)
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

it('never reports recovery or synthetic latency on skipped or unsupported checks', async () => {
  const { monitor, options } = setup()
  options.lost = () => true
  options.ping.mockResolvedValueOnce('skipped')
  await monitor.check()
  expect(options.latency).not.toHaveBeenCalled()
  expect(options.failed).not.toHaveBeenCalled()

  options.ping.mockResolvedValueOnce('unsupported')
  await monitor.check()
  expect(options.latency).not.toHaveBeenCalled()

  options.ping.mockResolvedValueOnce('verified')
  await monitor.check()
  expect(options.latency).toHaveBeenCalledTimes(1)
  monitor.dispose()
})

it('expires a stalled probe, ignores its late reply, and allows subsequent checks', async () => {
  const { monitor, options } = setup({ timeoutMs: 8000 })
  const hung = Promise.withResolvers()
  options.ping.mockReturnValueOnce(hung.promise)
  const first = monitor.check()
  // While still under timeout, duplicate wake/manual checks coalesce onto the in-flight probe.
  await vi.advanceTimersByTimeAsync(3000)
  expect(options.latency).toHaveBeenCalledExactlyOnceWith(null)
  expect(monitor.check()).toBe(first)
  expect(options.ping).toHaveBeenCalledTimes(1)

  // Once the expiry fires, it marks failed and releases pending so a new check can run.
  await vi.advanceTimersByTimeAsync(5000)
  expect(options.failed).toHaveBeenCalledTimes(1)
  options.ping.mockResolvedValueOnce('verified')
  const second = monitor.check()
  expect(second).not.toBe(first)
  await second
  expect(options.ping).toHaveBeenCalledTimes(2)
  expect(options.latency).toHaveBeenCalledTimes(2)

  // Late resolution of the original wedged probe is ignored.
  hung.resolve('verified')
  await first
  expect(options.latency).toHaveBeenCalledTimes(2)
  monitor.dispose()
  expect(vi.getTimerCount()).toBe(0)
})
