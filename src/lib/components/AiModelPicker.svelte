<script>
  import { untrack } from 'svelte'
  import Settings2 from '@lucide/svelte/icons/settings-2'
  import ChevronDown from '@lucide/svelte/icons/chevron-down'
  import Sparkles from '@lucide/svelte/icons/sparkles'
  import SquareTerminal from '@lucide/svelte/icons/square-terminal'
  import Search from '@lucide/svelte/icons/search'
  import Star from '@lucide/svelte/icons/star'
  import Route from '@lucide/svelte/icons/route'
  import HardDrive from '@lucide/svelte/icons/hard-drive'
  import Waypoints from '@lucide/svelte/icons/waypoints'
  import SlidersHorizontal from '@lucide/svelte/icons/sliders-horizontal'
  import Check from '@lucide/svelte/icons/check'
  import * as Popover from '$lib/components/ui/popover/index.js'
  import BrandIcon from '$lib/components/BrandIcon.svelte'
  import { hasBrand } from '$lib/brand-icons.js'
  import { cn } from '$lib/utils.js'
  import {
    aiProfiles,
    activeProfileId,
    setActiveProfile,
    useAgentProfile,
    PROVIDERS,
    PROVIDER_MODELS,
  } from '$lib/stores/ai-settings.js'
  import { localAgents, refreshLocalAgents, profileAgent, agentPrefs, EFFORTS, AGENTS_WITH_EFFORT } from '$lib/local-agents.js'

  let {
    /** @type {() => void} */
    onopenSettings = () => {},
  } = $props()

  /**
   * One pickable model, whether a saved HTTP profile or an agent CLI's model.
   * @typedef {{ key: string, group: string, label: string, provider: string, brand: string, tag: string, note: string, active: boolean, pick: () => void }} Entry
   * @typedef {{ key: string, label: string }} Group
   */

  const FAVORITES_KEY = 'stroke:ai-favorite-models'

  /** @returns {Set<string>} */
  function loadFavorites() {
    try {
      const raw = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]')
      return new Set(Array.isArray(raw) ? raw.map(String) : [])
    } catch {
      return new Set()
    }
  }

  let open = $state(false)
  let query = $state('')
  let favorites = $state(loadFavorites())
  let highlight = $state(0)
  /** Set once the highlight is moved by hand (keys, pointer, typing). Until
   *  then it follows the current model, whose row can arrive after the picker
   *  opens: the local agents (Claude Code, Codex) are looked up on open, and
   *  the highlight sat on Stroke Free above them. */
  let highlightMoved = false
  $effect(() => {
    if (!open || highlightMoved) return
    const i = flat.findIndex((e) => e.active)
    if (i >= 0 && i !== untrack(() => highlight)) highlight = i
  })
  let searchEl = $state(/** @type {HTMLInputElement | null} */ (null))
  /** The agent whose setup command was just copied. */
  let copied = $state('')

  /** @param {string} key */
  function toggleFavorite(key) {
    const next = new Set(favorites)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    favorites = next
    try { localStorage.setItem(FAVORITES_KEY, JSON.stringify([...next])) } catch { /* ignore */ }
  }

  const activeProfile = $derived(
    $aiProfiles.find((p) => p.id === $activeProfileId) ?? $aiProfiles[0]
  )
  const activeAgent = $derived(profileAgent(activeProfile))

  /** A mark for providers without a brand one, so no two rail icons look alike. */
  const FALLBACK_ICONS = /** @type {Record<string, any>} */ ({
    openrouter: Route,
    ollama: HardDrive,
    omniroute: Waypoints,
    custom: SlidersHorizontal,
  })

  /** The brand mark for a provider; agents borrow their maker's. @param {string} provider */
  function brandOf(provider) {
    const agent = profileAgent({ provider })
    if (agent === 'claude') return 'claude'
    if (agent === 'codex') return 'openai'
    return provider
  }

  // The chip names the model; the mark beside it already says whose it is.
  const displayName = $derived(
    !activeProfile ? 'No model'
      : activeAgent ? activeProfile.name.split(' · ').pop() ?? activeProfile.name
      : activeProfile.name
  )

  /** @param {string} provider @param {string} model */
  function tagFor(provider, model) {
    return (PROVIDER_MODELS[provider] ?? []).find((m) => m.model === model)?.tag ?? ''
  }

  /** @type {Group[]} */
  const groups = $derived.by(() => {
    /** @type {Group[]} */
    const out = []
    for (const p of $aiProfiles) {
      if (profileAgent(p) || out.some((g) => g.key === `p:${p.provider}`)) continue
      out.push({ key: `p:${p.provider}`, label: PROVIDERS.find((x) => x.id === p.provider)?.label ?? p.provider })
    }
    for (const a of $localAgents) {
      out.push({ key: `a:${a.id}`, label: a.name })
    }
    return out
  })

  /** @type {Entry[]} */
  const entries = $derived.by(() => {
    /** @type {Entry[]} */
    const out = []
    for (const p of $aiProfiles) {
      if (profileAgent(p)) continue
      const group = groups.find((g) => g.key === `p:${p.provider}`)
      out.push({
        key: `profile:${p.id}`,
        group: `p:${p.provider}`,
        label: p.name,
        provider: group?.label ?? p.provider,
        brand: p.provider,
        tag: tagFor(p.provider, p.model),
        note: '',
        active: p.id === activeProfile?.id,
        pick: () => void setActiveProfile(p.id),
      })
    }
    for (const a of $localAgents) {
      if (a.status !== 'ready') continue
      for (const m of a.models) {
        out.push({
          key: `agent:${a.id}:${m.id}`,
          group: `a:${a.id}`,
          label: m.label,
          provider: a.name,
          brand: brandOf(`agent:${a.id}`),
          tag: '',
          note: m.note,
          active: activeAgent === a.id && activeProfile?.model === m.id,
          pick: () => void useAgentProfile(a.id, a.name, m),
        })
      }
    }
    return out
  })

  /** Per provider, rows shown before "Show N more". */
  const GROUP_CAP = 6
  /** Groups expanded past the cap. */
  let expanded = $state(/** @type {Set<string>} */ (new Set()))

  /**
   * What the list shows: starred models first, then each provider's in the
   * order they were added. A search looks through every model at once.
   * @typedef {{ key: string, label: string, rows: Entry[], more: number }} Section
   */
  const sections = $derived.by(() => {
    const q = query.trim().toLowerCase()
    if (q) {
      const rows = entries.filter((e) => `${e.label} ${e.provider} ${e.tag} ${e.note}`.toLowerCase().includes(q))
      return /** @type {Section[]} */ ([{ key: 'search', label: '', rows, more: 0 }])
    }
    /** @type {Section[]} */
    const out = [{ key: 'fav', label: '', rows: entries.filter((e) => favorites.has(e.key)), more: 0 }]
    for (const g of groups) {
      const all = entries.filter((e) => e.group === g.key && !favorites.has(e.key))
      // The active model always shows, even past the cap.
      const open = expanded.has(g.key) || all.length <= GROUP_CAP + 1
      let rows = open ? all : all.slice(0, GROUP_CAP)
      const act = all.find((e) => e.active)
      if (act && !rows.includes(act)) rows = [...rows, act]
      out.push({ key: g.key, label: g.label, rows, more: all.length - rows.length })
    }
    return out
  })
  /** Every row in order, for the keyboard. */
  const flat = $derived(sections.flatMap((s) => s.rows))
  const indexOf = $derived(new Map(flat.map((e, i) => [e.key, i])))
  /** Agents that can't run yet: a line each, below what can be picked. */
  const waiting = $derived(query.trim() ? [] : $localAgents.filter((a) => a.status !== 'ready'))

  // Effort belongs to the model, so it is picked beside it (T3's Reasoning column).
  const hasEffort = $derived(!!activeAgent && AGENTS_WITH_EFFORT.has(activeAgent))
  const effortLabel = $derived(EFFORTS.find((e) => e.id === $agentPrefs.effort)?.label ?? 'Medium')
  /** Short enough for one row of five. */
  const EFFORT_SHORT = /** @type {Record<string, string>} */ ({ low: 'Low', medium: 'Med', high: 'High', xhigh: 'X-High', max: 'Max' })
  /** @param {string} id */
  function setEffort(id) {
    agentPrefs.update((p) => ({ ...p, effort: /** @type {any} */ (id) }))
  }
  /** The quiet word after a model: what it is good at, or whose it is when the
   *  name doesn't say. @param {Entry} e */
  function noteOf(e) {
    const note = e.note || (e.label === e.provider ? '' : e.provider)
    return e.label.toLowerCase().includes(note.toLowerCase()) ? '' : note
  }

  function openPicker() {
    query = ''
    copied = ''
    expanded = new Set()
    highlightMoved = false
    highlight = Math.max(0, flat.findIndex((e) => e.active))
    void refreshLocalAgents()
    queueMicrotask(() => {
      searchEl?.focus()
      document.getElementById(`ai-model-opt-${highlight}`)?.scrollIntoView({ block: 'nearest' })
    })
  }

  /** @param {Entry} e */
  function choose(e) {
    e.pick()
    open = false
  }

  /** @param {number} i */
  function moveTo(i) {
    highlightMoved = true
    highlight = i
    document.getElementById(`ai-model-opt-${i}`)?.scrollIntoView({ block: 'nearest' })
  }

  /** @param {KeyboardEvent} e */
  function onSearchKey(e) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveTo(Math.min(flat.length - 1, highlight + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveTo(Math.max(0, highlight - 1))
    } else if (e.key === 'Enter' && flat[highlight]) {
      e.preventDefault()
      choose(flat[highlight])
    }
  }

  /** @param {string} id @param {string} command */
  async function copyCommand(id, command) {
    try {
      await navigator.clipboard.writeText(command)
      copied = id
    } catch { /* ignore */ }
  }
