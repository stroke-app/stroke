<script>
  import { formatApiCall } from '$lib/dynamo-json.js'
  import { Button } from '$lib/components/ui/button/index.js'
  import { isNightly } from '$lib/build-track.js'
  import { rowPrimaryKey, samePrimaryKey, requireMatchingPrimaryKey, patchCommittedRows } from '$lib/staged-row-keys.js'
  import { valuesEqual } from '$lib/cell-format.js'
  import { sqlFamily, SQL_SNIPPETS } from '$lib/sql-complete-data.js'
  import { spannerIsPg } from '$lib/sql-ident.js'
  import ArrowLeft from '@lucide/svelte/icons/arrow-left'
  import { onMount, onDestroy, untrack, tick } from 'svelte'
  import { panelMotionOff, slidePanel, settlePanel, openPanel, closePanel, beginPanelResize, endPanelResize } from '$lib/panel-motion.js'
  import { fade } from 'svelte/transition'
  import { traceInteraction, tracePoint, traceMark } from '$lib/perf.js'
  import { couchAdapter, cassandraAdapter, elasticAdapter, firestoreAdapter, convexAdapter, mongoAdapter, neo4jAdapter, influxAdapter, uriHost } from '$lib/doc-adapters.js'
  import { queryLanguageFor } from '$lib/ai-query-languages.js'
  import { setQueryEngine } from '$lib/ai-query-engine.js'
  import { isSystemSchema } from '$lib/system-schemas.js'
  import { revealApp, isRevealed } from '$lib/app-reveal.js'
  import { setReadOnly, readOnlyMode } from '$lib/stores/read-only.js'
  import { isWriteSql, sqlRunEffects, stripSqlComments } from '$lib/sql-write.js'
  import { parseWrite, runWithUndo, undoDialect, keepUndo, getUndo, dropUndo, revertSummary } from '$lib/sql-undo.js'
  import { bumpObjects } from '$lib/stores/sidebar-objects.svelte.js'
  import ConnectOverlay from './ConnectOverlay.svelte'
  import Database from '@lucide/svelte/icons/database'
  import Boxes from '@lucide/svelte/icons/boxes'
  import FileCode2 from '@lucide/svelte/icons/file-code-2'
  import Terminal from '@lucide/svelte/icons/terminal'
  import LayoutTemplate from '@lucide/svelte/icons/layout-template'
  import { cn, errorText, connectFailureText } from '$lib/utils.js'
  import Command from '@lucide/svelte/icons/command'
  import Keyboard from '@lucide/svelte/icons/keyboard'
  import Code2 from '@lucide/svelte/icons/code-2'
  import ShieldCheck from '@lucide/svelte/icons/shield-check'
  import ScrollText from '@lucide/svelte/icons/scroll-text'
  import BarChart2 from '@lucide/svelte/icons/bar-chart-2'
  import LayoutDashboard from '@lucide/svelte/icons/layout-dashboard'
  import GitBranch from '@lucide/svelte/icons/git-branch'
  import GitCompare from '@lucide/svelte/icons/git-compare'
  import History from '@lucide/svelte/icons/history'
  import Search from '@lucide/svelte/icons/search'
  import { bindingFor } from '$lib/stores/keybindings.js'
  import Gauge from '@lucide/svelte/icons/gauge'
  import Network from '@lucide/svelte/icons/network'
  import { createHotkey } from '@tanstack/svelte-hotkeys'
  import { createCommandHotkey, matchesCommand } from '$lib/command-hotkey.js'
  import { IS_MAC } from '$lib/shortcuts.js'
  import { detectOs } from '$lib/platform.js'
  import { isTypingTarget } from '$lib/focus-search.js'
  import { slashFocusTarget } from '$lib/slash-focus.js'
  import { offerUndo } from '$lib/undo-toast.js'
  import QuitHint from './QuitHint.svelte'
  import { appRelationColumns, appFkAutoExpandJson, cycleTheme, restorePreviousTheme, isCurrentThemeDark, loadSettings, appPaginationMode, appVimMode, appAutoSaveQueries, appStreamResults, appSqlUndo, appSqlEditor, appAiInTab, increaseZoom, decreaseZoom, resetZoom, updateSettings } from '$lib/stores/settings.js'
  import { requireUnlock } from '$lib/stores/app-lock.js'
  import { isTextEntryTarget, setVimSubMode } from '$lib/vim/vim.js'
  import { normalizeColumn, columnType } from '$lib/column.js'
  import {
    loadAiMode, saveAiMode, loadHiddenCols, saveHiddenCols,
    loadInfiniteScroll, saveInfiniteScroll,
  } from '$lib/stores/table-prefs.js'
  import { toast } from '$lib/components/ui/sonner/toast.svelte.js'
  import { selectAllInFocus } from '$lib/select-all.js'
  import Sidebar from './Sidebar.svelte'
  import TabBar from './TabBar.svelte'
  import PaneLayout from './PaneLayout.svelte'
  import ResizeHandle from './ResizeHandle.svelte'
  import * as PaneTree from '$lib/pane-layout.js'
  import TabLoading from './TabLoading.svelte'
  import TableToolbar from './TableToolbar.svelte'
  // TableJsonView / TableTextView are NOT imported here: both reach the CodeMirror
  // editor and its languages statically, which would drag them into the boot
  // chunk even though neither view is on screen until the user picks that data
  // view mode. They load via {#await import()} at their (already guarded) call
  // sites below, exactly like MapPage / EntityRelationPage.
  import TableRecordView from './TableRecordView.svelte'
  // AiChat / AiSidebar (large, pull in marked + shiki) are loaded lazily the first time
  // the AI panel is opened - see the {#await import()} blocks below.
  import { terminalDockOpen as terminalDockStore } from '$lib/stores/redis-nav.js'
  import NewTabPage from './NewTabPage.svelte'
  import TableLoadError from './TableLoadError.svelte'
  import { requestShare, sharesPageRequest, chartTitle, shareRequest, rowsToJson as rowsToJsonValue } from '$lib/share-flow.js'
  import MySharesDialog from './MySharesDialog.svelte'
  import Icon from './Icon.svelte'
  import CreateSchemaDialog from './CreateSchemaDialog.svelte'
  import { genSelectStar } from '$lib/sql-generate.js'
  import { qualifiedTable } from '$lib/dml-preview.js'
  import { pluginState, pluginEnabledIn } from '$lib/stores/plugins.js'
  import { loadTableViews, saveTableViews } from '$lib/stores/table-views.js'
  import { loadSqlDraft, saveSqlDraft, loadSqlTabs, saveSqlTabs } from '$lib/stores/sql-draft.js'
  import { tabsToStore, loadOpenTabs, saveOpenTabs, PAGE_KINDS } from '$lib/stores/open-tabs.js'
  import { planSave, savedQueryFor, sqlTabsToStore } from '$lib/sql-saving.js'
  import { nextUntitledName } from '$lib/query-folders.js'
  import { buildBatchUpdateSql } from '$lib/sql-batch-update.js'
  import { buildSearchQuery, searchOptionsSupported, supportedSearchOptions } from '$lib/search-options.js'
  import KeyboardShortcutsDialog from './KeyboardShortcutsDialog.svelte'
  import LeaderPanel from './LeaderPanel.svelte'
  import { requestChat } from '$lib/stores/ai-chat-bridge.js'
  import { aiChatKey, chatBelongsTo } from '$lib/ai-chat-key.js'
  import { crashReportFields } from '$lib/crash-report.js'
  import UpdateDialog from './UpdateDialog.svelte'
  import TransferDialog from './TransferDialog.svelte'
  import StatusBar from './StatusBar.svelte'
  import DisconnectDialog from './DisconnectDialog.svelte'
  import SwitchDatabaseDialog from './SwitchDatabaseDialog.svelte'
  import DropDatabaseDialog from './DropDatabaseDialog.svelte'
  import DatabaseInfoDialog from './DatabaseInfoDialog.svelte'
  import { CatalogCache, catalogKey, connectionPrefix } from '$lib/catalog-cache.js'
  import { whenIdle } from '$lib/idle.js'
  import { studioEngine as studioEngineFor } from '$lib/studio-share.js'
  import { rowKey as shareRowKeyOf } from '$lib/share-presence.js'
  import { account } from '$lib/stores/account.js'
  import { refreshExternalPlugins, stopAllExternalPlugins } from '$lib/plugins/external/host.js'
  import {
    dbAdminKind,
    createDatabaseSql,
    dropDatabaseSql,
    terminateSessionsSql,
    sessionCountSql,
    canForceDrop,
    databaseInfoSql,
    databaseInfoRows,
  } from '$lib/database-admin.js'
  // NotebookEditor (pulls Monaco via SqlCell + marked via MarkdownCell) is lazy-loaded
  // at its render site so notebooks don't drag those into the startup bundle.
  //
  // The keep-alive tab pages - SearchPage, SchemaTimelinePage, SchemaPage,
  // BackupPage, LogsPage, InstanceInsightsPage, ObjectsPage, RedisKeyspacePage -
  // are lazy-loaded at their render sites for the same reason. Each is already
  // behind an `{#if …EverOpened}` guard, so a static import only ever meant
  // "ship this page's code to every user at boot whether or not they open it".
  // They are warmed during idle below, so opening one is still instant.
  // Monaco-backed pages (DataDiffPage, OrmRunner, SecurityPage, JsonViewerPage, SqlConsole)
  // are loaded lazily at their render sites so the Monaco editor stays out of the
  // startup bundle until the user actually opens a SQL / ORM / JSON / diff / security tab.
  // Heavy feature pages (echarts / mermaid / swapy / xyflow+dagre) are loaded lazily
  // the first time their tab is opened - see the {#await import()} blocks below.
  // This keeps those large libraries out of the startup bundle and idle memory.
  import AlertTriangle from '@lucide/svelte/icons/triangle-alert'
  import { setConnRoute,
    disconnectPostgres,
    prewarmDns,
    listSchemas,
    listTables,
    getTableRowCounts,
    getTableRows,
    getTableLandmarks,
    startTableMirror,
    resultWindow,
    resultDrop,
    countTableRows,
    searchIndexStatus,
    createSearchIndex,
    liveStart,
    liveStop,
    getTableColumnStructure,
    getSchemaColumnStructure,
    getIncomingForeignKeys,
    executeSql,
    executeSqlMulti,
    executeSqlStream,
    resultSort,
    txBegin,
    txExecute,
    txStatus,
    txOpenSessions,
    txCommit,
    txRollback,
    inspectSql,
    txExecuteQuiet,
    executeDdl,
    updateTableCell,
    fetchCellValue,
    deleteTableRows,
    insertTableRow,
    applyTableChanges,
    toggleDevtools,
    mcpStart,
    mcpStop,
    mcpUpdateConnections,
    geoOverview,
  } from '$lib/api.js'
  import { StoredResultView } from '$lib/stored-result-view.js'
  import {
    createTableTab,
    createKindTab,
    createSqlTab,
    createDdlTab,
    createWelcomeTab,
    createSchemaTab,
    createOrmTab,
    createOrmSchemaTab,
    findOrmSchemaTab,
    createSecurityTab,
    createLogsTab,
    createTerminalTab,
    createInsightsTab,
    createAdvisorTab,
    createGolfTab,
    findInsightsTab,
    findAdvisorTab,
    findGolfTab,
    createObjectsTab,
    findObjectsTab,
    createRedisTab,
    findRedisTab,
    createDynamoTab,
    findDynamoTab,
    createDocsTab,
    findDocsTab,
    createExtensionsTab,
    findExtensionsTab,
    createMapTab,
    findMapTab,
    createExtensionDetailTab,
    findExtensionDetailTab,
    createJsonTab,
    createBackupTab,
    createChartsTab,
    createDashboardTab,
    createErdTab,
    findErdTab,
    createDiagramsTab,
    findDiagramsTab,
    createSearchTab,
    findSearchTab,
    createNotebookTab,
    createSchemaTimelineTab,
    findSchemaTimelineTab,
    createDataDiffTab,
    findDataDiffTab,
    createMigrationsTab,
    findMigrationsTab,
    createLicenseTab,
    createAiTab,
    findAiTab,
    findLicenseTab,
    createShortcutsTab,
    findShortcutsTab,
    createSharesTab,
    findSharesTab,
    createQueriesTab,
    findQueriesTab,
    findTableTab,
    findSchemaTab,
    findOrmTab,
    findSecurityTab,
    findLogsTab,
    findTerminalTab,
    findBackupTab,
    findJsonTab,
    findChartsTab,
    findDashboardTab,
    findLastTableTab,
    tableTabTitle,
    cycleTabIndex,
    cloneTableTabState,
    cloneSqlTabState,
  } from '$lib/studio-tabs.js'
  import {
    pendingChangesCount,
    clearPendingChanges,
    anyPendingChanges,
  } from '$lib/stores/pending-table-edits.js'
  import { createNotebook, deserializeNotebook } from '$lib/notebook.js'
  import { openNotebookFile } from '$lib/api.js'
  import { formatCompactCount, normalizeTableRowCount } from '$lib/table-list.js'
  import { humanizeDbError } from '$lib/db-error-text.js'
  import { focusTrap } from '$lib/actions/focus-trap.js'
  import {
    MAX_PAGE_SIZE,
    fetchLimitFor,
    PAGE_SIZE_ALL,
    pageWithInsertedRow,
    DEFAULT_PAGE_SIZE,
    saveDefaultPageSize,
    loadDefaultPageSize,
    activeFilters,
    filtersApiSignature,
    filtersForApi,
    sortForApi,
    buildSelectSql,
    readRowsResponse,
  } from '$lib/table-query.js'
  import {
    windowRows,
    residentRows,
    WINDOW_PROBE,
    WINDOW_ROWS_DEFAULT,
    WINDOW_THRESHOLD,
    measureRowBytes,
    pickWindowRows,
    pickMirrorPage,
    SCREENFUL_FIRST_BYTES,
    seekKeyFor,
    adjacentWindowAnchor,
    shouldWindow,
    stableWindowOrder,
    windowKeepCount,
    viewportRead,
    fillMissingRows,
    requireFullWindow,
    shrinkWindowRows,
    windowsFullyCovered,
  } from '$lib/row-window.js'
  import { readExportRows } from '$lib/table-export-rows.js'
  import { cloneSelection, sortedIndices } from '$lib/row-selection.js'
  import { connectionHealth } from '$lib/connection-health.js'
  import { WindowRequests } from '$lib/window-requests.js'
  import {
    buildForeignKeyFilters,
    buildReverseForeignKeyFilters,
    findForeignKeyForColumn,
    normalizeForeignKeys,
  } from '$lib/foreign-key-nav.js'
  import {
    loadLayout, saveLayout, sidebarSideStore, setSidebarSide,
    TERMINAL_DOCK_MIN, TERMINAL_DOCK_DEFAULT, TERMINAL_DOCK_CONTENT_MIN, clampTerminalDockHeight,
  } from '$lib/stores/layout.js'
  import {
    getLastConnection,
    withSecrets,
    getLastSchema,
    loadSavedConnections,
    newConnectionId,
    removeConnection,
    setConnectionGroup,
    setLastConnectionId,
    setLastSchema,
    wasDisconnected,
    setWasDisconnected,
    upsertConnection,
    engineFamily,
    refreshConnectionsFromDisk,
  } from '$lib/stores/connections.js'
  import { mergeExactCopies } from '$lib/stores/connection-copies.js'
  import { workspaces, activeWorkspaceId, setActiveWorkspace, workspaceOf } from '$lib/stores/workspaces.js'
  import { engineSupports, engineLabel, isKeyValue } from '$lib/db-capabilities.js'
  import { engineId } from '$lib/connection-provider.js'
  import * as Dialog from '$lib/components/ui/dialog/index.js'
  import {
    connectPostgres,
    connectSqlite,
    connectD1,
    connectLibSql,
    connectMysql,
    connectClickhouse,
    connectPosthog,
    connectDuckdb,
    connectMssql,
    connectOracle,
    connectRedis,
    connectDynamo,
    connectCouch,
    connectElastic,
    terminalClient,
    elasticRequest,
    elasticImport,
    couchRequest,
    connectCassandra,
    connectNeo4j,
    connectInflux,
    influxMeasurements,
    influxDescribe,
    influxPage,
    neo4jLabels,
    neo4jDescribe,
    neo4jPage,
    neo4jSave,
    neo4jDelete,
    connectFirestore,
    connectConvex,
    convexCall,
    connectSpanner,
    connectBigquery,
    connectOdbc,
    connectSnowflake,
    connectMongo,
    mongoCollections,
    mongoCount,
    docUseSchema,
    mongoDescribe,
    mongoFind,
    mongoSave,
    mongoDelete,
    mongoExplain,
    mongoSchema,
    mongoIndexes,
    mongoCreateIndex,
    mongoDropIndex,
    mongoUpdateField,
    mongoAggregate,
    pickImportFile,
    mongoImportPreview,
    mongoImport,
    firestoreRequest,
    cassandraTables,
    cassandraDescribe,
    cassandraPage,
    cassandraSave,
    cassandraDelete,
    listIndexes,
    listEnums,
    listFunctions,
    pingConnection,
    listTriggers,
    listSequences,
    truncateTable,
    dropTable,
    cloneDatabase,
    initSampleDb,
    getTableDdl,
  } from '$lib/api.js'
  import {
    remapNullableRowIndex,
    remapRowIndexSet,
  } from '$lib/table-row-indices.js'
  import { rowsToCsv, rowsToJson, rowsToCsvAsync, rowsToJsonAsync, rowsToSql, rowsToTsv, rowsToMarkdown, rowsToJsonl, saveExportFile, buildExportFilename, exportRows as exportRowsAs } from '$lib/export.js'
  import {
    recordQueryExecution,
    listQueryHistory,
    listSavedQueries,
    createSavedQuery,
    saveQueryOnce,
    updateSavedQuery,
  } from '$lib/stores/query-history.js'
  import { recordActivity } from '$lib/stores/activity-log.js'
  import { loadRecentTabs, pushRecentTab, removeRecentTab, clearRecentTabs } from '$lib/stores/recent-tabs.js'
  import { installInputShortcuts } from '$lib/input-shortcuts.js'
  import { listenMcpActivity } from '$lib/stores/activity-log.js'
  import Kbd from './Kbd.svelte'
  import TitleBar from './TitleBar.svelte'
  import { savedCharts, updateChart, switchChartsConnection } from '$lib/stores/saved-charts.js'
  import { switchDiagramsConnection } from '$lib/stores/saved-diagrams.js'
  import { dashboards, activeDashboardId, switchDashboardsConnection } from '$lib/stores/dashboards.js'
  import { isNetworkError, connectionErrorKind } from '$lib/utils.js'
  import { get } from 'svelte/store'
  import { virtualColumnsStore } from '$lib/stores/virtual-columns.js'

  /** @typedef {import('$lib/studio-tabs.js').StudioTab} StudioTab */
  /** @typedef {import('$lib/studio-tabs.js').TableTabState} TableTabState */
  /** @typedef {import('$lib/studio-tabs.js').SqlTabState} SqlTabState */
  /** @typedef {import('$lib/table-query.js').TableSort} TableSort */
  /** @typedef {import('$lib/table-query.js').TableFilter} TableFilter */
  /** @typedef {import('$lib/foreign-key-nav.js').ForeignKeyInfo} ForeignKeyInfo */

  const SEARCH_DEBOUNCE_MS = 150
  // Per-table column metadata is tiny (an array of column defs), so we can cache a
  // lot of it. A high cap means revisiting a table almost never re-fetches columns
  // on-demand - which is what caused a visible flicker on switch-back when the old
  // 60-entry limit evicted earlier tables in a large schema.
  const COLUMNS_CACHE_MAX = 400

  /** @param {Map<string, unknown>} map @param {string} key @param {unknown} value */
  function lruSet(map, key, value) {
    if (map.has(key)) map.delete(key)
    map.set(key, value)
    if (map.size > COLUMNS_CACHE_MAX) map.delete(/** @type {string} */ (map.keys().next().value))
  }

  const ONBOARDING_KEY = 'stroke:onboarded'
  const SAMPLE_SEEDED_KEY = 'stroke:sample-seeded'
  const SAMPLE_DB_ID = 'stroke:sample-sqlite'
  let showOnboarding = $state(false)

  // Dev-only: Alt+Shift+O resets and re-shows the onboarding. Dead code in prod.
  // Matched on e.code: on macOS Option+Shift+O types "Ø", so a key-based
  // matcher never saw an "O".
  if (import.meta.env.DEV && typeof window !== 'undefined') {
    window.addEventListener('keydown', (e) => {
      if (!(e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyO')) return
      e.preventDefault()
      e.stopPropagation()
      try { localStorage.removeItem(ONBOARDING_KEY) } catch {}
      showOnboarding = true
    }, true)
  }

  let connection = $state(null)
  /** @type {boolean} - true when the DB went away mid-session */
  let connectionLost = $state(false)
  /** The last health ping's round trip, in ms (null before the first). */
  let dbLatencyMs = $state(/** @type {number | null} */ (null))
  /** The computer has no network at all (navigator.onLine). */
  let offline = $state(typeof navigator !== 'undefined' ? !navigator.onLine : false)
  $effect(() => {
    const on = () => {
      offline = false
      if (connectionLost) void silentReconnect()
      else if (!document.hidden) void pingNow()
    }
    const off = () => { offline = true }
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  })
  /** @type {ReturnType<typeof connectionHealth> | undefined} */
  let health
  function pingNow() {
    return health?.check()
  }
  /**
   * The connect has painted its first screen (catalog, sidebar, restored tabs).
   * Warm-ups wait for it: the chunk warmer and the hidden terminal dock used to
   * start the moment `connection` was set and compete with that first render,
   * holding a 10 ms database answer behind ~300 ms of parsing.
   */
  let connectSettled = $state(true)
  /** Last session's tabs are being put back (see onConnected). */
  let restoringTabs = $state(false)
  let autoConnecting = $state(false)
  /** Name of the connection the overlay is waiting on. */
  let autoConnectName = $state('')
  /** Overlay verb: resuming the last session reads "Reconnecting", every other
   *  path (switching database, Docker, sample) is a fresh "Connecting". */
  let autoConnectVerb = $state('Connecting')

  /**
   * Raise the full-screen connect overlay. Always name the connection being
   * dialled - the name is what tells the user which database they are waiting
   * on, and a stale one during a switch says the wrong database entirely.
   * @param {string} name
   * @param {'Connecting' | 'Reconnecting'} [verb]
   */
  /** Longest a startup reconnect keeps the window hidden before showing the overlay. */
  const RECONNECT_REVEAL_MS = 700
  /** Set by the startup reconnect: reveal the page once the tables have loaded. */
  let revealOnTables = $state(false)
  $effect(() => {
    if (revealOnTables && connection && !loadingTables) revealApp()
  })

  // The launch overlay used to drop the moment `connection` was set, which is
  // also the moment the whole studio mounts: one long render that froze the
  // overlay's fade half way. It now stays opaque until the studio has painted
  // (two frames after the connection lands), then fades over a ready screen.
  const overlayWanted = $derived(autoConnecting && !connection)
  /** Startup has decided what to open, so the connect page is not built under a reconnect. */
  let booted = $state(false)
  /** No database open and none on its way: the window is the connect page. */
  const connectHome = $derived(booted && !connection && !autoConnecting)
  let overlayHeld = $state(false)
  $effect(() => {
    if (overlayWanted) {
      overlayHeld = true
      return
    }
    if (!untrack(() => overlayHeld)) return
    let raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => { overlayHeld = false }) })
    return () => cancelAnimationFrame(raf)
  })

  function beginConnectOverlay(name, verb = 'Connecting') {
    autoConnectName = name ?? ''
    autoConnectVerb = verb
    autoConnecting = true
  }

  /**
   * Saved connections are often named `db@full.rds.host.name` - too long to read
   * in the connect overlay. Keep the database and the host's first label.
   * @param {string} name
   */
  function shortConnLabel(name) {
    const at = name.lastIndexOf('@')
    const label = at === -1 ? name : `${name.slice(0, at)}@${name.slice(at + 1).split('.')[0]}`
    return label.length > 44 ? `${label.slice(0, 43)}…` : label
  }
  /** Set by the overlay's Cancel so a late-landing connect doesn't yank the user back. */
  let autoConnectCancelled = false

  /** Give up on the startup reconnect and let the user choose a connection instead. */
  async function cancelAutoConnect() {
    autoConnectCancelled = true
    autoConnecting = false
    autoConnectOffline = false
    reconnectGen++
    showConnectionModal = true
    try { await disconnectPostgres() } catch { /* nothing to tear down */ }
  }

  // ── The startup reconnect, and the network going away under it ──────────
  /** Bumped per attempt: an attempt overtaken by a retry drops its outcome. */
  let reconnectGen = 0
  /** The connection the startup reconnect is for, so a retry can redo it. */
  let reconnectTarget = /** @type {any} */ (null)
  /** No network, and the reconnect is waiting for it (the overlay says so). */
  let autoConnectOffline = $state(false)
  /** Whether this machine has no network and the connection needs one. @param {any} c */
  function offlineFor(c) {
    return typeof navigator !== 'undefined' && navigator.onLine === false && !isLocalConnection(c)
  }
  /** A database on this machine: a file, or a server on localhost. @param {any} c */
  function isLocalConnection(c) {
    if (!c) return true
    if (c.type === 'sqlite' || c.type === 'duckdb' || c.filePath) return true
    return /^(localhost|127\.\d+\.\d+\.\d+|::1|\[::1\])$/i.test(String(c.host ?? '').trim()) && !c.ssh
  }
  // The network left mid-reconnect: stop dialling and wait. It came back: try
  // again at once, without anyone pressing anything.
  $effect(() => {
    if (!autoConnecting || autoConnectVerb !== 'Reconnecting') return
    const offline = () => {
      if (!reconnectTarget || isLocalConnection(reconnectTarget)) return
      reconnectGen++
      autoConnectOffline = true
      void disconnectPostgres().catch(() => {})
    }
    const online = () => {
      if (autoConnectOffline && reconnectTarget && !autoConnectCancelled) void reconnectLast(reconnectTarget)
    }
    window.addEventListener('offline', offline)
    window.addEventListener('online', online)
    return () => {
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', online)
    }
  })

  /** Reconnect to the last connection, on launch. @param {any} last */
  async function reconnectLast(last) {
    const gen = ++reconnectGen
    reconnectTarget = last
    autoConnectOffline = false
    beginConnectOverlay(last.name ?? '', 'Reconnecting')
    // No network and a database across it: say so and wait for the network,
    // instead of dialling into nothing for 20s and opening the dialog on a
    // "Nothing answered" that only meant the Wi-Fi was off.
    if (offlineFor(last)) { autoConnectOffline = true; revealApp(); return }
    // Its password comes from the keychain, which startup did not wait for.
    Object.assign(last, await withSecrets(last))
    // A warm reconnect and its table list land in a few hundred ms. Revealing
    // on the overlay meant three screens in that time - "Reconnecting", an empty
    // shell with a skeleton sidebar, then the tables - which is the startup
    // flicker. Stay hidden until the tables are in (the effect watching
    // `revealOnTables`) and only fall back to the overlay when it runs long.
    revealOnTables = true
    setTimeout(revealApp, RECONNECT_REVEAL_MS)
    // The backend already enforces its own per-engine deadlines (DNS + TCP preflight,
    // a 20s connect deadline for Postgres, HTTP timeouts for the REST engines) and
    // fails with a message the user can act on. This race is only a last-resort guard
    // for a command that never returns AT ALL, so it has to sit above those deadlines.
    // At 5s it fired first and turned every slow-but-healthy wake-up into "not
    // connected" - serverless Postgres (Neon, and Prisma/Supabase pooler cold starts)
    // autosuspends and takes 3-15s to come back, which is why resuming one meant
    // reconnecting by hand on nearly every launch.
    /** @param {Promise<unknown>} p */
    const withTimeout = (p) => Promise.race([
      p,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Connection timed out')), 45_000)),
    ])
    try {
      if (last.type === 'sqlite') await withTimeout(connectSqlite(last))
      else if (last.type === 'd1') await withTimeout(connectD1(last))
      else if (last.type === 'libsql') await withTimeout(connectLibSql(last))
      else if (last.type === 'mysql' || last.type === 'mariadb') await withTimeout(connectMysql(last))
      else if (last.type === 'clickhouse') await withTimeout(connectClickhouse(last))
      else if (last.type === 'posthog') await withTimeout(connectPosthog(last))
      else if (last.type === 'duckdb') await withTimeout(connectDuckdb(last))
      else if (last.type === 'mssql') await withTimeout(connectMssql(last))
      else if (last.type === 'oracle') await withTimeout(connectOracle(last))
      else if (engineFamily(last.type) === 'redis') await withTimeout(connectRedis(last))
      else if (last.type === 'dynamodb') await withTimeout(connectDynamo(last))
      else if (last.type === 'couchdb') await withTimeout(connectCouch(last))
      else if (last.type === 'elasticsearch' || last.type === 'opensearch') await withTimeout(connectElastic(last))
      else if (last.type === 'cassandra') await withTimeout(connectCassandra(last))
      else if (last.type === 'neo4j') await withTimeout(connectNeo4j(last))
      else if (last.type === 'influxdb') await withTimeout(connectInflux(last))
      else if (last.type === 'firestore') await withTimeout(connectFirestore(last))
      else if (last.type === 'convex') await withTimeout(connectConvex(last))
      else if (last.type === 'spanner') await withTimeout(connectSpanner(last))
      else if (last.type === 'bigquery') await withTimeout(connectBigquery(last))
      else if (last.type === 'odbc') await withTimeout(connectOdbc(last))
      else if (last.type === 'snowflake') await withTimeout(connectSnowflake(last))
      else if (last.type === 'mongodb') await withTimeout(connectMongo(last))
      else await withTimeout(connectPostgres(last))
      // onConnected already refreshes the query stores (concurrently with the
      // catalog load) - no second fetch needed here.
      if (autoConnectCancelled || gen !== reconnectGen) { if (autoConnectCancelled) { try { await disconnectPostgres() } catch { /* ignore */ } } return }
      await onConnected(last, last.id)
    } catch {
      // Cancelled, or given up on when the network went (a retry owns it now).
      if (autoConnectCancelled || gen !== reconnectGen) return
      // Racing the timeout abandons the promise but not the backend: a connect that
      // lands after we gave up would leave a live pool behind a UI that says
      // "Not connected", and the next attempt would stack a second one on top.
      try { await disconnectPostgres() } catch { /* nothing to tear down */ }
      // The network dropped while dialling: wait for it rather than fail.
      if (offlineFor(last)) { autoConnectOffline = true; return }
      showConnectionModal = true
    } finally {
      // A retry, or the wait for the network, keeps the overlay up.
      if (gen !== reconnectGen || autoConnectOffline) { revealApp(); return }
      autoConnecting = false
      // Failed, cancelled or timed out: whatever screen is up now is final.
      revealApp()
    }
  }
  /** Assigned by ObjectsPage so ⌘F can reach its search box. */
  let objectsFocusSearch = $state(/** @type {() => void} */ (() => {}))
  let dbSearchFocusInput = $state(/** @type {() => void} */ (() => {}))
  let showConnectionModal = $state(false)
  /** Engine chosen on the welcome screen - the modal opens straight into its form. */
  let connectionModalEngine = $state('')
  /** A saved connection the dialog opens into its form (sidebar Edit…). */
  let connectionModalEditId = $state('')
  /** A connection handed over by a stroke:// link or the command line (launch.rs). */
  let connectionModalUri = $state('')
  let connectionModalName = $state('')

  // `npx strokedb`, stroke.click/studio, or `stroke postgres://…`: open the New
  // Connection dialog filled in from it. Never connects by itself - a link can
  // come from any page. Taken once on startup (a link that launched the app
  // lands before this listens) and again on each `open-request`.
  onMount(() => {
    /** @type {(() => void) | null} */
    let off = null
    let gone = false
    const take = async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      const req = /** @type {{ uri: string, name?: string | null } | null} */ (await invoke('take_open_request').catch(() => null))
      if (!req?.uri || gone) return
      // Re-opening re-runs the dialog's open effect, which reads the new string.
      showConnectionModal = false
      await tick()
      connectionModalEngine = ''
      connectionModalUri = req.uri
      connectionModalName = req.name ?? ''
      showConnectionModal = true
      revealApp()
    }
    void import('@tauri-apps/api/event')
      .then(({ listen }) => listen('open-request', () => void take()))
      .then((u) => { if (gone) u(); else off = u })
      .then(() => take())
      .catch(() => {})
    return () => { gone = true; off?.() }
  })
  /**
   * Open a link in the user's browser. In a Tauri window a plain anchor
   * navigates the webview itself - away from the app - so every outbound link
   * goes through the opener plugin, with `window.open` as the dev-server path.
   * @param {string} url
   */
  async function openExternalUrl(url) {
    try {
      const { openUrl } = await import('@tauri-apps/plugin-opener')
      await openUrl(url)
    } catch {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }
  let showDockerModal = $state(false)
  /** Local servers live in their own window; its Open button connects here. */
  async function openLocalServers() {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      const { openLocalServersWindow } = await import('$lib/local-servers.js')
      await openLocalServersWindow(getCurrentWindow().label)
    } catch (e) {
      toast.error('Could not open Local servers', { description: errorText(e) })
    }
  }
  $effect(() => {
    let off = () => {}
    let gone = false
    void import('@tauri-apps/api/event')
      .then(({ listen }) => listen('local-server-connect', (e) => {
        // Ids are stable per server: one opened before keeps what was set on
        // it since (a password for a server Stroke didn't make).
        const info = /** @type {any} */ (e.payload)
        const saved = loadSavedConnections().find((c) => c.id === info.id)
        void handleDockerConnect(saved ? { ...saved } : info)
      }))
      .then((un) => { if (gone) un(); else off = un })
      .catch(() => {})
    return () => { gone = true; off() }
  })
  let dockerInitialDb = $state(/** @type {string | null} */ (null))
  /** Bottom query-log console visibility. */
  let queryLogOpen = $state(false)
  /** When set, the ERD tab is scoped to this table + its FK-connected neighbors. */
  let erdFocusTable = $state('')
  /** The mounted per-table ERD pane, so the tab bar's Export menu can drive its
   *  diagram exports (PNG / copy PNG / SVG / Mermaid). */
  let erdPane = $state(/** @type {any} */ (null))
  /** The schema diagram tab's page, for Ctrl/⌘F. */
  let erdTabPage = $state(/** @type {any} */ (null))
  let chartPane = $state(/** @type {any} */ (null))
  let showCreateTableDialog = $state(false)
  let showCreateSchemaDialog = $state(false)
  let savedConnections = $state(loadSavedConnections())
  // Sync (src/lib/sync/runtime.js) changed the saved list from another device.
  $effect(() => {
    const reload = () => { savedConnections = loadSavedConnections() }
    window.addEventListener('stroke:connections-synced', reload)
    return () => window.removeEventListener('stroke:connections-synced', reload)
  })
  /** One row per database: exact copies in the saved list become one. @param {{ files?: boolean }} [opts] */
  async function dropCopies(opts) {
    const gone = await mergeExactCopies({ ...opts, openId: connectedSavedId }).catch(() => 0)
    if (gone) savedConnections = loadSavedConnections()
  }
  // Stroke and Stroke Nightly share the saved list: coming back to this window,
  // show what the other one added, edited or deleted in the meantime.
  $effect(() => {
    if (!('__TAURI_INTERNALS__' in window)) return
    let busy = false
    const onFocus = () => {
      if (busy) return
      busy = true
      void refreshConnectionsFromDisk()
        .then((changed) => {
          if (!changed) return
          savedConnections = loadSavedConnections()
          return dropCopies({ files: true })
        })
        .finally(() => { busy = false })
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  })
  let showSettingsModal = $state(false)
  /** Settings category to open on next (e.g. 'keybindings'); the dialog clears it. */
  let settingsSection = $state('')
  let showShortcutsModal = $state(false)
  let showInsiderModal = $state(false)
  let showAboutModal = $state(false)
  let showReportIssueDialog = $state(false)
  /**
   * The last run crashed (src-tauri/src/crash.rs left a report): offered once,
   * as a prefilled crash report, shortly after launch.
   * @type {{ title: string, body: string, details: string } | null}
   */
  let crashReport = $state(null)
  let crashReportShown = false
  onMount(() => {
    const t = setTimeout(() => {
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('take_crash_report'))
        .then((r) => {
          const c = /** @type {{ message: string, location: string, thread: string, version: string, os: string, at: number, backtrace: string } | null} */ (r)
          if (!c) return
          crashReport = crashReportFields(c)
          crashReportShown = true
          showReportIssueDialog = true
        })
        .catch(() => {})
    }, 1200)
    return () => clearTimeout(t)
  })
  $effect(() => {
    // Closed: later reports from the menu start blank again.
    if (!showReportIssueDialog && crashReportShown) {
      crashReportShown = false
      crashReport = null
    }
  })
  /** My shares (share links made on this account). */
  let showMyShares = $state(false)
  let showDisconnectDialog = $state(false)
  let showAiModelSettings = $state(false)
  // ── Dialogs loaded on first use ─────────────────────────────────────────
  // Settings, the command palette, the AI settings and a few one-off dialogs
  // were in the startup bundle (about 210KB of the 1.3MB entry) although none
  // of them shows at launch. Each now mounts the first time it opens and stays
  // mounted after, so closing keeps its exit animation. They are also fetched
  // once the window is idle (below), so the first open is still instant.
  // Keep these specifiers identical to the {#await import()} blocks in the
  // markup so Vite resolves both to the same chunk.
  // The data grid (about 400KB) is the first thing a table tab needs but
  // nothing before one opens, so it is not in the startup bundle: it loads
  // the first time a table renders, or earlier, the moment a connection
  // starts, so it is in memory by the time the rows arrive.
  /** @type {Promise<typeof import('./DataTable.svelte')> | null} */
  let dataTableModule = null
  const loadDataTable = () => (dataTableModule ??= import('./DataTable.svelte'))
  $effect(() => {
    if (connection) void loadDataTable()
  })

  const lazyDialogs = {
    settings: () => import('./SettingsDialog.svelte'),
    aiSettings: () => import('./AiSettingsDialog.svelte'),
    palette: () => import('./CommandPalette.svelte'),
    createTable: () => import('./CreateTableDialog.svelte'),
    importData: () => import('./ImportDataDialog.svelte'),
    share: () => import('./ShareDialog.svelte'),
    docker: () => import('./DockerLaunchModal.svelte'),
    // Boot: these were imported and mounted, closed, on every launch. The
    // connection dialog alone is 5,700 lines, and none of them does anything
    // until it opens (each one's effects wait on `open`).
    connection: () => import('./ConnectionModal.svelte'),
    onboarding: () => import('./Onboarding.svelte'),
    createDb: () => import('./CreateDatabaseDialog.svelte'),
    generateSql: () => import('./GenerateSqlDialog.svelte'),
    mcp: () => import('./McpPanel.svelte'),
    phone: () => import('./PhonePanel.svelte'),
    insider: () => import('./InsiderDialog.svelte'),
    about: () => import('./AboutDialog.svelte'),
    report: () => import('./ReportIssueDialog.svelte'),
  }
  let dialogMounted = $state({ settings: false, aiSettings: false, palette: false, createTable: false, importData: false, share: false, docker: false, connection: false, onboarding: false, createDb: false, generateSql: false, mcp: false, phone: false, insider: false, about: false, report: false })
  // Mount on first open; never unmount (closing keeps its animation).
  $effect(() => {
    if (connectHome) dialogMounted.connection = true
    if (showSettingsModal) dialogMounted.settings = true
    if (showAiModelSettings) dialogMounted.aiSettings = true
    if (commandOpen) dialogMounted.palette = true
    if (showCreateTableDialog) dialogMounted.createTable = true
    if (importDataOpen) dialogMounted.importData = true
    if ($shareRequest) dialogMounted.share = true
    if (showDockerModal) dialogMounted.docker = true
    if (showConnectionModal) dialogMounted.connection = true
    if (showOnboarding) dialogMounted.onboarding = true
    if (showCreateDbDialog) dialogMounted.createDb = true
    if (generateSqlOpen) dialogMounted.generateSql = true
    if (showMcpPanel) dialogMounted.mcp = true
    if (showPhonePanel) dialogMounted.phone = true
    if (showInsiderModal) dialogMounted.insider = true
    if (showAboutModal) dialogMounted.about = true
    if (showReportIssueDialog) dialogMounted.report = true
  })
  onMount(() => {
    // The palette and Settings first: they are the ones a shortcut opens.
    const order = [loadDataTable, lazyDialogs.palette, lazyDialogs.connection, lazyDialogs.settings, lazyDialogs.aiSettings, lazyDialogs.share, lazyDialogs.createTable, lazyDialogs.importData, lazyDialogs.docker, lazyDialogs.createDb, lazyDialogs.generateSql, lazyDialogs.mcp, lazyDialogs.about, lazyDialogs.report]
    let i = 0
    let cancel = () => {}
    const pump = () => {
      if (i >= order.length) return
      order[i++]().catch(() => {})
      cancel = whenIdle(pump, { timeout: 3000 })
    }
    cancel = whenIdle(pump, { timeout: 3000 })
    return () => cancel()
  })

  // ── Labs: share as a web studio ─────────────────────────────────────────
  let showStudioShare = $state(false)
  /** @type {{ link: string, write: boolean, stop: () => void, presence: ReturnType<typeof import('$lib/share-presence.js').joinPresence> } | null} */
  let studioShare = $state(null)
  let studioShareStatus = $state(/** @type {'connecting' | 'online' | 'offline'} */ ('offline'))
  /** The connection the share answers for; a switch away pauses it (isLive). */
  let studioShareConnId = ''
  const studioShareUnsupported = $derived(
    connection && !studioEngineOf(connection) ? 'The web studio shares SQL databases. Share a connection to one of those.' : '',
  )
  /** @param {any} c */
  function studioEngineOf(c) {
    return studioEngineFor(c?.type ?? dbType)
  }
  /** @param {boolean} write */
  async function startStudioShare(write) {
    stopStudioShare()
    const c = connection
    const engine = studioEngineOf(c)
    if (!c || !engine) return
    studioShareConnId = activeConnectionId ?? ''
    const { startShare } = await import('$lib/studio-share.js')
    const { engineLabel: shareLabel } = await import('$lib/connection-provider.js')
    studioShare = await startShare({
      engine,
      label: shareLabel(engineId(c)),
      name: c.name || c.database || 'Database',
      database: c.database || c.databaseId || c.dataset || c.filePath?.split(/[\\/]/).pop() || c.name || '',
      host: c.host || c.account || c.projectId || (c.dsn ? `DSN ${c.dsn}` : '') || (engine === 'sqlite' ? 'local file' : ''),
      write,
      isLive: () => !!connection && (activeConnectionId ?? '') === studioShareConnId,
      onStatus: (st) => (studioShareStatus = st),
      // A local stroke-web for testing the relay; unset in every release build.
      origin: import.meta.env.VITE_STUDIO_ORIGIN || undefined,
      // First name only: everyone with the link sees it on this side's cursor.
      me: String(get(account)?.user?.name ?? '').trim().split(/\s+/)[0] || 'Host',
    })
  }

  // ── Shared studio presence: the others' cursors on this grid ─────────────
  /** @type {import('$lib/share-presence.js').Peer[]} */
  let sharePeers = $state([])
  $effect(() => {
    const store = studioShare?.presence?.peers
    if (!store) { sharePeers = []; return }
    return store.subscribe((ps) => (sharePeers = ps))
  })
  /** This table as the web studio names it: `schema.table`. */
  const shareTableKey = $derived(studioShare && activeTable && activeTab?.kind === 'table' ? `${activeSchema || 'main'}.${activeTable}` : null)
  const sharePeersHere = $derived(shareTableKey ? sharePeers.filter((p) => p.tab === shareTableKey) : [])
  /** Primary key columns in table order, the order the web studio keys rows by. */
  const sharePkIdx = $derived(primaryKey.length ? columns.map((c, i) => (primaryKey.includes(c.name) ? i : -1)).filter((i) => i >= 0) : [])
  /** @param {number} rowIdx */
  function shareRowKey(rowIdx) {
    const row = rows[rowIdx]
    if (!row) return null
    return sharePkIdx.length ? shareRowKeyOf(sharePkIdx.map((i) => row[i])) : `#${(infiniteScroll ? 0 : currentOffset) + rowIdx}`
  }
  const hasTablePeers = $derived(sharePeersHere.length > 0)
  /** Row keys to indexes, built only while someone is on this table. */
  const shareRowIndex = $derived.by(() => {
    if (!hasTablePeers) return null
    // Track in-place window arrivals and eviction, independently of cursor motion.
    void dataVersion
    /** @type {Map<string, number>} */
    const m = new Map()
    for (const index of Object.keys(rows)) {
      const i = Number(index)
      const k = shareRowKey(i)
      if (k !== null) m.set(k, i)
    }
    return m
  })
  const gridPeers = $derived.by(() => {
    const idx = shareRowIndex
    if (!idx) return []
    const at = (/** @type {any} */ ref) => {
      if (!ref || ref.table !== shareTableKey) return null
      const rowIdx = idx.get(ref.row)
      return rowIdx === undefined ? null : { rowIdx, col: String(ref.col) }
    }
    return sharePeersHere.map((p) => {
      const pointer = at(p.pointer)
      const editing = at(p.editing)
      return {
        id: p.id,
        name: p.name,
        color: p.color,
        cell: at(p.cell),
        pointer: pointer && p.pointer ? { ...pointer, fx: Number(p.pointer.fx) || 0, fy: Number(p.pointer.fy) || 0 } : null,
        editing: editing && p.editing ? { ...editing, value: p.editing.value } : null,
      }
    })
  })
  /** This side's cell, pointer and typing, as the web studio addresses cells. @param {any} p */
  function publishGridPresence(p) {
    const presence = studioShare?.presence
    const table = shareTableKey
    if (!presence || !table) return
    const ref = (/** @type {{ rowIdx: number, col: string } | null | undefined} */ at) => {
      const row = at ? shareRowKey(at.rowIdx) : null
      return at && row !== null ? { table, row, col: at.col } : null
    }
    /** @type {Record<string, unknown>} */
    const patch = {}
    if ('cell' in p) patch.cell = ref(p.cell)
    if ('pointer' in p) { const r = ref(p.pointer); patch.pointer = r && p.pointer ? { ...r, fx: p.pointer.fx, fy: p.pointer.fy } : null }
    if ('editing' in p) { const r = ref(p.editing); patch.editing = r && p.editing ? { ...r, value: String(p.editing.value).slice(0, 500) } : null }
    presence.publish(patch)
  }
  // The others see which table this side has open. The cell, pointer and
  // typing name their table, so a switch needs no clearing: the others ignore
  // a cell on a table they aren't showing (and DataTable sends the new one).
  $effect(() => {
    const presence = studioShare?.presence
    if (!presence) return
    // The web studio names the shared console's tab `console`.
    presence.publish({ tab: onSharedConsoleTab ? 'console' : shareTableKey })
  })
  // Someone saved a change to the table on screen: show it.
  $effect(() => {
    const presence = studioShare?.presence
    if (!presence) return
    return presence.onChanged((t) => {
      if (t !== shareTableKey || editingCell || savingCell || !activeTabId || isTabBusy(activeTabId)) return
      void loadRows({ keepScroll: true })
    })
  })
  // ── The shared console: one SQL tab everyone on the link edits ──────────
  /** The binding for the console, made once per share. */
  const sharedConsoleExt = $derived(studioShare?.sharedConsole ? studioShare.sharedConsole.extension() : null)
  const onSharedConsoleTab = $derived(activeTab?.kind === 'sql' && /** @type {any} */ (activeTab).shared === true && !!studioShare?.sharedConsole)
  /** On once the editor holds the shared text: the binding assumes it does. */
  let sharedConsoleOn = $state(false)
  $effect(() => {
    if (!onSharedConsoleTab) { sharedConsoleOn = false; return }
    const text = untrack(() => studioShare?.sharedConsole?.text)
    if (!text) return
    // The tab's snapshot is stale: what the others typed meanwhile is in the
    // document. Load it, then bind on the next tick.
    untrack(() => { sqlText = text.toString() })
    const t = setTimeout(() => { sharedConsoleOn = true }, 0)
    return () => clearTimeout(t)
  })
  /** Open (or go to) the shared console tab. */
  function openSharedConsole() {
    const sc = studioShare?.sharedConsole
    if (!sc) return
    const existing = tabs.find((t) => t.kind === 'sql' && /** @type {any} */ (t).shared)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = { ...createSqlTab(sc.text.toString(), 'Shared console'), draft: false, shared: true }
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
    applySqlSnapshot(cloneSqlTabState(/** @type {SqlTabState} */ (tab.state)))
  }
  // Sharing ended: the console tab has nothing to bind to.
  $effect(() => {
    if (studioShare) return
    if (untrack(() => tabs.some((t) => /** @type {any} */ (t).shared))) {
      untrack(() => { tabs = tabs.map((t) => (/** @type {any} */ (t).shared ? { ...t, shared: false, title: 'Shared console (ended)' } : t)) })
    }
  })

  /** Tell the others this table's rows changed. */
  function announceShareChange() {
    if (shareTableKey) studioShare?.presence?.announceChanged(shareTableKey)
  }
  function stopStudioShare() {
    studioShare?.stop()
    studioShare = null
    studioShareStatus = 'offline'
  }
  // Disconnecting ends the share; so does turning the Labs switch off.
  $effect(() => {
    if (!connection && studioShare) untrack(() => stopStudioShare())
  })
  /** The Labs switch, live: the palette entry follows it. */
  let studioShareEnabled = $state(loadSettings().studioShare === true)
  $effect(() => {
    const changed = (/** @type {Event} */ e) => {
      studioShareEnabled = /** @type {CustomEvent} */ (e).detail === true
      if (!studioShareEnabled) stopStudioShare()
    }
    window.addEventListener('stroke:studio-share-changed', changed)
    return () => window.removeEventListener('stroke:studio-share-changed', changed)
  })

  let commandOpen = $state(false)
  let commandPage = $state(/** @type {'root'|'docker'|'connections'|'tables'|'pages'} */ ('root'))
  // Reset to the root view whenever the palette closes so generic openers
  // (⌘K, the status-bar button) never reopen onto a stale sub-page.
  $effect(() => { if (!commandOpen) commandPage = 'root' })

  // ── DB-type capability flags ───────────────────────────────────────────────
  // Normalize wire-compatible aliases (mariadb → mysql, cockroachdb → postgres)
  // so every capability/dialect check below keeps working unchanged.
  const dbType = $derived(engineFamily(connection?.type))
  /** Key-value engine (Redis) - swaps the whole relational UI for the keyspace page. */
  const isRedis = $derived(dbType === 'redis')
  const isDynamo = $derived(dbType === 'dynamodb')
  /** Document / wide-column engines browsed with DocBrowser. */
  const isDoc = $derived(dbType === 'couchdb' || dbType === 'cassandra' || dbType === 'firestore' || dbType === 'mongodb' || dbType === 'elasticsearch' || dbType === 'opensearch' || dbType === 'neo4j' || dbType === 'influxdb' || dbType === 'convex')
  /** Key-value and document engines have their own page and none of the relational UI. */
  const isKV = $derived(isRedis || isDynamo || isDoc)
  // AI replies on a NoSQL connection get Run buttons on blocks in its own language.
  $effect(() => {
    setQueryEngine(connection ? dbType : null)
  })
  /** The engine's adapter for DocBrowser. */
  const docAdapter = $derived(
    dbType === 'couchdb' ? couchAdapter(couchRequest)
    : dbType === 'elasticsearch' || dbType === 'opensearch' ? elasticAdapter(elasticRequest, dbType, { pick: pickImportFile, preview: mongoImportPreview, run: elasticImport })
    : dbType === 'mongodb' ? mongoAdapter({ collections: mongoCollections, describe: mongoDescribe, find: mongoFind, count: mongoCount, save: mongoSave, remove: mongoDelete, explain: mongoExplain, schema: mongoSchema, indexes: { list: mongoIndexes, create: mongoCreateIndex, drop: mongoDropIndex }, updateField: mongoUpdateField, aggregate: mongoAggregate, import: { pick: pickImportFile, preview: mongoImportPreview, run: mongoImport } })
    : dbType === 'firestore' ? firestoreAdapter(firestoreRequest, { projectId: connection?.projectId ?? '', database: connection?.database ?? '' })
    : dbType === 'convex' ? convexAdapter(convexCall)
    : dbType === 'cassandra' ? cassandraAdapter({ tables: cassandraTables, describe: cassandraDescribe, page: cassandraPage, save: cassandraSave, remove: cassandraDelete })
    : dbType === 'influxdb' ? influxAdapter({ measurements: influxMeasurements, describe: influxDescribe, page: influxPage }, connection?.version ?? '2')
    : dbType === 'neo4j' ? neo4jAdapter({ labels: neo4jLabels, describe: neo4jDescribe, page: neo4jPage, save: neo4jSave, remove: neo4jDelete })
    : null,
  )
  /** Where a document connection points, for the page footer. */
  const docWhere = $derived(
    connection?.url ?? connection?.hosts ?? (connection?.uri ? uriHost(connection.uri) : undefined)
      ?? (connection?.projectId ? `${connection.projectId}${connection.auth === 'emulator' ? ` · emulator ${connection.emulatorHost ?? ''}` : ''}` : ''),
  )
  /** Schema Explorer is useful for postgres + mysql; sqlite/d1 have no meaningful schema pages. */
  const hasSchemaExplorer = $derived(engineSupports('schemaExplorer', dbType))
  /** Pages whose data only exists on some engines - see db-capabilities.js. */
  const hasInsights = $derived(engineSupports('insights', dbType))
  const hasAdvisor = $derived(engineSupports('advisor', dbType))
  /** Security (RLS, policies, roles) is PostgreSQL-only. */
  const hasSecurity = $derived(dbType === 'postgres' && !isRedis)
  /**
   * PostGIS present on this connection - gates the Map view, which has nothing
   * to show without it. Asked once per connection: it is a single indexed
   * catalog row, and the alternative (offering Map everywhere and dead-ending on
   * a non-spatial database) is worse than one cheap query.
   */
  let geoAvailable = $state(false)
  $effect(() => {
    const conn = connection
    const pg = dbType === 'postgres'
    untrack(() => (geoAvailable = false))
    if (!conn || !pg) return
    void geoOverview()
      .then((res) => untrack(() => (geoAvailable = Boolean(res?.available))))
      .catch(() => {})
  })
  /** @type {import('./UpdateDialog.svelte').default | null} */
  let updateDialog = $state(null)
  let statusBarHasUpdate = $state(false)
  /** A manual update check is running (the sidebar button spins). */
  let checkingUpdate = $state(false)
  /** The running version, for the welcome screen's footer. */
  let appVersion = $state('')
  $effect(() => {
    import('@tauri-apps/api/app').then((m) => m.getVersion()).then((v) => (appVersion = v)).catch(() => {})
  })
  /** The update is downloaded: the status bar offers the restart. */
  let statusBarUpdateReady = $state(false)
  let sidebarOpen = $state(loadLayout().navSidebarOpen)
  let sidebarEverOpened = $state(loadLayout().navSidebarOpen)
  /** Which switchable sidebar panel is showing: 'tables' | 'connections' | 'extensions'. */
  let navSidebarPanel = $state(loadLayout().navSidebarPanel ?? 'tables')
  /** @param {string} p */
  function setSidebarPanel(p) {
    navSidebarPanel = p
    if (!sidebarOpen) sidebarOpen = true
    saveLayout({ navSidebarPanel: p, navSidebarOpen: true })
  }
  /** Which side the navigation sidebar docks to. @type {'left' | 'right'} */
  // Read through the store, not from the layout blob: the side can now be set
  // from Settings → Appearance as well as the sidebar's own context menu, and
  // both need to land in one place the shell can react to.
  const sidebarSide = $derived($sidebarSideStore)
  /** @param {'left' | 'right'} s */
  function moveSidebar(s) { setSidebarSide(s) }
  // The docked AI sidebar is switched off for now: every entry point opens the
  // full-window AI mode instead. Flip to true to bring the sidebar back.
  const AI_SIDEBAR_ENABLED = false
  let aiSidebarOpen = $state(AI_SIDEBAR_ENABLED && loadLayout().aiSidebarOpen)
  let aiSidebarEverOpened = $state(AI_SIDEBAR_ENABLED && loadLayout().aiSidebarOpen)
  let statusBarVisible = $state(loadLayout().statusBarVisible)
  let tabBarVisible = $state(loadLayout().tabBarVisible)
  let tableToolbarVisible = $state(loadLayout().tableToolbarVisible)

  // Publish the app-chrome heights as CSS vars on :root so PORTALED overlays
  // (the connection modal lives in document.body, outside this tree) can inset
  // themselves below the draggable titlebar and above the status bar - leaving
  // the window's drag region and status controls usable while the modal is open.
  $effect(() => {
    const root = document.documentElement
    // AI mode has its own chrome: the chat column's 52px header (traffic
    // lights, "History") and no status bar. Using the table view's heights there
    // left the AI header showing above inset pages (shortcuts, connections) and
    // its footer below them.
    // The title bar is 38px on macOS (the traffic lights' row) and 36px on
    // Windows and Linux at 100%, and grows with the app zoom like everything
    // under it, in AI mode too. The sidebar's top row and the inset pages use
    // the same value, so they stay level with the bar and fit their buttons.
    // On macOS the traffic lights stay where the window put them (centre ~20pt
    // down; Tauri can't move them after launch), so the row only grows as much
    // as its zoomed buttons need. Scaling it as 38px x zoom put the icons 6pt
    // below the lights at 135%.
    // Linux is 32px: with the tab row under it, 36px read as a tall header
    // beside GNOME's own windows. Windows keeps 36px for its caption buttons.
    root.style.setProperty('--app-titlebar-h', IS_MAC ? 'max(38px, calc(24px * var(--app-scale, 1) + 8px))' : detectOs() === 'linux' ? 'calc(32px * var(--app-scale, 1))' : 'calc(36px * var(--app-scale, 1))')
    // The status bar is h-8, growing cleanly with app zoom.
    root.style.setProperty('--app-statusbar-h', !aiMode && statusBarVisible ? 'calc(var(--spacing) * 8)' : '0px')
  })
  // Width for the loading-fallback shell, so the spinner fills a properly-sized
  // sidebar panel (matching saved width) instead of a zero-width strip while the
  // lazy AiSidebar chunk downloads.
  const aiSidebarFallbackWidth = loadLayout().aiSidebarWidth

  /** @type {StudioTab[]} */
  let tabs = $state([])
  // Recently-closed tabs (most-recent last), for Reopen Closed Tab (Ctrl/⌘+Shift+T).
  // Stores lightweight descriptors, not live tab objects; capped so it can't grow.
  let closedTabStack = $state(/** @type {any[]} */ ([]))
  const CLOSED_TAB_STACK_MAX = 20
  let activeTabId = $state(/** @type {string | null} */ (null))

  // ── Split-pane / editor-group layout ─────────────────────────────────────
  // `paneRoot` is a binary split tree whose leaves ("groups") reference tab ids
  // from the flat `tabs` array above. The FOCUSED group's active tab is kept in
  // sync with the global `activeTabId`, so the existing data pipeline (columns,
  // rows, loadRows, handleSaveCell, …) drives whatever the focused pane shows.
  // Background panes render read-only snapshots from each tab's own `tab.state`.
  /** @type {import('$lib/pane-layout.js').PaneNode | null} */
  let paneRoot = $state(null)
  let activeGroupId = $state(/** @type {string | null} */ (null))
  /** Tab id currently being dragged (drives the split drop targets). */
  let dragTabId = $state(/** @type {string | null} */ (null))
  /** Number of panes (groups) in the layout - drives the focused-pane accent. */
  const paneCount = $derived(paneRoot ? PaneTree.allGroups(paneRoot).length : 0)
  /** Floating drag preview position + label (follows the cursor). */
  let dragGhost = $state(/** @type {{ x: number, y: number, title: string } | null} */ (null))
  /** Current drop target under the cursor: which pane + which edge. */
  let dropTarget = $state(/** @type {{ groupId: string, edge: import('$lib/pane-layout.js').DropEdge } | null} */ (null))

  /** Which edge of a pane the cursor is over (drives the split direction / hint). */
  function edgeFromPoint(/** @type {number} */ x, /** @type {number} */ y, /** @type {DOMRect} */ r) {
    const fx = (x - r.left) / r.width
    const fy = (y - r.top) / r.height
    const E = 0.25
    if (fx < E) return /** @type {const} */ ('left')
    if (fx > 1 - E) return /** @type {const} */ ('right')
    if (fy < E) return /** @type {const} */ ('top')
    if (fy > 1 - E) return /** @type {const} */ ('bottom')
    return /** @type {const} */ ('center')
  }

  /** @param {string} id */
  function beginTabDrag(id) {
    dragTabId = id
    const t = tabs.find((tab) => tab.id === id)
    dragGhost = { x: 0, y: 0, title: t?.title ?? 'Tab' }
    dropTarget = null
  }
  /** @param {number} x @param {number} y */
  function moveTabDrag(x, y) {
    if (!dragTabId) return
    dragGhost = { x, y, title: dragGhost?.title ?? '' }
    const el = /** @type {Element | null} */ (document.elementFromPoint(x, y))
    const group = el?.closest('[data-pane-group]') ?? null
    if (!group) { dropTarget = null; return }
    const groupId = group.getAttribute('data-pane-group')
    if (!groupId) { dropTarget = null; return }
    dropTarget = { groupId, edge: edgeFromPoint(x, y, group.getBoundingClientRect()) }
  }
  function endTabDrag() {
    const target = dropTarget
    // handleDropZone reads dragTabId, so call it before clearing.
    if (target && dragTabId) handleDropZone(target.groupId, target.edge)
    dragTabId = null
    dragGhost = null
    dropTarget = null
  }

  /** @type {import('$lib/stores/recent-tabs.js').RecentTab[]} */
  let recentTabs = $state([])

  let schemas = $state([])
  let activeSchema = $state('public')
  // $state.raw: a large schema is thousands of table objects, and deep $state
  // proxies every one of them plus every field. Nothing mutates a table in
  // place - the list is always replaced wholesale (including the rowCount
  // backfill, which rebuilds it with .map) - so the proxies bought nothing and
  // cost a walk of the whole list on load plus a proxy hop on every read from
  // Sidebar's and CommandPalette's filter/map passes.
  let tables = $state.raw([])
  let indexes = $state([])
  /** @type {{ name: string, values: string[] }[]} */
  let enums = $state([])
  /** @type {{ name: string, tableName: string, timing: string, events: string, functionName: string, enabled: boolean }[]} */
  let triggers = $state([])
  /** @type {{ name: string, dataType: string, startValue: number, minValue: number, maxValue: number, increment: number, cycle: boolean, ownedBy: string|null }[]} */
  let sequences = $state([])
  /** @type {'data' | 'structure'} */
  let tableViewMode = $state('data')
  /** How the data view renders loaded rows - sticky per tab via snapshots. */
  /** @type {'table' | 'json' | 'record' | 'text' | 'chart' | 'erd'} */
  let dataViewMode = $state(/** @type {any} */ (loadSettings().defaultDataView))
  /** @type {import('$lib/api.js').ColumnStructureRow[] | null} - loaded on demand when switching to structure view */
  let structureColumns = $state(/** @type {any[]} */ ([]))
  let loadingStructure = $state(false)
  /** Why the structure could not be read, shown in place of the column list. */
  let structureError = $state('')
  let _structureSeq = 0
  let structureSearch = $state('')
  let activeTable = $state(/** @type {string | null} */ (null))
  // Pre-filtered to the active table so the DataTable/StructureView props don't
  // recreate a filtered array on every StudioShell re-render (was a per-render
  // cost on each tab switch and keystroke).
  const activeTableIndexes = $derived(activeTable ? indexes.filter((i) => i.tableName === activeTable) : [])
  const activeTableTriggers = $derived(activeTable ? triggers.filter((t) => t.tableName === activeTable) : [])
  let tableFilter = $state('')
  let loadingTables = $state(false)

  // ── Live mode ─────────────────────────────────────────────────────────────
  // Auto-refresh the active table when its data changes. The backend polls a
  // cheap change signal (Postgres pg_stat counters / SQLite data_version). Off by
  // default; per-session, applies to the active table tab.
  let liveEnabled = $state(false)
  // Every engine with table tabs can go live. Postgres and SQLite have a cheap
  // native change signal (backend watcher); the rest poll the visible page and
  // refresh only when its rows changed.
  const liveNative = $derived(connection?.type === 'postgres' || connection?.type === 'sqlite')
  const liveSupported = $derived(!!connection)
  // Stable identity of what should be watched - only changes when the target
  // table changes, so row refetches (which replace the tab object) don't churn it.
  const liveTableKey = $derived.by(() => {
    if (!liveEnabled || !liveSupported) return ''
    const t = activeTab
    if (t?.kind !== 'table') return ''
    const s = /** @type {TableTabState} */ (t.state)
    return s?.table ? JSON.stringify([s.schema, s.table]) : ''
  })
  let _liveRefetchTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null)
  // True while the backend watcher has been stopped *because the window is
  // hidden*. Doubles as the guard that we only ever resume a watcher we paused
  // (never start one that was off), so the visibility handler can't double-start.
  let _livePausedByHide = false

  // Start/stop the backend watcher whenever the watched table (or toggle) changes.
  $effect(() => {
    const key = liveTableKey
    // No liveStop() here: when the key clears, Svelte runs the prior run's
    // cleanup (which stops the watcher) *before* re-executing this effect, so
    // the returned cleanup is the single stop path - calling it again here
    // would be a redundant double-stop.
    if (!key || !untrack(() => liveNative)) return
    const [schema, table] = JSON.parse(key)
    void liveStart(schema, table).catch((e) => {
      liveEnabled = false
      toast.error(`Live mode unavailable: ${String(e)}`)
    })
    // Stop the watcher on unmount/HMR (and before the effect re-runs for a new
    // key), so a backend watcher/trigger never leaks past this component.
    return () => { void liveStop().catch(() => {}) }
  })

  // Auto-disable when the connection can't support live mode (switched to MySQL,
  // disconnected, etc.) so the toggle never lingers in an impossible state.
  $effect(() => { if (!liveSupported && liveEnabled) liveEnabled = false })

  /**
   * Compare two fetched pages cell-by-cell so live polling stops at the first
   * difference instead of stringifying two 25k-row pages.
   * @param {any[][]} a @param {any[][]} b
   */
  function pagesDiffer(a, b) {
    if (a.length !== b.length) return true
    for (let i = 0; i < a.length; i++) {
      const ra = a[i], rb = b[i]
      if (!ra || !rb || ra.length !== rb.length) return true
      for (let j = 0; j < ra.length; j++) {
        if (!valuesEqual(ra[j], rb[j])) return true
      }
    }
    return false
  }

  // The poll for engines without a native watcher: every LIVE_POLL_MS, fetch
  // the visible page with the same search, sort and filters and apply it in
  // place when anything changed (no second transfer of the same page).
  const LIVE_POLL_MS = 3000
  $effect(() => {
    const key = liveTableKey
    if (!key || liveNative) return
    const [schema, table] = JSON.parse(key)
    let busy = false
    let cancelled = false
    const timer = setInterval(async () => {
      if (busy || document.hidden || loadingRows || editingCell || savingCell || hasAnyUnsavedChanges()) return
      if (activeTab?.kind !== 'table' || activeSchema !== schema || activeTable !== table) return
      // A windowed view (very large page) is assembled from many fetches; the
      // poll covers ordinary pages only.
      if (windowed || effectivePageSize > WINDOW_THRESHOLD || !columns.length) return
      const ownerTabId = activeTabId
      const ownerRows = rows
      const ownerOffset = currentOffset
      const ownerLimit = effectivePageSize
      const ownerSort = sortForApi(rowSort, rowSortMore)
      const ownerSig = `${predicateSig(apiSearch(rowSearch), rowFilters)}|${JSON.stringify(ownerSort)}`
      busy = true
      try {
        const { sortColumn, sortDirection, sorts } = ownerSort
        const data = await getTableRows(schema, table, ownerLimit, ownerOffset, {
          ...apiSearch(rowSearch),
          sortColumn, sortDirection, sorts,
          filters: filtersForApi(rowFilters, columns),
          includeMeta: false,
          includeCount: false,
        })
        const nowSig = `${predicateSig(apiSearch(rowSearch), rowFilters)}|${JSON.stringify(sortForApi(rowSort, rowSortMore))}`
        if (
          cancelled || !liveEnabled || liveTableKey !== key
          || activeTabId !== ownerTabId || activeSchema !== schema || activeTable !== table
          || rows !== ownerRows || loadingRows || editingCell || savingCell || hasAnyUnsavedChanges()
          || currentOffset !== ownerOffset || nowSig !== ownerSig
        ) return
        const next = data.rows ?? []
        if (pagesDiffer(next, rows)) {
          // Apply the already-fetched page directly instead of requesting it a second time.
          rows = next
          _infiniteRows = next
          rowsChanged()
          invalidateRowCount()
          saveActiveTabState()
        }
      } catch { /* a failed poll is retried next tick */ }
      finally { busy = false }
    }, LIVE_POLL_MS)
    return () => { cancelled = true; clearInterval(timer) }
  })

  /** Refetch the active table (throttled) when the backend reports a change. */
  function onLiveChange(/** @type {{ schema: string, table: string } | undefined} */ payload) {
    if (!liveEnabled || !payload) return
    if (typeof document !== 'undefined' && document.hidden) return
    const t = activeTab
    if (t?.kind !== 'table') return
    const s = /** @type {TableTabState} */ (t.state)
    if (!s || s.schema !== payload.schema || s.table !== payload.table) return
    if (editingCell || pendingEditCount > 0) return // never clobber an in-progress or staged edit
    if (_liveRefetchTimer) return // coalesce bursts
    const ownerTabId = activeTabId
    const { schema, table } = payload
    _liveRefetchTimer = setTimeout(() => {
      _liveRefetchTimer = null
      // Guard against switching tabs/tables or staging edits during the coalesce delay.
      if (
        liveEnabled
        && activeTabId === ownerTabId
        && activeTab?.kind === 'table'
        && activeSchema === schema
        && activeTable === table
        && !editingCell
        && !savingCell
        && pendingEditCount === 0
        && !(typeof document !== 'undefined' && document.hidden)
      ) {
        void loadRows({ keepScroll: true })
      }
    }, 350)
  }

  onMount(() => {
    let unlisten = () => {}
    void (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event')
        unlisten = await listen('live-change', (e) => onLiveChange(/** @type {any} */ (e.payload)))
      } catch { /* non-Tauri / web preview - no live-change events */ }
    })()
    return () => { unlisten(); if (_liveRefetchTimer) clearTimeout(_liveRefetchTimer) }
  })

  let aiMode = $state(loadAiMode())
  let aiEverOpened = $state(loadAiMode())
  $effect(() => { if (aiMode) aiEverOpened = true })
  $effect(() => { if (sidebarOpen) sidebarEverOpened = true })
  $effect(() => { if (aiSidebarOpen) aiSidebarEverOpened = true })

  // Keep Monaco-heavy tabs mounted once opened so the editor isn't destroyed on tab switch.
  let sqlEverOpened = $state(false)
  // The data grid as well: building it costs about 85 ms, paid on every return
  // from an editor or a page tab while the table area was torn down with it.
  let tableEverOpened = $state(false)
  const onTableTab = $derived(activeTab?.kind === 'table')
  let ormEverOpened = $state(false)
  let securityEverOpened = $state(false)
  let logsEverOpened = $state(false)
  /** The terminal page lives exactly as long as its tab, and its client with it. */
  /** The welcome page's tiles: six when connected (two rows of three), four otherwise and for Redis. */
  const welcomeTileCount = $derived(connection ? 6 : 4)
  /** Welcome tile icon colours: theme tokens, written out whole so Tailwind sees them. */
  const TILE_TONE = {
    info: 'text-info',
    success: 'text-success',
    primary: 'text-primary',
    warning: 'text-warning',
  }
  /** The welcome header: which database this tab is on, and where it lives. */
  let insightsEverOpened = $state(false)
  let advisorEverOpened = $state(false)
  let golfEverOpened = $state(false)
  let objectsEverOpened = $state(false)
  let redisEverOpened = $state(false)
  let dynamoEverOpened = $state(false)
  let docsEverOpened = $state(false)
  /** The collection/table the Browse page shows: the sidebar's selection. */
  /** The open document tab's collection (each docs tab keeps its own). */
  const docCollection = $derived(activeTab?.kind === 'docs' ? (/** @type {any} */ (activeTab).collection ?? '') : '')
  /** The DynamoDB table the DynamoDB page shows. */
  let dynamoTable = $state('')
  /** Engines whose sidebar schema is part of the collection's name (db.coll, keyspace.table). */
  const docQualified = $derived(dbType === 'mongodb' || dbType === 'cassandra')
  // The query editor's `db` / keyspace follows the sidebar's schema.
  $effect(() => {
    if (isDoc && activeSchema && connection) void docUseSchema(activeSchema).catch(() => {})
  })
  let extensionsEverOpened = $state(false)
  let mapEverOpened = $state(false)
  let jsonEverOpened = $state(false)
  let backupEverOpened = $state(false)
  let chartsEverOpened = $state(false)
  let dashboardEverOpened = $state(false)
  let erdEverOpened = $state(false)
  let diagramsEverOpened = $state(false)
  let searchEverOpened = $state(false)
  let schemaTimelineEverOpened = $state(false)
  let dataDiffEverOpened = $state(false)
  let migrationsEverOpened = $state(false)
  let ormSchemaEverOpened = $state(false)
  /** @type {{ focusEditor: () => void, openQuery?: (content: string) => void } | null} */
  let sqlConsoleRef = $state(null)
  /** @type {any} */
  let ormRunnerRef = $state(null)

  // ── Search options (match case / whole word / regex) ──────────────────────
  /** @type {import('$lib/search-options.js').SearchOptions} */
  let searchOptions = $state({ matchCase: false, wholeWord: false, regex: false })
  const searchOptsSupported = $derived(searchOptionsSupported(dbType))
  /** Per-option support for the current engine (gates individual toggles). */
  const searchOptsSupport = $derived(supportedSearchOptions(dbType))

  /** Translate a search term + the active options into API search params. */
  function apiSearch(/** @type {string} */ term) {
    return buildSearchQuery(term, searchOptions, dbType)
  }

  /** @param {import('$lib/search-options.js').SearchOptions} next */
  function handleSearchOptionsChange(next) {
    searchOptions = next
    if (rowSearch.trim()) {
      page = 1
      void loadRows()
    }
  }

  // ── Workflow extensions: saved views + find & replace ─────────────────────
  const savedViewsEnabled = $derived(pluginEnabledIn($pluginState, 'saved-views'))
  const findReplaceEnabled = $derived(pluginEnabledIn($pluginState, 'find-replace'))

  /** @type {import('$lib/stores/table-views.js').SavedTableView[]} */
  let savedTableViews = $state([])
  /** @type {string | null} */
  let activeTableViewId = $state(null)
  /**
   * Show find & replace. It is a sidebar panel now, not a dialog, so "open"
   * means: make sure the sidebar is visible, switch it to that panel, and put
   * the cursor in the Find field. `sidebarOpenFindReplace` is assigned by the
   * Sidebar, which owns the tab state.
   */
  let sidebarOpenFindReplace = $state(/** @type {() => void} */ (() => {}))
  /** Assigned by the Sidebar; puts its strip back on the Tables list. */
  let sidebarShowTables = $state(/** @type {() => void} */ (() => {}))
  function openFindReplacePanel() {
    if (!connection || !activeTable || columns.length === 0 || !findReplaceEnabled) return
    // `setSidebarPanel` also opens the sidebar and persists the choice, which
    // is what every other way of reaching a panel does.
    if (navSidebarPanel !== 'tables' || !sidebarOpen) setSidebarPanel('tables')
    void tick().then(() => sidebarOpenFindReplace())
  }

  $effect(() => {
    void persistConnectionId
    void activeSchema
    const t = activeTable
    savedTableViews = t ? loadTableViews(persistConnectionId, activeSchema, t) : []
    activeTableViewId = null
  })

  /** @param {string} name */
  function saveCurrentTableView(name) {
    if (!activeTable) return
    const view = {
      id: crypto.randomUUID(),
      name,
      search: rowSearch,
      filters: rowFilters.map((f) => ({ ...f })),
      sort: rowSort ? { ...rowSort } : null,
      sortMore: rowSortMore.map((s) => ({ ...s })),
      hiddenColumns: [...hiddenColumns],
      dataViewMode,
      searchOptions: { ...searchOptions },
    }
    savedTableViews = [...savedTableViews, view]
    saveTableViews(persistConnectionId, activeSchema, activeTable, savedTableViews)
    toast.success(`View "${name}" saved`)
  }

  /** @param {import('$lib/stores/table-views.js').SavedTableView} view */
  function applySavedView(view) {
    searchOptions = { matchCase: false, wholeWord: false, regex: false, .../** @type {any} */ (view).searchOptions }
    rowSearch = view.search ?? ''
    rowFilters = (view.filters ?? []).map((f) => ({ ...f }))
    rowSort = view.sort ? { ...view.sort } : null
    rowSortMore = (view.sortMore ?? []).map((s) => ({ ...s }))
    hiddenColumns = new Set(view.hiddenColumns ?? [])
    if (activeTable) saveHiddenCols(persistConnectionId, activeSchema, activeTable, hiddenColumns)
    dataViewMode = view.dataViewMode ?? /** @type {any} */ (loadSettings().defaultDataView)
    activeTableViewId = view.id
    page = 1
    void loadRows()
  }

  /** Toggle back to the unfiltered default (clears the applied view). */
  function resetTableView() {
    searchOptions = { matchCase: false, wholeWord: false, regex: false }
    rowSearch = ''
    rowFilters = []
    rowSort = null
    rowSortMore = []
    hiddenColumns = new Set()
    if (activeTable) saveHiddenCols(persistConnectionId, activeSchema, activeTable, hiddenColumns)
    dataViewMode = /** @type {any} */ (loadSettings().defaultDataView)
    activeTableViewId = null
    page = 1
    void loadRows()
  }

  /** No confirm: it goes at once and the toast offers Undo. @param {string} id */
  function deleteSavedView(id) {
    const index = savedTableViews.findIndex((v) => v.id === id)
    if (index < 0) return
    const view = savedTableViews[index]
    const scope = { conn: persistConnectionId, schema: activeSchema, table: activeTable }
    savedTableViews = savedTableViews.filter((v) => v.id !== id)
    if (activeTableViewId === id) activeTableViewId = null
    if (activeTable) saveTableViews(persistConnectionId, activeSchema, activeTable, savedTableViews)
    if (!scope.table) return
    toast.message('Saved view deleted', {
      description: view.name,
      duration: 8000,
      action: {
        label: 'Undo',
        onClick: () => {
          const here = persistConnectionId === scope.conn && activeSchema === scope.schema && activeTable === scope.table
          // Moved on to another table since: put it back in that table's list.
          const list = here ? savedTableViews : loadTableViews(scope.conn, scope.schema, scope.table)
          if (list.some((v) => v.id === id)) return
          const next = [...list.slice(0, index), view, ...list.slice(index)]
          if (here) savedTableViews = next
          saveTableViews(scope.conn, scope.schema, scope.table, next)
        },
      },
    })
  }

  /**
   * Apply find & replace edits. All edits target one column, so they collapse
   * into chunked single-statement CASE updates keyed by primary key - one or
   * two round-trips instead of one per row. ClickHouse (no standard UPDATE)
   * keeps the per-row pipeline.
   * @param {Array<{ rowIdx: number, colIdx: number, value: string }>} edits
   */
  async function handleFindReplaceApply(edits) {
    // The table is about to change under its local copy.
    dropActiveMirror()
    if (!activeTable || edits.length === 0) return
    if (dbType === 'clickhouse') {
      let done = 0
      try {
        for (const e of edits) {
          await handleSaveCell(e)
          done++
        }
        toast.success(`Replaced ${done.toLocaleString('en-US')} value${done === 1 ? '' : 's'} in ${activeTable}`)
      } catch (err) {
        toast.error(`Stopped after ${done} of ${edits.length} replacements`, { description: errorText(err) })
      }
      return
    }

    const CHUNK = 400
    let done = 0
    const _start = Date.now()
    try {
      for (let i = 0; i < edits.length; i += CHUNK) {
        const chunk = edits.slice(i, i + CHUNK)
        const sql = buildBatchUpdateSql({
          dialect: dbType,
          schema: activeSchema,
          table: activeTable,
          columns,
          primaryKey,
          rows,
          colIdx: chunk[0].colIdx,
          edits: chunk,
        })
        await executeSql(sql)
        done += chunk.length
      }
      recordActivity({ type: 'row_save', title: `Replaced ${done} values in ${activeTable}`, schema: activeSchema, table: activeTable, durationMs: Date.now() - _start, success: true })
      toast.success(`Replaced ${done.toLocaleString('en-US')} value${done === 1 ? '' : 's'} in ${activeTable}`)
    } catch (err) {
      recordActivity({ type: 'row_save', title: `Find & replace failed in ${activeTable}`, schema: activeSchema, table: activeTable, success: false, error: String(err) })
      toast.error(done ? `Stopped after ${done.toLocaleString('en-US')} of ${edits.length}` : 'Find & replace failed', { description: errorText(err) })
    }
    await loadRows({ keepScroll: true })
  }

  /**
   * Reset a table tab to its unfiltered default (tab context menu). Background
   * tabs are activated first so the reset goes through the live state and the
   * rows actually refetch.
   * @param {string} id
   */
  async function resetTableTab(id) {
    const tab = tabs.find((t) => t.id === id)
    if (!tab || tab.kind !== 'table') return
    if (id !== activeTabId) await activateTab(id)
    resetTableView()
  }

  // ── Sidebar table actions: console / generate SQL / count / copy columns ──
  /** @type {string | null} */
  let generateSqlTable = $state(null)
  let generateSqlOpen = $state(false)

  /** @param {string} tableName */
  function handleOpenTableInConsole(tableName) {
    if (isDoc && docAdapter) {
      const full = docQualified && activeSchema ? `${activeSchema}.${tableName}` : tableName
      if (aiMode) exitAiMode()
      openSqlTabWith(docAdapter.querySeed(full), `${docAdapter.consoleLabel} · ${tableName}`)
      return
    }
    if (isDynamo) {
      if (aiMode) exitAiMode()
      openSqlTabWith(`SELECT * FROM "${tableName}"`, `PartiQL · ${tableName}`)
      return
    }
    const sql = genSelectStar({ dialect: dbType, schema: activeSchema, table: tableName, columns: [], primaryKey: [] })
    if (aiMode) exitAiMode()
    void openQueryInEditor(sql)
  }

  /** @param {string} tableName */
  function handleGenerateSql(tableName) {
    generateSqlTable = tableName
    generateSqlOpen = true
  }

  /** @param {string} tableName */
  async function handleCountRows(tableName) {
    try {
      let n = await countTableRows(activeSchema, tableName)
      if (n < 0) {
        // The count command is Postgres-only (other engines return -1) - fall
        // back to a portable COUNT(*) through the regular SQL path, which every
        // driver implements. Quoting/qualification follows the grid's rules.
        const tbl = qualifiedTable({ dialect: dbType, schema: activeSchema, table: tableName })
        const res = await executeSql(`SELECT COUNT(*) FROM ${tbl}`)
        n = Number(res?.rows?.[0]?.[0])
      }
      if (!Number.isFinite(n) || n < 0) throw new Error('Count not available on this connection')
      toast.success(tableName, { description: `${n.toLocaleString('en-US')} row${n === 1 ? '' : 's'}` })
    } catch (e) {
      toast.error('Count failed', { description: errorText(e) })
    }
  }

  /** @param {string} tableName */
  async function handleCopyColumns(tableName) {
    try {
      const cols = await getTableColumnStructure(activeSchema, tableName)
      await navigator.clipboard.writeText(cols.map((c) => c.name).join(', '))
      toast.success(`Copied ${cols.length} column name${cols.length === 1 ? '' : 's'}`)
    } catch (e) {
      toast.error('Copy columns failed', { description: errorText(e) })
    }
  }

  /**
   * "Open in SQL editor" - generate a SELECT reflecting the current table view and open it in the SQL editor.
   * @param {{ run?: boolean }} [opts] run: run it there too (Ctrl+click on the toolbar button)
   */
  function openTableInSqlEditor(opts) {
    const run = opts?.run === true
    if (!activeTable) return
    const sql = buildSelectSql({
      schema: activeSchema,
      table: activeTable,
      columns,
      filters: rowFilters,
      search: rowSearch,
      sort: rowSort,
      limit: pageSize,
      engine: connection?.type ?? 'postgres',
      // Settings → SQL editor → Quote object names, Qualify tables with their schema.
      quote: get(appSqlEditor).quoteNames,
      qualify: get(appSqlEditor).qualifySchema,
    })
    if (aiMode) exitAiMode()
    void (async () => {
      await focusSqlView()
      whenRefReady(() => sqlConsoleRef, (r) => {
        r.openQuery?.(sql)
        // After the bound sqlText has the new query, so Run reads it.
        if (run) void tick().then(() => r.runEditor?.())
      })
    })()
  }

  // Auto-focus the SQL editor whenever the SQL tab becomes active. Uses whenRefReady
  // so focus still lands on the first open while the lazy SqlConsole chunk mounts.
  // After the tab's first paint, not inside the flush that shows it: on WebKit
  // CodeMirror cannot trust `preventScroll`, so its focus() reads scrollTop on
  // every ancestor, and the first read forced a layout of the tab that had only
  // just been un-hidden. That held the switch to the editor ~45ms (dev) before
  // anything painted; after the paint the layout is done and the reads are free.
  $effect(() => {
    if (activeTab?.kind !== 'sql') return
    let raf = 0, timer = 0
    raf = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        whenRefReady(() => sqlConsoleRef, (r) => { if (activeTab?.kind === 'sql') r.focusEditor?.() })
      }, 0)
    })
    return () => { cancelAnimationFrame(raf); clearTimeout(timer) }
  })

  // The ORM runner the same way: it opened with the caret nowhere, so the
  // first keys typed went to the page.
  $effect(() => {
    if (activeTab?.kind !== 'orm') return
    let raf = 0, timer = 0
    raf = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        whenRefReady(() => ormRunnerRef, (r) => { if (activeTab?.kind === 'orm') r.focusEditor?.() })
      }, 0)
    })
    return () => { cancelAnimationFrame(raf); clearTimeout(timer) }
  })

  $effect(() => {
    if (activeTab?.kind === 'sql') sqlEverOpened = true
    if (activeTab?.kind === 'table') tableEverOpened = true
    if (activeTab?.kind === 'orm') ormEverOpened = true
    if (activeTab?.kind === 'security') securityEverOpened = true
    if (activeTab?.kind === 'logs') logsEverOpened = true
    if (activeTab?.kind === 'ai') aiTabEverOpened = true
    if (activeTab?.kind === 'insights') insightsEverOpened = true
    if (activeTab?.kind === 'advisor') advisorEverOpened = true
    if (activeTab?.kind === 'golf') golfEverOpened = true
    if (activeTab?.kind === 'objects') objectsEverOpened = true
    if (activeTab?.kind === 'redis') redisEverOpened = true
    if (activeTab?.kind === 'dynamodb') dynamoEverOpened = true
    if (activeTab?.kind === 'docs') docsEverOpened = true
    if (activeTab?.kind === 'extensions') extensionsEverOpened = true
    if (activeTab?.kind === 'map') mapEverOpened = true
    if (activeTab?.kind === 'json') jsonEverOpened = true
    if (activeTab?.kind === 'backup') backupEverOpened = true
    if (activeTab?.kind === 'charts') chartsEverOpened = true
    if (activeTab?.kind === 'dashboard') dashboardEverOpened = true
    if (activeTab?.kind === 'erd') erdEverOpened = true
    // The sidebar stays as you left it on every page, the diagrams included:
    // folding it on its own took the table list away mid-task. ⌘B hides it.
    if (activeTab?.kind === 'diagrams') diagramsEverOpened = true
    if (activeTab?.kind === 'search') searchEverOpened = true
    if (activeTab?.kind === 'schema-timeline') schemaTimelineEverOpened = true
    if (activeTab?.kind === 'data-diff') dataDiffEverOpened = true
    if (activeTab?.kind === 'migrations') migrationsEverOpened = true
    if (activeTab?.kind === 'orm-schema') ormSchemaEverOpened = true
  })

  // ── Idle-based teardown of hidden heavy views ─────────────────────────────
  // Keeping every opened view mounted-but-hidden makes switching instant but
  // retains its Monaco/ECharts/canvas/observers forever, so memory grows over a
  // long session. To reclaim it, a teardown-eligible view that has been HIDDEN
  // (not the active pane) continuously past IDLE_TEARDOWN_MS gets its *EverOpened
  // flag reset to false, so the {#if} unmounts it and frees its resources.
  // Reopening re-sets the flag (via the activate effect above) and re-mounts.
  //
  // Only purely data-derived views are eligible - they hold no unpersisted user
  // input, so re-deriving on re-open is lossless. EXCLUDED (kept mounted): sql &
  // table (kept hot), and orm/json/data-diff/logs/search/redis/objects/extensions
  // which hold unpersisted user input, editor/undo state, or streaming buffers.
  const IDLE_TEARDOWN_MS = 3 * 60 * 1000 // 3 min hidden → unmount to reclaim memory
  /** Teardown-eligible views: tab kind ↔ its keep-alive flag (closures over $state). */
  const teardownViews = /** @type {const} */ ([
    { kind: 'security',        get: () => securityEverOpened,       set: (/** @type {boolean} */ v) => (securityEverOpened = v) },
    { kind: 'backup',          get: () => backupEverOpened,         set: (/** @type {boolean} */ v) => (backupEverOpened = v) },
    { kind: 'insights',        get: () => insightsEverOpened,       set: (/** @type {boolean} */ v) => (insightsEverOpened = v) },
    { kind: 'advisor',         get: () => advisorEverOpened,        set: (/** @type {boolean} */ v) => (advisorEverOpened = v) },
    { kind: 'charts',          get: () => chartsEverOpened,         set: (/** @type {boolean} */ v) => (chartsEverOpened = v) },
    { kind: 'dashboard',       get: () => dashboardEverOpened,      set: (/** @type {boolean} */ v) => (dashboardEverOpened = v) },
    { kind: 'erd',             get: () => erdEverOpened,            set: (/** @type {boolean} */ v) => (erdEverOpened = v) },
    { kind: 'diagrams',        get: () => diagramsEverOpened,       set: (/** @type {boolean} */ v) => (diagramsEverOpened = v) },
    { kind: 'schema-timeline', get: () => schemaTimelineEverOpened, set: (/** @type {boolean} */ v) => (schemaTimelineEverOpened = v) },
    { kind: 'migrations',      get: () => migrationsEverOpened,     set: (/** @type {boolean} */ v) => (migrationsEverOpened = v) },
    { kind: 'orm-schema',      get: () => ormSchemaEverOpened,      set: (/** @type {boolean} */ v) => (ormSchemaEverOpened = v) },
  ])
  /** kind → Date.now() when it last became hidden; absent while active or unmounted. */
  let _hiddenSince = /** @type {Record<string, number>} */ ({})

  // Track when each eligible view enters/leaves the hidden state.
  $effect(() => {
    const active = activeTab?.kind
    const now = Date.now()
    for (const v of teardownViews) {
      if (v.kind === active) delete _hiddenSince[v.kind]        // active → clear idle clock
      else if (v.get() && _hiddenSince[v.kind] == null) _hiddenSince[v.kind] = now // just hidden → stamp
    }
  })

  // Single sweep (~60s) unmounts views hidden past the idle threshold. Runs even
  // when backgrounded - freeing memory while hidden is desirable. Cheap scan.
  $effect(() => {
    const id = setInterval(() => {
      const now = Date.now()
      const active = activeTab?.kind
      for (const v of teardownViews) {
        if (v.kind === active || !v.get()) continue            // never the active view; skip already-unmounted
        const since = _hiddenSince[v.kind]
        if (since != null && now - since >= IDLE_TEARDOWN_MS) {
          v.set(false)                                         // {#if} unmounts → disposes Monaco/ECharts/observers
          delete _hiddenSince[v.kind]
        }
      }
    }, 60 * 1000)
    return () => clearInterval(id)
  })

  let columns = $state([])
  /** @type {Set<string>} */
  let hiddenColumns = $state(new Set())
  /** @type {Map<string, typeof columns>} */
  let tableColumnsCache = $state(new Map())
  /** Bumped on every in-place write to tableColumnsCache: a Map in $state is
   *  not deeply reactive, so the SQL completion hints never saw new entries. */
  let tableColumnsVersion = $state(0)
  let primaryKey = $state([])
  /** Data-import dialog for the open table. */
  let importDataOpen = $state(false)

  // ── Explicit transactions ──────────────────────────────────────────────────
  // One transaction per SQL tab: it holds a connection, so it belongs to the
  // editor the user opened it from rather than to the app as a whole.
  /** @type {Map<string, string>} tab id -> backend session id */
  let sqlTxSessions = $state(new Map())
  /** @type {Map<string, import('$lib/api.js').TxStatus>} tab id -> its status */
  let sqlTxStatuses = $state(new Map())
  let sqlTxBusy = $state(false)
  /** Statements run inside each tab's open transaction. Nobody else sees them
   *  until the commit, so that is when the sidebar and tables catch up.
   *  @type {Map<string, string>} */
  const _txSqlByTab = new Map()

  const activeTxSession = $derived(activeTabId ? sqlTxSessions.get(activeTabId) ?? null : null)
  const activeTxStatus = $derived(activeTabId ? sqlTxStatuses.get(activeTabId) ?? null : null)

  /** @param {string} tabId @param {import('$lib/api.js').TxStatus|null} status */
  function setTxStatus(tabId, status) {
    const next = new Map(sqlTxStatuses)
    if (status) next.set(tabId, status)
    else next.delete(tabId)
    sqlTxStatuses = next
  }

  async function beginSqlTransaction() {
    if (!activeTabId || sqlTxBusy) return
    const session = `tx-${activeTabId}`
    sqlTxBusy = true
    try {
      const status = await txBegin(session)
      sqlTxSessions = new Map(sqlTxSessions).set(activeTabId, session)
      setTxStatus(activeTabId, status)
      toast.info('Transaction open — nothing is saved until you commit')
    } catch (e) {
      toast.error('Could not start a transaction', { description: errorText(e) })
    } finally {
      sqlTxBusy = false
    }
  }

  /** @param {'commit'|'rollback'} how */
  async function endSqlTransaction(how) {
    const tabId = activeTabId
    if (!tabId || sqlTxBusy) return
    const session = sqlTxSessions.get(tabId)
    if (!session) return
    sqlTxBusy = true
    try {
      const applied = sqlTxStatuses.get(tabId)?.rowsAffected ?? 0
      if (how === 'commit') {
        await txCommit(session)
        toast.success(applied > 0 ? `Committed — ${formatCompactCount(applied)} row(s) written` : 'Committed')
        const ran = _txSqlByTab.get(tabId)
        if (ran) void refreshAfterSql(sqlRunEffects(ran))
      } else {
        await txRollback(session)
        toast.info('Rolled back — the database is unchanged')
      }
      forgetTxSession(tabId)
    } catch (e) {
      // The backend ends the session either way: a failed commit or rollback
      // rolls back what is left, or closes the connection so the server does.
      forgetTxSession(tabId)
      toast.error(how === 'commit' ? 'Could not commit' : 'Could not roll back', {
        description: errorText(e),
      })
    } finally {
      sqlTxBusy = false
    }
  }

  /** @param {string} tabId */
  function forgetTxSession(tabId) {
    if (!sqlTxSessions.has(tabId)) return
    const next = new Map(sqlTxSessions)
    next.delete(tabId)
    sqlTxSessions = next
    _txSqlByTab.delete(tabId)
    setTxStatus(tabId, null)
  }

  // The backend ends a session on its own when it sits idle past 30 minutes or
  // the connection under it changes. Say so, and drop the tab's indicator.
  onMount(() => {
    let off = () => {}
    ;(async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event')
        off = await listen('tx-ended', (e) => {
          const { sessionId, reason, rolledBack } = /** @type {{ sessionId: string, reason: 'idle' | 'connectionChanged', rolledBack: boolean }} */ (e.payload)
          const tabId = [...sqlTxSessions].find(([, sid]) => sid === sessionId)?.[0]
          if (!tabId) return
          forgetTxSession(tabId)
          const why = reason === 'idle' ? 'It was idle for 30 minutes' : 'You switched to another connection'
          toast.info('Transaction rolled back', {
            description: `${why}, so it was rolled back${rolledBack ? '' : ' (the connection was closed)'}. Nothing it did was saved.`,
          })
        })
      } catch { /* web preview: no backend events */ }
    })()
    return () => off()
  })

  // An SSH tunnel that drops is rebuilt by the backend on the same local port.
  // One toast per tunnel says so and follows it: down, still retrying, back.
  onMount(() => {
    let off = () => {}
    /** @type {Map<string, number>} */
    const shown = new Map()
    ;(async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event')
        off = await listen('tunnel-status', (e) => {
          const { via, state, message } = /** @type {{ via: string, state: 'down' | 'retrying' | 'up' | 'closed', message: string | null }} */ (e.payload)
          const id = shown.get(via)
          // Left the connection while its tunnel was down: nothing to wait for.
          if (state === 'closed') {
            if (id != null) toast.dismiss(id)
            shown.delete(via)
            return
          }
          if (state === 'up') {
            if (id != null) toast.update(id, { type: 'success', title: 'SSH tunnel reconnected', description: `Through ${via}. Queries can run again.`, duration: 4500 })
            shown.delete(via)
            return
          }
          const description = `${message ?? 'The SSH connection closed.'} Reconnecting through ${via}.`
          if (id == null) shown.set(via, toast.loading('SSH tunnel lost', { description, duration: Infinity }))
          else toast.update(id, { type: 'loading', title: 'SSH tunnel lost', description })
        })
      } catch { /* web preview: no backend events */ }
    })()
    return () => off()
  })

  // While a transaction is open, refresh its badge: how long it has been held
  // and who is waiting on its locks change without any statement running.
  $effect(() => {
    if (sqlTxSessions.size === 0) return
    const timer = setInterval(() => {
      for (const [tabId, session] of sqlTxSessions) {
        if (session.startsWith('undo-')) continue
        txStatus(session).then((st) => {
          if (st.open) setTxStatus(tabId, st)
          else forgetTxSession(tabId)
        }).catch(() => {})
      }
    }, 15_000)
    return () => clearInterval(timer)
  })

  /**
   * Quitting rolls back every open transaction (the backend closes their
   * connections). Ask first when one has work in it. True: go ahead.
   */
  async function confirmQuitWithOpenTransactions() {
    const open = await txOpenSessions().catch(() => /** @type {string[]} */ ([]))
    const mine = open.filter((id) => !id.startsWith('undo-'))
    if (!mine.length) return true
    const label = mine.length === 1 ? 'A transaction is open' : `${mine.length} transactions are open`
    return askConfirm(`${label}. Quitting rolls back everything in it that was not committed.`, 'Roll back & quit')
  }
  /** @type {ForeignKeyInfo[]} */
  let foreignKeys = $state([])
  /** Cache of incoming (reverse) FKs, keyed by "schema.table". Loaded once per table open. */
  let incomingFkCache = $state(/** @type {Map<string,any[]>} */ (new Map()))
  /** Incoming FKs for the active table, read from cache. */
  // Turned back on in Settings with a table open: load its columns now.
  $effect(() => {
    if ($appRelationColumns && activeSchema && activeTable) void loadIncomingForeignKeys(activeSchema, activeTable)
  })
  const incomingForeignKeys = $derived(
    $appRelationColumns && activeSchema && activeTable ? (incomingFkCache.get(`${activeSchema}.${activeTable}`) ?? []) : []
  )
  /** The same keys for the cell menu and the row panel, which show them with the
   *  relation columns turned off too. Those load when first asked for. */
  const referencedBy = $derived(activeSchema && activeTable ? (incomingFkCache.get(`${activeSchema}.${activeTable}`) ?? []) : [])
  function needReferences() {
    if (activeSchema && activeTable) void loadIncomingForeignKeys(activeSchema, activeTable)
  }
  $effect(() => { if (inspectorTarget) needReferences() })
  /** Virtual rel column labels for the toolbar columns dropdown.
   *  Must enumerate ALL incoming FK tables - no cap - so every rel column
   *  the DataTable can ever render is always reachable in the show/hide panel.
   *  (DataTable caps visible columns at MAX_VIRTUAL_COLS=5 but fills that
   *   quota from whatever isn't hidden, so capping here makes it impossible
   *   to hide the "overflow" tables that get promoted into view.) */
  const virtualRelColumnsForToolbar = $derived.by(() => {
    const seen = new Set()
    const result = []
    for (const fk of incomingForeignKeys) {
      const label =
        (fk.fromSchema && fk.fromSchema !== activeSchema)
          ? `${fk.fromSchema}.${fk.fromTable}`
          : fk.fromTable
      if (seen.has(label)) continue
      seen.add(label)
      result.push({ label })
    }
    return result
  })
  
  // $state.raw (not deep-proxied): the browse grid can hold millions of rows and
  // the canvas draw() reads rows[idx][col] for every visible cell every frame, so
  // proxy traps would sit directly on the scroll hot path. In-place window
  // load/evict (fetchWindow / evictFarWindows) and single-cell save already repaint
  // via dataVersion++ / the editingCell repaint effect, not via proxy reactivity.
  let rows = $state.raw([])
  let savingCell = $state(false)
  let deletingRows = $state(false)
  let insertingRow = $state(false)
  let tableReadonly = $state(false)
  // Mirror it into the store the api layer gates on, so every surface (sidebar
  // context menu, structure editor, AI tool calls, backup restore) is covered
  // rather than only the components this shell hands a `readonly` prop to.
  $effect(() => setReadOnly(tableReadonly))
  /** Bound from DataTable - triggers the inline new-row draft. */
  let dtBeginInsertRow = $state(/** @type {() => void} */ (() => {}))
  let showMcpPanel = $state(false)
  let showPhonePanel = $state(false)
  let mcpRunning = $state(false)
  /** @type {{ rowIdx: number, colIdx: number, draft: string } | null} */
  let editingCell = $state(null)
  // ── Staged (unsaved) cell edits - surfaced as Apply/Reset in the StatusBar ──
  let pendingEditCount = $state(0)
  let stagedWindows = $state(/** @type {(size: number) => Set<number>} */ (() => new Set()))
  /** @type {() => void | Promise<void>} */
  let applyEdits = $state(() => {})
  /** @type {() => void} */
  let resetEdits = $state(/** @type {(opts?: { undoable?: boolean }) => void} */ (() => {}))
  /** Copy the grid's staged changes as SQL (bound from DataTable). */
  let copyEditsSql = $state(() => {})
  /** Bound from DataTable - stages the selected rows for deletion (red diff). */
  let stageDeleteSelectedRows = $state(() => {})

  /** Table key ("schema.table") for a tab, or '' for non-table tabs. */
  function tabTableKey(/** @type {any} */ tab) {
    return tab?.kind === 'table' && tab.state?.table
      ? `${tab.state.schema}.${tab.state.table}`
      : ''
  }

  /** Count of unsaved changes staged in a given tab (live for the active one, cached otherwise). */
  function tabPendingCount(/** @type {any} */ tab) {
    if (!tab) return 0
    if (tab.id === activeTabId) return pendingEditCount
    const key = tabTableKey(tab)
    return key ? pendingChangesCount(key) : 0
  }

  /** True when any table (active or backgrounded) has unsaved staged changes. */
  function hasAnyUnsavedChanges() {
    return pendingEditCount > 0 || anyPendingChanges()
  }

  // In-app confirm dialog. `window.confirm` is blocked in the Tauri webview
  // ("dialog.confirm not allowed"), so route all confirmations through this.
  /** @type {{ message: string, confirmLabel: string, resolve: (v: boolean) => void } | null} */
  let confirmDialog = $state(null)
  /** @param {string} message @param {string} [confirmLabel] @returns {Promise<boolean>} */
  function askConfirm(message, confirmLabel = 'Discard') {
    return new Promise((resolve) => { confirmDialog = { message, confirmLabel, resolve } })
  }
  /** @param {boolean} v */
  function resolveConfirm(v) {
    const d = confirmDialog
    confirmDialog = null
    d?.resolve(v)
  }

  // Confirm before quitting the app while table edits are still unsaved.
  // Installed plugins are read once, at startup: scanning a folder and starting a
  // Worker per enabled plugin has no business happening on a repaint. The panel
  // rescans on demand.
  onMount(() => {
    void refreshExternalPlugins()
    return () => stopAllExternalPlugins()
  })

  onMount(() => {
    let unlisten = () => {}
    ;(async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        const win = getCurrentWindow()
        // Closing the window: unsaved table edits ask first, then anything sync
        // has not sent yet goes out (a few seconds at most) before the window
        // is destroyed. destroy(), not close(), so this handler isn't re-entered.
        const offClose = await win.onCloseRequested(async (event) => {
          const unsaved = hasAnyUnsavedChanges()
          const { flushSyncBeforeExit } = await import('$lib/sync/runtime.js')
          event.preventDefault()
          if (unsaved && !(await askConfirm('You have unsaved table changes. Discard them and quit?', 'Discard & quit'))) return
          if (!(await confirmQuitWithOpenTransactions())) return
          await flushSyncBeforeExit()
          await win.destroy()
        })
        // ⌘Q / Quit: the Rust side holds the exit and asks here first.
        const { listen } = await import('@tauri-apps/api/event')
        const { invoke } = await import('@tauri-apps/api/core')
        const offQuit = await listen('app-quit-requested', async () => {
          // The backend quits on its own if the page has not answered within a
          // few seconds. A question waits on a person, so stop that timer
          // first (cancel_quit only disarms it); quit_now still quits.
          const hold = () => invoke('cancel_quit').catch(() => {})
          if (hasAnyUnsavedChanges()) {
            await hold()
            if (!(await askConfirm('You have unsaved table changes. Discard them and quit?', 'Discard & quit'))) return
          }
          const openTx = (await txOpenSessions().catch(() => /** @type {string[]} */ ([]))).some((id) => !id.startsWith('undo-'))
          if (openTx) {
            await hold()
            if (!(await confirmQuitWithOpenTransactions())) return
          }
          const { flushSyncBeforeExit } = await import('$lib/sync/runtime.js')
          await flushSyncBeforeExit()
          await invoke('quit_now').catch(() => {})
        })
        unlisten = () => { offClose(); offQuit() }
      } catch { /* non-Tauri / web preview - no window close event */ }
    })()
    return () => unlisten()
  })
  // ── Table scroll controls (StatusBar go-to-top / go-to-bottom / left / right) ──
  /** @type {() => void} */
  let scrollTableTop = $state(() => {})
  /** @type {() => void} */
  let scrollTableBottom = $state(() => {})
  /** @type {() => void} */
  let scrollTableLeft = $state(() => {})
  /** @type {() => void} */
  let scrollTableRight = $state(() => {})
  /** True when the active grid overflows horizontally (from DataTable). */
  let tableCanScrollH = $state(false)
  /** @type {(name: string) => void} */
  let focusTableColumn = $state(() => {})
  // Read/restore the data grid's scroll so horizontal (+ vertical) position is
  // preserved across tab switches.
  /** @type {() => { left: number, top: number }} */
  let tableGetScroll = $state(() => ({ left: 0, top: 0 }))
  /** @type {() => number[]} - live grid's open row-expand panels, persisted per tab */
  let tableGetExpanded = $state(() => /** @type {number[]} */ ([]))
  /** The active tab was opened by following a foreign key (see openTableTab). */
  let expandSingleRow = $state(false)
  /** @type {(pos: { left?: number, top?: number }) => void} */
  let tableApplyScroll = $state(() => {})
  /** Put the grid cursor on a cell and scroll it into view (back/forward restore).
   *  @type {(row: number, col?: number | null) => void} */
  let tableFocusCell = $state(() => {})
  /** @type {{ refresh: () => void } | null} */
  let securityPageRef = $state(null)
  let dataDiffPageRef = $state(null)
  /** @type {{ sendMessage: (text: string) => void } | null} */
  let aiSidebarRef = $state(null)

  /**
   * Run `fn` once a lazily-mounted component ref becomes available. These panels
   * (SQL console, AI sidebar, …) are now loaded via dynamic import, so their
   * `bind:this` ref is null for the first few frames after opening - a single
   * tick/microtask isn't enough. Polls a bounded number of animation frames so
   * the action still fires on first open without ever spinning forever.
   * @template T @param {() => T | null} getRef @param {(ref: T) => void} fn @param {number} [frames]
   */
  function whenRefReady(getRef, fn, frames = 90) {
    const ref = getRef()
    if (ref) { fn(ref); return }
    if (frames <= 0) return
    requestAnimationFrame(() => whenRefReady(getRef, fn, frames - 1))
  }

  let total = $state(0)
  let queryMs = $state(0)
  /** Columns the last page fetched as a preview instead of a value, with the
   *  average size that earned it. Empty on every ordinary table. */
  let previewColumns = $state(/** @type {{ name: string, avgBytes: number }[]} */ ([]))
  let loadingRows = $state(false)
  let loadingMore = $state(false)
  let page = $state(1)
  let pageSize = $state(loadDefaultPageSize())
  let rawOffset = $state(/** @type {number | null} */ (null))
  // When "All rows" sentinel is active, always fetch from offset 0.
  const currentOffset = $derived(
    pageSize === PAGE_SIZE_ALL ? 0 : (rawOffset ?? (page - 1) * pageSize),
  )

  // What the grid shows, parked while another tab is up. The grid stays mounted
  // behind editor and page tabs, and leaving for an editor clears the table
  // state; fed live, the hidden grid emptied itself (about 20 ms) and refilled
  // on return. Parked, coming back to the same table changes none of its data
  // props, and coming back to a different one is a plain table-to-table switch.
  // Only one-way data is parked: the bound selection and cursor stay live.
  /** @type {any} */
  let _parkedGrid = null
  const gridData = $derived.by(() => {
    if (!onTableTab && _parkedGrid) return _parkedGrid
    _parkedGrid = {
      columns,
      rows,
      primaryKey,
      foreignKeys,
      incomingForeignKeys,
      indexes: activeTableIndexes,
      schema: activeSchema,
      tableName: activeTable ?? '',
      columnWidthsKey: activeTable ? `${persistConnectionId}\x00${activeSchema}.${activeTable}` : undefined,
      rowNumberOffset: infiniteScroll ? 0 : currentOffset,
      rowSort,
      rowSortMore,
      searchQuery: rowSearch,
      filtered: rowSearch.trim() !== '' || activeFilters(rowFilters).length > 0,
      endOfResults: infiniteScroll && !windowed && total > 0 && rows.length >= total,
    }
    return _parkedGrid
  })

  // ── Keyset / cursor / temporal pagination ────────────────────────────────
  // Cursor for the NEXT fetch (null = first page / offset-0). Set by next/prev.
  let _keysetCursor = $state(/** @type {{ value: unknown, after: boolean } | null} */ (null))
  // Boundary key values of the currently-shown page (for building next/prev cursors).
  let _pageFirstKey = null
  let _pageLastKey = null
  /** Column keyset orders by: single-column PK (cursor/keyset), or a timestamp (temporal). */
  const _keysetKeyCol = $derived.by(() => {
    const mode = $appPaginationMode
    if (mode === 'temporal') {
      const ts = columns.find((c) => /(_at$|created|updated|inserted|timestamp|date)/i.test(c.name) && /(time|date)/i.test(c.dataType ?? c.data_type ?? ''))
        ?? columns.find((c) => /(time|date)/i.test(c.dataType ?? c.data_type ?? ''))
      return ts?.name ?? null
    }
    if (mode === 'cursor' || mode === 'keyset') return primaryKey.length === 1 ? primaryKey[0] : null
    return null
  })
  const _keysetKeyType = $derived.by(() => {
    const col = _keysetKeyCol
    if (!col) return null
    const c = columns.find((x) => x.name === col)
    return c?.dataType ?? c?.data_type ?? null
  })
  /** Temporal is newest-first; keyset/cursor honour the sort dir on the key (default asc). */
  const _keysetDesc = $derived($appPaginationMode === 'temporal' ? true : (rowSort?.column === _keysetKeyCol && rowSort?.direction === 'desc'))
  /** Whether keyset can drive this table right now (else offset - the safe fallback). */
  const _keysetActive = $derived.by(() => {
    if ($appPaginationMode === 'offset') return false
    if (!_keysetKeyCol || !_keysetKeyType) return false
    if (pageSize === PAGE_SIZE_ALL) return false
    // A page big enough to be windowed can't be keyset-driven: the windows are
    // fetched by offset, so a keyset-ordered first fetch and offset-ordered
    // windows would be two different orderings spliced into one view. Keyset
    // exists to make *small* deep pages cheap, which a 1M-row page isn't.
    if (Number.isFinite(pageSize) && pageSize > WINDOW_THRESHOLD) return false
    if ((connection?.type ?? '') !== 'postgres') return false // keyset is Postgres-only
    if (rowSortMore.length > 0) return false                   // multi-sort → offset
    if (rowSort && rowSort.column !== _keysetKeyCol) return false // sorted by a non-key col → offset
    return true
  })
  const _keyColIndex = $derived(_keysetKeyCol ? columns.findIndex((c) => c.name === _keysetKeyCol) : -1)
  // Bumped whenever a fresh page of rows is applied (page/filter/sort/search).
  // The DataTable watches it to jump its scroll + virtual window back to the
  // top, so a reload never leaves the view stranded mid-table.
  let reloadToken = $state(0)
  // Monotonic id so an out-of-order / superseded row fetch can't clobber a
  // newer one when the user pages rapidly. Kept PER TAB: a single global token
  // meant starting a load in one tab silently invalidated a load still running
  // in another, so a big table left fetching in the background was abandoned the
  // moment you touched a second tab.
  /** @type {Map<string, number>} */
  const _loadSeqByTab = new Map()
  /** @param {string | null} tabId */
  const loadSeqOf = (tabId) => (tabId ? _loadSeqByTab.get(tabId) ?? 0 : 0)
  /** @param {string | null} tabId */
  /**
   * Where this page's load numbers start. The backend keeps the highest one it
   * has seen per tab and refuses lower ones as superseded, and it outlives the
   * page: after a reload the counter began at 1 again for the same tab ids, so
   * every load of a restored tab was refused ("Superseded by a newer load")
   * until the app restarted. Starting from the clock puts each page above every
   * earlier one (1000 loads per millisecond between reloads).
   */
  const FETCH_EPOCH = Date.now() * 1000
  /**
   * Tag for a row fetch of a tab's load `seq`: a newer load of the same tab
   * cancels it on the server (see FetchTag in query.rs).
   * @param {string | null} tabId @param {number} seq
   */
  function fetchTagFor(tabId, seq) {
    return tabId ? { group: tabId, generation: FETCH_EPOCH + seq } : null
  }
  /** Bumped when a far scroll jump abandons in-flight remote OFFSET windows so
   *  Postgres cancels the dead backend queries via FetchTag immediately. */
  let _windowJumpGen = 0
  /** A window belongs to the active tab's newest load + scroll jump generation. */
  function windowFetchTag() {
    return activeTabId ? { group: `${activeTabId}:win`, generation: FETCH_EPOCH + loadSeqOf(activeTabId) * 10_000 + _windowJumpGen } : null
  }
  function bumpLoadSeq(tabId) {
    if (!tabId) return 0
    const n = loadSeqOf(tabId) + 1
    _loadSeqByTab.set(tabId, n)
    return n
  }
  // Infinite scroll - accumulated rows across all "load more" fetches. Plain
  // (non-reactive) array: handing a deep proxy to the grid would put get-traps
  // on every rows[r][c] read in the per-frame canvas draw (the scroll-lag
  // regression). handleLoadMore appends in place (O(1) amortised) and then
  // assigns `rows = _infiniteRows.slice()` - the fresh identity is what notifies
  // the grid's rows.length deriveds, and a shallow page-sized-growth copy is far
  // cheaper than proxy traps on the draw hot path.
  let _infiniteRows = /** @type {any[]} */ ([])
  // Hard ceiling on accumulated infinite-scroll rows. Without it, scrolling a
  // huge table in infinite mode would keep appending until the entire result set
  // was resident (and deep-proxied) - unbounded memory. At the cap we stop
  // auto-loading; the count/"load more" UI reflects that the view is capped.
  const INFINITE_ROW_CAP = 200_000
  let infiniteScroll = $state(loadInfiniteScroll())

  // ── Windowed loading (huge result sets) ──────────────────────────────────
  // For results past WINDOW_THRESHOLD we never hold every row: `rows` becomes a
  // sparse array of length = total with only the windows near the viewport
  // loaded, so 5M rows cost ~tens of MB instead of ~GBs. Absolute indexing is
  // preserved (rows[i] is still row i), so selection / hit-testing / scroll are
  // untouched. Windows are spliced in without changing rows identity.
  // Window size is measured, not fixed - see $lib/row-window.js for why and how.
  const WINDOW_MAX_INFLIGHT = 3     // concurrent window requests (rest queue)
  const WINDOW_PREFETCH = 4         // windows fetched ahead in the scroll direction
  let windowed = $state(false)
  let dataVersion = $state(0)
  let gridPaintVersion = $state(0)
  // Editors and record panels still need every update. Only invalidate the
  // canvas for a visible splice, including the previous row used by formatters.
  function rowsChanged(start = 0, count = Infinity) {
    if (!count) return
    dataVersion++
    if (start <= _visEnd && start + count > _visStart - 1) gridPaintVersion = dataVersion
  }
  let _windowSeq = 0
  /** Rows per window for the current load (measured - see pickWindowRows). */
  let _windowRows = WINDOW_ROWS_DEFAULT
  /** Absolute row offset this windowed view starts at (page offset; 0 for "All"). */
  let _windowBase = 0
  /** How many rows this windowed view covers (the page, or the whole table). */
  let _windowCount = 0
  /** Measured payload per row, for sizing the export chunk too. */
  let _windowBytesPerRow = 0
  /** The one total order every window of this view slices - see stableWindowOrder.
   *  @type {{ sortColumn: string, sortDirection: string, sorts: Array<{column:string,direction:string}> } | null} */
  let _windowOrder = null
  /** @type {Set<number>} */
  let _windowLoaded = new Set()
  let requests = new WindowRequests()
  /** Windows wanted but not yet started, nearest-to-viewport first. @type {number[]} */
  let _windowQueue = []
  /** Last visible window + travel direction, so prefetch runs ahead of the scroll. */
  let _lastFirstW = 0
  let _lastDir = 1
  // Set when a window fetch still comes back slow despite the sizing above (a slow
  // link, a sort the server can't index). Prefetch depth and concurrency drop to 1:
  // reading ahead then queues more work than the scroll can consume.
  let _windowSlow = false
  const WINDOW_SLOW_MS = 400
  /** Rolling mean window latency (EWMA), which is what _windowSlow now reads.
   *  A single measurement latched it: one deep page on a big table (a 350ms
   *  OFFSET scan, not a slow link) turned prefetch down to one window for the
   *  rest of the view - on exactly the tables that need read-ahead most. */
  let _windowMs = 0
  /** Failed windows → attempts so far, and the ones that have given up.
   *  A failed fetch used to be retried only by the next visible-range emit, so
   *  stopping the scroll left those rows shimmering forever. @type {Map<number, number>} */
  let _windowAttempts = new Map()
  const WINDOW_RETRIES = 3
  /** Set when a keyset window fetch errors - the view then stays on OFFSET. */
  let _windowSeekOff = false
  /** What the window fetcher is doing, for the grid's loading pill. Plain state
   *  (not the hot-path sets, which stay non-reactive): assigned only when the
   *  answer actually changes. */
  let windowStatus = $state(/** @type {{ slow: boolean, failed: boolean, cause?: string }} */ ({ slow: false, failed: false, cause: 'connection' }))
let rowSearch = $state('')
  let rowSort = $state(/** @type {TableSort | null} */ (null))
  /** Secondary sort keys for multi-column sort (primary is rowSort). @type {TableSort[]} */
  let rowSortMore = $state(/** @type {TableSort[]} */ ([]))
  let rowFilters = $state(/** @type {TableFilter[]} */ ([]))
  /** Why the applied SQL-condition filter failed; shown on the filter row. */
  let sqlFilterError = $state('')
  let filterBarOpen = $state(false)
  let vcolPanelOpen = $state(false)

  const _vcolTableKey = $derived(`${activeSchema}.${activeTable ?? ''}`)
  const vcolCount = $derived(
    ($virtualColumnsStore[_vcolTableKey] ?? []).filter(c => c.enabled).length
  )
  const virtualExprColsForToolbar = $derived($virtualColumnsStore[_vcolTableKey] ?? [])
  /** @type {{ focusRowSearch?: () => void, clearRowSearch?: () => void } | null} */
  let tableToolbar = $state(null)
  /** @type {{ focusedColumnName: () => string, openCellDock: (r: number, c: number) => void } | null} */
  let dataTable = $state(null)
  /** @type {ReturnType<typeof setTimeout> | null} */
  let filterDebounceTimer = null
  /** @type {ReturnType<typeof setTimeout> | null} */
  let searchDebounceTimer = null
  onDestroy(() => {
    if (filterDebounceTimer) clearTimeout(filterDebounceTimer)
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
    abandonWindowRequests()
  })


  /** Tracks which tab IDs have an in-flight background fetch (re-entry guard). */
  const fetchingTabIds = new Set()

  // ── Per-tab auto-refresh ──────────────────────────────────────────────────
  // An interval per tab, not one global setting: the table you're watching should
  // re-poll while the one you're editing stays still. Only the tab on screen
  // actually polls - a background tab re-fetches when you return to it anyway, so
  // ticking there would spend queries on nothing.
  /** @type {Map<string, number>} */
  const _autoRefreshByTab = new Map()
  let _autoRefreshTick = $state(0)
  const activeAutoRefreshMs = $derived.by(() => {
    void _autoRefreshTick
    return activeTabId ? _autoRefreshByTab.get(activeTabId) ?? 0 : 0
  })
  /** @param {number} ms */
  function setActiveAutoRefresh(ms) {
    if (!activeTabId) return
    if (ms > 0) _autoRefreshByTab.set(activeTabId, ms)
    else _autoRefreshByTab.delete(activeTabId)
    _autoRefreshTick += 1
  }
  // The timer is torn down and rebuilt whenever the interval or the active tab
  // changes, so exactly one is ever running and it always belongs to what's on
  // screen. Effects run after init, so the deriveds read here are live by then.
  $effect(() => {
    const ms = activeAutoRefreshMs
    const tabId = activeTabId
    if (!ms || !tabId) return
    if (activeTab?.kind !== 'table') return
    let missedWhileHidden = false
    const tryRefresh = () => {
      // Never stack a refresh on a load still running, never overlap live mode
      // polling on the same table, and never pull rows out from under staged or
      // active edits.
      if (liveEnabled) return
      if (!activeTable || isTabBusy(tabId) || editingCell || savingCell || pendingEditCount > 0) return
      // keepScroll: this is a background update, not navigation - it must not jump
      // the grid to the top or close the row inspector.
      void loadRows({ keepScroll: true })
    }
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) {
        missedWhileHidden = true
        return
      }
      missedWhileHidden = false
      tryRefresh()
    }, ms)
    const onVisibility = () => {
      if (!document.hidden && missedWhileHidden) {
        missedWhileHidden = false
        tryRefresh()
      }
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  })
  /** Cancel handle of the run in flight per tab (`Stop` targets just that query). @type {Map<string, string>} */
  const _sqlQueryIdByTab = new Map()
  let _sqlRunSeq = 0
  /**
   * Runs that Stop can let go of on this side. Stop asks the database to
   * cancel, but when the database is the thing that stopped answering (the
   * network dropped mid-query) the cancel goes unanswered too, and the run
   * spun on "Stopping" for minutes. A run is raced against this, and Stop
   * settles it if the server has not after a few seconds.
   * @type {Map<string, (err: Error) => void>}
   */
  const _sqlAbandon = new Map()
  /** @template T @param {string} queryId @param {Promise<T>} work @returns {Promise<T>} */
  function abandonable(queryId, work) {
    const gaveUp = new Promise((_, reject) => _sqlAbandon.set(queryId, reject))
    return /** @type {Promise<T>} */ (Promise.race([work, gaveUp])).finally(() => _sqlAbandon.delete(queryId))
  }
  /** Stop pressed on a run: give the server 3 seconds to cancel it, then let it go. @param {string | null | undefined} queryId */
  function abandonSqlRunSoon(queryId) {
    if (!queryId) return
    setTimeout(() => _sqlAbandon.get(queryId)?.(new Error('Query cancelled. The database did not answer, so it may still finish there.')), 3000)
  }
  /** Cancel handle for the tab on screen, handed to SqlConsole's Stop button. */
  const activeSqlQueryId = $derived.by(() => {
    void _busyTick
    return activeTabId ? _sqlQueryIdByTab.get(activeTabId) ?? null : null
  })
  // ── Per-tab busy accounting ───────────────────────────────────────────────
  // A tab is busy while it owns an UNSETTLED PROMISE - not while a hand-written
  // flag or counter says so. Both of those went wrong here: a flag let an older
  // load clear a mark its successor still needed, and guarding the clear to fix
  // that let a mark outlive its work, leaving the tab strip spinning forever
  // after the rows had landed. A promise settles exactly once, and the runtime
  // runs its continuation on every path - early return, throw, supersede - so
  // the mark cannot leak or clear early.
  /** @type {Map<string, Set<Promise<any>>>} */
  const _busyJobs = new Map()
  // Bumped on every change so consumers (activeSqlQueryId) recompute without the
  // map itself having to be a reactive proxy. The tab-strip spinner deliberately
  // does NOT read this: it draws from each tab's own loadingRows/sqlLoading, which
  // is written in the same patch as the rows and so can't disagree with them.
  let _busyTick = $state(0)
  /**
   * Mark `tabId` busy until `promise` settles. Returns the SAME promise, so
   * callers keep their own error handling; the bookkeeping hangs off a separate
   * continuation whose rejection is already handled here.
   * @template T @param {string | null} tabId @param {Promise<T>} promise @returns {Promise<T>}
   */
  function trackBusy(tabId, promise) {
    if (!tabId) return promise
    let jobs = _busyJobs.get(tabId)
    if (!jobs) { jobs = new Set(); _busyJobs.set(tabId, jobs) }
    jobs.add(promise)
    _busyTick += 1
    const settled = () => {
      jobs.delete(promise)
      if (jobs.size === 0) _busyJobs.delete(tabId)
      _busyTick += 1
    }
    promise.then(settled, settled)
    return promise
  }
  /** Forget a tab's work entirely - the tab itself is gone. @param {string | null} tabId */
  function clearBusy(tabId) {
    if (tabId && _busyJobs.delete(tabId)) _busyTick += 1
  }
  /**
   * Whether `tabId` really has work in flight *right now*. Snapshots store the
   * loading flag so a tab you leave mid-query still reads as running, but a
   * snapshot can outlive its query (duplicated tab, reconnect, restored session)
   * - restoring it blindly would strand a spinner nothing ever clears.
   * @param {string | null} tabId
   */
  function isTabBusy(tabId) {
    return !!tabId && (_busyJobs.get(tabId)?.size ?? 0) > 0
  }
  let error = $state('')
  let selected = $state(/** @type {import('$lib/row-selection.js').RowSelection} */ (new Set()))
  /** @type {number | null} */
  let focusedRow = $state(null)
  /** Visible-column index of the focused cell. Held here (not just inside the
   *  grid) so the full cursor round-trips through a tab snapshot and through the
   *  back/forward history. @type {number | null} */
  let focusedCol = $state(null)
  /** @type {number | null} */
  let inspectorRow = $state(null)

  let sqlText = $state('SELECT 1;')
  let sqlColumns = $state([])
  let sqlRows = $state.raw([]) // raw: always assigned wholesale, read per-cell in draw()
  let sqlQueryMs = $state(0)
  let sqlMessage = $state('')
  let sqlLoading = $state(false)
  let sqlError = $state('')
  /** @type {any[]} */
  let sqlMultiResults = $state([])
  /** The active SQL tab's result lives in the backend's result store and
   *  `sqlRows` is its sparse view (Settings → Database → Stream query results). */
  let sqlWindowed = $state(false)
  /** Bumped when stored rows land in `sqlRows` in place. */
  let sqlDataVersion = $state(0)
  /** @type {{ slow: boolean, failed: boolean } | null} */
  let sqlWindowStatus = $state(null)
  let sqlSorting = $state(false)
  /** Each statement of the active tab's last run, for the editor's ✓/✗ marks.
   *  @type {Array<{ sql: string, error: string | null, position: number | null }>} */
  let sqlRunOutcomes = $state([])
  // SQL results by tab, kept out of the reactive `tabs` tree. Stored inside it,
  // a result came back from a tab switch as a deep proxy the grid then read per
  // cell (the scroll-lag regression `_liveRowsByTab` fixes for table tabs), and
  // a 5M-row array in there made every switch and close crawl.
  /** @type {Map<string, any[]>} */
  const _sqlRowsByTab = new Map()
  /** @type {Map<string, StoredResultView>} */
  const _sqlViewsByTab = new Map()

  let ormCode = $state('')
  let ormMode = $state(/** @type {'drizzle' | 'prisma'} */ ('drizzle'))
  let ormColumns = $state([])
  let ormRows = $state.raw([]) // raw: always assigned wholesale, read per-cell in draw()
  let ormQueryMs = $state(0)
  let ormLoading = $state(false)
  let ormError = $state('')

  const activeTab = $derived(tabs.find((t) => t.id === activeTabId) ?? null)
  /** Fast id → tab lookup for per-group tab-strip rendering. */
  const tabsById = $derived(new Map(tabs.map((t) => [t.id, t])))
  /** 'table' | 'view' | 'materialized_view' | 'foreign_table' - for the active table tab */
  const activeTableKind = $derived(
    activeTab?.kind === 'table'
      ? (/** @type {any} */ (activeTab.state))?.tableKind ?? 'table'
      : 'table'
  )
  /** Structure view only makes sense for real tables, not views/materialized views */
  const canShowStructure = $derived(activeTableKind === 'table' || activeTableKind === 'foreign_table')

  // Table tabs remember their kind. Sessions saved before the snapshot carried
  // it restored every view as a table, so the listing corrects them once it
  // arrives for their schema.
  $effect(() => {
    const listed = tables
    const schema = activeSchema
    if (!listed.length) return
    untrack(() => {
      const kinds = new Map(listed.map((t) => [t.name, t.kind ?? 'table']))
      let changed = false
      const next = tabs.map((t) => {
        if (t.kind !== 'table') return t
        const st = /** @type {any} */ (t.state)
        if (st?.schema !== schema) return t
        const kind = kinds.get(st?.table)
        if (!kind || kind === (st.tableKind ?? 'table')) return t
        changed = true
        return { ...t, state: { ...st, tableKind: kind } }
      })
      if (changed) tabs = next
    })
  })

  const activeView = $derived(activeTab?.kind === 'sql' ? 'sql' : 'table')

  // Stable name arrays derived separately so sqlSchemaHints doesn't rebuild
  // on every row fetch - only rebuilds when the column set actually changes.
  const _activeColsTyped = $derived(columns.map((c) => ({ name: c.name, type: c.dataType ?? c.data_type ?? '' })))
  const _sqlColNames = $derived(sqlColumns.map((c) => c.name))
  const _tableNames = $derived(tables.map((t) => t.name))
  /** Views among them, for labels that count tables (the AI's "public · 2 tables"). */
  const _viewCount = $derived(tables.filter((t) => /view/i.test(t.kind ?? '')).length)

  // ── Async SQL-completion hints (enums + user functions) ──────────────────────
  // Loaded lazily when the SQL tab becomes active. Stored as reactive state so
  // sqlSchemaHints (a $derived) picks them up automatically once they arrive.
  let _sqlEnumValues = $state(/** @type {Record<string, string[]>} */ ({}))
  let _sqlUserFunctions = $state(/** @type {Array<{name:string,signature:string,returnType:string,kind:string}>} */ ([]))
  // Which connection+schema the hints reflect - enums/functions only change with
  // those, so don't re-run the catalog round-trips on every switch into SQL.
  let _sqlHintsLoadedFor = ''

  $effect(() => {
    if (activeView !== 'sql' || !connection || !activeSchema) return
    const schema = activeSchema
    const key = `${persistConnectionId}:${schema}`
    // Columns first, before the early return: they also go stale when the
    // table list changes, which loadSchemaColumns tracks on its own.
    void loadSchemaColumns()
    if (key === _sqlHintsLoadedFor) return
    _sqlHintsLoadedFor = key
    // Enum/function completion hints are PostgreSQL-only - skip the round-trips
    // (which would just return empty) on every other engine.
    if (engineSupports('enums', connection?.type)) {
      listEnums(schema).then((enums) => {
        /** @type {Record<string, string[]>} */
        const ev = {}
        for (const e of enums) ev[e.name] = e.values
        _sqlEnumValues = ev
      }).catch(() => {})
    } else {
      _sqlEnumValues = {}
    }
    if (engineSupports('functions', connection?.type)) {
      listFunctions(schema).then((fns) => {
        _sqlUserFunctions = fns
      }).catch(() => {})
    } else {
      _sqlUserFunctions = []
    }
  })

  // ── Connection health monitor ─────────────────────────────────────────────────
  $effect(() => {
    const conn = connection
    dbLatencyMs = null
    connectionLost = false
    _lastReconnectAt = 0
    _reconnecting = null
    if (!conn) return
    health = connectionHealth({
      ping: pingConnection,
      current: () => connection === conn,
      hidden: () => document.hidden,
      lost: () => connectionLost,
      latency(ms) {
        dbLatencyMs = ms
        if (ms !== null && connectionLost) { connectionLost = false; error = '' }
      },
      failed() {
        connectionLost = true
        void silentReconnect()
      },
    })
    return () => { health?.dispose(); health = undefined }
  })
  // Query failures can signal a drop between heartbeats.
  $effect(() => { if (connectionLost) health?.retrySoon() })

  // Reconnect a lost database on focus and check the pool when shown again.
  $effect(() => {
    if (typeof window === 'undefined') return
    const kick = () => { if (connection && connectionLost) void silentReconnect() }
    const onVis = () => {
      if (typeof document === 'undefined') return
      if (document.hidden) {
        // Backgrounded/minimized: stop the backend live watcher so it stops
        // polling the DB (and doing remote round-trips) for a window nobody can
        // see. liveTableKey is non-empty only when a watcher is actually running
        // (live enabled + supported + a table tab active), which is exactly the
        // "live is active" guard; the flag prevents redundant stops.
        if (liveTableKey && !_livePausedByHide) {
          _livePausedByHide = true
          void liveStop().catch(() => {})
        }
      } else {
        kick()
        // The heartbeat skips hidden windows, so pooled connections may have
        // died silently meanwhile. Sweep them now, before the next table open
        // has to discover each dead one the slow way.
        if (!connectionLost) void pingNow()
        // Back in view: resume only a watcher we paused on hide, retargeting
        // whatever table is active now. Re-checking liveTableKey means we never
        // start when live got disabled or the table tab went away while hidden,
        // and clearing the flag first prevents a double-start.
        if (_livePausedByHide) {
          _livePausedByHide = false
          if (liveTableKey) {
            const [schema, table] = JSON.parse(liveTableKey)
            void liveStart(schema, table).catch(() => {})
          }
        }
      }
    }
    window.addEventListener('focus', kick)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('focus', kick)
      document.removeEventListener('visibilitychange', onVis)
    }
  })

  const sqlSchemaHints = $derived.by(() => {
    // The SQL editor is the always-on consumer, and building columnsByTable
    // iterates the whole table-column cache (dozens of tables). Skip that work
    // unless the SQL view is active - otherwise every table-tab switch paid for
    // hints nothing was showing. When the user opens SQL, activeView flips and
    // this rebuilds fresh from the current caches.
    if (activeView !== 'sql') {
      return { schemas, activeSchema, tables: _tableNames, columnsByTable: /** @type {Record<string, string[]>} */ ({}) }
    }
    return buildSqlHints()
  })

  // ── Every column of the schema, for completion ─────────────────────────────
  // The column cache above only holds tables whose rows were opened, so a query
  // naming any other table got no column suggestions at all. One catalog call
  // (the one the ER diagram uses) brings the whole schema's columns, typed.
  // Loaded the first time completion needs it, or when the SQL tab opens.

  /** @type {Record<string, Array<{ name: string, type: string }>>} */
  let _schemaColumns = $state({})
  /** Connection + schema the columns above belong to. */
  let _schemaColumnsFor = ''
  /** That, plus the table list generation: a new table (or a dropped one) reloads. */
  let _schemaColumnsKey = ''
  let _schemaColumnsGen = 0
  /** @type {Promise<void>} */
  let _schemaColumnsReady = Promise.resolve()
  /**
   * Each table's primary key, from the same call. A first open does not know
   * its table's key until the rows come back, so the first page went out in
   * no order, could not be reused as window 0 (windows slice the key's
   * order), and was fetched again: on a wide table, the first 1.3 MB twice.
   * Plain, not reactive: only read when a load starts.
   * @type {Record<string, string[]>}
   */
  let _schemaPks = {}
  /** A table's primary key when this schema's columns are loaded, else null. @param {string} schema @param {string | null} table */
  function knownPrimaryKey(schema, table) {
    if (!table || `${persistConnectionId}:${schema}` !== _schemaColumnsFor) return null
    return _schemaPks[table] ?? null
  }
  // Loaded with the table list rather than on first completion: the keys it
  // carries are what lets a first open's page count as its first window.
  // Once per connection and schema: the table list changes as its counts fill
  // in, and re-reading the whole schema's columns each time cost a 0.5-1.2 s
  // catalog query per change on a large remote schema. Completion still
  // refreshes it on a new table (loadSchemaColumns' own key).
  $effect(() => {
    void _tableNames
    if (!connection || !activeSchema) return
    untrack(() => {
      if (`${persistConnectionId}:${activeSchema}` !== _schemaColumnsFor) void loadSchemaColumns()
    })
  })
  $effect(() => {
    void _tableNames
    _schemaColumnsGen++
  })

  /** Load the active schema's columns once per schema and table list. */
  function loadSchemaColumns() {
    if (!connection || !activeSchema) return Promise.resolve()
    const owner = `${persistConnectionId}:${activeSchema}`
    const key = `${owner}:${_schemaColumnsGen}`
    if (key === _schemaColumnsKey) return _schemaColumnsReady
    _schemaColumnsKey = key
    // Another schema's columns would be wrong; this schema's older ones are
    // only incomplete, so they stay until the new set lands.
    if (owner !== _schemaColumnsFor) {
      _schemaColumnsFor = owner
      _schemaColumns = {}
      _schemaPks = {}
    }
    _schemaColumnsReady = getSchemaColumnStructure(activeSchema)
      .then((rows) => {
        if (_schemaColumnsKey !== key) return
        /** @type {Record<string, Array<{ name: string, type: string }>>} */
        const next = {}
        /** @type {Record<string, string[]>} */
        const pks = {}
        for (const { table, columns: cols } of rows ?? []) {
          next[table] = cols.map((c) => ({ name: c.name, type: c.dataType ?? '' }))
          const pk = cols.filter((c) => c.isPrimaryKey).map((c) => c.name)
          if (pk.length) pks[table] = pk
        }
        _schemaColumns = next
        _schemaPks = pks
      })
      .catch(() => {
        // Let the next request try again rather than caching the failure.
        if (_schemaColumnsKey === key) _schemaColumnsKey = ''
      })
    return _schemaColumnsReady
  }

  /** @param {any[]} cols */
  const typedColumns = (cols) => cols.map((c) => ({ name: c.name, type: c.dataType ?? c.data_type ?? '' }))

  /**
   * The full completion hints, on demand. The table view's review dock calls
   * this only while it is open, so the cost above is paid only then.
   */
  function buildSqlHints() {
    /** @type {Record<string, Array<string | { name: string, type: string }>>} */
    const columnsByTable = { ..._schemaColumns }
    void tableColumnsVersion
    for (const [key, cols] of tableColumnsCache) {
      columnsByTable[key] = typedColumns(cols)
    }
    if (activeTable && _activeColsTyped.length) {
      columnsByTable[activeTable] = _activeColsTyped
      columnsByTable[`${activeSchema}.${activeTable}`] = _activeColsTyped
    }
    if (_sqlColNames.length) {
      columnsByTable.__result__ = _sqlColNames
    }
    return {
      schemas,
      activeSchema,
      tables: _tableNames,
      columnsByTable,
      enumValues: _sqlEnumValues,
      userFunctions: _sqlUserFunctions,
      loadColumns: loadSchemaColumns,
    }
  }

  const connectionId = $derived(
    connection
      ? `${connection.host}:${connection.port}/${connection.database}@${connection.user}`
      : '',
  )

  /** AI chats follow the connection, not the database (lib/ai-chat-key.js). */
  const aiChatId = $derived(aiChatKey(connection))
  const aiChatMatch = $derived((/** @type {string} */ k) => chatBelongsTo(k, connection))

  // ID of the currently-active saved connection (for highlighting in the palette)
  /** The saved connection last connected from, as onConnected was told it. */
  let connectedSavedId = $state('')

  const activeConnectionId = $derived.by(() => {
    if (!connection) return ''
    // Equal where both say: a port or type left out matches as it always did.
    const agree = (/** @type {any} */ a, /** @type {any} */ b) => a == null || b == null || a === '' || b === '' || String(a) === String(b)
    /** @param {any} c */
    const matches = (c) => {
      if (c.type === 'sqlite') return c.filePath === connection.filePath
      if (c.type === 'd1') return c.databaseId === connection.databaseId && c.accountId === connection.accountId
      // The port and engine too: two local servers on one host, each with a
      // "postgres" database and user, read as one connection and shared their
      // drafts, history and tabs.
      return c.host === connection.host && c.database === connection.database && c.user === connection.user
        && agree(c.port, connection.port) && agree(c.type, connection.type)
    }
    // The saved connection it was opened with, while it still describes it.
    const opened = connectedSavedId ? savedConnections.find((c) => c.id === connectedSavedId) : undefined
    if (opened && matches(opened)) return opened.id
    return savedConnections.find(matches)?.id ?? ''
  })

  const persistConnectionId = $derived(activeConnectionId || connectionId)

  /**
   * Editor tabs and drafts are kept per database, not per saved connection:
   * switching databases inside one connection keeps the same saved id, so a
   * key of the id alone showed one database's query in every other one.
   */
  const sqlDraftKey = $derived(
    persistConnectionId && connection
      ? `${persistConnectionId}::${connection.databaseId ?? connection.database ?? connection.filePath ?? ''}`
      : '',
  )

  /**
   * Title-bar label for the current connection. A file-backed connection would
   * otherwise show its whole path - and a D1 local database's miniflare path
   * (`…/.wrangler/state/v3/d1/miniflare-D1DatabaseObject/<hash>.sqlite`) both
   * overflows the bar and says nothing. Prefer the SQL database name, then the
   * connection's own label, and only fall back to the file's basename.
   */
  const windowTitle = $derived.by(() => {
    const c = connection
    // Nightly says so where the app's name shows, so it isn't taken for Stable.
    if (!c) return $isNightly ? 'Stroke Nightly' : 'Stroke'
    // A provider connection is named after where it lives ("Railway ·
    // luminous-flexibility / MySQL"). Its database name is usually the
    // template's generic one - Railway's `railway`, Supabase's `postgres`,
    // Neon's `neondb` - so titling by database showed "railway" for every
    // Railway service. Title by the name, minus the provider prefix.
    if (c.provider && c.name) return c.name.replace(/^[^·]+·\s*/, '') || c.name
    if (c.database) return c.database
    if (c.name) return c.name
    if (c.filePath) return c.filePath.split(/[\\/]/).pop() || c.filePath
    return 'Stroke'
  })

  /**
   * The saved connection the AI tools should call active. activeConnectionId
   * matches on host, database and user, which misses after switching database
   * inside a connection, for URL and provider connections, and so on; the AI
   * then said "no database is connected" while one was. The id the connection
   * was opened with is exact. (activeConnectionId stays as it is: drafts and
   * history are keyed by it.)
   */
  const mcpActiveId = $derived(
    connection
      ? (connectedSavedId && savedConnections.some((c) => c.id === connectedSavedId) ? connectedSavedId : activeConnectionId) || null
      : null,
  )

  // Keep MCP layer in sync with saved connections + active connection (no passwords sent).
  $effect(() => {
    void mcpUpdateConnections(savedConnections, mcpActiveId)
  })

  // Persist the Query Editor buffer per connection so reopening the tab (or
  // restarting the app) restores where the user left off. Debounced so fast
  // typing doesn't hammer localStorage; gated on `sqlEverOpened` so the initial
  // "SELECT 1;" default can't clobber a real saved draft before the editor is used.
  //
  // Nothing is written for a connection until its editor tabs are on screen
  // (`_sqlTabsRestoredFor`). Switching databases resets the buffer to
  // "SELECT 1;", and that reset used to land as the draft of the database just
  // switched to, before its editor was ever opened. A write still pending for
  // the previous connection is left to finish.
  /** The connection whose editor tabs are open; restoreSqlTabs sets it. */
  let _sqlTabsRestoredFor = ''
  /** @type {ReturnType<typeof setTimeout> | null} */
  let _sqlDraftTimer = null
  $effect(() => {
    const text = sqlText
    const cid = sqlDraftKey
    if (!sqlEverOpened || !cid || _sqlTabsRestoredFor !== cid) return
    // A DDL viewer tab is a scratch buffer, not the user's query draft.
    if (/** @type {any} */ (activeTab)?.draft === false) return
    if (_sqlDraftTimer) clearTimeout(_sqlDraftTimer)
    _sqlDraftTimer = setTimeout(() => saveSqlDraft(cid, text), 400)
  })

  // Every editor tab of the connection too, not only the one in front: title,
  // text and the saved query it belongs to (sql-draft.js).
  /** @type {ReturnType<typeof setTimeout> | null} */
  let _sqlTabsTimer = null
  /** @type {(() => void) | null} */
  let _sqlTabsWrite = null
  function flushSqlTabs() {
    if (_sqlTabsTimer) clearTimeout(_sqlTabsTimer)
    _sqlTabsTimer = null
    const write = _sqlTabsWrite
    _sqlTabsWrite = null
    write?.()
  }
  /** What was last queued, so a table tab's row loads (they rewrite `tabs`) write nothing. */
  let _sqlTabsQueued = ''
  $effect(() => {
    const list = sqlTabsToStore(tabs, activeTabId, sqlText)
    const cid = sqlDraftKey
    if (!cid || _sqlTabsRestoredFor !== cid) return
    const queued = `${cid}\n${JSON.stringify(list)}`
    if (queued === _sqlTabsQueued) return
    _sqlTabsQueued = queued
    if (_sqlTabsTimer) clearTimeout(_sqlTabsTimer)
    _sqlTabsWrite = () => saveSqlTabs(cid, list)
    _sqlTabsTimer = setTimeout(flushSqlTabs, 400)
  })
  // Quitting inside the 400ms would drop the last keystrokes.
  onMount(() => {
    window.addEventListener('beforeunload', flushSqlTabs)
    return () => window.removeEventListener('beforeunload', flushSqlTabs)
  })

  // The open tabs of each database, so connecting again opens them again
  // (open-tabs.js). A database's list is written only once its tabs from last
  // time have been put back: a connect starts from no tabs, and writing that
  // would wipe the list it is about to restore.
  /** @type {Set<string>} */
  const _openTabsReady = new Set()
  /** @type {ReturnType<typeof setTimeout> | null} */
  let _openTabsTimer = null
  /** @type {(() => void) | null} */
  let _openTabsWrite = null
  let _openTabsQueued = ''
  function flushOpenTabs() {
    if (_openTabsTimer) clearTimeout(_openTabsTimer)
    _openTabsTimer = null
    const write = _openTabsWrite
    _openTabsWrite = null
    write?.()
  }
  /** Stop writing this database's list until its tabs are restored again. @param {string} key */
  function holdOpenTabs(key) {
    flushOpenTabs()
    _openTabsReady.delete(key)
  }
  $effect(() => {
    const key = sqlDraftKey
    const list = tabsToStore(tabs, activeTabId)
    if (!key || !_openTabsReady.has(key)) return
    const queued = `${key}\n${JSON.stringify(list)}`
    if (queued === _openTabsQueued) return
    _openTabsQueued = queued
    if (_openTabsTimer) clearTimeout(_openTabsTimer)
    _openTabsWrite = () => saveOpenTabs(key, list)
    _openTabsTimer = setTimeout(flushOpenTabs, 400)
  })
  onMount(() => {
    window.addEventListener('beforeunload', flushOpenTabs)
    return () => window.removeEventListener('beforeunload', flushOpenTabs)
  })

  /**
   * Put back the tabs this database had open last time, in their order, with
   * the one that was in front in front again. Skipped when the user has opened
   * something of their own while the catalog loaded.
   * @param {string} key the database's sqlDraftKey
   */
  async function restoreOpenTabs(key) {
    if (!key || key !== sqlDraftKey || loadSettings().reopenTabs === false) return
    const kept = loadOpenTabs(key)
    if (!kept.length) return
    // What a connect opens by itself: anything else is the user's.
    const automatic = (/** @type {any} */ t) => t.kind === 'welcome' || t.kind === 'redis' || t.kind === 'dynamodb' || (t.kind === 'docs' && !t.collection)
    if (!tabs.every(automatic)) return
    const listed = new Set(tables.map((t) => t.name))
    const sqlTabs = kept.some((k) => k.kind === 'sql') ? restoreSqlTabs() : []
    let si = 0
    /** @type {{ tab: any, active: boolean }[]} */
    const built = []
    for (const k of kept) {
      /** @type {any} */
      let tab = null
      if (k.kind === 'table' && k.table) {
        // A table dropped since is left out; one in another schema is checked when it loads.
        if (k.schema === activeSchema && listed.size && !listed.has(k.table)) continue
        tab = createTableTab(k.schema ?? activeSchema, k.table, /** @type {any} */ (k.tableKind ?? 'table'))
        if (k.view) tab = { ...tab, state: { ...tab.state, ...k.view } }
      } else if (k.kind === 'sql') {
        tab = sqlTabs[si++] ?? null
      } else if (k.kind === 'docs') {
        const name = k.collection ?? ''
        tab = { ...createDocsTab(), collection: name, title: name ? name.slice(name.lastIndexOf('.') + 1) : 'Browse' }
      } else if (PAGE_KINDS.has(k.kind)) {
        tab = createKindTab(/** @type {any} */ (k.kind))
      }
      if (!tab) continue
      if (k.pinned) tab = { ...tab, pinned: true }
      built.push({ tab, active: !!k.active })
    }
    // Editor tabs kept beyond the placeholders (written by an older version) go last.
    for (; si < sqlTabs.length; si++) built.push({ tab: sqlTabs[si], active: false })
    if (!built.length) return
    tabs = built.map((b) => b.tab)
    const front = (built.find((b) => b.active) ?? built[0]).tab
    activeTabId = null
    await activateTab(front.id)
  }

  /** @type {import('$lib/stores/query-history.js').QueryHistoryEntry[]} */
  let queryHistory = $state([])
  /** @type {import('$lib/stores/query-history.js').SavedQuery[]} */
  let savedQueries = $state([])
  /** A request to open the History list in the SQL console (it hands it back).
   *  It was the open state of a side panel, kept across restarts; that
   *  setting is no longer read, so an old "open" cannot pop the list up. */
  let queryHistoryVisible = $state(false)

  function refreshRecentTabs() {
    recentTabs = persistConnectionId ? loadRecentTabs(persistConnectionId) : []
  }

  async function refreshQueryStores() {
    if (!persistConnectionId) {
      queryHistory = []
      savedQueries = []
      return
    }
    const [history, saved] = await Promise.all([
      listQueryHistory(persistConnectionId),
      listSavedQueries(persistConnectionId),
    ])
    queryHistory = history
    savedQueries = saved
  }

  $effect(() => {
    if (commandOpen && persistConnectionId) void refreshQueryStores()
  })
  // Saved queries and folders arriving from another device.
  $effect(() => {
    const on = () => void refreshQueryStores()
    window.addEventListener('stroke:library-synced', on)
    return () => window.removeEventListener('stroke:library-synced', on)
  })

  $effect(() => {
    // Reload recents, charts, and dashboards whenever the active connection changes
    void persistConnectionId
    refreshRecentTabs()
    switchChartsConnection(persistConnectionId)
    switchDashboardsConnection(persistConnectionId)
    switchDiagramsConnection(persistConnectionId)
  })

  $effect(() => {
    if (!commandOpen) return
    showConnectionModal = false
    showSettingsModal = false
    showShortcutsModal = false
  })

  const _aiActive = $derived(aiMode || aiSidebarOpen)

  // The all-tables column map only changes when the table-column cache changes
  // (a new table is fetched), NOT when the user switches to an already-cached
  // table. Splitting it into its own derived means a table click no longer
  // rebuilds this whole object - that rebuild (Object.fromEntries over every
  // cached table) was a main-thread stall on each table switch while AI was open.
  const _allTableColumns = $derived.by(() => {
    if (!_aiActive) return /** @type {Record<string, { name: string, dataType: string, nullable: boolean, enumValues?: string[] }[]>} */ ({})
    return Object.fromEntries(
      [...tableColumnsCache.entries()].map(([key, cols]) => [
        key,
        cols.map(normalizeColumn),
      ]),
    )
  })

  const aiSchemaContext = $derived.by(() => {
    // Only rebuild the expensive schema context when AI is actually visible.
    // When AI is hidden, return a cheap stable object - components using it
    // are either hidden or inert, so stale data is fine.
    if (!_aiActive) {
      return {
        schemas, activeSchema, tables: _tableNames,
        activeTable, columns: [], primaryKey: [], foreignKeys: [],
        allTableColumns: {}, dbType: engineFamily(connection?.type), viewCount: _viewCount,
        environment: connection?.environment ?? null,
        database: connection?.database || connection?.name || '',
      }
    }
    return {
      schemas,
      activeSchema,
      tables: tables.map((t) => ({ name: t.name, rowCount: t.rowCount })),
      activeTable,
      columns: columns.map(normalizeColumn),
      primaryKey,
      foreignKeys,
      allTableColumns: _allTableColumns,
      /** @type {import('$lib/stores/connections.js').DbType} */
      dbType: engineFamily(connection?.type),
      viewCount: _viewCount,
      environment: connection?.environment ?? null,
      database: connection?.database || connection?.name || '',
    }
  })

  const inspectorTarget = $derived.by(() => {
    if (activeTab?.kind !== 'table') return null
    if (inspectorRow !== null) {
      return { kind: 'row', rowIdx: inspectorRow }
    }
    return null
  })

  // Columns/rows narrowed to visible columns for the JSON/text views (the
  // record view filters internally so it can keep original column indices).
  const dataViewColumns = $derived(columns.filter((c) => !hiddenColumns.has(c.name)))
  const dataViewRows = $derived.by(() => {
    if (dataViewMode !== 'json' && dataViewMode !== 'text' && dataViewMode !== 'chart') return []
    // Alternate views consume dense records. Sparse holes would become JSON
    // nulls, and projecting hidden columns would allocate a table-sized array.
    if (windowed) void dataVersion
    const source = windowed ? residentRows(rows) : rows
    if (dataViewColumns.length === columns.length) return source
    const idxs = columns.map((_, i) => i).filter((i) => !hiddenColumns.has(columns[i].name))
    return source.map((r) => idxs.map((i) => r[i]))
  })

  const activeTabIndex = $derived(
    activeTabId ? tabs.findIndex((t) => t.id === activeTabId) : -1,
  )

  /** @returns {TableTabState} */
  function captureTableSnapshot() {
    // A windowed result set holds a sparse array as long as the whole table, so it
    // never goes into `tabs` (a $state proxy would then trap every rows[r][c] read
    // in the draw loop). It's parked in _liveRowsByTab instead and handed back on
    // re-activation together with the window bookkeeping below - so leaving a
    // million-row table and coming back no longer re-runs the fetch and the count.
    return {
      schema: activeSchema,
      table: activeTable,
      // Kept, not re-derived: without it every save turned a view tab back into
      // a table (grid icon, Structure offered) the moment another tab opened.
      tableKind: activeTableKind,
      page,
      pageSize,
      rowSearch,
      rowSort: rowSort ? { ...rowSort } : null,
      rowSortMore: rowSortMore.map((s) => ({ ...s })),
      rowFilters: rowFilters.map((f) => ({ ...f })),
      columns,
      primaryKey,
      foreignKeys,
      rows: windowed ? [] : rows,
      windowedHead: windowed,
      windowedLoaded: windowed ? [..._windowLoaded] : [],
      windowRows: windowed ? _windowRows : 0,
      windowBase: windowed ? _windowBase : 0,
      windowCount: windowed ? _windowCount : 0,
      windowBytesPerRow: windowed ? _windowBytesPerRow : 0,
      windowOrder: windowed ? _windowOrder : null,
      total,
      queryMs,
      // The real flag, not a hardcoded false: a table left mid-fetch has to read
      // as still loading, or leaving the tab makes a 1M-row load look cancelled.
      // applyTableSnapshot only trusts it while that tab is genuinely busy.
      loadingRows,
      error,
      selected: cloneSelection(selected),
      focusedRow,
      focusedCol,
      inspectorRow,
      editingCell: editingCell ? { ...editingCell } : null,
      savingCell: false,
      hiddenColumns: new Set(hiddenColumns),
      filterBarOpen,
      dataViewMode,
      // Structure vs data is per tab, like every other thing on this list. It
      // used to be one module-level `$state` shared by every open table, so
      // opening a second tab reset the first one back to the grid - and the
      // structure you were reading belonged to whichever table was last active.
      tableViewMode,
      structureColumns,
      structureSearch,
      ...(() => { const s = tableGetScroll(); return { scrollLeft: s.left, scrollTop: s.top } })(),
      expandedRows: tableGetExpanded(),
      expandSingleRow,
    }
  }

  /** @param {TableTabState} s @param {string | null} [tabId] - owner, for the live-loading check */
  function applyTableSnapshot(s, tabId = null) {
    page = s.page
    pageSize = s.pageSize ?? loadDefaultPageSize()
    rowSearch = s.rowSearch ?? ''
    rowSort = s.rowSort ? { ...s.rowSort } : null
    rowSortMore = (s.rowSortMore ?? []).map((x) => ({ ...x }))
    rowFilters = (s.rowFilters ?? []).map((f) => ({ ...f }))
    columns = s.columns
    primaryKey = s.primaryKey
    foreignKeys = s.foreignKeys ?? []
    rows = s.rows
    total = s.total
    // The snapshot's count and its filters were taken together, so the sig for
    // the state just restored above is the one this total belongs to.
    _totalSig = rowPredicateSig
    queryMs = s.queryMs
    previewColumns = s.previewColumns ?? []
    loadingRows = !!s.loadingRows && isTabBusy(tabId)
    error = s.error
    selected = cloneSelection(s.selected)
    focusedRow = s.focusedRow
    focusedCol = s.focusedCol ?? null
    inspectorRow = s.inspectorRow ?? null
    editingCell = s.editingCell ? { ...s.editingCell } : null
    savingCell = false
    activeTable = s.table
    hiddenColumns = new Set(s.hiddenColumns)
    filterBarOpen = s.filterBarOpen ?? false
    // Fresh tabs have no stored view mode - honor Settings → Database → Default view.
    dataViewMode = s.dataViewMode ?? /** @type {any} */ (loadSettings().defaultDataView)
    // Tabs opened before this was per-tab have no stored value; the grid is the
    // right default for them. The structure rows travel with the mode so a tab
    // restored into structure paints its OWN columns rather than flashing the
    // previous tab's while the auto-load effect refetches.
    tableViewMode = s.tableViewMode ?? 'data'
    structureColumns = /** @type {any} */ (s.structureColumns ?? [])
    structureSearch = s.structureSearch ?? ''
    expandSingleRow = !!s.expandSingleRow
    // Restore the grid scroll position for this tab. Defer one tick so that
    // if DataTable just remounted (switching from a non-table tab), the new
    // applyScroll binding is in place before we call it - otherwise the old
    // closure reads a null tableContainer and the restore is silently dropped.
    const _restoreLeft = s.scrollLeft ?? 0
    const _restoreTop = s.scrollTop ?? 0
    tick().then(() => tableApplyScroll({ left: _restoreLeft, top: _restoreTop }))
  }

  /** @returns {SqlTabState} */
  function captureSqlSnapshot() {
    return {
      sqlText,
      sqlColumns,
      // The rows themselves stay in _sqlRowsByTab / _sqlViewsByTab.
      sqlRows: [],
      sqlQueryMs,
      sqlMessage,
      // The real flag, not a hardcoded false. Saving a running tab as "idle"
      // is what made a long query look cancelled the moment you left it.
      sqlLoading,
      sqlError,
    }
  }

  /** @param {SqlTabState} s @param {string | null} [tabId] - owner, for the live-running check */
  function applySqlSnapshot(s, tabId = null) {
    sqlText = s.sqlText
    sqlColumns = s.sqlColumns
    const view = tabId ? _sqlViewsByTab.get(tabId) : undefined
    sqlWindowed = !!view
    sqlWindowStatus = null
    sqlRows = view ? view.rows : (tabId ? _sqlRowsByTab.get(tabId) : undefined) ?? s.sqlRows ?? []
    sqlQueryMs = s.sqlQueryMs
    sqlMessage = s.sqlMessage
    sqlLoading = !!s.sqlLoading && isTabBusy(tabId)
    sqlError = s.sqlError
  }

  /**
   * Write a finished run into the tab that started it.
   *
   * A run outlives the tab being in front of it: the editor is one shared
   * component driven by shell-level state, so switching tabs used to swap that
   * state out from under an in-flight query - the spinner stopped, the results
   * pane showed the other tab's snapshot, and whatever came back landed in
   * whichever tab happened to be active by then. The query itself never
   * stopped; only the UI lost track of it.
   *
   * @param {string} tabId
   * @param {Partial<SqlTabState>} patch
   */
  function patchSqlTab(tabId, patch) {
    if (patch.sqlRows) {
      // Rows go beside the tab, never into it (see _sqlRowsByTab).
      if (patch.sqlRows.length) _sqlRowsByTab.set(tabId, patch.sqlRows)
      else _sqlRowsByTab.delete(tabId)
      patch = { ...patch, sqlRows: [] }
    }
    const idx = tabs.findIndex((t) => t.id === tabId && t.kind === 'sql')
    if (idx === -1) return
    const t = tabs[idx]
    const next = [...tabs]
    next[idx] = { ...t, state: cloneSqlTabState({ .../** @type {SqlTabState} */ (t.state), ...patch }) }
    tabs = next
  }

  /**
   * Write a partial update into a table tab's own state, whichever tab is in
   * front. Same contract as patchSqlTab: a row fetch outlives the tab being
   * visible, so its results (and its loading flag) belong to the tab that
   * started it, never to whatever tab happens to be active when it lands.
   * @param {string} tabId
   * @param {Partial<TableTabState>} patch
   */
  function patchTableTab(tabId, patch) {
    const i = tabs.findIndex((t) => t.id === tabId && t.kind === 'table')
    if (i === -1) return
    const next = [...tabs]
    next[i] = { ...next[i], state: { .../** @type {TableTabState} */ (next[i].state), ...patch } }
    tabs = next
  }

  function clearTableEditor() {
    activeTable = null
    page = 1
    pageSize = loadDefaultPageSize()
    rowSearch = ''
    rowSort = null
    rowSortMore = []
    rowFilters = []
    columns = []
    primaryKey = []
    foreignKeys = []
    rows = []
    total = 0
    queryMs = 0
    previewColumns = []
    loadingRows = false
    error = ''
    selected = new Set()
    focusedRow = null
    focusedCol = null
    inspectorRow = null
    editingCell = null
    savingCell = false
  }

  // Raw (non-proxied) row arrays keyed by tab id. `tabs` is a deep-proxied
  // $state, so a rows array stored inside it and read back on re-activation
  // returns a proxy - which the canvas draw() would then index per cell per
  // frame (the scroll-lag regression). We keep the raw reference here and hand it
  // straight back on restore so the live grid always holds a genuine raw array.
  const _liveRowsByTab = new Map()

  function saveActiveTabState() {
    if (!activeTabId) return
    const idx = tabs.findIndex((t) => t.id === activeTabId)
    if (idx === -1) return
    const t = tabs[idx]
    /** @type {StudioTab | null} */
    let updated = null
    if (t.kind === 'table') {
      const state = cloneTableTabState(captureTableSnapshot())
      updated = { ...t, state, title: tableTabTitle(state) }
      // Windowed sets are cached the same way - the sparse array stays raw here
      // and out of the reactive tree. evictColdTabRows drops it once the tab
      // falls out of the recently-viewed window.
      _liveRowsByTab.set(activeTabId, rows)
    } else if (t.kind === 'sql') {
      if (!_sqlViewsByTab.has(activeTabId)) _sqlRowsByTab.set(activeTabId, sqlRows)
      updated = { ...t, state: cloneSqlTabState(captureSqlSnapshot()) }
    }
    if (updated) {
      const next = [...tabs]
      next[idx] = updated
      tabs = next
    }
  }

  /** @param {StudioTab} tab */
  async function applyTabToEditor(tab) {
    // Moving to a tab that isn't a SQL editor parks the editor's run state. A run
    // that finishes while its own tab is in the background leaves the shared
    // `sqlLoading` true (only the owning tab's state is patched), and the next
    // snapshot of ANY sql tab would then capture that stale true as its own.
    if (tab.kind !== 'sql') sqlLoading = false
    if (tab.kind === 'welcome' || tab.kind === 'ai' || tab.kind === 'schema' || tab.kind === 'orm' || tab.kind === 'ddl') {
      clearTableEditor()
      return
    }
    if (tab.kind === 'sql' && tab.state) {
      clearTableEditor()
      applySqlSnapshot(cloneSqlTabState(/** @type {SqlTabState} */ (tab.state)), tab.id)
      return
    }
    if (tab.kind === 'table' && tab.state) {
      const raw = /** @type {TableTabState} */ (tab.state)
      if (raw.schema && raw.schema !== activeSchema) {
        activeSchema = raw.schema
        await loadTables()
      }
      if (raw.columns.length === 0 || raw.evicted) {
        // No cached data - apply lightweight snapshot (no need to clone rows)
        if (windowed) resetWindowing()
        if (raw.evicted) patchTableTab(tab.id, { evicted: false })
        applyTableSnapshot(raw, tab.id)
        // A fetch this tab already has in flight (including a windowed loadRows
        // it started before you left) keeps running and lands here on its own -
        // starting a second one would duplicate the work and fight over the grid.
        if (raw.table && !isTabBusy(tab.id)) void startTabFetch(tab.id)
      } else {
        // Has cached data - clone Sets so mutations don't bleed between tabs, and
        // restore the RAW rows reference (not the proxied tab.state.rows) so the
        // grid doesn't index a proxy on the scroll hot path.
        const snap = cloneTableTabState(raw)
        const rawRows = _liveRowsByTab.get(tab.id)
        if (rawRows) snap.rows = rawRows
        // A windowed tab comes back with its sparse array and its resident window
        // set intact, so the rows already fetched are still on screen and only new
        // windows are requested. The length check is the consistency guard: without
        // the cached array (evicted), fall through to a clean refetch.
        if (raw.windowedHead) {
          const want = raw.windowCount ?? raw.total
          if (Array.isArray(rawRows) && want > 0 && rawRows.length === want) {
            restoreWindowing(raw)
          } else {
            resetWindowing()
            snap.rows = []
            snap.columns = []
            applyTableSnapshot(snap, tab.id)
            if (raw.table && !isTabBusy(tab.id)) void startTabFetch(tab.id)
            return
          }
        } else if (windowed) {
          // Coming from a windowed tab into a normal one.
          resetWindowing()
        }
        applyTableSnapshot(snap, tab.id)
      }
    }
  }

  // F12 or Ctrl/Cmd+Shift+I → toggle DevTools (no-op in release builds)
  createHotkey('F12', (e) => { e.preventDefault(); void toggleDevtools() })
  createHotkey('Mod+Shift+I', (e) => { e.preventDefault(); void toggleDevtools() })

  /**
   * A What's new highlight's button: do the thing it names.
   * @param {import('$lib/whats-new.js').HighlightAction} id
   */
  function handleWhatsNewAction(id) {
    if (id === 'enable-tree-sidebar') {
      updateSettings({ sidebarStyle: 'tree' })
      toast.success('Explorer tree is on', { description: 'Switch back any time in Settings → Labs.' })
    } else if (id === 'open-themes') {
      menuActions.theme?.()
    } else if (id === 'open-shortcuts') {
      openShortcuts()
    } else if (id === 'open-connections') {
      showConnectionModal = true
    } else if (id === 'enable-ai-tab') {
      updateSettings({ aiInTab: true })
      toast.success('AI chat opens in a tab now', { description: 'Switch back any time in Settings → Labs.' })
    } else if (id === 'open-docker') {
      commandPage = 'docker'
      commandOpen = true
    } else if (id === 'open-ai') {
      openAiTab()
    } else if (id === 'open-local-servers') {
      void openLocalServers()
    } else if (id === 'open-migrations') {
      openMigrationsTab()
    } else if (id === 'open-backups') {
      openBackupTab()
    }
  }

  createCommandHotkey('theme.pick', (e) => {
    e.preventDefault()
    menuActions.theme?.()
  })

  /**
   * A dialog is up (Settings, Share, a confirm...). The palette opened over it,
   * two modals deep, with Escape closing the wrong one. One dialog at a time:
   * the palette's shortcuts wait until it is closed.
   */
  function anotherDialogOpen() {
    return !commandOpen && !!document.querySelector('[data-slot="dialog-content"][data-state="open"]')
  }

  createCommandHotkey('palette.open', (e) => {
    if (anotherDialogOpen()) return
    e.preventDefault()
    commandPage = 'root'
    commandOpen = true
  })

  // Ctrl/⌘+P - table search. Registered as a capture-phase window listener (not
  // createHotkey) so it beats the webview's native Print accelerator on
  // WebKitGTK/WebView2 - otherwise the print dialog opens first and the handler
  // never runs. ⌘⇧P is the page navigator, one modifier away.
  $effect(() => {
    /** @param {KeyboardEvent} e */
    function onKeyP(e) {
      if (matchesCommand(e, 'palette.tables')) {
        e.preventDefault()
        e.stopPropagation()
        // Only open+set page mode from a closed state - never yank the page mode
        // if the palette is already open mid-interaction.
        if (commandOpen || anotherDialogOpen()) return
        commandPage = 'tables'
        commandOpen = true
      }
    }
    window.addEventListener('keydown', onKeyP, { capture: true })
    return () => window.removeEventListener('keydown', onKeyP, { capture: true })
  })

  createCommandHotkey('ai.panel', (e) => {
    if (!connection) return
    e.preventDefault()
    if (aiMode) exitAiMode()
    else enterAiMode()
  })

  createCommandHotkey('table.search', (e) => {
    if (commandOpen || showConnectionModal || showSettingsModal) return
    // Inside a code editor (the cell panel's CodeMirror, its find bar
    // included) Mod+F is the editor's own find and replace. Taking it here
    // pulled focus up to the table's row search instead.
    if (e.target instanceof Element && e.target.closest('.cm-editor')) return
    // Find means "search what this page is showing", and on the objects page
    // that is its own box. It used to mean nothing there at all.
    if (activeTab?.kind === 'objects') { e.preventDefault(); objectsFocusSearch?.(); return }
    if (activeTab?.kind === 'search') { e.preventDefault(); dbSearchFocusInput?.(); return }
    // The schema diagram's own search, for whichever of its views is up. The
    // sidebar's filter used to take the key on this page.
    if (activeTab?.kind === 'erd') { e.preventDefault(); void erdTabPage?.focusSearch?.(); return }
    if (activeTab?.kind !== 'table' || !activeTable) {
      // The page's own search, found as `/` finds it; a page with none finds
      // in the sidebar. The sidebar filter took the key on every page with a
      // search box but no handler here (activity log, extensions, shortcuts).
      // The schema page and the SQL tab keep theirs.
      if (activeTab?.kind === 'schema' || activeTab?.kind === 'sql') return
      const target = slashFocusTarget()
      if (target instanceof HTMLInputElement) { e.preventDefault(); target.focus(); target.select() }
      return
    }
    e.preventDefault()
    if (dataViewMode === 'erd' && erdPane?.focusSearch) { void erdPane.focusSearch(); return }
    tableToolbar?.focusRowSearch?.()
  })

  createCommandHotkey('search.database', (e) => {
    if (!connection) return
    e.preventDefault()
    commandOpen = false
    openSearchTab()
  })

  createCommandHotkey('view.extensions', (e) => {
    if (!connection) return
    e.preventDefault()
    commandOpen = false
    if (aiMode) exitAiMode()
    openExtensionsTab()
  })

  createHotkey('Mod+Enter', (e) => {
    if (activeTab?.kind !== 'sql' || !connection) return
    e.preventDefault()
    // The console's Run, as the button does: variables and the LIMIT apply.
    if (sqlConsoleRef?.runEditor) sqlConsoleRef.runEditor()
    else runSql()
  })

  createCommandHotkey('tab.close', (e) => {
    if (!connection) return
    e.preventDefault()
    if (aiMode) { exitAiMode(); return }
    closeActiveTab()
  })

  // Close all tabs. This was the sequence `Mod+K` then `W`, which could not
  // work: `Mod+K` is bound to the command palette, so the first step opened a
  // dialog and moved focus into its search field - the `W` then went in as a
  // character and never reached the document, and on the occasions it did, the
  // palette had already flashed open and shut. A chord whose first key is
  // already a command cannot be a prefix.
  createCommandHotkey('tab.closeAll', (e) => {
    if (!connection) return
    e.preventDefault()
    void closeAllTabs()
  })

  createCommandHotkey('tab.new', (e) => {
    if (!connection) return
    e.preventDefault()
    openWelcomeTab()
  })

  createCommandHotkey('palette.tablesAlt', (e) => {
    if (!connection) return
    e.preventDefault()
    commandPage = 'tables'
    commandOpen = true
  })

  // Tab cycling lives in onWindowKeydownCapture below, not here. Two reasons it
  // cannot go through the hotkey layer:
  //
  //  - `Mod` is the wrong modifier for it. On macOS Mod is ⌘, and ⌘Tab is the
  //    system app switcher: the keydown never reaches the webview, so the
  //    binding was dead on that platform in both directions. Ctrl+Tab is what
  //    every browser uses on all three platforms, and nothing above the app
  //    claims it.
  //  - Tab is a focus key. Anything between the focused element and `document`
  //    that handles focus movement - the grid canvas, the Monaco editors, the
  //    bits-ui overlays - can stop the chord before the document-level bubble
  //    listener sees it. Capture on window is the only phase that is reliably
  //    ahead of all of them.

  // ⌘B / Ctrl+B is bound in the CAPTURE phase on window, not through
  // createHotkey. The hotkey layer listens on `document` in the BUBBLE phase, so
  // anything between the focused element and the document that calls
  // stopPropagation eats the chord first - and the places you most want to hide
  // the sidebar from are exactly those: the Monaco editors, the grid canvas, and
  // the bits-ui overlays. That is why SqlEditor and OrmRunner had to be handed a
  // manual `onmodb` callback to forward the key back out; capture makes the one
  // global binding reach every one of them, so the forwarding is gone.
  //
  // Matching the modifier per platform rather than accepting either one matters
  // on macOS: Ctrl+B is the emacs "move backward" binding that text fields there
  // still honour, and swallowing it would break caret movement in every input.
  /** A dialog is up (the command menu, Settings, a confirm): tab keys leave the tabs behind it alone. */
  function dialogOpen() {
    return commandOpen || showSettingsModal || showShortcutsModal || !!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')
  }
  function onWindowKeydownCapture(/** @type {KeyboardEvent} */ e) {
    if (onTabHistoryKey(e)) return
    // Ctrl+Tab / Ctrl+Shift+Tab cycle tabs on every platform - see the note
    // above the ⌘B block for why this is Ctrl rather than Mod, and why it is
    // captured on window rather than registered as a hotkey. Shift only picks
    // the direction, so both directions are one binding and cannot drift apart.
    const tabStep = matchesCommand(e, 'tab.next') ? 1 : matchesCommand(e, 'tab.prev') ? -1 : 0
    if (tabStep) {
      if (!connection || tabs.length < 2 || dialogOpen()) return
      e.preventDefault()
      e.stopPropagation()
      cycleTab(tabStep)
      return
    }

    // Exact modifiers (via the matcher) on purpose: see above about Ctrl+B on macOS.
    if (!matchesCommand(e, 'view.sidebar')) return
    // The connection dialog owns the screen while it's open, and it binds ⌘B to
    // its own connections rail - toggling the workspace sidebar behind it would
    // be an invisible edit the user only discovers after closing the dialog.
    // Left un-stopped so the dialog's own handler still receives it.
    if (showConnectionModal) return
    e.preventDefault()
    e.stopPropagation()
    toggleSidebar()
  }

  createCommandHotkey('view.statusBar', (e) => {
    // The SQL editor (History) and the AI chat (conversation list) bind it for
    // their own lists. Both listen beside this one, so it toggled the status bar
    // as well as the list.
    if (aiMode || activeTab?.kind === 'sql') return
    e.preventDefault()
    toggleStatusBar()
  })

  // ── Tab history: back and forward, browser-style ─────────────────────────
  // Every switch records the tab it left. Back returns to it, Forward undoes a
  // Back; a new switch after going back drops the forward list, as a browser
  // does. Closed tabs are skipped. The keys are Mod+[ and Mod+], which a code
  // editor keeps for outdent and indent: with focus in one they stand aside.
  /** @type {string[]} */
  let _tabBack = $state([])
  /** @type {string[]} */
  let _tabFwd = $state([])
  /** The tab a Back or Forward is moving to: arriving there is not a new visit. */
  let _tabNavTarget = /** @type {string | null} */ (null)
  let _tabPrev = /** @type {string | null} */ (null)
  $effect(() => {
    const id = activeTabId
    untrack(() => {
      if (id && _tabPrev && id !== _tabPrev) {
        if (id === _tabNavTarget) _tabNavTarget = null
        else {
          _tabBack.push(_tabPrev)
          if (_tabBack.length > 50) _tabBack.shift()
          _tabFwd = []
        }
      }
      _tabPrev = id
      // Arriving on a tab starts it untouched, even if I worked in its editor before.
      _engagedEditor = null
      // Recent tables on the new tab page are the ones I looked at last, not the
      // ones I opened first: going back to a table already open moves it up too.
      const t = id ? tabs.find((x) => x.id === id) : null
      if (t?.kind === 'table' && t.state?.table && persistConnectionId) {
        const top = recentTabs[0]
        if (!top || top.table !== t.state.table || top.schema !== t.state.schema || Date.now() - top.openedAt > 60_000) {
          pushRecentTab(persistConnectionId, { schema: t.state.schema, table: t.state.table, tableKind: t.state.tableKind ?? 'table' })
          refreshRecentTabs()
        }
      }
    })
  })
  /** @param {-1 | 1} dir @returns {boolean} whether it moved */
  function goTabHistory(dir) {
    const from = dir < 0 ? _tabBack : _tabFwd
    const to = dir < 0 ? _tabFwd : _tabBack
    while (from.length) {
      const id = /** @type {string} */ (from.pop())
      if (id === activeTabId || !tabs.some((t) => t.id === id)) continue
      if (activeTabId) to.push(activeTabId)
      _tabNavTarget = id
      void activateTab(id)
      return true
    }
    return false
  }
  // A code editor keeps Mod+[ and Mod+] for outdent and indent, but only once
  // I am working in it: a click or a keystroke there. A page that puts the
  // caret in its editor on its own (the SQL editor, an empty JSON viewer)
  // has not been touched yet, so Back and Forward still walk the tabs.
  /** @type {Element | null} */
  let _engagedEditor = null
  /** @param {Event} e */
  function noteEditorEngaged(e) {
    _engagedEditor = e.target instanceof Element ? e.target.closest('.cm-editor') : null
  }
  /** @param {KeyboardEvent} e @returns {boolean} whether it handled the key */
  function onTabHistoryKey(e) {
    const dir = matchesCommand(e, 'tab.back') ? -1 : matchesCommand(e, 'tab.forward') ? 1 : 0
    if (!dir) {
      // Typing engages; a shortcut pressed with focus in the editor does not.
      if (!e.ctrlKey && !e.metaKey && !['Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) noteEditorEngaged(e)
      return false
    }
    if (!connection || aiMode || showConnectionModal) return false
    // Not behind an open dialog (the command menu, Settings): the tabs would
    // change under it.
    if (dialogOpen()) return false
    const editor = e.target instanceof Element ? e.target.closest('.cm-editor') : null
    if (editor && editor === _engagedEditor) return false
    if (!goTabHistory(dir)) return false
    e.preventDefault()
    e.stopPropagation()
    return true
  }

  /** A query editor tab's own name (TabBar). @param {string} id @param {string} title */
  function renameTab(id, title) {
    tabs = tabs.map((t) => (t.id === id ? { ...t, title, renamed: true } : t))
  }

  // Reopen the most recently closed tab (browser-style).
  createCommandHotkey('tab.reopen', (e) => {
    if (!connection) return
    // In the AI chat it starts a new conversation; reopening a tab behind it as
    // well was the same key doing two things.
    if (aiMode) return
    e.preventDefault()
    reopenLastClosedTab()
  })

  // The connection's own CLI in a terminal tab. Ctrl+` on every platform, as in
  // VS Code (on macOS Cmd+` belongs to the window switcher), and like VS Code it
  // toggles: pressed in the terminal, it goes back to the tab it came from.
  /** The last tab shown before the terminal, however the terminal was reached. */
  let tabBeforeTerminal = /** @type {string | null} */ (null)
  $effect(() => {
    const tab = activeTab
    if (tab && tab.kind !== 'terminal') untrack(() => { tabBeforeTerminal = tab.id })
  })
  // ── Terminal panel (⌘J): the connection's client docked under the page ──
  // Mounted on first open and kept, so hiding it doesn't kill the session.
  /** The sidebar's drawn width, so the title bar's left part matches it (T3-style full-height sidebar). */
  let sidebarDockW = $state(0)
  /** One pane: its tabs live in the title row (T3: one row, not a title over a tab strip). */
  // macOS only: the Windows/Linux bar holds the menus and a centred title, so
  // their tabs stay in their own row (passing them up here hid them entirely).
  const tabsInTitle = $derived(IS_MAC && !!connection && !aiMode && tabBarVisible && paneCount <= 1 && !showConnectionModal)
  /** The element's exact (fractional) border-box width. clientWidth rounds,
   *  and half a pixel was enough to split the sidebar's edge from the title
   *  bar's into two soft lines. @param {HTMLElement} node @param {(w: number) => void} set */
  function exactWidth(node, set) {
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.borderBoxSize?.[0]
      set(box ? box.inlineSize : node.getBoundingClientRect().width)
    })
    ro.observe(node)
    return { destroy: () => ro.disconnect() }
  }
  /** The full-window AI chat, so the title bar's sidebar button can drive its chat list. @type {any} */
  let aiFullRef = $state(null)
  /** The AI chat in its tab, for messages sent from elsewhere. @type {any} */
  /**
   * The AI tab's chat instances. One is on screen (`aiPrimaryKey`); the others
   * are chats still replying after you started or opened another, kept mounted
   * until their reply lands so leaving a chat never cancels it.
   * @type {{ key: string, initialRequest: import('$lib/stores/ai-chat-bridge.js').ChatRequest | null, convId: string | null, busy: boolean }[]}
   */
  let aiInstances = $state([{ key: 'ai-0', initialRequest: null, convId: null, busy: false }])
  let aiPrimaryKey = $state('ai-0')
  let aiListVersion = $state(0)
  let aiInstanceSeq = 0
  /** @type {Record<string, any>} */
  let aiTabRefs = $state({})
  const aiTabRef = $derived(aiTabRefs[aiPrimaryKey] ?? null)
  const aiBackgroundBusy = $derived(aiInstances.filter((i) => i.key !== aiPrimaryKey && i.busy).map((i) => i.convId ?? 'draft'))

  function dropIdleAiInstances() {
    aiInstances = aiInstances.filter((i) => i.key === aiPrimaryKey || i.busy)
  }

  /**
   * An AI chat instance was asked for another chat while replying.
   * @param {string} fromKey
   * @param {import('$lib/stores/ai-chat-bridge.js').ChatRequest} req
   */
  function aiHandoff(fromKey, req) {
    if (req.type === 'delete') {
      aiInstances = aiInstances.filter((i) => i.key === aiPrimaryKey || i.convId !== req.id)
      return
    }
    if (req.type === 'open') {
      const running = aiInstances.find((i) => i.key !== fromKey && i.busy && i.convId === req.id)
      if (running) {
        aiPrimaryKey = running.key
        dropIdleAiInstances()
        return
      }
    }
    const key = `ai-${++aiInstanceSeq}`
    aiInstances = [...aiInstances, { key, initialRequest: req, convId: null, busy: false }]
    aiPrimaryKey = key
    dropIdleAiInstances()
  }

  /**
   * @param {string} key
   * @param {string | null} convId
   * @param {boolean} busy
   */
  function aiBusyChange(key, convId, busy) {
    const inst = aiInstances.find((i) => i.key === key)
    if (!inst) return
    const was = inst.busy
    inst.convId = convId
    inst.busy = busy
    if (was && !busy && key !== aiPrimaryKey) {
      // Its reply is saved: refresh the list now, and once more after the
      // title it generates in the background lands, then let it go.
      aiListVersion++
      setTimeout(() => {
        aiInstances = aiInstances.filter((i) => i.key !== key || i.key === aiPrimaryKey || i.busy)
        aiListVersion++
      }, 8000)
    }
  }
  let aiTabEverOpened = $state(false)
  let terminalDockOpen = $state(false)
  let terminalDockEver = $state(false)
  let terminalDockHeight = $state(Number(loadLayout().terminalDockHeight) || 260)
  /** @type {HTMLDivElement | null} */
  let terminalDockEl = $state(null)
  // The dock slides up from the bottom edge with a transform only, and the
  // page above changes size once, at the keypress, never mid-slide: an open
  // takes its room first and slides into it; a close gives the room back and
  // slides out over the page. Resizing the page on every frame is what made it
  // stutter, and resizing it at the end of the slide is what made it jump.
  /** @type {'closed' | 'opening' | 'open' | 'closing'} */
  let terminalDockPhase = $state('closed')
  const terminalDockShown = $derived(terminalDockPhase !== 'closed')
  const terminalDockOverlay = $derived(terminalDockPhase === 'closing')
  const terminalDockMoving = $derived(terminalDockPhase === 'opening' || terminalDockPhase === 'closing')
  $effect(() => {
    const open = terminalDockOpen
    untrack(() => {
      if (panelMotionOff()) { settlePanel(terminalDockEl); terminalDockPhase = open ? 'open' : 'closed'; return }
      if (open) {
        if (terminalDockPhase === 'open') return
        terminalDockPhase = 'opening'
        void tick()
          .then(() => slidePanel(terminalDockEl, 'bottom', true))
          .then(() => { if (terminalDockOpen) terminalDockPhase = 'open' })
      } else if (terminalDockPhase !== 'closed') {
        terminalDockPhase = 'closing'
        void tick()
          .then(() => slidePanel(terminalDockEl, 'bottom', false))
          .then(() => { if (!terminalDockOpen) terminalDockPhase = 'closed' })
      }
    })
  })
  function toggleTerminalDock() {
    if (!connection) return
    terminalDockOpen = !terminalDockOpen
    if (terminalDockOpen) {
      terminalDockEver = true
      markTerminalUsed(connectionId)
    }
  }

  // Connections whose terminal has been opened before: their shell is started
  // in the background as soon as they connect, so ⌘J shows a prompt that is
  // already logged in. A far server spends most of a second on the TLS and
  // login round trips alone; this moves that wait to before anyone looks.
  // Connections that never used the terminal hold no extra session.
  const TERMINAL_USED_KEY = 'stroke:terminal-used'
  /** @returns {string[]} */
  function terminalUsedIds() {
    try { return JSON.parse(localStorage.getItem(TERMINAL_USED_KEY) || '[]') } catch { return [] }
  }
  /** @param {string | null | undefined} id */
  function markTerminalUsed(id) {
    if (!id) return
    const ids = terminalUsedIds().filter((x) => x !== id)
    ids.unshift(id)
    try { localStorage.setItem(TERMINAL_USED_KEY, JSON.stringify(ids.slice(0, 50))) } catch { /* storage full or blocked */ }
  }
  // The Redis sidebar's redis-cli row (and anyone else) toggles the dock by event.
  $effect(() => {
    const on = () => toggleTerminalDock()
    window.addEventListener('stroke:terminal-dock-toggle', on)
    return () => window.removeEventListener('stroke:terminal-dock-toggle', on)
  })
  $effect(() => { terminalDockStore.set(terminalDockOpen) })
  // A column clicked in the sidebar tree: once its table's rows are up, scroll
  // the grid to that column and light it.
  let pendingFocusColumn = $state(/** @type {{ schema: string, table: string, column: string } | null} */ (null))
  $effect(() => {
    const on = (/** @type {Event} */ e) => { pendingFocusColumn = /** @type {CustomEvent} */ (e).detail ?? null }
    window.addEventListener('stroke:focus-column', on)
    return () => window.removeEventListener('stroke:focus-column', on)
  })
  $effect(() => {
    const p = pendingFocusColumn
    if (!p || loadingRows || activeTab?.kind !== 'table') return
    if (p.table !== activeTable || p.schema !== activeSchema) return
    if (!columns.some((/** @type {any} */ c) => c.name === p.column)) return
    pendingFocusColumn = null
    requestAnimationFrame(() => focusTableColumn?.(p.column))
  })
  // A Redis sidebar click while another tab is showing: bring the Redis page up
  // (it then replays the click).
  $effect(() => {
    const on = () => { if (engineFamily(connection?.type) === 'redis' && activeTab?.kind !== 'redis') openRedisTab() }
    window.addEventListener('stroke:redis-nav', on)
    return () => window.removeEventListener('stroke:redis-nav', on)
  })
  let terminalDockDragStartH = 0
  let terminalDockDragMaxH = 0
  let terminalDockPendingH = 0

  function beginTerminalDockResize() {
    const parentH = terminalDockEl?.parentElement?.clientHeight || window.innerHeight
    terminalDockDragStartH = terminalDockEl ? Math.round(terminalDockEl.getBoundingClientRect().height) : terminalDockHeight
    terminalDockDragMaxH = Math.max(TERMINAL_DOCK_MIN, parentH - TERMINAL_DOCK_CONTENT_MIN)
    terminalDockPendingH = terminalDockDragStartH
  }

  /** @param {number} dy */
  function resizeTerminalDock(dy) {
    terminalDockPendingH = Math.round(Math.min(terminalDockDragMaxH, Math.max(TERMINAL_DOCK_MIN, terminalDockDragStartH + dy)))
    // Straight to the element: no Svelte state write per frame, just one style write.
    if (terminalDockEl) terminalDockEl.style.height = `${terminalDockPendingH}px`
  }

  function finishTerminalDockResize() {
    terminalDockHeight = terminalDockPendingH
    if (terminalDockEl) terminalDockEl.style.height = `${terminalDockHeight}px`
    saveLayout({ terminalDockHeight })
  }

  function resetTerminalDockHeight() {
    const parentH = terminalDockEl?.parentElement?.clientHeight || window.innerHeight
    terminalDockHeight = clampTerminalDockHeight(TERMINAL_DOCK_DEFAULT, parentH)
    if (terminalDockEl) terminalDockEl.style.height = `${terminalDockHeight}px`
    saveLayout({ terminalDockHeight })
  }
  createCommandHotkey('view.terminalDock', (e) => {
    if (!connection) return
    e.preventDefault()
    toggleTerminalDock()
  })
  // Find the connection's CLI and read its version while the app is idle, so
  // the first terminal opens on a cached answer: on Windows that lookup scans
  // the Program Files installs and spawns `--version`, which was most of the
  // wait before the prompt appeared. Best effort; errors are the terminal's
  // to report when it is opened.
  $effect(() => {
    const conn = connection
    const type = dbType
    if (!conn || !type || !connectSettled) return
    const run = () => { void terminalClient({ ...conn, type }).catch(() => {}) }
    return whenIdle(run, { timeout: 4000 })
  })
  // A new connection gets a fresh client: close the old panel's session.
  $effect(() => {
    void connectionId
    untrack(() => {
      terminalDockOpen = false
      terminalDockEver = !!connectionId && terminalUsedIds().includes(String(connectionId))
    })
  })

  createCommandHotkey('view.terminal', (e) => {
    if (!connection) return
    e.preventDefault()
    if (activeTab?.kind === 'terminal') {
      const back = tabs.find((t) => t.id === tabBeforeTerminal) ?? tabs.find((t) => t.kind !== 'terminal')
      if (back) void activateTab(back.id)
      return
    }
    if (aiMode) exitAiMode()
    openTerminalTab()
  })

  createCommandHotkey('view.terminalNew', (e) => {
    if (!connection) return
    e.preventDefault()
    if (aiMode) exitAiMode()
    openNewTerminalTab()
  })

  // Tab-bar visibility toggle moved here so Mod+Shift+T can reopen closed tabs.
  createCommandHotkey('view.tabBar', (e) => {
    e.preventDefault()
    toggleTabBar()
  })

  // ── Data views / find & replace / database switching ─────────────────────

  const DATA_VIEW_CYCLE = /** @type {const} */ (['table', 'json', 'record', 'text', 'chart'])

  // Cycle through the table data views (Table → JSON → Record → Text → Chart).
  createCommandHotkey('table.cycleView', (e) => {
    if (!connection || !activeTable || columns.length === 0) return
    e.preventDefault()
    const i = DATA_VIEW_CYCLE.indexOf(/** @type {any} */ (dataViewMode))
    dataViewMode = /** @type {any} */ (DATA_VIEW_CYCLE[(i + 1) % DATA_VIEW_CYCLE.length])
  })

  // Jump straight to a data view: Alt+1 Table, Alt+2 JSON, Alt+3 Record,
  // Alt+4 Text, Alt+5 Chart.
  for (const [i, view] of DATA_VIEW_CYCLE.entries()) {
    createCommandHotkey(`table.view.${i + 1}`, (e) => {
      if (!connection || !activeTable || columns.length === 0) return
      e.preventDefault()
      dataViewMode = /** @type {any} */ (view)
    })
  }

  /** A letter typed on the New tab page, for the command menu to open with. */
  let commandSeed = $state('')
  // The New tab page is a launcher: typing on it starts a search, as its
  // search bar says, instead of the letters going nowhere. Only with nothing
  // focused that takes text, and not for the keys that mean something on
  // their own here (/ focuses a search, ? lists the shortcuts, Space).
  $effect(() => {
    /** @param {KeyboardEvent} e */
    const onKey = (e) => {
      if (activeTab?.kind !== 'welcome' || commandOpen || e.defaultPrevented || e.isComposing) return
      if (e.ctrlKey || e.metaKey || e.altKey || e.key.length !== 1 || '/? '.includes(e.key)) return
      const el = document.activeElement
      if (isTypingTarget(el) || (el && el !== document.body && !el.closest('[data-studio-region="main"]'))) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return
      e.preventDefault()
      commandSeed = e.key
      commandPage = 'root'
      commandOpen = true
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  /** Run `fn` once the command menu has closed and returned focus. @param {() => void} fn */
  function afterPalette(fn) {
    requestAnimationFrame(() => requestAnimationFrame(fn))
  }

  /** Flip the window in or out of full screen. Shared by F11 and the View menu. */
  async function toggleFullscreen() {
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      const win = getCurrentWindow()
      await win.setFullscreen(!(await win.isFullscreen()))
    } catch { /* not Tauri, or the window refused - nothing to fall back to */ }
  }

  /** Open another Stroke window (⌘⇧N and File ▸ New window). */
  function openNewWindow() {
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('open_new_window'))
      .catch((err) => toast.error('Could not open a new window', { description: errorText(err) }))
  }

  /**
   * What the menu bar can do, by name. Every entry is an action that already
   * exists elsewhere in this component - the bar is a second door to them, not a
   * second implementation.
   */
  const menuActions = $derived({
    newTab: () => openWelcomeTab(),
    newSql: () => openNewSqlTab(),
    newWindow: openNewWindow,
    openConnection: () => (showConnectionModal = true),
    disconnect: () => { if (connection) showDisconnectDialog = true },
    openSettings: () => (showSettingsModal = true),
    closeTab: () => { if (activeTabId) void closeTab(activeTabId) },
    closeAllTabs: () => void closeAllTabs(),

    search: () => tableToolbar?.focusRowSearch?.(),
    findReplace: () => openFindReplacePanel(),
    findInDatabase: () => openSearchTab(),
    applyEdits: () => void applyEdits(),
    copyEditsSql: () => void copyEditsSql(),
    resetEdits: () => resetEdits({ undoable: true }),

    toggleSidebar,
    toggleChat: () => { if (aiMode) exitAiMode(); toggleAiSidebar() },
    zoomIn: () => increaseZoom(),
    zoomOut: () => decreaseZoom(),
    zoomReset: () => resetZoom(),
    fullscreen: () => void toggleFullscreen(),
    commandPalette: () => { commandPage = 'root'; commandOpen = true },

    objects: () => openObjectsTab(),
    insights: () => openInsightsTab(),
    schema: () => openSchemaTab(),
    erd: () => openErdTab(),
    dataDiff: () => openDataDiffTab(),
    migrations: () => openMigrationsTab(),
    localServers: () => { commandOpen = false; void openLocalServers() },
    dashboard: () => openDashboardTab(),
    logs: () => openLogsTab(),
    extensions: () => openExtensionsTab(),

    shortcuts: () => openShortcuts(),
    changelog: () => void openExternalUrl('https://stroke.click/changelog?utm_source=stroke-app&utm_medium=menu&utm_campaign=changelog'),
    reportIssue: () => (showReportIssueDialog = true),
    // ⌘A from the native menu: select all in whatever has focus.
    selectAll: () => {
      const el = /** @type {HTMLElement | null} */ (document.activeElement)
      if (selectAllInFocus()) return
      // The editor and the grid have their own select-all on ⌘A: hand them the key.
      const ev = new KeyboardEvent('keydown', { key: 'a', code: 'KeyA', metaKey: IS_MAC, ctrlKey: !IS_MAC, bubbles: true, cancelable: true })
      const handled = el ? !el.dispatchEvent(ev) : false
      if (!handled) document.execCommand('selectAll')
    },
    theme: () => { commandPage = /** @type {any} */ ('theme'); commandOpen = true },
    keybindings: () => { settingsSection = 'keybindings'; showSettingsModal = true },
    account: () => openLicenseTab(),
    checkUpdates: () => void updateDialog?.checkNow?.(),
    about: () => (showAboutModal = true),
  })

  // A second Stroke window. Same process and the same connection - the backend
  // holds one pool - so this is another view of the session, which is what makes
  // "the table on one screen, the editor on the other" possible.
  createCommandHotkey('window.new', (e) => {
    e.preventDefault()
    openNewWindow()
  })

  // Staged grid changes: ⌘S writes them, ⌘⌥S copies the SQL. Both are guarded on
  // there being staged changes AND a table tab being active, so the SQL editor's
  // own ⌘S (save query) is untouched - the two never both apply.
  createHotkey('Mod+S', (e) => {
    // A query editor in front saves its query from anywhere in the tab (the
    // results, the lists); inside the editor its own Mod-S already has. Stays
    // on Mod+S whatever "Apply staged changes" is remapped to: it is the
    // editor's save key, which the editor binds itself.
    if (activeTab?.kind === 'sql' && /** @type {any} */ (activeTab).draft !== false) {
      e.preventDefault()
      void sqlConsoleRef?.saveQuery?.()
    }
  }, { conflictBehavior: 'allow', preventDefault: false })
  createCommandHotkey('table.apply', (e) => {
    if (activeTab?.kind !== 'table' || pendingEditCount === 0) return
    e.preventDefault()
    void applyEdits()
  })
  // Not ⌘⇧S: that already opens the SQL editor everywhere in the app, and a
  // chord that means two things depending on whether a cell was edited is worse
  // than one extra modifier.
  createCommandHotkey('table.copySql', (e) => {
    if (activeTab?.kind !== 'table' || pendingEditCount === 0) return
    e.preventDefault()
    void copyEditsSql()
  })
  // Discard them: ⌘⌥⌫. Guarded the same way, and deliberately NOT a bare ⌘⌫ -
  // that deletes the selected rows, and the two are the last pair in the app
  // that should share a chord. Deletion of work in progress also earns a
  // modifier more than applying it does.
  // Discard every staged change. Alt+⌫ is what the Reset button advertises and
  // what the hand reaches for; ⌘⌥⌫ stays bound because it shipped and someone's
  // fingers know it.
  for (const id of ['table.discard', 'table.discardAlt']) {
    createCommandHotkey(id, (e) => {
      if (activeTab?.kind !== 'table' || pendingEditCount === 0) return
      // `input-shortcuts.js` shields the editing chords from this layer, but it
      // resolves these to no editing mode and so lets them through. Alt+⌫ is
      // also word-delete in a text field, and discarding every staged change
      // because someone reached for that is not a trade worth making.
      if (isTypingTarget(document.activeElement)) return
      e.preventDefault()
      resetEdits({ undoable: true })
    })
  }

  // Find & replace in the current table - editor-style Ctrl/⌘+H.
  createCommandHotkey('table.findReplace', (e) => {
    // In a code editor this is the editor's own replace, not the table's.
    if (e.target instanceof Element && e.target.closest('.cm-editor')) return
    if (!connection || !activeTable || columns.length === 0 || !findReplaceEnabled) return
    e.preventDefault()
    openFindReplacePanel()
  })

  // Also bind Cmd/Ctrl+Alt+F (VS Code's macOS "replace" shortcut). On macOS the OS
  // swallows Cmd+H to hide the app, so Mod+H never reaches us there - this is the
  // reliable cross-platform binding.
  createCommandHotkey('table.findReplaceAlt', (e) => {
    // In a code editor this is the editor's own replace, not the table's.
    if (e.target instanceof Element && e.target.closest('.cm-editor')) return
    if (!connection || !activeTable || columns.length === 0 || !findReplaceEnabled) return
    e.preventDefault()
    openFindReplacePanel()
  })

  // Switch to saved database connection N (Mod+Alt+1..9) - plain digits, not
  // shifted ones, so the binding survives non-US keyboard layouts.
  for (let n = 1; n <= 9; n++) {
    createCommandHotkey(`connection.switchTo.${n}`, (e) => {
      const conn = savedConnections[n - 1]
      if (!conn) return
      e.preventDefault()
      if (conn.id && conn.id === activeConnectionId) return
      void handleSwitchDatabase(conn)
    })
  }

  // Page navigator - the VS Code chord, one modifier off ⌘P's table search.
  createCommandHotkey('palette.pages', (e) => {
    if (anotherDialogOpen()) return
    e.preventDefault()
    commandPage = 'pages'
    commandOpen = true
  })

  // Data view (⌘⌥D). It used to be ⌘⇧D; that key now disconnects, which is the
  // more consequential of the two and the one worth having under the easier
  // chord.
  createCommandHotkey('view.data', (e) => {
    if (!connection) return
    e.preventDefault()
    void focusDataView()
  })

  // Open the keyboard-shortcuts reference (Ctrl/⌘+/ - same key as Mod+? without shift).
  createCommandHotkey('help.shortcuts', (e) => {
    if (commandOpen || showConnectionModal || showSettingsModal || showShortcutsModal) return
    e.preventDefault()
    openShortcuts()
  })

  // ── Leader key ──────────────────────────────────────────────────────────
  // ⌘; (Ctrl+; elsewhere), then one key. The panel lists them, and the
  // letters are the words' first letters, so they are learned by using them.
  let leaderOpen = $state(false)
  /** @param {number} n */
  function goToTab(n) {
    if (!connection || tabs.length === 0) return
    const idx = n === 9 ? tabs.length - 1 : Math.min(n - 1, tabs.length - 1)
    void activateTab(tabs[idx].id)
  }
  /** @type {import('./LeaderPanel.svelte').LeaderAction[]} */
  const leaderActions = $derived([
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ key: String(n), label: `Tab ${n}`, run: () => goToTab(n) })),
    ...(connection
      ? [
          { key: 's', label: 'New SQL query', run: () => openNewSqlTab() },
          { key: 'a', label: 'AI chat', run: () => openAiTab() },
          { key: 't', label: 'Terminal', run: () => { if (aiMode) exitAiMode(); openTerminalTab() } },
          { key: 'e', label: 'Schema diagram', run: () => openErdTab() },
          { key: 'b', label: 'Show or hide sidebar', run: () => toggleSidebar() },
          { key: 'l', label: 'Activity log', run: () => openLogsTab() },
          { key: 'w', label: 'Close tab', run: () => { if (activeTabId) void closeTab(activeTabId) } },
          { key: 'r', label: 'Reopen closed tab', run: () => reopenLastClosedTab() },
        ]
      : []),
    { key: 'c', label: 'Connections', run: () => { showConnectionModal = true } },
    { key: 'k', label: 'Command menu', run: () => { commandOpen = true } },
    { key: ',', label: 'Settings', run: () => { showSettingsModal = true } },
    { key: '/', label: 'All shortcuts', run: () => openShortcuts() },
  ])
  createCommandHotkey('leader', (e) => {
    e.preventDefault()
    leaderOpen = !leaderOpen
  })

  // Jump straight to tab N (Ctrl/⌘+1..8); 9 always jumps to the last tab -
  // the same convention as browsers and editors.
  for (let n = 1; n <= 9; n++) {
    createCommandHotkey(`tab.goto.${n}`, (e) => {
      if (!connection || tabs.length === 0) return
      e.preventDefault()
      const idx = n === 9 ? tabs.length - 1 : Math.min(n - 1, tabs.length - 1)
      void activateTab(tabs[idx].id)
    })
  }

  createCommandHotkey('view.logs', (e) => {
    e.preventDefault()
    openLogsTab()
  })

  // Toggle the bottom query-log console.
  createCommandHotkey('view.queryLog', (e) => {
    e.preventDefault()
    queryLogOpen = !queryLogOpen
  })

  createCommandHotkey('theme.next', (e) => {
    e.preventDefault()
    cycleTheme()
  })

  createCommandHotkey('theme.prev', (e) => {
    e.preventDefault()
    restorePreviousTheme()
  })

  // Refresh everything - schemas, table list, and the active table's rows.
  createCommandHotkey('view.refreshAll', (e) => {
    if (!connection) return
    e.preventDefault()
    void (async () => {
      await handleRefresh()
      toast.success('Refreshed', { description: 'Schemas, tables, and rows reloaded' })
    })()
  })

  // Disconnect (⌘⇧D) - opens the confirm dialog, where Enter confirms.
  createCommandHotkey('connection.disconnect', (e) => {
    if (!connection) return
    e.preventDefault()
    showDisconnectDialog = true
  })

  createCommandHotkey('view.sql', (e) => {
    if (!connection) return
    e.preventDefault()
    void focusSqlView()
  })

  createCommandHotkey('view.orm', (e) => {
    if (!connection) return
    e.preventDefault()
    openOrmTab()
  })

  createCommandHotkey('sidebar.filter', (e) => {
    if (commandOpen || showConnectionModal || showSettingsModal) return
    e.preventDefault()
    const el = document.querySelector('[data-sidebar-filter]')
    if (el instanceof HTMLElement) {
      if (!sidebarOpen) toggleSidebar()
      el.focus()
    }
  })

  // Table toolbar menus - open the Filter / Sort / Columns menu for the active
  // table tab (data view only). Guarded so they don't fire while typing.
  /** @param {KeyboardEvent} e */
  function tableMenuHotkeyGuard(e) {
    if (activeTab?.kind !== 'table' || tableViewMode !== 'data') return false
    if (commandOpen || showConnectionModal || showSettingsModal) return false
    const el = document.activeElement
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return false
    return true
  }

  createCommandHotkey('table.filterMenu', (e) => {
    if (!tableMenuHotkeyGuard(e)) return
    e.preventDefault()
    // Seeded with the column the cell cursor is on: the filter you want is
    // nearly always about the cell you are looking at.
    tableToolbar?.openFilterMenu?.(dataTable?.focusedColumnName?.() ?? '')
  })

  createCommandHotkey('table.sortMenu', (e) => {
    if (!tableMenuHotkeyGuard(e)) return
    e.preventDefault()
    tableToolbar?.openSortMenu?.()
  })

  createCommandHotkey('table.columnsMenu', (e) => {
    if (!tableMenuHotkeyGuard(e)) return
    e.preventDefault()
    tableToolbar?.openColumnsMenu?.()
  })

  // Switch connection. The shortcuts dialog has listed ⌘⇧C under Navigation for
  // as long as it has existed, and nothing was bound to it - the quick-access
  // tile now prints the chord, which is the wrong place to find out it does
  // nothing.
  createCommandHotkey('connection.switch', (e) => {
    e.preventDefault()
    commandOpen = false
    if (aiMode) exitAiMode()
    showConnectionModal = true
  })

  // Reset the active table tab to its unfiltered default (clears search, filters,
  // sort, hidden columns, custom view, and resets the data view + page). Works in
  // any table view mode, but not while typing in an input.
  createCommandHotkey('table.resetView', (e) => {
    if (activeTab?.kind !== 'table' || !activeTable) return
    if (commandOpen || showConnectionModal || showSettingsModal) return
    const el = document.activeElement
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (el instanceof HTMLElement && el.isContentEditable)) return
    e.preventDefault()
    resetTableView()
  })

  createHotkey('Escape', (e) => {
    // A dialog opened from inside another (Add a theme, over Settings) closes
    // itself; closing the one under it as well took both down at once.
    if (e.defaultPrevented) return
    if (document.querySelectorAll('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]').length > 1) return
    // Close dialogs in reverse z-index order (topmost first).
    // Each branch prevents lower-priority handlers from firing.
    if (commandOpen)           { e.preventDefault(); commandOpen = false;           return }
    if (showShortcutsModal)    { e.preventDefault(); showShortcutsModal = false;    return }
    if (showMyShares)          { e.preventDefault(); showMyShares = false;          return }
    if (showAiModelSettings)   { e.preventDefault(); showAiModelSettings = false;   return }
    if (showAboutModal)        { e.preventDefault(); showAboutModal = false;        return }
    if (showInsiderModal)      { e.preventDefault(); showInsiderModal = false;      return }
    if (showDisconnectDialog)  { e.preventDefault(); showDisconnectDialog = false;  return }
    if (showCreateTableDialog) { e.preventDefault(); showCreateTableDialog = false; return }
    if (showDockerModal)       { e.preventDefault(); showDockerModal = false;       return }
    if (showMcpPanel)          { e.preventDefault(); showMcpPanel = false;          return }
    if (showPhonePanel)       { e.preventDefault(); showPhonePanel = false;       return }
    // The connection dialog closes itself: it goes back to its list first, and
    // asks before dropping a half-filled form. Closing it here skipped both.
    if (showConnectionModal) return
    if (showSettingsModal)     { e.preventDefault(); showSettingsModal = false;     return }
    if (vcolPanelOpen)         { e.preventDefault(); vcolPanelOpen = false;         return }
    // Any other open dialog (What's new, a confirm, a component's own) closes
    // itself on Escape; the cell, filter and inspector under it stay as they are.
    if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
    if (editingCell) {
      e.preventDefault()
      editingCell = null
      return
    }
    if (filterBarOpen) { e.preventDefault(); filterBarOpen = false; return }
    if (!inspectorTarget) return
    e.preventDefault()
    closeInspector()
    // The library's defaults prevent and stop every Escape before this runs,
    // handled or not, so a dialog missing from the list above never closed.
  }, { preventDefault: false, stopPropagation: false })

  createCommandHotkey('table.deleteRows', (e) => deleteRowsHotkey(e))
  // Ctrl+Delete too, while the command keeps its default: on a PC keyboard
  // Delete is the key for it, and the grid already leaves the modified Delete
  // to this handler (a bare Delete clears the cell).
  createHotkey('Mod+Delete', (e) => deleteRowsHotkey(e), () => ({
    conflictBehavior: 'allow',
    enabled: bindingFor('table.deleteRows') === 'Mod+Backspace',
  }))
  /** @param {KeyboardEvent} e */
  function deleteRowsHotkey(e) {
    if (commandOpen || showConnectionModal || showSettingsModal) return
    // Ctrl+Backspace is the word-delete shortcut in inputs/textareas - don't steal it
    const el = document.activeElement
    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      (el instanceof HTMLElement && el.isContentEditable)
    ) return
    if (activeTab?.kind !== 'table' || !activeTable) return
    // No checkbox selection is not "nothing to delete": the grid falls back to
    // the focused row, which is the row the menu offers this chord on.
    e.preventDefault()
    stageDeleteSelectedRows()
  }

  createCommandHotkey('view.refresh', (e) => {
    if (!connection) return
    if (commandOpen || showConnectionModal || showSettingsModal) return
    // The schema page refreshes itself on Mod+R (its own listener).
    if (activeTab?.kind === 'schema') return
    // Inside a SQL editor Mod+R is the editor's own (run the statement at the
    // cursor). Hotkeys with a modifier fire in editable fields too, so this ran
    // right after it and started the WHOLE buffer, replacing that run.
    if (e.defaultPrevented || (e.target instanceof Element && e.target.closest('.sql-editor-host'))) return
    e.preventDefault()
    void handleModRefresh({ statementOnly: true })
  // The library calls preventDefault() before the callback by default, which
  // made `e.defaultPrevented` above always true: Mod+R returned there and never
  // refreshed a table. Off here, defaultPrevented means another handler took
  // the key, which is what the check is for, and the callback prevents it itself.
  }, { preventDefault: false })

  // Alt+X empties the table search from anywhere in the tab - the ✕ and Escape
  // both want the caret already in the box, and the point of a search you are
  // done with is that you have moved on to the rows.
  createCommandHotkey('table.clearSearch', (e) => {
    if (!connection) return
    if (commandOpen || showConnectionModal || showSettingsModal) return
    if (activeTab?.kind !== 'table' || !activeTable) return
    if (!rowSearch.trim()) return
    e.preventDefault()
    tableToolbar?.clearRowSearch?.()
  })

  // Alt+N stages a new row, the same thing the toolbar's Add does. It joins the
  // Alt family the grid already uses for what is in front of you - Alt+F filter
  // by this value, Alt+E exclude it, Alt+D duplicate this row - and it appends,
  // so holding it out for three rows is three rows. Mod+Escape clears the band.
  createCommandHotkey('table.addRow', (e) => {
    if (!connection) return
    if (commandOpen || showConnectionModal || showSettingsModal) return
    if (activeTab?.kind !== 'table' || !activeTable) return
    // The typing guard keeps Alt+N out of the search box and every other field,
    // but the staged band is the one place you are typing AND want another row -
    // "again for another" is the whole point of it, and it is not a chord any
    // text field claims.
    const typingIn = document.activeElement
    if (isTypingTarget(typingIn) && !(typingIn instanceof HTMLElement && typingIn.closest('[data-new-row]'))) return
    e.preventDefault()
    dtBeginInsertRow?.()
  })

  // F5 reloads what you are looking at, not the app.
  //
  // It was bound to nothing, so the webview took it and reloaded the document -
  // which tears down the session, redials the connection, re-reads the catalog
  // and refetches every list, for what anyone pressing F5 over a table means:
  // fetch these rows again. It is `handleModRefresh` now, the same contextual
  // refresh ⌘R runs, and it is always prevented so the reload cannot happen by
  // accident with unsaved edits staged.
  createCommandHotkey('view.refreshKey', (e) => {
    e.preventDefault()
    if (!connection) return
    if (commandOpen || showConnectionModal || showSettingsModal) return
    void handleModRefresh()
  })

  // Ctrl+Arrow (Windows/Linux) or Cmd+Arrow (Mac) for pagination and scroll.
  // Uses a raw listener instead of createHotkey because:
  //   1. macOS intercepts Ctrl+Arrow at the OS level for Mission Control.
  //   2. Raw listeners read current reactive signal values at call time.
  $effect(() => {
    /** @param {KeyboardEvent} e */
    function onArrowKey(e) {
      const mod = e.ctrlKey || e.metaKey
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
      // Bail before the guards below for plain arrows - they belong to the grid,
      // and this listener sits on their hot path (key repeat while scrolling).
      if (!mod && !e.altKey) return
      if (commandOpen || showConnectionModal || showSettingsModal) return
      const el = document.activeElement
      if (
        el instanceof HTMLInputElement ||
        el instanceof HTMLTextAreaElement ||
        (el instanceof HTMLElement && el.isContentEditable)
      ) return

      // Ctrl/Cmd+Alt+Left/Right → scroll grid to the first / last column.
      // From the sidebar the same chord cycles its sections instead.
      if (e.altKey) {
        if (activeTab?.kind !== 'table' || !activeTable || isFocusInRegion('sidebar')) return
        if (e.key === 'ArrowLeft') { e.preventDefault(); scrollTableLeft(); return }
        if (e.key === 'ArrowRight') { e.preventDefault(); scrollTableRight(); return }
        return
      }

      // Ctrl/Cmd+Up → scroll table to top; Ctrl/Cmd+Down → scroll table to bottom
      if (e.key === 'ArrowUp' && !e.shiftKey) {
        e.preventDefault()
        scrollTableTop()
        return
      }
      if (e.key === 'ArrowDown' && !e.shiftKey) {
        e.preventDefault()
        scrollTableBottom()
        return
      }

      // Left/Right: pagination (table tabs only)
      if (activeTab?.kind !== 'table' || !activeTable) return
      if (e.shiftKey) {
        // Ctrl/Cmd+Shift+Left → first page, Ctrl/Cmd+Shift+Right → last page
        if (e.key === 'ArrowLeft') {
          if (page <= 1) return
          e.preventDefault()
          void handlePageChange(1)
        } else {
          const lastPage = Math.max(1, Math.ceil(total / effectivePageSize))
          if (page >= lastPage) return
          e.preventDefault()
          void handlePageChange(lastPage)
        }
      } else {
        if (e.key === 'ArrowLeft') {
          if (page <= 1) return
          e.preventDefault()
          void handlePageChange(page - 1)
        } else {
          if (total >= 0 && page * effectivePageSize >= total) return
          e.preventDefault()
          void handlePageChange(page + 1)
        }
      }
    }
    document.addEventListener('keydown', onArrowKey)
    return () => document.removeEventListener('keydown', onArrowKey)
  })

  // The mouse's dedicated back/forward buttons are swallowed, and do nothing
  // else. There is no in-app history to walk any more, but the default still has
  // to be suppressed: left alone, the webview acts on them itself and walks its
  // *document* history, which in a Tauri window means navigating away from the
  // app's own page.
  //
  // Registered in the capture phase so a handler that stops propagation on its own
  // subtree (the grid canvas has several) can't swallow the button first.
  $effect(() => {
    /** @param {MouseEvent} e */
    function onMouseNav(e) {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
    }
    /** Swallow the paired auxclick/mouseup so the webview can't act on them either. */
    function swallowAux(/** @type {MouseEvent} */ e) {
      if (e.button === 3 || e.button === 4) e.preventDefault()
    }
    document.addEventListener('mousedown', onMouseNav, { capture: true })
    document.addEventListener('auxclick', swallowAux, { capture: true })
    document.addEventListener('mouseup', swallowAux, { capture: true })
    return () => {
      document.removeEventListener('mousedown', onMouseNav, { capture: true })
      document.removeEventListener('auxclick', swallowAux, { capture: true })
      document.removeEventListener('mouseup', swallowAux, { capture: true })
    }
  })

  // F11 (all platforms) and Cmd+Ctrl+F (macOS standard) for fullscreen toggle.
  $effect(() => {
    const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
    if (!isTauri) return
    /** @param {KeyboardEvent} e */
    async function onFullscreenKey(e) {
      const isF11 = matchesCommand(e, 'view.fullscreen')
      const isMacFullscreen = e.key === 'f' && e.metaKey && e.ctrlKey && !e.shiftKey && !e.altKey
      if (!isF11 && !isMacFullscreen) return
      e.preventDefault()
      await toggleFullscreen()
    }
    document.addEventListener('keydown', onFullscreenKey)
    return () => document.removeEventListener('keydown', onFullscreenKey)
  })

  // "/" focuses the search box for whatever is on screen - the sidebar filter,
  // the settings search, a dialog's own field. It resolves its target from the
  // live DOM rather than being bound per field, so a search box added later is
  // reachable without anyone registering it. See $lib/focus-search.js.
  createCommandHotkey('search.focus', (e) => {
    if (isTypingTarget(document.activeElement)) return
    const el = /** @type {HTMLInputElement | null} */ (slashFocusTarget())
    if (!el) return
    e.preventDefault()
    el.focus()
    // Select what is there: "/" then typing should replace a stale query, which
    // is what every other search-on-slash does. The caret lands at the end for
    // anyone who meant to append.
    el.select?.()
  })

  createCommandHotkey('help.shortcutsKey', (e) => {
    if (commandOpen || showConnectionModal || showSettingsModal || showShortcutsModal) return
    // Was a tag check, which missed contenteditable and anything Monaco routes
    // through a non-textarea - so "?" in those opened the shortcuts panel
    // mid-sentence.
    if (isTypingTarget(document.activeElement)) return
    e.preventDefault()
    openShortcuts()
  })

  // Same panel via a modifier chord (Ctrl/⌘+?), which works even while a text
  // field is focused, unlike the bare "?".
  createCommandHotkey('help.shortcutsAlt', (e) => {
    if (commandOpen || showConnectionModal || showSettingsModal || showShortcutsModal) return
    e.preventDefault()
    openShortcuts()
  })

  createCommandHotkey('settings.open', (e) => {
    if (commandOpen || showConnectionModal || showShortcutsModal) return
    e.preventDefault()
    showSettingsModal = !showSettingsModal
  })

  createCommandHotkey('ai.sidebar', (e) => {
    if (!connection) return
    if (commandOpen || showConnectionModal || showSettingsModal) return
    e.preventDefault()
    toggleAiSidebar()
  })

  createHotkey('Alt+I', (e) => {
    if (commandOpen || showConnectionModal || showSettingsModal) return
    e.preventDefault()
    showInsiderModal = !showInsiderModal
  })

  /** @returns {boolean} */
  function isFocusInRegion(region) {
    const el = document.activeElement
    if (!el || !(el instanceof HTMLElement)) return false
    return !!el.closest(`[data-studio-region="${region}"]`)
  }

  /** @param {{ statementOnly?: boolean }} [opts] statementOnly: Mod+R, which in a
   *  SQL tab runs the statement at the cursor; F5 re-runs the whole query. */
  async function handleModRefresh(opts = {}) {
    if (isFocusInRegion('sidebar')) {
      // Opening a table from the sidebar leaves focus on its row, so this is
      // where Mod+R lands right after - and it reloaded the list alone, leaving
      // the open table's rows as they were. The open table first, then the list.
      if (activeTab?.kind === 'table' && activeTable) await loadRows()
      await loadTables({ force: true })
      return
    }
    if (activeTab?.kind === 'sql') {
      // Mod+R in a SQL tab is "run the statement at the cursor" (Run ▾, the
      // shortcuts list), from wherever focus is in the tab.
      if (opts.statementOnly) sqlConsoleRef?.runStatementAtCursor?.()
      // The console's Run, so variables and the LIMIT apply as they do on
      // the Run button; the raw path is only a fallback before it mounts.
      else if (sqlConsoleRef?.runEditor) sqlConsoleRef.runEditor()
      else await runSql()
      return
    }
    if (activeTab?.kind === 'table' && activeTable) {
      await loadRows()
      return
    }
    if (activeTab?.kind === 'schema') {
      await loadSchemas()
      await loadTables({ force: true })
      return
    }
    if (activeTab?.kind === 'security') {
      securityPageRef?.refresh()
      return
    }
    if (activeTab?.kind === 'data-diff') {
      // Re-lists the source/target pickers. Mod+R means "reload what this page is
      // showing" everywhere else, and on this page what it shows IS those lists.
      await dataDiffPageRef?.refresh()
      return
    }
    if (activeTab?.kind === 'dashboard') {
      await refreshDashboardCharts()
      return
    }
    // Document stores and Redis browse in pages of their own: they reload on
    // this event, and the sidebar's collections and keys re-list beside them.
    if (activeTab?.kind === 'docs' || activeTab?.kind === 'redis') {
      window.dispatchEvent(new CustomEvent('stroke:refresh-view'))
      await loadTables({ force: true, quiet: true })
      return
    }
    await loadTables({ force: true })
  }

  async function refreshDashboardCharts() {
    const dash = get(dashboards).find((d) => d.id === get(activeDashboardId))
    if (!dash) return
    const charts = get(savedCharts)
    const isDark = get(isCurrentThemeDark)
    // Loaded here, not at startup: only a dashboard refresh needs it.
    const { buildOption } = await import('$lib/chart-utils.js')
    await Promise.all(
      dash.items.map(async (item) => {
        const chart = charts.find((c) => c.id === item.chartId)
        if (!chart?.sql) return
        try {
          const result = await executeSql(chart.sql)
          const cols = result.columns ?? []
          const rows = result.rows ?? []
          const option = buildOption({
            type: chart.config.type,
            columns: cols,
            rows,
            xCol: chart.config.xCol,
            yCol: chart.config.yCol,
            zCol: chart.config.zCol,
            groupCol: chart.config.groupCol,
            isDark,
            title: chart.config.title,
          })
          updateChart(chart.id, { previewOption: option })
        } catch {
          // silently skip failed charts
        }
      })
    )
  }

  /** Only the panel goes: the cursor and the checked rows stay where they are. */
  function closeInspector() {
    inspectorRow = null
  }

  /** @type {HTMLDivElement | null} */
  let sidebarDockEl = $state(null)
  let sidebarSliding = false
  async function toggleSidebar() {
    if (!connection) return
    // In AI mode the window's one sidebar button shows and hides the chat list.
    if (aiMode) { aiFullRef?.toggleChats?.(); return }
    // One slide at a time: a second press mid-slide would start from a width
    // the first one is still animating.
    if (sidebarSliding) return
    const open = !sidebarOpen
    saveLayout({ navSidebarOpen: open })
    if (panelMotionOff() || !sidebarDockEl) { sidebarOpen = open; return }
    // The dock's edge moves and the sidebar inside keeps its width and is
    // clipped, so it never reflows; the page beside it is told a resize is
    // under way, so the grid and the terminal refit once, at the end.
    sidebarSliding = true
    beginPanelResize('sidebar')
    try {
      if (open) {
        sidebarOpen = true
        await tick()
        await openPanel(sidebarDockEl, 'width')
      } else {
        await closePanel(sidebarDockEl, 'width')
        sidebarOpen = false
      }
    } finally {
      endPanelResize()
      sidebarSliding = false
    }
  }


  // The AI panel slides in from the right edge with a transform only, lying
  // over the page while it moves, so the page beside it is laid out once
  // rather than on every frame. Switching to or from full AI mode is instant
  // (a different layout).
  /** @type {HTMLDivElement | null} */
  let aiPanelEl = $state(null)
  /** @type {'closed' | 'opening' | 'open' | 'closing'} */
  let aiPanelPhase = $state(untrack(() => (aiSidebarOpen && !aiMode ? 'open' : 'closed')))
  const aiPanelShown = $derived(aiPanelPhase !== 'closed')
  const aiPanelOverlay = $derived(aiPanelPhase === 'closing')
  let aiPanelMode = untrack(() => aiMode)
  $effect(() => {
    const want = aiSidebarOpen && !aiMode
    const modeFlip = aiMode !== aiPanelMode
    aiPanelMode = aiMode
    untrack(() => {
      if (modeFlip || panelMotionOff()) { settlePanel(aiPanelEl); aiPanelPhase = want ? 'open' : 'closed'; return }
      if (want) {
        if (aiPanelPhase === 'open') return
        aiPanelPhase = 'opening'
        void tick()
          .then(() => slidePanel(aiPanelEl, 'right', true))
          .then(() => { if (aiSidebarOpen && !aiMode) aiPanelPhase = 'open' })
      } else if (aiPanelPhase !== 'closed') {
        aiPanelPhase = 'closing'
        void tick()
          .then(() => slidePanel(aiPanelEl, 'right', false))
          .then(() => { if (!(aiSidebarOpen && !aiMode)) aiPanelPhase = 'closed' })
      }
    })
  })

  function toggleAiSidebar() {
    if (!connection) return
    if (!AI_SIDEBAR_ENABLED) { if (aiMode) exitAiMode(); else enterAiMode(); return }
    aiSidebarOpen = !aiSidebarOpen
    saveLayout({ aiSidebarOpen })
  }

  /** Open where AI messages go: the sidebar, or full AI mode while it is off. */
  function openAiSurface() {
    if (!AI_SIDEBAR_ENABLED) { openAiTab(); return }
    if (!aiSidebarOpen) {
      aiSidebarOpen = true
      aiSidebarEverOpened = true
      saveLayout({ aiSidebarOpen: true })
    }
  }
  const aiTargetRef = () => (AI_SIDEBAR_ENABLED ? aiSidebarRef : $appAiInTab ? aiTabRef : aiFullRef)

  function toggleStatusBar() {
    statusBarVisible = !statusBarVisible
    saveLayout({ statusBarVisible })
  }

  function toggleTabBar() {
    tabBarVisible = !tabBarVisible
    saveLayout({ tabBarVisible })
  }

  function toggleTableToolbar() {
    tableToolbarVisible = !tableToolbarVisible
    saveLayout({ tableToolbarVisible })
  }

  /**
   * Route "Fix with AI" from SqlConsole into the AI sidebar.
   * Opens the sidebar if hidden, then sends the composed message.
   * @param {{ error: string, sql: string }} detail
   */
  function handleFixWithAi({ error, sql }) {
    if (!connection) return
    // Ensure sidebar is visible
    openAiSurface()
    const msg =
      `Fix this SQL error.\n\nError:\n${error}\n\nSQL:\n\`\`\`sql\n${sql}\n\`\`\`\n\n` +
      `Return the corrected SQL in a \`\`\`sql block and a brief explanation.`
    // Wait for the (lazily-imported) sidebar to mount before sending, so the very
    // first "Fix with AI" use doesn't drop the message while the chunk loads.
    whenRefReady(aiTargetRef, (r) => r.sendMessage(msg))
  }

  /**
   * A statement's Ask AI action in the SQL editor: the chat opens with the
   * statement in its message box, the caret above it for the question.
   * @param {string} sql
   */
  function askAiAboutSql(sql) {
    if (!connection || !sql.trim()) return
    openAiSurface()
    const block = `\n\n\`\`\`${queryLanguageFor(dbType)?.fence ?? 'sql'}\n${sql.trim()}\n\`\`\``
    whenRefReady(aiTargetRef, (r) => (r.draftMessage ? r.draftMessage(block) : r.sendMessage(`Explain this SQL.${block}`)))
  }

  /** Send a whole prompt to the AI chat as it is (Explain's Ask AI). @param {string} prompt */
  function askAiPrompt(prompt) {
    if (!connection || !prompt.trim()) return
    openAiSurface()
    whenRefReady(aiTargetRef, (r) => r.sendMessage(prompt))
  }

  /**
   * A statement's New tab action: a fresh editor tab holding it, run there.
   * The console runs it, so its marks and variables start clean for the tab.
   * @param {string} sql
   */
  async function runSqlInNewTab(sql) {
    restoreSqlTabs()
    const count = tabs.filter((t) => t.kind === 'sql').length
    openSqlTabWith(sql, count === 0 ? 'Query Editor' : `Query Editor ${count + 1}`)
    await tick()
    whenRefReady(() => sqlConsoleRef, (r) => r.runEditor?.())
  }

  /** Escalate a command-palette quick-ask into the full sidebar chat. */
  /** @param {string} q */
  function handleAskContinue(q) {
    if (!connection || !q) return
    openAiSurface()
    whenRefReady(aiTargetRef, (r) => r.sendMessage(q))
  }

  /** Context-aware Accept from the AI sidebar - routes into the right editor. */
  /** @param {{ kind: 'sql' | 'code', lang?: string, content: string }} detail */
  async function handleAiSidebarAccept(detail) {
    if (detail.kind === 'code' && activeTab?.kind === 'orm') {
      const lang = (detail.lang ?? '').toLowerCase()
      if (lang === 'prisma' || /\bprisma\./.test(detail.content)) ormMode = 'prisma'
      else if (lang === 'drizzle' || /\bdb\.(select|insert|update|delete)\b/.test(detail.content)) ormMode = 'drizzle'
      ormCode = detail.content
      openOrmTab()
      toast.success(`Inserted into ${ormMode} editor`)
      return
    }
    await openQueryInEditor(detail.content)
    toast.success('Inserted into SQL editor')
  }

  /** @param {1 | -1} direction */
  function cycleTab(direction) {
    const idx = cycleTabIndex(tabs, activeTabIndex, direction)
    if (idx < 0) return
    void activateTab(tabs[idx].id)
  }

  // ── Experimental Vim mode - global layer ────────────────────────────────────
  // `:` opens the command palette (command mode); `gt` / `gT` cycle tabs. Only
  // fires on "neutral" surfaces - inputs, Monaco editors, and the data grid own
  // their own Vim handling. A focusin listener keeps the status indicator honest.
  let _vimGPending = false
  let _vimGTimer = /** @type {ReturnType<typeof setTimeout> | 0} */ (0)
  /** @param {KeyboardEvent} e */
  function handleGlobalVimKey(e) {
    if (!$appVimMode || e.metaKey || e.ctrlKey || e.altKey) return
    const el = document.activeElement
    if (isTextEntryTarget(el) || el?.closest?.('[data-canvas-table]')) return
    const k = e.key
    if (_vimGPending) {
      _vimGPending = false
      if (_vimGTimer) { clearTimeout(_vimGTimer); _vimGTimer = 0 }
      if (k === 't') { e.preventDefault(); if (tabs.length > 1) cycleTab(1); return }
      if (k === 'T') { e.preventDefault(); if (tabs.length > 1) cycleTab(-1); return }
    }
    if (k === ':') { e.preventDefault(); commandOpen = true; setVimSubMode('command'); return }
    if (k === 'g') { _vimGPending = true; e.preventDefault(); _vimGTimer = setTimeout(() => { _vimGPending = false }, 700); return }
  }
  function handleVimFocusIn() {
    if (!$appVimMode) return
    const el = document.activeElement
    if (el?.closest?.('[data-vim-editor], .sql-editor-host') || el?.closest?.('[data-canvas-table]')) return // owned by their own layers
    const isInput = el instanceof HTMLElement &&
      (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
    setVimSubMode(isInput ? 'insert' : 'normal')
  }
  onMount(() => {
    document.addEventListener('keydown', handleGlobalVimKey, true)
    document.addEventListener('focusin', handleVimFocusIn)
    return () => {
      document.removeEventListener('keydown', handleGlobalVimKey, true)
      document.removeEventListener('focusin', handleVimFocusIn)
    }
  })

  function resetTabs() {
    // The editor tabs being closed are written first; the next connection
    // restores its own when its editor opens.
    flushSqlTabs()
    _sqlTabsRestoredFor = ''
    holdOpenTabs(sqlDraftKey)
    tabs = []
    activeTabId = null
    // Every tab id in the map/MRU/stack just died with the tab list - drop them
    // so old connections' row arrays and reopen descriptors can't be retained.
    _liveRowsByTab.clear()
    _tabRowsMru = []
    closedTabStack = []
    _loadSeqByTab.clear()
    fetchingTabIds.clear()
    _sqlQueryIdByTab.clear()
    for (const id of [..._sqlViewsByTab.keys()]) forgetSqlResult(id)
    _sqlRowsByTab.clear()
    _autoRefreshByTab.clear()
    _autoRefreshTick += 1
    _busyJobs.clear()
    _busyTick += 1
    // Every tab id in the history just died with the tab list.
    clearTableEditor()
    sqlText = 'SELECT 1;'
    sqlColumns = []
    sqlRows = []
    sqlQueryMs = 0
    sqlMessage = ''
    sqlLoading = false
    sqlError = ''
    sqlMultiResults = []
  }

  function openWelcomeTab() {
    const existing = tabs.find((t) => t.kind === 'welcome')
    if (existing) {
      activeTabId = existing.id
      clearTableEditor()
      return
    }
    saveActiveTabState()
    const tab = createWelcomeTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  function dropWelcomeTabs() {
    tabs = tabs.filter((t) => t.kind !== 'welcome')
  }

  /**
   * The connection's editor tabs from last time, opened the first time an
   * editor opens for it (once per connection: after that, what is open is what
   * is kept). Returns the tabs it added.
   * @param {{ activate?: boolean }} [opts] bring forward the one that was in front
   * @returns {StudioTab[]}
   */
  function restoreSqlTabs({ activate = false } = {}) {
    const cid = sqlDraftKey
    if (!cid || _sqlTabsRestoredFor === cid) return []
    _sqlTabsRestoredFor = cid
    const kept = loadSqlTabs(cid)
    if (!kept.length) return []
    const added = kept.map((k) => {
      const tab = /** @type {any} */ (createSqlTab(k.sql, k.title))
      if (/** @type {any} */ (k).renamed) tab.renamed = true
      return k.savedQueryId ? { ...tab, savedQueryId: k.savedQueryId } : tab
    })
    tabs = [...tabs, ...added]
    if (activate) {
      const front = added[Math.max(0, kept.findIndex((k) => k.active))]
      activeTabId = front.id
      clearTableEditor()
      applySqlSnapshot(cloneSqlTabState(/** @type {SqlTabState} */ (front.state)))
    }
    return added
  }

  function openSqlTab() {
    saveActiveTabState()
    dropWelcomeTabs()
    // A query editor, not a DDL viewer: those are SQL tabs too, but scratch.
    const existing = tabs.find((t) => t.kind === 'sql' && /** @type {any} */ (t).draft !== false)
    if (existing) {
      void activateTab(existing.id)
      return
    }
    const fresh = _sqlTabsRestoredFor !== sqlDraftKey
    if (restoreSqlTabs({ activate: true }).length) return
    // Seed a fresh Query Editor tab. If one was already open for this
    // connection (keep-alive), reuse the live buffer so we don't clobber
    // Q2/Q3/etc.; otherwise restore the last saved draft for this connection
    // (survives tab close, app restart, and a switch to another database and
    // back). Falls back to the default when there's no draft.
    const tab = createSqlTab(
      fresh ? (loadSqlDraft(sqlDraftKey) ?? undefined) : sqlText,
    )
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
    applySqlSnapshot(cloneSqlTabState(/** @type {SqlTabState} */ (tab.state)))
  }

  // Always open a brand-new, empty SQL editor tab (multiple allowed), unlike
  // openSqlTab which focuses the single existing one. Wired to the Cmd-K
  // "New SQL Editor" command so several query editors can be open at once;
  // the existing per-tab snapshot swap keeps each tab's buffer/results intact.
  function openNewSqlTab() {
    // The kept tabs first, so the new one is numbered after them.
    restoreSqlTabs()
    // Numbered after the highest one open, not by how many there are: with
    // "Query Editor 2" closed, a count gave the new tab a name already in use.
    const used = tabs
      .filter((t) => t.kind === 'sql')
      .map((t) => (t.title === 'Query Editor' ? 1 : Number(/^Query Editor (\d+)$/.exec(t.title ?? '')?.[1] ?? 0)))
    const top = used.length ? Math.max(...used) : 0
    openSqlTabWith(undefined, top === 0 ? 'Query Editor' : `Query Editor ${top + 1}`)
  }

  /**
   * Open a brand-new SQL editor tab seeded with `sql` - the editor is where long
   * SQL belongs (search, folding, selection, run), rather than a scrollable dialog.
   * @param {string|undefined} sql @param {string} title
   * @param {{ draft?: boolean }} [opts] `draft: false` keeps this buffer out of the
   *   per-connection Query Editor draft (a DDL dump must not clobber it).
   */
  function openSqlTabWith(sql, title, { draft = true } = {}) {
    saveActiveTabState()
    // The connection's kept editor tabs come back beside a new one. A DDL
    // viewer alone leaves them where they are.
    if (draft) restoreSqlTabs()
    dropWelcomeTabs()
    const tab = { ...createSqlTab(sql, title), draft }
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
    applySqlSnapshot(cloneSqlTabState(/** @type {SqlTabState} */ (tab.state)))
  }

  /**
   * SQL for a schema object from the sidebar, in a new editor tab: its
   * definition, or a CREATE template whose placeholders turn into snippet
   * fields (Tab walks them) once the editor holds the tab.
   * @param {{ text: string, title: string, snippet?: string }} spec
   */
  /**
   * New table. The dialog writes Postgres, MySQL or SQLite DDL; SQL Server and
   * ClickHouse got Postgres DDL from it (double quotes, serial, timestamptz)
   * that they reject, so there it opens the editor on the engine's own
   * CREATE TABLE, with its fields to Tab through.
   */
  function openNewTable() {
    const fam = sqlFamily(dbType)
    if (fam === 'mssql' || fam === 'clickhouse') {
      const s = SQL_SNIPPETS.find((x) => x.name === 'CREATE TABLE' && x.only?.includes(fam))
      if (s) { openObjectSql({ text: '', title: 'New table', snippet: s.body }); return }
    }
    // GoogleSQL: Spanner keys the table after the column list, and BigQuery
    // names the dataset. Both checked against their emulators.
    if (dbType === 'spanner' && !spannerIsPg()) {
      openObjectSql({ text: '', title: 'New table', snippet: 'CREATE TABLE ${1:name} (\n  id INT64 NOT NULL,\n  ${2:column} ${3:STRING(MAX)},\n  created_at TIMESTAMP NOT NULL OPTIONS (allow_commit_timestamp = true)\n) PRIMARY KEY (id)' })
      return
    }
    // PostgreSQL dialect: no serial (it asks for a sequence kind), so a
    // bit-reversed identity, the kind Spanner recommends. Checked on the emulator.
    if (dbType === 'spanner') {
      openObjectSql({ text: '', title: 'New table', snippet: 'CREATE TABLE ${1:name} (\n  id bigint GENERATED BY DEFAULT AS IDENTITY (BIT_REVERSED_POSITIVE) PRIMARY KEY,\n  ${2:column} ${3:varchar} NOT NULL,\n  created_at timestamptz DEFAULT now() NOT NULL\n)' })
      return
    }
    // Oracle and Snowflake: identity and timestamp types of their own. The
    // Oracle one was run in sqlplus on Oracle 23 Free.
    if (dbType === 'oracle') {
      openObjectSql({ text: '', title: 'New table', snippet: 'CREATE TABLE ${1:name} (\n  id NUMBER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,\n  ${2:column} ${3:VARCHAR2(255)} NOT NULL,\n  created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL\n)' })
      return
    }
    if (dbType === 'snowflake') {
      openObjectSql({ text: '', title: 'New table', snippet: 'CREATE TABLE ${1:name} (\n  id NUMBER AUTOINCREMENT PRIMARY KEY,\n  ${2:column} ${3:VARCHAR} NOT NULL,\n  created_at TIMESTAMP_TZ DEFAULT CURRENT_TIMESTAMP() NOT NULL\n)' })
      return
    }
    if (dbType === 'bigquery') {
      openObjectSql({ text: '', title: 'New table', snippet: `CREATE TABLE ${activeSchema ? activeSchema + '.' : ''}\${1:name} (\n  id INT64 NOT NULL,\n  \${2:column} \${3:STRING},\n  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP()\n)` })
      return
    }
    showCreateTableDialog = true
  }

  function openObjectSql({ text, title, snippet }) {
    if (aiMode) exitAiMode()
    openSqlTabWith(text, title, { draft: false })
    if (!snippet) return
    const tabId = activeTabId
    let tries = 0
    const apply = () => {
      if (activeTabId !== tabId) return
      if (sqlConsoleRef?.applySnippet?.(snippet)) return
      // The console mounts lazily on the first SQL tab.
      if (++tries < 90) requestAnimationFrame(apply)
    }
    void tick().then(apply)
  }

  /**
   * Open a read-only DDL tab, or re-focus the one already showing this object.
   * @param {string} ddlText @param {string} title
   */
  function openDdlTab(ddlText, title) {
    const existing = tabs.find((t) => t.kind === 'ddl' && t.title === title)
    if (existing) {
      // Refresh in place - the object may have been altered since it was opened.
      tabs = tabs.map((t) => (t.id === existing.id ? { ...t, state: { ddlText } } : t))
      void activateTab(existing.id)
      return
    }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createDdlTab(ddlText, title)
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  /** AI chat: a tab beside the others, or the window's AI mode. */
  function openAiTab() {
    if ($appAiInTab && connection) {
      if (aiMode) exitAiMode()
      openSingletonTab({ find: findAiTab, create: createAiTab })
      return
    }
    enterAiMode()
  }

  /**
   * The sidebar's Chats list: open that chat (or a new one) in the AI tab.
   * @param {string | null} id
   */
  function openAiChat(id) {
    requestChat(id ? { type: 'open', id } : { type: 'new' })
    openAiTab()
  }

  // Open a pro-gated singleton tab: focus it if already open, otherwise create,
  // append, and activate it. Replaces ~13 near-identical open*Tab bodies.
  // `capability` gates availability; `capabilityFirst` runs that gate before the
  // pro check (so an unavailable feature returns silently rather than showing the
  // pro upsell) - matching the original per-tab ordering.
  /**
   * @param {{ find: (tabs: any[]) => any, create: () => any, capability?: () => boolean, capabilityFirst?: boolean }} cfg
   */
  function openSingletonTab({ find, create, capability, capabilityFirst = false }) {
    if (capabilityFirst && capability && !capability()) return
    if (!capabilityFirst && capability && !capability()) return
    const existing = find(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = create()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  function openSchemaTab() {
    openSingletonTab({ find: findSchemaTab, create: createSchemaTab, capability: () => hasSchemaExplorer })
  }

  function openOrmTab() {
    openSingletonTab({ find: findOrmTab, create: createOrmTab })
  }

  /** The live schema written out as Prisma / Drizzle source. */
  function openOrmSchemaTab() {
    openSingletonTab({ find: findOrmSchemaTab, create: createOrmSchemaTab, capability: () => !isKV })
  }

  function openSecurityTab() {
    openSingletonTab({ find: findSecurityTab, create: createSecurityTab, capability: () => hasSecurity, capabilityFirst: true })
  }

  function openBackupTab() {
    openSingletonTab({ find: findBackupTab, create: createBackupTab })
  }

  function openLogsTab() {
    openSingletonTab({ find: findLogsTab, create: createLogsTab })
  }

  function openInsightsTab() {
    openSingletonTab({ find: findInsightsTab, create: createInsightsTab })
  }

  function openAdvisorTab() {
    openSingletonTab({ find: findAdvisorTab, create: createAdvisorTab })
  }

  /** The hidden game. Reached only by typing its word into a table's search. */
  function openGolfTab() {
    openSingletonTab({ find: findGolfTab, create: createGolfTab })
  }

  function openObjectsTab() {
    openSingletonTab({ find: findObjectsTab, create: createObjectsTab })
  }

  /** The connection's own CLI in a real terminal. Not pro-gated: it is the
   *  engine's free client, Stroke only hosts it. */
  function openTerminalTab() {
    const existing = findTerminalTab(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createTerminalTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  /** Another terminal tab: a second psql beside the first, numbered. */
  function openNewTerminalTab() {
    if (!connection) return
    saveActiveTabState()
    dropWelcomeTabs()
    const n = tabs.filter((t) => t.kind === 'terminal').length + 1
    const tab = { ...createTerminalTab(), title: n > 1 ? `Terminal ${n}` : 'Terminal' }
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  /** The Redis keyspace workspace. NOT pro-gated - it's the primary (and only)
   *  interface for a Redis connection, so it must open on connect for everyone. */
  function openRedisTab() {
    const existing = findRedisTab(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createRedisTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  /** The DynamoDB tables workspace: like Redis, the connection's only page. */
  function openDynamoTab() {
    const existing = findDynamoTab(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createDynamoTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  /**
   * The document browser (MongoDB, CouchDB, Elasticsearch, Firestore,
   * Cassandra...), one tab per collection like table tabs. A collection
   * already open is focused; the blank Browse tab a connection opens on takes
   * the first collection picked; any other pick opens its own tab. No
   * collection: back to the docs tab used last, or a blank one.
   * @param {string} [collection]
   */
  function openDocsTab(collection) {
    const docs = tabs.filter((t) => t.kind === 'docs')
    if (collection === undefined) {
      const last = docs.find((t) => t.id === activeTabId) ?? docs.at(-1)
      if (last) { void activateTab(last.id); return }
      collection = ''
    }
    const name = /** @type {string} */ (collection)
    const same = docs.find((t) => (/** @type {any} */ (t).collection ?? '') === name)
    if (same) { void activateTab(same.id); return }
    const title = name ? name.slice(name.lastIndexOf('.') + 1) : 'Browse'
    const blank = name ? docs.find((t) => !(/** @type {any} */ (t).collection)) : null
    if (blank) {
      tabs = tabs.map((t) => (t.id === blank.id ? /** @type {any} */ ({ ...t, collection: name, title }) : t))
      void activateTab(blank.id)
      return
    }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = /** @type {any} */ ({ ...createDocsTab(), collection: name, title })
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  function openExtensionsTab() {
    openSingletonTab({ find: findExtensionsTab, create: createExtensionsTab })
  }

  function openMapTab() {
    openSingletonTab({ find: findMapTab, create: createMapTab })
  }

  /** Open (or focus) a per-extension detail tab. Non-singleton: one tab per id. */
  function openExtensionDetailTab(ext) {
    const existing = findExtensionDetailTab(tabs, ext.id)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createExtensionDetailTab(ext.id, ext.name)
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  /** The Account page. With no connection open there are no tabs, so it
   *  opens as a page over the connect screen instead. */
  let accountPageOpen = $state(false)
  $effect(() => { if (connection) untrack(() => (accountPageOpen = false)) })

  function openLicenseTab() {
    if (!connection) { accountPageOpen = true; return }
    const existing = findLicenseTab(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createLicenseTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  /** Shared links as a tab; without a connection there is no tab bar, so the overlay. */
  /** What the Queries tab shows: History, Saved or the saved charts. */
  let queriesView = $state(/** @type {'history' | 'saved' | 'charts'} */ ('history'))

  /** The Queries tab (history, saved queries, saved charts), on a view. @param {'history' | 'saved' | 'charts'} [view] */
  function openQueriesTab(view = 'history') {
    if (!connection) return
    commandOpen = false
    queriesView = view
    const existing = findQueriesTab(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createQueriesTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  function openSharesTab() {
    commandOpen = false
    showSettingsModal = false
    if (!connection) { showMyShares = true; return }
    const existing = findSharesTab(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createSharesTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }
  // Anything can ask for the page (the share dialog, Settings, the AI's link
  // card) through share-flow.js without a callback chain.
  let _sharesReq = 0
  onMount(() => sharesPageRequest.subscribe((n) => {
    if (n > _sharesReq) { _sharesReq = n; openSharesTab() }
  }))

  /** Keyboard shortcuts as a tab; without a connection there is no tab bar, so the overlay. */
  function openShortcuts() {
    if (!connection) { showShortcutsModal = true; return }
    const existing = findShortcutsTab(tabs)
    if (existing) { void activateTab(existing.id); return }
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = createShortcutsTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  function openJsonTab() {
    openSingletonTab({ find: findJsonTab, create: createJsonTab })
  }

  function openChartsTab() {
    openSingletonTab({ find: findChartsTab, create: createChartsTab })
  }

  function openDashboardTab() {
    openSingletonTab({ find: findDashboardTab, create: createDashboardTab })
  }

  /** @param {string} [focusTable] Scope the ERD to one table + its FK neighbors. */
  function openErdTab(focusTable = '') {
    erdFocusTable = typeof focusTable === 'string' ? focusTable : ''
    openSingletonTab({ find: findErdTab, create: createErdTab })
  }

  function openDiagramsTab() {
    const existing = findDiagramsTab(tabs)
    if (existing) { activateTab(existing.id); return }
    const tab = createDiagramsTab()
    tabs = [...tabs, tab]
    activeTabId = tab.id
  }

  function openSearchTab() {
    openSingletonTab({ find: findSearchTab, create: createSearchTab })
  }

  function openNewNotebookTab() {
    saveActiveTabState()
    dropWelcomeTabs()
    const nb = createNotebook()
    const tab = createNotebookTab(nb, null)
    tabs = [...tabs, tab]
    activeTabId = tab.id
    clearTableEditor()
  }

  async function openNotebookFromFile() {
    try {
      const result = await openNotebookFile()
      if (!result) return
      const nb = deserializeNotebook(result.content)
      saveActiveTabState()
      dropWelcomeTabs()
      const tab = createNotebookTab(nb, result.path)
      tabs = [...tabs, tab]
      activeTabId = tab.id
      clearTableEditor()
    } catch (err) {
      toast.error(`Failed to open notebook: ${/** @type {Error} */ (err).message}`)
    }
  }

  function openSchemaTimelineTab() {
    openSingletonTab({ find: findSchemaTimelineTab, create: createSchemaTimelineTab })
  }

  function openDataDiffTab() {
    openSingletonTab({ find: findDataDiffTab, create: createDataDiffTab })
  }

  function openMigrationsTab() {
    openSingletonTab({ find: findMigrationsTab, create: createMigrationsTab })
  }

  /**
   * Update the state of a notebook tab (called by NotebookEditor via onupdate).
   * @param {string} tabId
   * @param {{ notebook?: import('$lib/notebook.js').Notebook, filePath?: string | null, dirty?: boolean, title?: string }} updates
   */
  function updateNotebookTab(tabId, updates) {
    tabs = tabs.map((t) => {
      if (t.id !== tabId || t.kind !== 'notebook') return t
      const next = { ...t }
      if (updates.title) next.title = updates.title
      next.state = { .../** @type {any} */ (t.state) }
      if (updates.notebook !== undefined) next.state.notebook = updates.notebook
      if (updates.filePath !== undefined) next.state.filePath = updates.filePath
      if (updates.dirty !== undefined) next.state.dirty = updates.dirty
      return next
    })
  }

  /** @param {{ sql: string, mode: string }} detail */
  async function runOrm(detail) {
    if (!connection || !detail.sql.trim()) return
    ormLoading = true
    ormError = ''
    ormColumns = []
    ormRows = []
    try {
      const data = await executeSql(detail.sql)
      ormColumns = data.columns ?? []
      ormRows = data.rows ?? []
      ormQueryMs = data.queryMs ?? data.query_ms ?? 0
    } catch (e) {
      ormError = String(e)
    } finally {
      ormLoading = false
    }
  }

  /** @param {string} id */
  // Background table tabs each pin their full result set. Keep the few most
  // recently viewed ones warm (instant switch) but evict the row arrays of
  // colder, LARGE tabs so N open million-row tables don't retain N× the memory.
  // Eviction just clears rows/columns; switching back refetches (applyTabToEditor
  // treats columns.length === 0 as "no cached data → fetch"). Prefetch only runs
  // on initial open, so this never fights it. Small tabs are left untouched.
  const TAB_ROWS_MRU_MAX = 3
  const TAB_EVICT_ROW_THRESHOLD = 5_000
  // Row count alone is the wrong unit. A table with a pgvector column decodes to
  // ~17KB per row, so 500 rows of embeddings cost more than 5,000 rows of
  // integers and were never evicted however cold the tab got - three of those
  // parked in the background is a quarter of a gigabyte held for tabs nobody is
  // looking at. Size is what matters, so size is what gets measured.
  const TAB_EVICT_BYTE_THRESHOLD = 8 * 1024 * 1024
  const PAYLOAD_SAMPLE_ROWS = 8

  /**
   * Rough byte cost of a result set, from a sample rather than the whole thing:
   * stringifying a million rows to decide whether to drop them would cost more
   * than keeping them. Rows are uniform enough that a handful extrapolates well,
   * and the decision only needs the right order of magnitude.
   * @param {unknown[][] | undefined} rowsArr
   */
  function estimateRowsBytes(rowsArr) {
    if (!Array.isArray(rowsArr) || rowsArr.length === 0) return 0
    const step = Math.max(1, Math.floor(rowsArr.length / PAYLOAD_SAMPLE_ROWS))
    let sampled = 0
    let bytes = 0
    for (let i = 0; i < rowsArr.length && sampled < PAYLOAD_SAMPLE_ROWS; i += step) {
      const row = rowsArr[i]
      if (!row) continue // windowed sets are sparse
      try {
        bytes += JSON.stringify(row)?.length ?? 0
      } catch {
        bytes += 256 // circular or otherwise unserialisable: assume small
      }
      sampled += 1
    }
    if (sampled === 0) return 0
    return Math.round((bytes / sampled) * rowsArr.length)
  }
  let _tabRowsMru = /** @type {string[]} */ ([])
  function evictColdTabRows(activeId) {
    // Trim to the window we actually read - entries past it are never consulted,
    // so without the slice the MRU grows by one id per distinct tab ever opened.
    _tabRowsMru = [..._tabRowsMru.filter((x) => x !== activeId), activeId].slice(-TAB_ROWS_MRU_MAX)
    const keep = new Set(_tabRowsMru)
    // Never evict a tab that is the active tab of a visible split pane - its rows
    // are on screen in that pane's snapshot, so blanking them would flip the pane
    // to the empty "Focus this pane to load" placeholder.
    if (paneRoot) for (const g of PaneTree.allGroups(paneRoot)) if (g.activeTabId) keep.add(g.activeTabId)
    /** @param {StudioTab} t */
    const evictable = (t) => {
      if (t.kind !== 'table' || t.id === activeId || keep.has(t.id)) return false
      const st = /** @type {TableTabState} */ (t.state)
      if (!st) return false
      // Windowed tabs keep their (huge, sparse) array outside the reactive tree,
      // so `st.rows` is empty and has to be measured from the cache instead, or
      // an open million-row table would be retained for the whole session
      // however cold it got.
      const cached = _liveRowsByTab.get(t.id)
      const rowsArr = Array.isArray(st.rows) && st.rows.length > 0 ? st.rows : cached
      if (!Array.isArray(rowsArr) || rowsArr.length === 0) return false
      if (rowsArr.length > TAB_EVICT_ROW_THRESHOLD) return true
      // Cheap enough to run on every switch: a sample of eight rows, and only
      // for tabs that survived the row-count test.
      return estimateRowsBytes(rowsArr) > TAB_EVICT_BYTE_THRESHOLD
    }
    // Most switches evict nothing. Decided in ONE pass so the common path does
    // not rebuild the tabs array - that write invalidates every consumer of
    // `tabs` (tab strip, panes, tabsById) for no change at all.
    //
    // The verdicts are collected rather than recomputed: this used to run
    // `tabs.some(evictable)` and then `evictable(t)` again for every tab inside
    // the map, so the row sampling and its `JSON.stringify` were paid twice on
    // any switch that evicted anything.
    /** @type {Set<string>} */
    const doomed = new Set()
    for (const t of tabs) if (evictable(t)) doomed.add(t.id)
    if (doomed.size === 0) return
    tabs = tabs.map((t) => {
      if (!doomed.has(t.id)) return t
      _liveRowsByTab.delete(t.id)
      const st = /** @type {TableTabState} */ (t.state)
      // windowedHead cleared too: with the array gone the tab has to refetch, and
      // the restore path must not look for a cache that no longer exists.
      // Only the rows go. Columns and total stay, so coming back draws the header
      // and the toolbar at once and refetches the body, instead of a cold load
      // that collapsed the pager and covered the grid.
      return { ...t, state: { ...st, rows: [], selected: new Set(), windowedHead: false, windowedLoaded: [], windowCount: 0, loadingRows: false, evicted: true } }
    })
  }

  async function activateTab(id) {
    if (id === activeTabId) return
    const tab = tabs.find((t) => t.id === id)
    const done = traceInteraction(`switch tab ${tab?.kind ?? ''} ${tab?.title ?? ''}`)
    saveActiveTabState()
    activeTabId = id
    evictColdTabRows(id)
    if (tab) await applyTabToEditor(tab)
    done()
  }

  /**
   * Guard: closing a tab discards its unsaved edits/deletes - ask first when it
   * has staged changes. Returns false when the close should be aborted.
   * @param {StudioTab} closing
   */
  async function confirmDiscardTabChanges(closing) {
    const count = tabPendingCount(closing)
    if (count === 0) return true
    const ok = await askConfirm(
      `This table has ${count} unsaved change${count === 1 ? '' : 's'}. Close the tab and discard ${count === 1 ? 'it' : 'them'}?`,
      'Close & discard',
    )
    if (!ok) return false
    if (closing.id === activeTabId) resetEdits()
    const key = tabTableKey(closing)
    if (key) clearPendingChanges(key)
    return true
  }

  /**
   * The batch version of confirmDiscardTabChanges: one confirm covers every
   * unsaved change in the tabs about to close, and a yes discards them all.
   * @param {any[]} closing
   */
  async function confirmDiscardManyTabChanges(closing) {
    const count = closing.reduce((n, t) => n + tabPendingCount(t), 0)
    if (count === 0) return true
    const ok = await askConfirm(
      `Closing these tabs discards ${count} unsaved change${count === 1 ? '' : 's'}. Close and discard?`,
      'Close & discard',
    )
    if (!ok) return false
    for (const t of closing) {
      if (t.id === activeTabId) resetEdits()
      const key = tabTableKey(t)
      if (key) clearPendingChanges(key)
    }
    return true
  }

  /** @param {string} id */
  async function closeTab(id) {
    const idx = tabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const closing = tabs[idx]
    if (!(await confirmDiscardTabChanges(closing))) return
    rememberClosedTab(closing)
    offerReopenIfUnsaved(closing)
    const nextTabs = tabs.filter((t) => t.id !== id)
    // Only tabs the bar shows count: a hidden one can't be the screen you land on.
    if (!nextTabs.some(isGroupable)) {
      tabs = [...nextTabs.filter(isGroupable), createWelcomeTab()]
      activeTabId = tabs[0].id
      clearTableEditor()
      return
    }
    tabs = nextTabs
    if (activeTabId === id) {
      const shown = nextTabs.filter(isGroupable)
      const before = nextTabs.slice(0, idx).filter(isGroupable).length
      await activateTab(shown[Math.min(before, shown.length - 1)].id)
    }
  }

  /** Push a closed tab onto the reopen stack (welcome tabs aren't worth restoring). */
  function rememberClosedTab(tab) {
    if (!tab || tab.kind === 'welcome') return
    _liveRowsByTab.delete(tab.id)
    forgetSqlResult(tab.id)
    dropMirror(tab.id)
    // Anything still in flight for this tab is now orphaned: dropping its load
    // token makes the in-flight result fail its own liveness check instead of
    // being applied to whatever tab took its place.
    _loadSeqByTab.delete(tab.id)
    fetchingTabIds.delete(tab.id)
    _sqlQueryIdByTab.delete(tab.id)
    if (_autoRefreshByTab.delete(tab.id)) _autoRefreshTick += 1
    clearBusy(tab.id)
    // Snapshot with a shallow state clone so later edits to the live tree can't
    // mutate what we'll restore. `id`/`pinned` are dropped - reopen mints fresh.
    const { id: _id, pinned: _pinned, ...rest } = tab
    const state = tab.state ? { ...tab.state } : tab.state
    // Drop the bulky payloads - a closed 1M-row tab must not pin its whole result
    // set in memory (20 stacked closed tabs could otherwise retain gigabytes).
    // Reopen restores the query/filters/sort and refetches: applyTabToEditor
    // already treats columns.length === 0 as "no cached data → fetch".
    if (state && tab.kind === 'table') {
      state.rows = []
      state.columns = []
      state.selected = new Set()
      state.loadingRows = false
      state.windowedHead = false
      state.windowedLoaded = []
      state.windowCount = 0
    } else if (state && tab.kind === 'sql') {
      state.sqlRows = []
      state.sqlColumns = []
      state.sqlLoading = false
    }
    const snapshot = { ...rest, state }
    closedTabStack = [...closedTabStack, snapshot].slice(-CLOSED_TAB_STACK_MAX)
  }

  /** Ctrl/⌘+Shift+T - reopen the most recently closed tab. */
  /**
   * A notebook with unsaved changes closes at once, as every tab does, and says
   * how to get it back: Ctrl+Shift+T did, but nothing said so. Call right after
   * rememberClosedTab, whose entry the Undo reopens.
   * @param {any} closing
   */
  function offerReopenIfUnsaved(closing) {
    if (closing?.kind !== 'notebook' || !closing.state?.dirty) return
    const entry = closedTabStack[closedTabStack.length - 1]
    const name = closing.state?.notebook?.title || closing.title || 'Untitled notebook'
    offerUndo(`Closed ${name}`, closing.state?.filePath ? 'Its latest changes are not saved.' : 'It is not saved to a file.', () => reopenClosedEntry(entry))
  }

  function reopenLastClosedTab() {
    const entry = closedTabStack[closedTabStack.length - 1]
    if (entry) reopenClosedEntry(entry)
  }

  /**
   * Reopen one closed tab, wherever it sits in the stack: an Undo for one
   * close must not bring back whatever was closed after it.
   * @param {any} entry @returns {boolean} false when it is gone already
   */
  function reopenClosedEntry(entry) {
    const at = closedTabStack.lastIndexOf(entry)
    if (at < 0) return false
    closedTabStack = closedTabStack.filter((_, i) => i !== at)
    saveActiveTabState()
    dropWelcomeTabs()
    const tab = { ...entry, id: crypto.randomUUID(), pinned: false, state: entry.state ? { ...entry.state } : entry.state }
    tabs = [...tabs, tab]
    void activateTab(tab.id)
    return true
  }

  /** @param {string} id - keep this tab (and pinned tabs), close everything else */
  async function closeOtherTabs(id) {
    const keep = tabs.find((t) => t.id === id)
    if (!keep) return
    if (!(await confirmDiscardManyTabChanges(tabs.filter((t) => t.id !== id && !t.pinned)))) return
    for (const t of tabs) if (t.id !== id && !t.pinned) rememberClosedTab(t)
    tabs = tabs.filter((t) => t.id === id || t.pinned)
    await activateTab(keep.id)
  }

  async function closeAllTabs() {
    if (!(await confirmDiscardManyTabChanges(tabs.filter((t) => !t.pinned)))) return
    const pinned = tabs.filter((t) => t.pinned)
    for (const t of tabs) if (!t.pinned) rememberClosedTab(t)
    if (pinned.length === 0) {
      tabs = [createWelcomeTab()]
      activeTabId = tabs[0].id
      clearTableEditor()
      return
    }
    tabs = pinned
    if (!pinned.some((t) => t.id === activeTabId)) await activateTab(pinned[0].id)
  }

  /**
   * Close a batch of tabs at once ("Close Tabs to Left/Right"). Pinned tabs are
   * skipped; a single confirm covers all unsaved changes in the batch.
   * @param {string[]} ids @param {string} anchorId - the tab whose menu was used
   */
  async function closeManyTabs(ids, anchorId) {
    saveActiveTabState()
    const idSet = new Set(ids)
    const toClose = tabs.filter((t) => idSet.has(t.id) && !t.pinned)
    if (toClose.length === 0) return
    if (!(await confirmDiscardManyTabChanges(toClose))) return
    const closeSet = new Set(toClose.map((t) => t.id))
    for (const t of toClose) rememberClosedTab(t)
    const wasActiveClosed = activeTabId !== null && closeSet.has(activeTabId)
    tabs = tabs.filter((t) => !closeSet.has(t.id))
    if (wasActiveClosed) await activateTab(anchorId)
  }

  /**
   * Duplicate a table/SQL tab - a fresh tab with a deep-enough copy of the
   * source state, inserted right after the original.
   * @param {string} id
   */
  async function duplicateTab(id) {
    const src = tabs.find((t) => t.id === id)
    if (!src || (src.kind !== 'table' && src.kind !== 'sql')) return
    // Freshen the snapshot first when duplicating the live tab.
    if (id === activeTabId) saveActiveTabState()
    const fresh = tabs.find((t) => t.id === id)
    if (!fresh?.state) return
    const state =
      fresh.kind === 'table'
        ? cloneTableTabState(/** @type {TableTabState} */ (fresh.state))
        : cloneSqlTabState(/** @type {SqlTabState} */ (fresh.state))
    // The copy owns no in-flight work, so it must not inherit the original's
    // loading flags - nothing would ever clear them on the duplicate.
    if (state) {
      if (fresh.kind === 'table') /** @type {any} */ (state).loadingRows = false
      else /** @type {any} */ (state).sqlLoading = false
    }
    const copy = { id: crypto.randomUUID(), kind: fresh.kind, title: fresh.title, state }
    const idx = tabs.findIndex((t) => t.id === id)
    tabs = [...tabs.slice(0, idx + 1), copy, ...tabs.slice(idx + 1)]
    await activateTab(copy.id)
  }

  // AI tabs exist only while "AI chat in a tab" is on; off, AI is the
  // window's AI mode. Turning it off used to leave them in `tabs`, hidden from
  // the bar: the screen showed the hidden tab (blank), and closing the last
  // visible tab didn't open the new-tab page because hidden ones remained.
  $effect(() => {
    if ($appAiInTab) return
    untrack(() => {
      let keptChanged = false
      for (const [k, sess] of _sessions) {
        if (!sess.tabs?.some((t) => t.kind === 'ai')) continue
        const left = sess.tabs.filter((t) => t.kind !== 'ai')
        const active = left.some((t) => t.id === sess.activeTabId) ? sess.activeTabId : (left[0]?.id ?? null)
        _sessions.set(k, { ...sess, tabs: left, activeTabId: active })
        keptChanged = true
      }
      if (keptChanged) sessionsTick++
      if (!tabs.some((t) => t.kind === 'ai')) return
      const wasActive = tabs.find((t) => t.id === activeTabId)?.kind === 'ai'
      const idx = tabs.findIndex((t) => t.id === activeTabId)
      const left = tabs.filter((t) => t.kind !== 'ai')
      if (!left.length) {
        tabs = [createWelcomeTab()]
        activeTabId = tabs[0].id
        clearTableEditor()
        return
      }
      tabs = left
      if (wasActive) void activateTab(left[Math.min(Math.max(idx, 0), left.length - 1)].id)
    })
  })

  // ── Pane-layout reconciliation & group-aware actions ─────────────────────
  // AI tabs live in a full-window overlay, not the tab flow, so they never
  // belong to a group.
  /** @param {StudioTab} t */
  function isGroupable(t) {
    return $appAiInTab || t.kind !== 'ai'
  }

  /**
   * Keep `paneRoot` / `activeGroupId` consistent with `tabs` + `activeTabId`.
   * Runs from an effect on every tab/active change. Idempotent: it only assigns
   * new references when something actually changed, so it can't loop.
   */
  function reconcilePanes() {
    const ids = tabs.filter(isGroupable).map((t) => t.id)
    const idSet = new Set(ids)
    const root = untrack(() => paneRoot)
    const curGroup = untrack(() => activeGroupId)

    if (ids.length === 0) {
      if (root !== null) paneRoot = null
      if (curGroup !== null) activeGroupId = null
      return
    }

    let next = root
    if (!next) {
      next = PaneTree.makeGroup(ids, activeTabId)
    } else {
      // Drop tab ids that no longer exist and repair each group's active tab.
      next = PaneTree.mapGroups(next, (g) => {
        const kept = g.tabIds.filter((id) => idSet.has(id))
        let active = g.activeTabId
        if (!active || !idSet.has(active)) active = kept[kept.length - 1] ?? null
        if (kept.length === g.tabIds.length && active === g.activeTabId) return g
        return { ...g, tabIds: kept, activeTabId: active }
      })
      next = PaneTree.prune(next)
    }

    // Place brand-new tabs (not yet in any group) into the active group.
    const placed = new Set()
    for (const g of PaneTree.allGroups(next)) for (const id of g.tabIds) placed.add(id)
    const missing = ids.filter((id) => !placed.has(id))
    if (missing.length) {
      let targetId =
        curGroup && PaneTree.findGroup(next, curGroup) ? curGroup : PaneTree.firstGroup(next)?.id ?? null
      if (!targetId || !next) {
        next = PaneTree.makeGroup(missing, activeTabId)
      } else {
        for (const id of missing) next = PaneTree.addTabToGroup(next, targetId, id)
      }
    }

    // Focus follows the global active tab: its holding group becomes active and
    // mirrors `activeTabId`.
    let nextGroup = curGroup
    if (activeTabId && idSet.has(activeTabId)) {
      const holder = PaneTree.groupOfTab(next, activeTabId)
      if (holder) {
        nextGroup = holder.id
        if (holder.activeTabId !== activeTabId) {
          next = PaneTree.updateGroup(next, holder.id, (g) => ({ ...g, activeTabId }))
        }
      }
    }
    if (!nextGroup || !PaneTree.findGroup(next, nextGroup)) {
      nextGroup = PaneTree.firstGroup(next)?.id ?? null
    }

    if (next !== root) paneRoot = next
    if (nextGroup !== curGroup) activeGroupId = nextGroup
  }

  $effect(() => {
    // Depend on tab identity/order + the active tab.
    tabs.map((t) => t.id).join('|')
    void activeTabId
    reconcilePanes()
  })

  /** Focus a pane (its active tab drives the live pipeline). @param {string} groupId */
  async function focusGroup(groupId) {
    if (groupId === activeGroupId) return
    const g = PaneTree.findGroup(paneRoot, groupId)
    if (!g) return
    activeGroupId = groupId
    if (g.activeTabId && g.activeTabId !== activeTabId) await activateTab(g.activeTabId)
  }

  /** Activate a tab within a specific pane (pane tab-strip click). */
  async function focusTabInGroup(groupId, tabId) {
    activeGroupId = groupId
    paneRoot = PaneTree.updateGroup(paneRoot, groupId, (g) => ({ ...g, activeTabId: tabId }))
    await activateTab(tabId)
  }

  /** Close a tab from a specific pane, keeping focus within that pane. */
  async function closeTabInGroup(groupId, id) {
    const g = PaneTree.findGroup(paneRoot, groupId)
    const idx = tabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const closing = tabs[idx]
    if (!(await confirmDiscardTabChanges(closing))) return
    // Remember it so Reopen Closed Tab (⌘⇧T) can restore it - mirrors closeTab().
    rememberClosedTab(closing)
    offerReopenIfUnsaved(closing)
    const nextTabs = tabs.filter((t) => t.id !== id)
    // Only tabs the bar shows count: a hidden one can't be the screen you land on.
    if (!nextTabs.some(isGroupable)) {
      tabs = [...nextTabs.filter(isGroupable), createWelcomeTab()]
      activeTabId = tabs[0].id
      clearTableEditor()
      return
    }
    // Pick the next tab to activate *within this group* when closing its active.
    let nextActiveId = /** @type {string | null} */ (null)
    if (id === activeTabId && g) {
      const gi = g.tabIds.indexOf(id)
      const rest = g.tabIds.filter((t) => t !== id)
      if (rest.length) {
        nextActiveId = rest[Math.min(gi, rest.length - 1)]
      } else {
        const other = PaneTree.allGroups(paneRoot).find(
          (gr) => gr.id !== groupId && gr.activeTabId && gr.activeTabId !== id,
        )
        if (other) {
          activeGroupId = other.id
          nextActiveId = other.activeTabId
        }
      }
    }
    tabs = nextTabs
    if (id === activeTabId) {
      if (nextActiveId) await activateTab(nextActiveId)
      else {
        const fallback = nextTabs[Math.min(idx, nextTabs.length - 1)]
        if (fallback) await activateTab(fallback.id)
      }
    }
  }

  /** Close the focused pane's active tab (Mod+W / editor shortcuts). */
  function closeActiveTab() {
    if (!activeTabId) return
    if (activeGroupId) void closeTabInGroup(activeGroupId, activeTabId)
    else void closeTab(activeTabId)
  }

  /** Resize a split node (splitter drag). */
  function handlePaneResize(splitId, sizes) {
    paneRoot = PaneTree.setSizes(paneRoot, splitId, sizes)
  }

  /**
   * Handle a tab dropped on a pane drop-zone: center = move into that group,
   * an edge = split that group and place the tab in the new pane.
   * @param {string} targetGroupId
   * @param {import('$lib/pane-layout.js').DropEdge} edge
   */
  function handleDropZone(targetGroupId, edge) {
    const tabId = dragTabId
    dragTabId = null
    if (!tabId || !paneRoot) return
    const source = PaneTree.groupOfTab(paneRoot, tabId)
    if (!source) return

    if (edge === 'center') {
      if (source.id === targetGroupId) {
        void focusTabInGroup(targetGroupId, tabId)
        return
      }
      let next = PaneTree.removeTab(paneRoot, tabId)
      next = PaneTree.addTabToGroup(next, targetGroupId, tabId)
      paneRoot = PaneTree.prune(next) ?? next
      void focusTabInGroup(targetGroupId, tabId)
      return
    }

    // Splitting the source into itself with only one tab is a no-op.
    if (source.id === targetGroupId && source.tabIds.length <= 1) return
    const newGroup = PaneTree.makeGroup([tabId], tabId)
    let next = PaneTree.removeTab(paneRoot, tabId)
    next = PaneTree.splitGroup(next, targetGroupId, edge, newGroup)
    paneRoot = PaneTree.prune(next) ?? next
    activeGroupId = newGroup.id
    void activateTab(tabId)
  }

  /**
   * "View data structure" from the sidebar - open the table's tab and switch
   * straight to the structure view (the structure auto-load effect fetches it).
   * @param {string} table
   */
  async function openTableStructure(table) {
    if (aiMode) exitAiMode()
    await openTableTab(activeSchema, table)
    tableViewMode = 'structure'
  }

  /** @param {string} id - pin/unpin a tab; pinned tabs group at the front */
  function toggleTabPin(id) {
    const tab = tabs.find((t) => t.id === id)
    if (!tab) return
    tab.pinned = !tab.pinned
    tabs = [...tabs.filter((t) => t.pinned), ...tabs.filter((t) => !t.pinned)]
  }

  /**
   * @param {string} schema
   * @param {string} table
   * @param {{ filters?: TableFilter[], resetQuery?: boolean, search?: string|null,
   *   duplicate?: boolean, viewMode?: string }} [options]
   */
  async function openTableTab(schema, table, options = {}) {
    const { filters = null, resetQuery = false, search = null, duplicate = false, viewMode = null, expandSingleRow: openSingleRow = false } = options
    // `duplicate` forces a second tab for a table that is already open - used when
    // the request comes from inside that table's own tab (e.g. "Open table" in the
    // ERD inspector), where re-activating the existing tab would be a no-op.
    const existing = duplicate ? null : findTableTab(tabs, schema, table)
    if (existing) {
      // No view reset here. These two lines used to force the grid on, because
      // `tableViewMode` was shared by every tab and re-activating one would
      // otherwise inherit the last tab's mode. It is part of the tab's snapshot
      // now, so clicking a table that is already open in the structure editor
      // returns you to the structure editor - which is what "the tab kept my
      // place" means everywhere else in this app.
      await activateTab(existing.id)
      if (filters || search !== null) {
        if (resetQuery) {
          rowSearch = ''
          rowSort = null; rowSortMore = []
        }
        if (search !== null) rowSearch = search
        if (filters) {
          rowFilters = filters.map((f) => ({ ...f }))
          filterBarOpen = filters.length > 0
        }
        page = 1
        expandSingleRow = openSingleRow
        // This query supersedes whatever `activateTab` may have started for the
        // tab: the filters just changed, so that in-flight page is the wrong
        // one. Waiting for it first keeps the two from writing out of order.
        await _tabFetches.get(existing.id)
        await loadRows()
      } else if (
        activeTable === table &&
        columns.length === 0 &&
        // …and nothing is already fetching this tab's rows. `activateTab` above
        // ends in `applyTabToEditor`, which starts that fetch for a tab whose
        // rows were evicted (or never cached) and deliberately does not await
        // it. `columns` is therefore still empty here, which this branch read as
        // "nothing loaded" - so clicking an already-open table fired the same
        // full-page query twice, decoded both and kept whichever landed last.
        !fetchingTabIds.has(existing.id) &&
        !_tabFetches.has(existing.id)
      ) {
        await loadRows()
      }
      return
    }
    saveActiveTabState()
    dropWelcomeTabs()
    // Cast on the variable, not in the object: Svelte 5.56+ prints
    // `key: /** @type */ (key)` as an invalid shorthand property.
    const tableKind = /** @type {any} */ (tables.find((t) => t.name === table)?.kind ?? 'table')
    if (persistConnectionId) {
      pushRecentTab(persistConnectionId, { schema, table, tableKind })
      refreshRecentTabs()
    }
    const tab = createTableTab(schema, table, /** @type {any} */ (tableKind))
    // Pre-bake any filters/search into the tab state before fetching
    if (tab.state) {
      if (filters) /** @type {TableTabState} */ (tab.state).rowFilters = filters.map((f) => ({ ...f }))
      if (search !== null) /** @type {TableTabState} */ (tab.state).rowSearch = search
      if (openSingleRow) /** @type {TableTabState} */ (tab.state).expandSingleRow = true
    }
    tabs = [...tabs, tab]
    activeTabId = tab.id
    activeTable = table
    tableViewMode = 'data'
    structureColumns = []
    structureSearch = ''
    page = 1
    pageSize = loadDefaultPageSize()
    rowSearch = search ?? ''
    rowSort = null
    rowSortMore = []
    rowFilters = filters ? filters.map((f) => ({ ...f })) : []
    filterBarOpen = filters ? filters.length > 0 : false
    columns = []
    primaryKey = []
    foreignKeys = []
    rows = []
    // -1 is "counting": the toolbar keeps its pager shape from the first frame
    // instead of collapsing while the rows load. queryMs keeps the last fetch's
    // time until this one lands, so the status bar doesn't drop an item.
    total = -1
    error = ''
    selected = new Set()
    focusedRow = null
    focusedCol = null
    inspectorRow = null
    editingCell = null
    expandSingleRow = openSingleRow
    // A fresh tab opens in the configured default view, never in whatever view the
    // tab you came from happened to be on - the three-dot picker is per tab. Read
    // the setting here (not at startup) so changing it takes effect immediately.
    dataViewMode = /** @type {any} */ (viewMode ?? loadSettings().defaultDataView)
    hiddenColumns = loadHiddenCols(persistConnectionId, schema, table)
    if (schema !== activeSchema) {
      activeSchema = schema
      setLastSchema(persistConnectionId, schema)
      await loadTables()
    }
    // Fire the fetch in background - caller can open more tabs without waiting
    void startTabFetch(tab.id)
    // Load reverse FKs once per table (cached - not re-fetched on page/sort
    // changes), unless their columns are turned off in Settings.
    if ($appRelationColumns) void loadIncomingForeignKeys(schema, table)
  }

  /** Cap on the incoming-FK cache so long sessions across many tables don't grow it unbounded. */
  const INCOMING_FK_CACHE_MAX = 120
  /** @param {string} key @param {any[]} value */
  function setIncomingFkCache(key, value) {
    const next = new Map(incomingFkCache)
    next.set(key, value)
    // FIFO eviction - Map preserves insertion order, so drop the oldest entries.
    while (next.size > INCOMING_FK_CACHE_MAX) {
      const oldest = next.keys().next().value
      if (oldest === undefined) break
      next.delete(oldest)
    }
    incomingFkCache = next
  }

  /**
   * Requests already in flight, keyed the same way as the cache.
   *
   * The cache is only populated once the request comes back, so the `has(key)`
   * guard below could not see a request that had been fired but not yet
   * answered. Restoring a session therefore fired one reverse-FK query per
   * restored tab at the same instant - measured at nine concurrent calls
   * totalling 37s of backend time against a D1 database, where each call is
   * several HTTP round trips to Cloudflare. Everything the user was actually
   * waiting for queued behind them.
   * @type {Map<string, Promise<void>>}
   */
  const _incomingFkInFlight = new Map()
  /** Bumped whenever the cache is dropped, so a reply from before the drop is discarded. */
  let _incomingFkGen = 0

  /** Load incoming FKs for a table into the cache (no-op if cached or in flight). */
  async function loadIncomingForeignKeys(schema, table) {
    const key = `${schema}.${table}`
    if (incomingFkCache.has(key)) return
    const pending = _incomingFkInFlight.get(key)
    if (pending) return pending
    const gen = _incomingFkGen
    const p = (async () => {
      /** @type {any[]} */
      let result = []
      try {
        result = (await getIncomingForeignKeys(schema, table)) ?? []
      } catch {
        result = []
      }
      // The connection or schema may have changed while this was in flight; the
      // cache is keyed by "schema.table" alone, so writing now would serve one
      // database's reverse FKs for a same-named table in another.
      if (gen !== _incomingFkGen) return
      _incomingFkInFlight.delete(key)
      setIncomingFkCache(key, result)
    })()
    _incomingFkInFlight.set(key, p)
    return p
  }

  /** Drop the reverse-FK cache and abandon anything still in flight for it. */
  function resetIncomingFkCache() {
    incomingFkCache = new Map()
    _incomingFkInFlight.clear()
    _incomingFkGen++
  }

  /**
   * Fetch related rows for an FK sub-view panel.
   * kind='forward': follow this table's FK to the referenced table.
   * kind='reverse': query a referencing table filtered to this row.
   */
  async function handleFetchRelatedRows(detail) {
    try {
      if (detail.kind === 'forward') {
        const filters = buildForeignKeyFilters(detail.fk, columns, detail.row)
        if (!filters) return { columns: [], rows: [], error: 'FK value is NULL' }
        const refSchema = detail.fk.referencedSchema || detail.fk.referenced_schema || activeSchema
        const refTable = detail.fk.referencedTable  || detail.fk.referenced_table  || ''
        if (!refTable) return { columns: [], rows: [], error: 'No referenced table' }
        const data = await getTableRows(refSchema, refTable, 50, 0, { filters: filtersForApi(filters) })
        return { columns: data.columns ?? [], rows: data.rows ?? [] }
      } else {
        const revFilters = buildReverseForeignKeyFilters(detail, columns, detail.row)
        if (!revFilters) return { columns: [], rows: [], error: 'Cannot build filter, value may be NULL' }
        const fromSchema = detail.fromSchema || activeSchema
        const data = await getTableRows(fromSchema, detail.fromTable, 50, 0, { filters: filtersForApi(revFilters) })
        return { columns: data.columns ?? [], rows: data.rows ?? [] }
      }
    } catch (e) {
      return { columns: [], rows: [], error: String(e) }
    }
  }

  /**
   * @param {{ rowIdx: number, colIdx: number, reverseRel?: any, row?: unknown[], newTab?: boolean }} detail
   *   `newTab` forces a second tab even when the target table is already open,
   *   which is what Shift+Enter in the grid asks for.
   */
  async function handleFollowForeignKey({ rowIdx, colIdx, reverseRel, row: detailRow, newTab = false }) {
    // Reverse FK: navigate to the referencing table with the correct filter
    if (reverseRel?.fromTable) {
      const row = detailRow ?? rows[rowIdx]
      if (!row) return
      const fromSchema = reverseRel.fromSchema || activeSchema
      const revFilters = buildReverseForeignKeyFilters(reverseRel, columns, row)
      if (!revFilters) {
        toast.error('Cannot open reference', { description: 'Could not build filter.' })
        return
      }
      await openTableTab(fromSchema, reverseRel.fromTable, { filters: filtersForApi(revFilters), resetQuery: true, duplicate: newTab })
      return
    }
    // Forward FK: standard navigation
    const col = columns[colIdx]
    if (!col) return
    const fk = findForeignKeyForColumn(foreignKeys, col.name)
    if (!fk) return
    const row = rows[rowIdx]
    if (!row) return
    const filters = buildForeignKeyFilters(fk, columns, row)
    if (!filters) {
      toast.error('Cannot open reference', {
        description: 'Foreign key value is NULL or incomplete.',
      })
      return
    }
    const refSchema = fk.referencedSchema || activeSchema
    await openTableTab(refSchema, fk.referencedTable, { filters, resetQuery: true, duplicate: newTab, expandSingleRow: true })
  }

  /**
   * True when the reply to a request issued while `conn` was connected belongs
   * to a database that is no longer the one on screen.
   *
   * Every catalog loader needs this, and the `activeSchema === schemaAtCall`
   * check some of them already do is NOT a substitute: clearConnectionState()
   * resets activeSchema to 'public', so switching between two PostgreSQL
   * databases leaves that comparison true and a late reply from the old database
   * is applied to the new one - wrong table list, wrong catalog, and a cache
   * entry written under whichever connection id happened to be current. The
   * window is invisible over a local socket and wide open on a slow link or a
   * slower machine, which is exactly where it gets reported from.
   *
   * Capture `persistConnectionId` before the first await, compare after.
   * @param {string} conn
   */
  function connectionMoved(conn) {
    return persistConnectionId !== conn
  }

  async function loadSchemas() {
    const connAtCall = persistConnectionId
    const list = await listSchemas()
    if (connectionMoved(connAtCall)) return
    schemas = list
    if (list.length === 0) {
      activeSchema = ''
      return
    }
    if (!list.includes(activeSchema)) {
      // The database the connection names first (ClickHouse and MySQL list
      // databases as schemas), then public, then the first that is not the
      // engine's own: alphabetically that was INFORMATION_SCHEMA on a
      // ClickHouse connection to `default`.
      const named = String(/** @type {any} */ (connection)?.database ?? '').trim()
      activeSchema = (named && list.includes(named) && named)
        || (list.includes('public') && 'public')
        || list.find((s) => !isSystemSchema(s))
        || list[0]
    }
  }

  /** @param {string} schema */
  /** SQLite, D1 and libSQL have no schema to pass: an empty one still means "this database". */
  const schemaless = () => ['sqlite', 'd1', 'libsql', 'duckdb'].includes(String(connection?.type ?? dbType))
  async function fetchIndexes(schema) {
    if (!schema && !schemaless()) return []
    try {
      const list = await listIndexes(schema)
      return list
        .map((i) => ({
          name: i.name ?? '',
          tableName: i.tableName ?? i.table_name ?? '',
          columns: i.columns ?? '',
          indexType: i.indexType ?? i.index_type ?? 'btree',
          isUnique: i.isUnique ?? i.is_unique ?? false,
          isPrimary: i.isPrimary ?? i.is_primary ?? false,
          condition: i.condition ?? null,
          comment: i.comment ?? null,
        }))
        .filter((i) => i.name)
    } catch {
      return []
    }
  }

  async function loadStructure() {
    // SQLite, D1 and libSQL have no schema to name: the table alone is enough.
    const sqliteLike = dbType !== 'postgres' && dbType !== 'mysql'
    if (!activeTable || (!activeSchema && !sqliteLike)) { structureColumns = []; return }
    loadingStructure = true
    structureError = ''
    const mySeq = ++_structureSeq
    const targetSchema = activeSchema
    const targetTable = activeTable
    const connAtCall = persistConnectionId
    const driver = dbType  // 'postgres' | 'mysql' | 'sqlite' | 'd1'
    try {
      const s = targetSchema.replace(/'/g, "''")
      const t = targetTable.replace(/'/g, "''")
      let rows = /** @type {unknown[][]} */ ([])

      // ── PostgreSQL / Supabase ─────────────────────────────────────────
      // pg_catalog is 10-100× faster than information_schema on hosted PG.
      if (driver === 'postgres') {
        const r = await executeSql(`
          SELECT
            a.attnum::int,
            a.attname,
            CASE
              WHEN t.typtype = 'b' AND t.typelem <> 0 AND t.typname LIKE '\\_%'
                THEN (SELECT bt.typname FROM pg_catalog.pg_type bt WHERE bt.oid = t.typelem) || '[]'
              WHEN a.atttypmod > 0 AND t.typname IN ('varchar','bpchar')
                THEN t.typname || '(' || (a.atttypmod - 4)::text || ')'
              WHEN a.atttypmod > 0 AND t.typname = 'numeric' AND a.atttypmod <> -1
                THEN 'numeric(' || (((a.atttypmod - 4) >> 16) & 65535)::text
                  || ',' || ((a.atttypmod - 4) & 65535)::text || ')'
              WHEN a.atttypmod > 0 AND t.typname IN ('bit','varbit')
                THEN t.typname || '(' || a.atttypmod::text || ')'
              ELSE t.typname
            END,
            NOT a.attnotnull,
            pg_get_expr(ad.adbin, ad.adrelid),
            (
              SELECT rn.nspname || '.' || rc.relname || '.' || ra.attname
              FROM pg_catalog.pg_constraint  pc
              JOIN pg_catalog.pg_class        rc ON rc.oid = pc.confrelid
              JOIN pg_catalog.pg_namespace    rn ON rn.oid = rc.relnamespace
              JOIN pg_catalog.pg_attribute    ra ON ra.attrelid = rc.oid AND ra.attnum = pc.confkey[1]
              WHERE pc.contype = 'f' AND pc.conrelid = a.attrelid AND pc.conkey[1] = a.attnum
              LIMIT 1
            ),
            (
              SELECT pc.conname FROM pg_catalog.pg_constraint pc
              WHERE pc.contype = 'f' AND pc.conrelid = a.attrelid AND pc.conkey[1] = a.attnum
              LIMIT 1
            ),
            col_description(a.attrelid, a.attnum)
          FROM pg_catalog.pg_attribute  a
          JOIN pg_catalog.pg_class      c  ON c.oid = a.attrelid
          JOIN pg_catalog.pg_namespace  n  ON n.oid = c.relnamespace
          JOIN pg_catalog.pg_type       t  ON t.oid = a.atttypid
          LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
          WHERE n.nspname = '${s}' AND c.relname = '${t}'
            AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum
        `)
        rows = r?.rows ?? []

      // ── MySQL ─────────────────────────────────────────────────────────
      } else if (driver === 'mysql') {
        const r = await executeSql(`
          SELECT
            c.ORDINAL_POSITION,
            c.COLUMN_NAME,
            c.COLUMN_TYPE,
            c.IS_NULLABLE = 'YES',
            c.COLUMN_DEFAULT,
            CASE WHEN kcu.REFERENCED_TABLE_NAME IS NOT NULL
              THEN CONCAT(kcu.REFERENCED_TABLE_SCHEMA,'.',kcu.REFERENCED_TABLE_NAME,'.',kcu.REFERENCED_COLUMN_NAME)
              ELSE NULL END,
            kcu.CONSTRAINT_NAME,
            c.COLUMN_COMMENT
          FROM information_schema.COLUMNS c
          LEFT JOIN information_schema.KEY_COLUMN_USAGE kcu
            ON kcu.TABLE_SCHEMA = c.TABLE_SCHEMA AND kcu.TABLE_NAME = c.TABLE_NAME
           AND kcu.COLUMN_NAME = c.COLUMN_NAME AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
          WHERE c.TABLE_SCHEMA = '${s}' AND c.TABLE_NAME = '${t}'
          ORDER BY c.ORDINAL_POSITION
        `)
        rows = r?.rows ?? []

      // ── SQLite / D1 ───────────────────────────────────────────────────
      } else {
        // Read by column name, not position: D1 and libSQL hand PRAGMA rows
        // back as objects, and an engine is free to order those keys. The FK
        // list is optional - a database that refuses it still shows columns.
        const [colR, fkR] = await Promise.all([
          executeSql(`PRAGMA table_info('${t}')`),
          executeSql(`PRAGMA foreign_key_list('${t}')`).catch(() => null),
        ])
        /** @param {any} r @returns {(row: unknown[], name: string, fallback: number) => unknown} */
        const reader = (r) => {
          const idx = new Map((r?.columns ?? []).map((/** @type {any} */ c, /** @type {number} */ i) => [String(c.name ?? c).toLowerCase(), i]))
          return (row, name, fallback) => row[idx.get(name) ?? fallback]
        }
        const fk = reader(fkR)
        /** @type {Map<string, string>} */
        const fkMap = new Map()
        for (const fkRow of fkR?.rows ?? []) {
          const fromCol = String(fk(fkRow, 'from', 3) ?? '')
          const toTable = String(fk(fkRow, 'table', 2) ?? '')
          const toCol = String(fk(fkRow, 'to', 4) ?? '')
          if (fromCol && !fkMap.has(fromCol)) fkMap.set(fromCol, `${toTable}.${toCol}`)
        }
        const col = reader(colR)
        rows = (colR?.rows ?? []).map((row) => {
          const notnull = col(row, 'notnull', 3)
          return [
            Number(col(row, 'cid', 0)) + 1,  // cid → 1-based ordinal
            col(row, 'name', 1),
            col(row, 'type', 2),
            !(notnull === 1 || notnull === '1' || notnull === true),  // notnull → nullable
            col(row, 'dflt_value', 4),
            fkMap.get(String(col(row, 'name', 1) ?? '')) ?? null,
            null,
            null,
          ]
        })
      }

      // Table and schema names both survive a connection switch - two databases
      // routinely hold a `public.users` - so the connection has to be checked on
      // its own or one database's columns get shown for the other's table.
      if (activeTable === targetTable && activeSchema === targetSchema && !connectionMoved(connAtCall)) {
        structureColumns = rows.map((row) => ({
          ordinalPosition:  Number(row[0]) || 0,
          name:             String(row[1] ?? ''),
          dataType:         String(row[2] ?? ''),
          isNullable:       row[3] === true || row[3] === 't' || String(row[3]).toLowerCase() === 'true',
          columnDefault:    row[4] != null ? String(row[4]) : null,
          foreignKey:       row[5] != null ? String(row[5]) : null,
          fkConstraintName: row[6] != null ? String(row[6]) : null,
          comment:          row[7] != null ? String(row[7]) : null,
        }))
      }
    } catch (e) {
      if (String(e).includes('Query cancelled')) return
      if (connectionMoved(connAtCall)) return
      toast.error('Could not load table structure', { description: errorText(e) })
      if (activeTable === targetTable) { structureColumns = []; structureError = String(e).replace(/^Error:\s*/, '') }
    } finally {
      if (mySeq === _structureSeq) loadingStructure = false
    }
  }

  // Auto-reset structure mode when navigating to a view/materialized_view.
  $effect(() => {
    if (!canShowStructure && tableViewMode === 'structure') {
      tableViewMode = 'data'
      structureColumns = []
    }
  })

  // Auto-load structure when the view is in structure mode, a table is active,
  // and there is an active connection.
  $effect(() => {
    if (connection && tableViewMode === 'structure' && activeTable && canShowStructure) {
      void loadStructure()
    }
  })

  /** @param {string} schema */
  async function fetchEnums(schema) {
    if (!schema || !engineSupports('enums', connection?.type)) return []
    try {
      const list = await listEnums(schema)
      // Dedupe values defensively: enum labels are a set, but a bad introspection
      // join could return repeats, and the schema pages key their {#each} on the
      // value - a duplicate would crash the view (each_key_duplicate).
      // usedInTables too: dropping it here made the Enums page call every enum
      // "unused", including the ones a column was typed with.
      return list.map((e) => ({ name: e.name ?? '', values: [...new Set(e.values ?? [])], usedInTables: e.usedInTables ?? e.used_in_tables ?? [] }))
    } catch {
      return []
    }
  }

  /** @param {string} schema */
  async function fetchTriggers(schema) {
    if ((!schema && !schemaless()) || !engineSupports('triggers', connection?.type)) return []
    try {
      const list = await listTriggers(schema)
      return list.map((t) => ({
        name: t.name ?? '',
        tableName: t.tableName ?? t.table_name ?? '',
        timing: t.timing ?? 'AFTER',
        events: t.events ?? '',
        functionName: t.functionName ?? t.function_name ?? '',
        enabled: t.enabled ?? true,
      })).filter((t) => t.name)
    } catch {
      return []
    }
  }

  /** @param {string} schema */
  async function fetchSequences(schema) {
    if (!schema || !engineSupports('sequences', connection?.type)) return []
    try {
      const list = await listSequences(schema)
      return list.map((s) => ({
        name: s.name ?? '',
        dataType: s.dataType ?? s.data_type ?? 'bigint',
        startValue: s.startValue ?? s.start_value ?? 1,
        minValue: s.minValue ?? s.min_value ?? 1,
        maxValue: s.maxValue ?? s.max_value ?? 9007199254740991,
        increment: s.increment ?? 1,
        cycle: s.cycle ?? false,
        ownedBy: s.ownedBy ?? s.owned_by ?? null,
      })).filter((s) => s.name)
    } catch {
      return []
    }
  }

  // ── Schema-level catalog ──────────────────────────────────────────────────
  // Indexes, enums, triggers and sequences are four round trips that describe a
  // whole schema, so they are fetched, cached and invalidated as one unit. The
  // TTL is long compared with the table list's: none of these change without a
  // DDL statement, and every path that runs DDL invalidates the connection.
  const CATALOG_TTL_MS = 60_000

  /** @typedef {{ indexes: any[], enums: any[], triggers: any[], sequences: any[] }} SchemaCatalog */

  /** Push a catalog payload into the reactive state the pages read. @param {SchemaCatalog} c */
  function applySchemaCatalog(c) {
    indexes = c.indexes
    enums = c.enums
    triggers = c.triggers
    sequences = c.sequences
  }

  /** @param {{ force?: boolean }} [opts] */
  async function loadSchemaCatalog({ force = false } = {}) {
    const schema = activeSchema
    if (!schema && !schemaless()) { applySchemaCatalog({ indexes: [], enums: [], triggers: [], sequences: [] }); return }
    const key = catalogKey(persistConnectionId, 'catalog', schema)
    if (force) _catalog.invalidate(key)
    const hit = /** @type {SchemaCatalog | undefined} */ (_catalog.get(key, CATALOG_TTL_MS))
    if (hit) { applySchemaCatalog(hit); return }
    const connAtCall = persistConnectionId
    const [idx, enm, trg, seq] = await Promise.all([
      fetchIndexes(schema), fetchEnums(schema), fetchTriggers(schema), fetchSequences(schema),
    ])
    // The schema can change while four requests are in flight; a late payload
    // must not overwrite the catalog of wherever the user has since gone. The
    // connection can change too, and that check has to be separate - the schema
    // is 'public' on both sides of a Postgres-to-Postgres switch.
    if (connectionMoved(connAtCall)) return
    const payload = { indexes: idx, enums: enm, triggers: trg, sequences: seq }
    _catalog.set(key, payload)
    if (activeSchema === schema) applySchemaCatalog(payload)
  }

  /** Refresh one kind on its own (a page's own refresh button) and keep the
   *  cached payload in step, so the next schema revisit does not undo it.
   *  @param {'indexes' | 'enums' | 'triggers' | 'sequences'} kind */
  async function reloadCatalogKind(kind) {
    const schema = activeSchema
    if (!schema && !schemaless()) return
    const connAtCall = persistConnectionId
    const fetched = kind === 'indexes' ? await fetchIndexes(schema)
      : kind === 'enums' ? await fetchEnums(schema)
      : kind === 'triggers' ? await fetchTriggers(schema)
      : await fetchSequences(schema)
    if (activeSchema !== schema || connectionMoved(connAtCall)) return
    if (kind === 'indexes') indexes = fetched
    else if (kind === 'enums') enums = fetched
    else if (kind === 'triggers') triggers = fetched
    else sequences = fetched
    const key = catalogKey(persistConnectionId, 'catalog', schema)
    const cached = /** @type {SchemaCatalog | undefined} */ (_catalog.get(key, CATALOG_TTL_MS))
    if (cached) _catalog.set(key, { ...cached, [kind]: fetched })
  }

  // Table-list cache keyed by connection+schema. Rapid navigation (switching
  // between tabs in different schemas, reopening the sidebar) used to re-run the
  // full listTables round-trip - which includes a per-table row count - on every
  // move. A short TTL collapses those repeats while keeping counts near-live;
  // data-changing paths (connect, refresh, DDL) pass { force: true } to bypass it.
  const TABLE_LIST_TTL_MS = 3000
  /** Every catalog read in one cache: table lists, schema catalogs, incoming FKs.
   *  Keyed connection-first so one connection's DDL can drop only its own entries. */
  const _catalog = new CatalogCache({ max: 128 })

  /** Drop every cached catalog read for the live connection. Call after DDL, and
   *  on any refresh the user asked for - they are asking because they expect the
   *  catalog to have changed. */
  function invalidateCatalog() {
    _catalog.invalidate(connectionPrefix(persistConnectionId))
    resetIncomingFkCache()
  }

  /** @param {{ force?: boolean }} [opts] */
  /** `quiet` re-lists without the loading state, so the sidebar keeps its rows,
   *  scroll and focus while a refresh after a write lands. */
  /** Catalog key of the list in `tables`, so a refresh can tell it is re-reading the same one. */
  let _tablesKey = ''

  async function loadTables({ force = false, quiet = false } = {}) {
    if (!activeSchema) {
      tables = []
      loadingTables = false
      return
    }
    // Captured once: activeSchema can change while the fetch is in flight, and
    // the background count pass must target the schema this list came from.
    const schemaAtCall = activeSchema
    const connAtCall = persistConnectionId
    const key = catalogKey(persistConnectionId, 'tables', schemaAtCall)
    // Re-reading the list already on screen (a refresh) keeps it up and keeps the
    // counts it knows. Swapping it for loading dots reset the sidebar's scroll
    // and blanked every count until the recount waves came back.
    const sameList = tables.length > 0 && _tablesKey === key
    const prevCounts = sameList ? new Map(tables.map((t) => [t.name, t.rowCount])) : null
    /** Tables whose count the reply left unknown: recounted even when a known one is kept. */
    let replyUnknown = /** @type {string[] | null} */ (null)
    if (force) invalidateCatalog()
    const cached = force ? undefined : /** @type {any[] | undefined} */ (_catalog.get(key, TABLE_LIST_TTL_MS))
    if (cached) {
      tables = cached
      _tablesKey = key
      loadingTables = false
      if (activeTable && !tables.find((t) => t.name === activeTable)) {
        activeTable = tables[0]?.name ?? null
      }
    } else {
      if (!quiet && !sameList) loadingTables = true
      error = ''
      try {
        const list = await listTables(schemaAtCall)
        // Dropped, not applied: writing `tables` now would put the previous
        // database's tables in the sidebar of the one just connected, and the
        // _catalog.set below would file them under whichever connection id is
        // current - poisoning that connection's cache for the whole TTL.
        if (connectionMoved(connAtCall)) return
        replyUnknown = []
        tables = list
          .map((t) => {
            const name = t.name ?? t.table_name ?? ''
            const fresh = normalizeTableRowCount(t.rowCount ?? t.row_count)
            if (fresh === null) replyUnknown?.push(name)
            return {
              name,
              rowCount: fresh ?? prevCounts?.get(name) ?? null,
              kind: t.kind ?? 'table',
              rlsEnabled: t.rlsEnabled ?? null,
              // For the sidebar's Created sort (see compareCreated).
              createdAt: t.createdAt ?? null,
              createOrder: t.createOrder ?? null,
            }
          })
          .filter((t) => t.name)
        _tablesKey = key
        _catalog.set(key, tables)
        if (activeTable && !tables.find((t) => t.name === activeTable)) {
          activeTable = tables[0]?.name ?? null
        }
      } catch (e) {
        if (connectionMoved(connAtCall)) return
        error = String(e)
        tables = []
      } finally {
        // A stale reply must not clear the spinner the *new* connection's load
        // just put up, so this is guarded too - `return` above still runs it.
        if (!connectionMoved(connAtCall)) loadingTables = false
      }
    }
    // The list arrives with unknown (null) counts so it renders immediately;
    // resolve them with exact COUNT(*)s in the background and patch them in.
    // Covers the cached path too - a list cached mid-resolve may still hold nulls.
    const unresolved = replyUnknown ?? tables.filter((t) => t.rowCount === null).map((t) => t.name)
    if (unresolved.length > 0) void resolveRowCounts(key, schemaAtCall, unresolved)
    // The schema-level catalog rides the same cache, so returning to a schema
    // costs nothing. A forced reload has already invalidated it above.
    scheduleSchemaCatalog()
  }

  /** Cancels a catalog load still waiting for an idle moment. */
  let _cancelCatalogLoad = () => {}
  /**
   * The schema catalog is four queries, and right after a connect they took four
   * of the pool's six connections for ~1 s on a far host - exactly when the first
   * table click wants rows, count and incoming FKs. Only the schema page and the
   * structure view read it on sight, so for anything else it waits for a quiet
   * moment (a cached copy is applied at once either way).
   */
  function scheduleSchemaCatalog() {
    _cancelCatalogLoad()
    const schema = activeSchema
    const cachedNow = schema && _catalog.has(catalogKey(persistConnectionId, 'catalog', schema))
    const neededNow = activeTab?.kind === 'schema' || tableViewMode === 'structure'
    if (!schema || cachedNow || neededNow) { _catalogPending = false; void loadSchemaCatalog(); return }
    _catalogPending = true
    _cancelCatalogLoad = whenIdle(runPendingCatalog, { timeout: 1500 })
  }
  let _catalogPending = $state(false)
  function runPendingCatalog() {
    _cancelCatalogLoad()
    _cancelCatalogLoad = () => {}
    _catalogPending = false
    void loadSchemaCatalog()
  }
  // Opening a page that reads the catalog while its load is still waiting runs it now.
  $effect(() => {
    if (!_catalogPending) return
    if (activeTab?.kind === 'schema' || tableViewMode === 'structure') untrack(runPendingCatalog)
  })

  /**
   * Background pass: exact counts for tables whose row count came back unknown
   * from listTables. Patches the sidebar (and the list cache) as results land.
   * Failures are ignored - counts are cosmetic and must never block the catalog.
   * @param {string} key connection:schema cache key at the time of the request
   * @param {string} schema
   * @param {string[]} names
   */
  async function resolveRowCounts(key, schema, names) {
    // In chunks, in list order, so counts land in waves down the sidebar instead
    // of all at the end. One request for the whole schema is all-or-nothing: on a
    // 135-table production schema every COUNT(*) had to finish before a single
    // number appeared, and a connection swapped or dropped part-way through threw
    // the completed counts away with the rest - which is why the sidebar sat on a
    // column of blanks. A chunk that fails now costs only its own tables.
    const CHUNK = 12
    let landed = 0
    for (let i = 0; i < names.length; i += CHUNK) {
      // Stale guard: the user may have switched connection/schema meanwhile.
      if (catalogKey(persistConnectionId, 'tables', activeSchema) !== key) return landed
      try {
        const counts = await getTableRowCounts(schema, names.slice(i, i + CHUNK))
        if (!counts?.length) continue
        if (catalogKey(persistConnectionId, 'tables', activeSchema) !== key) return landed
        landed += counts.length
        const byName = new Map(counts.map((c) => [c.name, normalizeTableRowCount(c.rowCount ?? c.row_count)]))
        tables = tables.map((t) => (byName.has(t.name) ? { ...t, rowCount: byName.get(t.name) ?? null } : t))
        // Patch the cached list in place. Re-setting stamps a new timestamp, which
        // would extend the list's freshness window on every count that lands, so
        // the entry is only patched when it is still there to patch.
        if (_catalog.has(key)) _catalog.set(key, tables)
      } catch {
        /* ignore this chunk - its counts fill in on the next refresh instead */
      }
    }
    return landed
  }

  /**
   * Re-count the open table in the sidebar after rows were added from outside
   * the grid (Import data): its count stayed at the old number, 0 for a table
   * just filled. Engines that count inline re-list quietly instead.
   */
  async function recountActiveTable() {
    const name = activeTable
    if (!name) return
    const key = catalogKey(persistConnectionId, 'tables', activeSchema)
    const landed = await resolveRowCounts(key, activeSchema, [name])
    if (!landed) {
      _catalog.invalidate(key)
      await loadTables({ quiet: true })
    }
  }

  /**
   * Move the open table's sidebar count by rows the grid itself added or
   * removed. An insert or delete left the count as it was ("notes 2" over three
   * rows); the delta is known, so no COUNT(*) is needed.
   * @param {number} delta
   */
  function bumpActiveTableCount(delta) {
    const name = activeTable
    if (!name || !delta) return
    let changed = false
    tables = tables.map((t) => {
      if (t.name !== name || typeof t.rowCount !== 'number') return t
      changed = true
      return { ...t, rowCount: Math.max(0, t.rowCount + delta) }
    })
    if (!changed) return
    const key = catalogKey(persistConnectionId, 'tables', activeSchema)
    if (_catalog.has(key)) _catalog.set(key, tables)
  }

  async function reloadTableFromQuery(resetPage = true) {
    if (resetPage) { page = 1; rawOffset = null; _keysetCursor = null }
    await loadRows()
  }

  /** @param {string} value */
  function handleRowSearchChange(value) {
    const cleared = !String(value ?? '').trim()
    rowSearch = value
    page = 1
    rawOffset = null
    _keysetCursor = null
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
    searchDebounceTimer = null
    // Clearing is not a keystroke. The toolbar debounces typing for 250ms and
    // then this debounced it again, so emptying the box sat for another 150ms
    // while the search that was already in flight painted its rows - which is
    // the search carrying on after you cancelled it. An empty box means "show
    // me the table", and there is nothing left to coalesce, so it runs now.
    if (cleared) {
      void loadRows()
      return
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null
      void loadRows()
    }, SEARCH_DEBOUNCE_MS)
  }

  /** @param {TableFilter[]} filters */
  function handleRowFiltersChange(filters) {
    const prevSig = filtersApiSignature(rowFilters)
    rowFilters = filters
    sqlFilterError = ''
    const nextSig = filtersApiSignature(filters)
    if (prevSig === nextSig) return

    page = 1
    _keysetCursor = null
    if (filterDebounceTimer) clearTimeout(filterDebounceTimer)
    filterDebounceTimer = setTimeout(() => {
      filterDebounceTimer = null
      void loadRows()
    }, SEARCH_DEBOUNCE_MS)
  }

  /** Drop the row search and every filter at once (the grid's "Clear filters"). */
  function clearRowFilters() {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
    if (filterDebounceTimer) clearTimeout(filterDebounceTimer)
    searchDebounceTimer = null
    filterDebounceTimer = null
    rowSearch = ''
    rowFilters = []
    sqlFilterError = ''
    page = 1
    rawOffset = null
    _keysetCursor = null
    void loadRows()
  }

  /** @param {TableSort[]} sorts full ordered sort-key list ([] clears; [primary, …secondary]) */
  async function handleRowSortChange(sorts) {
    const list = Array.isArray(sorts) ? sorts.filter((s) => s?.column) : (sorts ? [sorts] : [])
    rowSort = list[0] ?? null
    rowSortMore = list.slice(1)
    await reloadTableFromQuery(true)
  }

  /** @param {number} size */
  async function handlePageSizeChange(size) {
    if (!Number.isFinite(size)) return
    if (size === PAGE_SIZE_ALL) {
      pageSize = PAGE_SIZE_ALL
    } else {
      if (size <= 0) return
      pageSize = Math.min(size, MAX_PAGE_SIZE)
    }
    // Persist as the session-wide default so new tabs open at this size too.
    saveDefaultPageSize(pageSize)
    await reloadTableFromQuery(true)
  }

  /**
   * Identity of the WHERE a row count was taken under. "All" has no page size of
   * its own, so it borrows `total` as the fetch limit - and that is only sound
   * while `total` describes the view about to be fetched. Filter a table down to
   * one row and then clear the filter: the count is still 1, so "All" asked for
   * LIMIT 1 and drew a one-row grid under a footer reading "1-752 of 752".
   * @param {Record<string, unknown>} search @param {TableFilter[]} filters
   */
  function predicateSig(search, filters) {
    return JSON.stringify([search, filtersApiSignature(filters)])
  }
  /** The predicate `total` belongs to; '' until a count lands. */
  let _totalSig = $state('')
  /**
   * The view a known `total` was actually counted for: connection, schema,
   * table and predicate together. The predicate alone is not enough - two
   * tables routinely carry the same filter, and reusing one's count for the
   * other would show the wrong number of rows.
   * @param {string} schema @param {string} table @param {string} sig
   */
  function rowCountKey(schema, table, sig) {
    return `${persistConnectionId}\u0000${schema}\u0000${table}\u0000${sig}`
  }
  /** Set only when a count lands; cleared by anything that can change how many
   *  rows match. While it matches the view being loaded, the count on screen is
   *  the answer and the background COUNT(*) is skipped. */
  let _countedView = ''
  /** Row data may have changed under the current predicate - count again. */
  function invalidateRowCount() {
    _countedView = ''
  }
  const rowPredicateSig = $derived(predicateSig(apiSearch(rowSearch), rowFilters))
  /** `total` was counted under the search + filters now on screen. */
  const totalIsForThisView = $derived(total > 0 && _totalSig === rowPredicateSig)

  /** Resolve the effective fetch limit for the current pageSize. */
  const effectivePageSize = $derived(fetchLimitFor(pageSize, total, totalIsForThisView))

  /** @param {number} nextPage */
  async function handlePageChange(nextPage) {
    // Keyset/cursor/temporal: navigation is next/prev via the page's boundary
    // keys, not an offset jump. page 1 ⇔ no cursor (offset-0 first page).
    if (_keysetActive) {
      if (nextPage <= 1) {
        _keysetCursor = null
        page = 1
      } else if (nextPage > page) {
        _keysetCursor = { value: _pageLastKey, after: true }
        page = nextPage
      } else {
        _keysetCursor = { value: _pageFirstKey, after: false }
        page = nextPage
      }
      await loadRows()
      return
    }
    rawOffset = null
    page = nextPage
    await loadRows()
  }

  /** @param {number} limit @param {number} offset */
  async function handleLimitOffsetChange(limit, offset) {
    const clampedLimit = Math.min(Math.max(1, limit), MAX_PAGE_SIZE)
    pageSize = clampedLimit
    // A custom limit (e.g. typing 100) also becomes the persisted default.
    saveDefaultPageSize(clampedLimit)
    rawOffset = offset
    page = Math.max(1, Math.floor(offset / clampedLimit) + 1)
    await loadRows()
  }

  /**
   * Background row fetches in flight, keyed by tab. Only history travel needs to
   * wait on one, so this stays a plain Map - nothing renders off it.
   * @type {Map<string, Promise<void>>}
   */
  const _tabFetches = new Map()

  /**
   * Kick off a background fetch for `tabId`, or hand back the one already
   * running. Mirrors fetchRowsForTab's own re-entry guard: without this, a second
   * call would replace the map entry with a promise that resolves instantly and
   * anyone waiting would be told the rows had landed while they were still in
   * flight.
   * @param {string} tabId
   */
  function startTabFetch(tabId) {
    const existing = _tabFetches.get(tabId)
    if (existing) return existing
    const p = fetchRowsForTab(tabId).finally(() => {
      if (_tabFetches.get(tabId) === p) _tabFetches.delete(tabId)
    })
    _tabFetches.set(tabId, p)
    // The spinner lives exactly as long as this promise.
    return trackBusy(tabId, p)
  }

  /**
   * Fetch rows for any tab in the background.
   * Writes results into that tab's state; if the tab is still active when the
   * fetch resolves, also syncs to the global editor state so the UI updates.
   * Callers should go through startTabFetch, which owns the tab-strip spinner.
   * @param {string} tabId
   */
  async function fetchRowsForTab(tabId) {
    if (fetchingTabIds.has(tabId)) return
    fetchingTabIds.add(tabId)
    // Re-entry guard only - the tab-strip spinner is tied to this function's
    // promise by startTabFetch, so `done` never has to be reached for it to stop.
    let _settled = false
    const done = () => {
      if (_settled) return
      _settled = true
      fetchingTabIds.delete(tabId)
    }

    const getTab = () => tabs.find((t) => t.id === tabId)
    const tab = getTab()
    if (!tab || tab.kind !== 'table' || !tab.state) {
      done()
      return
    }
    const s = /** @type {TableTabState} */ (tab.state)
    if (!s.table) {
      done()
      return
    }
    // A fresh fetch replaces the row set, so any row-index-keyed staged changes
    // cached for this table no longer line up - drop them.
    clearPendingChanges(`${s.schema}.${s.table}`)

    // Patch this tab's own state (shared helper - one tabs write per call).
    /** @param {Partial<TableTabState>} patch */
    const patchTab = (patch) => patchTableTab(tabId, patch)

    // Mark loading - one tabs write
    patchTab({ loadingRows: true, error: '' })
    if (tabId === activeTabId) { loadingRows = true; error = '' }

    // A big fetch limit must never be pulled whole into a tab - and especially not
    // into a background one. Opening three tables with the page size on 1M used to
    // fire three million-row requests at once and lock the app up for the duration.
    // The active tab goes through loadRows (which probes, measures and windows);
    // background tabs are left for activation.
    const hugeLimit =
      s.pageSize === PAGE_SIZE_ALL
        ? (s.total > WINDOW_THRESHOLD || s.total <= 0)
        : (Number.isFinite(s.pageSize) && s.pageSize > WINDOW_THRESHOLD)
    if (hugeLimit) {
      if (tabId === activeTabId) {
        // loadRows takes over the loading flag (and clears it in its finally).
        const p = loadRows()
        done()
        await p
      } else {
        // Nothing will fetch this tab until it's activated, so don't leave it
        // marked as loading - that spinner would never stop.
        patchTab({ loadingRows: false })
        done()
      }
      return
    }

    // Keyset/cursor/temporal: route the active tab's first page through loadRows
    // so it's ordered by the key column (page 1 and cursor pages share one order).
    if (tabId === activeTabId && _keysetActive) {
      _keysetCursor = null
      const p = loadRows()
      done()
      await p
      return
    }

    try {
      // Resolve the "All" sentinel - and guard a corrupt/unset value - into a
      // real fetch limit; the backend rejects limit < 1. Mirrors effectivePageSize.
      // A snapshot's count and its filters were taken together, so that count
      // does describe the view being refetched here.
      const limit =
        s.pageSize === PAGE_SIZE_ALL
          ? fetchLimitFor(PAGE_SIZE_ALL, s.total, true)
          : (Number.isFinite(s.pageSize) && s.pageSize > 0 ? s.pageSize : DEFAULT_PAGE_SIZE)
      const offset = s.pageSize === PAGE_SIZE_ALL ? 0 : (s.page - 1) * limit
      const { sortColumn, sortDirection, sorts } = sortForApi(s.rowSort, s.rowSortMore)
      const data = await getTableRows(s.schema, s.table, limit, offset, {
        ...apiSearch(s.rowSearch),
        sortColumn,
        sortDirection,
        sorts,
        filters: filtersForApi(s.rowFilters),
        // Paint rows now; the total (readRowsResponse -> -1 on Postgres) fills
        // in via the background count below.
        includeCount: false,
      })

      const result = {
        ...readRowsResponse(data),
        loadingRows: false,
        error: '',
        selected: new Set(),
        focusedRow: null,
        focusedCol: null,
        inspectorRow: null,
        editingCell: null,
      }

      // An empty table must still show its columns, or the grid reads "No
      // columns visible" and there is nothing to add a row into. Every engine
      // returns columns from its catalog when there are no rows, but a catalog
      // decode that fails (MySQL 8+ typing information_schema text VARBINARY
      // did exactly this) yields none. Fall back to the table's structure.
      if (!result.columns?.length) {
        try {
          const structure = await getTableColumnStructure(s.schema, s.table)
          if (structure?.length) {
            result.columns = structure.map((c) => ({ name: c.name, dataType: c.dataType, nullable: c.isNullable }))
          }
        } catch { /* keep the empty result; the grid shows its empty state */ }
      }

      // A tab that already knew its count (evicted while cold, or restored) keeps
      // it until the background count lands, rather than flashing "…". The state
      // saves total and filters together, so the number is for this predicate.
      if (result.total < 0 && s.total > 0) result.total = s.total

      // Persist result to tab - one tabs write
      patchTab(result)

      // Keep the raw array too. Everything inside `tabs` comes back through the
      // $state proxy, and the grid indexes rows[r][c] per visible cell per frame -
      // so handing it a proxied array puts a trap on every one of those reads.
      // saveActiveTabState only ever caches the tab you *leave*, which left every
      // prefetched background tab proxied on its first activation: open a handful
      // of tables and each one felt sticky the first time you clicked it.
      _liveRowsByTab.set(tabId, result.rows)

      // Update AI schema cache (LRU, capped)
      lruSet(tableColumnsCache, `${s.schema}.${s.table}`, result.columns)
      tableColumnsVersion++

      // Sync to global state only if this tab is still active
      if (tabId === activeTabId) {
        columns = result.columns
        primaryKey = result.primaryKey
        foreignKeys = result.foreignKeys
        rows = result.rows
        total = result.total
        queryMs = result.queryMs
        loadingRows = false
        error = ''
      }

      // Background count - keeps the tab's row fetch non-blocking. Patches the
      // tab (and global total if still active) when it resolves; -1 (non-PG /
      // failure) leaves the total readRowsResponse already set.
      // Skipped when the fetch already came back with the total (engines that
      // always count, and a short page, which the backend counts from itself).
      if (Number(data.total ?? -1) >= 0) {
        if (tabId === activeTabId) {
          _totalSig = predicateSig(apiSearch(s.rowSearch), s.rowFilters ?? [])
          _countedView = rowCountKey(s.schema, s.table, _totalSig)
        }
      } else void (async () => {
        try {
          const n = await countTableRows(s.schema, s.table, {
            ...apiSearch(s.rowSearch),
            filters: filtersForApi(s.rowFilters),
            supersede: tabId ? `${tabId}:count` : undefined,
          })
          if (typeof n === 'number' && n >= 0) {
            patchTab({ total: n })
            if (tabId === activeTabId) {
              total = n
              _totalSig = predicateSig(apiSearch(s.rowSearch), s.rowFilters ?? [])
              // Recorded like refreshRowCount does, or the first page change
              // after opening counted again and flashed "…" while it did.
              _countedView = rowCountKey(s.schema, s.table, _totalSig)
            }
          }
        } catch { /* best-effort */ }
      })()
    } catch (e) {
      const errStr = String(e)
      if (isNetworkError(errStr)) { connectionLost = true; void silentReconnect() }
      patchTab({ loadingRows: false, error: errStr, columns: [], rows: [], total: 0 })
      if (tabId === activeTabId) {
        loadingRows = false
        error = errStr
        columns = []
        primaryKey = []
        foreignKeys = []
        rows = []
        total = 0
      }
    } finally {
      done()
    }
  }

  function abandonWindowRequests() {
    _windowSeq++
    requests.dispose()
    requests = new WindowRequests()
    _windowQueue = []
    if (_visRangeTimer) clearTimeout(_visRangeTimer)
    _visRangeTimer = null
  }

  /** Tear down windowing (switching to a normal / small load). */
  function resetWindowing() {
    windowed = false
    abandonWindowRequests()
    _windowLoaded = new Set()
    _windowSlow = false
    _windowBase = 0
    _windowCount = 0
    _windowRows = WINDOW_ROWS_DEFAULT
    _windowBytesPerRow = 0
    _windowOrder = null
    forgetWindowFetchState()
  }

  /** Per-view fetch bookkeeping (latency, retries, seek fallback) - reset with
   *  the view it describes, so a new table doesn't inherit the last one's. */
  function forgetWindowFetchState() {
    _windowMs = 0
    _windowSeekOff = false
    _windowAttempts.clear()
    syncWindowStatus()
  }

  /**
   * Re-establish windowing for a tab being restored from its snapshot: the sparse
   * `rows` array is handed back by applyTabToEditor, and this restores the
   * bookkeeping that says which windows it already holds, at the same window size
   * the rows were fetched with. Bumping _windowSeq abandons any window still in
   * flight for the tab we just left.
   * @param {TableTabState} s
   */
  function restoreWindowing(s) {
    abandonWindowRequests()
    _windowLoaded = new Set(s.windowedLoaded ?? [])
    _windowSlow = false
    _windowRows = s.windowRows && s.windowRows > 0 ? s.windowRows : WINDOW_ROWS_DEFAULT
    _windowBase = s.windowBase ?? 0
    _windowCount = s.windowCount ?? (Array.isArray(s.rows) ? s.rows.length : 0)
    _windowBytesPerRow = s.windowBytesPerRow ?? 0
    // Same total order as before, so windows fetched after the switch back still
    // line up with the rows already resident.
    _windowOrder = s.windowOrder ? { ...s.windowOrder, sorts: (s.windowOrder.sorts ?? []).map((k) => ({ ...k })) } : null
    forgetWindowFetchState()
    windowed = true
    // The same view as when this tab was left, so its mirror still describes it.
    const m = activeTabId ? _mirrors.get(activeTabId) : undefined
    if (m) m.seq = _windowSeq
    rowsChanged()
  }

  /** Install a fresh windowed view over `count` rows starting at absolute `base`. */
  function beginWindowing(base, count, rowsPerWindow, bytesPerRow = 0, order = null) {
    abandonWindowRequests()
    _windowLoaded = new Set()
    _windowSlow = false
    _windowRows = rowsPerWindow
    _windowBase = base
    _windowCount = count
    _windowBytesPerRow = bytesPerRow
    _windowOrder = order
    _lastFirstW = 0
    _lastDir = 1
    forgetWindowFetchState()
    windowed = true
  }

  /** Build the shared row-query options for the current view (search/sort/filter).
   *  A windowed view substitutes its stable order, so every window - and an export
   *  reading the same view - slices one and the same total ordering. */
  function currentRowQuery(includeCount = false) {
    const order = (windowed && _windowOrder) ? _windowOrder : sortForApi(rowSort, rowSortMore)
    return { ...apiSearch(rowSearch), ...order, filters: filtersForApi(rowFilters, columns), includeMeta: false, includeCount }
  }

  /** The key this view can seek by instead of paging with OFFSET (see
   *  seekKeyFor), or null while the view has none / after one was refused. */
  function windowSeek() {
    if (!windowed || _windowSeekOff) return null
    return seekKeyFor({
      order: _windowOrder,
      columns,
      primaryKey,
      dialect: connection?.type ?? '',
    })
  }

  /** Bidirectional keyset anchor for window `w` (forward from `w - 1` or
   *  backward from `w + 1`), or null when neither adjacent window is resident. */
  function windowAnchor(w, seek = windowSeek()) {
    return adjacentWindowAnchor(rows, w, _windowRows, seek)
  }

  // ── Table mirror ──────────────────────────────────────────────────────────
  // A windowed view deep into a large remote table paid a remote OFFSET per
  // window: the server reads and discards every row before it, so row 196,000
  // took seconds and the grid sat on skeletons. Each such view is copied once,
  // in its own order, into the backend's result store (`table_mirror`, page by
  // page by key), and a window whose rows have landed there is read from the
  // local file instead. Windows past what has landed fetch remotely as before.
  //
  // One mirror per tab, kept while the tab is open and dropped when its view
  // changes (reload, sort, filter, a write) - a stale copy must never serve
  // rows. Read only while it matches the view exactly: the seq it was started
  // for.
  /** Where the grid is looking (handleVisibleRange), for a screenful-first fetch. */
  let _visStart = 0
  /** Row-level scroll direction (1 down, -1 up), for the gap fetch's read-ahead. */
  let _visDir = 1
  let _visEnd = 0
  /** A window larger than this gets its on-screen rows fetched first on a jump. */
  const VIEWPORT_FIRST_MIN = 1000
  const MIRROR_MIN_ROWS = 10_000
  const MIRROR_MAX_ROWS = 5_000_000
  /** A view whose rows weigh more than this in total is not copied to disk. */
  const MIRROR_MAX_BYTES = 2 * 1024 * 1024 * 1024
  const MIRROR_MAX_COUNT = 4
  /** tab id → the mirror its current view is being copied into. @type {Map<string, { id: string, seq: number }>} */
  const _mirrors = new Map()
  let _mirrorSerial = 0

  /** The active view's mirror, when it describes exactly this view. */
  function activeMirror() {
    const m = activeTabId ? _mirrors.get(activeTabId) : undefined
    return m && m.seq === _windowSeq && windowed && _windowBase === 0 ? m.id : null
  }

  /** @param {string | null | undefined} tabId */
  function dropMirror(tabId) {
    if (!tabId) return
    const m = _mirrors.get(tabId)
    if (!m) return
    _mirrors.delete(tabId)
    resultDrop(m.id)
  }

  /** The active table's rows changed under its mirror (an edit): drop it. */
  function dropActiveMirror() {
    dropMirror(activeTabId)
  }

  /** Copy the active windowed view into the result store, when it is worth it. */
  function startMirror() {
    const tabId = activeTabId
    if (!tabId) return
    dropMirror(tabId)
    if (!windowed || _windowBase !== 0 || _windowCount < MIRROR_MIN_ROWS) return
    // Live refresh reloads on a timer: a copy would be stale within seconds and
    // re-copying the table each time is the opposite of faster.
    if (activeAutoRefreshMs > 0) return
    if (_windowBytesPerRow && _windowBytesPerRow * _windowCount > MIRROR_MAX_BYTES) return
    const seek = windowSeek()
    if (!seek) return
    // A few at most: the result store keeps 16 results across the app, and
    // mirrors must not push the console's results out of it.
    while (_mirrors.size >= MIRROR_MAX_COUNT) dropMirror(_mirrors.keys().next().value)
    const id = `mirror:${tabId}:${++_mirrorSerial}`
    _mirrors.set(tabId, { id, seq: _windowSeq })
    // Pages sized by bytes, and one at a time over a slow link: the copy must
    // never be what a scroll waits for.
    void startTableMirror(id, activeSchema, activeTable ?? '', currentRowQuery(false), seek, Math.min(_windowCount, MIRROR_MAX_ROWS), {
      pageRows: pickMirrorPage(_windowBytesPerRow),
      parallel: _windowSlow ? 1 : 2,
    })
      .catch(() => {
        // Refused (no disk room) or failed mid-walk: forget it; the windows
        // keep fetching remotely, which is all they did before.
        if (_mirrors.get(tabId)?.id === id) _mirrors.delete(tabId)
      })
  }

  /** Fetch one window and splice it into the sparse `rows` array in place.
   *  Window `w` covers view rows [w*_windowRows, …), which live at absolute table
   *  offset _windowBase + that - the view can be a page, not just the whole table. */
  async function fetchWindow(w) {
    if (!windowed || w < 0 || _windowLoaded.has(w) || requests.busy(w)) return
    const start = w * _windowRows
    if (start >= _windowCount) return
    const limit = Math.min(_windowRows, _windowCount - start)
    const seq = _windowSeq
    const seek = windowSeek()
    const anchor = windowAnchor(w, seek)
    let keyset = !anchor || !seek
      ? null
      : { column: seek.column, value: String(anchor.value), sqlType: seek.sqlType, after: anchor.after, desc: seek.desc }
    const pending = requests
    pending.fetching.add(w)
    try {
      // From the mirror when it already holds these rows: a local file read in
      // place of a remote OFFSET. Short (still streaming) or failed, the
      // window goes to the database as before.
      const mirror = activeMirror()
      /** @type {any[] | null} */
      let local = null
      if (mirror) {
        try {
          const got = await resultWindow(mirror, start, limit)
          if (Array.isArray(got) && got.length === limit) local = got
        } catch { /* dropped or unreadable: the remote path below */ }
        if (seq !== _windowSeq) return
      }
      if (!local) pending.remote.add(w)
      // A jump to rows nothing has loaded near: put the screenful up first. The
      // whole window is 10,000 rows, ~1.5 MB, most of a second over a far
      // link, for the ~30 rows on screen. Those are asked for alone (a few
      // hundred, one small round trip), then the window as before.
      // Keyset windows too: by OFFSET in the same order, which is the same rows.
      // They were left out, so on a table of wide rows (HTML, JSON) the rows in
      // view waited for a ~2 MB window, 4 s at 5 Mbit, while a screenful is a
      // tenth of a second. Worth it whenever the window is heavy or the link slow.
      // Skip the un-keyset OFFSET screenful preview when we already have an
      // O(log N) keyset anchor (unless the window is huge AND link is slow):
      // running OFFSET 5,000,000 before a 1 ms keyset seek threw away the entire
      // index speedup.
      const heavyWindow = limit * (_windowBytesPerRow || 0) > SCREENFUL_FIRST_BYTES || _windowSlow
      let previewPrefix = 0
      /** @type {typeof keyset} */
      let remainderKeyset = null
      const wantPreview = !local && (!keyset || (heavyWindow && _windowSlow))
        && (limit > VIEWPORT_FIRST_MIN || heavyWindow)
        && _visStart >= start && _visStart < start + limit && rows[_visStart] === undefined
      if (wantPreview) {
        pending.screenfuls++
        const { start: from, count } = viewportRead(
          _visStart, Math.max(_visEnd, _visStart), start, start + limit, 20, 59, _windowBytesPerRow,
        )
        const tPreview = performance.now()
        try {
          const head = await getTableRows(activeSchema, activeTable, count, _windowBase + from, { ...currentRowQuery(false), fetchTag: windowFetchTag() })
          if (seq !== _windowSeq) return
          const got = head.rows ?? []
          if (fillMissingRows(rows, from, got)) rowsChanged(from, got.length)
          if (from === start && got.length === count && !keyset) {
            previewPrefix = got.length
            // Chain the screenful's last row into an O(log N) keyset seek for
            // the remainder of the window instead of running a second OFFSET!
            if (seek && got.length > 0) {
              const tailVal = got[got.length - 1]?.[seek.index]
              if (tailVal !== undefined && tailVal !== null) {
                remainderKeyset = { column: seek.column, value: String(tailVal), sqlType: seek.sqlType, after: true, desc: seek.desc }
              }
            }
          }
          tracePoint(`window ${start} screenful ${got.length} rows ${Math.round(performance.now() - tPreview)}ms`)
        } catch { /* the full window below still runs */ }
        finally {
          pending.screenfuls--
          // Scrolled while it was out: whatever is still missing on screen.
          if (seq === _windowSeq) fillVisibleGap(_visStart, _visEnd)
        }
      }
      if (seq !== _windowSeq) return
      // Measure the main request alone so mirror misses and screenful previews
      // don't artificially inflate `_windowMs` and drop concurrency to 1.
      const tMain = performance.now()
      let fetched
      let expected = limit
      let writeStart = start
      if (local) {
        fetched = local
      } else if (previewPrefix >= limit) {
        fetched = []
        expected = 0
        writeStart = start + limit
      } else if (previewPrefix > 0 && !keyset) {
        writeStart = start + previewPrefix
        expected = limit - previewPrefix
        const data = await getTableRows(activeSchema, activeTable, expected, _windowBase + writeStart, {
          ...currentRowQuery(false),
          keyset: remainderKeyset,
          fetchTag: windowFetchTag(),
        })
        if (seq !== _windowSeq) return
        const ms = performance.now() - tMain
        _windowMs = _windowMs ? _windowMs * 0.65 + ms * 0.35 : ms
        _windowSlow = _windowMs > WINDOW_SLOW_MS
        tracePoint(`window ${start} remainder ${remainderKeyset ? 'seek' : 'offset'} ${expected} ${Math.round(ms)}ms`)
        fetched = data.rows ?? []
        if (remainderKeyset) keyset = remainderKeyset
      } else {
        const data = await getTableRows(activeSchema, activeTable, limit, _windowBase + start, { ...currentRowQuery(false), keyset, fetchTag: windowFetchTag() })
        if (seq !== _windowSeq) return
        // Rolling, so the measure tracks the connection rather than latching on the
        // first deep page. Local reads say nothing about the connection.
        const ms = performance.now() - tMain
        _windowMs = _windowMs ? _windowMs * 0.65 + ms * 0.35 : ms
        _windowSlow = _windowMs > WINDOW_SLOW_MS
        tracePoint(`window ${start} ${keyset ? 'seek' : 'offset'} ${Math.round(ms)}ms`)
        fetched = data.rows ?? []
      }
      // OFFSET returning fewer rows than asked means concurrent deletes shrank
      // the table. When no staged edits are pinned to old positions, reconcile
      // the count in place (preserving scroll and resident rows) instead of
      // retrying an impossible length forever.
      if (!keyset && fetched.length < expected) {
        if (fillMissingRows(rows, writeStart, fetched)) rowsChanged(writeStart, fetched.length)
        if (pendingEditCount === 0) {
          const newCount = writeStart + fetched.length
          if (newCount < _windowCount) {
            rows = shrinkWindowRows(rows, _windowLoaded, newCount, _windowRows)
            _windowCount = newCount
            total = _windowBase + newCount
            const maxW = Math.ceil(newCount / _windowRows)
            for (const qIdx of [..._windowAttempts.keys()]) if (qIdx >= maxW) _windowAttempts.delete(qIdx)
            for (const fIdx of [...pending.failed]) if (fIdx >= maxW) pending.failed.delete(fIdx)
            _windowQueue = _windowQueue.filter((qW) => qW < maxW)
            if (newCount > start) _windowLoaded.add(w)
            _windowAttempts.delete(w)
            rowsChanged(start, Math.max(0, newCount - start))
            saveActiveTabState()
            return
          }
        }
        requireFullWindow(fetched, expected)
      }
      if (keyset) requireFullWindow(fetched, expected)
      for (let i = 0; i < fetched.length; i++) rows[writeStart + i] = fetched[i]
      _windowLoaded.add(w)
      _windowAttempts.delete(w)
      rowsChanged(start, limit)
    } catch {
      if (seq !== _windowSeq) return
      if (keyset) {
        // The cursor cast can be rejected for an exotic key type. Fall back for
        // the whole view and retry this window on the offset path immediately -
        // that path is always correct, just slower.
        _windowSeekOff = true
        _windowQueue.unshift(w)
        return
      }
      // Retry with backoff. Without this a dropped connection left the rows
      // shimmering until the user happened to scroll, since only a *change* of
      // visible range re-queues anything.
      const tries = (_windowAttempts.get(w) ?? 0) + 1
      _windowAttempts.set(w, tries)
      if (tries > WINDOW_RETRIES) {
        pending.failed.add(w)
      } else {
        pending.retry(w, tries, () => {
          if (!windowed || seq !== _windowSeq || _windowLoaded.has(w)) return
          // A fast jump can leave a retry many pages behind the viewport.
          const first = Math.floor(_visStart / _windowRows)
          const last = Math.floor(_visEnd / _windowRows)
          if (w < first - WINDOW_PREFETCH || w > last + WINDOW_PREFETCH) {
            _windowAttempts.delete(w)
            return
          }
          _windowQueue.unshift(w)
          pumpWindowQueue()
        })
      }
    } finally {
      pending.fetching.delete(w)
      pending.remote.delete(w)
      if (seq === _windowSeq) {
        syncWindowStatus()
        pumpWindowQueue()
      }
    }
  }

  /**
   * Start queued window fetches up to the concurrency cap. Bounded on purpose: a
   * fast flick crosses many windows, and firing a request for each one at once
   * both floods the pool and puts the rows the user is actually looking at behind
   * a queue of windows already scrolled past.
   */
  function pumpWindowQueue() {
    const cap = _windowSlow ? 1 : WINDOW_MAX_INFLIGHT
    while (windowed && requests.fetching.size < cap && _windowQueue.length > 0) {
      const i = nextStartableWindow()
      if (i < 0) break
      const w = _windowQueue.splice(i, 1)[0]
      void fetchWindow(w)
    }
    fillRemainingWindows()
  }

  /**
   * A view small enough to hold whole streams the rest in once the screen is
   * served: one window at a time, only while nothing the user asked for is
   * queued or in flight. A 4,000-row table used to be either one request
   * (seconds of nothing past the first 200 rows on a home link) or, windowed,
   * only the windows a scroll had reached. Larger views have the mirror for
   * this (startMirror), so they keep loading on demand.
   */
  function fillRemainingWindows() {
    if (!windowed || requests.fetching.size > 0 || _windowQueue.length > 0) return
    if (_windowCount >= MIRROR_MIN_ROWS || _windowBase !== 0) return
    // A short table of large values can exceed the cache. Filling it in
    // the background would repeatedly fetch the windows eviction drops.
    const keep = windowKeepCount(_windowRows, _windowBytesPerRow, WINDOW_PREFETCH)
    if (_windowCount > (keep + 1) * _windowRows) return
    for (let w = 0; w * _windowRows < _windowCount; w++) {
      if (_windowLoaded.has(w) || requests.busy(w)) continue
      void fetchWindow(w)
      return
    }
  }

  function nextStartableWindow() {
    const seek = windowSeek()
    return requests.next(
      _windowQueue, _windowLoaded,
      Math.floor(_visStart / _windowRows), Math.floor(_visEnd / _windowRows),
      seek ? (w) => windowAnchor(w, seek) !== null : null,
    )
  }

  /** Publish fetcher state for the grid's loading pill, only on a real change. */
  function syncWindowStatus() {
    const failed = requests.hasFailure(Math.floor(_visStart / _windowRows), Math.floor(_visEnd / _windowRows))
    // Slow windows over a fast link are the query's cost (a deep OFFSET reads
    // every row before it), not the connection's: say which, from the ping.
    const cause = _windowSlow && dbLatencyMs != null && dbLatencyMs * 4 < WINDOW_SLOW_MS ? 'query' : 'connection'
    if (windowStatus.slow !== _windowSlow || windowStatus.failed !== failed || windowStatus.cause !== cause) {
      windowStatus = { slow: _windowSlow, failed, cause }
    }
  }

  /** Retry only failed windows under the loading pill. */
  function retryFailedWindows() {
    if (!windowed) return
    const again = requests.retryVisible(Math.floor(_visStart / _windowRows), Math.floor(_visEnd / _windowRows))
    if (!again.length) return
    for (const w of again) _windowAttempts.delete(w)
    _windowQueue = [...again, ..._windowQueue]
    syncWindowStatus()
    pumpWindowQueue()
  }

  /** Evict resident windows far from the viewport so memory stays bounded. */
  function evictFarWindows(firstW, lastW) {
    if (!windowed) return
    let evicted = false
    const keep = windowKeepCount(_windowRows, _windowBytesPerRow, WINDOW_PREFETCH)
    const protectedWindows = stagedWindows(_windowRows)
    if (editingCell) protectedWindows.add(Math.floor(editingCell.rowIdx / _windowRows))
    if (inspectorRow != null) protectedWindows.add(Math.floor(inspectorRow / _windowRows))
    for (const w of _windowLoaded) {
      if (protectedWindows.has(w)) continue
      if (w < firstW - keep || w > lastW + keep) {
        const start = w * _windowRows
        const endI = Math.min(start + _windowRows, _windowCount)
        for (let i = start; i < endI; i++) delete rows[i]
        _windowLoaded.delete(w)
        evicted = true
      }
    }
    if (evicted) dataVersion++
  }

  let _visRangeTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null)
  /** Background quantile landmarks for DataTable's Warp Scroll HUD (<1ms PG histogram / index MIN-MAX). */
  let tableLandmarks = $state(/** @type {Array<{ fraction: number, value: string }>} */ ([]))
  let _landmarksSeq = 0
  let _landmarksKey = ''
  $effect(() => {
    const schema = activeSchema
    const table = activeTable
    const sortCol = rowSort?.column ?? primaryKey[0] ?? ''
    const desc = rowSort?.direction === 'desc'
    const filtered = gridData.filtered
    const rowCount = total
    if (!table || !sortCol || filtered || rowCount < 1500) {
      if (_landmarksKey !== '') {
        _landmarksKey = ''
        _landmarksSeq++
        tableLandmarks = []
      }
      return
    }
    const key = `${persistConnectionId}|${schema}|${table}|${sortCol}|${desc ? 'd' : 'a'}`
    if (key === _landmarksKey) return
    _landmarksKey = key
    const seq = ++_landmarksSeq
    tableLandmarks = []
    void getTableLandmarks(schema, table, sortCol, { desc, filtered: false }).then((lm) => {
      if (seq === _landmarksSeq && _landmarksKey === key) tableLandmarks = lm
    })
  })
  /**
   * DataTable reports its visible row range → load nearby windows, evict far ones.
   *
   * The windows under the viewport are requested immediately: those are the rows
   * being drawn as skeletons right now, and the old 100ms debounce added that
   * delay to every one of them. Eviction runs at most once per 300 ms and keeps a buffer on both sides.
   */
  function handleVisibleRange(start, end) {
    if (!windowed) return
    if (start !== _visStart) _visDir = start > _visStart ? 1 : -1
    _visStart = start
    _visEnd = end
    if (requests.failed.size) syncWindowStatus()
    const firstW = Math.floor(start / _windowRows)
    const lastW = Math.floor(end / _windowRows)
    if (firstW !== _lastFirstW) {
      _lastDir = firstW > _lastFirstW ? 1 : -1
      _lastFirstW = firstW
    }
    // Priority order: what's on screen, then ahead in the direction of travel,
    // then the window just behind (so a small scroll-back is already resident).
    /** @type {number[]} */
    const want = []
    const ahead = _windowSlow ? 1 : WINDOW_PREFETCH
    for (let w = firstW; w <= lastW; w++) want.push(w)
    for (let i = 1; i <= ahead; i++) want.push(_lastDir >= 0 ? lastW + i : firstW - i)
    want.push(_lastDir >= 0 ? firstW - 1 : lastW + 1)
    // Rebuilt (not appended) every emit, so windows already scrolled past drop out
    // of the queue instead of being fetched after the user has left them.
    _windowQueue = want.filter(
      (w) => w >= 0 && w * _windowRows < _windowCount && !_windowLoaded.has(w) && !requests.busy(w),
    )
    // If the user jumped far past in-flight remote OFFSET windows and the new
    // viewport needs unloaded rows, bump `_windowJumpGen` so Postgres cancels
    // the abandoned server queries via FetchTag and frees pool slots immediately.
    if (requests.remote.size > 0 && _windowQueue.length > 0) {
      const needsVisible = _windowQueue.some((w) => w >= firstW && w <= lastW)
      const allRemoteAbandoned = [...requests.remote].every((w) => w < firstW - ahead - 1 || w > lastW + ahead + 1)
      if (needsVisible && allRemoteAbandoned) {
        _windowJumpGen++
      }
    }
    pumpWindowQueue()
    fillVisibleGap(start, end)
    // Throttle instead of restarting the timer every frame. A long gesture
    // must still release distant windows. Read the latest viewport at fire time.
    if (!_visRangeTimer) {
      _visRangeTimer = setTimeout(() => {
        _visRangeTimer = null
        if (windowed) evictFarWindows(Math.floor(_visStart / _windowRows), Math.floor(_visEnd / _windowRows))
      }, 300)
    }
  }

  /**
   * Rows on screen that no fetch will paint soon: their window is already on
   * its way, but it started for another part of the screen (the screenful
   * fetched first on open covers the first ~80 rows; scroll to row 60 and
   * rows 80-90 waited for the whole window, ~600 KB to 2 MB, seconds over a
   * home link, on skeletons). Ask for exactly those rows, alone, the way a
   * jump does. Same load generation, so it never cancels the window it is
   * racing; whichever lands first fills the gap and the other skips filled
   * rows. One at a time, re-checked after progress or a viewport change.
   * @param {number} start @param {number} end
   */
  function fillVisibleGap(start, end) {
    if (requests.gap || requests.screenfuls > 0 || !windowed || !activeTable) return
    const last = Math.min(end, _windowCount - 1)
    let from = -1
    for (let i = Math.max(0, start); i <= last; i++) if (rows[i] === undefined) { from = i; break }
    if (from < 0) return
    let to = from
    for (let i = last; i > from; i--) if (rows[i] === undefined) { to = i; break }
    // Only behind a window already on its way to the database: a window still
    // queued fetches its own screenful first (fetchWindow), and one read from
    // the mirror is local. A mirror that merely exists used to count too, and
    // every large table starts one on open, empty: rows 100-130 then waited
    // ~2 s for the whole 600 KB first window on a 4 Mbit link.
    const w = Math.floor(from / _windowRows)
    if (!requests.remote.has(w)) return
    // Read ahead in the direction of travel: two screens, so a steady scroll
    // finds the next rows already here instead of asking for each screenful
    // as it arrives. Capped by bytes, so wide rows don't make it a window.
    const screen = Math.max(20, end - start + 1)
    const { start: begin, count } = viewportRead(
      from, to, 0, _windowCount, _visDir < 0 ? 10 + screen * 2 : 10,
      _visDir < 0 ? 10 : screen * 2, _windowBytesPerRow,
    )
    const seq = _windowSeq
    const schema = activeSchema
    const table = activeTable
    const pending = requests
    pending.gap = true
    let filled = 0
    const t0 = performance.now()
    getTableRows(schema, table, count, _windowBase + begin, { ...currentRowQuery(false), fetchTag: windowFetchTag() })
      .then((head) => {
        if (seq !== _windowSeq) return
        const got = head.rows ?? []
        filled = fillMissingRows(rows, begin, got)
        if (filled) rowsChanged(begin, got.length)
        tracePoint(`window gap ${begin}+${got.length} rows ${Math.round(performance.now() - t0)}ms`)
      })
      .catch(() => { /* the window still lands */ })
      .finally(() => {
        const recheck = pending.finishGap(filled, start !== _visStart || end !== _visEnd)
        if (seq === _windowSeq && recheck) fillVisibleGap(_visStart, _visEnd)
      })
  }

  /**
   * @param {{ keepScroll?: boolean }} [opts]
   *   keepScroll - used by live refresh: re-run the *current* query (filters,
   *   sort, search, page from global state) but update rows in place without
   *   jumping the grid to the top or closing the row inspector.
   */
  function loadRows(opts = {}) {
    // The tab that owns this load, captured before anything can await. Every
    // write inside is routed through it, so switching or closing tabs mid-fetch
    // neither cancels the query nor drops its rows into whichever tab happens to
    // be in front when they arrive - and the tab strip spins until it settles.
    return trackBusy(activeTabId, runLoadRows(opts, activeTabId))
  }

  /** @param {{ keepScroll?: boolean }} opts @param {string | null} ownerTabId */
  async function runLoadRows({ keepScroll = false } = {}, ownerTabId = null) {
    if (!activeTable) {
      columns = []
      rows = []
      _infiniteRows = []
      total = 0
      return
    }
    const ownerSchema = activeSchema
    const ownerTable = activeTable
    const seq = bumpLoadSeq(ownerTabId)
    /** Still the newest load for its tab, and that tab still exists. */
    const live = () => seq === loadSeqOf(ownerTabId) && tabs.some((t) => t.id === ownerTabId)
    /** Owner is on screen - only then may this load touch the shared editor state. */
    const isActive = () => ownerTabId === activeTabId
    patchTableTab(ownerTabId ?? '', { loadingRows: true, error: '' })
    abandonWindowRequests()
    loadingRows = true
    _infiniteRows = []
    if (!keepScroll) {
      selected = new Set()
      focusedRow = null
      focusedCol = null
      inspectorRow = null
      editingCell = null
    }
    error = ''
    try {
      const offset = currentOffset
      let { sortColumn, sortDirection, sorts } = sortForApi(rowSort, rowSortMore)
      // Keyset/cursor/temporal: force ordering by the key column (so page 1 and
      // subsequent cursor pages share one total order) and send the cursor. When
      // inactive this is all skipped and it's plain OFFSET.
      const ksActive = _keysetActive
      let keysetArg = null
      if (ksActive) {
        sortColumn = _keysetKeyCol
        sortDirection = _keysetDesc ? 'desc' : 'asc'
        sorts = []
        if (_keysetCursor && _keysetCursor.value != null) {
          keysetArg = {
            column: _keysetKeyCol,
            value: String(_keysetCursor.value),
            sqlType: _keysetKeyType,
            after: _keysetCursor.after,
            desc: _keysetDesc,
          }
        }
      }
      // Catalog metadata (pk/fk/enums/nullable) only changes when the table's
      // structure does, so request it only on the first load of a table; repeat
      // fetches (pagination, sort, filter, live) reuse what we already hold,
      // skipping several round-trips per fetch.
      const includeMeta = columns.length === 0
      // A large fetch limit gets probed instead of pulled: 200 rows plus the count,
      // then the rows are measured and either the rest is loaded normally (small,
      // light result) or a windowed view is installed.
      //
      // Note this is NOT gated on the "All" sentinel. Page size 1M is an ordinary
      // option in the toolbar, and taking it literally meant one request for a
      // million rows - ~130MB of JSON decoded on the main thread, per tab, which
      // froze the whole app. Any limit past the threshold is treated the same way
      // now, whichever control produced it.
      const wantsWindow = effectivePageSize > WINDOW_THRESHOLD
      // A windowed view is assembled from many separate LIMIT/OFFSET queries, and
      // those only line up if they all slice ONE total order - so the probe is
      // ordered by the primary key too, whenever we already know it. On the very
      // first load of a table the key arrives with this response, so the probe
      // can't be ordered yet; its rows are then treated as provisional below.
      // On a first open the key comes from the schema's catalog (see
      // knownPrimaryKey), so even the first page is in window order.
      const orderPk = includeMeta ? (knownPrimaryKey(ownerSchema, ownerTable) ?? primaryKey) : primaryKey
      const probeOrder = wantsWindow ? stableWindowOrder(rowSort, rowSortMore, orderPk) : null
      // Without that order the probe cannot become window 0: its rows are
      // dropped and the window fetched again in order. Then it only measures
      // (row weight, columns, count), and 20 rows do that, instead of sending a
      // first screenful twice (0.9 MB of it on a wide table, at app start).
      const probeSize = probeOrder ? WINDOW_PROBE : 20
      // Query shape frozen at call time. The remainder fetch below must not read
      // it back off the globals - by then they may describe another tab.
      const ownerQuery = {
        ...apiSearch(rowSearch),
        ...(probeOrder ?? { sortColumn, sortDirection, sorts }),
        filters: filtersForApi(rowFilters, columns),
      }
      // Frozen with the query: the count this load produces belongs to THIS
      // predicate, even if the user edits the filters while it is in flight.
      const ownerSig = predicateSig(apiSearch(rowSearch), rowFilters)
      // Identity of the view this load is for, for reusing a count across pages.
      const viewKey = rowCountKey(ownerSchema, ownerTable, ownerSig)
      const data = await getTableRows(
        ownerSchema, ownerTable,
        wantsWindow ? probeSize : effectivePageSize,
        offset,
        { ...ownerQuery,
          keyset: keysetArg,
          fetchTag: fetchTagFor(ownerTabId, seq),
          includeMeta,
          // Don't wait on COUNT(*) - paint rows now, count streams in below.
          // Windowed loads need the total immediately to size the sparse array.
          includeCount: wantsWindow,
        })
      if (!live()) return
      const nextColumns = data.columns ?? []
      const fetched = data.rows ?? []
      const windowTotal = wantsWindow ? Number(data.total ?? 0) : 0
      const ranMs = Number(data.queryMs ?? data.query_ms ?? 0)
      // How long this view is, and how heavy: both decide whether to window.
      // `articles` at 100k rows is small enough to load whole; `openai_docs` at
      // 10k rows is not, because each row carries a ~17KB embedding.
      const viewBase = wantsWindow ? offset : 0
      // A windowed view has to know exactly how long it is - a sparse array sized
      // from a guess would leave skeleton rows past the end of the table forever.
      // Engines that can't count (total ≤ 0) therefore keep the old behaviour: load
      // the requested limit in full.
      const countKnown = windowTotal > 0
      // A probe that came back short has reached the end of the view: what it
      // holds is all there is, whatever the count says. An empty table reports a
      // total of 0, which reads as "cannot count" above, so it used to be asked
      // for the rest of its page - the same empty query a second time, on every
      // open and every return to its tab.
      const probeExhausted = wantsWindow && fetched.length < probeSize
      const viewCount = wantsWindow
        ? (probeExhausted
            ? fetched.length
            : countKnown ? Math.max(0, Math.min(effectivePageSize, windowTotal - viewBase)) : effectivePageSize)
        : fetched.length
      const bytesPerRow = wantsWindow ? measureRowBytes(fetched) : 0
      const probeRows = wantsWindow ? pickWindowRows(bytesPerRow) : WINDOW_ROWS_DEFAULT
      // The order every window will slice. Recomputed here because the primary key
      // may only just have arrived with this response.
      const pkNow = includeMeta ? (data.primaryKey ?? data.primary_key ?? []) : primaryKey
      const windowOrder = wantsWindow ? stableWindowOrder(rowSort, rowSortMore, pkNow) : null
      // No stable order (a table with no primary key) means no windowing: a single
      // query is internally consistent, many unordered ones are not. Such a table
      // loads whole, as it did before.
      const useWindow =
        wantsWindow && !!windowOrder && shouldWindow({ rowCount: viewCount, bytesPerRow, countKnown })
      // Probe rows belong in the sparse array only if they came from that same
      // order. Otherwise they're a different slice of the table, and keeping them
      // is exactly the "row 108 shows a different id each time" problem - so they
      // are dropped and window 0 is fetched properly.
      const probeUsable = !!probeOrder
      if (includeMeta && nextColumns.length) {
        lruSet(tableColumnsCache, `${ownerSchema}.${ownerTable}`, nextColumns)
        tableColumnsVersion++
      }

      // ── The owner moved to the background while this ran ────────────────────
      // Commit into its own tab state and leave the visible editor untouched.
      // (Before this branch existed, a 1M-row load landing after a tab switch
      // overwrote whatever table was now on screen.)
      if (!isActive()) {
        const meta = includeMeta
          ? {
              primaryKey: data.primaryKey ?? data.primary_key ?? [],
              foreignKeys: normalizeForeignKeys(data.foreignKeys ?? data.foreign_keys),
            }
          : {}
        // Keep the columns the tab already holds when the shape is unchanged -
        // they carry enum/nullable metadata a includeMeta:false fetch doesn't.
        const prevCols = /** @type {TableTabState | null} */ (tabs.find((t) => t.id === ownerTabId)?.state ?? null)?.columns ?? []
        const cols = nextColumns.length && !sameColumnShape(prevCols, nextColumns)
          ? nextColumns
          : (prevCols.length ? prevCols : nextColumns)
        if (useWindow) {
          // Finish the windowed load into the tab that started it: the sparse array
          // (raw, outside the reactive tree) plus the window bookkeeping. Switching
          // back then shows the rows immediately instead of re-running the fetch and
          // the count - which is the whole point of leaving a huge table loading.
          const arr = windowRows(viewCount)
          if (probeUsable) {
            for (let i = 0; i < fetched.length && i < viewCount; i++) arr[i] = fetched[i]
          }
          _liveRowsByTab.set(ownerTabId, arr)
          patchTableTab(ownerTabId ?? '', {
            columns: cols,
            ...meta,
            rows: [],
            windowedHead: true,
            // The probe covers only whole windows it filled completely; a partly
            // covered one is refetched so no row is left silently missing.
            windowedLoaded: probeUsable ? windowsFullyCovered(fetched.length, probeRows) : [],
            windowRows: probeRows,
            windowBase: viewBase,
            windowCount: viewCount,
            windowBytesPerRow: bytesPerRow,
            windowOrder,
            total: windowTotal,
            queryMs: ranMs,
            loadingRows: false,
            error: '',
          })
          return
        }
        let landed = fetched
        if (wantsWindow && viewCount > fetched.length) {
          const restData = await getTableRows(ownerSchema, ownerTable, Math.min(viewCount - fetched.length, MAX_PAGE_SIZE), viewBase + fetched.length, { ...ownerQuery, includeMeta: false, includeCount: false, fetchTag: fetchTagFor(ownerTabId, seq) })
          if (!live()) return
          landed = [...fetched, ...(restData.rows ?? [])]
        }
        _liveRowsByTab.set(ownerTabId, landed)
        patchTableTab(ownerTabId ?? '', {
          columns: cols,
          ...meta,
          rows: landed,
          windowedHead: false,
          windowedLoaded: [],
          total: wantsWindow ? windowTotal : Number(data.total ?? 0),
          queryMs: ranMs,
          loadingRows: false,
          error: '',
        })
        return
      }

      // Update column shape whenever it actually changes (e.g. a column was
      // added/dropped) even on a metadata-skipping fetch; otherwise keep the
      // richer existing columns (which carry enum/nullable info).
      if (nextColumns.length && !sameColumnShape(columns, nextColumns)) columns = nextColumns
      if (includeMeta) {
        primaryKey = data.primaryKey ?? data.primary_key ?? []
        foreignKeys = normalizeForeignKeys(data.foreignKeys ?? data.foreign_keys)
      }
      if (useWindow) {
        // Sparse windowed array: one slot per row of this view, holding only the
        // probe's rows so far. Window size came from measuring those rows.
        beginWindowing(viewBase, viewCount, probeRows, bytesPerRow, windowOrder)
        const arr = windowRows(viewCount)
        // Only rows that came from the view's own ordering may stay - see probeUsable.
        if (probeUsable) {
          for (let i = 0; i < fetched.length && i < viewCount; i++) arr[i] = fetched[i]
          for (const w of windowsFullyCovered(fetched.length, probeRows)) _windowLoaded.add(w)
        }
        rows = arr
        _infiniteRows = []
        total = windowTotal
        _totalSig = ownerSig
        rowsChanged()
        // Warm the windows the probe didn't cover, before the first scroll asks.
        // Only for a load that starts at the top: on a refresh that keeps the
        // scroll position the viewport is somewhere else entirely, and queuing
        // the head would put five windows the user cannot see in front of the
        // one they are looking at. The grid re-emits its visible range as soon
        // as the new array lands, which asks for the right ones.
        if (!keepScroll) {
          // A fresh view starts at the top. The last visible range belongs to
          // whatever was on screen before (another table, another sort), and
          // window 0's screenful-first check read it: rows 300-360 of the old
          // view looked missing, so the rows the probe had just painted were
          // fetched a second time ahead of the window.
          _visStart = 0
          _visEnd = 0
          const firstGap = _windowLoaded.size
          for (let w = firstGap; w <= firstGap + WINDOW_PREFETCH; w++) _windowQueue.push(w)
          pumpWindowQueue()
        }
        // The view's local copy, so a jump deep into it is a file read.
        if (isActive()) startMirror()
      } else if (wantsWindow) {
        // Past the limit bar but small and light after measuring - load the rest.
        resetWindowing()
        total = windowTotal
        _totalSig = ownerSig
        // Paint the probe NOW, before going back for the rest. The remainder is a
        // second round-trip over tens of thousands of rows, and holding `rows`
        // empty until it lands leaves the grid blank for all of it - with the
        // columns already drawn, which reads as "this table is empty" rather than
        // "this is still loading".
        rows = fetched
        _infiniteRows = fetched
        if (viewCount > fetched.length) {
          const restData = await getTableRows(ownerSchema, ownerTable, Math.min(viewCount - fetched.length, MAX_PAGE_SIZE), viewBase + fetched.length, { ...ownerQuery, includeMeta: false, includeCount: false, fetchTag: fetchTagFor(ownerTabId, seq) })
          if (!live()) return
          const all = [...fetched, ...(restData.rows ?? [])]
          // The tab may have gone to the background during this second trip -
          // then the rows belong to its own state, not to the visible grid.
          if (!isActive()) {
            _liveRowsByTab.set(ownerTabId, all)
            patchTableTab(ownerTabId ?? '', { columns: nextColumns, rows: all, total: windowTotal, queryMs: ranMs, loadingRows: false, error: '', windowedHead: false, windowedLoaded: [] })
            return
          }
          rows = all
          _infiniteRows = rows
        }
      } else {
        resetWindowing()
        rows = fetched
        _infiniteRows = fetched
        // total = -1 means "counting" (Postgres, non-blocking). Other engines
        // return a real total here; refreshRowCount() then no-ops for them.
        // When the count for this exact view is already known, keep it rather
        // than dropping back to the sentinel: without this, every page change
        // would blank the total and force the COUNT(*) the skip below exists to
        // avoid, and the footer would flicker through "counting" on each page.
        const incoming = Number(data.total ?? 0)
        // A recount of the same table under the same predicate (a refresh, or
        // coming back to a tab) shows the last number until the new one lands,
        // not "…": `total` and `_totalSig` here are this tab's, restored with it.
        const sameView = _countedView === viewKey || (total > 0 && _totalSig === ownerSig)
        total = incoming >= 0 ? incoming : (sameView ? total : incoming)
        _totalSig = ownerSig
      }
      queryMs = ranMs
      // Record this page's boundary key values so next/prev can build cursors.
      if (ksActive && _keyColIndex >= 0) {
        _pageFirstKey = rows.length ? rows[0]?.[_keyColIndex] : null
        _pageLastKey = rows.length ? rows[rows.length - 1]?.[_keyColIndex] : null
      }
      // Live refresh updates in place - only reset scroll for user-driven loads
      // (page/filter/sort/search), where jumping to the top is expected.
      if (!keepScroll) reloadToken++
      if (total >= 0) {
        const maxPage = Math.max(1, Math.ceil(total / effectivePageSize) || 1)
        if (page > maxPage) page = maxPage
      }
      // Fire-and-forget: fill the total in the background so the count never
      // delays the rows. Windowed loads already have a real total from the fetch.
      // A page change cannot change how many rows match the predicate, so the
      // count already on screen is the answer. Re-asking is a full COUNT(*) per
      // page: measured on the 1M-row `events` fixture with a `kind LIKE` filter
      // at 182ms cold / 32ms warm, against 0.79ms for the page of rows it
      // accompanies - and on a remote database it is another round trip on top.
      // The count is background work, so this never showed up as a blocked
      // paint, only as load the server was carrying for an answer we had.
      // `keepScroll` is the live refresh: rows may have changed underneath, so
      // that always recounts.
      // A page that came back short was counted by the backend from the page
      // itself, so there is nothing left to ask.
      if (Number(data.total ?? -1) >= 0) _countedView = viewKey
      else if (!windowed && (keepScroll || _countedView !== viewKey)) {
        void refreshRowCount(ownerTabId, seq, ownerSchema, ownerTable, ownerQuery, ownerSig, viewKey)
      }
      // Mirror the landed result into the owning tab so the spinner in the tab
      // strip stops and a later switch away/back doesn't refetch it.
      patchTableTab(ownerTabId ?? '', { loadingRows: false, error: '' })
      if (isActive()) sqlFilterError = ''
    } catch (e) {
      if (!live()) return
      const errStr = String(e)
      // Replaced on the server by a newer fetch of this tab: that one owns the
      // grid now. Never an error to show (matches SUPERSEDED_FETCH in query.rs).
      if (errStr.includes('Superseded by a newer load')) return
      if (isNetworkError(errStr)) { connectionLost = true; void silentReconnect() }
      // A typed SQL condition that the database rejects is a mistake in the
      // filter, not a broken table: keep the grid (and the filter bar, which
      // only renders while there are columns) and say so on the filter row.
      // Wiping columns here unmounted the bar - the editor with it - so the
      // condition could not even be cleared from the error screen.
      if (!isNetworkError(errStr) && activeFilters(rowFilters).some((f) => f.op === 'sql')) {
        patchTableTab(ownerTabId ?? '', { loadingRows: false })
        if (isActive()) sqlFilterError = errStr.replace(/^(Error:\s*)?(Failed to (count|load|fetch) rows:\s*)?(error returned from database:\s*)?/i, '')
        return
      }
      patchTableTab(ownerTabId ?? '', { loadingRows: false, error: errStr, columns: [], rows: [], total: 0 })
      if (isActive()) {
        error = errStr
        resetWindowing()
        columns = []
        primaryKey = []
        foreignKeys = []
        rows = []
        _infiniteRows = []
        total = 0
      }
      recordActivity({ type: 'row_fetch', title: `Failed to load ${ownerTable}`, schema: ownerSchema, table: ownerTable ?? undefined, success: false, error: errStr })
    } finally {
      // The newest load for a tab owns its loading flag - in the tab's own state
      // (which is what the tab strip draws) and, while that tab is on screen, in
      // the grid too. A superseded load clears neither: the load that replaced it
      // will, when it reaches this same block.
      if (seq === loadSeqOf(ownerTabId)) {
        patchTableTab(ownerTabId ?? '', { loadingRows: false })
        if (isActive()) loadingRows = false
      }
    }
  }

  /** A searched count slower than this offers a search index (Postgres). */
  const SLOW_SEARCH_MS = 1500
  /** Tables already offered one this session: asked once, not on every search. */
  const searchIndexOffered = new Set()

  /**
   * A search on this table was slow: offer trigram indexes on its text columns,
   * which turn the scan into an index lookup (1-2s to well under 0.1s on 5M
   * rows). Only when there is something to index and pg_trgm is available.
   * @param {string} schema @param {string} table
   */
  async function offerSearchIndex(schema, table) {
    if (dbType !== 'postgres' || $readOnlyMode) return
    const key = `${persistConnectionId}:${schema}.${table}`
    if (searchIndexOffered.has(key)) return
    searchIndexOffered.add(key)
    let st
    try { st = await searchIndexStatus(schema, table) } catch { return }
    const missing = st.textColumns.filter((c) => !st.indexed.includes(c))
    if (!st.trgmAvailable || missing.length === 0) return
    const cols = missing.length <= 3 ? missing.join(', ') : `${missing.slice(0, 3).join(', ')} and ${missing.length - 3} more`
    toast.info(`Searching ${table} is slow`, {
      description: `A search index on ${cols} makes it near-instant. It builds in the background and the table stays usable.`,
      duration: 15000,
      action: {
        label: 'Speed up',
        onClick: () => {
          toast.promise(createSearchIndex(schema, table), {
            loading: `Building the search index on ${table}…`,
            success: (made) => `Search index ready on ${table} (${made.length} column${made.length === 1 ? '' : 's'})`,
            error: (e) => String(/** @type {any} */ (e)?.message ?? e),
          })
        },
      },
    })
  }

  /**
   * Background row-count pass for the main grid. Runs after loadRows() has
   * already painted the rows, so COUNT(*) never blocks the initial view. The
   * per-tab load token drops results from a superseded load (fast tab/filter
   * switches). Returns -1 on non-Postgres engines / failure - in which case the
   * total set by loadRows() is kept untouched. Like the load itself, the count
   * belongs to the tab that asked for it: it lands in that tab's state and only
   * touches the visible total while that tab is still in front.
   * @param {string | null} tabId @param {number} seq @param {string} schema
   * @param {string} table
   * @param {{ search?: string, searchIsRegex?: boolean, searchCaseSensitive?: boolean, filters?: any[] }} query
   *   The SAME object the rows query used - a count taken under a different
   *   predicate is a total that disagrees with the page it labels.
   */
  async function refreshRowCount(tabId, seq, schema, table, query, sig = '', viewKey = '') {
    if (!table) return
    try {
      // One count per tab on the server: a newer one cancels this.
      const countStarted = performance.now()
      const n = await countTableRows(schema, table, { ...query, supersede: tabId ? `${tabId}:count` : undefined })
      if (seq !== loadSeqOf(tabId)) return
      if (typeof n === 'number' && n >= 0 && query?.search && !query.searchIsRegex && performance.now() - countStarted > SLOW_SEARCH_MS) {
        void offerSearchIndex(schema, table)
      }
      if (typeof n === 'number' && n >= 0) {
        patchTableTab(tabId ?? '', { total: n })
        if (tabId !== activeTabId) return
        total = n
        _totalSig = sig
        _countedView = viewKey
        const maxPage = Math.max(1, Math.ceil(total / effectivePageSize) || 1)
        if (page > maxPage) page = maxPage
      }
    } catch { /* count is best-effort - leave the current total as-is */ }
  }

  async function handleLoadMore() {
    if (windowed) return // windowed mode loads via handleVisibleRange, not append
    if (!infiniteScroll || !activeTable || loadingRows || loadingMore) return
    if (total >= 0 && _infiniteRows.length >= total) return
    if (_infiniteRows.length >= INFINITE_ROW_CAP) return
    loadingMore = true
    const ownerTabId = activeTabId
    const seq = loadSeqOf(ownerTabId)
    try {
      const offset = _infiniteRows.length
      const { sortColumn, sortDirection, sorts } = sortForApi(rowSort, rowSortMore)
      const data = await getTableRows(activeSchema, activeTable, effectivePageSize, offset, {
        ...apiSearch(rowSearch),
        sortColumn,
        sortDirection,
        sorts,
        filters: filtersForApi(rowFilters, columns),
        // The predicate hasn't changed since the first page, so neither has the
        // count. Asking again ran a COUNT(*) with every appended page - an
        // exact scan of the whole match on a filtered table.
        includeCount: false,
      })
      // A superseded load, or a tab switch, means these rows no longer belong to
      // what's on screen - appending them would splice one table into another.
      if (seq !== loadSeqOf(ownerTabId) || ownerTabId !== activeTabId) return
      const fetched = data.rows ?? []
      if (!fetched.length) return
      // Append in place - spreading the whole accumulated array on every page was
      // O(n) per load (O(n²) over a scroll session). Pages are page-size (small),
      // so push() is cheap; the slice() below gives `rows` (which is $state.raw)
      // a fresh raw identity so the grid's rows.length deriveds fire.
      for (let i = 0; i < fetched.length; i++) _infiniteRows.push(fetched[i])
      rows = _infiniteRows.slice()
      // -1 (not counted, above) keeps the total already on screen; engines
      // that always count still report theirs.
      const counted = Number(data.total ?? -1)
      if (counted >= 0) {
        total = counted
        _totalSig = rowPredicateSig
      }
    } catch (e) {
      error = String(e)
    } finally {
      loadingMore = false
    }
  }

  function toggleInfiniteScroll() {
    infiniteScroll = !infiniteScroll
    saveInfiniteScroll(infiniteScroll)
    if (infiniteScroll) {
      // reset to page 1 with current pageSize so infinite starts from the top
      page = 1; rawOffset = null
      void loadRows()
    } else {
      // switching off: go back to normal page view (already on page 1)
      void loadRows()
    }
  }

/**
   * Whether two column lists describe the same shape (name + type, in order).
   * Used to preserve the array reference across page fetches of the same table.
   * @param {any[]} a @param {any[]} b
   */
  function sameColumnShape(a, b) {
    if (a === b) return true
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (a[i]?.name !== b[i]?.name) return false
      if (columnType(a[i]) !== columnType(b[i])) return false
    }
    return true
  }

  /** @param {'csv' | 'json'} format */
  let exportingData = $state(false)

  /** Share the open table's rows, or its chart, as an encrypted link. @param {string} mode */
  function shareTableView(mode) {
    const visibleIdxs = columns.map((_, i) => i).filter((i) => !hiddenColumns.has(columns[i].name))
    const subset = selected.size > 0 && selected.size < rows.length
    const picked = windowed
      ? residentRows(rows, subset ? selected : null)
      : subset ? sortedIndices(selected).map((i) => rows[i]).filter(Boolean) : rows.filter(Boolean)
    const cols = visibleIdxs.map((i) => ({ name: columns[i].name, type: columns[i].dataType ?? columns[i].data_type }))
    const cells = picked.map((r) => visibleIdxs.map((i) => r[i]))
    const source = connection?.name ? `${connection.name} · ${activeSchema ? activeSchema + '.' : ''}${activeTable}` : String(activeTable ?? '')
    if (mode === 'chart' && chartPane?.shareSpec) {
      requestShare({ kind: 'chart', title: chartTitle(chartPane.shareSpec()), source, chart: chartPane.shareSpec(), columns: dataViewColumns.map((c) => ({ name: c.name, type: c.dataType ?? c.data_type })), rows: dataViewRows })
      return
    }
    if (mode === 'json') {
      // The JSON view's rows, one object per row, as the view shows them.
      requestShare({ kind: 'json', title: String(activeTable ?? 'Rows'), source, value: rowsToJsonValue(cols, cells) })
      return
    }
    requestShare({ kind: 'table', title: String(activeTable ?? 'Rows'), source, columns: cols, rows: cells, totalRows: Math.max(total || 0, cells.length) })
  }

  async function handleExport(format) {
    if (exportingData) return
    exportingData = true
    const table = activeTable
    const schema = activeSchema
    const tab = activeTabId
    const session = connection
    const seq = _windowSeq
    const visibleIdxs = columns.map((_, i) => i).filter((i) => !hiddenColumns.has(columns[i].name))
    const exportColumns = visibleIdxs.map((i) => columns[i])
    const project = visibleIdxs.length !== columns.length
    const filename = buildExportFilename(table, format)
    let exportRows = rows
    if (windowed || selected.size || total > rows.length) {
      const query = currentRowQuery(false)
      const fetchId = toast.info(selected.size ? 'Preparing selected rows…' : 'Fetching all rows for export…', { duration: 60 * 60 * 1000 })
      try {
        exportRows = await readExportRows({
          rows, selected, total, base: windowed ? _windowBase : currentOffset,
          bytesPerRow: _windowBytesPerRow,
          current: () => seq === _windowSeq && tab === activeTabId && session === connection && table === activeTable && schema === activeSchema,
          read: async (limit, offset) => (await getTableRows(schema, table, limit, offset, query)).rows ?? [],
        })
      } catch (e) {
        exportingData = false
        toast.error('Export failed', { description: errorText(e) })
        return
      } finally {
        toast.dismiss(fetchId)
      }
    }
    const exportCells = project ? exportRows.map((r) => visibleIdxs.map((i) => r[i])) : exportRows
    const n = exportRows.length
    // Small exports build instantly; only large ones need the async/progress path.
    const LARGE = 20000
    // A persistent toast that stays up for the whole build/save, dismissed on completion.
    const toastId = toast.info(`Exporting ${formatCompactCount(n)} rows…`, {
      description: `Preparing ${format.toUpperCase()}, please wait`,
      duration: 60 * 60 * 1000,
    })
    try {
      // Yield once so the toast paints before any heavy synchronous work.
      await new Promise((res) => setTimeout(res, 16))
      /** @type {string} */
      let content
      // Only CSV/JSON have chunked async builders; the other formats (added for
      // parity with the SQL console) build synchronously even for large sets.
      if (n > LARGE && (format === 'csv' || format === 'json')) {
        content = format === 'csv'
          ? await rowsToCsvAsync(exportColumns, exportCells)
          : await rowsToJsonAsync(exportColumns, exportCells)
      } else {
        // The other formats build in one go (Excel and Parquet as files). This
        // was outside an else, so a big CSV was built twice: once in chunks,
        // then thrown away and built again in one blocking pass.
        content = ''
      }
      const saved = content
        ? await saveExportFile(content, filename, format)
        : await exportRowsAs(format, exportColumns, exportCells, table || 'exported_table')
      toast.dismiss(toastId)
      if (saved) {
        toast.success(`Exported ${formatCompactCount(n)} rows`, { description: filename })
        recordActivity({ type: 'export', title: `Exported ${table} as ${format.toUpperCase()}`, schema, table: table ?? undefined, rowCount: n, success: true, detail: filename })
      }
    } catch (e) {
      toast.dismiss(toastId)
      toast.error('Export failed', { description: errorText(e) })
      recordActivity({ type: 'export', title: `Failed to export ${table} as ${format.toUpperCase()}`, schema, table: table ?? undefined, success: false, error: String(e) })
    } finally {
      exportingData = false
    }
  }

  /**
   * Execute SQL in the editor. With `overrideSql` (run-statement-at-cursor,
   * ⌘R), only that statement runs; otherwise the whole editor buffer runs.
   * @param {string} [overrideSql]
   */
  function runSql(overrideSql) {
    // The owning tab spins until the run settles, wherever the user has navigated
    // to in the meantime.
    return trackBusy(activeTabId, runSqlOnTab(overrideSql))
  }

  /** @param {string} [overrideSql] */
  /**
   * The view of a result streaming into the store for `tabId`. It paints only
   * while its tab is the one in front; in the background it just keeps count.
   * @param {string | null} tabId @param {string} id
   */
  function storedView(tabId, id) {
    const inFront = () => activeTabId === tabId && sqlViewOf(tabId) === view
    const view = new StoredResultView({
      id,
      onrows: (r) => { if (inFront()) sqlRows = r },
      onchange: () => { if (inFront()) sqlDataVersion++ },
      onstatus: (st) => { if (inFront()) sqlWindowStatus = st },
    })
    if (tabId) _sqlViewsByTab.set(tabId, view)
    return view
  }

  /** @param {string | null} tabId */
  function sqlViewOf(tabId) {
    return tabId ? _sqlViewsByTab.get(tabId) ?? null : null
  }

  /** Drop a SQL tab's result: its rows here and its file in the store. @param {string} tabId */
  function forgetSqlResult(tabId) {
    _sqlViewsByTab.get(tabId)?.dispose()
    _sqlViewsByTab.delete(tabId)
    _sqlRowsByTab.delete(tabId)
  }

  /**
   * Sort the active tab's stored result in the backend (typed by the column's
   * database type) and refetch what is on screen, or back to stream order.
   * @param {{ column: string, direction: 'asc' | 'desc' } | null} sort
   */
  async function sortStoredSqlResult(sort) {
    const view = sqlViewOf(activeTabId)
    if (!view) return
    const column = sort ? sqlColumns.findIndex((c) => (c.name ?? c) === sort.column) : -1
    sqlSorting = true
    try {
      await resultSort(view.id, column >= 0 ? column : null, sort?.direction === 'desc')
      view.reorder()
    } catch (e) {
      toast.error(String(e).replace(/^Error:\s*/, ''))
    } finally {
      sqlSorting = false
    }
  }

  /**
   * A single UPDATE / DELETE / INSERT keeps an undo copy for the Revert button
   * on its lens (sql-undo.js), on a transaction of its own. Null, or a
   * fallback, means it runs the ordinary way; a fallback's note says why it
   * has no copy.
   * @param {string} sql @param {string} queryId
   * @returns {Promise<import('$lib/sql-undo.js').UndoOutcome | null>}
   */
  async function captureWrite(sql, queryId) {
    if (!get(appSqlUndo)) return null
    const dialect = undoDialect(dbType)
    const plan = dialect ? parseWrite(sql) : null
    if (!dialect || !plan) return null
    const session = `undo-${queryId}`
    const out = await runWithUndo(plan, dialect, {
      inspect: (q) => inspectSql(q, queryId),
      begin: () => txBegin(session),
      exec: (q) => txExecuteQuiet(session, q),
      run: (q) => txExecuteQuiet(session, q),
      commit: () => txCommit(session),
      rollback: () => txRollback(session),
    })
    if ('undo' in out && out.undo) keepUndo({ ...out.undo, connection: connectionId })
    return out
  }

  /** The revert waiting on its confirm dialog. @type {import('$lib/sql-undo.js').UndoRecord | null} */
  let revertAsk = $state(null)
  /** @type {((ran: boolean) => void) | null} */
  let revertDone = null

  /**
   * Revert from a statement's lens: confirm, then run the undo copy's
   * statements in one transaction. Resolves whether it ran, so the lens can
   * drop its button.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async function revertSqlRun(id) {
    const u = getUndo(id)
    if (!u) {
      toast.error('Nothing to revert', { description: 'The copy of this run is gone. Stroke keeps the last 30, until it closes.' })
      return false
    }
    if (u.connection !== connectionId) {
      toast.error('Connect to the database this ran on to revert it.')
      return false
    }
    // A table about to be dropped says what it holds now, read as the dialog opens.
    let shown = u
    if (u.precheck) {
      try {
        const n = Number((await inspectSql(u.precheck.sql)).rows?.[0]?.[0] ?? 0)
        if (n > 0) shown = { ...u, warnings: [u.precheck.says.replace('{rows}', `${n.toLocaleString()} ${n === 1 ? 'row' : 'rows'}`), ...u.warnings] }
      } catch { /* gone already: the drop will say so */ }
    }
    revertDone?.(false)
    revertAsk = shown
    return new Promise((resolve) => { revertDone = resolve })
  }

  /** @param {boolean} ran */
  function settleRevert(ran) {
    revertAsk = null
    revertDone?.(ran)
    revertDone = null
  }

  async function confirmRevert() {
    const u = revertAsk
    if (!u) return
    const session = `revert-${u.id}`
    try {
      await txBegin(session)
      let affected = 0
      try {
        for (const stmt of u.statements) affected += Number((await txExecute(session, stmt))?.rowCount ?? 0)
        await txCommit(session)
      } catch (e) {
        await txRollback(session).catch(() => {})
        throw e
      }
      dropUndo(u.id)
      const sum = revertSummary(u, affected)
      if (sum.ok) toast.success(sum.title)
      else toast.warning(sum.title, { description: sum.description })
      // Every chunk names the same table: the first says what changed.
      void refreshAfterSql(sqlRunEffects(u.statements[0] ?? ''))
      settleRevert(true)
    } catch (e) {
      toast.error('Revert failed', { description: errorText(e).replace(/^Error:\s*/, '').replace(/^Query failed:\s*/, ''), code: true })
      settleRevert(false)
    }
  }

  async function runSqlOnTab(overrideSql) {
    const sqlRan = typeof overrideSql === 'string' && overrideSql.trim() ? overrideSql : sqlText
    if (!connection || !sqlRan.trim()) return
    // Run to the painted result, for the perf log (off unless profiling). Ends
    // when the result is applied (or the run fails), not after the history write
    // that follows it.
    const traceEnd = traceInteraction('run sql')
    let traced = false
    const traceDone = () => { if (!traced) { traced = true; traceEnd() } }
    if (tableReadonly && isWriteSql(sqlRan)) {
      sqlError = 'This connection is open in read-only mode, so write statements are blocked.'
      return
    }
    // The tab that owns this run. Everything below writes results back through
    // it, so leaving for another tab mid-query neither stops the spinner here
    // nor drops the answer into whatever tab is in front when it arrives.
    const runTabId = activeTabId
    const stillHere = () => activeTabId === runTabId
    // Cancel handle for this run, keyed to its tab: several tabs can be running
    // at once, and Stop has to reach the query belonging to the tab you're on.
    const queryId = `sql-${runTabId ?? 'none'}-${++_sqlRunSeq}`
    if (runTabId) _sqlQueryIdByTab.set(runTabId, queryId)
    sqlLoading = true
    sqlError = ''
    sqlMessage = ''
    sqlColumns = []
    sqlRows = []
    sqlMultiResults = []
    // The tab's last result goes, in the store too.
    if (runTabId) forgetSqlResult(runTabId)
    if (stillHere()) { sqlWindowed = false; sqlWindowStatus = null; sqlRunOutcomes = [] }
    // Mark the owning tab as running too, so its snapshot says so if the user
    // leaves before this finishes.
    patchSqlTab(runTabId, { sqlLoading: true, sqlError: '', sqlMessage: '', sqlColumns: [], sqlRows: [] })
    let ranMs = 0
    let ranTotalMs = 0
    let ranError = ''
    let ranRowCount = 0
    let changedSql = ''
    /** @type {import('$lib/sql-undo.js').UndoOutcome | null} */
    let captured = null
    try {
      // A tab with an open transaction runs on that transaction's connection,
      // so its statements stay invisible until the user commits. Everything
      // below is identical - only the executor differs.
      const txSession = runTabId ? sqlTxSessions.get(runTabId) : null
      let results
      if (txSession) {
        results = [await txExecute(txSession, sqlRan)]
        if (runTabId) {
          _txSqlByTab.set(runTabId, `${_txSqlByTab.get(runTabId) ?? ''}${sqlRan};\n`)
          setTxStatus(runTabId, await txStatus(txSession))
        }
      } else if ((captured = await captureWrite(sqlRan, queryId)) && 'result' in captured) {
        results = [captured.result]
        const undo = captured.undo
        if (stillHere()) {
          sqlRunOutcomes = [{
            sql: sqlRan, error: null, position: null,
            ms: captured.result.queryMs ?? null, rows: null, affected: captured.result.rowCount ?? null,
            undo: undo ? { id: undo.id, kind: undo.kind } : null, undoNote: captured.note,
          }]
        }
        changedSql = sqlRan
      } else {
        // Rows stream in (executeSqlStream), into the backend's result store
        // when that setting is on, otherwise into this window.
        /** @type {any[][] | null} */
        let streamed = null
        /** @type {any[]} */
        let streamedCols = []
        /** @type {StoredResultView | null} */
        let view = null
        let lastPaint = 0
        let paintedLen = 0
        results = await abandonable(queryId, executeSqlStream(sqlRan, queryId, (chunk) => {
          if (chunk.stored) {
            // Store mode: the first message paints, later ones move the count.
            if (chunk.columns) {
              view ??= storedView(runTabId, queryId)
              streamedCols = chunk.columns
              view.begin(chunk.rows, chunk.count)
              if (stillHere()) { sqlColumns = streamedCols; sqlWindowed = true }
              lastPaint = performance.now()
              return
            }
            if (!view) return
            const now = performance.now()
            if (chunk.done || now - lastPaint >= 500) { lastPaint = now; view.grow(chunk.count) }
            return
          }
          // Rows mode: every row comes here. The grid gets a new array (its
          // length is what the grid reads) only when the rows have doubled or
          // three seconds passed, so a 5M-row result is copied ~20 times in
          // all, not once a second.
          if (chunk.offset === 0 || !streamed) { streamed = []; paintedLen = 0 }
          if (chunk.columns) streamedCols = chunk.columns
          for (const row of chunk.rows) streamed.push(row)
          const now = performance.now()
          const due = paintedLen === 0 || streamed.length >= paintedLen * 2 || now - lastPaint >= 3000
          if (!stillHere() || !due) return
          lastPaint = now
          paintedLen = streamed.length
          sqlColumns = streamedCols
          sqlRows = streamed.slice()
        }, { keepInStore: get(appStreamResults) }))
        // Each statement's outcome, for the editor marks. A single failed
        // statement is the run failing; in a script the others still ran.
        if (stillHere()) {
          const note = captured && 'fallback' in captured ? captured.note : ''
          sqlRunOutcomes = results.map((r) => {
            // A streamed statement's columns arrive through the channel, not in
            // the reply: a SELECT read as a write said "6 affected".
            const returned = (Array.isArray(r.columns) && r.columns.length > 0)
              || (results.length === 1 && streamedCols.length > 0)
              || !isWriteSql(r.sql || sqlRan)
            // A schema change has no rows to count: "0 affected" after CREATE TABLE said nothing.
            const schema = /^\s*(create|alter|drop|comment|grant|revoke|truncate|vacuum|analyze|refresh|reindex|cluster)\b/i.test(stripSqlComments(r.sql || sqlRan))
            return {
              sql: r.sql ?? '', error: r.error ?? null, position: r.errorPosition ?? null,
              // Time and size, for the note the editor writes after the statement.
              // rowCount is the rows a query returned, or the rows a write changed.
              ms: r.queryMs ?? r.query_ms ?? null,
              rows: returned ? (r.rowCount ?? r.rows?.length ?? null) : null,
              affected: returned || schema ? null : (r.rowCount ?? null),
              undo: null, undoNote: results.length === 1 ? note : '',
            }
          })
        }
        if (results.length === 1 && results[0].error) throw new Error(results[0].error)
        // What ran, for catching the sidebar and open tables up afterwards. A
        // script reports each statement, and only the ones that succeeded count.
        changedSql = results.length > 1 && results.every((r) => typeof r.sql === 'string')
          ? results.filter((r) => !r.error).map((r) => r.sql).join(';\n')
          : sqlRan
        const last = results.at(-1)
        if (view && results.length === 1 && last && !last.rows?.length) {
          // Store mode: the rows stay in the store; the view is the result.
          view.grow(last.rowCount ?? view.count)
          results = [{ ...last, columns: streamedCols.length ? streamedCols : last.columns, rows: view.rows }]
        } else if (streamed && results.length === 1 && last && !last.rows?.length && streamed.length === last.rowCount) {
          // A streamed result's reply has no rows; they are all in `streamed`.
          results = [{ ...last, rows: streamed }]
        } else if (view && runTabId) {
          // The run answered in the reply after all (a script, another engine).
          forgetSqlResult(runTabId)
          view = null
        }
      }
      const data = results.length > 0 ? results[results.length - 1] : {}
      const cols = data.columns ?? []
      const rws = data.rows ?? []
      ranMs = data.query_ms ?? data.queryMs ?? 0
      // A script's time is every statement's, not the last one's.
      ranTotalMs = results.reduce((sum, r) => sum + Number(r?.query_ms ?? r?.queryMs ?? 0), 0) || ranMs
      ranRowCount = rws.length
      let msg = data.message ?? ''
      // The reply is camelCase (`SqlResult` in query.rs); `row_count` was never sent.
      const affected = data.rowCount ?? data.row_count
      // Writes only: a read the engine returned no shape for (InfluxDB with
      // nothing matched) said "0 rows affected", as if it had been an UPDATE.
      if (!msg && affected != null && cols.length === 0 && isWriteSql(data.sql || sqlRan)) {
        msg = `${formatCompactCount(affected)} ${affected === 1 ? 'row' : 'rows'} affected`
      }
      const stored = runTabId ? _sqlViewsByTab.has(runTabId) : false
      patchSqlTab(runTabId, { sqlColumns: cols, sqlRows: stored ? [] : rws, sqlQueryMs: ranMs, sqlMessage: msg, sqlError: '' })
      if (stillHere()) {
        sqlMultiResults = results.length > 1 ? results : []
        sqlColumns = cols
        sqlRows = rws
        sqlQueryMs = ranMs
        sqlMessage = msg
      }
      traceDone()
      if (changedSql) {
        // A write from the editor can touch any open table: no local copy of
        // one may outlive it.
        for (const id of [..._mirrors.keys()]) dropMirror(id)
        void refreshAfterSql(sqlRunEffects(changedSql))
      }
    } catch (e) {
      ranError = String(e)
      if (runTabId) forgetSqlResult(runTabId)
      patchSqlTab(runTabId, { sqlError: ranError })
      if (stillHere()) {
        sqlError = ranError
        sqlMultiResults = []
        sqlWindowed = false
        sqlRows = []
      }
      if (isNetworkError(ranError)) { connectionLost = true; void silentReconnect() }
    } finally {
      if (runTabId && _sqlQueryIdByTab.get(runTabId) === queryId) _sqlQueryIdByTab.delete(runTabId)
      patchSqlTab(runTabId, { sqlLoading: false })
      if (stillHere()) sqlLoading = false
      traceDone()
      recordActivity({ type: 'sql_exec', title: sqlRan.trim().slice(0, 80) + (sqlRan.trim().length > 80 ? '…' : ''), detail: sqlRan, durationMs: ranMs, rowCount: ranRowCount || undefined, success: !ranError, error: ranError || undefined })
      // A failed run goes into history too, marked with its error, so the
      // query you were fixing is still there to fix. A Stop is not a failure.
      if (persistConnectionId && !/Query cancelled/i.test(ranError)) {
        await recordQueryExecution(persistConnectionId, sqlRan, ranError
          ? { success: false, error: ranError.replace(/^Error:\s*/, '').slice(0, 2000), queryMs: ranTotalMs || ranMs }
          : { success: true, queryMs: ranTotalMs || ranMs })
        // Settings → Database → Auto-save executed queries. Only successful runs,
        // and deduplicated by SQL, so re-running the statement you're iterating on
        // doesn't push out the ones you saved deliberately.
        if (!ranError && get(appAutoSaveQueries)) {
          await saveQueryOnce(persistConnectionId, sqlRan).catch(() => {})
        }
        await refreshQueryStores()
      }
    }
  }

  async function onConnected(conn, savedId) {
    connectSettled = false
    traceMark('connected')
    const _ph0 = performance.now()
    /** Phase marks for the perf log (off unless profiling). @param {string} l */
    const phase = (l) => tracePoint(`connected ${l} +${Math.round(performance.now() - _ph0)}ms`)
    // A fresh pool is in front and unnamed: no routing until the switch that
    // opened it names it (handleSwitchDatabase), or a call meant for this
    // database could be sent to a kept one for the database just left.
    setConnRoute('')
    connectedSavedId = savedId ?? ''
    // Labels belong to the database they were read from.
    void import('$lib/plugins/extensions/fk-labels.js').then((m) => m.clearFkLabels())
    recordActivity({ type: 'connect', title: `Connected to ${conn.name ?? conn.database ?? conn.filePath ?? 'database'}`, success: true })
    setWasDisconnected(false)
    connection = conn
    savedConnections = loadSavedConnections()
    tableReadonly = savedConnections.find(c => c.id === savedId)?.readOnly ?? conn.readOnly ?? false
    // Persist last-used ID and bump timestamp
    if (savedId) {
      setLastConnectionId(savedId)
      savedConnections = upsertConnection({ ...conn, id: savedId, lastConnectedAt: Date.now() })
      // The workspace follows the database that is open. Connecting to one
      // filed elsewhere (a provider's database saved under "Work" while on
      // Personal) otherwise left the sidebar listing a workspace without it.
      const row = savedConnections.find((c) => c.id === savedId)
      if (row) {
        const ws = workspaceOf(row, get(workspaces))
        if (ws !== get(activeWorkspaceId)) setActiveWorkspace(ws)
      }
    }
    tableFilter = ''
    error = ''
    activeTable = null
    tables = []
    schemas = []
    // Land on the schema the user was on last time for this connection.
    // loadSchemas() falls back to public/first if it no longer exists.
    activeSchema = (savedId && getLastSchema(savedId)) || 'public'
    // Schema caches are keyed by "schema.table" only, so entries from the old
    // database would be served for same-named tables on the new one (and stay
    // resident forever). The ConnectionModal connect path lands here without
    // going through clearConnectionState, so reset them in both places.
    tableColumnsCache = new Map()
    resetIncomingFkCache()
    _catalog.clear()
    // The connection is live: render the shell NOW (setting `connection` above
    // dropped the reconnect overlay) with the welcome tab open and the sidebar
    // in its skeleton state, and let the catalog stream in below. This is what
    // makes reconnect feel instant - the overlay no longer waits on the
    // schema/table/row-count round trips.
    // Editor tabs: write what is pending, and restore when an editor opens.
    // Without the reset, reconnecting to the same database wrote its emptied
    // tab list over the kept one.
    flushSqlTabs()
    _sqlTabsRestoredFor = ''
    const tabsKey = sqlDraftKey
    holdOpenTabs(tabsKey)
    tabs = []
    // Tabs from last time are coming back once the catalog is in: the new-tab
    // page would render now only to be replaced by them (a flash, and its
    // mount was part of the connect's first render). Shown only when nothing
    // is coming back.
    restoringTabs = !!tabsKey && loadSettings().reopenTabs !== false && loadOpenTabs(tabsKey).length > 0
    if (restoringTabs) setTimeout(() => { restoringTabs = false }, 3000)
    // Labs: the tabs kept for the other open databases keep their rows and
    // results. Wiping them handed a resumed grid the proxied copy of its rows
    // (slow to scroll) and dropped every kept SQL result.
    forgetTabCaches(keptTabIds())
    _autoRefreshTick += 1
    _busyJobs.clear()
    _busyTick += 1
    // Redis has no relational catalog: skip schema/table loading entirely and
    // open the keyspace workspace instead of the welcome tab + tables sidebar.
    const fam = engineFamily(conn.type)
    const connIsDynamo = fam === 'dynamodb'
    const connIsDoc = fam === 'couchdb' || fam === 'cassandra' || fam === 'firestore' || fam === 'mongodb' || fam === 'elasticsearch' || fam === 'opensearch' || fam === 'neo4j' || fam === 'influxdb' || fam === 'convex'
    const connIsRedis = fam === 'redis'
    dynamoTable = ''
    if (connIsDoc) {
      openDocsTab('')
    } else if (connIsDynamo) {
      openDynamoTab()
    } else if (connIsRedis) {
      openRedisTab()
    } else {
      openWelcomeTab()
    }
    loadingTables = true
    // Query history + saved queries only depend on the connection id, not on the
    // catalog, so kick them off concurrently with the schema/table load instead
    // of waiting behind it. Errors are non-fatal (history is best-effort).
    const storesReady = refreshQueryStores().catch(() => {})
    if (!connIsRedis) {
      // Schema → tables is a genuine dependency (loadTables needs activeSchema), so
      // this pair stays serial. The retry loop only sleeps when the backend isn't
      // ready yet (schemas come back empty); the happy path succeeds on attempt 0.
      phase('setup')
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await new Promise(r => setTimeout(r, attempt * 700))
        try {
          await loadSchemas()
          phase('schemas')
        } catch (e) {
          // Schema list failed - surface it but keep going so loadTables() still
          // runs and clears the loading flag (sidebar must never hang forever).
          toast.error('Could not load schemas', { description: errorText(e) })
        }
        if (schemas.length > 0) break
      }
      await loadTables({ force: true })
      phase('tables')
      // Retry only when the fetch actually failed - an empty database is a valid
      // result and must not pay a 1 s penalty on every connect.
      if (tables.length === 0 && schemas.length > 0 && error) {
        await new Promise(r => setTimeout(r, 1000))
        await loadTables({ force: true })
      }
    } else {
      loadingTables = false
    }
    // MCP autostart is independent of the catalog - don't block first render on it.
    void (async () => {
      try {
        if (loadSettings().mcpAutoStart) {
          const s = await mcpStart()
          mcpRunning = s.running
        }
      } catch { /* ignore */ }
    })()
    await storesReady
    phase('stores')
    // Last time's tabs, now that the catalog says which tables still exist.
    try {
      await restoreOpenTabs(tabsKey)
    } finally {
      _openTabsReady.add(tabsKey)
      restoringTabs = false
      phase('tabs')
      void tick().then(() => requestAnimationFrame(() => {
        connectSettled = true
        phase('painted')
        // Which code this connect pulled in, and when (perf log only).
        try {
          for (const e of performance.getEntriesByType('resource')) {
            if (e.startTime < _ph0 - 50) continue
            tracePoint(`loaded ${e.name.split('/').pop()?.split('?')[0]} at +${Math.round(e.startTime - _ph0)}ms for ${Math.round(e.duration)}ms`)
          }
        } catch { /* no resource timing */ }
      }))
    }
  }

  onMount(() => installInputShortcuts())
  // Every MCP tool call lands in the Logs page (filter: MCP).
  onMount(() => { void listenMcpActivity() })
  // An agent's (or any MCP client's) statements change the database behind
  // the sidebar's back: a CREATE VIEW left the tree saying "Empty". Each
  // successful execute_sql goes through the same refresh the SQL editor runs
  // after its own statements, merged over a short burst. refresh_sidebar asks
  // for a full reload outright.
  onMount(() => {
    /** @type {(() => void)[]} */
    const offs = []
    /** @type {string[]} */
    let pending = []
    let timer = 0
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      offs.push(await listen('mcp-activity', (e) => {
        const a = /** @type {{ tool?: string, detail?: string, ok?: boolean }} */ (e.payload ?? {})
        if (a.tool !== 'execute_sql' || !a.ok || !a.detail || !connection) return
        pending.push(a.detail)
        clearTimeout(timer)
        timer = window.setTimeout(() => {
          const ran = pending.join(';\n')
          pending = []
          void refreshAfterSql(sqlRunEffects(ran))
          // Mongo, Redis, Elasticsearch...: their statements are not SQL, so the
          // effects above read nothing. Their pages reload, and the sidebar.
          if (isKeyValue(connection?.type)) {
            window.dispatchEvent(new CustomEvent('stroke:refresh-view'))
            void loadTables({ force: true, quiet: true })
          }
        }, 300)
      }))
      offs.push(await listen('mcp-refresh', () => { if (connection) void handleRefresh() }))
    }).catch(() => {})
    return () => { clearTimeout(timer); for (const off of offs) off() }
  })
  // open_in_stroke: an MCP client (or agent) shows the user a table or hands
  // them a query to review. Nothing is run.
  onMount(() => {
    /** @type {(() => void) | null} */
    let off = null
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen('mcp-open', (e) => {
        const o = /** @type {{ table?: string | null, schema?: string | null, query?: string | null }} */ (e.payload ?? {})
        if (!connection) return
        if (aiMode) exitAiMode()
        if (o.query) void openQueryInEditor(isDynamo ? formatApiCall(o.query) : o.query)
        else if (o.table) void openTableTab(o.schema || activeSchema, o.table)
      }).then((u) => { off = u }),
    ).catch(() => {})
    return () => off?.()
  })

  // Stroke Pair: phones reach the saved SQL connections through the relay.
  // Opening one runs the same switch as a click on it, PIN prompt included,
  // because the connect itself (keychain, tunnels, provider tokens) only runs
  // here. The phone waits on it and gets the toast's reason if it fails.
  onMount(() => {
    let gone = false
    void Promise.all([import('$lib/phone-access.svelte.js'), import('$lib/studio-share.js'), import('$lib/connection-provider.js')]).then(
      ([{ setPhoneHostDeps }, { makeRoutes }, { engineLabel: phoneLabel }]) => {
        if (gone) return
        /** @param {any} c */
        const describe = (c) => {
          const engine = studioEngineOf(c)
          return {
            engine,
            name: c.name || c.database || 'Database',
            database: c.database || c.databaseId || c.dataset || c.filePath?.split(/[\\/]/).pop() || c.name || '',
            host: c.host || c.account || c.projectId || (c.dsn ? `DSN ${c.dsn}` : '') || (engine === 'sqlite' ? 'local file' : ''),
          }
        }
        setPhoneHostDeps({
          connections: () =>
            savedConnections.filter((c) => c.id && studioEngineOf(c)).map((c) => ({ id: c.id, ...describe(c) })),
          activeId: () => (connection ? mcpActiveId : null),
          open: async (id) => {
            const conn = loadSavedConnections().find((c) => c.id === id)
            if (!conn) throw new Error("That connection isn't saved in Stroke any more.")
            if (switchingToId) throw new Error(`Stroke is still connecting to ${switchingTo || 'another database'}. Try again in a moment.`)
            lastConnectFailure = ''
            await handleSwitchDatabase(conn)
            if (!connection || mcpActiveId !== id) {
              throw new Error(lastConnectFailure || `Stroke didn't open ${conn.name || 'that database'}. Check Stroke on your computer: it may be locked.`)
            }
          },
          routesFor: (id) => {
            const c = savedConnections.find((x) => x.id === id)
            if (!c) throw new Error("That connection isn't saved in Stroke any more.")
            return makeRoutes({ ...describe(c), label: phoneLabel(engineId(c)), write: false, isLive: () => !!connection && mcpActiveId === id })
          },
        })
      },
    ).catch(() => {})
    return () => { gone = true }
  })

  // share_link: an agent asks for a link. The share dialog opens prefilled;
  // the person creates it (or closes the dialog) and the answer goes back.
  onMount(() => {
    /** @type {(() => void) | null} */
    let off = null
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen('mcp-share', async (e) => {
        const m = /** @type {{ id: number, kind: string, title: string, columns: string[], rows: unknown[][], sql?: string | null, code?: string | null, chart?: { type: string, x: string, y: string[], group?: string | null } | null }} */ (e.payload)
        const { invoke } = await import('@tauri-apps/api/core')
        const answer = (/** @type {string | null} */ url) => void invoke('mcp_share_result', { id: m.id, url }).catch(() => {})
        const columns = m.columns.map((name) => ({ name }))
        /** @type {import('$lib/share-flow.js').ShareSource | null} */
        const src =
          m.kind === 'chart' && m.chart ? { kind: 'chart', title: m.title, chart: m.chart, columns, rows: m.rows }
          : m.kind === 'result' ? { kind: 'result', title: m.title, columns, rows: m.rows, sql: m.sql ?? undefined }
          : m.kind === 'query' && m.sql ? { kind: 'query', title: m.title, sql: m.sql }
          : m.kind === 'diagram' && m.code ? { kind: 'mermaid', title: m.title, code: m.code }
          : null
        if (!src) { answer(null); return }
        requestShare(src, answer)
      }).then((u) => { off = u }),
    ).catch(() => {})
    return () => off?.()
  })

  // Warm the lazy page/panel chunks during browser idle time so the first
  // navigation to a tab is instant instead of paying a cold chunk fetch+parse.
  // We warm ONE per idle slot - never blocking interaction. Ordered by how
  // commonly each is opened; the editor-backed pages come first since they
  // dominate latency. If the user opens a page sooner, import() dedups to the
  // same promise and resolves immediately. Fire-and-forget; failures are harmless.
  //
  // Measured on a release build against the manifest's static import graph -
  // warming a chunk pulls its static imports, its own dynamic imports stay lazy.
  // The eager entry graph is 2.71MB/25 chunks; the full warm set adds 6.01MB/49.
  // Most of that was two entries: SqlConsole with Monaco (3.78MB, since replaced
  // by CodeMirror) and AiChat the markdown/highlight stack (1.57MB). The other 22
  // pages cost 0.66MB between them, 0.01-0.11MB each - so trimming that tail buys
  // nothing and only costs first-open latency, which is why it is all still here.
  //
  // What is worth skipping is whatever this engine cannot open at all. A warmed
  // chunk is never freed again (which already sits badly beside the idle-teardown
  // above), and on a Redis connection every relational page is unreachable UI -
  // the editors included, so most of the warm set was being pinned for tabs that
  // do not exist. Hence the gate per entry, and hence waiting for a connection:
  // before one exists the engine is unknown and no tab can be opened anyway.
  //
  // Keep these specifiers identical to the {#await import('./X.svelte')} blocks
  // below so Vite resolves them to the same chunk.
  $effect(() => {
    if (!connection || !connectSettled) return
    // [reachable on this engine, loader]. Gates mirror the tab affordances in
    // the empty-state grid and the palette; keep them in sync when a page moves.
    /** @type {Array<[boolean, () => Promise<unknown>]>} */
    const candidates = [
      [isRedis,          () => import('./RedisKeyspacePage.svelte')], // the only page Redis has
      [isDynamo,         () => import('./DynamoPage.svelte')],        // ...and DynamoDB
      [isDoc,            () => import('./DocBrowser.svelte')],        // ...and the document engines
      [!isKV,            () => import('./SqlConsole.svelte')],        // editor
      [true,             () => import('./AiSidebar.svelte')],         // marked + shiki
      [true,             () => import('./AiChat.svelte')],            // marked + shiki
      [!isKV,            () => import('./OrmRunner.svelte')],         // editor
      [!isKV,            () => import('./TableJsonView.svelte')],     // editor - data view mode
      [!isKV,            () => import('./TableTextView.svelte')],     // editor - data view mode
      [!isKV,            () => import('./ChartView.svelte')],         // data view mode
      [!isKV,            () => import('./SqlRevertDialog.svelte')],   // editor - undo a statement
      [!isKV,            () => import('./StructureView.svelte')],
      [hasSchemaExplorer, () => import('./SchemaPage.svelte')],
      [!isKV,            () => import('./ChartsPage.svelte')],        // echarts
      [!isKV,            () => import('./DashboardPage.svelte')],
      [hasSecurity,      () => import('./SecurityPage.svelte')],
      [!isKV,            () => import('./SearchPage.svelte')],
      [!isKV,            () => import('./InstanceInsightsPage.svelte')],
      [!isKV,            () => import('./ObjectsPage.svelte')],
      [!isKV,            () => import('./DiagramsPage.svelte')],      // echarts
      [!isKV,            () => import('./EntityRelationPage.svelte')],
      [!isKV,            () => import('./DataDiffPage.svelte')],      // editor
      [!isKV,            () => import('./NotebookEditor.svelte')],
      [!isKV,            () => import('./JsonViewerPage.svelte')],
      [!isKV,            () => import('./ExtensionsPage.svelte')],
      [!isKV,            () => import('./BackupPage.svelte')],
      [true,             () => import('./LogsPage.svelte')],
      [!isKV,            () => import('./SchemaTimelinePage.svelte')],
    ]
    const warmers = candidates.filter(([reachable]) => reachable).map(([, load]) => load)
    // whenIdle, not a bare setTimeout fallback: WKWebView has no
    // requestIdleCallback, and the old 200 ms timer parsed a chunk in the middle
    // of whatever click or scroll was happening.
    let i = 0
    let cancel = () => {}
    const pump = () => {
      if (i >= warmers.length) return
      warmers[i++]().catch(() => {})
      cancel = whenIdle(pump, { timeout: 3000 })
    }
    cancel = whenIdle(pump, { timeout: 3000 })
    return () => cancel()
  })

  onMount(async () => {
    performance.mark('stroke:shell')
    traceMark('shell mounted')
    // Resolve every saved host before the user can pick one. A cold DNS lookup
    // measured 4147ms here against 58ms warm, and the connect waits on it, so
    // this is the difference between a 4s connect and a 300ms one. Fire and
    // forget - nothing downstream waits on it.
    // Repeat on an interval, not just once: resolver cache entries expire, and a
    // cold lookup on this machine has been measured stalling the full 5s DNS
    // budget - for unrelated hosts at the same instant, so it is the resolver,
    // not the database. Re-resolving every 60s keeps the entry hot so the connect
    // lands on the ~260ms path instead of the ~6.9s one. Fire and forget.
    const warmHosts = () => {
      try {
        // A PostHog host is a base URL, not a hostname: resolve the name inside it.
        const hostname = (/** @type {string} */ h) => { try { return h.includes('://') ? new URL(h).hostname : h } catch { return '' } }
        // Only while Stroke is on screen (a hidden app has no connect to speed
        // up), and only the hosts you actually use: every saved host every
        // minute, forever, was a steady trickle of DNS for connections opened
        // once a month. The eight most recently connected cover the real ones.
        if (document.hidden) return
        const recent = loadSavedConnections()
          .slice()
          .sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0))
          .slice(0, 8)
        const hosts = [...new Set(recent.map((c) => hostname(c.host ?? '')).filter(Boolean))]
        if (hosts.length) void prewarmDns(hosts)
      } catch { /* best effort */ }
    }
    warmHosts()
    const dnsWarmTimer = setInterval(warmHosts, 60_000)
    onDestroy(() => clearInterval(dnsWarmTimer))

    // Seed the sample SQLite database once on first launch (any install, any user).
    // Uses a sentinel key so re-seeding is skipped if the user later deletes the connection.
    try {
      if (!localStorage.getItem(SAMPLE_SEEDED_KEY)) {
        const filePath = await initSampleDb()
        upsertConnection({ id: SAMPLE_DB_ID, type: 'sqlite', name: 'Sample Database', filePath })
        savedConnections = loadSavedConnections()
        localStorage.setItem(SAMPLE_SEEDED_KEY, '1')
      }
    } catch {
      // Non-critical - don't block app start if Tauri backend unavailable (browser dev)
    }

    // Every branch below reveals the page on its own first screen (onboarding,
    // the connection modal, the welcome screen), except the startup reconnect,
    // which holds the window back until the shell has its tables - see there.

    // First-time user - show onboarding instead of bare connection modal
    try {
      if (!localStorage.getItem(ONBOARDING_KEY)) {
        // Loaded before the reveal, so the first screen is the finished one.
        await lazyDialogs.onboarding().catch(() => {})
        showOnboarding = true
        booted = true
        revealApp()
        return
      }
    } catch {}

    await dropCopies({ files: true })
    whenIdle(() => void dropCopies(), { timeout: 5000 })

    const last = getLastConnection()
    /** The window is the connect page, loaded before it is shown. */
    const startOnConnectPage = async () => {
      await lazyDialogs.connection().catch(() => {})
      booted = true
      await tick()
      revealApp()
    }
    if (!last) return startOnConnectPage()

    // Disconnect is a decision, and it survives a restart. Coming back connected
    // to the database someone deliberately stepped away from - on a reload, or
    // the next morning - is the one outcome that command exists to prevent, so
    // this launch stays on the welcome screen. The connection is still saved and
    // still the highlighted one; reconnecting is a click.
    if (wasDisconnected()) return startOnConnectPage()

    // Respect the "auto reconnect on startup" setting - if disabled, go straight
    // to the connection modal instead of re-connecting silently.
    if (!loadSettings().autoReconnectOnStartup) return startOnConnectPage()

    const reconnecting = reconnectLast(last)
    booted = true
    await reconnecting
  })

  async function handleSchemaChange(schema) {
    if (!schema || schema === activeSchema) return
    if (connectionLost) await reconnectPool()
    activeSchema = schema
    setLastSchema(persistConnectionId, schema)
    page = 1
    tableFilter = ''
    // The open table stays on screen while the new schema's list loads, then
    // swaps in one step under the grid's held frame. Blanking it first showed
    // the "select a table" screen, then the old toolbar over an empty grid.
    await loadTables()
    if (activeTab?.kind === 'table' && tables.length) {
      activeTable = tables[0].name
      // The old table's search, filters and sort mean nothing on this one.
      rowSearch = ''
      rowFilters = []
      rowSort = null
      rowSortMore = []
      filterBarOpen = false
      columns = []
      rows = []
      total = -1
      saveActiveTabState()
      await loadRows()
    } else {
      activeTable = null
      columns = []
      rows = []
      if (activeTab?.kind === 'table') saveActiveTabState()
    }
  }

  async function handleTableSelect(name) {
    if (aiMode) exitAiMode()
    // NoSQL: the sidebar picks what the engine's own page shows.
    if (isDoc) {
      openDocsTab(docQualified && activeSchema ? `${activeSchema}.${name}` : name)
      return
    }
    if (isDynamo) {
      dynamoTable = name
      openDynamoTab()
      return
    }
    // Switching tables should transparently heal a dropped connection.
    const done = traceInteraction(`open table ${name}`)
    if (connectionLost) await reconnectPool()
    recordActivity({ type: 'table_open', title: `Opened ${name}`, schema: activeSchema, table: name, success: true })
    await openTableTab(activeSchema, name)
    done()
  }

  function enterAiMode() {
    if (!connection) return
    // AI in a tab: every way into AI mode (⌘I, the title bar, the
    // palette) opens the tab instead.
    if ($appAiInTab) { openSingletonTab({ find: findAiTab, create: createAiTab }); return }
    aiMode = true
    saveAiMode(true)
  }

  function exitAiMode() {
    aiMode = false
    saveAiMode(false)
  }

  /** @param {{ provider: string, dbRef: string, name: string }} args */
  async function switchProviderDb({ provider, dbRef, name }) {
    if (!connection) return
    try {
      // Building a Convex connection mints a deploy key. A deployment already
      // on file reconnects with the key it has instead of adding another.
      const known = provider === 'convex' ? loadSavedConnections().find((s) => s.provider === provider && s.providerRef === dbRef) : null
      if (known) {
        void handleSwitchDatabase({ ...(await withSecrets(known)), readOnly: connection.readOnly })
        return
      }
      const { providerBuildConnection } = await import('$lib/providers.js')
      const built = await providerBuildConnection(provider, dbRef)
      if (built.needs_password) {
        // Supabase needs a per-project password - can't switch silently, so
        // send the user to the connect dialog to finish it.
        toast.message(`${name} needs its database password, opening the connection dialog.`)
        showConnectionModal = true
        return
      }
      const { providerToSaved } = await import('$lib/providers.js')
      // Its own saved entry (matched by host/user/database), never the current
      // connection's id: spreading `connection` here used to overwrite the
      // database you switched away from, and forced libsql/redis/PostHog
      // providers into a postgres config that could never connect.
      void handleSwitchDatabase(providerToSaved({ ...built, providerRef: dbRef }, {
        provider,
        saved: loadSavedConnections(),
        readOnly: connection.readOnly,
        newId: newConnectionId,
      }))
    } catch (e) {
      toast.error('Could not switch database', { description: errorText(e) })
    }
  }

  /** @param {{ databaseId: string, name: string }} args */
  function switchD1Database({ databaseId, name }) {
    if (!connection) return
    void handleSwitchDatabase({ ...connection, databaseId, database: name, name })
  }

  /** @param {string} dbName */
  function switchToDb(dbName) {
    if (!connection) return
    void handleSwitchDatabase({ ...connection, database: dbName, name: `${connection.host ?? connection.name}/${dbName}` })
  }

  function requestDisconnect() {
    showDisconnectDialog = true
  }

  // ── Switch database (sidebar) ──────────────────────────────────────────────
  let showSwitchDbDialog = $state(false)
  /** @type {{ key: string, label: string, onServer?: boolean } | null} */
  let pendingDbSwitch = $state(null)

  /** Ask first: switching drops the pool, the catalog and every open tab. */
  function requestDatabaseSwitch(/** @type {{ key: string, label: string }} */ entry) {
    // Labs, several connections at once: nothing closes, so there is nothing to confirm.
    if (multiConnection()) return switchDatabaseNow(entry)
    pendingDbSwitch = entry
    showSwitchDbDialog = true
  }

  /** Double-click a database: switch straight there, no confirm step. The dialog
   *  exists because switching drops the open tabs, but once you have done it a
   *  few times the confirm is just a second click - so the second click IS the
   *  confirmation. Single click still asks. */
  function switchDatabaseNow(/** @type {{ key: string, label: string }} */ entry) {
    pendingDbSwitch = entry
    showSwitchDbDialog = false
    commitDatabaseSwitch()
  }

  /** Same three dispatch paths the status-bar switcher uses, by engine. */
  function commitDatabaseSwitch() {
    const entry = pendingDbSwitch
    pendingDbSwitch = null
    if (!entry || !connection) return
    if (connection.provider && engineFamily(connection.type) !== 'mysql' && !entry.onServer) return void switchProviderDb({ provider: connection.provider, dbRef: entry.key, name: entry.label })
    if (connection.type === 'd1') return void switchD1Database({ databaseId: entry.key, name: entry.label })
    switchToDb(entry.label)
  }

  // ── Manage databases (sidebar) ────────────────────────────────────────────
  // Create, rename, duplicate, drop, and the read-only info panel. Every
  // statement runs on the current pool, which is why none of them can target the
  // database this session is attached to - `dbActionBlocker` in database-admin.js
  // is what greys those items out, and the handlers below only ever see targets
  // that passed it.
  let showCreateDbDialog = $state(false)
  /** Bumped after any change, so the sidebar refetches its list. */
  let databasesRefreshKey = $state(0)
  /** @type {{ mode: 'rename' | 'duplicate', source: string, existing: string[] } | null} */
  let dbNameDialog = $state(null)
  let dbNameDialogOpen = $state(false)
  let dropDbName = $state('')
  let dropDbSessions = $state('')
  let showDropDbDialog = $state(false)
  let dbInfoName = $state('')
  let showDbInfoDialog = $state(false)
  let dbInfoLoading = $state(false)
  let dbInfoError = $state('')
  /** @type {import('$lib/database-admin.js').DbInfoRow[]} */
  let dbInfoRows = $state([])

  const dbAdmin = $derived(dbAdminKind(connection))

  /** @param {import('./CreateDatabaseDialog.svelte').CreateDbOptions} opts */
  async function createDatabase(opts) {
    const kind = dbAdmin ?? 'postgres'
    await executeDdl(createDatabaseSql(kind, opts))
    toast.success(`Database "${opts.name}" created`)
    databasesRefreshKey++
  }

  /** @param {{ mode: 'rename' | 'duplicate', name: string, existing: string[] }} args */
  function openDbNameDialog({ mode, name, existing }) {
    dbNameDialog = { mode, source: name, existing }
    dbNameDialogOpen = true
  }

  /** Shared by rename and duplicate - the dialog has already built the SQL.
   *  Throwing keeps the dialog open with the server's message.
   *  @param {{ sql: string, name: string }} args */
  async function runDbNameStatement({ sql, name }) {
    const mode = dbNameDialog?.mode
    const source = dbNameDialog?.source ?? ''
    if (mode === 'rename') {
      await executeDdl(sql)
      toast.success(`Renamed "${source}" to "${name}"`)
    } else {
      // A copy is one statement on Postgres only; the backend rebuilds it
      // elsewhere, so the dialog's SQL is a preview and this does the work.
      const done = await cloneDatabase(source, name)
      if (done.warnings.length) toast.warning(done.message, { description: `Not copied: ${done.warnings.join('; ')}` })
      else toast.success(done.message)
    }
    databasesRefreshKey++
  }

  /** Look up how many sessions are on a database, for the drop dialog's warning.
   *  Best effort: a failed count must not block the dialog. @param {string} name */
  async function countDbSessions(name) {
    const sql = dbAdmin ? sessionCountSql(dbAdmin, name) : ''
    if (!sql) return ''
    try {
      const r = await executeSql(sql)
      const n = Number(r?.rows?.[0]?.[0] ?? 0)
      return n > 0 ? String(n) : ''
    } catch {
      return ''
    }
  }

  /** @param {{ name: string }} args */
  async function requestDropDatabase({ name }) {
    dropDbName = name
    dropDbSessions = ''
    showDropDbDialog = true
    dropDbSessions = await countDbSessions(name)
  }

  /** @param {{ sql: string, force: boolean }} args */
  async function commitDropDatabase({ sql }) {
    const name = dropDbName
    try {
      await executeDdl(sql)
      toast.success(`Database "${name}" dropped`)
      databasesRefreshKey++
    } catch (e) {
      toast.error(`Could not drop "${name}"`, { description: errorText(e) })
    }
  }

  /** @param {{ name: string }} args */
  async function terminateDbSessions({ name }) {
    if (!dbAdmin) return
    try {
      const r = await executeSql(terminateSessionsSql(dbAdmin, name))
      const closed = r?.rows?.length ?? 0
      toast.success(closed === 0 ? `No other sessions on "${name}"` : `Closed ${closed} session(s) on "${name}"`)
    } catch (e) {
      toast.error(`Could not close sessions on "${name}"`, { description: errorText(e) })
    }
  }

  /** @param {{ name: string }} args */
  async function openDatabaseInfo({ name }) {
    if (!dbAdmin) return
    dbInfoName = name
    dbInfoRows = []
    dbInfoError = ''
    dbInfoLoading = true
    showDbInfoDialog = true
    try {
      const result = await executeSql(databaseInfoSql(dbAdmin, name))
      dbInfoRows = databaseInfoRows(dbAdmin, result)
    } catch (e) {
      dbInfoError = String(e)
    } finally {
      dbInfoLoading = false
    }
  }

  /** Reset all connection-scoped UI state to blank. */
  function clearConnectionState() {
    schemas = []
    tables = []
    indexes = []
    enums = []
    triggers = []
    sequences = []
    tableColumnsCache = new Map()
    resetIncomingFkCache()
    _catalog.clear()
    _sqlHintsLoadedFor = ''
    activeSchema = 'public'
    activeTable = null
    tableFilter = ''
    tableViewMode = 'data'
    structureColumns = []
    structureSearch = ''
    loadingStructure = false
    recentTabs = []
    resetTabs()
  }

  /** @param {{ forget?: boolean }} [opts] `forget` skips remembering the schema,
   *  for a connection that was just deleted. */
  async function handleDisconnect({ forget = false } = {}) {
    // Remember where the user was so reconnecting restores this schema.
    if (!forget && persistConnectionId && activeSchema) setLastSchema(persistConnectionId, activeSchema)
    recordActivity({ type: 'disconnect', title: `Disconnected from ${connection?.name ?? 'database'}`, success: true })
    // Labs, other databases still open: close this one and go to the one used
    // last, the way closing a window leaves the others up.
    const here = sessionKey(connection)
    sessionOrder = sessionOrder.filter((k) => k !== here)
    const next = [..._sessions].filter(([k]) => k !== here).at(-1)
    if (next && multiConnection()) {
      const left = connection?.name ?? connection?.database ?? 'database'
      setConnRoute('')
      try { await disconnectPostgres() } catch { /* ignore */ }
      if (await resumeKept(next[0], next[1], null)) {
        toast.success(`Disconnected from ${left}`, { description: `Now on ${next[1].label}.` })
        return
      }
    }
    setWasDisconnected(true)
    setConnRoute('')
    try { await disconnectPostgres() } catch { /* ignore */ }
    try { await mcpStop() } catch { /* ignore */ }
    mcpRunning = false
    connection = null
    clearConnectionState()
    showConnectionModal = true
  }

  /** Labs: close every open database at once (the dialog's Disconnect all). */
  /** Close every kept database; the one on screen stays. */
  async function closeKeptSessions() {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('close_parked', { key: null, connection: null })
    } catch { /* the pools close with the app anyway */ }
    _sessions.clear()
    sessionOrder = []
    sessionsTick++
  }

  async function handleDisconnectAll() {
    await closeKeptSessions()
    await handleDisconnect()
  }

  // Labs turned off in Settings: the other open databases close, so the tab
  // bar and the status bar go back to the one connection on screen.
  $effect(() => {
    const on = () => { void closeKeptSessions() }
    window.addEventListener('stroke:multi-connection-off', on)
    return () => window.removeEventListener('stroke:multi-connection-off', on)
  })

  /**
   * A saved connection was deleted (sidebar or connection modal). Deleting the
   * one that is open also ends its session: staying connected to a connection
   * that no longer exists left nothing to reconnect or switch back to.
   * @param {string} id
   */
  function handleConnectionRemoved(id) {
    savedConnections = loadSavedConnections()
    // Labs: its kept tabs go with it (its pools are closed by removeConnection).
    for (const key of [..._sessions.keys()]) if (key.startsWith(`${id}|`)) _sessions.delete(key)
    sessionsTick++
    if (connection && id && (id === persistConnectionId || id === connection.id)) {
      void handleDisconnect({ forget: true })
    }
  }

  /** @param {{ db_type: string, host: string, port: number, user: string, password: string, database: string, name: string }} info */
  /**
   * A container the Docker launcher started: save it and open it. The backend
   * returns the saved-connection shape for its engine (Postgres, MongoDB,
   * Redis, Oracle, ...).
   * @param {Record<string, any>} info
   */
  async function handleDockerConnect(info) {
    const conn = /** @type {import('$lib/stores/connections.js').SavedConnection} */ ({ id: crypto.randomUUID(), ...info })
    upsertConnection(conn)
    await disconnectPostgres().catch(() => {})
    connection = null
    clearConnectionState()
    beginConnectOverlay(conn.name ?? '')
    try {
      await connectByType(conn)
      await onConnected(conn, conn.id)
      showDockerModal = false
      // Connected from another window (Local servers) while the connection
      // screen was up: show the database, not the screen.
      showConnectionModal = false
    } catch (e) {
      error = String(e)
      showDockerModal = false
      showConnectionModal = true
    } finally {
      autoConnecting = false
    }
  }

  /**
   * A database file, in one step: a new SQLite file where you choose, or an
   * existing SQLite / DuckDB file. A file already saved as a connection opens
   * that connection; otherwise one is saved, named after the file. Creating a
   * new database used to take the connection form, its file picker and then
   * Connect.
   * @param {'new' | 'open'} how
   */
  async function handleFileDatabase(how) {
    /** @type {string | null} */
    let path = null
    try {
      const dlg = await import('@tauri-apps/plugin-dialog')
      const picked = how === 'new'
        ? await dlg.save({ title: 'New SQLite database', defaultPath: 'database.db', filters: [{ name: 'SQLite', extensions: ['db', 'sqlite', 'sqlite3'] }] })
        : await dlg.open({ title: 'Open a database file', multiple: false, filters: [{ name: 'Database files', extensions: ['db', 'sqlite', 'sqlite3', 'db3', 'duckdb', 'ddb'] }] })
      path = typeof picked === 'string' && picked ? picked : null
    } catch { /* outside Tauri */ }
    if (!path) return
    // The other Stroke (Nightly) may have saved this file a moment ago.
    if (await refreshConnectionsFromDisk()) savedConnections = loadSavedConnections()
    const type = /\.(duckdb|ddb)$/i.test(path) ? 'duckdb' : 'sqlite'
    const saved = loadSavedConnections().find((c) => c.type === type && c.filePath === path)
    const name = (path.split(/[\\/]/).pop() ?? path).replace(/\.(db|sqlite3?|db3|duckdb|ddb)$/i, '') || 'database'
    const conn = saved ?? /** @type {import('$lib/stores/connections.js').SavedConnection} */ ({ id: crypto.randomUUID(), type, name, filePath: path })
    if (!saved) upsertConnection(conn)
    savedConnections = loadSavedConnections()
    await disconnectPostgres().catch(() => {})
    connection = null
    clearConnectionState()
    beginConnectOverlay(conn.name ?? name)
    try {
      await connectByType(conn)
      await onConnected(conn, conn.id)
      showConnectionModal = false
    } catch (e) {
      error = String(e)
      showConnectionModal = true
    } finally {
      autoConnecting = false
    }
  }

  async function handleSampleConnect() {
    await disconnectPostgres().catch(() => {})
    connection = null
    clearConnectionState()
    beginConnectOverlay('Sample Database')
    try {
      const filePath = await initSampleDb()
      const sample = /** @type {import('$lib/stores/connections.js').SavedConnection} */ ({
        id: SAMPLE_DB_ID, type: 'sqlite', name: 'Sample Database', filePath,
      })
      // Clicking Sample Database is an explicit re-add, so it may bring back a
      // sample connection the user deleted earlier.
      upsertConnection(sample, { revive: true })
      savedConnections = loadSavedConnections()
      localStorage.setItem(SAMPLE_SEEDED_KEY, '1')
      await connectSqlite(sample)
      await onConnected(sample, sample.id)
    } catch (e) {
      error = String(e)
      showConnectionModal = true
    } finally {
      autoConnecting = false
    }
  }

  /**
   * Re-establish the backend pool for a saved connection, dispatched by engine.
   * Shared by the explicit switch flow and the silent auto-reconnect path.
   * @param {import('$lib/stores/connections.js').SavedConnection} conn
   */
  async function connectByType(conn) {
    // Read from the list before the keychain answered, it has no password.
    conn = await withSecrets(conn)
    // Which engines get used, never which servers. The event name is the whole
    // payload - there is no field here that could carry a host or a database.
    if (conn.type === 'sqlite') await connectSqlite(conn)
    else if (conn.type === 'd1') await connectD1(conn)
    else if (conn.type === 'libsql') await connectLibSql(conn)
    else if (conn.type === 'mysql' || conn.type === 'mariadb') await connectMysql(conn)
    else if (conn.type === 'clickhouse') await connectClickhouse(conn)
    else if (conn.type === 'posthog') await connectPosthog(conn)
    else if (conn.type === 'duckdb') await connectDuckdb(conn)
    else if (conn.type === 'mssql') await connectMssql(conn)
    else if (conn.type === 'oracle') await connectOracle(conn)
    else if (engineFamily(conn.type) === 'redis') await connectRedis(conn)
    else if (conn.type === 'dynamodb') await connectDynamo(conn)
    else if (conn.type === 'couchdb') await connectCouch(conn)
    else if (conn.type === 'elasticsearch' || conn.type === 'opensearch') await connectElastic(conn)
    else if (conn.type === 'cassandra') await connectCassandra(conn)
    else if (conn.type === 'neo4j') await connectNeo4j(conn)
    else if (conn.type === 'influxdb') await connectInflux(conn)
    else if (conn.type === 'firestore') await connectFirestore(conn)
    else if (conn.type === 'convex') await connectConvex(conn)
    else if (conn.type === 'spanner') await connectSpanner(conn)
    else if (conn.type === 'bigquery') await connectBigquery(conn)
    else if (conn.type === 'odbc') await connectOdbc(conn)
    else if (conn.type === 'snowflake') await connectSnowflake(conn)
    else if (conn.type === 'mongodb') await connectMongo(conn)
    else await connectPostgres(conn)
  }

  // ── Labs: several connections at once ───────────────────────────────────
  // A switch sets the open pool aside (Rust keeps it, see db/parked.rs) and
  // keeps this page's tabs for it here; switching back resumes the pool with
  // no connect round trip and puts the tabs back. Table tabs come back without
  // their rows (marked evicted) and refetch when shown, so a kept session
  // costs a tab list, not its data. SSH-tunnelled connections share one
  // tunnel slot, so they still connect each time.
  /**
   * @typedef {{ conn: any, label: string, tabs: StudioTab[], activeTabId: string | null,
   *   activeSchema: string, activeTable: string | null, schemas: string[], tables: any[] }} KeptSession
   */
  /** @type {Map<string, KeptSession>} */
  const _sessions = new Map()
  /** Bumped on every change to _sessions, so the tab bar re-reads it. */
  let sessionsTick = $state(0)
  /** Labs: the database being opened while the one on screen stays up ('' when none). */
  let switchingTo = $state('')
  /** The saved connection being opened, for the sidebar row's spinner. */
  let switchingToId = $state('')
  /** Databases in the order they were first opened: the tab bar groups by it, so tabs don't jump around on a switch. */
  let sessionOrder = $state(/** @type {string[]} */ ([]))
  const multiConnection = () => loadSettings().multiConnection === true
  /** One key per database, not per saved connection: a server holds several. @param {any} c */
  const sessionKey = (c) => (c ? [c.id ?? '', c.type, c.databaseId ?? c.database ?? c.filePath ?? ''].join('|') : '')
  /** @param {any} c */
  const keepable = (c) => !!c && !c.ssh?.host
  /** A database's short name for its tabs. @param {any} c */
  const sessionLabel = (c) => String(c?.database || c?.name || c?.filePath?.split(/[\\/]/).pop() || c?.host || 'database')
  /** @param {string} key */
  function noteSession(key) {
    if (key && !sessionOrder.includes(key)) sessionOrder = [...sessionOrder, key]
  }

  /** Every tab id kept for another open database. */
  function keptTabIds() {
    /** @type {Set<string>} */
    const ids = new Set()
    for (const s of _sessions.values()) for (const t of s.tabs) ids.add(t.id)
    return ids
  }

  /** Drop the per-tab row and result caches, except for the tabs in `keep`. @param {Set<string>} keep */
  function forgetTabCaches(keep) {
    /** @param {Map<string, any> | Set<string>} m */
    const prune = (m) => { for (const id of [...m.keys()]) if (!keep.has(id)) m.delete(id) }
    prune(_liveRowsByTab)
    _tabRowsMru = _tabRowsMru.filter((id) => keep.has(id))
    prune(_loadSeqByTab)
    prune(fetchingTabIds)
    prune(_sqlQueryIdByTab)
    for (const id of [..._sqlViewsByTab.keys()]) if (!keep.has(id)) forgetSqlResult(id)
    prune(_sqlRowsByTab)
    prune(_autoRefreshByTab)
    for (const id of [..._mirrors.keys()]) if (!keep.has(id)) dropMirror(id)
  }

  /** Put the open connection's tabs (and its sidebar) aside under its key. */
  function keepSession() {
    if (!connection) return
    saveActiveTabState()
    flushSqlTabs()
    const key = sessionKey(connection)
    noteSession(key)
    // Newest last, so the cap drops the one used longest ago (as db/parked.rs does).
    _sessions.delete(key)
    _sessions.set(key, {
      conn: connection,
      label: sessionLabel(connection),
      // The tab on screen keeps its rows, so coming back to it is instant;
      // the others refetch when shown, so a kept database costs little.
      tabs: tabs.map((t) => {
        if (!(t.kind === 'table' && t.state && t.id !== activeTabId)) return t
        _liveRowsByTab.delete(t.id)
        return { ...t, state: { ...t.state, rows: [], selected: new Set(), windowedHead: false, windowedLoaded: [], windowCount: 0, loadingRows: false, evicted: true } }
      }),
      activeTabId,
      activeSchema,
      activeTable,
      schemas,
      tables,
    })
    while (_sessions.size > 8) {
      const old = /** @type {string} */ (_sessions.keys().next().value)
      _sessions.delete(old)
      sessionOrder = sessionOrder.filter((k) => k !== old)
    }
    sessionsTick++
  }

  /** Bring a kept session's tabs back over the fresh connection's default tab. @param {any} conn */
  async function restoreSession(conn) {
    const key = sessionKey(conn)
    const s = _sessions.get(key)
    if (!s || !s.tabs.length) return
    _sessions.delete(key)
    sessionsTick++
    tabs = s.tabs
    // Its editor tabs are already here: don't add the stored copies again.
    if (tabs.some((t) => t.kind === 'sql')) _sqlTabsRestoredFor = sqlDraftKey
    if (s.activeSchema && s.activeSchema !== activeSchema && schemas.includes(s.activeSchema)) {
      activeSchema = s.activeSchema
      await loadTables()
    }
    const front = tabs.find((t) => t.id === s.activeTabId) ?? tabs[0]
    activeTabId = front.id
    await applyTabToEditor(front)
  }

  /**
   * Switch to a kept database in place: its pool is already open (resumed in
   * Rust), so nothing is torn down and nothing reconnects. The connection,
   * sidebar and tabs are swapped in one go and refreshed quietly behind, so
   * the switch shows no welcome screen, no empty sidebar and no spinner.
   * @param {any} conn @param {KeptSession} s @param {string | null} [focusTab]
   */
  async function resumeSession(conn, s, focusTab = null) {
    connectedSavedId = conn.id ?? ''
    connection = conn
    savedConnections = loadSavedConnections()
    tableReadonly = savedConnections.find((c) => c.id === conn.id)?.readOnly ?? conn.readOnly ?? false
    if (conn.id) setLastConnectionId(conn.id)
    error = ''
    connectionLost = false
    tableColumnsCache = new Map()
    resetIncomingFkCache()
    _catalog.clear()
    _sqlHintsLoadedFor = ''
    indexes = []
    enums = []
    triggers = []
    sequences = []
    tableFilter = ''
    structureColumns = []
    structureSearch = ''
    schemas = s.schemas
    activeSchema = s.activeSchema
    tables = s.tables
    activeTable = s.activeTable
    // The list on screen is this database's: a refresh keeps it up (no dots).
    _tablesKey = catalogKey(persistConnectionId, 'tables', activeSchema)
    loadingTables = false
    tabs = s.tabs
    if (tabs.some((t) => t.kind === 'sql')) _sqlTabsRestoredFor = sqlDraftKey
    const front = tabs.find((t) => t.id === focusTab) ?? tabs.find((t) => t.id === s.activeTabId) ?? tabs[0]
    activeTabId = front?.id ?? null
    if (front) await applyTabToEditor(front)
    void refreshQueryStores().catch(() => {})
    // Catch up quietly: the kept lists can be a little behind.
    void (async () => {
      const at = persistConnectionId
      try { await loadSchemas() } catch { /* the table list still refreshes */ }
      if (!connectionMoved(at)) await loadTables({ force: true, quiet: true })
    })()
  }

  /** The kept session holding a tab, if any. @param {string} id */
  function sessionOfTab(id) {
    for (const [key, s] of _sessions) if (s.tabs.some((t) => t.id === id)) return { key, s }
    return null
  }

  /** A tab of another open database: switch to that database, on that tab. @param {string} id */
  async function activateForeignTab(id) {
    const hit = sessionOfTab(id)
    if (!hit) return
    // The clicked tab lights up now, not when its database is in front.
    pressedTab = id
    try { await handleSwitchDatabase(hit.s.conn, { focusTab: id }) } finally { pressedTab = '' }
  }
  /** Labs: a tab of another database that was clicked and is being brought forward. */
  let pressedTab = $state('')

  /** Close a tab of another open database without switching to it. @param {string} id */
  function closeForeignTab(id) {
    const hit = sessionOfTab(id)
    if (!hit) return
    const left = hit.s.tabs.filter((t) => t.id !== id)
    if (left.length) _sessions.set(hit.key, { ...hit.s, tabs: left, activeTabId: hit.s.activeTabId === id ? left[0].id : hit.s.activeTabId })
    else _sessions.set(hit.key, { ...hit.s, tabs: [] })
    sessionsTick++
  }

  /**
   * Labs: one tab bar for every open database. This database's tabs and the
   * kept ones, in the order the databases were opened, so no tab moves on a
   * switch. They look like any other tab: which database one belongs to is in
   * its tooltip and in the status bar (openDatabases).
   */
  /**
   * An open database's name where several are open (tab tooltips, status bar):
   * its connection's own name, since "postgres" next to "Redis local" said
   * nothing and Spanner and BigQuery both called theirs "shop". The database
   * joins it only when one connection has several open.
   * @param {any} c @param {any[]} conns
   */
  function openLabel(c, conns) {
    if (!c?.name) return sessionLabel(c)
    const several = conns.filter((o) => o?.id && o.id === c.id).length > 1
    return several ? `${c.name} · ${sessionLabel(c)}` : String(c.name)
  }

  const barTabs = $derived.by(() => {
    void sessionsTick
    const own = $appAiInTab ? tabs : tabs.filter((t) => t.kind !== 'ai')
    if (!connection || _sessions.size === 0) return own
    const here = sessionKey(connection)
    const kept = [..._sessions].filter(([k, s]) => k !== here && s.tabs.some((t) => t.kind !== 'welcome'))
    if (!kept.length) return own
    const conns = [connection, ...kept.map(([, s]) => s.conn)]
    const label = openLabel(connection, conns)
    const order = sessionOrder.includes(here) ? sessionOrder : [...sessionOrder, here]
    /** @type {any[]} */
    const out = []
    for (const k of order) {
      const s = _sessions.get(k)
      const group = k === here
        ? own.map((t) => ({ ...t, connLabel: label }))
        : (s?.tabs ?? []).filter((t) => t.kind !== 'welcome' && ($appAiInTab || t.kind !== 'ai')).map((t) => ({ ...t, connLabel: openLabel(s?.conn, conns), foreign: true }))
      out.push(...group)
    }
    return out
  })

  /** Labs: the databases open now, in tab-bar order, for the status bar. */
  const openDatabases = $derived.by(() => {
    void sessionsTick
    if (!connection || _sessions.size === 0) return []
    const here = sessionKey(connection)
    const order = sessionOrder.includes(here) ? sessionOrder : [...sessionOrder, here]
    /** @type {{ key: string, conn: any, current: boolean }[]} */
    const open = []
    for (const k of order) {
      if (k === here) open.push({ key: k, conn: connection, current: true })
      else if (_sessions.has(k)) open.push({ key: k, conn: /** @type {KeptSession} */ (_sessions.get(k)).conn, current: false })
    }
    if (open.length < 2) return []
    const conns = open.map((o) => o.conn)
    return open.map(({ key, conn, current }) => ({ key, current, label: openLabel(conn, conns), engine: engineId(conn) }))
  })

  /**
   * Labs, tree sidebar: the other open databases with the table list they
   * had, so their branches can stay open beside this one's.
   */
  const keptTrees = $derived.by(() => {
    void sessionsTick
    if (!connection || _sessions.size === 0) return []
    const here = sessionKey(connection)
    return [..._sessions]
      .filter(([k]) => k !== here)
      .map(([key, s]) => ({ key, conn: s.conn, schema: s.activeSchema ?? '', tables: s.tables ?? [] }))
  })

  /**
   * A table under another open database in the tree: bring that database
   * forward, on that table (its tab when one is open, a new one otherwise).
   * @param {string} key @param {string} schema @param {string} name
   */
  async function openKeptTable(key, schema, name) {
    const s = _sessions.get(key)
    if (!s) return
    const tab = findTableTab(s.tabs, schema, name)
    await handleSwitchDatabase(s.conn, { focusTab: tab?.id ?? null })
    if (!tab && connection && sessionKey(connection) === key) await openTableTab(schema, name)
  }

  /** Status bar: bring an open database to the front. @param {string} key */
  function openKeptDatabase(key) {
    const s = _sessions.get(key)
    if (s) void handleSwitchDatabase(s.conn)
  }

  /** Why the last switch failed, as its toast said it; Stroke Pair relays it to the phone. */
  let lastConnectFailure = ''

  /**
   * @param {import('$lib/stores/connections.js').SavedConnection} conn
   * @param {{ focusTab?: string | null }} [opts] Labs: the tab to land on
   */
  async function handleSwitchDatabase(conn, opts = {}) {
    // One connect at a time; say so, rather than ignore the click while a slow
    // one (an unreachable host takes ~30 s to give up) is still going. The id
    // also puts a spinner on that connection's row in the sidebar.
    if (switchingToId) {
      toast.message(`Still connecting to ${switchingTo || 'the last database'}`, { key: 'still-connecting' })
      return
    }
    switchingToId = conn?.id ?? '-'
    try { await _switchDatabase(conn, opts) } finally { switchingToId = '' }
  }

  /**
   * @param {import('$lib/stores/connections.js').SavedConnection} conn
   * @param {{ focusTab?: string | null }} [opts] Labs: the tab to land on
   */
  async function _switchDatabase(conn, opts = {}) {
    // Click to connected, for the perf log (off unless profiling).
    const traceConnect = traceInteraction(`connect ${conn?.type ?? ''}`)
    // A deliberate switch is the other half of "PIN to open or reconnect".
    // Resolves true immediately unless a PIN is set with the connect prompt on.
    if (!(await requireUnlock('Unlock to connect to a database'))) return
    if (switchingTo) return
    // Disconnect current before connecting to the new one to avoid the race
    // where set_conn(None) could fire after connect_* sets the new connection.
    const previous = connection
    const multi = multiConnection()
    /** Labs: the database left stays open and on screen until the new one is ready. */
    let kept = ''
    if (multi && keepable(previous)) {
      if (previous && sessionKey(previous) === sessionKey(conn)) {
        // Already here: just the tab.
        if (opts.focusTab) void activateTab(opts.focusTab)
        return
      }
      kept = sessionKey(previous)
      keepSession()
      await liveStop().catch(() => {})
      const { invoke } = await import('@tauri-apps/api/core')
      const parked = await invoke('park_connection', { key: kept }).then(() => true).catch(() => false)
      if (!parked) {
        kept = ''
        await disconnectPostgres().catch(() => {})
      } else {
        // What is on screen keeps working while the next database opens: its
        // calls name its pool, which now waits in the parked list.
        setConnRoute(kept)
      }
      // A database kept open comes back in place: no teardown, no overlay,
      // no welcome screen in between (that was the flicker).
      const key = sessionKey(conn)
      const session = keepable(conn) ? _sessions.get(key) : undefined
      if (session && (await resumeKept(key, session, opts.focusTab ?? null))) return
    } else {
      await disconnectPostgres().catch(() => {})
    }
    // Labs: a kept pool for this database comes back at once, no overlay.
    let resumed = false
    if (multi && keepable(conn)) {
      const { invoke } = await import('@tauri-apps/api/core')
      resumed = await invoke('resume_connection', { key: sessionKey(conn) }).then(Boolean).catch(() => false)
    }
    if (kept) {
      // The page stays as it is; the status bar says what is opening.
      switchingTo = conn.name ?? conn.database ?? conn.host ?? ''
    } else {
      connection = null
      clearConnectionState()
      if (!resumed) beginConnectOverlay(conn.name ?? conn.database ?? conn.host ?? '')
    }
    try {
      if (!resumed) conn = await connectWithRecovery(conn)
      if (kept) clearConnectionState()
      switchingTo = ''
      await onConnected(conn, conn.id)
      if (multi && keepable(conn)) {
        // Name the new front pool, so calls routed to it (and to the kept
        // ones) find the right database.
        const key = sessionKey(conn)
        noteSession(key)
        setConnRoute(key)
        void import('@tauri-apps/api/core').then(({ invoke }) => invoke('set_active_conn_key', { key })).catch(() => {})
      } else setConnRoute('')
      if (multi) await restoreSession(conn)
      if (opts.focusTab && tabs.some((t) => t.id === opts.focusTab)) void activateTab(opts.focusTab)
      // The switch landed, so the sidebar goes back to the tables of the
      // database you are now in. Every route into a switch - the Databases tab,
      // the status bar, the command palette, a context menu, another saved
      // connection - comes through here, so this is the one place that has to
      // say it. The list left on screen belongs to a database nobody is looking
      // at any more, and the Databases tab is a switcher, not a destination.
      sidebarShowTables()
      traceConnect()
    } catch (e) {
      switchingTo = ''
      // Say why, then put the user back where they were instead of leaving
      // them disconnected behind a dialog with no message in it.
      // The fix is nearly always in the connection's settings (host, port, a
      // password), so the error offers them rather than leaving a hunt for
      // the row and its menu.
      lastConnectFailure = connectFailureText(/** @type {any} */ (conn), e)
      toast.error(`Could not connect to ${conn.name ?? conn.database ?? conn.host ?? 'the database'}`, {
        description: lastConnectFailure,
        ...(conn.id ? { action: { label: 'Edit', onClick: () => { connectionModalEditId = conn.id; showConnectionModal = true } } } : {}),
      })
      const back = kept ? _sessions.get(kept) : undefined
      if (back && (await resumeKept(kept, back, null))) return
      let restored = false
      if (previous) {
        try {
          if (kept) clearConnectionState()
          await connectByType(previous)
          await onConnected(previous, previous.id)
          restored = true
        } catch { /* fall through to the dialog */ }
      }
      if (!restored) {
        connection = null
        error = String(e)
        showConnectionModal = true
      }
    } finally {
      autoConnecting = false
    }
  }

  /**
   * Labs: bring a kept database to the front, in place. False when its pool
   * is gone (closed by the cap, or its connection edited): connect instead.
   * @param {string} key @param {KeptSession} session @param {string | null} focusTab
   */
  async function resumeKept(key, session, focusTab) {
    const { invoke } = await import('@tauri-apps/api/core')
    const ok = await invoke('resume_connection', { key }).then(Boolean).catch(() => false)
    if (!ok) return false
    setConnRoute(key)
    _sessions.delete(key)
    noteSession(key)
    sessionsTick++
    holdTransitions()
    await resumeSession(session.conn, session, focusTab)
    sidebarShowTables()
    return true
  }

  /** Swap the screen without transitions until two frames after the change (app.css, data-swapping). */
  function holdTransitions() {
    const root = document.documentElement
    root.setAttribute('data-swapping', '')
    clearTimeout(_swapTimer)
    _swapTimer = setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => root.removeAttribute('data-swapping'))), 0)
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let _swapTimer

  /**
   * Connect, and when a provider's credentials were revoked or rotated in its
   * console, mint fresh ones once: the same recovery the connect dialog does.
   * Returns the connection as connected (fresh credentials included).
   * @param {any} conn
   */
  async function connectWithRecovery(conn) {
    try {
      await connectByType(conn)
      return conn
    } catch (e) {
      const { AUTH_FAILURE, providerBuildConnection, providerToSaved } = await import('$lib/providers.js')
      if (!(conn.provider && conn.providerRef && AUTH_FAILURE.test(String(e)))) throw e
      const fresh = await providerBuildConnection(conn.provider, conn.providerRef)
      if (fresh.needs_password) throw e
      const next = { ...providerToSaved({ ...fresh, providerRef: conn.providerRef }, { provider: conn.provider, saved: [conn], readOnly: conn.readOnly, newId: newConnectionId }), id: conn.id, name: conn.name }
      await connectByType(next)
      return next
    }
  }

  // ── Silent auto-reconnect ──────────────────────────────────────────────────
  // Heals a dropped connection IN PLACE - rebuilds the backend pool for the
  // CURRENT connection config, with no UI teardown, no full-screen overlay, and
  // no toast. The health monitor, an `online` event, a table switch, a refresh,
  // or a failed query can all trigger this, so the app recovers by itself instead
  // of nagging the user with a "Connection lost / Reconnect" popup.
  let _reconnecting = /** @type {symbol | null} */ (null)
  let _lastReconnectAt = 0
  /** Rebuild the pool for the active connection. Returns true on success. */
  async function reconnectPool() {
    const conn = connection
    if (!conn) return false
    try {
      await connectByType(conn)
      if (conn !== connection) return false
      health?.reset()
      connectionLost = false
      return true
    } catch {
      return false
    }
  }
  /** Drives the spinner on the error state's Retry / Reconnect button. */
  let retryingLoad = $state(false)
  /**
   * Retry whatever the table view failed at. A dropped pool needs rebuilding
   * first - retrying the same query against a closed pool just reprints the
   * same error.
   */
  /**
   * Stop waiting for a table load that is taking too long. A connection that
   * dropped mid-query (Wi-Fi off, a VPN gone) leaves the read waiting on a dead
   * socket for minutes, with a spinner and no way out. The pending load is let
   * go (its result, if it ever comes, is dropped) and the error panel offers
   * Retry, which reconnects first. No cancel is sent: cancel_query without an
   * id stops every running query, a SQL run in another tab included.
   */
  function stopRowLoad() {
    const tabId = activeTabId
    bumpLoadSeq(tabId)
    const msg = 'Stopped waiting for the database. It may be unreachable.'
    connectionLost = true
    patchTableTab(tabId ?? '', { loadingRows: false, error: msg })
    loadingRows = false
    error = msg
  }

  async function retryTableLoad() {
    if (retryingLoad) return
    const dropped = connectionErrorKind(error) === 'dropped' || connectionLost
    retryingLoad = true
    try {
      error = ''
      if (dropped) await reconnectPool()
      // No table selected means the failure came from the catalog, not a row
      // fetch, so retry what actually broke.
      if (activeTable) await loadRows()
      else await loadTables({ force: true })
    } finally {
      retryingLoad = false
    }
  }

  /** Rate-limited silent reconnect + quiet refetch, for background triggers. */
  async function silentReconnect() {
    if (_reconnecting || !connection) return
    // Coalesce bursts of triggers (online + visibilitychange + ping fire together)
    // and stop a still-unreachable host from hammering connect_* in a tight loop.
    const now = Date.now()
    if (now - _lastReconnectAt < 3000) return
    _lastReconnectAt = now
    const attempt = Symbol()
    _reconnecting = attempt
    try {
      if (await reconnectPool() && _reconnecting === attempt) {
        error = ''
        if (activeTab?.kind === 'table' && activeTable) await loadRows().catch(() => {})
        else await loadTables().catch(() => {})
      }
    } finally {
      if (_reconnecting === attempt) _reconnecting = null
    }
  }

  /**
   * The AI changed the schema (a table, schema, keyspace or whole database).
   * The same reload as the refresh button minus the rows, without loading dots:
   * schemas first (a new schema, Mongo database or keyspace lives there), then
   * the tables, the other objects, and the sidebar's list of databases.
   */
  async function reloadAfterAiDdl() {
    const connAtCall = persistConnectionId
    invalidateCatalog()
    databasesRefreshKey++
    await loadSchemas()
    await loadTables({ force: true, quiet: true })
    bumpObjects()
    scheduleCatalogRecheck(connAtCall)
  }

  /**
   * One quiet re-read of the table list a second after a catalog change. The
   * immediate reload can lose a race (an agent's burst, a switch, a load
   * already in flight that lands last with the old list), and then a CREATE
   * VIEW from the AI sat as "Empty" in the sidebar until a manual refresh. A
   * second look costs one catalog query and only follows DDL.
   * @param {string} connAtCall
   */
  let _catalogRecheck = 0
  function scheduleCatalogRecheck(connAtCall) {
    clearTimeout(_catalogRecheck)
    _catalogRecheck = window.setTimeout(() => {
      if (!connection || connectionMoved(connAtCall)) return
      _catalog.invalidate(catalogKey(persistConnectionId, 'tables', activeSchema))
      void loadTables({ force: true, quiet: true })
      bumpObjects()
    }, 1000)
  }

  async function handleRefresh() {
    // A manual refresh should also recover a dropped connection.
    if (connectionLost) await reconnectPool()
    _sqlHintsLoadedFor = '' // re-fetch enum/function hints on next SQL view
    // Where the user was reading, captured before anything can move it. A
    // refresh re-runs the SAME query in the same order on the same page, so the
    // position is still meaningful - unlike a page / sort / filter change, which
    // is a different view and rightly starts at the top.
    const onTable = activeTab?.kind === 'table' && !!activeTable
    const at = onTable ? (tableGetScroll?.() ?? { left: 0, top: 0 }) : null
    await loadSchemas()
    await loadTables({ force: true })
    bumpObjects()
    if (onTable) {
      await loadRows({ keepScroll: true })
      // Reasserted rather than merely left alone: reloading the schema and table
      // lists on the way through re-applies the active tab's snapshot, and that
      // restore lands whenever its tick fires - after this point, with whatever
      // scroll the snapshot happened to hold. Setting it last is what makes the
      // position survive the whole refresh, both axes.
      await tick()
      tableApplyScroll?.({ left: at?.left ?? 0, top: at?.top ?? 0 })
    }
  }

  /**
   * Catch the sidebar and the open tables up with what the SQL editor just did,
   * on every engine: the run never touched either before, so a CREATE, a DROP or
   * an INSERT stayed invisible until a manual refresh.
   * @param {import('$lib/sql-write.js').RunEffects} fx
   */
  async function refreshAfterSql(fx) {
    if (!connection || (!fx.catalog && !fx.data)) return
    // Functions, triggers, sequences... live in the sidebar's Objects groups.
    if (fx.objects?.length) bumpObjects()
    const connAtCall = persistConnectionId
    markTablesStale(fx.tables)
    if (fx.schemas) {
      try { await loadSchemas() } catch { /* the table list below still refreshes */ }
      if (connectionMoved(connAtCall)) return
    }
    if (fx.catalog) {
      _sqlHintsLoadedFor = ''
      await loadTables({ force: true })
      scheduleCatalogRecheck(connAtCall)
    } else {
      // Rows only: the catalog stands and only counts moved. The tables the run
      // named are re-counted in place; engines that count inline (SQLite and
      // the like, where that call returns nothing) and runs whose target can't
      // be read re-list quietly. Re-listing loudly put the loading dots in
      // place of the list after every INSERT, and on MySQL re-counted every
      // small table each time.
      const key = catalogKey(persistConnectionId, 'tables', activeSchema)
      const schemaLc = String(activeSchema).toLowerCase()
      const touched = fx.tables
        ? tables
            .filter((t) => fx.tables.some((r) => r.name === t.name.toLowerCase() && (!r.schema || r.schema === schemaLc)))
            .map((t) => t.name)
        : []
      // Whoever has these tables open on the shared studio reloads them.
      if (studioShare) for (const name of touched) studioShare.presence.announceChanged(`${activeSchema || 'main'}.${name}`)
      const landed = touched.length ? await resolveRowCounts(key, activeSchema, touched) : 0
      if (!landed && !connectionMoved(connAtCall)) {
        _catalog.invalidate(key)
        await loadTables({ quiet: true })
      }
    }
  }

  /**
   * Make the table tabs a run wrote to fetch again. The one on screen and any
   * shown in a split pane refetch now; the rest drop their cached rows, the way
   * evictColdTabRows does, and refetch when next opened. A tab holding unsaved
   * edits is left alone: refetching would throw them away.
   * @param {import('$lib/sql-write.js').TableRef[] | null} targets null: any table
   */
  function markTablesStale(targets) {
    /** @param {TableTabState} st */
    const hit = (st) => {
      if (!targets) return true
      const name = String(st.table).toLowerCase()
      const schema = String(st.schema ?? '').toLowerCase()
      return targets.some((t) => t.name === name && (!t.schema || t.schema === schema))
    }
    const shown = new Set()
    if (paneRoot) for (const g of PaneTree.allGroups(paneRoot)) if (g.activeTabId) shown.add(g.activeTabId)
    /** @type {string[]} */
    const refetch = []
    let changed = false
    let reloadActive = false
    const next = tabs.map((t) => {
      const st = /** @type {TableTabState} */ (t.state)
      if (t.kind !== 'table' || !st?.table || !hit(st) || tabPendingCount(t) > 0) return t
      if (t.id === activeTabId) {
        // Started after `tabs = next` below: loadRows patches `tabs` at once
        // (loadingRows), and the assignment would write that patch away.
        if (!editingCell && !savingCell && !isTabBusy(t.id)) reloadActive = true
        return t
      }
      if (shown.has(t.id)) { refetch.push(t.id); return t }
      if (!st.columns?.length) return t
      changed = true
      _liveRowsByTab.delete(t.id)
      return { ...t, state: { ...st, rows: [], columns: [], selected: new Set(), windowedHead: false, windowedLoaded: [], windowCount: 0, loadingRows: false } }
    })
    if (changed) tabs = next
    if (reloadActive) void loadRows({ keepScroll: true })
    for (const id of refetch) if (!isTabBusy(id)) void startTabFetch(id)
  }

  /** @param {string} tableName */
  async function handleTruncateTable(tableName) {
    try {
      await truncateTable(activeSchema, tableName)
      toast.success(`Truncated "${tableName}"`)
      if (activeTable === tableName) await loadRows()
    } catch (err) {
      toast.error('Could not truncate table', { description: errorText(err) })
    }
  }

  /**
   * @param {string} tableName
   * @param {boolean} [cascade]
   * @param {'table' | 'view' | 'materialized_view'} [kind]
   */
  async function handleDropTable(tableName, cascade = false, kind = 'table') {
    const schema = activeSchema
    try {
      await dropTable(schema, tableName, cascade, kind)
    } catch (err) {
      toast.error('Could not drop', { description: errorText(err) })
      return
    }
    toast.success(`Dropped ${kind === 'table' ? 'table' : 'view'} "${tableName}"`)
    // Its tabs show something that no longer exists. Staged edits go with it,
    // so closing does not stop to ask about saving them.
    const key = `${schema}.${tableName}`
    for (const t of tabs.filter((t) => tabTableKey(t) === key)) {
      if (t.id === activeTabId) resetEdits()
      clearPendingChanges(key)
      await closeTab(t.id)
    }
    if (activeTable === tableName) activeTable = null
    await loadTables({ force: true })
  }

  /** @param {string} tableName */
  async function handleViewDdl(tableName) {
    try {
      const ddl = await getTableDdl(activeSchema, tableName)
      if (aiMode) exitAiMode()
      openDdlTab(ddl.endsWith('\n') ? ddl : `${ddl}\n`, `DDL · ${tableName}`)
    } catch (e) {
      toast.error('Could not load DDL', { description: errorText(e) })
    }
  }

  /** @param {string} tableName */
  async function handleExportSql(tableName) {
    try {
      toast.info('Preparing SQL export…')
      const [ddl, result] = await Promise.all([
        getTableDdl(activeSchema, tableName),
        getTableRows(activeSchema, tableName, 100000, 0),
      ])
      const cols = result.columns ?? []
      const rows = result.rows ?? []

      // Gate on rows.length: rowsToSql returns a "-- no rows" comment for empty
      // input, but an empty table should export as DDL only.
      // In the engine's own SQL, to load beside its own DDL.
      const inserts = rows.length ? rowsToSql(cols, rows, tableName, engineFamily(connection?.type)) : ''
      const sql = inserts ? `${ddl}\n\n${inserts}` : ddl
      const filename = `${tableName}_${new Date().toISOString().slice(0, 10)}.sql`
      await saveExportFile(sql, filename, 'sql')
    } catch (e) {
      toast.error('Could not export', { description: errorText(e) })
    }
  }

  /** @param {string} tableName */
  async function handleExportData(tableName) {
    try {
      toast.info('Preparing CSV export…')
      const result = await getTableRows(activeSchema, tableName, 100000, 0)
      const cols = result.columns ?? []
      const rows = result.rows ?? []
      const csv = rowsToCsv(cols, rows)
      const filename = buildExportFilename(tableName, 'csv')
      await saveExportFile(csv, filename, 'csv')
    } catch (e) {
      toast.error('Could not export', { description: errorText(e) })
    }
  }

  /** @param {number} rowIdx */
  function primaryKeyForRow(rowIdx) {
    const row = rows[rowIdx]
    if (!row) return null

    /** @type {Record<string, unknown>} */
    const pk = {}
    for (const key of primaryKey) {
      const keyIdx = columns.findIndex((c) => c.name === key)
      if (keyIdx < 0) throw new Error(`Primary key column not found: ${key}`)
      pk[key] = row[keyIdx]
    }
    return pk
  }

  /** @param {number[]} rowIndices @param {Map<number, Record<string, unknown>>} [deletePrimaryKeys] */
  async function handleDeleteRows(rowIndices, deletePrimaryKeys) {
    // The table is about to change under its local copy.
    dropActiveMirror()
    if (!activeTable || !primaryKey.length || rowIndices.length === 0) return

    const ownerTab = activeTabId
    const ownerSchema = activeSchema
    const ownerTable = activeTable
    const ownerRows = rows
    const removed = [...new Set(rowIndices)].sort((a, b) => a - b)
    const primaryKeys = removed.map((idx) =>
      requireMatchingPrimaryKey(rows[idx], columns, primaryKey, deletePrimaryKeys?.get(idx), 'A row staged for deletion')
    )

    if (primaryKeys.length === 0) return

    deletingRows = true
    const _deleteStart = Date.now()
    try {
      const deleted = await deleteTableRows(ownerSchema, ownerTable, primaryKeys)
      if (deleted === 0) {
        throw new Error('No rows deleted (they may have changed)')
      }
      recordActivity({ type: 'row_delete', title: `Deleted ${deleted} row${deleted === 1 ? '' : 's'} from ${ownerTable}`, schema: ownerSchema, table: ownerTable, rowCount: deleted, durationMs: Date.now() - _deleteStart, success: true })
      if (activeTabId !== ownerTab || activeSchema !== ownerSchema || activeTable !== ownerTable) return
      announceShareChange()
      bumpActiveTableCount(-deleted)

      if (rows === ownerRows) {
        const removedSet = new Set(removed)
        rows = rows.filter((_, i) => !removedSet.has(i))
        total = Math.max(0, total - deleted)

        selected = remapRowIndexSet(selected, removed)
        focusedRow = remapNullableRowIndex(focusedRow, removed)
        inspectorRow = remapNullableRowIndex(inspectorRow, removed)

        if (editingCell && removedSet.has(editingCell.rowIdx)) {
          editingCell = null
        } else if (editingCell) {
          editingCell = {
            ...editingCell,
            rowIdx: remapNullableRowIndex(editingCell.rowIdx, removed) ?? editingCell.rowIdx,
          }
        }
      }

      if (pageSize !== PAGE_SIZE_ALL && total > 0 && (page - 1) * pageSize >= total) {
        // The current page fell past the end after the deletion - step back.
        page = Math.max(1, Math.ceil(total / pageSize))
        rawOffset = null
      }
      saveActiveTabState()
      await loadRows({ keepScroll: true })
    } catch (err) {
      toast.error('Could not delete rows', { description: errorText(err) })
      throw err
    } finally {
      deletingRows = false
    }
  }

  /** @param {{ rowIndices: number[], deletePrimaryKeys?: Map<number, Record<string, unknown>> }} detail */
  async function handleDeleteRow(detail) {
    await handleDeleteRows(detail.rowIndices, detail.deletePrimaryKeys)
  }

  /** Engines whose grid Apply runs as one transaction (`pg_apply_table_changes`). */
  const ATOMIC_APPLY_ENGINES = new Set(['postgres', 'mysql', 'sqlite'])

  /**
   * The grid's staged changes as one transaction. Throws on failure, in which
   * case the database holds none of them and the grid keeps them staged.
   * Returns false, having written nothing, when the table can't roll back
   * (a MySQL MyISAM/MEMORY table): the grid then writes change by change.
   * @param {{ edits: { rowIdx: number, colIdx: number, value: unknown, primaryKey?: Record<string, unknown> | null }[], deleteRowIndices: number[], deletePrimaryKeys?: Map<number, Record<string, unknown>>, insertValues: Record<string, unknown> | null }} detail
   * @returns {Promise<boolean>}
   */
  async function handleApplyChanges({ edits, deleteRowIndices, deletePrimaryKeys, insertValues }) {
    // The table is about to change under its local copy.
    dropActiveMirror()
    if (!activeTable) return true
    const ownerTab = activeTabId
    const ownerSchema = activeSchema
    const ownerTable = activeTable
    const ownerRows = rows
    const ownerCols = columns
    const ownerPk = primaryKey

    /** @type {Map<number, { values: Record<string, unknown>, expectedPk: Record<string, unknown> | null }>} */
    const valuesByRow = new Map()
    for (const e of edits) {
      const col = ownerCols[e.colIdx]
      if (!col) continue
      let entry = valuesByRow.get(e.rowIdx)
      if (!entry) valuesByRow.set(e.rowIdx, (entry = { values: {}, expectedPk: e.primaryKey ?? null }))
      else if (!entry.expectedPk && e.primaryKey) entry.expectedPk = e.primaryKey
      entry.values[col.name] = e.value
    }
    const updates = []
    /** @type {Array<{ rowIdx: number, primaryKey: Record<string, unknown>, values: Record<string, unknown> }>} */
    const applied = []
    for (const [rowIdx, { values, expectedPk }] of valuesByRow) {
      const pk = requireMatchingPrimaryKey(ownerRows[rowIdx], ownerCols, ownerPk, expectedPk, 'A staged row')
      updates.push({ primaryKey: pk, values })
      applied.push({ rowIdx, primaryKey: pk, values })
    }
    const deletes = []
    for (const rowIdx of deleteRowIndices) {
      const pk = requireMatchingPrimaryKey(ownerRows[rowIdx], ownerCols, ownerPk, deletePrimaryKeys?.get(rowIdx), 'A row staged for deletion')
      deletes.push(pk)
    }

    savingCell = true
    const started = Date.now()
    try {
      const res = await applyTableChanges(ownerSchema, ownerTable, updates, deletes, insertValues)
      recordActivity({
        type: 'row_save',
        title: `Applied ${res.updated + res.deleted + (res.inserted ? 1 : 0)} change(s) to ${ownerTable}`,
        schema: ownerSchema, table: ownerTable, durationMs: Date.now() - started, success: true,
      })
      const sameView = activeTabId === ownerTab && activeSchema === ownerSchema && activeTable === ownerTable
      if (!sameView) return true
      announceShareChange()
      if (!res.deleted && !res.inserted) {
        if (rows !== ownerRows) return true
        // Keep the sparse cache live like a single-cell save. Only patch rows
        // still resident with matching primary keys; evicted slots are left
        // alone so the next read fetches the committed row without throwing.
        const target = windowed ? rows : rows.slice()
        patchCommittedRows(target, ownerCols, ownerPk, applied)
        rows = target
        rowsChanged()
        if (rowSearch.trim() !== '' || activeFilters(rowFilters).length > 0) invalidateRowCount()
        saveActiveTabState()
        return true
      }
      if (deleteRowIndices.length && rows === ownerRows) {
        const removed = [...deleteRowIndices].sort((a, b) => a - b)
        selected = remapRowIndexSet(selected, removed)
        focusedRow = remapNullableRowIndex(focusedRow, removed)
        inspectorRow = remapNullableRowIndex(inspectorRow, removed)
        editingCell = null
      }
      // Deletes and inserts change what the page holds and how many rows exist.
      invalidateRowCount()
      saveActiveTabState()
      await loadRows({ keepScroll: true })
      return true
    } catch (err) {
      // Refused before anything ran: the engine can't roll back. Matches
      // `NOT_TRANSACTIONAL` in src-tauri/src/db/query.rs.
      if (String(err).includes('does not support transactions')) return false
      recordActivity({ type: 'row_save', title: `Failed to apply changes to ${ownerTable}`, schema: ownerSchema, table: ownerTable, success: false, error: String(err) })
      throw err
    } finally {
      savingCell = false
    }
  }

  /** @param {Record<string, unknown>} values */
  async function handleInsertRow(values) {
    // The table is about to change under its local copy.
    dropActiveMirror()
    if (!activeTable) return

    insertingRow = true
    const _insertStart = Date.now()
    try {
      const { row } = await insertTableRow(activeSchema, activeTable, values)
      announceShareChange()
      recordActivity({ type: 'row_insert', title: `Inserted row into ${activeTable}`, schema: activeSchema, table: activeTable, durationMs: Date.now() - _insertStart, success: true })
      bumpActiveTableCount(1)

      const hasActiveFilters =
        rowSearch.trim() !== '' || activeFilters(rowFilters).length > 0
      // Only splice the row in when the result is trustworthy. Two cases made a
      // successful insert look like nothing happened until a manual refresh:
      // - "All" (windowed) mode: the grid draws `_windowCount` rows from a
      //   sparse array, so prepending grew the total but not what was drawn.
      // - An incomplete row back from the driver (MySQL can't RETURNING; when it
      //   can't re-read the row the id comes back NULL), which is not the row
      //   the table holds.
      // A sort that isn't the default can also place the row elsewhere. In each
      // of these the page is reloaded instead: one query, always correct.
      // - Infinite scroll: the grid's rows are rebuilt from `_infiniteRows` on
      //   the next load-more, so a row spliced into `rows` alone vanished there,
      //   and adding it to both would shift the next page's offset by one and
      //   skip a row.
      const pkIdx = (primaryKey ?? []).map((k) => columns.findIndex((c) => c.name === k))
      const rowComplete =
        Array.isArray(row) &&
        row.length === columns.length &&
        pkIdx.every((i) => i >= 0 && row[i] !== null && row[i] !== undefined)
      const canSplice = !windowed && !infiniteScroll && rowComplete && !rowSort

      if (!hasActiveFilters && page === 1 && canSplice) {
        rows = pageWithInsertedRow(rows, row, pageSize, effectivePageSize)
        total += 1
        saveActiveTabState()
        toast.success('Row inserted')
      } else {
        // This branch does not adjust `total` (whether the new row matches the
        // active filter is the database's call), so the count has to be redone.
        invalidateRowCount()
        await loadRows()
        // In the table's own order a new row comes last. A paged view shows it
        // on the last page; one that holds every row (All, windowed) can go
        // straight to it, which is where the user is looking for it.
        const atEnd = !hasActiveFilters && !rowSort && (pageSize === PAGE_SIZE_ALL || windowed)
        toast.success('Row inserted', {
          description: hasActiveFilters
            ? 'Refresh filters or go to page 1 if the row is not visible'
            : atEnd ? 'It is at the end of the table' : undefined,
          ...(atEnd ? { action: { label: 'Show', onClick: () => scrollTableBottom?.() } } : {}),
        })
      }
    } catch (err) {
      toast.error('Could not insert row', { description: errorText(err) })
      throw err
    } finally {
      insertingRow = false
    }
  }

  /**
   * Run raw DML that the user hand-edited in the "Review changes" preview, then
   * refetch the current page so the grid reflects it.
   * @param {string} sql
   */
  async function handleExecuteRawDml(sql) {
    // The table is about to change under its local copy.
    dropActiveMirror()
    if (!sql.trim()) return
    const _start = Date.now()
    try {
      await executeSqlMulti(sql)
      // Hand-written DML: rows may have been inserted or deleted, or edited so
      // they no longer match the active filter. Nothing here can be assumed.
      invalidateRowCount()
      announceShareChange()
      recordActivity({ type: 'row_save', title: `Applied edited SQL${activeTable ? ` on ${activeTable}` : ''}`, schema: activeSchema, table: activeTable ?? '', durationMs: Date.now() - _start, success: true })
      await loadRows()
      toast.success('Changes applied')
    } catch (err) {
      recordActivity({ type: 'row_save', title: `Failed edited SQL${activeTable ? ` on ${activeTable}` : ''}`, schema: activeSchema, table: activeTable ?? '', success: false, error: String(err) })
      toast.error('Could not apply changes', { description: errorText(err) })
      throw err
    }
  }

  /**
   * Load one capped cell in full, for the dock.
   *
   * A browse page fetches wide columns as a preview - the whole point of that
   * is not moving half a megabyte per row for a grid that draws forty
   * characters - so reading one is an explicit, per-row request.
   * @param {{ rowIdx: number, colIdx: number }} detail
   */
  async function handleFetchCellValue(detail, maxBytes = DOCK_VALUE_MAX) {
    if (!activeTable) throw new Error('No table is open')
    const col = columns[detail.colIdx]
    if (!col) throw new Error('That column is gone')
    const pk = primaryKeyForRow(detail.rowIdx)
    if (!pk) throw new Error('This table has no primary key, so a single row cannot be addressed')
    return await fetchCellValue(activeSchema, activeTable, pk, col.name, maxBytes)
  }

  /**
   * What a load will hold, in the dock and in the cell alike. The fetch command
   * can return far more, but a `<textarea>` in a webview cannot lay out tens of
   * megabytes - 8MB is already past anything anyone reads and is the point where
   * the panel stays usable.
   *
   * The cell used to stop at 1MB on the theory that its value is what the canvas
   * formats and the search walks. It is, but neither reads more than the forty
   * characters a cell is wide: the drawn text is cut to 400 chars and cached per
   * row, the highlighter matches that same cut string, and the row search runs
   * in SQL. A 1.2MB resume refusing to load into the cell it belongs to was that
   * theory charging for a cost it was not paying.
   */
  const DOCK_VALUE_MAX = 8 * 1024 * 1024
  const CELL_VALUE_MAX = DOCK_VALUE_MAX
  /**
   * Above this, a loaded JSON value stays the text it arrived as rather than
   * being parsed into an object. Drawing an object means stringifying it, so a
   * parsed 6MB payload is a 6MB parse on the way in and a 6MB serialize on the
   * way out, both blocking, to show forty characters - and it retains both
   * copies. As text it is a slice. The dock reads JSON out of text perfectly
   * well, so nothing downstream loses anything.
   */
  const CELL_PARSE_MAX = 1024 * 1024

  /**
   * Load one capped cell and put it in the row, for the grid's in-cell button.
   * Only that cell: the rest of the column keeps its size stand-in, because one
   * value being read is not a reason to pull a half-megabyte column back into
   * the page.
   * @param {{ rowIdx: number, colIdx: number }} detail
   */
  async function handleLoadCellValue(detail) {
    const ownerTab = activeTabId
    const ownerSchema = activeSchema
    const ownerTable = activeTable
    const ownerRows = rows
    const ownerCols = columns
    const ownerPk = primaryKey
    const col = ownerCols[detail.colIdx]
    if (!col) return
    const pk = rowPrimaryKey(ownerRows[detail.rowIdx], ownerCols, ownerPk)
    if (!pk) return
    const res = await handleFetchCellValue(detail, CELL_VALUE_MAX)
    if (
      activeTabId !== ownerTab
      || activeSchema !== ownerSchema
      || activeTable !== ownerTable
      || rows !== ownerRows
      || !rows[detail.rowIdx]
      || !samePrimaryKey(rowPrimaryKey(rows[detail.rowIdx], ownerCols, ownerPk), pk)
    ) return
    if (res.truncated) {
      dataTable?.openCellDock?.(detail.rowIdx, detail.colIdx)
      return
    }
    const type = String(col.dataType ?? col.data_type ?? '').toLowerCase()
    /** @type {unknown} */
    let next = res.text
    if ((type === 'json' || type === 'jsonb') && res.text.length <= CELL_PARSE_MAX) {
      try { next = JSON.parse(res.text) } catch { /* leave it as text */ }
    }
    rows[detail.rowIdx] = rows[detail.rowIdx].map((cell, j) => (j === detail.colIdx ? next : cell))
    // rows is $state.raw, so the assignment above does not notify the canvas.
    rowsChanged()
  }

  /** @param {{ rowIdx: number, colIdx: number, value: unknown, primaryKey?: Record<string, unknown> | null }} detail */
  async function handleSaveCell(detail) {
    // The table is about to change under its local copy.
    dropActiveMirror()
    if (!activeTable || !primaryKey.length) return

    const ownerTab = activeTabId
    const ownerSchema = activeSchema
    const ownerTable = activeTable
    const ownerRows = rows
    const ownerCols = columns
    const ownerPk = primaryKey
    const col = ownerCols[detail.colIdx]
    if (!col) return

    const pk = requireMatchingPrimaryKey(ownerRows[detail.rowIdx], ownerCols, ownerPk, detail.primaryKey, 'A staged cell')

    savingCell = true
    const _saveStart = Date.now()
    try {
      await updateTableCell(ownerSchema, ownerTable, pk, col.name, detail.value)
      recordActivity({ type: 'row_save', title: `Updated ${col.name} in ${ownerTable}`, schema: ownerSchema, table: ownerTable, durationMs: Date.now() - _saveStart, success: true })
      if (activeTabId !== ownerTab || activeSchema !== ownerSchema || activeTable !== ownerTable) return
      if (rows === ownerRows) {
        patchCommittedRows(rows, ownerCols, ownerPk, [{ rowIdx: detail.rowIdx, primaryKey: pk, values: { [col.name]: detail.value } }])
        // rows is $state.raw, so the in-place assignment above doesn't notify the
        // canvas; bump dataVersion to force the grid to repaint the edited cell.
        rowsChanged()
      }
      // With a filter or search active, the edited value may have moved this row
      // in or out of the result - so the total is no longer known to be right.
      // Unfiltered, editing a cell cannot change how many rows there are.
      if (rowSearch.trim() !== '' || activeFilters(rowFilters).length > 0) invalidateRowCount()
      saveActiveTabState()
      announceShareChange()
    } catch (e) {
      recordActivity({ type: 'row_save', title: `Failed to update ${col.name} in ${ownerTable}`, schema: ownerSchema, table: ownerTable, success: false, error: String(e) })
      throw e
    } finally {
      savingCell = false
    }
  }

  /**
   * Write SQL into the SQL editor and focus it: the editor tab in front, else
   * the first one. It went to the first editor tab every time, so loading from
   * History in a second editor tab replaced the first tab's query.
   * @param {string} sql
   */
  async function openQueryInEditor(sql) {
    // From outside the editor (Advisor's Fix in editor, a dashboard card, the
    // palette), this went to the first editor tab and replaced its text: a
    // query being written there, or a saved query's tab, was gone. An editor
    // tab in front still takes the text (picking from its history); one behind
    // is reused only while it holds nothing, else the SQL gets a new tab.
    const inFront = activeTab?.kind === 'sql' && /** @type {any} */ (activeTab).draft !== false
    if (!inFront) {
      const existing = tabs.find((t) => t.kind === 'sql' && /** @type {any} */ (t).draft !== false)
      const held = String(/** @type {any} */ (existing)?.state?.sqlText ?? '').trim()
      if (existing && held && held !== sql.trim() && held !== 'SELECT 1;') {
        if (aiMode) exitAiMode()
        openSqlTabWith(sql, 'Query Editor')
        if (activeTabId) linkSqlTab(activeTabId, savedQueryFor(sql, savedQueries))
        return
      }
    }
    await focusSqlView()
    sqlText = sql
    // Loading a saved query's text makes the tab that query's: Save writes
    // into it. Any other text leaves the tab on its own again.
    if (activeTabId) linkSqlTab(activeTabId, savedQueryFor(sql, savedQueries))
  }

  async function openQueryHistory() {
    openQueriesTab('history')
  }

  /**
   * Tie an editor tab to the saved query it holds (titled after it), or untie it.
   * @param {string} tabId
   * @param {import('$lib/stores/query-history.js').SavedQuery | null} saved
   */
  function linkSqlTab(tabId, saved) {
    const i = tabs.findIndex((t) => t.id === tabId && t.kind === 'sql')
    if (i === -1) return
    const t = /** @type {StudioTab & { savedQueryId?: string }} */ (tabs[i])
    if ((t.savedQueryId ?? null) === (saved?.id ?? null) && (!saved || t.title === saved.name)) return
    const next = [...tabs]
    if (saved) next[i] = { ...t, savedQueryId: saved.id, title: saved.name }
    else {
      const { savedQueryId: _gone, ...rest } = t
      // The saved query's name no longer describes the tab.
      next[i] = { ...rest, title: t.savedQueryId ? 'Query Editor' : t.title }
    }
    tabs = next
  }

  /**
   * A saved query in its own editor tab: the tab already holding it comes
   * forward, otherwise a new one opens tied to it.
   * @param {import('$lib/stores/query-history.js').SavedQuery} q
   */
  async function openSavedQuery(q) {
    // The connection's kept tabs first: one of them may be this query's.
    restoreSqlTabs()
    const open = tabs.find((t) => t.kind === 'sql' && /** @type {any} */ (t).savedQueryId === q.id)
    if (open) {
      await activateTab(open.id)
      return
    }
    openSqlTabWith(q.sql, q.name)
    if (activeTabId) linkSqlTab(activeTabId, q)
  }

  /** @param {import('$lib/stores/query-history.js').SavedQuery} q */
  async function runSavedQuery(q) {
    await openSavedQuery(q)
    await tick()
    if (!q.sql.trim()) return
    // Through the console, like Run: it fills in variables, adds the LIMIT
    // and resets the run marks. runSql() sent the raw text, `:id` and all.
    whenRefReady(() => sqlConsoleRef, (r) => r.runEditor?.())
  }

  /**
   * The sidebar's New query: a saved query named "Untitled query N" in that
   * folder, and an editor tab tied to it, so the first Ctrl+S saves into it
   * without asking for a name.
   * @param {string | null} folderId
   */
  async function newSavedQuery(folderId) {
    if (!persistConnectionId) return
    const saved = await createSavedQuery(persistConnectionId, nextUntitledName(savedQueries), '', { folderId, allowEmpty: true })
    await refreshQueryStores()
    openSqlTabWith('', saved.name)
    if (activeTabId) linkSqlTab(activeTabId, saved)
  }

  // A saved query renamed anywhere (the sidebar, Save as) renames its tabs.
  $effect(() => {
    const names = new Map(savedQueries.map((q) => [q.id, q.name]))
    /** @param {any} t */
    const stale = (t) => t.kind === 'sql' && t.savedQueryId && names.has(t.savedQueryId) && names.get(t.savedQueryId) !== t.title
    if (!tabs.some(stale)) return
    untrack(() => {
      tabs = tabs.map((t) => (stale(t) ? { ...t, title: /** @type {string} */ (names.get(/** @type {any} */ (t).savedQueryId)) } : t))
    })
  })

  /** The saved query the editor tab in front belongs to, if it still exists. */
  const activeSavedQuery = $derived.by(() => {
    const id = activeTab?.kind === 'sql' ? /** @type {any} */ (activeTab).savedQueryId : null
    return id ? savedQueries.find((q) => q.id === id) ?? null : null
  })

  /** Save as: a new saved query, and the tab moves to it. @param {string} name @param {string} sql */
  async function handleSaveQuery(name, sql) {
    if (!persistConnectionId) return
    const tabId = activeTabId
    const saved = await createSavedQuery(persistConnectionId, name, sql)
    await refreshQueryStores()
    if (tabId) linkSqlTab(tabId, saved)
    toast.success('Query saved', { description: saved.name })
  }

  /**
   * Ctrl/Cmd+S: into the saved query the tab belongs to, or onto the saved
   * query that already holds this text. False sends the console to the name
   * dialog. Saving used to file a new copy on every press.
   * @param {string} sql
   * @returns {Promise<boolean>}
   */
  async function handleSaveInPlace(sql) {
    if (!persistConnectionId || !sql.trim()) return true
    const tabId = activeTabId
    const tab = tabs.find((t) => t.id === tabId && t.kind === 'sql')
    if (!tab) return false
    // Read fresh: a query deleted from another window must not be written back.
    const saved = await listSavedQueries(persistConnectionId)
    const plan = planSave(sql, /** @type {any} */ (tab).savedQueryId, saved)
    if (plan.kind === 'ask') return false
    if (plan.kind === 'update') {
      const updated = await updateSavedQuery(plan.query.id, { sql })
      if (!updated) return false
      await refreshQueryStores()
      if (tabId) linkSqlTab(tabId, updated)
      toast.success('Saved', { description: updated.name })
      return true
    }
    if (tabId) linkSqlTab(tabId, plan.query)
    toast.message(plan.kind === 'link' ? 'Already saved' : 'No changes to save', { description: plan.query.name })
    return true
  }

  async function handleAiWriteSql(sql) {
    await openQueryInEditor(sql)
  }

  async function focusSqlView() {
    // The query editor in front stays; DDL viewers are SQL tabs too, but scratch.
    if (activeTab?.kind === 'sql' && /** @type {any} */ (activeTab).draft !== false) return
    const existing = tabs.find((t) => t.kind === 'sql' && /** @type {any} */ (t).draft !== false)
    if (existing) {
      await activateTab(existing.id)
      return
    }
    openSqlTab()
  }

  async function focusDataView() {
    if (activeTab?.kind === 'table') return
    if (activeTable) {
      const existing = findTableTab(tabs, activeSchema, activeTable)
      if (existing) {
        await activateTab(existing.id)
        return
      }
      await openTableTab(activeSchema, activeTable)
      return
    }
    const tableTab = findLastTableTab(tabs)
    if (tableTab) {
      await activateTab(tableTab.id)
      return
    }
    if (activeTab?.kind === 'sql') {
      openWelcomeTab()
    }
  }

</script>

{#if dialogMounted.onboarding}
  {#await lazyDialogs.onboarding() then { default: Onboarding }}
<Onboarding bind:open={showOnboarding} home={connectHome} onconnect={(engine) => { connectionModalEngine = engine; showConnectionModal = true }} onsample={handleSampleConnect} />
  {/await}
{/if}
{#if dialogMounted.connection}
  {#await lazyDialogs.connection() then { default: ConnectionModal }}
<!-- Not under the tour: its field would take the keys meant for the tour. -->
<ConnectionModal
  bind:open={showConnectionModal}
  home={connectHome && !showOnboarding}
  {appVersion}
  {checkingUpdate}
  oncheckupdates={() => void updateDialog?.checkNow?.()}
  onnewfile={() => void handleFileDatabase('new')}
  bind:initialEngine={connectionModalEngine}
  bind:initialEditId={connectionModalEditId}
  bind:initialUri={connectionModalUri}
  bind:initialName={connectionModalName}
  onconnected={(conn, id) => onConnected(conn, id)}
  activeConnectionName={connection ? (connection.name || connection.database || connection.host || connection.filePath || 'Connected') : ''}
  {activeConnectionId}
  activeConnectionLost={connectionLost}
  ondisconnect={requestDisconnect}
  onremoved={handleConnectionRemoved}
/>
  {/await}
{/if}
<SwitchDatabaseDialog
  bind:open={showSwitchDbDialog}
  databaseName={pendingDbSwitch?.label ?? ''}
  currentName={connection?.database ?? connection?.name ?? ''}
  onconfirm={commitDatabaseSwitch}
/>
{#if dialogMounted.createDb}
  {#await lazyDialogs.createDb() then { default: CreateDatabaseDialog }}
<CreateDatabaseDialog
  bind:open={showCreateDbDialog}
  connType={dbAdmin ?? connection?.type ?? 'postgres'}
  oncreate={createDatabase}
/>
  {/await}
{/if}
{#if dbNameDialog}
  {#await import('./DatabaseNameDialog.svelte') then { default: DatabaseNameDialog }}<DatabaseNameDialog
    bind:open={dbNameDialogOpen}
    mode={dbNameDialog.mode}
    kind={dbAdmin ?? 'postgres'}
    source={dbNameDialog.source}
    existing={dbNameDialog.existing}
    onsubmit={runDbNameStatement}
  />{/await}
{/if}
<DropDatabaseDialog
  bind:open={showDropDbDialog}
  kind={dbAdmin ?? 'postgres'}
  forceable={canForceDrop(connection)}
  name={dropDbName}
  sessions={dropDbSessions}
  onconfirm={(args) => void commitDropDatabase(args)}
/>
<DatabaseInfoDialog
  bind:open={showDbInfoDialog}
  name={dbInfoName}
  rows={dbInfoRows}
  loading={dbInfoLoading}
  error={dbInfoError}
/>
<DisconnectDialog bind:open={showDisconnectDialog} connectionName={connection ? (connection.name || connection.database || connection.host || connection.filePath || 'Connected') : ''} others={keptTrees.map((k) => _sessions.get(k.key)?.label ?? 'database')} ondisconnect={() => handleDisconnect()} ondisconnectall={() => void handleDisconnectAll()} />
{#if dialogMounted.createTable}
  {#await lazyDialogs.createTable() then { default: CreateTableDialog }}
<CreateTableDialog
  bind:open={showCreateTableDialog}
  {activeSchema}
  dbType={dbType}
  onexecute={async (sql) => { await executeSql(sql) }}
  oncreated={async () => { await loadTables({ force: true }) }}
  {tables}
  onopensql={openObjectSql}
/>
  {/await}
{/if}
<CreateSchemaDialog
  bind:open={showCreateSchemaDialog}
  existingSchemas={schemas}
  onexecute={async (sql) => {
    try { await executeDdl(sql) }
    catch (e) { toast.error('Could not create schema', { description: errorText(e) }); throw e }
  }}
  oncreated={async (schemaName) => {
    toast.success(`Schema "${schemaName}" created`)
    await loadSchemas()
    await handleSchemaChange(schemaName)
  }}
/>
{#if dialogMounted.generateSql}
  {#await lazyDialogs.generateSql() then { default: GenerateSqlDialog }}
<GenerateSqlDialog
  bind:open={generateSqlOpen}
  schema={activeSchema}
  table={generateSqlTable}
  dialect={dbType}
  onopeninsql={(sql) => { if (aiMode) exitAiMode(); void openQueryInEditor(sql) }}
/>
  {/await}
{/if}

{#if dialogMounted.docker}
  {#await lazyDialogs.docker() then { default: DockerLaunchModal }}
<DockerLaunchModal
  bind:open={showDockerModal}
  initialDbType={dockerInitialDb}
  onconnect={handleDockerConnect}
/>
  {/await}
{/if}

{#if dialogMounted.mcp}
  {#await lazyDialogs.mcp() then { default: McpPanel }}
<McpPanel bind:open={showMcpPanel} connected={!!connection} />
  {/await}
{/if}

{#if dialogMounted.phone}
  {#await lazyDialogs.phone() then { default: PhonePanel }}
<PhonePanel bind:open={showPhonePanel} />
  {/await}
{/if}

{#if dialogMounted.settings}
  {#await lazyDialogs.settings() then { default: SettingsDialog }}
<SettingsDialog
  bind:open={showSettingsModal}
  bind:section={settingsSection}
  onopenmcp={() => (showMcpPanel = true)}
  onopenphone={() => (showPhonePanel = true)}
  onopenmodelconfiguration={() => (showAiModelSettings = true)}
  onopenabout={() => (showAboutModal = true)}
  onopenextensions={() => openExtensionsTab()}
  onopenlicense={() => openLicenseTab()}
/>
  {/await}
{/if}

{#if dialogMounted.importData}
  {#await lazyDialogs.importData() then { default: ImportDataDialog }}
<ImportDataDialog
  bind:open={importDataOpen}
  schema={activeSchema}
  table={activeTable ?? ''}
  {columns}
  {primaryKey}
  onimported={async () => { await reloadTableFromQuery(false); void recountActiveTable() }}
/>
  {/await}
{/if}

{#if dialogMounted.aiSettings}
  {#await lazyDialogs.aiSettings() then { default: AiSettingsDialog }}
<AiSettingsDialog bind:open={showAiModelSettings} />
  {/await}
{/if}

<KeyboardShortcutsDialog bind:open={showShortcutsModal} />
<LeaderPanel bind:open={leaderOpen} actions={leaderActions} />

{#if dialogMounted.insider}
  {#await lazyDialogs.insider() then { default: InsiderDialog }}
<InsiderDialog bind:open={showInsiderModal} />
  {/await}
{/if}

{#if dialogMounted.about}
  {#await lazyDialogs.about() then { default: AboutDialog }}
<AboutDialog bind:open={showAboutModal} onopenreport={() => (showReportIssueDialog = true)} />
  {/await}
{/if}
{#if dialogMounted.report}
  {#await lazyDialogs.report() then { default: ReportIssueDialog }}
<ReportIssueDialog
  bind:open={showReportIssueDialog}
  initialType={crashReport ? 'crash' : 'bug'}
  initialTitle={crashReport?.title ?? ''}
  initialBody={crashReport?.body ?? ''}
  details={crashReport?.details ?? ''}
  heading={crashReport ? 'Stroke quit unexpectedly' : 'Report an issue'}
  lead={crashReport ? 'Stroke closed by itself last time. This report holds the error and where in Stroke it happened, nothing else; read it over before you send it.' : ''}
/>
  {/await}
{/if}
<!-- Share links: one dialog for every kind, opened through requestShare(). -->
{#if showStudioShare || studioShare}
  {#await import('./StudioShareDialog.svelte') then { default: StudioShareDialog }}
    <StudioShareDialog
      bind:open={showStudioShare}
      databaseName={connection?.name || connection?.database || ''}
      share={studioShare}
      status={studioShareStatus}
      unsupported={studioShareUnsupported}
      onstart={(write) => startStudioShare(write)}
      onstop={stopStudioShare}
    />
  {/await}
{/if}
{#if dialogMounted.share}
  {#await lazyDialogs.share() then { default: ShareDialog }}
<ShareDialog />
  {/await}
{/if}
<MySharesDialog bind:open={showMyShares} />


<!-- Lazy: it embeds the code editor, and a static import here put all of
     CodeMirror (~620 KB) into the startup bundle for a dialog rarely opened. -->
{#if revertAsk}
  {#await import('./SqlRevertDialog.svelte') then { default: SqlRevertDialog }}
    <SqlRevertDialog undo={revertAsk} dialect={dbType} onconfirm={() => void confirmRevert()} oncancel={() => settleRevert(false)} />
  {/await}
{/if}
<TransferDialog />
<UpdateDialog
  bind:this={updateDialog}
  onwhatsnewaction={handleWhatsNewAction}
  onupdatefound={(state) => {
    statusBarHasUpdate = true
    statusBarUpdateReady = state === 'ready'
  }}
  onchecking={(c) => (checkingUpdate = c)}
/>


{#if dialogMounted.palette}
  {#await lazyDialogs.palette() then { default: CommandPalette }}
<CommandPalette
  bind:open={commandOpen}
  bind:page={commandPage}
  bind:seed={commandSeed}
  onexporttable={activeTab?.kind === 'table' && activeTable && !aiMode && total > 0 ? (/** @type {string} */ f) => void handleExport(f) : null}
  exportTableName={activeTable ?? ''}
  ontablestructure={activeTab?.kind === 'table' && activeTable && canShowStructure && !aiMode
    ? () => {
        if (tableViewMode === 'structure') { tableViewMode = 'data'; structureColumns = [] }
        else { tableViewMode = 'structure'; if (!structureColumns.length) void loadStructure() }
      }
    : null}
  tableStructureShown={tableViewMode === 'structure'}
  tableCommands={activeTab?.kind === 'table' && activeTable && !aiMode && tableViewMode !== 'structure' ? {
    // Toolbar menus open after the command menu has closed and handed focus
    // back, or the focus return closes them again at once.
    filter: () => afterPalette(() => tableToolbar?.openFilterMenu?.()),
    sort: () => afterPalette(() => tableToolbar?.openSortMenu?.()),
    columns: () => afterPalette(() => tableToolbar?.openColumnsMenu?.()),
    addRow: tableReadonly ? null : () => afterPalette(() => dtBeginInsertRow?.()),
    findReplace: findReplaceEnabled && !tableReadonly ? () => afterPalette(() => openFindReplacePanel()) : null,
    refresh: () => void loadRows(),
    view: columns.length ? (/** @type {string} */ v) => { dataViewMode = /** @type {any} */ (v) } : null,
    openInSql: () => openTableInSqlEditor(),
  } : null}
  viewCommands={{ zoomIn: increaseZoom, zoomOut: decreaseZoom, zoomReset: resetZoom, fullscreen: () => void toggleFullscreen() }}
  tabActions={connection && !aiMode ? {
    reopen: closedTabStack.length ? reopenLastClosedTab : null,
    close: activeTabId && tabs.length > 0 ? () => void closeTab(activeTabId) : null,
    closeOthers: activeTabId && tabs.filter((t) => t.id !== activeTabId && !t.pinned).length ? () => void closeOtherTabs(activeTabId) : null,
    togglePin: activeTabId ? () => toggleTabPin(activeTabId) : null,
    pinned: !!tabs.find((t) => t.id === activeTabId)?.pinned,
    newTable: !isKV ? openNewTable : null,
  } : null}
  onexplainquery={activeTab?.kind === 'sql' && /** @type {any} */ (activeTab).draft !== false && !aiMode ? () => sqlConsoleRef?.explainEditor?.() : null}
  sqlCommands={activeTab?.kind === 'sql' && /** @type {any} */ (activeTab).draft !== false && !aiMode ? {
    runAll: () => /** @type {any} */ (sqlConsoleRef)?.runEditor?.(),
    runStatement: () => /** @type {any} */ (sqlConsoleRef)?.runStatementAtCursor?.(),
    format: () => afterPalette(() => /** @type {any} */ (sqlConsoleRef)?.formatEditor?.()),
    save: () => afterPalette(() => void /** @type {any} */ (sqlConsoleRef)?.saveQuery?.()),
    begin: () => void beginSqlTransaction(),
  } : null}
  onimporttable={activeTab?.kind === 'table' && activeTable && !aiMode && !tableReadonly ? () => (importDataOpen = true) : null}
  connected={!!connection}
  {schemas}
  {tables}
  {activeSchema}
  {savedConnections}
  {activeConnectionId}
  ontableselect={(name) => {
    if (aiMode) exitAiMode()
    // Into the grid, as Shift+Enter in the sidebar goes: the menu handed focus
    // back to whatever had it before (a sidebar tab), so the arrows did
    // nothing in the table just opened.
    void handleTableSelect(name).then(() => afterPalette(() => {
      const grid = document.querySelector('[data-studio-region="main"] [data-canvas-table]')
      if (grid instanceof HTMLElement && !isTypingTarget(document.activeElement)) grid.focus()
    }))
  }}
  onschemachange={(schema) => { if (aiMode) exitAiMode(); handleSchemaChange(schema) }}
  onopensql={() => { if (aiMode) exitAiMode(); void focusSqlView() }}
  onnewsql={() => { if (aiMode) exitAiMode(); openNewSqlTab() }}
  onopentable={() => { if (aiMode) exitAiMode(); void focusDataView() }}
  onopensettings={() => (showSettingsModal = true)}
  onopenconnection={() => (showConnectionModal = true)}
  ondisconnect={requestDisconnect}
  onrefresh={handleRefresh}
  readonly={tableReadonly}
  onreadonlytoggle={() => { tableReadonly = !tableReadonly }}
  onopenai={() => openAiTab()}
  onopenaisidebar={() => { if (aiMode) exitAiMode(); toggleAiSidebar() }}
  aiSidebarEnabled={AI_SIDEBAR_ENABLED}
  {aiMode}
  ontoggleaimode={() => aiMode ? exitAiMode() : enterAiMode()}
  onopenorm={() => { if (aiMode) exitAiMode(); openOrmTab() }}
  onopenerd={() => { if (aiMode) exitAiMode(); openErdTab() }}
  onopenbackup={() => { if (aiMode) exitAiMode(); openBackupTab() }}
  onopendashboard={() => { if (aiMode) exitAiMode(); openDashboardTab() }}
  onopencharts={() => { if (aiMode) exitAiMode(); openChartsTab() }}
  onopendiagrams={() => { if (aiMode) exitAiMode(); openDiagramsTab() }}
  onopenSchema={() => { if (aiMode) exitAiMode(); openSchemaTab() }}
  onopensecurity={() => { if (aiMode) exitAiMode(); openSecurityTab() }}
  onopenlogs={() => { if (aiMode) exitAiMode(); openLogsTab() }}
  onopenqueries={() => { if (aiMode) exitAiMode(); openQueriesTab('history') }}
  onopenterminal={() => { if (aiMode) exitAiMode(); if (!terminalDockOpen) toggleTerminalDock() }}
  onnewterminal={() => { commandOpen = false; if (aiMode) exitAiMode(); openNewTerminalTab() }}
  onopenwhatsnew={() => { commandOpen = false; void updateDialog?.showWhatsNew?.() }}
  onsharestudio={studioShareEnabled ? () => { commandOpen = false; showStudioShare = true } : null}
  onsharedconsole={studioShare ? () => { commandOpen = false; openSharedConsole() } : null}
  onopeninsights={() => { if (aiMode) exitAiMode(); openInsightsTab() }}
  onopenadvisor={() => { if (aiMode) exitAiMode(); openAdvisorTab() }}
  onopenobjects={() => { if (aiMode) exitAiMode(); openObjectsTab() }}
  onopenormschema={() => { if (aiMode) exitAiMode(); openOrmSchemaTab() }}
  ontogglequerylog={() => { commandOpen = false; queryLogOpen = !queryLogOpen }}
  onopenextensions={() => { if (aiMode) exitAiMode(); openExtensionsTab() }}
  onopenmap={() => { if (aiMode) exitAiMode(); openMapTab() }}
  onopenredis={() => { if (aiMode) exitAiMode(); openRedisTab() }}
  {isRedis}
  isKeyValue={isKV}
  {isDynamo}
  {isDoc}
  onopendocs={() => { if (aiMode) exitAiMode(); openDocsTab() }}
  onopendynamo={() => { if (aiMode) exitAiMode(); openDynamoTab() }}
  {geoAvailable}
  {hasSchemaExplorer}
  {hasSecurity}
  {hasInsights}
  {hasAdvisor}
  onopenJsonViewer={() => { if (aiMode) exitAiMode(); openJsonTab() }}
  onfiledb={(how) => void handleFileDatabase(how)}
  onopenshortcuts={() => openShortcuts()}
  onopenmyshares={() => openSharesTab()}
  onopenkeybindings={() => { settingsSection = 'keybindings'; showSettingsModal = true }}
  ontogglesidebar={connection && !aiMode ? toggleSidebar : null}
  onback={() => goTabHistory(-1)}
  onforward={() => goTabHistory(1)}
  onopenappearance={() => { settingsSection = 'appearance'; showSettingsModal = true }}
  onopenabout={() => (showAboutModal = true)}
  onopenreport={() => (showReportIssueDialog = true)}
  oncheckupdate={() => void updateDialog?.checkNow()}
  ondockerlaunch={(dbType) => { commandOpen = false; dockerInitialDb = dbType; showDockerModal = true }}
  onopendocker={(c) => { commandOpen = false; void handleDockerConnect(c) }}
  onswitchdatabase={handleSwitchDatabase}
  {queryHistory}
  {savedQueries}
  onqueryselect={(sql) => { if (aiMode) exitAiMode(); void openQueryInEditor(sql) }}
  onopenqueryhistory={() => { if (aiMode) exitAiMode(); void openQueryHistory() }}
  onglobalsearch={() => { commandOpen = false; openSearchTab() }}
  onopennotebook={() => { commandOpen = false; openNewNotebookTab() }}
  onopennotebookfile={() => { commandOpen = false; void openNotebookFromFile() }}
  openschematimeline={() => { commandOpen = false; openSchemaTimelineTab() }}
  opendatadiff={() => { commandOpen = false; openDataDiffTab() }}
  openmigrations={() => { commandOpen = false; openMigrationsTab() }}
  openlocalservers={() => { commandOpen = false; void openLocalServers() }}
  schemaContext={aiSchemaContext}
  onaskcontinue={handleAskContinue}
/>
  {/await}
{/if}


<!-- Capture phase, deliberately - see onWindowKeydownCapture. -->
<svelte:window onkeydowncapture={onWindowKeydownCapture} onpointerdowncapture={noteEditorEngaged} />

{#if overlayWanted || overlayHeld}
  <!-- Only covers the actual connect handshake: onConnected sets `connection`
       the moment the backend confirms, which drops this overlay and lets the
       catalog (schemas/tables/counts) stream into the sidebar skeletons. -->
  <div
    class="fixed inset-0 z-50 flex flex-col items-center justify-center gap-7 bg-background"
    out:fade={{ duration: isRevealed() ? 120 : 0 }}
  >
    <!-- The ring and the label wait before they appear (ConnectOverlay's
         `delay`). A warm reconnect lands in a few hundred ms, and showing them
         at once flashed "Reconnecting" over the shell on a cold start. -->
    <!-- The hold-back is for the startup reconnect only. A switch you asked for
         unmounts the shell at once, so held back it was ~350ms of bare black. -->
    <ConnectOverlay
      verb={autoConnectVerb}
      name={autoConnectName ? shortConnLabel(autoConnectName) : ''}
      delay={autoConnectVerb === 'Reconnecting' ? 350 : 0}
      offline={autoConnectOffline}
      oncancel={() => void cancelAutoConnect()}
    />
  </div>
{/if}


<!-- The title bar. macOS: the top of the content column, so the sidebar runs
     full height beside it under the traffic lights. Windows/Linux: across the
     whole window above the sidebar (VS Code, Discord), so minimize/maximize/
     close sit at the window's real top-right corner whichever side the sidebar
     is on, and in AI mode too, which has no other window controls. -->
{#snippet titleBar()}
<TitleBar
  title={windowTitle}
  connected={!!connection}
  {aiMode}
  {aiSidebarOpen}
  ontoggleaimode={() => { if (aiMode) exitAiMode(); else openAiTab() }}
  ontoggleaisidebar={() => { if (aiMode) exitAiMode(); toggleAiSidebar() }}
  {menuActions}
  flush={connectHome && !accountPageOpen}
  sidebarOpen={sidebarOpen && !aiMode}
  savedConnection={savedConnections.find((c) => c.id === activeConnectionId) ?? null}
  {activeTab}
  connections={savedConnections}
  sidebarWidth={connection && sidebarOpen && !aiMode && !showConnectionModal && sidebarSide !== 'right' ? sidebarDockW : 0}
>
  {#snippet tabStrip()}
    {#if tabsInTitle}
      <TabBar
            tabs={barTabs}
            activeTabId={pressedTab || activeTabId}
            onselect={(id) => (tabs.some((t) => t.id === id) ? activateTab(id) : activateForeignTab(id))}
            onclose={(id) => (tabs.some((t) => t.id === id) ? closeTab(id) : closeForeignTab(id))}
            oncloseothers={(id) => { if (tabs.some((t) => t.id === id)) closeOtherTabs(id) }}
            oncloseall={closeAllTabs}
            onback={() => goTabHistory(-1)}
            onforward={() => goTabHistory(1)}
            canback={_tabBack.some((id) => tabs.some((t) => t.id === id))}
            canforward={_tabFwd.some((id) => tabs.some((t) => t.id === id))}
            onnewtab={() => { if (connection) openWelcomeTab() }}
            onclosemany={(ids, anchorId) => void closeManyTabs(ids, anchorId)}
            onduplicate={(id) => { if (tabs.some((t) => t.id === id)) void duplicateTab(id) }}
            onrename={renameTab}
            onshowsidebar={sidebarOpen || aiMode ? null : toggleSidebar}
            onresettable={(id) => { if (tabs.some((t) => t.id === id)) void resetTableTab(id) }}
            onreopenclosed={reopenLastClosedTab}
            canreopenclosed={closedTabStack.length > 0}
            onpintoggle={(id) => { if (tabs.some((t) => t.id === id)) toggleTabPin(id) }}
            onnewsql={() => { if (aiMode) exitAiMode(); openNewSqlTab() }}
          />
    {/if}
  {/snippet}
</TitleBar>
{/snippet}

<div class="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background">
{#if !IS_MAC}{@render titleBar()}{/if}
<div class="flex min-h-0 flex-1 overflow-hidden" data-studio-body>
  {#if connection}
    <!-- Sidebar dock. Navigation between pages/views now lives in the ⌘P
         "Go to page" palette, so there's no activity rail, the sidebar just
         hosts the tables list. Hidden on Ctrl+B and in AI mode. -->
    <div
      bind:this={sidebarDockEl}
      class="flex min-h-0 shrink-0 flex-col"
      class:order-last={sidebarSide === 'right'}
      style={sidebarOpen && !aiMode ? '' : 'display:none'}
      use:exactWidth={(w) => (sidebarDockW = w)}
    >
    {#if sidebarEverOpened}
    <div
      class="flex min-h-0 flex-1"
      style={sidebarOpen && !aiMode ? '' : 'display:none'}
      inert={!sidebarOpen || aiMode || undefined}
    >
      <svelte:boundary onerror={(e) => console.error('[sidebar] crashed:', e)}>
        {#snippet failed(err, reset)}
          <div class="flex h-full w-[13.75rem] shrink-0 flex-col items-center justify-center gap-3 border-r border-border/50 bg-sidebar p-4 text-center">
            <AlertTriangle class="size-5 text-destructive" />
            <p class="text-ui-xs font-medium text-muted-foreground">Sidebar error</p>
            <p class="max-w-full break-words font-mono text-ui-3xs text-muted-foreground">{String(/** @type {any} */ (err)?.message ?? err)}</p>
            <button
              type="button"
              class="rounded-md border border-border bg-muted/40 px-2.5 py-1 text-ui-xs font-medium transition-colors hover:bg-accent"
              onclick={reset}
            >Reload</button>
          </div>
        {/snippet}
      <Sidebar
        aiInTab={$appAiInTab}
        aiTabActive={activeTab?.kind === 'ai'}
        aiChatId={aiChatId}
        aiChatMatch={aiChatMatch}
        onopenaichat={openAiChat}
        onopensettings={() => (showSettingsModal = true)}
        onopenlabs={() => { settingsSection = 'labs'; showSettingsModal = true }}
        onopenshortcuts={() => openShortcuts()}
        oncheckupdates={() => void updateDialog?.checkNow?.()}
        {checkingUpdate}
        updateState={statusBarUpdateReady ? 'ready' : statusBarHasUpdate ? 'available' : ''}
        tableNav={activeTab?.kind === 'table' && !!activeTable}
        bind:openFindReplace={sidebarOpenFindReplace}
        bind:showTablesTab={sidebarShowTables}
        frColumns={columns}
        frRows={rows}
        frPrimaryKey={primaryKey}
        frForeignKeys={foreignKeys}
        frTableName={activeTable}
        frEnabled={findReplaceEnabled && !!activeTable && columns.length > 0}
        onfindreplaceapply={handleFindReplaceApply}
        onrevealcell={(rowIdx, colIdx) => {
          // A match is a cell, and the point of the panel living beside the grid
          // is that clicking one takes you to it.
          if (dataViewMode !== 'table') dataViewMode = 'table'
          void tick().then(() => tableFocusCell(rowIdx, colIdx))
        }}
        connectionName={connection ? (connection.name || connection.database || connection.host || connection.filePath || 'Connected') : ''}
        {navSidebarPanel}
        connections={savedConnections}
        activeConnectionId={connection?.id ?? ''}
        connectingId={switchingToId}
        onswitchconnection={(c) => { if (aiMode) exitAiMode(); void handleSwitchDatabase(c) }}
        onaddconnection={() => { showConnectionModal = true }}
        onnewconnection={() => { showConnectionModal = true }}
        onremoveconnection={(id) => { removeConnection(id, { undoable: true }); handleConnectionRemoved(id) }}
        oneditconnection={(c) => { connectionModalEditId = c.id; showConnectionModal = true }}
        onsetconnectiongroup={(id, group) => { savedConnections = setConnectionGroup(id, group) }}
        onconnectionmeta={(list) => { savedConnections = list }}
        ondisconnectconnection={() => handleDisconnect()}
        {keptTrees}
        onopenkepttable={(k, sc, n) => void openKeptTable(k, sc, n)}
        onopenextensiondetail={(ext) => openExtensionDetailTab(ext)}
        side={sidebarSide}
        onmoveside={moveSidebar}
        {schemas}
        {tables}
        bind:activeSchema
        activeTable={isDoc ? (docQualified ? docCollection.slice(docCollection.indexOf('.') + 1) : docCollection) || null : isDynamo ? dynamoTable || null : activeTable}
        {activeView}
        {tableFilter}
        {loadingTables}
        onschemachange={handleSchemaChange}
        ontableselect={handleTableSelect}
        sqlTables={!isKV}
        tablesLabel={docAdapter?.noun.collections ?? ''}
        ontablefilter={(v) => (tableFilter = v)}
        onrefresh={handleRefresh}
        {connection}
        onswitchdatabase={requestDatabaseSwitch}
        onswitchdatabasenow={switchDatabaseNow}
        onnewdatabase={() => (showCreateDbDialog = true)}
        onrenamedatabase={({ name, existing }) => openDbNameDialog({ mode: 'rename', name, existing })}
        onduplicatedatabase={({ name, existing }) => openDbNameDialog({ mode: 'duplicate', name, existing })}
        ondropdatabase={(args) => void requestDropDatabase(args)}
        ondatabaseinfo={(args) => void openDatabaseInfo(args)}
        onterminatedbsessions={(args) => void terminateDbSessions(args)}
        {databasesRefreshKey}
        onnewtable={openNewTable}
        onnewschema={() => (showCreateSchemaDialog = true)}
        ontruncatetable={handleTruncateTable}
        ondroptable={(t, c, k) => void handleDropTable(t, c, k)}
        onviewddl={(t) => void handleViewDdl(t)}
        onviewstructure={(t) => void openTableStructure(t)}
        onexportsql={(t) => void handleExportSql(t)}
        onexportdata={(t) => void handleExportData(t)}
        onimportdata={isKV ? null : async (t) => { if (aiMode) exitAiMode(); await openTableTab(activeSchema, t); importDataOpen = true }}
        onopeninconsole={handleOpenTableInConsole}
        onopenobjectsql={openObjectSql}
        ongeneratesql={handleGenerateSql}
        onopentableerd={(t) => { if (aiMode) exitAiMode(); openErdTab(t) }}
        oncountrows={(t) => void handleCountRows(t)}
        oncopycolumns={(t) => void handleCopyColumns(t)}
        openTables={tabs.filter((t) => t.kind === 'table' && t.state && /** @type {any} */ (t.state).schema === activeSchema).map((t) => /** @type {any} */ (t.state).table)}
        onclosetable={(name) => {
          const tab = findTableTab(tabs, activeSchema, name)
          if (tab) void closeTab(tab.id)
        }}
        {recentTabs}
        onrecentselect={(schema, table) => { if (aiMode) exitAiMode(); void openTableTab(schema, table) }}
        onrecentremove={(schema, table) => {
          if (persistConnectionId) {
            removeRecentTab(persistConnectionId, schema, table)
            refreshRecentTabs()
          }
        }}
        onrecentclear={() => {
          if (persistConnectionId) {
            const undo = clearRecentTabs(persistConnectionId)
            refreshRecentTabs()
            if (undo) offerUndo('Recent tables cleared', '', () => { undo(); refreshRecentTabs() })
          }
        }}
        queriesCount={savedQueries.length}
      >
        {#snippet queriesPanel()}
          {#await import('./SidebarQueries.svelte') then { default: SidebarQueries }}
          <SidebarQueries
            connectionId={persistConnectionId}
            queries={savedQueries}
            activeId={activeSavedQuery?.id ?? null}
            onopen={(q) => { if (aiMode) exitAiMode(); void openSavedQuery(q) }}
            onrun={(q) => { if (aiMode) exitAiMode(); void runSavedQuery(q) }}
            onnew={(folderId) => { if (aiMode) exitAiMode(); void newSavedQuery(folderId) }}
            onrefresh={refreshQueryStores}
          />
          {/await}
        {/snippet}
      </Sidebar>
      </svelte:boundary>
    </div>
    {/if}
    </div>
  {/if}

  <!-- Everything right of the sidebar: title row, content, status bar. The
       sidebar is its own full-height column (T3), so its edge runs unbroken. -->
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
{#if !aiMode && IS_MAC}{@render titleBar()}{/if}
  <div class="relative flex min-h-0 flex-1 overflow-hidden" data-studio-panel>
  <main class={cn("relative flex min-h-0 min-w-0 flex-1 flex-col bg-panel", terminalDockMoving && "overflow-hidden")} data-studio-region="main">
    {#if accountPageOpen && !connection}
      <div class="absolute inset-0 z-30 flex flex-col bg-panel">
        <div class="flex h-9 shrink-0 items-center border-b border-border/50 px-2">
          <button type="button" class="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-ui-xs text-muted-foreground hover:bg-accent hover:text-foreground" onclick={() => (accountPageOpen = false)}>
            <ArrowLeft class="size-3.5 shrink-0" /> Back
          </button>
        </div>
        {#await import('./AccountPage.svelte')}<TabLoading />{:then { default: AccountPage }}
          <AccountPage />
        {/await}
      </div>
    {/if}
    {#snippet tabError(/** @type {unknown} */ error, /** @type {() => void} */ reset)}
      <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
        <AlertTriangle class="size-8 text-destructive" />
        <div class="flex flex-col gap-1">
          <p class="text-ui-sm font-medium text-foreground">This view hit an error</p>
          <p class="max-w-md break-words font-mono text-ui-xs text-muted-foreground">
            {error instanceof Error ? error.message : String(error)}
          </p>
        </div>
        <button
          type="button"
          class="rounded-md border border-border bg-muted/40 px-3 py-1.5 text-ui-xs font-medium transition-colors hover:bg-accent hover:text-foreground"
          onclick={reset}
        >
          Reload this view
        </button>
      </div>
    {/snippet}

    <!-- With no connection the connect page covers this (ConnectionModal, `home`). -->
    {#if connection}
      <!-- Full-window AI chat, kept mounted after first open so state is preserved -->
      {#if aiEverOpened}
        <div
          class={aiMode ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={!aiMode}
        >
          {#await import('./AiChat.svelte')}<TabLoading />{:then { default: AiChat }}
            <svelte:boundary failed={tabError}>
            <AiChat
              bind:this={aiFullRef}
              externalToggle
              schemaContext={{ ...aiSchemaContext, activeTable: null, columns: [], primaryKey: [], foreignKeys: [] }}
              connectionId={aiChatId}
              chatMatch={aiChatMatch}
              database={connection?.database ?? ''}
              connectionConfig={connection}
              isActive={aiMode}
              mode="full"
              onexit={exitAiMode}
              onopensettings={() => (showSettingsModal = true)}
              onopenshortcuts={() => openShortcuts()}
              onwritesql={(sql) => void handleAiWriteSql(sql)}
              onopenmodelsettings={() => (showAiModelSettings = true)}
              onopendiagramspage={() => { exitAiMode(); openDiagramsTab() }}
              onschemadirty={reloadAfterAiDdl}
              onsqlran={(sql) => void refreshAfterSql(sqlRunEffects(sql))}
            />
            </svelte:boundary>
          {/await}
        </div>
      {/if}

      {#if aiMode}
        <!-- AI mode: tabs + content hidden above via always-mounted block -->
      {:else}

      <!-- Split-pane workspace. A single group renders exactly like the classic
           single-tab layout (the sole focused leaf renders `sharedContent`);
           splitting adds sibling panes. -->
      {#if paneRoot}
        <PaneLayout
          node={paneRoot}
          focusedGroupId={activeGroupId}
          multiPane={paneCount > 1}
          {dropTarget}
          renderGroup={groupPane}
          onresize={handlePaneResize}
          onfocusgroup={(gid) => void focusGroup(gid)}
        />
      {:else}
        <!-- One tab: the title row already names it, so no strip repeating it
             (T3 has one row). A second tab brings the strip back. -->
        {#if tabBarVisible && !tabsInTitle}
          <TabBar
            tabs={barTabs}
            activeTabId={pressedTab || activeTabId}
            onselect={(id) => (tabs.some((t) => t.id === id) ? activateTab(id) : activateForeignTab(id))}
            onclose={(id) => (tabs.some((t) => t.id === id) ? closeTab(id) : closeForeignTab(id))}
            oncloseothers={(id) => { if (tabs.some((t) => t.id === id)) closeOtherTabs(id) }}
            oncloseall={closeAllTabs}
            onback={() => goTabHistory(-1)}
            onforward={() => goTabHistory(1)}
            canback={_tabBack.some((id) => tabs.some((t) => t.id === id))}
            canforward={_tabFwd.some((id) => tabs.some((t) => t.id === id))}
            onnewtab={() => { if (connection) openWelcomeTab() }}
            onclosemany={(ids, anchorId) => void closeManyTabs(ids, anchorId)}
            onduplicate={(id) => { if (tabs.some((t) => t.id === id)) void duplicateTab(id) }}
            onrename={renameTab}
            onshowsidebar={sidebarOpen || aiMode ? null : toggleSidebar}
            onresettable={(id) => { if (tabs.some((t) => t.id === id)) void resetTableTab(id) }}
            onreopenclosed={reopenLastClosedTab}
            canreopenclosed={closedTabStack.length > 0}
            onpintoggle={(id) => { if (tabs.some((t) => t.id === id)) toggleTabPin(id) }}
            onnewsql={() => { if (aiMode) exitAiMode(); openNewSqlTab() }}
          />
        {/if}
        {@render sharedContent()}
      {/if}

      {#snippet groupPane(/** @type {import('$lib/pane-layout.js').GroupNode} */ group, /** @type {boolean} */ isFocused)}
        {#if tabBarVisible && !tabsInTitle}
          <!-- One pane: the same bar as without panes, so Labs' other open
               databases show their tabs here too. Split, each pane lists its own. -->
          <TabBar
            tabs={paneCount <= 1 && barTabs.some((t) => t.foreign) ? barTabs : group.tabIds.map((id) => tabsById.get(id)).filter(Boolean)}
            activeTabId={pressedTab || group.activeTabId}
            onselect={(id) => (tabs.some((t) => t.id === id) ? void focusTabInGroup(group.id, id) : void activateForeignTab(id))}
            onclose={(id) => (tabs.some((t) => t.id === id) ? void closeTabInGroup(group.id, id) : closeForeignTab(id))}
            oncloseothers={(id) => { if (tabs.some((t) => t.id === id)) closeOtherTabs(id) }}
            oncloseall={closeAllTabs}
            onback={() => goTabHistory(-1)}
            onforward={() => goTabHistory(1)}
            canback={_tabBack.some((id) => tabs.some((t) => t.id === id))}
            canforward={_tabFwd.some((id) => tabs.some((t) => t.id === id))}
            onnewtab={() => { if (connection) openWelcomeTab() }}
            onclosemany={(ids, anchorId) => void closeManyTabs(ids, anchorId)}
            onduplicate={(id) => { if (tabs.some((t) => t.id === id)) void duplicateTab(id) }}
            onrename={renameTab}
            onshowsidebar={sidebarOpen || aiMode ? null : toggleSidebar}
            onresettable={(id) => { if (tabs.some((t) => t.id === id)) void resetTableTab(id) }}
            onreopenclosed={reopenLastClosedTab}
            canreopenclosed={closedTabStack.length > 0}
            onpintoggle={(id) => { if (tabs.some((t) => t.id === id)) toggleTabPin(id) }}
            onnewsql={() => { if (aiMode) exitAiMode(); openNewSqlTab() }}
            ondragtabstart={(id) => { if (tabs.some((t) => t.id === id)) beginTabDrag(id) }}
            ondragtabmove={(x, y) => moveTabDrag(x, y)}
            ondragtabend={() => endTabDrag()}
          />
        {/if}
        {#if isFocused}
          {@render sharedContent()}
        {:else}
          {#await import('./PaneSnapshot.svelte') then { default: PaneSnapshot }}
            <PaneSnapshot tab={tabsById.get(group.activeTabId ?? '') ?? null} toolbarSpacer={tableToolbarVisible} connectionId={persistConnectionId} {schemas} />
          {/await}
        {/if}
      {/snippet}

      {#snippet sharedContent()}
      {#if activeTab?.kind === 'ai'}
        <!-- AI in a tab: drawn by the kept-alive block below -->
      {:else if activeTab?.kind === 'schema'}
        <svelte:boundary failed={tabError}>
          {#await import('./SchemaPage.svelte')}<TabLoading />{:then { default: SchemaPage }}
            <SchemaPage
              schema={activeSchema}
              connectionType={connection?.type ?? null}
              {indexes}
              {enums}
              {triggers}
              {sequences}
              {tables}
              loading={loadingTables}
              active={activeTab?.kind === 'schema'}
              onrefresh={async () => { await loadSchemas(); await loadTables({ force: true }) }}
              onopensql={openObjectSql}
            />
          {/await}
        </svelte:boundary>
      {/if}

      <!-- Schema as ORM code - mount once, keep alive -->
      {#if ormSchemaEverOpened}
        <div
          class={activeTab?.kind === 'orm-schema' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'orm-schema' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./OrmSchemaPage.svelte')}<TabLoading />{:then { default: OrmSchemaPage }}
              <OrmSchemaPage schema={activeSchema} dbType={connection?.type ?? 'postgres'} connectionId={persistConnectionId} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Security tab - mount once, keep alive -->
      {#if securityEverOpened}
        <div
          class={activeTab?.kind === 'security' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'security' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./SecurityPage.svelte')}<TabLoading />{:then { default: SecurityPage }}
              <SecurityPage bind:this={securityPageRef} active={activeTab?.kind === 'security'} connectionType={connection?.type ?? null} connectionId={persistConnectionId ?? ''} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Backup tab -->
      {#if backupEverOpened}
        <div
          class={activeTab?.kind === 'backup' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'backup' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./BackupPage.svelte')}<TabLoading />{:then { default: BackupPage }}
              <BackupPage dbType={dbType} activeSchema={activeSchema} {schemas} savedConnection={savedConnections.find((c) => c.id === activeConnectionId) ?? null} tables={tables.filter((t) => !/view|foreign/i.test(t.kind ?? '')).map((t) => ({ name: t.name, rowCount: t.rowCount }))} onrestored={async () => { await loadSchemas(); await loadTables({ force: true }); bumpObjects() }} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- AI chat tab - mount once, keep alive so a reply keeps streaming
           while you look at a table. Its chats are listed in the sidebar. -->
      {#if aiTabEverOpened && $appAiInTab}
        <div
          class={activeTab?.kind === 'ai' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'ai' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./AiChat.svelte')}<TabLoading />{:then { default: AiChat }}
              {#each aiInstances as inst (inst.key)}
              {@const primary = inst.key === aiPrimaryKey}
              <div class={primary ? 'flex min-h-0 flex-1 flex-col' : 'hidden'} inert={!primary || undefined}>
              <AiChat
                bind:this={aiTabRefs[inst.key]}
                listInSidebar
                {primary}
                backgroundBusy={primary ? aiBackgroundBusy : []}
                initialRequest={inst.initialRequest}
                listVersion={primary ? aiListVersion : 0}
                onhandoff={(req) => aiHandoff(inst.key, req)}
                onbusychange={(convId, busy) => aiBusyChange(inst.key, convId, busy)}
                schemaContext={{ ...aiSchemaContext, activeTable: null, columns: [], primaryKey: [], foreignKeys: [] }}
                connectionId={aiChatId}
                chatMatch={aiChatMatch}
                database={connection?.database ?? ''}
                connectionConfig={connection}
                isActive={primary && activeTab?.kind === 'ai'}
                mode="full"
                onwritesql={(sql) => void handleAiWriteSql(sql)}
                onopenmodelsettings={() => (showAiModelSettings = true)}
                onopendiagramspage={openDiagramsTab}
                onschemadirty={reloadAfterAiDdl}
              onsqlran={(sql) => void refreshAfterSql(sqlRunEffects(sql))}
              />
              </div>
              {/each}
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Logs tab - mount once, keep alive -->
      {#if logsEverOpened}
        <div
          class={activeTab?.kind === 'logs' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'logs' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./LogsPage.svelte')}<TabLoading />{:then { default: LogsPage }}
              <LogsPage active={activeTab?.kind === 'logs'} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Terminal tab - mounted only while the tab exists: closing the tab
           unmounts the page, which kills its psql (and frees the connection). -->
      <!-- One page per terminal tab, each its own session: a second psql runs
           beside the first, and closing a tab ends only its own. -->
      {#each tabs.filter((t) => t.kind === 'terminal') as tt (tt.id)}
        <div
          class={activeTabId === tt.id ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTabId !== tt.id || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./TerminalPage.svelte')}<TabLoading />{:then { default: TerminalPage }}
              <TerminalPage active={activeTabId === tt.id} {connection} {dbType} getHints={buildSqlHints} onnew={openNewTerminalTab} />
            {/await}
          </svelte:boundary>
        </div>
      {/each}

      <!-- Instance Insights tab - mount once, keep alive -->
      {#if insightsEverOpened}
        <div
          class={activeTab?.kind === 'insights' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'insights' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./InstanceInsightsPage.svelte')}<TabLoading />{:then { default: InstanceInsightsPage }}
              <InstanceInsightsPage active={activeTab?.kind === 'insights'} connectionName={connection?.name ?? connection?.database ?? ''} {dbType} connectionId={persistConnectionId ?? ''} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- VACUUM. Lazy like every other page, so an easter egg nobody has found
           costs nothing in the bundle they downloaded. -->
      {#if golfEverOpened}
        <div
          class={activeTab?.kind === 'golf' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'golf' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./VacuumGame.svelte')}<TabLoading />{:then { default: VacuumGame }}
              <VacuumGame />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Advisor tab - mount once, keep alive. Teardown-eligible: it re-scans on
           reopen, so nothing the user typed is lost by unmounting it. -->
      {#if advisorEverOpened}
        <div
          class={activeTab?.kind === 'advisor' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'advisor' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./AdvisorPage.svelte')}<TabLoading />{:then { default: AdvisorPage }}
              <AdvisorPage connectionId={persistConnectionId} onopensql={(sql) => void openQueryInEditor(sql)} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Database Objects tab - mount once, keep alive -->
      {#if objectsEverOpened}
        <div
          class={activeTab?.kind === 'objects' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'objects' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./ObjectsPage.svelte')}<TabLoading />{:then { default: ObjectsPage }}
              <ObjectsPage
                bind:focusSearch={objectsFocusSearch}
                connectionId={persistConnectionId ?? ''}
                active={activeTab?.kind === 'objects'}
                connectionType={connection?.type ?? null}
                onopen={({ schema, name }) => void openTableTab(schema || activeSchema, name)}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Redis keyspace tab - mount once, keep alive -->
      {#if redisEverOpened}
        <div
          class={activeTab?.kind === 'redis' ? 'flex min-h-0 flex-1' : 'hidden'}
          inert={activeTab?.kind !== 'redis' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./RedisKeyspacePage.svelte')}<TabLoading />{:then { default: RedisKeyspacePage }}
              <RedisKeyspacePage active={activeTab?.kind === 'redis'} {connection} live={liveEnabled} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- DynamoDB tables tab - mount once, keep alive -->
      {#if dynamoEverOpened}
        <div
          class={activeTab?.kind === 'dynamodb' ? 'flex min-h-0 flex-1' : 'hidden'}
          inert={activeTab?.kind !== 'dynamodb' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./DynamoPage.svelte')}<TabLoading />{:then { default: DynamoPage }}
              <DynamoPage
                active={activeTab?.kind === 'dynamodb'}
                {connection}
                table={dynamoTable}
                onopensql={(sql, table) => { if (aiMode) exitAiMode(); openSqlTabWith(sql, table ? `PartiQL · ${table}` : 'PartiQL') }}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Document browser tabs (MongoDB, CouchDB, Elasticsearch, Firestore,
           Cassandra...), one per collection, each mounted once and kept alive
           so switching back keeps its page, filters and scroll. -->
      {#if docsEverOpened && docAdapter}
        {#each tabs.filter((t) => t.kind === 'docs') as dt (dt.id)}
          {@const on = activeTab?.id === dt.id}
          <div
            class={on ? 'flex min-h-0 flex-1' : 'hidden'}
            inert={!on || undefined}
          >
            <svelte:boundary failed={tabError}>
              {#await import('./DocBrowser.svelte')}<TabLoading />{:then { default: DocBrowser }}
                {#key dbType}
                  <DocBrowser
                    active={on}
                    live={liveEnabled}
                    {connection}
                    adapter={docAdapter}
                    collection={/** @type {any} */ (dt).collection ?? ''}
                    where={docWhere}
                    collectionCount={loadingTables ? -1 : tables.length}
                    onopensql={(text, coll) => { if (aiMode) exitAiMode(); openSqlTabWith(text, coll ? `${docAdapter.consoleLabel} · ${coll}` : docAdapter.consoleLabel) }}
                  />
                {/key}
              {/await}
            </svelte:boundary>
          </div>
        {/each}
      {/if}

      <!-- Map tab - mount once, keep alive (holds viewport + fetched features) -->
      {#if mapEverOpened}
        <div
          class={activeTab?.kind === 'map' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'map' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./MapPage.svelte')}<TabLoading />{:then { default: MapPage }}
              <MapPage connectionId={persistConnectionId ?? ''} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Extensions tab - mount once, keep alive -->
      {#if extensionsEverOpened}
        <div
          class={activeTab?.kind === 'extensions' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'extensions' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./ExtensionsPage.svelte')}<TabLoading />{:then { default: ExtensionsPage }}
              <ExtensionsPage />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Extension detail tab, one per extension, rendered on demand -->
      {#if activeTab?.kind === 'extension-detail'}
        {#key activeTab.id}
          <div class="flex min-h-0 flex-1 flex-col">
            <svelte:boundary failed={tabError}>
              {#await import('./ExtensionsPage.svelte')}<TabLoading />{:then { default: ExtensionsPage }}
                <ExtensionsPage initialExtensionId={activeTab.state?.extensionId ?? ''} />
              {/await}
            </svelte:boundary>
          </div>
        {/key}
      {/if}

      <!-- Queries tab: history, saved queries and saved charts. Mounts while active. -->
      {#if activeTab?.kind === 'queries'}
        <div class="flex min-h-0 flex-1 flex-col">
          <svelte:boundary failed={tabError}>
            {#await import('./QueriesPage.svelte')}<TabLoading />{:then { default: QueriesPage }}
              <QueriesPage
                bind:view={queriesView}
                history={queryHistory}
                saved={savedQueries}
                connectionName={connection?.name ?? ''}
                onopen={(sql) => void openQueryInEditor(sql)}
                onrun={async (sql) => { await openQueryInEditor(sql); await tick(); sqlConsoleRef?.runEditor?.() }}
                onrefresh={refreshQueryStores}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Shared links tab: mounts while active, and reloads each time it is shown -->
      {#if activeTab?.kind === 'shares'}
        <div class="flex min-h-0 flex-1 flex-col">
          <svelte:boundary failed={tabError}>
            {#await import('./SharesPage.svelte')}<TabLoading />{:then { default: SharesPage }}
              <SharesPage />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Keyboard shortcuts tab: light, so it mounts while it is the active tab only -->
      {#if activeTab?.kind === 'shortcuts'}
        <div class="flex min-h-0 flex-1 flex-col">
          <svelte:boundary failed={tabError}>
            {#await import('./KeyboardShortcutsPage.svelte')}<TabLoading />{:then { default: KeyboardShortcutsPage }}
              <KeyboardShortcutsPage />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- License tab, rarely opened, no keep-alive needed -->
      {#if activeTab?.kind === 'license'}
        <div class="flex min-h-0 flex-1 flex-col">
          <svelte:boundary failed={tabError}>
            {#await import('./AccountPage.svelte')}<TabLoading />{:then { default: AccountPage }}
              <AccountPage />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- JSON Viewer tab - mount once, keep alive -->
      {#if jsonEverOpened}
        <div
          class={activeTab?.kind === 'json' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'json' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./JsonViewerPage.svelte')}<TabLoading />{:then { default: JsonViewerPage }}
              <JsonViewerPage active={activeTab?.kind === 'json'} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Charts tab - mount once, keep alive -->
      {#if chartsEverOpened}
        <div
          class={activeTab?.kind === 'charts' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'charts' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./ChartsPage.svelte')}<TabLoading />{:then { default: ChartsPage }}
              <ChartsPage
                {connection}
                onrunsql={(sql) => { if (aiMode) exitAiMode(); void openQueryInEditor(sql) }}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Diagrams tab - mount once, keep alive -->
      {#if diagramsEverOpened}
        <div
          class={activeTab?.kind === 'diagrams' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'diagrams' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./DiagramsPage.svelte')}<TabLoading />{:then { default: DiagramsPage }}
              <DiagramsPage {connection} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Dashboard tab - mount once, keep alive -->
      {#if dashboardEverOpened}
        <div
          class={activeTab?.kind === 'dashboard' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'dashboard' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./DashboardPage.svelte')}<TabLoading />{:then { default: DashboardPage }}
              <DashboardPage {connection} active={activeTab?.kind === 'dashboard'} onopensqleditor={openSqlTab} onopensql={(sql, title) => openSqlTabWith(sql, title)} />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Schema diagram tab -->
      {#if erdEverOpened}
        <div
          class={activeTab?.kind === 'erd' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'erd' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./EntityRelationPage.svelte')}<TabLoading />{:then { default: EntityRelationPage }}
              <EntityRelationPage
                bind:this={erdTabPage}
                connectionId={persistConnectionId ?? ''}
                onopendiagrams={() => openDiagramsTab()}
                schema={activeSchema}
                {schemas}
                focusTable={erdFocusTable}
                onclearfocus={() => (erdFocusTable = '')}
                onopentable={(s, t) => void openTableTab(s, t)}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Search tab - mount once, keep alive -->
      {#if searchEverOpened}
        <div
          class={activeTab?.kind === 'search' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'search' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./SearchPage.svelte')}<TabLoading />{:then { default: SearchPage }}
              <SearchPage
                bind:focusSearch={dbSearchFocusInput}
                connectionId={persistConnectionId ?? ''}
                {tables}
                schema={activeSchema}
                dialect={dbType}
                active={activeTab?.kind === 'search'}
                {schemas}
                onopentable={(tableName, searchTerm, inSchema) => {
                  if (aiMode) exitAiMode()
                  void openTableTab(inSchema || activeSchema, tableName, { search: searchTerm })
                }}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Notebook tabs, one instance per open notebook, kept alive -->
      {#each tabs.filter((t) => t.kind === 'notebook') as nbTab (nbTab.id)}
        {@const nbState = /** @type {import('$lib/studio-tabs.js').NotebookTabState} */ (nbTab.state)}
        <div
          class={activeTab?.id === nbTab.id ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.id !== nbTab.id || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./NotebookEditor.svelte')}<TabLoading />{:then { default: NotebookEditor }}
              <NotebookEditor
                active={activeTab?.id === nbTab.id}
                notebook={nbState.notebook}
                filePath={nbState.filePath}
                dirty={nbState.dirty}
                onupdate={(updates) => updateNotebookTab(nbTab.id, updates)}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/each}

      <!-- DDL tabs, one read-only editor per open object, kept alive -->
      {#each tabs.filter((t) => t.kind === 'ddl') as ddlTab (ddlTab.id)}
        {@const ddlState = /** @type {{ ddlText: string }} */ (ddlTab.state)}
        <div
          class={activeTab?.id === ddlTab.id ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.id !== ddlTab.id || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./DdlView.svelte')}<TabLoading />{:then { default: DdlView }}
              <DdlView ddl={ddlState.ddlText} objectName={ddlTab.title.replace(/^DDL · /, '')} engine={connection?.type ?? ''} />
            {/await}
          </svelte:boundary>
        </div>
      {/each}

      <!-- Schema Timeline tab - mount once, keep alive -->
      {#if schemaTimelineEverOpened}
        <div
          class={activeTab?.kind === 'schema-timeline' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'schema-timeline' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./SchemaTimelinePage.svelte')}<TabLoading />{:then { default: SchemaTimelinePage }}
              <SchemaTimelinePage
                connectionId={persistConnectionId}
                connectionLabel={connection?.name ?? connection?.database ?? connection?.filePath ?? ''}
                dbType={dbType}
                connections={savedConnections}
                onopensql={(sql) => { if (aiMode) exitAiMode(); void openQueryInEditor(sql) }}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Migrations tab: Prisma / Drizzle, mount once, keep alive -->
      {#if migrationsEverOpened}
        <div
          class={activeTab?.kind === 'migrations' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'migrations' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./MigrationsPage.svelte')}<TabLoading />{:then { default: MigrationsPage }}
              <MigrationsPage
                connection={persistConnectionId ? { id: persistConnectionId, name: connection?.name } : null}
                family={dbType}
                schema={dbType === 'postgres' ? activeSchema : null}
                active={activeTab?.kind === 'migrations'}
                onopensql={(sql, title) => openSqlTabWith(sql, title)}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- Data Diff tab - mount once, keep alive -->
      {#if dataDiffEverOpened}
        <div
          class={activeTab?.kind === 'data-diff' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'data-diff' || undefined}
        >
          <svelte:boundary failed={tabError}>
            {#await import('./DataDiffPage.svelte')}<TabLoading />{:then { default: DataDiffPage }}
              <DataDiffPage
                bind:this={dataDiffPageRef}
                {schemas}
                {tables}
                activeSchema={activeSchema}
                connections={savedConnections}
                currentConnectionId={persistConnectionId}
              />
            {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- ORM tab: mount once, keep alive so Monaco is not destroyed on tab switch -->
      {#if ormEverOpened}
        <div
          class={activeTab?.kind === 'orm' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'orm' || undefined}
        >
          <svelte:boundary failed={tabError}>
          {#await import('./OrmRunner.svelte')}<TabLoading />{:then { default: OrmRunner }}
          <OrmRunner
            bind:this={ormRunnerRef}
            bind:code={ormCode}
            bind:mode={ormMode}
            columns={ormColumns}
            rows={ormRows}
            loading={ormLoading}
            error={ormError}
            queryMs={ormQueryMs}
            schemaHints={sqlSchemaHints}
            onrun={(d) => void runOrm(d)}
            onmodi={() => { if (connection) toggleAiSidebar() }}
            onmodw={() => closeActiveTab()}
            onmodn={() => { if (connection) openWelcomeTab() }}
            onmodm={cycleTheme}
            onmodt={() => { if (connection) { commandPage = 'tables'; commandOpen = true } }}
            onmodshifte={() => { if (connection) aiMode ? exitAiMode() : enterAiMode() }}
            onmodshiftd={() => { if (connection) showDisconnectDialog = true }}
            onmodaltd={() => { if (connection) void focusDataView() }}
            onsearchdb={() => { if (connection) openSearchTab() }}
          />
          {/await}
          </svelte:boundary>
        </div>
      {/if}

      <!-- SQL tab: mount once, keep alive so Monaco is not destroyed on tab switch -->
      {#if sqlEverOpened}
        <div
          class={activeTab?.kind === 'sql' ? 'flex min-h-0 flex-1 flex-col' : 'hidden'}
          inert={activeTab?.kind !== 'sql' || undefined}
        >
          <svelte:boundary failed={tabError}>
          {#await import('./SqlConsole.svelte')}<TabLoading />{:then { default: SqlConsole }}
          <SqlConsole
            bind:this={sqlConsoleRef}
            active={activeTab?.kind === 'sql'}
            engine={dbType}
            txStatus={activeTxSession ? activeTxStatus : null}
            txBusy={sqlTxBusy}
            onbegintransaction={() => void beginSqlTransaction()}
            oncommittransaction={() => void endSqlTransaction('commit')}
            onrollbacktransaction={() => void endSqlTransaction('rollback')}
            bind:sql={sqlText}
            collab={sharedConsoleOn ? sharedConsoleExt : null}
            bind:queryHistoryVisible
            {queryHistory}
            {savedQueries}
            columns={sqlColumns}
            rows={sqlRows}
            runOutcomes={sqlRunOutcomes}
            paramScope={`${persistConnectionId ?? ''}|${activeTab?.kind === 'sql' ? (/** @type {any} */ (activeTab).savedQueryId ?? activeTab.title) : ''}`}
            onrunnewtab={(sql) => void runSqlInNewTab(sql)}
            onaskai={askAiAboutSql}
            onaskaiprompt={askAiPrompt}
            windowed={sqlWindowed}
            dataVersion={sqlDataVersion}
            windowStatus={sqlWindowStatus}
            sorting={sqlSorting}
            onvisiblerange={(start, end) => sqlViewOf(activeTabId)?.visible(start, end)}
            onretrywindows={() => sqlViewOf(activeTabId)?.retry()}
            onstoredsort={(sort) => void sortStoredSqlResult(sort)}
            onloadallrows={(onprogress, opts) => sqlViewOf(activeTabId)?.readAll(onprogress, opts) ?? Promise.resolve(sqlRows)}
            queryMs={sqlQueryMs}
            message={sqlMessage}
            loading={sqlLoading}
            runningQueryId={activeSqlQueryId}
            onstoprequested={abandonSqlRunSoon}
            error={sqlError}
            multiResults={sqlMultiResults}
            schemaHints={sqlSchemaHints}
            schemaContext={aiSchemaContext}
            onrun={runSql}
            onmodk={() => { commandOpen = true }}
            onmods={() => saveActiveTabState()}
            onmodi={() => { if (connection) toggleAiSidebar() }}
            onmodw={() => closeActiveTab()}
            onmodn={() => { if (connection) openWelcomeTab() }}
            onmodm={cycleTheme}
            onmodt={() => { if (connection) { commandPage = 'tables'; commandOpen = true } }}
            onmodshifte={() => { if (connection) aiMode ? exitAiMode() : enterAiMode() }}
            onmodshiftd={() => { if (connection) showDisconnectDialog = true }}
            onmodaltd={() => { if (connection) void focusDataView() }}
            onmodshifto={() => { if (connection) openOrmTab() }}
            onsearchdb={() => { if (connection) openSearchTab() }}
            onqueryrefresh={refreshQueryStores}
            onhistoryselect={(sql) => openQueryInEditor(sql)}
            onopenqueries={(view) => openQueriesTab(view)}
            onsavequery={handleSaveQuery}
            onsaveinplace={handleSaveInPlace}
            savedQueryName={activeSavedQuery?.name ?? ''}
            tabName={activeTab?.kind === 'sql' && /** @type {any} */ (activeTab).renamed ? activeTab.title : ''}
            onfixwithai={handleFixWithAi}
            onrevertrun={revertSqlRun}
          />
          {/await}
          </svelte:boundary>
        </div>
      {/if}

      {#if tableEverOpened}
        <!-- Kept mounted behind other tabs. Leaving for an editor clears the
             table state (no table, no error), and those two branches are only
             taken on a table tab, so the hidden area keeps its grid instead of
             swapping it for the empty state and building it again on return. -->
        <div
          class={onTableTab ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden'}
          inert={!onTableTab || undefined}
        >
        <!-- The failure outranks the empty state: an error raised while the tab
             has no table selected still has to be readable, and it carries the
             only control that clears it. -->
        {#if error && onTableTab}
          <TableLoadError
            {error}
            {connectionLost}
            retrying={retryingLoad}
            onretry={() => void retryTableLoad()}
            ondismiss={() => { error = '' }}
          />
        {:else if !activeTable && onTableTab}
          <div class="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
            <p class="font-mono text-ui text-muted-foreground">
              Select a table from the sidebar or press
              <Kbd command="palette.open" size="md" />
            </p>
          </div>
        {:else}
          {#if tableViewMode === 'structure' && canShowStructure}
            {#if tableToolbarVisible}
            <TableToolbar
              bind:this={tableToolbar}
              dialect={dbType}
              bind:filterBarOpen
              bind:tableViewMode
              structureAllowed={canShowStructure}
              ontogglestructure={() => { tableViewMode = 'data'; structureColumns = [] }}
              {sidebarOpen}
              queryMs={0}
              page={1}
              pageSize={0}
              offset={0}
              total={0}
              columns={[]}
              rowSearch=""
              rowSort={null}
              rowFilters={[]}
              loading={loadingStructure}
              selectedCount={0}
              hasPrimaryKey={false}
              deleting={false}
                            onrefresh={() => void loadStructure()}
              onprev={() => {}}
              onnext={() => {}}
              {structureSearch}
              onstructuresearchchange={(v) => (structureSearch = v)}
            />
            {/if}
            {#await import('./StructureView.svelte')}<TabLoading />{:then { default: StructureView }}
              <StructureView
                schema={activeSchema}
                table={activeTable ?? ''}
                connectionType={connection?.type ?? null}
                {primaryKey}
                columns={structureColumns}
                error={structureError}
                indexes={activeTableIndexes}
                triggers={activeTableTriggers}
                {tables}
                {enums}
                columnSearch={structureSearch}
                loading={loadingStructure}
                onrefresh={() => { void loadStructure(); void reloadCatalogKind('triggers') }}
                onopensql={openObjectSql}
              />
            {/await}
          {:else}
          <!-- The diagram brings its own toolbar; the rows' search, filters and
               paging say nothing about it, and two bars stacked was the result. -->
          {#if tableToolbarVisible && dataViewMode !== 'erd'}
          <TableToolbar
            bind:this={tableToolbar}
            dialect={dbType}
            bind:filterBarOpen
            bind:tableViewMode
            bind:dataViewMode
            structureAllowed={canShowStructure}
            ontogglestructure={() => { tableViewMode = 'structure'; if (!structureColumns.length) void loadStructure() }}

            {sidebarOpen}
            {queryMs}
            {previewColumns}
            {page}
            {pageSize}
            offset={currentOffset}
            {total}
            loaded={rows.length}
            {columns}
            {rowSearch}
            {rowSort}
            {rowSortMore}
            {rowFilters}
            loading={loadingRows}
            onstopload={stopRowLoad}
            selectedCount={selected.size}
            hasPrimaryKey={primaryKey.length > 0}
            deleting={deletingRows}
                        onrefresh={loadRows}
            autoRefreshMs={activeAutoRefreshMs}
            onautorefreshchange={setActiveAutoRefresh}
            onsearchchange={handleRowSearchChange}
            onfilterschange={(f) => void handleRowFiltersChange(f)}
            {sqlFilterError}
            onsortchange={(s) => void handleRowSortChange(s)}
            onpagesizechange={(s) => void handlePageSizeChange(s)}
            onpagechange={(p) => void handlePageChange(p)}
            keysetMode={_keysetActive}
            keysetHasMore={rows.length >= effectivePageSize}
            onlimitoffsetchange={(l, o) => void handleLimitOffsetChange(l, o)}
            {infiniteScroll}
            oninfinitescrolltoggle={toggleInfiniteScroll}
            live={liveEnabled}
            {searchOptions}
            onsearchoptionschange={handleSearchOptionsChange}
            searchOptionsSupported={searchOptsSupported}
            searchOptionsSupport={searchOptsSupport}
            savedViews={savedTableViews}
            viewsEnabled={savedViewsEnabled}
            activeViewId={activeTableViewId}
            onapplyview={applySavedView}
            onresetview={resetTableView}
            onsaveview={saveCurrentTableView}
            ondeleteview={deleteSavedView}
            {findReplaceEnabled}
            onfindreplace={() => openFindReplacePanel()}
            ondeleteselected={() => stageDeleteSelectedRows()}
            onexport={handleExport}
            onshare={shareTableView}
            onimport={() => (importDataOpen = true)}
            onexportdiagram={(kind) => erdPane?.exportDiagram?.(kind)}
            onexportchart={(kind) => chartPane?.exportChart?.(kind)}
            onaddrow={() => {
              // Row insertion happens on the canvas grid - jump back to it first.
              if (dataViewMode !== 'table') dataViewMode = 'table'
              void tick().then(() => dtBeginInsertRow?.())
            }}
            onopeninsql={openTableInSqlEditor}
            onmagicword={openGolfTab}
            readonly={tableReadonly}
            {hiddenColumns}
            virtualColCount={vcolCount}
            onopenvirtualcols={() => { vcolPanelOpen = !vcolPanelOpen }}
            virtualRelColumns={virtualRelColumnsForToolbar}
            virtualExprCols={virtualExprColsForToolbar}
            ontogglevexpr={(id) => {
              const all = $virtualColumnsStore[_vcolTableKey] ?? []
              const col = all.find(c => c.id === id)
              if (col) virtualColumnsStore.patch(_vcolTableKey, id, { enabled: !col.enabled })
            }}
            onhiddencolumnschange={(next) => {
              hiddenColumns = next
              if (activeTable) saveHiddenCols(persistConnectionId, activeSchema, activeTable, next)
            }}
            onfocuscolumn={(name) => focusTableColumn?.(name)}
            onprev={async () => {
              if (page <= 1) return
              await handlePageChange(page - 1)
            }}
            onnext={async () => {
              if (!_keysetActive && total >= 0 && page * effectivePageSize >= total) return
              await handlePageChange(page + 1)
            }}
          />
          {/if}

          {#if windowed && ['json', 'text', 'chart'].includes(dataViewMode) && dataViewRows.length < rows.length}
            <p class="shrink-0 border-b border-border/60 px-3 py-1 text-ui-xs text-muted-foreground">
              Previewing {dataViewRows.length.toLocaleString()} loaded rows of {rows.length.toLocaleString()}.
              {selected.size ? 'Clear the selection before exporting the full result.' : 'Use Export for the full result.'}
            </p>
          {/if}
          <div class="flex min-h-0 min-w-0 flex-1">
            <svelte:boundary failed={tabError}>
              <!-- The grid stays mounted (hidden) in other view modes so staged
                   edits, selection and scroll position survive mode switches. -->
              <div class={dataViewMode === 'table' ? 'flex min-h-0 min-w-0 flex-1' : 'hidden'}>
              {#await loadDataTable() then { default: DataTable }}
              <DataTable
                bind:this={dataTable}
                columns={gridData.columns}
                rows={gridData.rows}
                getsqlhints={buildSqlHints}
                primaryKey={gridData.primaryKey}
                foreignKeys={gridData.foreignKeys}
                rowNumberOffset={gridData.rowNumberOffset}
                incomingForeignKeys={gridData.incomingForeignKeys}
                {referencedBy}
                onneedreferences={needReferences}
                onfetchrelatedrows={handleFetchRelatedRows}
                onfetchcellvalue={dbType === 'postgres' ? handleFetchCellValue : null}
                onloadcellvalue={dbType === 'postgres' ? handleLoadCellValue : null}
                schema={gridData.schema}
                tableName={gridData.tableName}
                connectionId={persistConnectionId}
                onrequestsearch={() => tableToolbar?.focusRowSearch?.()}
                dialect={dbType}
                indexes={gridData.indexes}
                {hiddenColumns}
                {reloadToken}
                {dataVersion}
                paintVersion={gridPaintVersion}
                expandSingleRow={expandSingleRow && $appFkAutoExpandJson}
                {windowed}
                {windowStatus}
                onvisiblerange={handleVisibleRange}
                onretrywindows={retryFailedWindows}
                columnWidthsKey={gridData.columnWidthsKey}
                loading={loadingRows}
                onstopload={stopRowLoad}
                {loadingMore}
                {infiniteScroll}
                endOfResults={gridData.endOfResults}
                filtered={gridData.filtered}
                onclearfilters={clearRowFilters}
                onloadmore={handleLoadMore}
                saving={savingCell || deletingRows || insertingRow}
                bind:selected
                bind:focusedRow
                bind:focusedCol
                bind:inspectorRow
                bind:editingCell
                bind:pendingEditCount
                bind:stagedWindows
                bind:applyEdits
                bind:copyEditsSql
                bind:resetEdits
                bind:scrollToTop={scrollTableTop}
                bind:scrollToBottom={scrollTableBottom}
                bind:scrollToLeft={scrollTableLeft}
                bind:scrollToRight={scrollTableRight}
                bind:canScrollHorizontally={tableCanScrollH}
                bind:focusColumn={focusTableColumn}
                bind:focusCell={tableFocusCell}
                peers={gridPeers}
                onpresence={studioShare ? publishGridPresence : null}
                bind:getScroll={tableGetScroll}
                bind:getExpanded={tableGetExpanded}
                bind:applyScroll={tableApplyScroll}
                bind:vcolPanelOpen
                rowSort={gridData.rowSort}
                rowSortMore={gridData.rowSortMore}
                landmarks={tableLandmarks}
                searchQuery={gridData.searchQuery}
                {searchOptions}
                onsortchange={(s) => void handleRowSortChange(s)}
                onhidecolumn={(colName) => {
                  const next = new Set(hiddenColumns)
                  next.add(colName)
                  hiddenColumns = next
                  if (activeTable) saveHiddenCols(persistConnectionId, activeSchema, activeTable, next)
                }}
                onfiltercolumn={(colName) => {
                  const newFilter = { id: crypto.randomUUID(), column: colName, op: /** @type {any} */ ('contains'), value: '', conjunct: /** @type {any} */ ('and') }
                  void handleRowFiltersChange([...rowFilters, newFilter])
                  filterBarOpen = true
                  tableToolbar?.focusLastFilter?.()
                }}
                onfilterbyvalue={(colName, value, exclude) => {
                  // `any`, not a cast inside the object below: Svelte 5.56+
                  // prints `op: /** @type */ (op)` as an invalid shorthand.
                  /** @type {any} */ let op
                  let filterValue = ''
                  if (value === null || value === undefined) {
                    op = exclude ? 'is_not_null' : 'is_null'
                  } else {
                    op = exclude ? 'neq' : 'eq'
                    filterValue = String(value)
                  }
                  const newFilter = { id: crypto.randomUUID(), column: colName, op, value: filterValue, conjunct: /** @type {any} */ ('and') }
                  void handleRowFiltersChange([...rowFilters, newFilter])
                  filterBarOpen = true
                }}
                onquickfilter={(colName, op, value) => {
                  const filterOp = /** @type {any} */ (op)
                  const newFilter = { id: crypto.randomUUID(), column: colName, op: filterOp, value: value ?? '', conjunct: /** @type {any} */ ('and') }
                  void handleRowFiltersChange([...rowFilters, newFilter])
                  filterBarOpen = true
                }}
                onsave={handleSaveCell}
                ondelete={handleDeleteRow}
                onfollowforeignkey={(d) => void handleFollowForeignKey(d)}
                oninsertrow={handleInsertRow}
                onexecutesql={handleExecuteRawDml}
                onapplychanges={ATOMIC_APPLY_ENGINES.has(dbType) ? handleApplyChanges : null}
                insertSaving={insertingRow}
                bind:beginInsertRow={dtBeginInsertRow}
                bind:stageDeleteSelected={stageDeleteSelectedRows}
                readonly={tableReadonly}
              />
              {/await}
              </div>
              {#if dataViewMode === 'json'}
                {#await import('./TableJsonView.svelte')}<TabLoading />{:then { default: TableJsonView }}
                  <TableJsonView
                    columns={dataViewColumns}
                    rows={dataViewRows}
                    tableKey={`${activeSchema}.${activeTable}`}
                  />
                {/await}
              {:else if dataViewMode === 'record'}
                <TableRecordView
                  {columns}
                  {rows}
                  {primaryKey}
                  {hiddenColumns}
                  offset={currentOffset}
                  {total}
                  readonly={tableReadonly}
                  initialIndex={focusedRow ?? 0}
                  onindexchange={(i) => (focusedRow = i)}
                  hasPrevPage={!infiniteScroll && page > 1}
                  hasNextPage={!infiniteScroll && (total < 0 || page * effectivePageSize < total)}
                  onprevpage={() => void handlePageChange(page - 1)}
                  onnextpage={() => void handlePageChange(page + 1)}
                  onsave={handleSaveCell}
                  onloadvalue={dbType === 'postgres' ? handleLoadCellValue : null}
                  {dataVersion}
                />
              {:else if dataViewMode === 'text'}
                {#await import('./TableTextView.svelte')}<TabLoading />{:then { default: TableTextView }}
                  <TableTextView columns={dataViewColumns} rows={dataViewRows} tableName={activeTable} />
                {/await}
              {:else if dataViewMode === 'chart'}
                {#await import('./ChartView.svelte')}<TabLoading />{:then { default: ChartView }}
                  <ChartView bind:this={chartPane} columns={dataViewColumns} rows={dataViewRows} connectionId={persistConnectionId} />
                {/await}
              {:else if dataViewMode === 'map'}
                <div class="flex min-h-0 min-w-0 flex-1">
                  {#await import('./MapPage.svelte')}<TabLoading />{:then { default: MapPage }}
                    <MapPage scopeSchema={activeSchema} scopeTable={activeTable ?? ''} />
                  {/await}
                </div>
              {:else if dataViewMode === 'erd'}
                <div class="flex min-h-0 min-w-0 flex-1">
                  {#await import('./EntityRelationPage.svelte')}<TabLoading />{:then { default: EntityRelationPage }}
                    <EntityRelationPage
                onopendiagrams={() => openDiagramsTab()}
                      bind:this={erdPane}
                      hostExports
                      insideTableTab
                      onback={() => (dataViewMode = 'table')}
                      schema={activeSchema}
                      {schemas}
                      focusTable={activeTable}
                      onclearfocus={() => openErdTab('')}
                      onopentable={(s, t, opts) => void openTableTab(s, t, opts)}
                    />
                  {/await}
                </div>
              {/if}
            </svelte:boundary>
            {#if dataViewMode === 'table'}
              {#if inspectorTarget}{#await import('./RowDetailPanel.svelte') then { default: RowDetailPanel }}<RowDetailPanel
                {columns}
                {rows}
                {primaryKey}
                target={inspectorTarget}
                {dataVersion}
                rowNumberOffset={gridData.rowNumberOffset}
                schema={activeSchema}
                {referencedBy}
                onopenreference={(rel, newTab) => void handleFollowForeignKey({ rowIdx: inspectorTarget?.rowIdx ?? -1, colIdx: 0, reverseRel: rel, newTab })}
                onclose={closeInspector}
                onsave={handleSaveCell}
              />{/await}{/if}
            {/if}
          </div>
          {/if}
        {/if}
        </div>
      {/if}

      {#if (!activeTab || activeTab.kind === 'welcome') && !restoringTabs}
        <NewTabPage
          {connection}
          {isDoc}
          {isDynamo}
          {isRedis}
          {isKV}
          onpalette={(page) => { commandPage = page; commandOpen = true }}
          recent={recentTabs}
          onopenrecent={(r) => void openTableTab(r.schema, r.table)}
          ondocs={openDocsTab}
          onsql={openSqlTab}
          ondynamo={openDynamoTab}
          onredis={openRedisTab}
          onterminal={() => { if (aiMode) exitAiMode(); if (!terminalDockOpen) toggleTerminalDock() }}
          onai={openAiTab}
          onsearch={openSearchTab}
          onextensions={openExtensionsTab}
          onconnect={() => (showConnectionModal = true)}
        />
      {/if}
      {/snippet}
      {/if}
    {/if}

    <!-- A dock used before is mounted ahead of time so ⌘J opens on a live
         prompt, but only once the connect has painted (or when opened). -->
    {#if connection && terminalDockEver && (terminalDockOpen || connectSettled)}
      <!-- ⌘J terminal: a hairline, then the client. No header bar; the few
           actions float at the top-right of the terminal itself. -->
      <div
        bind:this={terminalDockEl}
        class={!terminalDockShown ? 'hidden' : terminalDockOverlay ? 'absolute inset-x-0 bottom-0 z-20 flex max-h-[calc(100%-7.5rem)] flex-col bg-panel will-change-transform' : 'relative flex max-h-[calc(100%-7.5rem)] shrink-0 flex-col bg-panel'}
        style:height="{terminalDockHeight}px"
        inert={!terminalDockOpen || undefined}
      >
        <div class="absolute inset-x-0 top-0 z-20">
          <ResizeHandle
            axis="y"
            edge="start"
            onresizestart={beginTerminalDockResize}
            onresize={resizeTerminalDock}
            onresizeend={finishTerminalDockResize}
            onreset={resetTerminalDockHeight}
          />
        </div>
        <div class="absolute inset-0 flex flex-col">
          <svelte:boundary failed={tabError}>
            {#await import('./TerminalPage.svelte')}<TabLoading />{:then { default: TerminalPage }}
              <TerminalPage active={terminalDockOpen} prewarm {connection} {dbType} getHints={buildSqlHints} docked onclose={() => (terminalDockOpen = false)} onpopout={() => { terminalDockOpen = false; openNewTerminalTab() }} />
            {/await}
          </svelte:boundary>
        </div>
      </div>
    {/if}
  </main>


  {#if aiSidebarEverOpened && connection}
    <div
      bind:this={aiPanelEl}
      class={aiPanelOverlay ? 'absolute inset-y-0 right-0 z-30 flex justify-end will-change-transform' : 'flex shrink-0 justify-end'}
      style={aiPanelShown ? '' : 'display:none'}
      inert={!aiSidebarOpen || aiMode || undefined}
    >
      {#await import('./AiSidebar.svelte')}
        <div
          class="flex h-full min-h-0 shrink-0 flex-col border-l border-border/50 bg-background"
          style="width: {aiSidebarFallbackWidth}px; min-width: {aiSidebarFallbackWidth}px; max-width: {aiSidebarFallbackWidth}px"
          data-studio-region="ai-sidebar"
        >
          <TabLoading />
        </div>
      {:then { default: AiSidebar }}
        <svelte:boundary>
          {#snippet failed(err, reset)}
            <div class="flex h-full min-h-0 shrink-0 flex-col items-center justify-center gap-3 border-l border-border/50 bg-background p-4 text-center"
              style="width: {aiSidebarFallbackWidth}px; min-width: {aiSidebarFallbackWidth}px; max-width: {aiSidebarFallbackWidth}px">
              <AlertTriangle class="size-5 text-destructive" />
              <div class="space-y-1">
                <p class="text-ui-xs font-medium text-foreground">AI sidebar error</p>
                <p class="font-mono text-ui-3xs text-muted-foreground break-words">{err instanceof Error ? err.message : String(err)}</p>
              </div>
              <button
                type="button"
                class="rounded-md border border-border bg-muted/40 px-2.5 py-1 text-ui-xs font-medium transition-colors hover:bg-accent"
                onclick={reset}
              >Reload</button>
            </div>
          {/snippet}
          <AiSidebar
            bind:this={aiSidebarRef}
            schemaContext={aiSchemaContext}
            connectionId={aiChatId}
            chatMatch={aiChatMatch}
            database={connection?.database ?? ''}
            connectionConfig={connection}
            isActive={aiSidebarOpen && !aiMode}
            currentView={activeTab?.kind ?? 'welcome'}
            currentSql={sqlText}
            currentCode={ormCode}
            {ormMode}
            onclose={toggleAiSidebar}
            onexpand={() => { toggleAiSidebar(); openAiTab() }}
            onaccept={(d) => void handleAiSidebarAccept(d)}
            onopensettings={() => (showAiModelSettings = true)}
          />
        </svelte:boundary>
      {/await}
    </div>
  {/if}
  </div>

{#if queryLogOpen && connection}
  {#await import('./QueryLogConsole.svelte') then { default: QueryLogConsole }}<QueryLogConsole {activeSchema} activeTable={activeTable ?? ''} onclose={() => { queryLogOpen = false }} />{/await}
{/if}

<!-- AI mode is its own full-height layout (chat list column + conversation), like the title row the status bar steps aside. -->
{#if statusBarVisible && !aiMode}
<StatusBar
  sidebarFooter={!!connection && sidebarOpen}
  {connection}
  {connectionLost}
  {savedConnections}
  {activeConnectionId}
  queryMs={showConnectionModal ? 0 : queryMs}
  selectedCount={showConnectionModal ? 0 : selected.size}
  {pendingEditCount}
  applying={savingCell || deletingRows || insertingRow}
  onapplyedits={() => void applyEdits()}
  onresetedits={() => resetEdits({ undoable: true })}
  oncopyeditssql={() => void copyEditsSql()}
  showTableNav={activeTab?.kind === 'table' && !showConnectionModal}
  onscrolltabletop={() => scrollTableTop()}
  onscrolltablebottom={() => scrollTableBottom()}
  canScrollTableHorizontally={tableCanScrollH}
  onscrolltableleft={() => scrollTableLeft()}
  onscrolltableright={() => scrollTableRight()}
  live={liveEnabled}
  liveSupported={liveSupported && (activeTab?.kind === 'table' || activeTab?.kind === 'docs' || activeTab?.kind === 'redis')}
  {liveNative}
  ontogglelive={() => { liveEnabled = !liveEnabled }}
  onswitchconnection={handleSwitchDatabase}
  {openDatabases}
  onopendatabase={openKeptDatabase}
  {switchingTo}
  {mcpRunning}
  latencyMs={dbLatencyMs}
  {offline}
  onping={() => void pingNow()}
  hasUpdate={statusBarHasUpdate}
  updateReady={statusBarUpdateReady}
  onopenmcp={() => (showMcpPanel = true)}
  onconnect={() => (showConnectionModal = true)}
  onswitchtodb={switchToDb}
  onswitchd1database={switchD1Database}
  onswitchproviderdb={switchProviderDb}
  oncheckupdate={() => updateDialog?.checkNow()}
  onopenmodelsettings={() => (showAiModelSettings = true)}
  sidebarVisible={sidebarOpen}
  {statusBarVisible}
  {tabBarVisible}
  {tableToolbarVisible}
  ontoggleSidebar={toggleSidebar}
  ontoggletabbar={toggleTabBar}
  ontoggletabletoolbar={toggleTableToolbar}
  ontogglestatusbar={toggleStatusBar}
  {aiMode}
  onopenaimode={() => (aiMode ? exitAiMode() : openAiTab())}
  onopensettings={() => (showSettingsModal = true)}
  onopenlicense={() => openLicenseTab()}
  onopencommand={() => (commandOpen = true)}
  onopenpages={() => { commandPage = 'pages'; commandOpen = true }}
  bind:readonly={tableReadonly}
  ondisconnect={requestDisconnect}
  oncreatedatabase={createDatabase}
/>
{/if}
  </div>
</div>

<!-- Floating tab drag preview (follows the cursor during a split-pane drag) -->
{#if dragGhost}
  <div
    class="pointer-events-none fixed z-[200] -translate-x-1/2 -translate-y-1/2 rounded-md border border-border/60 bg-panel px-3 py-1.5 text-ui-xs font-medium text-foreground opacity-90 elevate-2-rim"
    style="left:{dragGhost.x}px; top:{dragGhost.y}px"
  >
    {dragGhost.title}
  </div>
{/if}

<!-- In-app confirm (window.confirm is blocked in the Tauri webview) -->
{#if confirmDialog}
  <div
    class="fixed inset-0 z-[100] flex items-center justify-center bg-black/65 p-4"
    role="alertdialog"
    aria-modal="true"
    aria-labelledby="confirm-dialog-message"
    onclick={(e) => { if (e.target === e.currentTarget) resolveConfirm(false) }}
    onkeydown={(e) => {
      if (e.key === 'Escape') { e.preventDefault(); resolveConfirm(false); return }
      // Enter on a focused button is the button's own job - this only covers the
      // case where focus is parked on the shell itself.
      if (e.key === 'Enter' && e.target === e.currentTarget) { e.preventDefault(); resolveConfirm(true) }
    }}
    tabindex="-1"
    use:focusTrap
  >
    <!-- The app's dialog frame and buttons: it was hand-built, a solid red
         button with black text inside a blue focus ring. -->
    <div class="w-full max-w-sm rounded-lg border border-border/70 bg-popover p-5 elevate-3-rim">
      <p id="confirm-dialog-message" class="text-ui-sm leading-relaxed text-foreground">{confirmDialog.message}</p>
      <div class="mt-4 flex justify-end gap-2">
        <Button variant="ghost" size="sm" onclick={() => resolveConfirm(false)}>Cancel</Button>
        <Button variant="destructive" size="sm" data-autofocus onclick={() => resolveConfirm(true)}>{confirmDialog.confirmLabel}</Button>
      </div>
    </div>
  </div>
{/if}
</div>

<QuitHint />
