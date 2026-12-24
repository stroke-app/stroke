<script>
  /**
   * What stays put behind every step of the connect page: the light, the logo and
   * the size of the card. The list, the form and the provider pages draw their
   * `ConnectCard` inside it.
   *
   * Mounted once. It used to be part of the card, so each step built a new one,
   * and WebKit could paint that a frame before it knew the size: the card came up
   * short and too high and then snapped into place. For the same reason the sizes
   * come from the window (`--page-h`, set by ConnectionModal), not from container
   * units.
   *
   * The light is the theme's accent, and white in the light themes, where a blue
   * one over cream or grey turns to mud. It is not the engine's colour: a red or
   * orange page behind Redis or D1 reads as an error. It is drawn once
   * (connect-backdrop.js). The dots and the card's edge light up near the pointer,
   * the same on every OS. Typing lifts the light except on Linux, which may be
   * drawing in software.
   */
  import { detectOs } from '$lib/platform.js'
  import { motionReduced } from '$lib/panel-motion.js'
  import { onTab } from '$lib/tab-stops.js'
  import { REACH, bitmapOf, drawBackdrop, drawNear } from '$lib/connect-backdrop.js'

  /** @type {{ children: import('svelte').Snippet }} */
  let { children } = $props()

  const gpu = detectOs() !== 'linux'

  /** @type {HTMLElement | null} */
  let backdropEl = $state(null)
  /** @type {HTMLElement | null} */
  let columnEl = $state(null)
  /** @type {HTMLCanvasElement | null} */
  let canvasEl = $state(null)
  /** @type {HTMLCanvasElement | null} */
  let nearEl = $state(null)
  /** @type {HTMLElement | null} */
  let flareEl = $state(null)

  /** @type {import('$lib/connect-backdrop.js').CardBox} */
  let card = { x: 0, top: 0, w: 0, h: 0 }
  /** @type {import('$lib/connect-backdrop.js').Tones | null} */
  let tones = null
  let drawn = ''

  /** The theme's colours as the numbers a canvas needs. @param {HTMLElement} el @returns {import('$lib/connect-backdrop.js').Tones} */
  function readTones(el) {
    const css = getComputedStyle(el)
    const one = document.createElement('canvas')
    one.width = one.height = 1
    const ctx = one.getContext('2d', { willReadFrequently: true })
    /** @param {string} name @returns {[number, number, number]} */
    const rgb = (name) => {
      if (!ctx) return [0, 0, 0]
      ctx.fillStyle = css.getPropertyValue(name).trim()
      ctx.fillRect(0, 0, 1, 1)
      const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data
      return [r, g, b]
    }
    return { page: css.backgroundColor, glow: rgb('--glow'), ink: rgb('--foreground'), dark: document.documentElement.classList.contains('dark') }
  }

  /** Where the card is on the page. @param {DOMRect} page */
  function cardBox(page) {
    const r = columnEl?.querySelector('[data-connect-card]')?.getBoundingClientRect()
    return r && { x: r.left + r.width / 2 - page.left, top: r.top - page.top, w: r.width, h: r.height }
  }

  function draw() {
    if (!backdropEl || !canvasEl) return
    const page = backdropEl.getBoundingClientRect()
    const at = cardBox(page)
    if (!page.width || !page.height || !at) return
    tones = readTones(backdropEl)
    card = at
    const dpr = window.devicePixelRatio || 1
    // Most changes to <html> are not a new theme.
    const key = JSON.stringify([page.width, page.height, dpr, card, tones])
    if (key === drawn) return
    drawn = key
    drawBackdrop(canvasEl, page.width, page.height, dpr, card, tones)
    leave() // lit in the old colours, or at the old place
    canvasEl.hidden = false
    if (gpu) return
    clearTimeout(settle)
    settle = setTimeout(() => void toImage(key), 250)
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let settle
  let url = ''
  /** The same picture as the page's background image, once the size has settled. The canvas stays over it until it is painted. @param {string} key */
  async function toImage(key) {
    const file = canvasEl && bitmapOf(canvasEl)
    if (!file) return
    const next = URL.createObjectURL(file)
    try {
      const img = new Image()
      img.src = next
      await img.decode()
      if (key !== drawn || !backdropEl) throw 0
      backdropEl.style.backgroundImage = `url(${next})`
      settle = setTimeout(() => { if (canvasEl) canvasEl.hidden = true }, 200)
      URL.revokeObjectURL(url)
      url = next
    } catch { URL.revokeObjectURL(next) /* the canvas stays */ }
  }

  // Before the first paint, and in the same frame as a resize or a theme change.
  $effect(() => {
    if (!backdropEl) return
    draw()
    const size = new ResizeObserver(draw)
    size.observe(backdropEl)
    const theme = new MutationObserver(draw)
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    return () => { size.disconnect(); theme.disconnect(); cancelAnimationFrame(frame); clearTimeout(settle); URL.revokeObjectURL(url) }
  })

  let frame = 0
  /** @param {PointerEvent} e */
  function follow(e) {
    if (frame || motionReduced()) return
    const { clientX, clientY } = e
    frame = requestAnimationFrame(() => {
      frame = 0
      if (!columnEl || !backdropEl || !nearEl || !tones) return
      const page = backdropEl.getBoundingClientRect()
      const x = clientX - page.left, y = clientY - page.top
      const now = cardBox(page)
      if (!now) return
      const left = now.x - now.w / 2
      const inX = Math.min(x - left, left + now.w - x), inY = Math.min(y - now.top, now.top + now.h - y)
      // Deep inside the card neither the edge nor a dot can be lit.
      const lit = Math.min(inX, inY) < REACH
      nearEl.hidden = !lit
      if (!lit) return
      const solid = [...columnEl.querySelectorAll('.mark, .shelf, [data-connect-sources]')].map((el) => {
        const r = el.getBoundingClientRect()
        return { left: r.left - page.left, top: r.top - page.top, right: r.right - page.left, bottom: r.bottom - page.top }
      })
      drawNear(nearEl, x, y, window.devicePixelRatio || 1, now, solid, card.top, tones)
    })
  }
  function leave() {
    if (nearEl) nearEl.hidden = true
  }

  /** Each keystroke lifts the light and lets it settle. */
  function pulse() {
    if (gpu && !motionReduced()) flareEl?.animate([{ opacity: 0.4 }, { opacity: 0 }], { duration: 700, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' })
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div bind:this={backdropEl} class="backdrop relative min-h-0 flex-1 overflow-hidden" onpointermove={follow} onpointerleave={leave} oninput={pulse}>
  <canvas bind:this={canvasEl} class="absolute inset-0 size-full" aria-hidden="true"></canvas>
  <div class="page relative h-full overflow-x-hidden overflow-y-auto overscroll-contain px-6">
    <div bind:this={columnEl} onkeydown={onTab} class="relative mx-auto flex min-h-0 w-full max-w-[42rem] flex-col">
      {#if gpu}<div bind:this={flareEl} class="flare" aria-hidden="true"></div>{/if}

      <!-- The logo, as shades of the page, its lower edge lit by the card's light. -->
      <svg viewBox="50 28 300 344" class="mark relative mx-auto mb-8 h-18 w-auto shrink-0" aria-hidden="true">
        <path class="hull" d="M200 32 345 116V284L200 368 55 284V116Z" />
        <path class="left" d="M82 132 200 200V336L82 268Z" />
        <path class="right" d="M200 200 318 132V268L200 336Z" />
        <path class="lit" d="M55 284 200 368 345 284" />
      </svg>

      {@render children()}
    </div>
  </div>
  <canvas bind:this={nearEl} class="near" aria-hidden="true" hidden></canvas>
</div>

<style>
  .backdrop {
    container: connect / size;
    --page: var(--background);
    --glow: oklch(1 0 0);
    --glint: var(--foreground);
    background: var(--page) 0 0 / 100% 100% no-repeat;
  }
  :global(.dark) .backdrop { --glow: var(--primary); --glint: var(--primary); }
  /* The heights are fixed, so the top is the same sum on every step. */
  .page {
    --mark-h: 6.5rem;
    --tiles-h: 8.5rem;
    --list-h: clamp(8.5rem, calc(var(--page-h) - 23.5rem - var(--mark-h)), 18rem);
    /* field 3.75, bar 3.5, strip 3.25 */
    --card-h: calc(var(--list-h) + 10.5rem);
    padding-top: max(var(--app-titlebar-h, 2.5rem), calc((var(--page-h) - var(--mark-h) - var(--card-h) - var(--tiles-h)) * 0.45));
  }
  @container connect (max-height: 42rem) {
    .page { --mark-h: 0rem; }
    .mark { display: none; }
  }
  .near { position: absolute; top: 0; left: 0; width: 300px; height: 300px; pointer-events: none; }
  canvas[hidden] { display: none; }
  .flare {
    position: absolute;
    inset-inline: -14rem;
    top: calc(var(--mark-h) - 13rem);
    height: 30rem;
    opacity: 0;
    pointer-events: none;
    background: radial-gradient(closest-side, color-mix(in oklab, var(--glow) 34%, transparent), transparent);
  }

  .hull { fill: color-mix(in oklab, var(--foreground) 13%, var(--background)); }
  .left { fill: color-mix(in oklab, var(--foreground) 3%, var(--background)); }
  .right { fill: color-mix(in oklab, var(--foreground) 7%, var(--background)); }
  .lit { fill: none; stroke: var(--glint); stroke-width: 4; opacity: 0.14; }
  :global(.dark) .lit { opacity: 0.75; }
</style>
