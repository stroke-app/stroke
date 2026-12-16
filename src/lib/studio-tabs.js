/** @typedef {'table' | 'sql' | 'ddl' | 'welcome' | 'ai' | 'schema' | 'orm' | 'security' | 'logs' | 'extensions' | 'extension-detail' | 'backup' | 'json' | 'charts' | 'dashboard' | 'erd' | 'reltree' | 'diagrams' | 'search' | 'notebook' | 'schema-timeline' | 'data-diff' | 'migrations' | 'insights' | 'objects' | 'redis' | 'dynamodb' | 'docs' | 'license' | 'orm-schema' | 'map' | 'advisor' | 'golf' | 'terminal' | 'shortcuts' | 'shares' | 'queries'} StudioTabKind */

import { cloneSelection } from './row-selection.js'
import { loadDefaultPageSize } from '$lib/table-query.js'

/** @typedef {import('$lib/table-query.js').TableSort} TableSort */
/** @typedef {import('$lib/table-query.js').TableFilter} TableFilter */
/** @typedef {import('$lib/foreign-key-nav.js').ForeignKeyInfo} ForeignKeyInfo */

/** @typedef {object} TableTabState
 * @property {string} schema
 * @property {string | null} table
 * @property {'table' | 'view' | 'materialized_view' | 'foreign_table'} [tableKind]
 * @property {number} page
 * @property {number} pageSize
 * @property {string} rowSearch
 * @property {TableSort | null} rowSort
 * @property {TableFilter[]} rowFilters
 * @property {Array<{ name: string, dataType?: string }>} columns
 * @property {string[]} primaryKey
 * @property {ForeignKeyInfo[]} foreignKeys
 * @property {unknown[][]} rows
 * @property {number} total
 * @property {number} queryMs
 * @property {boolean} loadingRows
 * @property {string} error
 * @property {import('./row-selection.js').RowSelection} selected
 * @property {number | null} focusedRow
 * @property {number | null} [focusedCol] - focused column, in *visible* column space
 * @property {number | null} inspectorRow
 * @property {{ rowIdx: number, colIdx: number, draft: string, original: string } | null} editingCell
 * @property {boolean} savingCell
 * @property {Set<string>} hiddenColumns
 * @property {boolean} filterBarOpen
 * @property {'table' | 'json' | 'record' | 'text' | 'chart' | 'erd'} [dataViewMode]
 * @property {'data' | 'structure'} [tableViewMode] - data grid vs the structure editor
 * @property {unknown[]} [structureColumns] - the structure editor's rows for THIS table
 * @property {string} [structureSearch]
 * @property {number} [scrollLeft]
 * @property {number} [scrollTop]
 * @property {number[]} [expandedRows] - row indices with an open inline detail panel; restored in background/snapshot panes
 * @property {boolean} [expandSingleRow] - opened by following a foreign key: the one row it lands on opens as JSON
 * @property {boolean} [windowedHead] - result set is browsed in windows (huge/heavy result); `rows` lives outside the reactive tree
 * @property {number[]} [windowedLoaded] - window indices resident when the tab was last left
 * @property {number} [windowRows] - rows per window, measured from the payload when the view was built
 * @property {number} [windowBase] - absolute row offset the windowed view starts at
 * @property {number} [windowCount] - rows the windowed view covers
 * @property {number} [windowBytesPerRow] - measured payload per row
 * @property {boolean} [evicted] - rows were dropped while the tab sat cold; columns and total were kept, so it refetches rows only
 * @property {{ sortColumn: string, sortDirection: string, sorts: Array<{column:string,direction:string}> } | null} [windowOrder] - the one total order every window of this view slices
 */

/** @typedef {object} SqlTabState
 * @property {string} sqlText
 * @property {Array<{ name: string, dataType?: string }>} sqlColumns
 * @property {unknown[][]} sqlRows
 * @property {number} sqlQueryMs
 * @property {string} sqlMessage
 * @property {boolean} sqlLoading
 * @property {string} sqlError
 */

/** @typedef {object} StudioTab
 * @property {string} id
 * @property {StudioTabKind} kind
 * @property {string} title
 * @property {TableTabState | SqlTabState | null} state
 * @property {boolean} [pinned] - pinned tabs stay grouped at the front and survive "Close Others"/"Close All"
 */

let tabSeq = 0

export function nextTabId() {
  tabSeq += 1
  return `tab-${tabSeq}`
}

