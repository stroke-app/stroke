<script>
  import LoaderCircle from "@lucide/svelte/icons/loader-circle";
  // Fallback shown while a lazy tab chunk downloads, so switching to a tab for
  // the first time fades to a smooth spinner over the app background instead of
  // a blank flash. Fills its container with zero layout shift.
  let { label = "" } = $props();

  const message = $derived(label || "Loading…");

  let shown = $state(false);
  $effect(() => {
    const t = setTimeout(() => (shown = true), 160);
    return () => clearTimeout(t);
  });
</script>

<div
  class="flex min-h-0 flex-1 flex-col items-center justify-center bg-panel"
  role="status"
  aria-live="polite"
  aria-busy="true"
>
  <div class="flex flex-col items-center gap-2.5 transition-opacity duration-150" class:opacity-0={!shown}>
    <span class="relative grid size-6 shrink-0 place-items-center" aria-hidden="true">
      <span class="absolute inset-0.5 rounded-full border-2 border-muted-foreground/20"></span>
      <LoaderCircle class="size-6 animate-spin text-foreground/80" />
    </span>
    <span class="font-mono text-ui-xs text-muted-foreground">{message}</span>
  </div>
</div>
