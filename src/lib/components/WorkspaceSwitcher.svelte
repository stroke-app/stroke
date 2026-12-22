<script>
  // The active workspace, and a menu to switch, create one, or open the
  // Workspaces manager. Each workspace shows its WorkspaceMark (a solid square
  // in its colour with its initial). Counts are its connections, from the full
  // saved list. `mark` is the tile alone, for the title bar; `pill` adds the
  // name, for the connect card's field. `onclosed` takes the focus back when the
  // menu, or a dialog opened from it, closes.
  import { workspaces, activeWorkspaceId, setActiveWorkspace, inWorkspace } from '$lib/stores/workspaces.js'
  import WorkspaceDialog from './WorkspaceDialog.svelte'
  import WorkspaceMark from './WorkspaceMark.svelte'
  import WorkspacesManager from './WorkspacesManager.svelte'
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu/index.js'
  import { cn } from '$lib/utils.js'
  import ChevronsUpDown from '@lucide/svelte/icons/chevrons-up-down'
  import Check from '@lucide/svelte/icons/check'
  import Plus from '@lucide/svelte/icons/plus'
  import Settings2 from '@lucide/svelte/icons/settings-2'

  /**
   * @type {{
   *   connections?: { workspaceId?: string | null }[],
   *   onchanged?: () => void,
   *   look?: 'mark' | 'pill',
   *   onclosed?: () => void,
   *   class?: string,
   * }}
   */
  let { connections = [], onchanged = () => {}, look = 'pill', onclosed, class: className = '' } = $props()

  const active = $derived($workspaces.find((w) => w.id === $activeWorkspaceId) ?? $workspaces[0])
  const count = $derived(active ? inWorkspace(connections, active.id, $workspaces).length : 0)
  let menuOpen = $state(false)
  let dialogOpen = $state(false)
  let managerOpen = $state(false)
  let editing = $state(/** @type {import('$lib/stores/workspaces.js').Workspace | null} */ (null))

  /** "1 connection", "40 connections". @param {number} n */
  const countLabel = (n) => `${n} connection${n === 1 ? '' : 's'}`

  /** @param {import('$lib/stores/workspaces.js').Workspace | null} w */
  function openDialog(w) {
    editing = w
    dialogOpen = true
  }

</script>

<DropdownMenu.Root bind:open={menuOpen}>
  <DropdownMenu.Trigger
    class={cn(
      'group flex min-w-0 shrink-0 items-center rounded-full text-left outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
      look === 'mark'
        ? 'size-[calc(26px*var(--app-scale))] justify-center'
        : 'h-8 gap-2 bg-foreground/[0.06] ps-1.5 pe-2.5 hover:bg-foreground/[0.1] data-[state=open]:bg-foreground/[0.12]',
      className,
    )}
    title={`Workspace: ${active?.name ?? ""} · ${countLabel(count)}`}
    aria-label={`Workspace: ${active?.name ?? ""}, ${countLabel(count)}. Switch workspace`}
  >
    <!-- The same mark here and in the menu, so a tile always means one workspace. -->
    <WorkspaceMark
      workspace={active}
      size={look === 'mark' ? 'chrome' : 'sm'}
      class={look === 'mark' ? 'group-hover:brightness-110 group-hover:ring-2 group-hover:ring-foreground/15 group-data-[state=open]:ring-2 group-data-[state=open]:ring-foreground/25' : ''}
    />
    {#if look === 'pill'}
      <span class="min-w-0 truncate text-ui-sm font-medium text-foreground">{active?.name}</span>
      <ChevronsUpDown class="size-3 shrink-0 text-muted-foreground" />
    {/if}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content
    align="end"
    sideOffset={8}
    class="min-w-64 rounded-2xl p-1.5"
    onCloseAutoFocus={(e) => {
      if (!onclosed) return
      e.preventDefault()
      // bits-ui also calls this once while it opens.
      if (!menuOpen && !dialogOpen && !managerOpen) onclosed()
    }}
  >
    {#each $workspaces as w (w.id)}
      {@const on = w.id === $activeWorkspaceId}
      <DropdownMenu.Item onSelect={() => { setActiveWorkspace(w.id); onchanged() }} class="h-9 gap-2.5 rounded-lg px-2">
        <WorkspaceMark workspace={w} size="sm" />
        <span data-slot="menu-label" class={cn('min-w-0 flex-1 truncate', on && 'text-foreground')}>{w.name}</span>
        <span data-slot="command-trailing" class="ml-auto flex shrink-0 items-center gap-1.5 pl-3">
          <span class="text-ui-xs tabular-nums text-muted-foreground" title={countLabel(inWorkspace(connections, w.id, $workspaces).length)}>{inWorkspace(connections, w.id, $workspaces).length}</span>
          <Check class={cn('size-3.5 shrink-0', on ? 'text-foreground' : 'invisible')} />
        </span>
      </DropdownMenu.Item>
    {/each}
    <DropdownMenu.Separator />
    <DropdownMenu.Item onSelect={() => openDialog(null)} class="h-9 gap-2.5 rounded-lg px-2">
      <span class="flex size-5 shrink-0 items-center justify-center text-muted-foreground"><Plus class="size-3.5 shrink-0" /></span>
      <span data-slot="menu-label" class="min-w-0 flex-1 truncate">New workspace</span>
    </DropdownMenu.Item>
    <DropdownMenu.Item onSelect={() => (managerOpen = true)} class="h-9 gap-2.5 rounded-lg px-2">
      <span class="flex size-5 shrink-0 items-center justify-center text-muted-foreground"><Settings2 class="size-3.5 shrink-0" /></span>
      <span data-slot="menu-label" class="min-w-0 flex-1 truncate">Manage workspaces</span>
    </DropdownMenu.Item>
  </DropdownMenu.Content>
</DropdownMenu.Root>

<WorkspaceDialog bind:open={dialogOpen} workspace={editing} {onchanged} {onclosed} />
<WorkspacesManager bind:open={managerOpen} {connections} {onchanged} {onclosed} />
