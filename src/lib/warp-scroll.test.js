import { describe, it, expect } from 'vitest'
import {
  createWarpController,
  formatLandmarkValue,
  lookupLandmark,
  pickLandmarkColumn,
  sampleResidentLandmarks,
  WARP_SETTLE_MS,
} from './warp-scroll.js'

describe('createWarpController', () => {
  it('stays inactive below WARP_MIN_ROWS even at high velocity', () => {
    const warp = createWarpController()
    warp.sample(0, 100, 500)
    const s = warp.sample(400, 116, 500)
    expect(s.active).toBe(false)
    expect(s.suppressFetch).toBe(false)
  })

  it('engages Warp Mode on high velocity and fires a single settled edge when calm', () => {
    const warp = createWarpController()
    warp.sample(0, 100, 500_000)
    // Jump 200 rows in 16ms (~12,500 rows/sec) -> enters Warp Mode.
    const fast = warp.sample(200, 116, 500_000)
    expect(fast.active).toBe(true)
    expect(fast.suppressFetch).toBe(true)
    expect(fast.justSettled).toBe(false)

    // Still moving fast -> stays suppressed.
    const faster = warp.sample(400, 132, 500_000)
    expect(faster.suppressFetch).toBe(true)

    // Slow down to 0 delta -> begins settle countdown, does not settle on first frame.
    let s = warp.sample(400, 148, 500_000)
    for (let t = 164; t <= 400; t += 16) {
      s = warp.sample(400, t, 500_000)
      if (s.justSettled) break
    }
    expect(s.justSettled).toBe(true)
    expect(s.active).toBe(false)
    expect(s.suppressFetch).toBe(false)

    // Subsequent frame does NOT re-emit justSettled.
    const after = warp.sample(400, 420 + WARP_SETTLE_MS, 500_000)
    expect(after.justSettled).toBe(false)
  })

  it('suppresses fetches while scrubbing and settles immediately on release', () => {
    const warp = createWarpController()
    const drag = warp.setScrubbing(true, 100)
    expect(drag.active).toBe(true)
    expect(drag.scrubbing).toBe(true)
    expect(drag.suppressFetch).toBe(true)

    const drop = warp.setScrubbing(false, 200)
    expect(drop.active).toBe(false)
    expect(drop.scrubbing).toBe(false)
    expect(drop.justSettled).toBe(true)
  })

  it('engages Warp Mode on frame 1 after idle when jumping far via native scrollbar', () => {
    const warp = createWarpController()
    warp.sample(0, 100, 500_000)
    warp.stop() // idle pause resets timer but retains lastRow=0
    const frame1 = warp.sample(50_000, 5000, 500_000)
    expect(frame1.active).toBe(true)
    expect(frame1.suppressFetch).toBe(true)
  })
})

describe('landmarks & lookupLandmark', () => {
  it('formats ISO timestamps concisely without fractional noise', () => {
    expect(formatLandmarkValue('2026-09-14T18:22:01.482910Z')).toBe('2026-09-14 18:22:01')
    expect(formatLandmarkValue(null)).toBe('')
  })

  it('prefers exact resident row value over sparse landmarks', () => {
    const rows = new Array(10_000)
    rows[5_000] = [5001, 'exact-hit']
    const res = lookupLandmark({
      targetRow: 5_000,
      totalRows: 10_000,
      landmarks: [
        { fraction: 0, value: '1' },
        { fraction: 1, value: '10000' },
      ],
      rows,
      colIdx: 1,
      colName: 'slug',
    })
    expect(res.primary).toBe('slug: exact-hit')
    expect(res.pct).toBe(50)
  })

  it('interpolates sparse MIN/MAX numeric and date landmarks cleanly', () => {
    const num = lookupLandmark({
      targetRow: 500_000,
      totalRows: 1_000_001,
      landmarks: [
        { fraction: 0, value: '0' },
        { fraction: 1, value: '1000000' },
      ],
      colName: 'id',
    })
    expect(num.primary).toBe('id: 500,000')
    expect(num.pct).toBe(50)

    const dt = lookupLandmark({
      targetRow: 500,
      totalRows: 1001,
      landmarks: [
        { fraction: 0, value: '2026-01-01 00:00:00Z' },
        { fraction: 1, value: '2026-01-03 00:00:00Z' },
      ],
      colName: 'created_at',
    })
    expect(dt.primary).toContain('2026-01-02')
  })

  it('samples resident landmarks evenly and picks sort > PK > first column', () => {
    const rows = Array.from({ length: 200 }, (_, i) => [i + 1, `u${i}`])
    const lm = sampleResidentLandmarks(rows, 0, 10)
    expect(lm.length).toBeGreaterThanOrEqual(9)
    expect(lm[0].value).toBe('1')
    expect(lm[lm.length - 1].value).toBe('200')

    const cols = [{ name: 'a' }, { name: 'id' }, { name: 'created_at' }]
    expect(pickLandmarkColumn({ sortColumn: 'created_at', primaryKey: ['id'], columns: cols })).toEqual({ colName: 'created_at', colIdx: 2 })
    expect(pickLandmarkColumn({ sortColumn: null, primaryKey: ['id'], columns: cols })).toEqual({ colName: 'id', colIdx: 1 })
    expect(pickLandmarkColumn({ sortColumn: null, primaryKey: [], columns: cols })).toEqual({ colName: 'a', colIdx: 0 })
  })
})