</script>

{#snippet mark(/** @type {string} */ brand, /** @type {string} */ cls)}
  {#if hasBrand(brand)}
    <BrandIcon name={brand} class={cls} />
  {:else if brand.startsWith('agent:')}
    <SquareTerminal class={cls} />
  {:else if FALLBACK_ICONS[brand]}
    {@const Icon = FALLBACK_ICONS[brand]}
    <Icon class={cls} />
  {:else}
    <Sparkles class={cls} />
  {/if}
{/snippet}

<Popover.Popover bind:open onOpenChange={(o) => { if (o) openPicker() }}>
  <Popover.PopoverTrigger
    class="inline-flex h-8 min-w-0 shrink items-center gap-2 rounded-full px-3 text-ui-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground select-none data-[state=open]:bg-accent data-[state=open]:text-foreground outline-none focus-visible:outline-2 focus-visible:outline-ring"
    title={activeProfile ? `${activeProfile.name}${hasEffort ? ` · ${effortLabel}` : ''} · switch model` : 'Switch model'}
  >
    {@render mark(activeProfile ? brandOf(activeProfile.provider) : '', 'size-3.5 shrink-0')}
    <span class="min-w-0 max-w-48 truncate text-foreground/90">{displayName}</span>
    {#if hasEffort}<span class="shrink-0">{effortLabel}</span>{/if}
  </Popover.PopoverTrigger>

  <Popover.PopoverContent side="top" align="end" sideOffset={8} collisionPadding={12} class="flex max-h-[min(24rem,var(--bits-popover-content-available-height,70vh))] w-[22rem] flex-col overflow-hidden">
    <!-- A plain line to type on: no box inside the box. -->
    <label class="flex h-10 shrink-0 items-center gap-2.5 px-3.5">
      <Search class="size-3.5 shrink-0 text-muted-foreground" />
      <input
        bind:this={searchEl}
        bind:value={query}
        oninput={() => { highlightMoved = true; highlight = 0 }}
        onkeydown={onSearchKey}
        class="no-focus-ring min-w-0 flex-1 bg-transparent text-ui-xs text-foreground outline-none placeholder:text-muted-foreground"
        placeholder="Search models"
        aria-label="Search models"
        role="combobox"
        aria-expanded="true"
        aria-controls="ai-model-list"
        aria-autocomplete="list"
        aria-activedescendant={flat.length ? `ai-model-opt-${highlight}` : undefined}
      />
    </label>

    <!-- One list. The mark on each row says whose model it is, so a provider
         with one model doesn't need a heading of its own. -->
    <div id="ai-model-list" class="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5" role="listbox" aria-label="Models">
      {#if flat.length === 0 && !waiting.length}
        <p class="px-2 py-6 text-center text-ui-2xs text-muted-foreground">
          {query.trim() ? 'No model matches.' : 'No models yet. Add one in Manage models.'}
        </p>
      {/if}
      {#each sections as sec (sec.key)}
        {#each sec.rows as e (e.key)}
          {@const i = indexOf.get(e.key) ?? 0}
          <div
            id="ai-model-opt-{i}"
            role="option"
            tabindex="-1"
            aria-selected={i === highlight}
            aria-current={e.active ? 'true' : undefined}
            title={[e.label, e.provider, e.note || e.tag].filter(Boolean).join(' · ')}
            class={cn(
              "group flex h-8 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-2",
              i === highlight && "bg-accent",
            )}
            onmouseenter={() => { highlightMoved = true; highlight = i }}
            onclick={() => choose(e)}
            onkeydown={(ev) => ev.key === 'Enter' && choose(e)}
          >
            {@render mark(e.brand, 'size-3.5 shrink-0 text-muted-foreground')}
            <span class={cn("min-w-0 truncate text-ui-xs text-foreground", e.active && "font-medium")}>{e.label}</span>
            {#if noteOf(e)}
              <span class="min-w-0 shrink-[4] truncate text-ui-2xs text-muted-foreground">{noteOf(e)}</span>
            {/if}
            <button
              type="button"
              class={cn(
                "-me-0.5 ms-auto flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:text-foreground",
                favorites.has(e.key) ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
              )}
              aria-label={favorites.has(e.key) ? `Unstar ${e.label}` : `Star ${e.label}`}
              onclick={(ev) => { ev.stopPropagation(); toggleFavorite(e.key) }}
            >
              <Star class={cn("size-3 shrink-0", favorites.has(e.key) && "fill-current")} />
            </button>
            {#if e.active}<Check class="size-3.5 shrink-0 text-foreground" aria-hidden="true" />{/if}
          </div>
        {/each}
        {#if sec.more > 0}
          <button
            type="button"
            class="flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-ui-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            onclick={() => (expanded = new Set([...expanded, sec.key]))}
          >
            <ChevronDown class="size-3.5 shrink-0" />
            {sec.more} more from {sec.label}
          </button>
        {/if}
      {/each}
      {#each waiting as agent (agent.id)}
        <div class="flex h-8 items-center gap-2.5 px-2 text-ui-xs text-muted-foreground">
          {@render mark(brandOf(`agent:${agent.id}`), 'size-3.5 shrink-0')}
          <span class="min-w-0 truncate">{agent.name}</span>
          {#if agent.setup}
            <button
              type="button"
              class="ml-auto shrink-0 rounded-sm text-ui-2xs hover:text-foreground"
              title={`${agent.setup.command}\nRun it in a terminal, then reopen this menu.`}
              onclick={() => agent.setup && copyCommand(agent.id, agent.setup.command)}
            >{copied === agent.id ? 'Copied' : agent.status === 'missing' ? 'Copy install command' : 'Copy sign-in command'}</button>
          {:else}
            <span class="ml-auto shrink-0 text-ui-2xs">{agent.status === 'missing' ? 'Not installed' : 'Sign in first'}</span>
          {/if}
        </div>
      {/each}
    </div>

    <div class="shrink-0 border-t border-border/50 p-1.5">
      {#if hasEffort}
        <!-- Belongs to the chosen model. The words are the control: the one in
             use is dark, the rest are quiet. -->
        <div class="flex h-8 items-center justify-between px-2" role="radiogroup" aria-label="Reasoning effort">
          <span class="text-ui-xs text-muted-foreground">Reasoning</span>
          <div class="-mr-1.5 flex items-center">
            {#each EFFORTS as ef (ef.id)}
              {@const on = $agentPrefs.effort === ef.id}
              <button
                type="button"
                role="radio"
                aria-checked={on}
                title={ef.label}
                class={cn("h-6 rounded-md px-1.5 text-ui-2xs", on ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground")}
                onclick={() => setEffort(ef.id)}
              >{EFFORT_SHORT[ef.id] ?? ef.label}</button>
            {/each}
          </div>
        </div>
      {/if}
      <button
        type="button"
        class="flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-ui-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        onclick={() => { open = false; onopenSettings() }}
      >
        <Settings2 class="size-3.5 shrink-0" />
        Manage models
      </button>
    </div>
  </Popover.PopoverContent>
</Popover.Popover>
