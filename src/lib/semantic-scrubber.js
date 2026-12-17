/**
 * Semantic Scrubber Track & Warp HUD renderer (Phase 2 + Phase 3).
 *
 * Aggregates table-wide telemetry (staged edits, selected rows, search hits,
 * sort/date group boundaries, and loaded-window coverage) into a fixed 256-byte
 * `Uint8Array` off the scroll path. On each 120 Hz frame, painting the scrubber
 * rail and floating Key-Preview HUD onto the transparent overlay canvas takes
 * < 0.1 ms with zero DOM layout/reflow and zero blit smear.
 */

export const SCRUBBER_BUCKETS = 256
export const SCRUBBER_WIDTH = 10

export const MARK_DIRTY = 1
export const MARK_SEARCH = 2
export const MARK_BOUNDARY = 4
export const MARK_LOADED = 8
export const MARK_SELECTED = 16

/** Extract a coarse group key from a landmark label (date prefix for ISO timestamps). @param {string} val */
function boundaryGroup(val) {
  if (!val) return ''
  const isoDate = /^(\d{4}-\d{2}-\d{2})/.exec(val)
  if (isoDate) return isoDate[1]
  return val.slice(0, 12)
}

/**
 * Rebuild the 256-bucket telemetry bitmask in place (reuses `out` when provided).
 * Runs ONLY when data, edits, selection, search, or landmarks change — NEVER
 * on every scroll frame.
 *
 * @param {{
 *   totalRows: number,
 *   editedRowSet?: Set<number> | null,
 *   selectedRows?: Set<number> | null,
 *   rows?: Array<any[] | undefined>,
 *   searchMatcher?: RegExp | null,
 *   landmarks?: Array<{ fraction: number, value: string }>,
 *   windowed?: boolean,
 *   out?: Uint8Array,
 * }} args
 * @returns {{ buckets: Uint8Array, hasMarks: boolean }}
 */
export function buildScrubberBuckets({
  totalRows,
  editedRowSet,
  selectedRows,
  rows,
  searchMatcher,
  landmarks,
  windowed = false,
  out,
}) {
  const buckets = out && out.length === SCRUBBER_BUCKETS ? out : new Uint8Array(SCRUBBER_BUCKETS)
  buckets.fill(0)
  if (totalRows <= 0) return { buckets, hasMarks: false }

  const denom = Math.max(1, totalRows - 1)
  const toBucket = (/** @type {number} */ row) =>
    Math.max(0, Math.min(SCRUBBER_BUCKETS - 1, Math.floor((row / denom) * (SCRUBBER_BUCKETS - 1))))

  let hasMarks = false

  if (editedRowSet && editedRowSet.size > 0) {
    for (const rowIdx of editedRowSet) {
      if (rowIdx >= 0 && rowIdx < totalRows) {
        buckets[toBucket(rowIdx)] |= MARK_DIRTY
        hasMarks = true
      }
    }
  }

  if (selectedRows && selectedRows.size > 0) {
    for (const rowIdx of selectedRows) {
      if (rowIdx >= 0 && rowIdx < totalRows) {
        buckets[toBucket(rowIdx)] |= MARK_SELECTED
        hasMarks = true
      }
    }
  }

  // Group/date boundaries from sampled landmarks (always <= 64 items → O(1)).
  if (landmarks && landmarks.length >= 2) {
    let prevGroup = boundaryGroup(landmarks[0].value)
    for (let i = 1; i < landmarks.length; i++) {
      const g = boundaryGroup(landmarks[i].value)
      if (g && prevGroup && g !== prevGroup) {
        const b = Math.max(0, Math.min(SCRUBBER_BUCKETS - 1, Math.round(landmarks[i].fraction * (SCRUBBER_BUCKETS - 1))))
        buckets[b] |= MARK_BOUNDARY
        hasMarks = true
      }
      if (g) prevGroup = g
    }
  }

  // Bounded stride sample for loaded-window coverage & resident search hits
  // (at most 2,048 probes even on 10M-row sparse arrays → < 0.3 ms).
  if (rows && rows.length > 0 && (windowed || searchMatcher)) {
    const n = Math.min(totalRows, rows.length)
    const stride = Math.max(1, Math.floor(n / 2048))
    const hasSearch = !!searchMatcher
    for (let i = 0; i < n; i += stride) {
      const row = rows[i]
      if (row === undefined) continue
      const b = toBucket(i)
      if (windowed) {
        buckets[b] |= MARK_LOADED
        hasMarks = true
      }
      if (hasSearch && (buckets[b] & MARK_SEARCH) === 0) {
        for (let c = 0; c < row.length; c++) {
          const v = row[c]
          if (v === null || v === undefined) continue
          const s = typeof v === 'string' ? v : String(v)
          searchMatcher.lastIndex = 0
          if (searchMatcher.test(s)) {
            buckets[b] |= MARK_SEARCH
            hasMarks = true
            break
          }
        }
      }
    }
  }

  return { buckets, hasMarks }
}

