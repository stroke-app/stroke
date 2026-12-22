/**
 * Semantic Scrubber Track & Warp HUD renderer (Phase 2 + Phase 3).
 *
 * Aggregates table-wide telemetry (staged edits, selected rows, search hits,
 * sort/date group boundaries, and loaded-window coverage) into a fixed 256-byte
 * `Uint8Array` off the scroll path. Each frame then only paints the marks and
 * the key-preview box onto a transparent overlay canvas, so the grid's own
 * copy-and-shift scrolling never smears them.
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
 *   buckets: Uint8Array,
 *   hasMarks: boolean,
 *   warping: boolean,
 *   scrubbing: boolean,
 *   hud: { primary: string, secondary: string } | null,
 *   hudY: number,
 *   hudAlpha: number,
 *   zoom: number,
 *   dpr?: number,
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
  const { W, H, headerH, totalRows, buckets, hasMarks, warping, scrubbing, hud, hudAlpha, zoom, colors } = o
  const trackTop = headerH + 2
  const trackH = Math.max(0, H - trackTop - 2)
  if (totalRows <= 0 || trackH < 24 || W < 80) return

  // Only the marks are drawn, as a thin strip against the native scrollbar.
  // The rail used to carry its own viewport thumb, backing and hover line too,
  // which put a second scrollbar right beside the real one. Position is the
  // native scrollbar's job; this strip only says where the edits, hits and
  // selected rows are. Loaded-window coverage and group boundaries are not
  // drawn: on a windowed table they marked the whole track, which is noise.
  const railW = Math.max(2, Math.round(3 * zoom))
  const railX = W - railW

  if (hasMarks) {
    const stepH = trackH / SCRUBBER_BUCKETS
    const tickH = Math.max(2, Math.ceil(stepH))
    ctx.save()
    for (let i = 0; i < SCRUBBER_BUCKETS; i++) {
      const m = buckets[i] & (MARK_SELECTED | MARK_SEARCH | MARK_DIRTY)
      if (m === 0) continue
      const y = trackTop + Math.floor(i * stepH)
      // Most important wins: an unsaved edit over a search hit over a selection.
      ctx.globalAlpha = m & MARK_DIRTY ? 0.95 : m & MARK_SEARCH ? 0.85 : 0.6
      ctx.fillStyle = m & MARK_DIRTY ? colors.amber : m & MARK_SEARCH ? colors.blue : colors.primary
      ctx.fillRect(railX, y, railW, tickH)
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
    // In steps of 8px, so a growing row number does not make a new plate each time.
    const boxW = Math.min(W - railW - 24, Math.max(Math.round(116 * zoom), Math.ceil((Math.max(w1, w2) + padX * 2) / 8) * 8))
    const line1H = Math.round(15 * zoom)
    const line2H = Math.round(12 * zoom)
    const boxH = padY * 2 + line1H + gapY + line2H
    const boxX = Math.max(8, railX - boxW - Math.round(8 * zoom))
    const rawY = Math.round(o.hudY - boxH / 2)
    const boxY = Math.max(trackTop + 4, Math.min(H - boxH - 6, rawY))
    const radius = Math.round(7 * zoom)

    const plate = hudPlate(boxW, boxH, radius, zoom, o.dpr ?? 1, colors.panel, warping || scrubbing ? colors.primary : colors.border)
    ctx.drawImage(plate.canvas, boxX - plate.pad, boxY - plate.pad, boxW + plate.pad * 2, boxH + plate.pad * 2)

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

/** @type {{ key: string, canvas: HTMLCanvasElement, pad: number } | null} */
let _plate = null

/**
 * The HUD's box with its shadow and border, drawn once and copied after that.
 * Blurring the shadow again on every frame was the most expensive single call
 * of a fast scroll in WebKitGTK, which blurs in software.
 */
function hudPlate(w, h, radius, zoom, dpr, fill, stroke) {
  const key = [w, h, radius, zoom, dpr, fill, stroke].join('|')
  if (_plate?.key === key) return _plate
  const pad = Math.ceil(16 * zoom)
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil((w + pad * 2) * dpr)
  canvas.height = Math.ceil((h + pad * 2) * dpr)
  const c = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'))
  c.scale(dpr, dpr)
  c.shadowColor = 'rgba(0, 0, 0, 0.28)'
  c.shadowBlur = 12 * zoom * dpr
  c.shadowOffsetY = 3 * zoom * dpr
  c.fillStyle = fill
  drawRoundRect(c, pad, pad, w, h, radius)
  c.fill()
  c.shadowColor = 'transparent'
  c.strokeStyle = stroke
  c.lineWidth = 1
  drawRoundRect(c, pad + 0.5, pad + 0.5, w - 1, h - 1, radius)
  c.stroke()
  return (_plate = { key, canvas, pad })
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
