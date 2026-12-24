import { afterEach, expect, it, vi } from 'vitest'
import { flushSync, mount, tick, unmount } from 'svelte'
import ProviderDatabases from './ProviderDatabases.svelte'

afterEach(() => { vi.restoreAllMocks(); document.body.replaceChildren() })

const props = {
  provider: 'neon', providerName: 'Neon', rows: [{ value: 'a', label: 'one' }, { value: 'b', label: 'two' }],
  onpick: () => {}, onrefresh: () => {}, onsignout: () => {},
}

it('puts the cursor on the first row', async () => {
  const page = mount(ProviderDatabases, { target: document.body, props })
  flushSync()
  await tick()
  await vi.waitFor(() => expect(document.activeElement?.textContent).toContain('one'))
  await unmount(page)
})

// A connect that works closes the page in the same moment the list is idle again.
it('leaves the list alone when the page closes before the cursor lands', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const live = $state({ ...props, busy: true, selected: 'a' })
  const page = mount(ProviderDatabases, { target: document.body, props: live })
  flushSync()
  live.busy = false
  flushSync()
  void unmount(page)
  live.selected = ''
  live.rows = []
  await tick()
  await new Promise((r) => setTimeout(r, 20))
  expect(warn.mock.calls.map(([m]) => String(m)).filter((m) => m.includes('derived_inert'))).toEqual([])
})
