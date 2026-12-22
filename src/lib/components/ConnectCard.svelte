<script>
  /**
   * The frame of the connect page and of the launcher: the mark pressed into the
   * page, a raised card (a field, a list, a bar), a strip tucked under it, and
   * the source tiles. While browsing the list has one height, so nothing moves
   * between tabs or when a scan finishes late. While typing it is as tall as its
   * matches; the card's top edge stays where it is either way.
   *
   * `form` is the same card around a form: no mark or tiles, its top edge fixed
   * and as tall as its fields, which scroll inside it once the window is full.
   */

  /**
   * @type {{
   *   field: import('svelte').Snippet, children: import('svelte').Snippet, bar?: import('svelte').Snippet,
   *   strip: import('svelte').Snippet, sources?: import('svelte').Snippet, typing?: boolean, form?: boolean,
   * }}
   */
  let { field, children, bar, strip, sources, typing = false, form = false } = $props()
</script>

{#snippet card()}
  <div class="shelf flex min-h-0 flex-col">
    <div class="card flex min-h-0 flex-col text-popover-foreground">
      {@render field()}
      {@render children()}
      {#if bar}<div class="flex h-14 shrink-0 items-center gap-1.5 px-3">{@render bar()}</div>{/if}
    </div>
    <div class="flex min-h-13 shrink-0 items-center gap-3 py-2.5 ps-5 pe-3">{@render strip()}</div>
  </div>
{/snippet}

{#if form}
  <div class="backdrop flex min-h-0 flex-1 flex-col px-6 pt-[max(var(--app-titlebar-h),9vh)] pb-6">
    <div class="mx-auto flex min-h-0 w-full max-w-[42rem] flex-col">{@render card()}</div>
  </div>
{:else}
<div class="backdrop flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-6">
  <!-- my-auto, not justify-center: in a window too short for it the page scrolls
       from the top instead of losing the mark off the edge. -->
  <div class="mx-auto my-auto w-full max-w-[42rem] pt-2 pb-[clamp(1rem,5vh,4rem)]">
    <!-- The logo, as three shades of the page. -->
    <svg viewBox="50 28 300 344" class="mark mx-auto mb-8 h-18 w-auto [@media(max-height:43rem)]:hidden" aria-hidden="true">
      <path class="hull" d="M200 32 345 116V284L200 368 55 284V116Z" />
      <path class="left" d="M82 132 200 200V336L82 268Z" />
      <path class="right" d="M200 200 318 132V268L200 336Z" />
      <path class="lit" d="M55 284 200 368 345 284" />
    </svg>

    <div class="stage">{@render card()}</div>
    <!-- Typing searches every source, so there is none to pick. -->
    <div class={['mt-8', typing && 'invisible']}>{@render sources?.()}</div>
  </div>
</div>
{/if}

<style>
  /* Light from above, enough to lift the card off the page. */
  .backdrop {
    --list-h: clamp(8.5rem, calc(100vh - 36rem), 13.75rem);
    background-image: radial-gradient(56rem 34rem at 50% 0%, color-mix(in oklab, var(--foreground) 5%, transparent), transparent);
  }
  /* Holds the browsing height (field 3.75, bar 3.5, strip 3.25) while the card
     inside is shorter. */
  .stage { min-height: calc(var(--list-h) + 10.5rem); }

  /* The bar's pills are 12px in from the edge with a 16px radius: 28px outside. */
  .shelf, .card { border-radius: 28px; }
  /* One shadow, and none in the dark themes, where the lit edge already lifts the
     card. Without a GPU the engine blurs a shadow again on every keystroke:
     --elevate-3 here took a frame from 23ms to 49ms. */
  .shelf { background: color-mix(in oklab, var(--foreground) 5%, var(--background)); box-shadow: 0 12px 32px -8px oklch(0 0 0 / 0.16); }
  .card { --edge: 20%; position: relative; background: var(--popover); }
  /* A step lighter than a menu in the dark themes: the card is the page's one
     raised thing and has to come off a near-black canvas. */
  :global(.dark) .shelf { background: color-mix(in oklab, var(--foreground) 1%, var(--popover)); box-shadow: none; }
  :global(.dark) .card { --edge: 30%; background: color-mix(in oklab, var(--foreground) 6%, var(--popover)); }
  /* The edge catches light along the top and bottom and loses it round the
     corners, which a border of one colour can't do. */
  .card::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: 1;
    border-radius: inherit;
    padding: 1px;
    pointer-events: none;
    background: linear-gradient(
      to right,
      color-mix(in oklab, var(--foreground) 8%, transparent),
      color-mix(in oklab, var(--foreground) var(--edge), transparent) 14% 86%,
      color-mix(in oklab, var(--foreground) 8%, transparent)
    );
    mask: linear-gradient(#000 0 0) content-box exclude, linear-gradient(#000 0 0);
  }

  .hull { fill: color-mix(in oklab, var(--foreground) 13%, var(--background)); }
  .left { fill: color-mix(in oklab, var(--foreground) 3%, var(--background)); }
  .right { fill: color-mix(in oklab, var(--foreground) 7%, var(--background)); }
  .lit { fill: none; stroke: color-mix(in oklab, var(--foreground) 24%, var(--background)); stroke-width: 3; }
</style>