/**
 * Convert a pointer Y coordinate inside `[trackTop, trackTop + trackH]` to a
 * target row index in `[0, totalRows - 1]`.
 * @param {number} y
 * @param {number} trackTop
 * @param {number} trackH
 * @param {number} totalRows
 */
export function scrubberYToRow(y, trackTop, trackH, totalRows) {
  if (totalRows <= 1 || trackH <= 0) return 0
  const frac = Math.max(0, Math.min(1, (y - trackTop) / trackH))
  return Math.round(frac * (totalRows - 1))
}

/**
 * Draw the Semantic Scrubber rail and floating Warp / Hover Key-Preview HUD on
 * the transparent overlay canvas. Pure Canvas2D — zero DOM nodes or layout.
 *
 * @param {CanvasRenderingContext2D} ctx
 * @param {{
 *   W: number,
 *   H: number,
 *   headerH: number,
 *   totalRows: number,
 *   scrollFraction: number,
 *   viewportFraction: number,
 *   buckets: Uint8Array,
 *   hasMarks: boolean,
 *   hovered: boolean,
 *   hoverY: number,
 *   warping: boolean,
 *   scrubbing: boolean,
 *   hud: { primary: string, secondary: string } | null,
 *   hudY: number,
 *   hudAlpha: number,
 *   zoom: number,
 *   fontCell: string,
 *   fontMeta: string,
 *   colors: {
 *     panel: string,
 *     border: string,
 *     fg: string,
 *     muted: string,
 *     primary: string,
 *     amber: string,
 *     blue: string,
 *   },
 * }} o
 */
