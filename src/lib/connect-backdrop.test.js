import { describe, it, expect } from 'vitest'
import { PITCH, REACH, bmp, dotFade, firstDot, nearFade } from './connect-backdrop.js'

describe('connect page backdrop', () => {
  it('fades the dots out before the window ends', () => {
    expect(dotFade(0, 0)).toBe(1)
    expect(dotFade(600, 0)).toBe(0)
    expect(dotFade(0, -240)).toBe(0)
    expect(nearFade(0)).toBe(1)
    expect(nearFade(REACH)).toBe(0)
  })

  it('writes a bitmap an image can read, blue first and top row first', async () => {
    const file = bmp(new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]), 1, 2)
    const bytes = new Uint8Array(await file.arrayBuffer())
    expect(String.fromCharCode(bytes[0], bytes[1])).toBe('BM')
    expect(new DataView(bytes.buffer).getInt32(22, true)).toBe(-2)
    expect([...bytes.slice(54)]).toEqual([3, 2, 1, 255, 6, 5, 4, 255])
  })

  it('keeps one column of dots on the centre of the card', () => {
    for (const centre of [640, 480.5]) {
      const first = firstDot(0, centre)
      expect(first).toBeGreaterThanOrEqual(0)
      expect(first).toBeLessThan(PITCH)
      expect((centre - first) % PITCH).toBeCloseTo(0)
    }
  })
})
