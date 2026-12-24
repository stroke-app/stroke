import { expect, it } from 'vitest'
import { halfShown } from './half-shown.js'

/** @param {number} top @param {number} height */
const box = (top, height) => () => /** @type {DOMRect} */ ({ top, height, bottom: top + height })

it('skips a row that is mostly cut off by its list', () => {
  const list = document.createElement('div'), row = document.createElement('button')
  list.style.overflowY = 'auto'
  list.append(document.createElement('div'))
  list.firstElementChild?.append(row)
  document.body.append(list)
  list.getBoundingClientRect = box(100, 200)
  for (const [top, seen] of [[100, true], [275, true], [285, false], [297, false], [75, false]]) {
    row.getBoundingClientRect = box(Number(top), 40)
    expect(halfShown(row), `row at ${top}`).toBe(seen)
  }
  list.remove()
})