/** @param {TableTabState} state */
export function cloneTableTabState(state) {
  return {
    ...state,
    // Shallow-copy mutable primitives only - rows/columns/foreignKeys are
    // treated as immutable value arrays; no deep clone needed.
    columns: state.columns,
    primaryKey: state.primaryKey,
    foreignKeys: state.foreignKeys,
    // Its own array. A windowed view ("All rows") fills and evicts rows in
    // place as it scrolls, so a duplicate sharing the original's array had its
    // rows blanked by the other tab's eviction while its window list still
    // said they were loaded: skeletons that never filled in. `slice` keeps the
    // holes of a sparse array, so the copy costs what is resident.
    rows: Array.isArray(state.rows) ? state.rows.slice() : state.rows,
    windowedLoaded: Array.isArray(state.windowedLoaded) ? [...state.windowedLoaded] : state.windowedLoaded,
    rowFilters: state.rowFilters,
    rowSort: state.rowSort,
    // Sets must be new instances so mutations don't bleed between tabs
    selected: cloneSelection(state.selected),
    hiddenColumns: new Set(state.hiddenColumns),
    editingCell: state.editingCell ? { ...state.editingCell } : null,
    expandedRows: [...(state.expandedRows ?? [])],
    expandSingleRow: state.expandSingleRow,
    // Immutable value array, like `columns` - reassigned wholesale by loadStructure().
    structureColumns: state.structureColumns,
  }
}

/** @param {SqlTabState} state */
export function cloneSqlTabState(state) {
  // Arrays are immutable value objects; no copy needed
  return { ...state }
}

/** @param {string} [schema] @param {string | null} [table] @param {'table'|'view'|'materialized_view'|'foreign_table'} [tableKind] @returns {TableTabState} */
export function createTableTabState(schema = 'public', table = null, tableKind = 'table') {
  return {
    schema,
    table,
    tableKind,
    page: 1,
    pageSize: loadDefaultPageSize(),
    rowSearch: '',
    rowSort: null,
    rowFilters: [],
    columns: [],
    primaryKey: [],
    foreignKeys: [],
    rows: [],
    total: 0,
    queryMs: 0,
    loadingRows: false,
    error: '',
    selected: new Set(),
    focusedRow: null,
    focusedCol: null,
    inspectorRow: null,
    editingCell: null,
    savingCell: false,
    hiddenColumns: new Set(),
    filterBarOpen: false,
    dataViewMode: 'table',
    tableViewMode: 'data',
    structureColumns: [],
    structureSearch: '',
    scrollLeft: 0,
    scrollTop: 0,
    expandedRows: [],
  }
}

/** @returns {SqlTabState} */
export function createSqlTabState(sqlText = 'SELECT 1;') {
  return {
    sqlText,
    sqlColumns: [],
    sqlRows: [],
    sqlQueryMs: 0,
    sqlMessage: '',
    sqlLoading: false,
    sqlError: '',
  }
}

/** @param {string} [schema] @param {string | null} [table] @param {'table'|'view'|'materialized_view'|'foreign_table'} [tableKind] */
export function createTableTab(schema = 'public', table = null, tableKind = 'table') {
  const state = createTableTabState(schema, table, tableKind)
  return /** @type {StudioTab} */ ({
    id: nextTabId(),
    kind: 'table',
    title: tableTabTitle(state),
    state,
  })
}

/** @param {string} [sqlText] @param {string} [title] */
export function createSqlTab(sqlText, title = 'Query Editor') {
  return /** @type {StudioTab} */ ({
    id: nextTabId(),
    kind: 'sql',
    title,
    state: createSqlTabState(sqlText),
  })
}

/** @typedef {object} DdlTabState
 * @property {string} ddlText
 */

/**
 * A read-only DDL view. Distinct from a `sql` tab on purpose: DDL is something
 * you read, so it gets a bare editor with no Run button, no query toolbar and no
 * results pane - none of which do anything useful for a CREATE TABLE you can't
 * execute against the table it already describes.
 * @param {string} ddlText @param {string} title
 */
export function createDdlTab(ddlText, title) {
  return /** @type {StudioTab} */ ({
    id: nextTabId(),
    kind: 'ddl',
    title,
    state: /** @type {any} */ ({ ddlText }),
  })
}

export function createWelcomeTab() {
  return /** @type {StudioTab} */ ({
    id: nextTabId(),
    kind: 'welcome',
    title: 'New tab',
    state: null,
  })
}

