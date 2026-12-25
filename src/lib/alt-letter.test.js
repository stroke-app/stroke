import { expect, test } from 'vitest'
import { altLetter } from './alt-letter.js'

const key = (o) => ({ key: '', code: '', altKey: true, ctrlKey: false, metaKey: false, ...o })

test('reads the letter of an Alt chord on every keyboard', () => {
  expect(altLetter(key({ key: 'j', code: 'KeyJ' }))).toBe('j')
  // Option on a Mac: another character, and a dead key.
  expect(altLetter(key({ key: '∆', code: 'KeyJ' }))).toBe('j')
  expect(altLetter(key({ key: 'Dead', code: 'KeyE' }))).toBe('e')
  // The letter that was typed counts, not where it sits.
  expect(altLetter(key({ key: 'f', code: 'KeyY' }))).toBe('f')
  expect(altLetter(key({ key: 'j', ctrlKey: true }))).toBe('')
  expect(altLetter(key({ key: 'Enter', code: 'Enter' }))).toBe('')
  expect(altLetter({ ...key({ key: 'j' }), altKey: false })).toBe('')
})
