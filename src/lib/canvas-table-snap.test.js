import { describe, expect, it } from 'vitest'
import { isWholeDevPx, snapToDevicePx } from './canvas-table.js'

describe('snapToDevicePx', () => {
  it('is the identity at integer DPR', () => {
    for (const dpr of [1, 2]) for (const v of [0, 1, 37, 12345]) expect(snapToDevicePx(v, dpr)).toBe(v)
  })

  it('makes every frame-to-frame move a whole number of device px at fractional DPR', () => {
    for (const dpr of [1.25, 1.5, 1.75, 2.25]) {
      let prev = snapToDevicePx(0, dpr)
      let wholeBefore = 0
      let wholeAfter = 0
      for (let px = 1; px <= 2000; px += 3) {
        const raw = px - (px - 3)
        if (isWholeDevPx(raw * dpr)) wholeBefore++
        const cur = snapToDevicePx(px, dpr)
        if (isWholeDevPx((cur - prev) * dpr)) wholeAfter++
        expect(Math.abs(cur - px)).toBeLessThan(1)
        prev = cur
      }
      expect(wholeAfter).toBe(667)
      if (dpr === 1.25) expect(wholeBefore).toBe(0)
    }
  })
})

describe('isWholeDevPx', () => {
  it('tolerates float error but rejects real fractions', () => {
    expect(isWholeDevPx(0.8 * 1.25)).toBe(true)
    expect(isWholeDevPx(3 * 1.25)).toBe(false)
    expect(isWholeDevPx(40)).toBe(true)
  })
})
