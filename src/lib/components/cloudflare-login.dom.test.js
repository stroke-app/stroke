import { afterEach, expect, it, vi } from 'vitest'
import { mount, unmount } from 'svelte'
import CloudflareLogin from './CloudflareLogin.svelte'
import { clearProviderLists } from '../provider-list-cache.js'

let component
afterEach(async () => {
  if (component) await unmount(component)
  clearProviderLists('cloudflare:')
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function openPicker(listAccounts) {
  const invoke = vi.spyOn(globalThis.__TAURI_INTERNALS__, 'invoke').mockImplementation(async (cmd, args) => {
    if (cmd === 'cloudflare_oauth_status') return { connected: true }
    if (cmd === 'cloudflare_get_valid_token') return args?.rejectedToken ? 'fresh' : 'old'
    if (cmd === 'cloudflare_list_accounts') return listAccounts(args.apiToken)
    if (cmd === 'cloudflare_list_d1_databases') return []
    return null
  })
  component = mount(CloudflareLogin, { target: document.body })
  return invoke
}

it('recovers from a rejected picker read without opening the browser', async () => {
  const read = vi.fn().mockRejectedValueOnce('Cloudflare authentication failed (401).')
    .mockResolvedValue([{ id: 'a', name: 'Team' }])
  const invoke = openPicker(read)
  await vi.waitFor(() => expect(document.body.textContent).toContain('Connected'))
  expect(read.mock.calls).toEqual([['old'], ['fresh']])
  const lists = invoke.mock.calls.filter(([cmd]) => cmd === 'cloudflare_list_d1_databases')
  expect(lists.map(([, args]) => args.apiToken)).toEqual(['fresh'])
  expect(invoke.mock.calls.some(([cmd]) => cmd === 'cloudflare_start_oauth')).toBe(false)
})

it('offers a working retry for an empty account list without an email', async () => {
  const read = vi.fn().mockRejectedValueOnce('No Cloudflare accounts found for this token.')
    .mockResolvedValue([{ id: 'a', name: 'Team' }])
  openPicker(read)
  await vi.waitFor(() => expect(document.querySelector('[role=alert]')?.textContent).toContain('No accounts available'))
  const retry = [...document.querySelectorAll('button')].find(el => el.textContent.includes('Try again'))
  retry.click()
  await vi.waitFor(() => expect(document.body.textContent).toContain('Connected'))
  expect(read).toHaveBeenCalledTimes(2)
})

it('offers sign-in after a second rejection with no further retries', async () => {
  const read = vi.fn().mockRejectedValue('Cloudflare authentication failed (401).')
  openPicker(read)
  await vi.waitFor(() => expect(document.querySelector('[role=alert]')?.textContent).toContain('Reconnect Cloudflare'))
  expect(read).toHaveBeenCalledTimes(2)
  expect(document.querySelector('button').textContent).toContain('Sign in')
})
