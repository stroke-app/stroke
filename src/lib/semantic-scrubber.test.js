import { describe, it, expect } from 'vitest'
import {
  buildScrubberBuckets,
  MARK_BOUNDARY,
  MARK_DIRTY,
  MARK_LOADED,
  MARK_SEARCH,
  MARK_SELECTED,
  SCRUBBER_BUCKETS,
  scrubberYToRow,
} from './semantic-scrubber.js'

describe('semantic-scrubber buckets', () => {
  it('marks dirty edits, selected rows, search hits, loaded spans, and date boundaries', () => {
    const rows = new Array(1000)
    rows[100] = ['alpha', 'match-me']
    rows[900] = ['omega', 'other']
    const { buckets, hasMarks } = buildScrubberBuckets({
      totalRows: 1000,
      editedRowSet: new Set([0]),
      selectedRows: new Set([500]),
      rows,
      searchMatcher: /match-me/gi,
      landmarks: [
        { fraction: 0.0, value: '2026-01-01 00:00:00' },
        { fraction: 0.5, value: '2026-01-01 18:00:00' },
        { fraction: 0.75, value: '2026-01-02 09:00:00' },
      ],
      windowed: true,
    })

    expect(hasMarks).toBe(true)
    expect(buckets.length).toBe(SCRUBBER_BUCKETS)
    expect(buckets[0] & MARK_DIRTY).toBe(MARK_DIRTY)
    const midBucket = Math.floor((500 / 999) * 255)
    expect(buckets[midBucket] & MARK_SELECTED).toBe(MARK_SELECTED)
    const hitBucket = Math.floor((100 / 999) * 255)
    expect(buckets[hitBucket] & MARK_SEARCH).toBe(MARK_SEARCH)
    expect(buckets[hitBucket] & MARK_LOADED).toBe(MARK_LOADED)
    const boundaryBucket = Math.round(0.75 * 255)
    expect(buckets[boundaryBucket] & MARK_BOUNDARY).toBe(MARK_BOUNDARY)
  })

  it('reuses a caller-supplied Uint8Array without allocating a new buffer', () => {
    const buf = new Uint8Array(SCRUBBER_BUCKETS)
    const res = buildScrubberBuckets({ totalRows: 100, editedRowSet: new Set([10]), out: buf })
    expect(res.buckets).toBe(buf)
    expect(res.hasMarks).toBe(true)
  })

  it('maps scrubber pointer Y coordinates smoothly to [0, totalRows - 1]', () => {
    expect(scrubberYToRow(30, 30, 500, 1_000_000)).toBe(0)
    expect(scrubberYToRow(280, 30, 500, 1_000_000)).toBe(500_000)
    expect(scrubberYToRow(530, 30, 500, 1_000_000)).toBe(999_999)
    expect(scrubberYToRow(-10, 30, 500, 1_000_000)).toBe(0)
    expect(scrubberYToRow(999, 30, 500, 1_000_000)).toBe(999_999)
  })
})