// ── Singleton tabs ────────────────────────────────────────────────────────────
// One stateless instance per kind, looked up by kind alone. The kind → title
// mapping lives here once; tabDisplayTitle falls back to the same map.
/** @type {Partial<Record<StudioTabKind, string>>} */
const SINGLETON_TAB_TITLES = {
  ai: 'AI chat',
  schema: 'Schema explorer',
  orm: 'ORM runner',
  'orm-schema': 'Codegen',
  security: 'Security',
  logs: 'Activity log',
  insights: 'Instance insights',
  advisor: 'Advisor',
  objects: 'Database objects',
  redis: 'Redis',
  dynamodb: 'DynamoDB',
  docs: 'Browse',
  map: 'Map',
  extensions: 'Extensions',
  backup: 'Backup & restore',
  json: 'JSON viewer',
  charts: 'Charts',
  dashboard: 'Dashboard',
  reltree: 'Relation tree',
  diagrams: 'Diagrams',
  erd: 'Schema diagram',
  license: 'Account',
  search: 'Find in database',
  'schema-timeline': 'Schema timeline',
  'data-diff': 'Data diff',
  migrations: 'Migrations',
  golf: 'VACUUM',
  terminal: 'Terminal',
  shortcuts: 'Keyboard shortcuts',
  shares: 'Shared links',
  queries: 'Queries',
}

/** @param {StudioTabKind} kind */
export function createKindTab(kind) {
  return /** @type {StudioTab} */ ({
    id: nextTabId(),
    kind,
    title: SINGLETON_TAB_TITLES[kind],
    state: null,
  })
}

/** @param {StudioTab[]} tabs @param {StudioTabKind} kind */
function findTabByKind(tabs, kind) {
  return tabs.find((t) => t.kind === kind) ?? null
}

export const createAiTab = () => createKindTab('ai')
export const createSchemaTab = () => createKindTab('schema')
export const createOrmTab = () => createKindTab('orm')
/** The connected schema rendered as Prisma / Drizzle source. */
export const createOrmSchemaTab = () => createKindTab('orm-schema')
export const createSecurityTab = () => createKindTab('security')
export const createLogsTab = () => createKindTab('logs')
export const createInsightsTab = () => createKindTab('insights')
export const createAdvisorTab = () => createKindTab('advisor')
export const createGolfTab = () => createKindTab('golf')
export const createObjectsTab = () => createKindTab('objects')
export const createRedisTab = () => createKindTab('redis')
export const createDynamoTab = () => createKindTab('dynamodb')
export const createDocsTab = () => createKindTab('docs')
export const createMapTab = () => createKindTab('map')
export const createExtensionsTab = () => createKindTab('extensions')
export const createBackupTab = () => createKindTab('backup')
export const createJsonTab = () => createKindTab('json')
export const createChartsTab = () => createKindTab('charts')
export const createDashboardTab = () => createKindTab('dashboard')
export const createRelTreeTab = () => createKindTab('reltree')
export const createDiagramsTab = () => createKindTab('diagrams')
export const createErdTab = () => createKindTab('erd')
export const createLicenseTab = () => createKindTab('license')
export const createSearchTab = () => createKindTab('search')
export const createSchemaTimelineTab = () => createKindTab('schema-timeline')
export const createDataDiffTab = () => createKindTab('data-diff')
export const createMigrationsTab = () => createKindTab('migrations')
/** The connection's own CLI (psql, mysql, sqlite3...) in a real terminal. */
export const createTerminalTab = () => createKindTab('terminal')
/** Every shortcut, searchable and remappable. */
export const createShortcutsTab = () => createKindTab('shortcuts')
/** Every share link this account made: views, expiry, revoke. */
export const createSharesTab = () => createKindTab('shares')
export const createQueriesTab = () => createKindTab('queries')

/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findAiTab = (tabs) => findTabByKind(tabs, 'ai')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findSchemaTab = (tabs) => findTabByKind(tabs, 'schema')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findOrmTab = (tabs) => findTabByKind(tabs, 'orm')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findOrmSchemaTab = (tabs) => findTabByKind(tabs, 'orm-schema')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findSecurityTab = (tabs) => findTabByKind(tabs, 'security')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findLogsTab = (tabs) => findTabByKind(tabs, 'logs')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findTerminalTab = (tabs) => findTabByKind(tabs, 'terminal')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findInsightsTab = (tabs) => findTabByKind(tabs, 'insights')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findAdvisorTab = (tabs) => findTabByKind(tabs, 'advisor')
export const findGolfTab = (tabs) => findTabByKind(tabs, 'golf')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findObjectsTab = (tabs) => findTabByKind(tabs, 'objects')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findRedisTab = (tabs) => findTabByKind(tabs, 'redis')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findDynamoTab = (tabs) => findTabByKind(tabs, 'dynamodb')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findDocsTab = (tabs) => findTabByKind(tabs, 'docs')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findMapTab = (tabs) => findTabByKind(tabs, 'map')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findExtensionsTab = (tabs) => findTabByKind(tabs, 'extensions')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findBackupTab = (tabs) => findTabByKind(tabs, 'backup')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findJsonTab = (tabs) => findTabByKind(tabs, 'json')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findChartsTab = (tabs) => findTabByKind(tabs, 'charts')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findDashboardTab = (tabs) => findTabByKind(tabs, 'dashboard')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findRelTreeTab = (tabs) => findTabByKind(tabs, 'reltree')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findDiagramsTab = (tabs) => findTabByKind(tabs, 'diagrams')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findErdTab = (tabs) => findTabByKind(tabs, 'erd')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findLicenseTab = (tabs) => findTabByKind(tabs, 'license')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findShortcutsTab = (tabs) => findTabByKind(tabs, 'shortcuts')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findSharesTab = (tabs) => findTabByKind(tabs, 'shares')
export const findQueriesTab = (tabs) => findTabByKind(tabs, 'queries')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findSearchTab = (tabs) => findTabByKind(tabs, 'search')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findSchemaTimelineTab = (tabs) => findTabByKind(tabs, 'schema-timeline')
/** @type {(tabs: StudioTab[]) => StudioTab | null} */
export const findDataDiffTab = (tabs) => findTabByKind(tabs, 'data-diff')
/** @param {StudioTab[]} tabs */
export const findMigrationsTab = (tabs) => findTabByKind(tabs, 'migrations')

