import { afterEach, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'

const agents = [
  { id: 'claude', name: 'Claude Code', status: 'ready', models: [{ id: 'opus', label: 'Opus', note: 'most capable' }, { id: 'sonnet', label: 'Sonnet', note: 'balanced' }] },
  { id: 'gemini', name: 'Gemini CLI', status: 'missing', models: [], setup: { command: 'npm i -g gemini' } },
]
vi.mock('$lib/api.js', async (real) => ({ ...(await real()), agentList: async () => agents }))

let app
afterEach(() => {
  if (app) unmount(app)
  app = null
  document.body.replaceChildren()
})

const options = () => [...document.querySelectorAll('[role=option]')]
const names = () => options().map((o) => o.querySelector('span').textContent)

it('is one list: a mark, a name and a word on every row, no headings', async () => {
  localStorage.setItem('stroke:ai-profiles', JSON.stringify([
    { id: 'a', name: 'deepseek-chat', provider: 'openrouter', model: 'deepseek/deepseek-chat', apiKey: '', baseUrl: '' },
  ]))
  localStorage.setItem('stroke:ai-active-profile', 'a')
  const { default: AiModelPicker } = await import('./AiModelPicker.svelte')
  app = mount(AiModelPicker, { target: document.body })
  flushSync()
  document.querySelector('button').click()
  await vi.waitFor(() => expect(names()).toContain('Sonnet'))
  expect(options().every((o) => o.querySelector('svg'))).toBe(true)
  const list = document.querySelector('[role=listbox]')
  expect(list.textContent).toContain('deepseek-chat')
  expect(list.textContent).toContain('OpenRouter')
  expect(list.textContent).not.toContain('Claude Code')
  expect(list.lastElementChild.textContent).toContain('Copy install command')

  // A starred model moves to the top, and shows once.
  document.querySelector('[aria-label="Star Opus"]').click()
  flushSync()
  expect(names()[0]).toBe('Opus')
  expect(names().filter((n) => n === 'Opus')).toHaveLength(1)

  const field = document.querySelector('input')
  field.value = 'claude'
  field.dispatchEvent(new Event('input', { bubbles: true }))
  flushSync()
  expect(names()).toEqual(['Opus', 'Sonnet'])
})
