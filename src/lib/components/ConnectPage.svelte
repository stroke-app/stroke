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
   * orange page behind Redis or D1 reads as an error. With a GPU it answers typing
   * and follows the pointer along the card's edge. Linux draws in software, so
   * there it stays still.
   */
  import { detectOs } from '$lib/platform.js'
  import { motionReduced } from '$lib/panel-motion.js'

  /** @type {{ children: import('svelte').Snippet }} */
  let { children } = $props()

  const gpu = detectOs() !== 'linux'

  /** @type {HTMLElement | null} */
  let columnEl = $state(null)
  /** @type {HTMLElement | null} */
  let lightEl = $state(null)

  let frame = 0
  /** Kept here and not on the card, so the next step's card starts lit where this one was. @param {PointerEvent} e */
  function follow(e) {
    if (frame || motionReduced()) return
    const { clientX, clientY } = e
    frame = requestAnimationFrame(() => {
      frame = 0
      const card = columnEl?.querySelector('[data-connect-card]')
      if (!columnEl || !card) return
      const r = card.getBoundingClientRect()
      columnEl.style.setProperty('--mx', `${clientX - r.left}px`)
      columnEl.style.setProperty('--my', `${clientY - r.top}px`)
    })
  }
  $effect(() => () => cancelAnimationFrame(frame))

  /** Each keystroke lifts the light and lets it settle. */
  function pulse() {
    if (gpu && !motionReduced()) lightEl?.animate([{ opacity: 1 }, { opacity: 0.7 }], { duration: 700, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' })
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="backdrop relative min-h-0 flex-1 overflow-hidden" onpointermove={gpu ? follow : undefined} oninput={pulse}>
  <div class="page h-full overflow-x-hidden overflow-y-auto overscroll-contain px-6">
    <div bind:this={columnEl} class="relative mx-auto flex min-h-0 w-full max-w-[42rem] flex-col">
      <div bind:this={lightEl} class={['light', gpu && 'grain']} aria-hidden="true">
        <span class="glow"></span>
      </div>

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
</div>

<style>
  .backdrop {
    container: connect / size;
    /* Flat: a second page-wide gradient here cost 16ms a keystroke on Linux. */
    --page: var(--background);
    --glow: oklch(1 0 0);
    --glint: var(--foreground);
    background: var(--page);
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
  .light { position: absolute; inset-inline: -14rem; top: calc(var(--mark-h) - 13rem); height: 30rem; opacity: 0.7; pointer-events: none; }
  /* No blur filter: a gradient is already soft, and costs one paint. */
  .glow {
    position: absolute;
    inset: 0;
    background: radial-gradient(closest-side, var(--glow), color-mix(in oklab, var(--glow) 55%, transparent) 45%, transparent);
  }
  :global(.dark) .glow { background: radial-gradient(closest-side, color-mix(in oklab, var(--glow) 34%, transparent), color-mix(in oklab, var(--glow) 13%, transparent) 45%, transparent); }
  /* Dither: a gradient this dark shows its steps as rings on a good screen. */
  :global(.dark) .grain::after {
    content: '';
    position: absolute;
    inset: 0;
    opacity: 0.05;
    background-image: url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix type='saturate' values='0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>");
    mask-image: radial-gradient(closest-side, #000, transparent);
  }

  .hull { fill: color-mix(in oklab, var(--foreground) 13%, var(--background)); }
  .left { fill: color-mix(in oklab, var(--foreground) 3%, var(--background)); }
  .right { fill: color-mix(in oklab, var(--foreground) 7%, var(--background)); }
  .lit { fill: none; stroke: var(--glint); stroke-width: 4; opacity: 0.14; }
  :global(.dark) .lit { opacity: 0.75; }
</style>
