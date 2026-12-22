// Subtle per-engine icon tint. The light themes take the 600 step: 500 at 80%
// left the thin marks (Postgres, DuckDB) at about 2:1 on a pale page.
export const ENGINE_TINT = {
  postgres: "text-sky-600 dark:text-sky-500/80",
  cockroachdb: "text-teal-600 dark:text-teal-500/80",
  yugabytedb: "text-orange-600 dark:text-orange-500/80",
  alloydb: "text-blue-600 dark:text-blue-500/80",
  mysql: "text-cyan-600 dark:text-cyan-500/80", // the dolphin is teal, not amber
  mariadb: "text-orange-600 dark:text-orange-500/80",
  sqlite: "text-blue-600 dark:text-blue-500/80",
  "sqlite-memory": "text-blue-600 dark:text-blue-500/80",
  mssql: "text-red-600 dark:text-red-500/80",
  oracle: "text-red-600/80",
  clickhouse: "text-yellow-600 dark:text-yellow-500/80",
  duckdb: "text-yellow-600 dark:text-yellow-500/80",
  "duckdb-memory": "text-yellow-600 dark:text-yellow-500/80",
  d1: "text-orange-600 dark:text-orange-500/80",
  libsql: "text-emerald-600 dark:text-emerald-500/80",
  docker: "text-sky-600 dark:text-sky-500/80",
  neon: "text-emerald-600 dark:text-emerald-500/80",
  supabase: "text-emerald-600 dark:text-emerald-500/80",
  planetscale: "text-foreground/70",
  prisma: "text-indigo-600 dark:text-indigo-500/80",
  tidb: "text-red-600 dark:text-red-500/80",
  turso: "text-teal-600 dark:text-teal-500/80",
  railway: "text-foreground/80",
  nile: "text-violet-600 dark:text-violet-500/80",
  upstash: "text-emerald-600 dark:text-emerald-500/80",
  posthog: "text-amber-600 dark:text-amber-500/80",
  drizzle: "text-lime-600 dark:text-lime-500/80",
  redis: "text-red-600 dark:text-red-500/80",
  valkey: "text-sky-600 dark:text-sky-500/80",
  dynamodb: "text-blue-600 dark:text-blue-500/80",
  couchdb: "text-red-600/80",
  elasticsearch: "text-teal-600 dark:text-teal-500/80",
  opensearch: "text-sky-600/80",
  mongodb: "text-green-600/80",
  cassandra: "text-sky-600/80",
  scylladb: "text-cyan-600 dark:text-cyan-500/80",
  firestore: "text-amber-600 dark:text-amber-500/80",
  convex: "text-orange-600 dark:text-orange-500/80",
  "convex-url": "text-orange-600 dark:text-orange-500/80",
  neo4j: "text-blue-600 dark:text-blue-500/80",
  influxdb: "text-violet-600 dark:text-violet-500/80",
  spanner: "text-blue-600 dark:text-blue-500/80",
  bigquery: "text-blue-600 dark:text-blue-500/80",
  snowflake: "text-sky-600 dark:text-sky-500/80",
  odbc: "text-muted-foreground",
  "odbc-db2": "text-blue-600/80",
  "odbc-informix": "text-blue-600/80",
  "odbc-hana": "text-sky-600 dark:text-sky-500/80",
  "odbc-ase": "text-sky-600 dark:text-sky-500/80",
  "odbc-oracle": "text-red-600/80",
  "odbc-bigquery": "text-blue-600 dark:text-blue-500/80",
  "odbc-teradata": "text-orange-600 dark:text-orange-500/80",
  "odbc-vertica": "text-indigo-600 dark:text-indigo-500/80",
  "odbc-exasol": "text-emerald-600 dark:text-emerald-500/80",
  "odbc-firebird": "text-orange-600/80",
  "odbc-redshift": "text-violet-600 dark:text-violet-500/80",
  "odbc-databricks": "text-red-600 dark:text-red-500/80",
  "odbc-hive": "text-yellow-600 dark:text-yellow-500/80",
  "odbc-trino": "text-pink-600 dark:text-pink-500/80",
  "odbc-dremio": "text-teal-600 dark:text-teal-500/80",
  "odbc-iris": "text-cyan-600/80",
  "odbc-access": "text-red-700/80",
};
/** @param {string} id */
export function engineTint(id) {
  return ENGINE_TINT[id] ?? "text-muted-foreground";
}

/** The providers' own brand colours, for the border of a highlighted card. */
const BRAND = {
  neon: '#00e599',
  supabase: '#3ecf8e',
  prisma: '#7c8cff',
  planetscale: '#f35815',
  tidb: '#f0384a',
  turso: '#4ff8d2',
  railway: '#b36bff',
  nile: '#8b7bff',
  upstash: '#00d38a',
  posthog: '#f9bd2b',
  convex: '#f3694c',
  d1: '#f6821f',
}

/** The border colour of an engine's highlighted card, as CSS. @param {string} id */
export function engineGlow(id) {
  if (id in BRAND) return BRAND[/** @type {keyof typeof BRAND} */ (id)]
  const names = [...engineTint(id).matchAll(/text-([a-z]+-\d{3})/g)]
  return names.length ? `var(--color-${names[names.length - 1][1]})` : 'var(--muted-foreground)'
}