/** @param {string} extensionId @param {string} name */
export function createExtensionDetailTab(extensionId, name) {
  return /** @type {StudioTab} */ ({
    id: nextTabId(),
    kind: 'extension-detail',
    title: name,
    state: { extensionId },
  })
}

/** @param {StudioTab[]} tabs @param {string} extensionId */
export function findExtensionDetailTab(tabs, extensionId) {
  return tabs.find((t) => t.kind === 'extension-detail' && t.state?.extensionId === extensionId) ?? null
}

/** @param {TableTabState} state */
export function tableTabTitle(state) {
  if (!state.table) return 'Table'
  return state.table
}

/** @param {StudioTab} tab */
export function tabDisplayTitle(tab) {
  if (tab.kind === 'table' && tab.state) return tableTabTitle(/** @type {TableTabState} */ (tab.state))
  // Honour a custom title: a DDL viewer ("DDL · users") and the 2nd/3rd editor
  // ("Query Editor 2") are separate buffers and must not all read "Query Editor".
  if (tab.kind === 'terminal') return tab.title || 'Terminal'
  // Shown in sentence case. "Query Editor" stays the stored default (saved
  // tabs, the numbering of new ones and the rename check compare against it);
  // only what the tab bar and the window title show changes.
  if (tab.kind === 'sql') return (tab.title || 'Query Editor').replace(/^Query Editor(?=$| \d+$)/, 'Query editor')
  if (tab.kind === 'notebook') return tab.title || 'Untitled notebook'
  // A document tab is named after its collection.
  if (tab.kind === 'docs') return tab.title || 'Browse'
  if (tab.kind === 'extension-detail') return tab.title || tab.state?.extensionId || 'Extension'
  return SINGLETON_TAB_TITLES[tab.kind] ?? tab.title
}

/** @param {StudioTab[]} tabs @param {string} schema @param {string} table */
export function findTableTab(tabs, schema, table) {
  return tabs.find(
    (t) =>
      t.kind === 'table' &&
      t.state &&
      /** @type {TableTabState} */ (t.state).schema === schema &&
      /** @type {TableTabState} */ (t.state).table === table,
  )
}

/** @param {StudioTab[]} tabs */
export function findSqlTab(tabs) {
  return tabs.find((t) => t.kind === 'sql') ?? null
}

/** @param {StudioTab[]} tabs */
export function findLastTableTab(tabs) {
  for (let i = tabs.length - 1; i >= 0; i -= 1) {
    if (tabs[i].kind === 'table') return tabs[i]
  }
  return null
}

/** @param {StudioTab[]} tabs @param {number} fromIndex @param {1 | -1} direction */
export function cycleTabIndex(tabs, fromIndex, direction) {
  if (tabs.length === 0) return -1
  return (fromIndex + direction + tabs.length) % tabs.length
}

/**
 * @typedef {object} NotebookTabState
 * @property {string | null} filePath
 * @property {import('$lib/notebook.js').Notebook} notebook
 * @property {boolean} dirty
 */

/**
 * @param {import('$lib/notebook.js').Notebook} notebook
 * @param {string | null} [filePath]
 */
export function createNotebookTab(notebook, filePath = null) {
  return /** @type {StudioTab} */ ({
    id: nextTabId(),
    kind: 'notebook',
    title: notebook.title || 'Untitled notebook',
    state: /** @type {NotebookTabState} */ ({ filePath, notebook, dirty: false }),
  })
}
