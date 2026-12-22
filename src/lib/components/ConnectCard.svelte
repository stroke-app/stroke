<script>
  /**
   * The raised card of one step of the connect page (a field, a list or a form, a
   * bar), the strip tucked under it, and the source tiles. Drawn inside
   * `ConnectPage`, which holds everything that is the same on every step.
   *
   * The card has one size, set by the window and never by what is in it. A list or
   * a form longer than that scrolls inside. Opening a form, going back, typing and
   * changing tab move nothing, and nothing here waits for focus to look right: the
   * cursor lands a frame after a new step is drawn.
   */

  /**
   * @type {{
   *   field: import('svelte').Snippet, children: import('svelte').Snippet, bar?: import('svelte').Snippet,
   *   strip: import('svelte').Snippet, sources?: import('svelte').Snippet,
   * }}
   */
  let { field, children, bar, strip, sources } = $props()
</script>

<div class="shelf relative flex shrink-0 flex-col">
  <div data-connect-card class="card flex min-h-0 shrink-0 flex-col text-popover-foreground">
    {@render field()}
    {@render children()}
    {#if bar}<div class="flex h-14 shrink-0 items-center gap-1.5 px-3">{@render bar()}</div>{/if}
  </div>
  <div class="flex min-h-13 shrink-0 items-center gap-3 py-2.5 ps-5 pe-3">{@render strip()}</div>
</div>

{#if sources}<div data-connect-sources class="relative pt-8 pb-4">{@render sources()}</div>{/if}

<style>
  .shelf { min-height: var(--card-h); }
  /* A long message in the strip grows down, off the card. */
  .card { height: calc(var(--card-h) - 3.25rem); }

  /* The bar's pills are 12px in from the edge with a 16px radius: 28px outside. */
  .shelf, .card { border-radius: 28px; }
  /* One shadow, and none in the dark themes, where the lit edge already lifts the
     card. Without a GPU the engine blurs a shadow again on every keystroke:
     --elevate-3 here took a frame from 23ms to 49ms. */
  .shelf { background: color-mix(in oklab, var(--foreground) 6%, var(--background)); box-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 9%, transparent), 0 16px 32px -16px color-mix(in oklab, var(--foreground) 26%, transparent); }
  /* The edge catches light along the top and bottom and loses it round the
     corners, with the accent on top. It is a background under a clear border: as a
     masked overlay it made every keystroke redraw the card, 15ms on Linux. The
     part near the pointer is ConnectPage's. */
  .card {
    --face: var(--popover);
    --edge: 10%;
    --lit: 14%;
    position: relative;
    border: 1px solid transparent;
    background:
      linear-gradient(var(--face), var(--face)) padding-box,
      radial-gradient(20rem 14rem at 50% 0%, color-mix(in oklab, var(--glint) var(--lit), transparent), transparent) border-box,
      linear-gradient(
        to right,
        color-mix(in oklab, var(--foreground) 8%, transparent),
        color-mix(in oklab, var(--foreground) var(--edge), transparent) 14% 86%,
        color-mix(in oklab, var(--foreground) 8%, transparent)
      ) border-box,
      linear-gradient(var(--face), var(--face)) border-box;
  }
  /* A step lighter than a menu in the dark themes: the card is the page's one
     raised thing and has to come off a near-black canvas. */
  :global(.dark) .shelf { background: color-mix(in oklab, var(--foreground) 1%, var(--popover)); box-shadow: none; }
  :global(.dark) .card { --edge: 30%; --lit: 100%; --face: color-mix(in oklab, var(--foreground) 6%, var(--popover)); }

</style>
