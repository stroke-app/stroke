import { expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { cfRead, cfSessionEnded } from './cloudflare.js'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
const denied = new Error('Cloudflare authentication failed (401).')

it('distinguishes expiry from empty accounts, missing permissions and timeouts', () => {
  for (const msg of ['No Cloudflare accounts found for this token.', 'Token lacks D1:Read permission for this account.', 'Timed out reading your Cloudflare session']) {
    expect(cfSessionEnded(msg)).toBe(false)
  }
  expect(cfSessionEnded('Cloudflare session expired.')).toBe(true)
  expect(cfSessionEnded(denied)).toBe(true)
})

it('renews once on a rejected picker read and propagates a second rejection', async () => {
  invoke.mockResolvedValue('renewed')
  const read = vi.fn().mockRejectedValueOnce(denied).mockResolvedValue(['account'])
  await expect(cfRead('old', read)).resolves.toEqual(['account'])
  expect(invoke).toHaveBeenCalledWith('cloudflare_get_valid_token', { rejectedToken: 'old' })
  expect(read.mock.calls).toEqual([['old'], ['renewed']])
  const failed = vi.fn().mockRejectedValue(denied)
  await expect(cfRead('old', failed)).rejects.toBe(denied)
  expect(failed).toHaveBeenCalledTimes(2)
})

it('never renews on a network failure or permission error', async () => {
  invoke.mockClear()
  for (const error of ['timeout', 'Cloudflare denied access to the account list.']) {
    await expect(cfRead('ok', async () => { throw error })).rejects.toBe(error)
  }
  expect(invoke).not.toHaveBeenCalled()
})
