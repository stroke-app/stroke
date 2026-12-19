<script>
  import Smartphone from "@lucide/svelte/icons/smartphone";
  import Power from "@lucide/svelte/icons/power";
  import PowerOff from "@lucide/svelte/icons/power-off";
  import Copy from "@lucide/svelte/icons/copy";
  import Check from "@lucide/svelte/icons/check";
  import RotateCcw from "@lucide/svelte/icons/rotate-ccw";
  import ShieldCheck from "@lucide/svelte/icons/shield-check";
  import { toast } from "$lib/components/ui/sonner/toast.svelte.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import { cn } from "$lib/utils.js";
  import { pairPhoneLink } from "$lib/api.js";
  import { account } from "$lib/stores/account.js";
  import { phoneAccess, startPhoneAccess, stopPhoneAccess, resetPhonePairing, registerOnAccount } from "$lib/phone-access.svelte.js";

  let { open = $bindable(false) } = $props();

  const APP_URL = "https://github.com/stroke-app/stroke-mobile/releases/latest";

  let toggling = $state(false);
  let confirmReset = $state(false);
  let copied = $state(false);
  let pairQr = $state("");
  /** @type {{ url: string, qr: string, expiresAt: number, withKey: boolean } | null} */
  let signIn = $state(null);
  let signInBusy = $state(false);
  let now = $state(Date.now());

  const signedIn = $derived(!!$account?.signed_in);

  // Each time the panel opens, try to (re)save the host on the account: sync
  // may have been unlocked since it started.
  $effect(() => {
    if (open && phoneAccess.on && signedIn) void registerOnAccount();
  });

  $effect(() => {
    if (!open) {
      confirmReset = false;
      signIn = null;
    }
  });

  // The pairing QR follows the link (it changes on reset).
  $effect(() => {
    const link = phoneAccess.on ? phoneAccess.link : "";
    if (!link) { pairQr = ""; return; }
    let live = true;
    void qrDataUri(link).then((uri) => { if (live) pairQr = uri; });
    return () => { live = false; };
  });

  // The sign-in code's countdown ticks only while it is on screen.
  $effect(() => {
    if (!signIn) return;
    const timer = setInterval(() => {
      now = Date.now();
      if (signIn && now >= signIn.expiresAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  });

  /** @param {string} text */
  async function qrDataUri(text) {
    const QRCode = (await import("qrcode")).default;
    const svg = await QRCode.toString(text, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#000000", light: "#ffffff" } });
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  }

  async function toggle() {
    toggling = true;
    try {
      if (phoneAccess.on) stopPhoneAccess();
      else await startPhoneAccess();
    } finally {
      toggling = false;
    }
  }

  // The confirm step lapses by itself, so a stray click later can't reset.
  $effect(() => {
    if (!confirmReset) return;
    const t = setTimeout(() => (confirmReset = false), 4000);
    return () => clearTimeout(t);
  });

  async function reset() {
    if (!confirmReset) { confirmReset = true; return; }
    confirmReset = false;
    await resetPhonePairing();
    if (phoneAccess.error) toast.error(phoneAccess.error);
    else toast.success("New pairing. Phones paired before have lost access.");
  }

  async function copyLink() {
    await navigator.clipboard.writeText(phoneAccess.link);
    copied = true;
    setTimeout(() => { copied = false; }, 2000);
  }

  async function showSignIn() {
    signInBusy = true;
    try {
      const l = await pairPhoneLink();
      now = Date.now();
      signIn = { ...l, qr: await qrDataUri(l.url) };
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      signInBusy = false;
    }
  }

  async function openAppPage() {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(APP_URL).catch(() => {});
  }

  const expired = $derived(!!signIn && now >= signIn.expiresAt);
  const remaining = $derived.by(() => {
    if (!signIn) return "";
    const s = Math.max(0, Math.round((signIn.expiresAt - now) / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  });

  const statusText = $derived(
    !phoneAccess.on ? "Off" : phoneAccess.status === "online" ? "Online" : phoneAccess.status === "connecting" ? "Connecting" : "Offline, retrying",
  );
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="w-full max-w-xl gap-0 overflow-hidden rounded-2xl border-border/60 p-0 sm:max-w-xl">

    <div class="flex items-center gap-3 border-b border-border/40 px-6 py-5 pr-12">
      <Smartphone class="size-5 shrink-0 text-muted-foreground" />
      <div class="flex min-w-0 flex-col gap-1">
        <Dialog.Title class="text-ui-xl font-semibold leading-none tracking-tight text-foreground">
          Phone access
        </Dialog.Title>
        <Dialog.Description class="text-ui-sm leading-snug text-muted-foreground">
          Browse this computer's databases with the Stroke app, from anywhere, while Stroke is open.
        </Dialog.Description>
      </div>
    </div>

    <div class="flex flex-col overflow-y-auto" style="max-height: 70vh">

      <!-- The switch and the relay state. -->
      <div class="flex items-center gap-2 border-b border-border/30 px-6 py-4">
        <div class="flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-lg border border-border/40 bg-muted/20 px-3">
          <span
            class={cn(
              "size-1.5 shrink-0 rounded-full",
              !phoneAccess.on ? "bg-muted-foreground/40" : phoneAccess.status === "online" ? "bg-success" : "bg-warning",
            )}
            aria-hidden="true"
          ></span>
          <span class="min-w-0 flex-1 truncate text-ui-sm text-foreground/85">
            {phoneAccess.on ? (phoneAccess.hostName || "This computer") : "Phones can't reach this computer"}
          </span>
          <span class={cn("shrink-0 text-ui-2xs font-medium", phoneAccess.on && phoneAccess.status === "online" ? "text-success" : "text-muted-foreground")}>
            {statusText}
          </span>
        </div>
        <Button
          type="button"
          variant={phoneAccess.on ? "ghost" : "default"}
          size="lg"
          class={cn("w-28 shrink-0", phoneAccess.on && "bg-muted/50 text-foreground hover:bg-destructive/15 hover:text-destructive dark:hover:bg-destructive/15")}
          disabled={toggling}
          onclick={() => void toggle()}
        >
          {#if toggling}
            <span class="size-3 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent"></span>
            {phoneAccess.on ? "Turning off" : "Turning on"}
          {:else if phoneAccess.on}
            <PowerOff class="size-3.5 shrink-0" data-icon="inline-start" />
            Turn off
          {:else}
            <Power class="size-3.5 shrink-0" data-icon="inline-start" />
            Turn on
          {/if}
        </Button>
      </div>

      {#if phoneAccess.error}
        <p class="border-b border-border/30 px-6 py-3 text-ui-xs leading-snug text-destructive" role="alert">{phoneAccess.error}</p>
      {/if}

      {#if phoneAccess.on}
        <!-- Pair by QR: works with or without an account. -->
        <div class="flex gap-5 border-b border-border/30 px-6 py-5">
          <div class="flex size-36 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white p-1.5">
            {#if pairQr}
              <img src={pairQr} alt="Pairing QR code for this computer" class="size-full" />
            {:else}
              <div class="size-full animate-pulse rounded-md bg-black/10" aria-hidden="true"></div>
            {/if}
          </div>
          <div class="flex min-w-0 flex-1 flex-col gap-2">
            <p class="text-ui-sm font-medium text-foreground">Pair a phone</p>
            <ol class="flex list-decimal flex-col gap-1 pl-4 text-ui-xs leading-snug text-muted-foreground">
              <li>
                Install the
                <button type="button" class="text-foreground underline underline-offset-2 hover:text-primary" onclick={() => void openAppPage()}>Stroke app</button>
                on your phone.
              </li>
              <li>Tap Scan and point it at this code.</li>
            </ol>
            <p class="text-ui-xs leading-snug text-muted-foreground">The phone keeps the pairing. It works again whenever Stroke is open here.</p>
            <div class="mt-auto flex flex-wrap items-center gap-1.5">
              <Button type="button" variant="ghost" size="sm" class="bg-muted/50" onclick={() => void copyLink()}>
                {#if copied}<Check class="size-3.5 shrink-0 text-success" data-icon="inline-start" />{:else}<Copy class="size-3.5 shrink-0" data-icon="inline-start" />{/if}
                Copy link
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                class={cn("bg-muted/50", confirmReset && "bg-destructive/15 text-destructive hover:bg-destructive/20 hover:text-destructive")}
                onclick={() => void reset()}
              >
                <RotateCcw class="size-3.5 shrink-0" data-icon="inline-start" />
                {confirmReset ? "Cut off every phone?" : "Reset pairing"}
              </Button>
            </div>
          </div>
        </div>
      {/if}

      <!-- Sign a phone in to the account: hosts on it show up there. -->
      <div class="flex flex-col gap-3 border-b border-border/30 px-6 py-5">
        <div class="flex items-center gap-3">
          <div class="flex min-w-0 flex-1 flex-col gap-0.5">
            <p class="text-ui-sm font-medium text-foreground">Sign in a phone</p>
            <p class="text-ui-xs leading-snug text-muted-foreground">
              {#if !signedIn}
                Sign in to Stroke here first. A signed-in phone lists every computer and server on your account.
              {:else if phoneAccess.on && phoneAccess.onAccount}
                This computer is on your account, so a signed-in phone lists it without scanning.
              {:else if phoneAccess.on}
                Unlock sync on this computer to list it on your account.
              {:else}
                The phone signs in as {$account?.user?.email ?? "you"}. Turn on phone access to list this computer there.
              {/if}
            </p>
          </div>
          {#if signedIn && !signIn}
            <Button type="button" size="sm" class="shrink-0" disabled={signInBusy} onclick={() => void showSignIn()}>Show code</Button>
          {/if}
        </div>
        {#if signIn}
          <div class="flex items-center gap-4 rounded-lg border border-border/40 bg-muted/20 p-3">
            <div class={cn("size-28 shrink-0 overflow-hidden rounded-md bg-white p-1 transition-opacity", expired && "opacity-15")}>
              <img src={signIn.qr} alt="Sign-in QR code for the Stroke app" class="size-full" />
            </div>
            <div class="flex min-w-0 flex-1 flex-col gap-1">
              <p class="text-ui-xs leading-snug text-muted-foreground">
                Scan it with the Stroke app. It works once.
                {signIn.withKey ? "Your sync key goes along, encrypted, so the phone needs no passphrase." : "The phone asks for your sync passphrase once."}
              </p>
              <div class="flex items-center gap-2">
                {#if expired}
                  <span class="text-ui-xs text-muted-foreground">Expired</span>
                  <Button type="button" size="sm" class="ml-auto" disabled={signInBusy} onclick={() => void showSignIn()}>New code</Button>
                {:else}
                  <span class="font-mono text-ui-xs tabular-nums text-muted-foreground">{remaining}</span>
                  <Button type="button" variant="ghost" size="sm" class="ml-auto" onclick={() => (signIn = null)}>Hide</Button>
                {/if}
              </div>
            </div>
          </div>
        {/if}
      </div>

      <div class="flex items-start gap-2.5 px-6 py-4">
        <ShieldCheck class="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <p class="text-ui-xs leading-snug text-muted-foreground">
          Read-only. A phone sees your saved SQL connections by name and can open one, then browse tables and run SELECT queries. Passwords stay on this computer. Traffic goes through stroke.click end-to-end encrypted: the key is only in the QR code.
        </p>
      </div>
    </div>
  </Dialog.Content>
</Dialog.Root>
