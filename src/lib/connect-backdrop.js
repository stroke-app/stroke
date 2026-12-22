/**
 * What is painted behind the connect card: the accent's light with a cooler and a
 * deeper tone either side, and a grid of dots that fades out round the card.
 *
 * Drawn once into a canvas and again only for another size or theme. As CSS
 * gradients the same picture was computed again for every keystroke that touched
 * it, 16ms each on Linux, where there may be no GPU.
 */

/** @typedef {[number, number, number]} Rgb */
/** @typedef {{ page: string, glow: Rgb, ink: Rgb, dark: boolean }} Tones */
/** @typedef {{ x: number, top: number, w: number, h: number }} CardBox `x` is its centre */
/** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */

/** Distance between dots, CSS px. */
export const PITCH = 22
/** How far from the pointer a dot is lit. */
export const REACH = 150

/** @param {Rgb} c @param {number} a */
const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`

/** @param {Rgb} c @returns {Rgb} hue in degrees, saturation and lightness 0-1 */
function hsl([r, g, b]) {
  const [R, G, B] = [r / 255, g / 255, b / 255]
  const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min
  const l = (max + min) / 2
  if (!d) return [0, 0, l]
  const h = max === R ? ((G - B) / d + 6) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4
  return [h * 60, d / (1 - Math.abs(2 * l - 1)), l]
}

/** @param {Rgb} c @returns {Rgb} */
function rgb([h, s, l]) {
  const f = (/** @type {number} */ n) => {
    const k = (n + h / 30) % 12
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))))
  }
  return [f(0), f(8), f(4)]
}

/**
 * The accent turned by some degrees, for the light at the sides. Never into red,
 * pink or orange: behind a database those read as an error. An accent that is
 * already there, or has no hue, stays as it is.
 * @param {Rgb} c @param {number} by @returns {Rgb}
 */
export function turned(c, by) {
  const [h, s, l] = hsl(c)
  const to = (h + by + 360) % 360
  return !s || to > 285 || to < 60 ? c : rgb([to, s, l])
}

/** How bright a colour looks, 0 to 1. @param {Rgb} c */
export const brightness = ([r, g, b]) => (0.299 * r + 0.587 * g + 0.114 * b) / 255

/** How much of a dot shows at a distance from the card's top edge, 0 to 1. @param {number} dx @param {number} dy */
export function dotFade(dx, dy) {
  const d = Math.hypot(dx / 560, dy / (dy < 0 ? 230 : 480))
  return d >= 1 ? 0 : (1 - d) ** 1.5
}

/** How lit a dot is by the pointer, 0 to 1. @param {number} d */
export function nearFade(d) {
  return d >= REACH ? 0 : (1 - d / REACH) ** 2
}

/** The first dot at or after `from`, so that one column of dots is on the card's centre. @param {number} from @param {number} centre */
export function firstDot(from, centre) {
  return centre + Math.ceil((from - centre) / PITCH) * PITCH
}

/** @param {CanvasRenderingContext2D} ctx @param {number} x @param {number} y @param {number} rx @param {number} ry @param {Rgb} c @param {number} a */
function light(ctx, x, y, rx, ry, c, a) {
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
  // Gaussian stops: a two-stop gradient has a visible rim and a pointed middle.
  for (let i = 0; i <= 12; i++) g.addColorStop(i / 12, rgba(c, +(a * (Math.exp(-4.5 * (i / 12) ** 2) - Math.exp(-4.5)) / (1 - Math.exp(-4.5))).toFixed(4)))
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(rx, ry)
  ctx.fillStyle = g
  ctx.fillRect(-1, -1, 2, 2)
  ctx.restore()
}

/** @type {HTMLCanvasElement | null} */
let grain = null
/** Dither: a gradient this dark shows its steps as rings on a good screen. */
function grainTile() {
  if (grain) return grain
  grain = document.createElement('canvas')
  grain.width = grain.height = 128
  const ctx = grain.getContext('2d')
  if (!ctx) return grain
  const img = ctx.createImageData(128, 128)
  for (let i = 0, seed = 7; i < img.data.length; i += 4) {
    seed = (seed * 16807) % 2147483647
    img.data[i] = img.data[i + 1] = img.data[i + 2] = seed & 1 ? 255 : 0
    img.data[i + 3] = (seed >> 8) % 4
  }
  ctx.putImageData(img, 0, 0)
  return grain
}

/** @param {HTMLCanvasElement} canvas @param {number} w @param {number} h @param {number} dpr */
function sized(canvas, w, h, dpr) {
  canvas.width = Math.round(w * dpr)
  canvas.height = Math.round(h * dpr)
  const ctx = canvas.getContext('2d')
  ctx?.setTransform(dpr, 0, 0, dpr, 0, 0)
  return ctx
}

/** @param {HTMLCanvasElement} canvas @param {number} w @param {number} h @param {number} dpr @param {CardBox} card @param {Tones} tones */
export function drawBackdrop(canvas, w, h, dpr, card, { page, glow, ink, dark }) {
  const ctx = sized(canvas, w, h, dpr)
  if (!ctx) return
  ctx.fillStyle = page
  ctx.fillRect(0, 0, w, h)
  const { x, top } = card
  if (dark) {
    // A pale accent (Mono's is white) is a floodlight at the same strength.
    const k = brightness(glow) > 0.55 ? 0.55 : 1
    light(ctx, x - card.w * 0.62, top + card.h * 0.5, 430, 330, turned(glow, -24), 0.12 * k)
    light(ctx, x + card.w * 0.62, top + card.h * 0.5, 430, 330, turned(glow, 24), 0.12 * k)
    light(ctx, x, top - 10, 620, 300, glow, 0.3 * k)
    light(ctx, x, top, card.w * 0.52, 90, glow, 0.36 * k)
  } else {
    light(ctx, x, top + 20, 700, 380, glow, 0.95)
  }
  const size = dark ? 1.25 : 1.5
  for (let dy = firstDot(0, top + PITCH / 2); dy < h; dy += PITCH) {
    for (let dx = firstDot(0, x); dx < w; dx += PITCH) {
      const a = dotFade(dx - x, dy - top)
      if (a < 0.02) continue
      ctx.fillStyle = rgba(ink, +(a * (dark ? 0.46 : 0.3)).toFixed(3))
      ctx.fillRect(dx - size / 2, dy - size / 2, size, size)
    }
  }
  if (dark) {
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    const p = ctx.createPattern(grainTile(), 'repeat')
    if (p) { ctx.fillStyle = p; ctx.fillRect(0, 0, canvas.width, canvas.height) }
  }
}

/**
 * The canvas as a bitmap file, for a background image. Without a GPU a canvas (or
 * an <img>) the size of the window is a layer that cost 7ms a keystroke, and a
 * background costs nothing. Not a PNG: packing one took 180ms.
 * @param {HTMLCanvasElement} canvas @returns {Blob | null}
 */
export function bitmapOf(canvas) {
  const { width, height } = canvas
  const data = width && height ? canvas.getContext('2d')?.getImageData(0, 0, width, height).data : null
  return data ? bmp(data, width, height) : null
}

/** @param {Uint8ClampedArray} data RGBA @param {number} width @param {number} height */
export function bmp(data, width, height) {
  const out = new ArrayBuffer(54 + data.length)
  const head = new DataView(out)
  head.setUint16(0, 0x424d)
  head.setUint32(2, out.byteLength, true)
  head.setUint32(10, 54, true)
  head.setUint32(14, 40, true)
  head.setInt32(18, width, true)
  head.setInt32(22, -height, true) // negative: top row first
  head.setUint16(26, 1, true)
  head.setUint16(28, 32, true)
  head.setUint32(34, data.length, true)
  const px = new Uint8Array(out, 54)
  for (let i = 0; i < data.length; i += 4) {
    px[i] = data[i + 2]
    px[i + 1] = data[i + 1]
    px[i + 2] = data[i]
    px[i + 3] = 255
  }
  return new Blob([out], { type: 'image/bmp' })
}

/**
 * What the pointer lights: the dots near it, and the edge of the card. One small
 * canvas over the page that moves with the pointer, so only that square is
 * painted again. As part of the card's own background the edge redrew the card
 * and all its text on every move, 20ms on Linux.
 * @param {HTMLCanvasElement} canvas @param {number} x @param {number} y @param {number} dpr
 * @param {CardBox} card @param {Box[]} solid nothing is drawn over these
 * @param {number} origin the row the dots were laid out from @param {Tones} tones
 */
export function drawNear(canvas, x, y, dpr, card, solid, origin, { glow, ink, dark }) {
  const left = Math.round(x - REACH), top = Math.round(y - REACH)
  const ctx = sized(canvas, REACH * 2, REACH * 2, dpr)
  if (!ctx) return
  canvas.style.transform = `translate(${left}px, ${top}px)`
  const c = dark ? glow : ink
  for (let dy = firstDot(top, origin + PITCH / 2); dy < top + REACH * 2; dy += PITCH) {
    for (let dx = firstDot(left, card.x); dx < left + REACH * 2; dx += PITCH) {
      const a = nearFade(Math.hypot(dx - x, dy - y))
      if (a < 0.02 || solid.some((b) => dx > b.left - 3 && dx < b.right + 3 && dy > b.top - 3 && dy < b.bottom + 3)) continue
      const size = 1.25 + a * 1.25
      ctx.fillStyle = rgba(c, +(a * (dark ? 1 : 0.55)).toFixed(3))
      ctx.fillRect(dx - left - size / 2, dy - top - size / 2, size, size)
    }
  }
  const g = ctx.createRadialGradient(x - left, y - top, 0, x - left, y - top, REACH)
  g.addColorStop(0, rgba(c, dark ? 1 : 0.4))
  g.addColorStop(0.5, rgba(c, dark ? 0.45 : 0.16))
  g.addColorStop(1, rgba(c, 0))
  ctx.strokeStyle = g
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.roundRect(card.x - card.w / 2 - left + 0.5, card.top - top + 0.5, card.w - 1, card.h - 1, 27.5)
  ctx.stroke()
}
