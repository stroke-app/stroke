/**
 * The smoke round a selected engine card: puffs that leave the card's border,
 * rise and thin out, in the engine's colour.
 *
 * Every puff is a function of time and its number, so nothing is kept between
 * frames. The still picture shown with Reduce motion on is one frame of it.
 */

/** How far the smoke reaches past the card, CSS px. */
export const SPREAD = 26
/** Seconds the smoke moves after a card is selected, then slows to a stop. */
export const RUN = 9
const SLOW = 3
/** The moment the smoke has filled in: what a still picture shows. */
export const STILL = 2.6

const COUNT = 46

/** A fixed fraction for a number, 0 to 1. @param {number} n */
const pick = (n) => {
  const x = Math.sin(n * 127.1 + 11.7) * 43758.5453
  return x - Math.floor(x)
}

/** The smoke's own clock: real time, eased to a stop over the last seconds. @param {number} t */
export function clock(t) {
  if (t <= RUN) return t
  const u = Math.min(1, (t - RUN) / SLOW)
  return RUN + SLOW * (u - (u * u) / 2)
}
/** @param {number} t */
export const settled = (t) => t >= RUN + SLOW

/** The point at a fraction of the way round a box, and which way is out. @param {number} f @param {number} w @param {number} h */
export function edgePoint(f, w, h) {
  let d = f * 2 * (w + h)
  if (d < w) return { x: d, y: 0, nx: 0, ny: -1 }
  d -= w
  if (d < h) return { x: w, y: d, nx: 1, ny: 0 }
  d -= h
  if (d < w) return { x: w - d, y: h, nx: 0, ny: 1 }
  return { x: 0, y: h - (d - w), nx: -1, ny: 0 }
}

/**
 * The puffs in the air at a time.
 * @param {number} t seconds on the smoke's clock @param {number} w @param {number} h the card
 */
export function puffs(t, w, h) {
  /** @type {{ x: number, y: number, r: number, a: number, turn: number, kind: number }[]} */
  const out = []
  for (let i = 0; i < COUNT; i++) {
    const life = 2 + pick(i) * 1.8
    const age = t - pick(i + 90) * 0.7
    if (age < 0) continue
    const lap = Math.floor(age / life)
    const p = age / life - lap
    const seed = i + lap * 61
    const at = edgePoint((i / COUNT + pick(seed) * 0.12) % 1, w, h)
    // Fast off the border, then only drifting up and sideways.
    const away = 1 - (1 - p) ** 2.4
    const reach = 2 + pick(seed + 7) * 7
    const sway = Math.sin(age * 1.3 + i * 2.1) * 3 * p
    out.push({
      x: at.x + at.nx * reach * away + sway,
      y: at.y + at.ny * reach * away - 5 * p * p,
      r: 5 + 6 * away + pick(seed + 3) * 4,
      a: Math.min(1, p * 7) * (1 - p) ** 1.5,
      turn: pick(seed + 5) * 6.28 + p * (i % 2 ? 1.1 : -1.1),
      kind: i % 3,
    })
  }
  return out
}

const TILE = 64
/** @type {Float32Array[] | null} */
let shapes = null

/** Three torn, uneven puffs as alpha 0 to 1. A plain round gradient reads as a glow, not as smoke. */
function puffShapes() {
  if (shapes) return shapes
  /** @param {number} x @param {number} y @param {number} s */
  const noise = (x, y, s) => {
    const X = Math.floor(x), Y = Math.floor(y), fx = x - X, fy = y - Y
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy)
    const at = (/** @type {number} */ a, /** @type {number} */ b) => pick(a * 7.3 + b * 31.9 + s)
    const top = at(X, Y) + (at(X + 1, Y) - at(X, Y)) * sx
    const low = at(X, Y + 1) + (at(X + 1, Y + 1) - at(X, Y + 1)) * sx
    return top + (low - top) * sy
  }
  shapes = [1, 2, 3].map((s) => {
    const px = new Float32Array(TILE * TILE)
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const d = Math.hypot(x - 31.5, y - 31.5) / 31.5
        const n = noise(x / 15, y / 15, s) * 0.55 + noise(x / 7, y / 7, s + 40) * 0.3 + noise(x / 3.5, y / 3.5, s + 80) * 0.15
        px[y * TILE + x] = d >= 1 ? 0 : (1 - d) ** 1.1 * Math.max(0, Math.min(1, (n - 0.28) * 2.6))
      }
    }
    return px
  })
  return shapes
}

/** @type {Map<string, HTMLCanvasElement[]>} */
const tinted = new Map()
/** The puffs in one colour, kept for the next card of the same engine. @param {[number, number, number]} rgb */
function sprites([r, g, b]) {
  const key = `${r},${g},${b}`
  const have = tinted.get(key)
  if (have) return have
  const made = puffShapes().map((px) => {
    const c = document.createElement('canvas')
    c.width = c.height = TILE
    const ctx = c.getContext('2d')
    if (!ctx) return c
    const img = ctx.createImageData(TILE, TILE)
    for (let i = 0; i < px.length; i++) {
      img.data[i * 4] = r
      img.data[i * 4 + 1] = g
      img.data[i * 4 + 2] = b
      img.data[i * 4 + 3] = px[i] * 255
    }
    ctx.putImageData(img, 0, 0)
    return c
  })
  tinted.set(key, made)
  return made
}

/**
 * One frame. The canvas reaches `SPREAD` past the card on every side and has a
 * pixel per CSS pixel whatever the screen: smoke has no edge to be sharp.
 * @param {CanvasRenderingContext2D} ctx @param {number} t seconds on the smoke's clock
 * @param {number} w @param {number} h the card @param {number} radius
 * @param {[number, number, number]} rgb @param {boolean} dark
 */
export function drawSmoke(ctx, t, w, h, radius, rgb, dark) {
  const { canvas } = ctx
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.globalCompositeOperation = 'source-over'
  ctx.clearRect(0, 0, canvas.width, canvas.height)
  ctx.translate(SPREAD, SPREAD)
  const pics = sprites(rgb)
  if (dark) ctx.globalCompositeOperation = 'lighter'

  // The border's own light on what is round it, up with the first puffs.
  const up = Math.min(1, t / 0.35)
  for (const [width, a] of [[7, 0.05], [3, 0.09]]) {
    ctx.strokeStyle = `rgba(${rgb.join()},${(a * up * (dark ? 1 : 0.8)).toFixed(3)})`
    ctx.lineWidth = width
    ctx.beginPath()
    ctx.roundRect(0, 0, w, h, radius)
    ctx.stroke()
  }

  for (const p of puffs(t, w, h)) {
    ctx.globalAlpha = p.a * (dark ? 0.42 : 0.4)
    ctx.translate(p.x, p.y)
    ctx.rotate(p.turn)
    ctx.drawImage(pics[p.kind], -p.r, -p.r, p.r * 2, p.r * 2)
    ctx.setTransform(1, 0, 0, 1, SPREAD, SPREAD)
  }
  ctx.globalAlpha = 1

  // Nothing over the card itself: Glass cards let it through onto the text.
  ctx.globalCompositeOperation = 'destination-out'
  ctx.fillStyle = '#000'
  ctx.beginPath()
  ctx.roundRect(0, 0, w, h, radius)
  ctx.fill()
}
