<script>
  /**
   * The frame every step of the connect page is drawn in: the mark, a raised card
   * (a field, a list or a form, a bar), a strip tucked under it, and the source
   * tiles.
   *
   * The card has one size, set by the window and never by what is in it. A list or
   * a form longer than that scrolls inside. Opening a form, going back, typing and
   * changing tab move nothing.
   *
   * The light behind it is the theme's accent, and white in the light themes, where
   * a blue one over cream or grey turns to mud. It is not the engine's colour: a
   * red or orange page behind Redis or D1 reads as an error. With a GPU it answers
   * typing and follows the pointer along the card's edge. Linux draws in software,
   * so there it stays still.
   */
  import { detectOs } from '$lib/platform.js'

  /**
   * @type {{
   *   field: import('svelte').Snippet, children: import('svelte').Snippet, bar?: import('svelte').Snippet,
   *   strip: import('svelte').Snippet, sources?: import('svelte').Snippet,
   * }}
   */
  let { field, children, bar, strip, sources } = $props()

  const rich = typeof window !== 'undefined' && detectOs() !== 'linux' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

  /** @type {HTMLElement | null} */
  let cardEl = $state(null)
  /** @type {HTMLElement | null} */
  let lightEl = $state(null)

  let frame = 0
  /** @param {PointerEvent} e */
  function follow(e) {
    if (frame) return
    const { clientX, clientY } = e
    frame = requestAnimationFrame(() => {
      frame = 0
      if (!cardEl) return
      const r = cardEl.getBoundingClientRect()
      cardEl.style.setProperty('--mx', `${clientX - r.left}px`)
      cardEl.style.setProperty('--my', `${clientY - r.top}px`)
    })
  }
  $effect(() => () => cancelAnimationFrame(frame))

  /** Each keystroke lifts the light and lets it settle. */
  function pulse() {
    if (rich) lightEl?.animate([{ opacity: 1 }, { opacity: 0.7 }], { duration: 700, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' })
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="backdrop relative min-h-0 flex-1 overflow-hidden" onpointermove={rich ? follow : undefined}>
  <div class="page h-full overflow-x-hidden overflow-y-auto overscroll-contain px-6">
    <div class="relative mx-auto flex min-h-0 w-full max-w-[42rem] flex-col">
      <div bind:this={lightEl} class={['light', rich && 'grain']} aria-hidden="true">
        <span class="glow"></span>
      </div>

      <!-- The logo, as shades of the page, its lower edge lit by the card's light. -->
      <svg viewBox="50 28 300 344" class="mark relative mx-auto mb-8 h-18 w-auto shrink-0" aria-hidden="true">
        <path class="hull" d="M200 32 345 116V284L200 368 55 284V116Z" />
        <path class="left" d="M82 132 200 200V336L82 268Z" />
        <path class="right" d="M200 200 318 132V268L200 336Z" />
        <path class="lit" d="M55 284 200 368 345 284" />
      </svg>

      <div class="shelf relative flex shrink-0 flex-col" oninput={pulse}>
        <div bind:this={cardEl} class="card flex min-h-0 shrink-0 flex-col text-popover-foreground">
          {@render field()}
          {@render children()}
          {#if bar}<div class="flex h-14 shrink-0 items-center gap-1.5 px-3">{@render bar()}</div>{/if}
        </div>
        <div class="flex min-h-13 shrink-0 items-center gap-3 py-2.5 ps-5 pe-3">{@render strip()}</div>
      </div>

      {#if sources}<div class="relative pt-8 pb-4">{@render sources()}</div>{/if}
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
    --list-h: clamp(8.5rem, calc(100cqh - 23.5rem - var(--mark-h)), 18rem);
    /* field 3.75, bar 3.5, strip 3.25 */
    --card-h: calc(var(--list-h) + 10.5rem);
    padding-top: max(var(--app-titlebar-h, 2.5rem), calc((100cqh - var(--mark-h) - var(--card-h) - var(--tiles-h)) * 0.45));
  }
  @container connect (max-height: 42rem) {
    .page { --mark-h: 0rem; }
    .mark { display: none; }
  }
  .shelf { min-height: var(--card-h); }
  /* A long message in the strip grows down, off the card. */
  .card { height: calc(var(--card-h) - 3.25rem); }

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

  /* The bar's pills are 12px in from the edge with a 16px radius: 28px outside. */
  .shelf, .card { border-radius: 28px; }
  /* One shadow, and none in the dark themes, where the lit edge already lifts the
     card. Without a GPU the engine blurs a shadow again on every keystroke:
     --elevate-3 here took a frame from 23ms to 49ms. */
  .shelf { background: color-mix(in oklab, var(--foreground) 6%, var(--background)); box-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 9%, transparent), 0 16px 32px -16px color-mix(in oklab, var(--foreground) 26%, transparent); }
  /* The edge catches light along the top and bottom and loses it round the
     corners, with the accent on top, brightest by the pointer and stronger while
     the cursor is in the card. It is a background under a clear border: as a
     masked overlay it made every keystroke redraw the card, 15ms on Linux. */
  .card {
    --face: var(--popover);
    --edge: 10%;
    --lit: 0%;
    position: relative;
    border: 1px solid transparent;
    background:
      linear-gradient(var(--face), var(--face)) padding-box,
      radial-gradient(20rem 14rem at var(--mx, 50%) var(--my, 0%), color-mix(in oklab, var(--glint) var(--lit), transparent), transparent) border-box,
      linear-gradient(
        to right,
        color-mix(in oklab, var(--foreground) 8%, transparent),
        color-mix(in oklab, var(--foreground) var(--edge), transparent) 14% 86%,
        color-mix(in oklab, var(--foreground) 8%, transparent)
      ) border-box,
      linear-gradient(var(--face), var(--face)) border-box;
  }
  .shelf:focus-within .card { --lit: 14%; }
  /* A step lighter than a menu in the dark themes: the card is the page's one
     raised thing and has to come off a near-black canvas. */
  :global(.dark) .shelf { background: color-mix(in oklab, var(--foreground) 1%, var(--popover)); box-shadow: none; }
  :global(.dark) .card { --edge: 30%; --lit: 40%; --face: color-mix(in oklab, var(--foreground) 6%, var(--popover)); }

  :global(.dark) .shelf:focus-within .card { --lit: 100%; }

  .hull { fill: color-mix(in oklab, var(--foreground) 13%, var(--background)); }
  .left { fill: color-mix(in oklab, var(--foreground) 3%, var(--background)); }
  .right { fill: color-mix(in oklab, var(--foreground) 7%, var(--background)); }
  .lit { fill: none; stroke: var(--glint); stroke-width: 4; opacity: 0.14; }
  :global(.dark) .lit { opacity: 0.75; }
</style>