export function drawScrubberOverlay(ctx, o) {
  const { W, H, headerH, totalRows, buckets, hasMarks, hovered, warping, scrubbing, hud, hudAlpha, zoom, colors } = o
  const trackTop = headerH + 2
  const trackH = Math.max(0, H - trackTop - 2)
  if (totalRows <= 0 || trackH < 24 || W < 80) return

  const showRail = hasMarks || hovered || warping || scrubbing
  if (!showRail && hudAlpha <= 0.01) return

  const railW = Math.round((hovered || scrubbing ? SCRUBBER_WIDTH + 2 : SCRUBBER_WIDTH) * zoom)
  const railX = W - railW

  if (showRail) {
    // Subtle translucent rail backing only while hovered/scrubbing/warping so
    // resting grids stay whisper-quiet.
    if (hovered || scrubbing || warping) {
      ctx.save()
      ctx.globalAlpha = scrubbing ? 0.85 : 0.55
      ctx.fillStyle = colors.panel
      ctx.fillRect(railX, trackTop, railW, trackH)
      ctx.globalAlpha = 0.5
      ctx.fillStyle = colors.border
      ctx.fillRect(railX, trackTop, 1, trackH)
      ctx.restore()
    }

    // Draw semantic telemetry ticks from the pre-baked 256-bucket array.
    const stepH = trackH / SCRUBBER_BUCKETS
    const tickH = Math.max(2, Math.ceil(stepH))
    ctx.save()
    for (let i = 0; i < SCRUBBER_BUCKETS; i++) {
      const m = buckets[i]
      if (m === 0) continue
      const y = trackTop + Math.floor(i * stepH)
      if (m & MARK_LOADED) {
        ctx.globalAlpha = 0.14
        ctx.fillStyle = colors.muted
        ctx.fillRect(railX + 1, y, 2, tickH)
      }
      if (m & MARK_BOUNDARY) {
        ctx.globalAlpha = 0.28
        ctx.fillStyle = colors.muted
        ctx.fillRect(railX + 1, y, railW - 2, 1)
      }
      if (m & MARK_SELECTED) {
        ctx.globalAlpha = 0.65
        ctx.fillStyle = colors.primary
        ctx.fillRect(railX + 2, y, railW - 4, tickH)
      }
      if (m & MARK_SEARCH) {
        ctx.globalAlpha = 0.85
        ctx.fillStyle = colors.blue
        ctx.fillRect(railX + 2, y, railW - 3, Math.max(2, tickH))
      }
      if (m & MARK_DIRTY) {
        ctx.globalAlpha = 0.95
        ctx.fillStyle = colors.amber
        ctx.fillRect(railX + 1, y, railW - 2, Math.max(2, tickH))
      }
    }

    // Current viewport indicator pill inside the scrubber rail.
    const thumbH = Math.max(16, Math.min(trackH, Math.round(trackH * Math.max(0.02, Math.min(1, o.viewportFraction)))))
    const thumbY = trackTop + Math.round(Math.max(0, Math.min(1, o.scrollFraction)) * (trackH - thumbH))
    ctx.globalAlpha = scrubbing ? 0.9 : hovered || warping ? 0.65 : 0.35
    ctx.fillStyle = scrubbing || warping ? colors.primary : colors.muted
    const r = Math.min(3, Math.floor((railW - 4) / 2))
    drawRoundRect(ctx, railX + 2, thumbY, Math.max(3, railW - 4), thumbH, r)
    ctx.fill()

    // Hover cursor hairline when aiming along the semantic rail.
    if (hovered && !scrubbing && o.hoverY >= trackTop && o.hoverY <= trackTop + trackH) {
      ctx.globalAlpha = 0.85
      ctx.fillStyle = colors.fg
      ctx.fillRect(railX, Math.round(o.hoverY), railW, 1.5)
    }
    ctx.restore()
  }

  // Floating Key-Preview HUD pill beside the rail (zero DOM nodes).
  if (hud && hudAlpha > 0.01) {
    ctx.save()
    ctx.globalAlpha = Math.max(0, Math.min(1, hudAlpha))
    const padX = Math.round(10 * zoom)
    const padY = Math.round(7 * zoom)
    const gapY = Math.round(3 * zoom)
    ctx.font = o.fontCell
    const w1 = ctx.measureText(hud.primary).width
    ctx.font = o.fontMeta
    const w2 = ctx.measureText(hud.secondary).width
    const boxW = Math.min(W - railW - 24, Math.max(Math.round(116 * zoom), Math.ceil(Math.max(w1, w2)) + padX * 2))
    const line1H = Math.round(15 * zoom)
    const line2H = Math.round(12 * zoom)
    const boxH = padY * 2 + line1H + gapY + line2H
    const boxX = Math.max(8, railX - boxW - Math.round(8 * zoom))
    const rawY = Math.round(o.hudY - boxH / 2)
    const boxY = Math.max(trackTop + 4, Math.min(H - boxH - 6, rawY))
    const radius = Math.round(7 * zoom)

    // Soft elevation shadow + crisp themed pill.
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)'
    ctx.shadowBlur = 12 * zoom
    ctx.shadowOffsetY = 3 * zoom
    ctx.fillStyle = colors.panel
    drawRoundRect(ctx, boxX, boxY, boxW, boxH, radius)
    ctx.fill()
    ctx.shadowColor = 'transparent'
    ctx.shadowBlur = 0
    ctx.shadowOffsetY = 0

    ctx.strokeStyle = warping || scrubbing ? colors.primary : colors.border
    ctx.lineWidth = 1
    drawRoundRect(ctx, boxX + 0.5, boxY + 0.5, boxW - 1, boxH - 1, radius)
    ctx.stroke()

    ctx.textBaseline = 'middle'
    ctx.font = o.fontCell
    ctx.fillStyle = colors.fg
    ctx.fillText(hud.primary, boxX + padX, boxY + padY + line1H / 2, boxW - padX * 2)

    ctx.font = o.fontMeta
    ctx.fillStyle = colors.muted
    ctx.fillText(hud.secondary, boxX + padX, boxY + padY + line1H + gapY + line2H / 2, boxW - padX * 2)
    ctx.restore()
  }
}

/** @param {CanvasRenderingContext2D} ctx */
function drawRoundRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + rad, y)
  ctx.arcTo(x + w, y, x + w, y + h, rad)
  ctx.arcTo(x + w, y + h, x, y + h, rad)
  ctx.arcTo(x, y + h, x, y, rad)
  ctx.arcTo(x, y, x + w, y, rad)
  ctx.closePath()
}
