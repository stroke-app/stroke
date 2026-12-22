import { describe, it, expect } from 'vitest'
import { RUN, SPREAD, STILL, clock, edgePoint, puffs, settled } from './smoke.js'

describe('smoke round a selected card', () => {
  it('starts with none and has filled in by the still frame', () => {
    expect(puffs(0, 150, 80).length).toBeLessThan(3)
    expect(puffs(STILL, 150, 80).length).toBeGreaterThan(40)
  })

  it('is the same picture for the same time', () => {
    expect(puffs(STILL, 150, 80)).toEqual(puffs(STILL, 150, 80))
  })

  it('has faded out by the time it reaches the edge of its canvas', () => {
    for (let t = 0; t < 12; t += 0.1) {
      for (const p of puffs(t, 150, 80)) {
        const out = Math.max(-p.x, p.x - 150, -p.y, p.y - 80) + p.r * 0.6
        if (out > SPREAD) expect(p.a).toBeLessThan(0.12)
      }
    }
  })

  it('runs in real time, slows down without a jump, and stops', () => {
    expect(clock(3)).toBe(3)
    expect(clock(RUN + 0.01) - clock(RUN)).toBeCloseTo(0.01, 3)
    expect(clock(100)).toBe(clock(200))
    expect(settled(RUN)).toBe(false)
    expect(settled(100)).toBe(true)
  })

  it('walks the whole border', () => {
    expect(edgePoint(0, 100, 50)).toMatchObject({ x: 0, y: 0, ny: -1 })
    expect(edgePoint(0.5, 100, 50)).toMatchObject({ x: 100, y: 50, ny: 1 })
    expect(edgePoint(0.99, 100, 50)).toMatchObject({ x: 0, nx: -1 })
  })
})
