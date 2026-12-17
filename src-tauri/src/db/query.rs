use crate::db::connection::Db;
use super::connection::{require_conn, require_pool, ActiveConnection};
use super::schema::validate_ident;
use chrono::{DateTime, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use futures::TryStreamExt;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Column, Decode, Postgres, Row, TypeInfo, ValueRef};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    /// false when the column has a NOT NULL constraint
    pub nullable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_values: Option<Vec<String>>,
    /// The database fills this in for you: a Postgres identity/serial/generated
    /// column, a MySQL AUTO_INCREMENT, or a SQLite INTEGER PRIMARY KEY rowid
    /// alias. The insert row must not ask for a value it would be wrong to send.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub auto_generated: bool,
    /// Omitting the column is legal because a DEFAULT will fill it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub has_default: bool,
}

/// What the catalog knows about a column beyond its type - the three facts the
/// insert row needs to decide between "required", "optional", and "don't ask".
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ColumnFlags {
    pub nullable: bool,
    pub auto_generated: bool,
    pub has_default: bool,
}

impl ColumnInfo {
    pub(crate) fn new(name: impl Into<String>, data_type: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            data_type: data_type.into(),
            nullable: true,
            enum_values: None,
            auto_generated: false,
            has_default: false,
        }
    }
}

async fn fetch_table_column_flags(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<HashMap<String, ColumnFlags>, String> {
    // pg_attribute is much faster than information_schema.columns for this lookup.
    // `attidentity` covers GENERATED … AS IDENTITY, `attgenerated` covers stored
    // generated columns, and a `nextval(` default is what `serial` actually is -
    // its data_type reads as `bigint`, so the type alone can never identify one.
    let rows = sqlx::query(
        r#"
        SELECT a.attname::text,
               NOT a.attnotnull AS is_nullable,
               (a.attidentity <> '' OR a.attgenerated <> ''
                OR COALESCE(pg_get_expr(d.adbin, d.adrelid), '') LIKE 'nextval(%') AS auto_generated,
               (a.atthasdef OR a.attidentity <> '') AS has_default
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        "#,
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load column info: {e}"))?;

    let mut map: HashMap<String, ColumnFlags> = HashMap::new();
    for row in rows {
        if let (Ok(name), Ok(nullable)) = (row.try_get::<String, _>(0), row.try_get::<bool, _>(1)) {
            map.insert(
                name,
                ColumnFlags {
                    nullable,
                    auto_generated: row.try_get::<bool, _>(2).unwrap_or(false),
                    has_default: row.try_get::<bool, _>(3).unwrap_or(false),
                },
            );
        }
    }
    Ok(map)
}

/// Column flags for the keyset gate only, memoised for a few seconds.
///
/// The gate asks "is the ordering column NOT NULL?" before every keyset page,
/// and a windowed scroll of a large table issues one page per window - so
/// uncached it puts a catalog round-trip in front of each of them (nothing
/// locally, a full RTT against a remote database, which is most of what the
/// keyset fast path just saved). Deliberately *not* used by the `include_meta`
/// path: what the insert row is told about a column stays exact. The worst a
/// stale entry can do here is pick OFFSET over keyset, or take keyset on a
/// column that became nullable seconds ago.
static COLUMN_FLAGS_CACHE: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, (std::time::Instant, HashMap<String, ColumnFlags>)>>,
> = std::sync::OnceLock::new();
const COLUMN_FLAGS_TTL: std::time::Duration = std::time::Duration::from_secs(10);

/// Cache key for a table on the database this pool is connected to: two
/// connections open on the same `public.users` are two different tables.
fn pool_table_key(pool: &sqlx::PgPool, schema: &str, table: &str) -> String {
    let opts = pool.connect_options();
    format!(
        "{}:{}/{}\u{0}{schema}.{table}",
        opts.get_host(),
        opts.get_port(),
        opts.get_database().unwrap_or_default()
    )
}

async fn cached_column_flags(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<HashMap<String, ColumnFlags>, String> {
    let key = pool_table_key(pool, schema, table);
    let cache = COLUMN_FLAGS_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    // Scoped so the guard is dropped before the await below - never hold a lock
    // across one.
    {
        if let Ok(map) = cache.lock() {
            if let Some((at, flags)) = map.get(&key) {
                if at.elapsed() < COLUMN_FLAGS_TTL {
                    return Ok(flags.clone());
                }
            }
        }
    }
    let flags = fetch_table_column_flags(pool, schema, table).await?;
    if let Ok(mut map) = cache.lock() {
        // Bounded: a session that browses thousands of tables shouldn't grow this
        // forever, and everything dropped is a re-query at worst.
        if map.len() > 256 {
            map.retain(|_, (at, _)| at.elapsed() < COLUMN_FLAGS_TTL);
        }
        map.insert(key, (std::time::Instant::now(), flags.clone()));
    }
    Ok(flags)
}

/// Primary-key columns for the default page order, memoised like the flags above.
///
/// Every unsorted page needs them before its SQL can be built, so uncached that
/// is a catalog round-trip in front of each infinite-scroll page. `refresh`
/// (a table open, `include_meta`) re-reads the catalog so a key added or
/// dropped since is picked up. A failed lookup returns no key and isn't cached:
/// the page then keeps the engine's own order rather than failing to load.
static PRIMARY_KEY_CACHE: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, (std::time::Instant, Vec<String>)>>,
> = std::sync::OnceLock::new();
const PRIMARY_KEY_TTL: std::time::Duration = std::time::Duration::from_secs(30);
/// How long a cached key may be used WITHOUT waiting for the catalog. Past
/// `PRIMARY_KEY_TTL` (and on every table open) the answer is still used at
/// once and re-read behind the page, so the lookup is no longer a round trip
/// in front of the rows. A key that changed in between costs one page ordered
/// by the old one, or, if its column is gone, a retry (see `get_table_rows`).
const PRIMARY_KEY_TRUST: std::time::Duration = std::time::Duration::from_secs(600);

fn store_primary_key(pool: &sqlx::PgPool, schema: &str, table: &str, pk: &[String]) {
    let cache = PRIMARY_KEY_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if let Ok(mut map) = cache.lock() {
        if map.len() > 4096 {
            map.retain(|_, (at, _)| at.elapsed() < PRIMARY_KEY_TRUST);
        }
        map.insert(pool_table_key(pool, schema, table), (std::time::Instant::now(), pk.to_vec()));
    }
}

/// Read the key from the catalog now and cache it. No key on failure, uncached.
async fn fresh_primary_key(pool: &sqlx::PgPool, schema: &str, table: &str) -> Vec<String> {
    let Ok(pk) = fetch_primary_key(pool, schema, table).await else {
        return Vec::new();
    };
    store_primary_key(pool, schema, table, &pk);
    pk
}

/// Every primary key of a schema in one catalog query, cached ahead of the
/// first open of any of its tables - the key lookup is otherwise a round trip
/// in front of that table's rows. Run in the background when the table list
/// loads; a table without a key is cached as such.
pub async fn prefetch_primary_keys(pool: &sqlx::PgPool, schema: &str, tables: &[String]) {
    let Ok(rows) = sqlx::query(
        r#"
        SELECT t.relname::text, a.attname::text
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        WHERE c.contype = 'p' AND n.nspname = $1
        ORDER BY t.relname, array_position(c.conkey, a.attnum)
        "#,
    )
    .bind(schema)
    .fetch_all(pool)
    .await
    else {
        return;
    };
    let mut keys: HashMap<String, Vec<String>> = HashMap::new();
    for r in &rows {
        if let (Ok(t), Ok(c)) = (r.try_get::<String, _>(0), r.try_get::<String, _>(1)) {
            keys.entry(t).or_default().push(c);
        }
    }
    for table in tables {
        store_primary_key(pool, schema, table, keys.get(table).map(Vec::as_slice).unwrap_or(&[]));
    }
}

/// The page's ORDER BY made total by the primary key, without ever waiting on
/// the catalog (a total order keeps LIMIT/OFFSET pages from repeating rows). A cached key is used
/// at once (and re-read behind the page once past `PRIMARY_KEY_TTL`; a table
/// open re-reads it anyway in its metadata tasks). A miss leaves the page in
/// the engine's order and caches the key for the next page.
/// Offsets from here on take the primary-key skip (see get_table_rows): below
/// it OFFSET is cheap enough that the subquery is not worth it.
const DEEP_OFFSET_SKIP: i64 = 2_000;

/// The cached primary key for a table, without waiting on the catalog.
fn cached_primary_key(pool: &sqlx::PgPool, schema: &str, table: &str) -> Option<Vec<String>> {
    let key = pool_table_key(pool, schema, table);
    let cache = PRIMARY_KEY_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let map = cache.lock().ok()?;
    map.get(&key).filter(|(at, _)| at.elapsed() < PRIMARY_KEY_TRUST).map(|(_, pk)| pk.clone())
}

fn pk_order_nowait(pool: &sqlx::PgPool, schema: &str, table: &str, refresh: bool, order_by: String) -> (String, bool) {
    let key = pool_table_key(pool, schema, table);
    let cache = PRIMARY_KEY_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let hit = cache.lock().ok().and_then(|map| map.get(&key).map(|(at, pk)| (at.elapsed(), pk.clone())));
    let spawn_refresh = || {
        let (pool, schema, table) = (pool.clone(), schema.to_string(), table.to_string());
        tokio::spawn(async move { fresh_primary_key(&pool, &schema, &table).await });
    };
    match hit {
        Some((age, pk)) if age < PRIMARY_KEY_TRUST => {
            if age >= PRIMARY_KEY_TTL && !refresh {
                spawn_refresh();
            }
            (pk_order(&pk, order_by, &[]), true)
        }
        _ => {
            if !refresh {
                spawn_refresh();
            }
            (order_by, false)
        }
    }
}

fn pk_order(pk: &[String], order_by: String, sorted: &[&str]) -> String {
    let extra = pk
        .iter()
        .filter(|c| !sorted.contains(&c.as_str()))
        .map(|c| quoted_column(c))
        .collect::<Result<Vec<_>, _>>();
    match extra {
        Ok(cols) if !cols.is_empty() && order_by.is_empty() => format!(" ORDER BY {}", cols.join(", ")),
        Ok(cols) if !cols.is_empty() => format!("{order_by}, {}", cols.join(", ")),
        _ => order_by,
    }
}

fn apply_column_flags(columns: &mut [ColumnInfo], flags: &HashMap<String, ColumnFlags>) {
    for col in columns.iter_mut() {
        if let Some(f) = flags.get(&col.name) {
            col.nullable = f.nullable;
            col.auto_generated = f.auto_generated;
            col.has_default = f.has_default;
        }
    }
}

async fn fetch_table_column_enums(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<HashMap<String, Vec<String>>, String> {
    // pg_attribute is far faster than information_schema.columns here - the view
    // scans many system tables with multiple joins; pg_attribute is a direct heap scan.
    let rows = sqlx::query(
        r#"
        SELECT a.attname::text, e.enumlabel::text
        FROM pg_attribute a
        JOIN pg_type t ON t.oid = a.atttypid AND t.typtype = 'e'
        JOIN pg_enum e ON e.enumtypid = t.oid
        JOIN pg_class cl ON cl.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE n.nspname = $1
          AND cl.relname = $2
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY a.attname, e.enumsortorder
        "#,
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load enum values: {e}"))?;

    let mut map: HashMap<String, Vec<String>> = HashMap::new();
    for row in rows {
        let column: String = row
            .try_get(0)
            .map_err(|e| format!("Invalid enum column name: {e}"))?;
        let label: String = row
            .try_get(1)
            .map_err(|e| format!("Invalid enum label: {e}"))?;
        map.entry(column).or_default().push(label);
    }
    Ok(map)
}

fn apply_column_enums(columns: &mut [ColumnInfo], enums: &HashMap<String, Vec<String>>) {
    for col in columns.iter_mut() {
        if let Some(values) = enums.get(&col.name) {
            if !values.is_empty() {
                col.enum_values = Some(values.clone());
            }
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyInfo {
    pub columns: Vec<String>,
    pub referenced_schema: String,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableRows {
    pub columns: Vec<ColumnInfo>,
    pub rows: Vec<Vec<Value>>,
    pub total: i64,
    pub query_ms: u64,
    pub primary_key: Vec<String>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
    /// Exact SQL executed for this fetch, so the frontend query log can show it.
    /// When a COUNT(*) is also run, the row SELECT and the COUNT are joined with
    /// a newline (row SELECT first).
    pub sql: String,
    /// Columns this page fetched as a preview rather than as a value, with the
    /// average size that earned them the treatment. Empty on every ordinary
    /// table. The UI says so out loud - a column quietly showing `287 KB`
    /// instead of its contents is a bug report waiting to happen.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub preview_columns: Vec<PreviewColumn>,
}

/// A column fetched as a preview, and why.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewColumn {
    pub name: String,
    /// Average bytes per value, from `pg_stats`.
    pub avg_bytes: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlResult {
    pub columns: Vec<ColumnInfo>,
    pub rows: Vec<Vec<Value>>,
    pub row_count: Option<i64>,
    pub message: Option<String>,
    pub query_ms: u64,
    /// Exact SQL statement that was executed, so the frontend query log can show
    /// it. Populated by the executing path (or the top-level dispatcher).
    pub sql: String,
}

/// A result column's type as the grid shows it. A result carries no length, so
/// `varchar` stays `varchar`: it used to read `varchar(...)`, which the header
/// font draws as a ligature that looks like `varchar(.)`.
/// A statement's result columns without running it again: what an empty
/// result reports, since the columns are otherwise read off its first row.
/// Empty when the statement can't be described.
async fn pg_describe_columns(conn: &mut sqlx::PgConnection, sql: &str) -> Vec<ColumnInfo> {
    use sqlx::{Column, TypeInfo};
    match sqlx::Executor::describe(conn, sql).await {
        Ok(d) => d
            .columns()
            .iter()
            .map(|c| ColumnInfo::new(c.name(), pg_type_label(c.type_info().name())))
            .collect(),
        Err(_) => Vec::new(),
    }
}

pub(crate) fn pg_type_label(type_name: &str) -> String {
    type_name.to_lowercase()
}

/// One Postgres cell as JSON.
///
/// Decodes the binary wire value directly (`pg_wire`), by type OID and the
/// kind sqlx resolved for user types, instead of a cascade of `try_get`s:
/// - no chrono arithmetic, so `infinity` dates can't panic the app (#463);
/// - composites, ranges, inet, tsvector, hstore, geometry, money, timetz ...
///   come out in their psql text form rather than as raw bytes (#458/#464/#465);
/// - NaN/Infinity stay values instead of turning into NULL (#466);
/// - `real` drops float32 widening noise (#488);
/// - integers beyond 2^53 ship as strings so the webview can't round them (#486);
/// - and no per-cell error allocation from failed type probes.
///
/// Anything it can't decode becomes a hex preview, never a string of control
/// characters.
pub(crate) fn cell_to_json(row: &sqlx::postgres::PgRow, idx: usize) -> Value {
    use super::pg_wire;
    use super::sql_util::{cap_json_value, oversize_cell, CELL_VALUE_CAP};
    use sqlx::postgres::PgValueFormat;

    let Ok(raw) = row.try_get_raw(idx) else {
        return Value::Null;
    };
    if raw.is_null() {
        return Value::Null;
    }
    let info = row.column(idx).type_info();
    let type_name = info.name();
    let Ok(bytes) = raw.as_bytes() else {
        return Value::Null;
    };

    // Simple-query results arrive as text: that is already Postgres's own
    // rendering of the value.
    if raw.format() == PgValueFormat::Text {
        if bytes.len() > CELL_VALUE_CAP {
            return oversize_cell(&type_name.to_lowercase(), bytes.len(), bytes);
        }
        return Value::String(String::from_utf8_lossy(bytes).into_owned());
    }

    match type_name {
        // Peek the size before decoding: an oversized jsonb cell (a file
        // buffer serialized into JSON) would otherwise materialize millions of
        // serde_json nodes and then freeze the webview during IPC parse.
        "JSON" | "JSONB" => {
            let body = if type_name == "JSONB" && bytes.first() == Some(&1) { &bytes[1..] } else { bytes };
            if body.len() > CELL_VALUE_CAP {
                return oversize_cell(&type_name.to_lowercase(), body.len(), body);
            }
            return serde_json::from_slice(body)
                .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(body).into_owned()));
        }
        // bytea has always shown as its text when it is UTF-8 and as a byte
        // count when it isn't; the grid's editors rely on that.
        "BYTEA" => {
            return match std::str::from_utf8(bytes) {
                Ok(s) if bytes.len() > CELL_VALUE_CAP => oversize_cell("bytea", bytes.len(), s.as_bytes()),
                Ok(s) => Value::String(s.to_string()),
                Err(_) => json!(format!("[{} bytes]", bytes.len())),
            };
        }
        // Text family: skip straight to the string, with the oversize guard.
        "TEXT" | "VARCHAR" | "BPCHAR" | "NAME" | "CITEXT" => {
            if bytes.len() > CELL_VALUE_CAP {
                return oversize_cell(&type_name.to_lowercase(), bytes.len(), bytes);
            }
            if let Ok(s) = std::str::from_utf8(bytes) {
                return Value::String(s.to_string());
            }
        }
        _ => {}
    }

    match pg_wire::json_of(pg_wire::Ty::Info(info), bytes, 0) {
        Some(v @ (Value::String(_) | Value::Array(_) | Value::Object(_))) => {
            // Measuring a container means serializing it; only worth it when
            // the wire value is big enough to possibly exceed the cap.
            let big = bytes.len() > CELL_VALUE_CAP / 8;
            match &v {
                Value::String(s) if s.len() > CELL_VALUE_CAP => cap_json_value(&type_name.to_lowercase(), v),
                Value::Array(_) | Value::Object(_) if big => cap_json_value(&type_name.to_lowercase(), v),
                _ => v,
            }
        }
        Some(v) => v,
        None if bytes.is_empty() => Value::String(String::new()),
        None => json!(super::pg_ext_types::hex_preview(bytes, 64)),
    }
}

async fn fetch_foreign_keys(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<Vec<ForeignKeyInfo>, String> {
    // Use pg_catalog directly: information_schema.constraint_column_usage has privilege quirks
    // and produces a cross-product for composite FKs. pg_constraint with LATERAL unnest
    // preserves positional pairing between local and referenced columns.
    let rows = sqlx::query(
        r#"
        SELECT
            c.conname::text,
            a.attname::text,
            fn.nspname::text,
            f.relname::text,
            fa.attname::text
        FROM pg_constraint c
        JOIN pg_class t  ON t.oid = c.conrelid
        JOIN pg_namespace n  ON n.oid = t.relnamespace
        JOIN pg_class f  ON f.oid = c.confrelid
        JOIN pg_namespace fn ON fn.oid = f.relnamespace
        JOIN LATERAL unnest(c.conkey)  WITH ORDINALITY AS pos(attnum, ord) ON true
        JOIN pg_attribute a  ON a.attrelid = t.oid AND a.attnum = pos.attnum
        JOIN LATERAL unnest(c.confkey) WITH ORDINALITY AS fpos(attnum, ord) ON pos.ord = fpos.ord
        JOIN pg_attribute fa ON fa.attrelid = f.oid AND fa.attnum = fpos.attnum
        WHERE c.contype = 'f'
          AND n.nspname = $1
          AND t.relname = $2
        ORDER BY c.conname, pos.ord
        "#,
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load foreign keys: {e}"))?;

    group_foreign_key_rows(&rows)
}

fn group_foreign_key_rows(
    rows: &[sqlx::postgres::PgRow],
) -> Result<Vec<ForeignKeyInfo>, String> {
    let mut out: Vec<ForeignKeyInfo> = Vec::new();
    let mut current_constraint: Option<String> = None;

    for row in rows {
        let constraint = row.try_get::<String, _>(0).unwrap_or_default();
        let column = row
            .try_get::<String, _>(1)
            .map_err(|e| format!("Invalid FK column: {e}"))?;
        let ref_schema = row
            .try_get::<String, _>(2)
            .map_err(|e| format!("Invalid FK schema: {e}"))?;
        let ref_table = row
            .try_get::<String, _>(3)
            .map_err(|e| format!("Invalid FK table: {e}"))?;
        let ref_column = row
            .try_get::<String, _>(4)
            .map_err(|e| format!("Invalid FK referenced column: {e}"))?;

        if current_constraint.as_deref() == Some(constraint.as_str()) {
            if let Some(fk) = out.last_mut() {
                fk.columns.push(column);
                fk.referenced_columns.push(ref_column);
            }
        } else {
            current_constraint = Some(constraint);
            out.push(ForeignKeyInfo {
                columns: vec![column],
                referenced_schema: ref_schema,
                referenced_table: ref_table,
                referenced_columns: vec![ref_column],
            });
        }
    }

    Ok(out)
}

async fn fetch_primary_key(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    // pg_constraint is faster than information_schema for primary key lookups
    let rows = sqlx::query(
        r#"
        SELECT a.attname::text
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        WHERE c.contype = 'p' AND n.nspname = $1 AND t.relname = $2
        ORDER BY array_position(c.conkey, a.attnum)
        "#,
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load primary key: {e}"))?;

    Ok(rows
        .iter()
        .filter_map(|r| r.try_get::<String, _>(0).ok())
        .collect())
}

fn normalize_pg_type(data_type: &str) -> String {
    data_type
        .to_lowercase()
        .split('(')
        .next()
        .unwrap_or(data_type)
        .trim()
        .to_string()
}

/// Quoted PostgreSQL type reference for casts, e.g. `"public"."UserGenderEnum"`.
fn pg_cast_type_ref(udt_schema: &str, udt_name: &str) -> Result<String, String> {
    validate_ident(udt_schema)?;
    validate_ident(udt_name)?;
    Ok(format!(r#""{udt_schema}"."{udt_name}""#))
}

/// Returns the PostgreSQL cast keyword for datetime/date/time (and number)
/// types so that string bindings are explicitly cast rather than rejected as `text`.
fn pg_datetime_cast(data_type: &str) -> Option<&'static str> {
    match normalize_pg_type(data_type).as_str() {
        "timestamp with time zone" | "timestamptz" => Some("timestamptz"),
        "timestamp without time zone" | "timestamp" => Some("timestamp"),
        "time with time zone" | "timetz" => Some("timetz"),
        "time without time zone" | "time" => Some("time"),
        "date" => Some("date"),
        _ => pg_number_cast(data_type),
    }
}

/// The cast for float and numeric columns, so a value the grid sends as text
/// (`NaN`, `Infinity`, a numeric too long for f64) is parsed by Postgres
/// instead of rejected as `text`. Numbers bound as f64/i64 cast exactly as
/// the implicit assignment would.
fn pg_number_cast(data_type: &str) -> Option<&'static str> {
    match normalize_pg_type(data_type).as_str() {
        "real" | "float4" => Some("real"),
        "double precision" | "float8" => Some("double precision"),
        "numeric" | "decimal" => Some("numeric"),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub(crate) struct PgColumnMeta {
    data_type: String,
    udt_schema: Option<String>,
    udt_name: Option<String>,
}

impl PgColumnMeta {
    /// If this column is a Postgres array, return the quoted array type to cast a
    /// literal to (e.g. `"pg_catalog"."_varchar"`), else None. Array types are
    /// named with a leading underscore in pg_type; information_schema reports the
    /// data_type as the literal "ARRAY" with the array name in udt_name.
    fn array_cast_ref(&self) -> Result<Option<String>, String> {
        let is_array = self.data_type.starts_with('_') || self.data_type.eq_ignore_ascii_case("ARRAY");
        if !is_array {
            return Ok(None);
        }
        // Prefer udt_name when it's a real array name; fall back to data_type.
        let arr_name = self
            .udt_name
            .as_deref()
            .filter(|n| n.starts_with('_'))
            .unwrap_or(self.data_type.as_str());
        if !arr_name.starts_with('_') {
            return Ok(None); // couldn't resolve the concrete array type
        }
        let udt_schema = self.udt_schema.as_deref().unwrap_or("pg_catalog");
        Ok(Some(pg_cast_type_ref(udt_schema, arr_name)?))
    }

    fn set_assignment_sql(&self, column: &str) -> Result<String, String> {
        validate_ident(column)?;
        if self.data_type.eq_ignore_ascii_case("USER-DEFINED") {
            let udt_name = self
                .udt_name
                .as_deref()
                .ok_or_else(|| format!("Missing UDT name for column: {column}"))?;
            let udt_schema = self.udt_schema.as_deref().unwrap_or("public");
            let type_ref = pg_cast_type_ref(udt_schema, udt_name)?;
            return Ok(format!(r#""{column}" = $1::{type_ref}"#));
        }
        // Array columns. PostgreSQL names every array type with a leading
        // underscore (_varchar, _int4, _text, …) - that's what pg_type.typname
        // returns here; information_schema instead reports the literal "ARRAY".
        // The editor sends a Postgres array literal ({"a","b"}); cast it to the
        // real array type so PostgreSQL parses it instead of rejecting it as text.
        if let Some(arr) = self.array_cast_ref()? {
            return Ok(format!(r#""{column}" = $1::{arr}"#));
        }
        // json/jsonb bindings arrive as text strings; an explicit cast tells
        // PostgreSQL to interpret the parameter as json/jsonb instead of text.
        let norm = normalize_pg_type(&self.data_type);
        if norm == "json" || norm == "jsonb" {
            return Ok(format!(r#""{column}" = $1::{norm}"#));
        }
        if let Some(cast) = pg_datetime_cast(&self.data_type) {
            return Ok(format!(r#""{column}" = $1::{cast}"#));
        }
        Ok(format!(r#""{column}" = $1"#))
    }

    pub(crate) fn insert_value_sql(&self, bind_idx: u32) -> Result<String, String> {
        if self.data_type.eq_ignore_ascii_case("USER-DEFINED") {
            let udt_name = self
                .udt_name
                .as_deref()
                .ok_or_else(|| "Missing UDT name for insert".to_string())?;
            let udt_schema = self.udt_schema.as_deref().unwrap_or("public");
            let type_ref = pg_cast_type_ref(udt_schema, udt_name)?;
            return Ok(format!("${bind_idx}::{type_ref}"));
        }
        // Array columns - cast the array-literal string to the real array type.
        if let Some(arr) = self.array_cast_ref()? {
            return Ok(format!("${bind_idx}::{arr}"));
        }
        let norm = normalize_pg_type(&self.data_type);
        if norm == "json" || norm == "jsonb" {
            return Ok(format!("${bind_idx}::{norm}"));
        }
        if let Some(cast) = pg_datetime_cast(&self.data_type) {
            return Ok(format!("${bind_idx}::{cast}"));
        }
        Ok(format!("${bind_idx}"))
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InsertRowResult {
    pub row: Vec<Value>,
}

pub(crate) struct PgInsertColumnMeta {
    pub(crate) name: String,
    pub(crate) data_type: String,
    pub(crate) optional_when_omitted: bool,
    pub(crate) pg: PgColumnMeta,
}

fn pg_column_optional_when_omitted(
    nullable: bool,
    column_default: Option<&str>,
    is_identity: bool,
    data_type: &str,
) -> bool {
    if is_identity {
        return true;
    }
    if column_default.is_some() {
        return true;
    }
    let t = normalize_pg_type(data_type);
    if t == "serial" || t == "bigserial" || t == "smallserial" {
        return true;
    }
    nullable
}

pub(crate) fn is_bytea_type(data_type: &str) -> bool {
    normalize_pg_type(data_type).contains("bytea")
}

pub(crate) fn validate_typed_value(data_type: &str, value: &Value) -> Result<(), String> {
    let t = normalize_pg_type(data_type);

    match value {
        Value::Null => return Ok(()),
        Value::Bool(_) if t == "boolean" => return Ok(()),
        Value::Number(n) if t.contains("int") || t == "serial" || t.ends_with("serial") => {
            if !n.is_i64() && !n.is_u64() {
                return Err(format!("Invalid integer for {data_type}"));
            }
            Ok(())
        }
        Value::Number(_) if t.contains("numeric") || t.contains("decimal") || t.contains("real") || t.contains("double") || t == "money" => Ok(()),
        Value::String(s) if t.contains("int") || t == "serial" || t.ends_with("serial") => {
            if s.parse::<i64>().is_err() {
                Err(format!("Invalid integer for {data_type}: \"{s}\""))
            } else {
                Ok(())
            }
        }
        Value::String(_) => Ok(()),
        Value::Object(_) | Value::Array(_) if t == "json" || t == "jsonb" => Ok(()),
        Value::Object(_) | Value::Array(_) => Err(format!("Expected scalar for {data_type}")),
        _ => Ok(()),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowFilter {
    pub column: String,
    pub op: String,
    #[serde(default)]
    pub value: Option<String>,
    /// How this filter joins to the previous one. None / "and" → AND, "or" → OR.
    #[serde(default)]
    pub conjunct: Option<String>,
    /// PostgreSQL column data type (e.g. "integer", "timestamptz").
    /// When present, the query casts the *parameter* (`$1::integer`) instead of the
    /// *column* (`col::text`), enabling index scans on typed columns.
    #[serde(default)]
    pub data_type: Option<String>,
}

/// Keyset (cursor) pagination anchor. When present, the page is fetched with
/// `WHERE {column} {>|<} $val::{sql_type}` instead of OFFSET, so deep pages don't
/// scan-and-discard. The value binds as text and is cast to the column's type so
/// the column stays uncast and its index is usable. Postgres path only.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeysetCursor {
    /// The ordering column (a single-column primary key, or a timestamp for temporal).
    pub column: String,
    /// Last-seen value of `column` on the boundary row, as text.
    pub value: String,
    /// SQL type to cast the bound value to (e.g. "bigint", "uuid", "timestamptz", "text").
    pub sql_type: String,
    /// true = the page AFTER `value` (forward / next); false = BEFORE it (backward / prev).
    pub after: bool,
    /// Display ordering of `column`: false = ASC, true = DESC (temporal is newest-first).
    #[serde(default)]
    pub desc: bool,
}

pub(super) struct WhereClause {
    /// Leading " WHERE …", or empty when there is nothing to filter on.
    pub(super) sql: String,
    pub(super) binds: Vec<String>,
}

struct QueryBuilder {
    /// (conjunct, sql_fragment) - conjunct is None for the first condition.
    /// Using &'static str avoids a String allocation per filter for "AND"/"OR".
    conditions: Vec<(Option<&'static str>, String)>,
    binds: Vec<String>,
}

impl QueryBuilder {
    fn new() -> Self {
        Self { conditions: Vec::new(), binds: Vec::new() }
    }

    fn push_bind(&mut self, value: String) -> String {
        self.binds.push(value);
        format!("${}", self.binds.len())
    }

    /// Push a condition with an explicit conjunct (AND/OR). The first condition
    /// always uses None so it becomes the bare first term after WHERE.
    fn push_condition(&mut self, cond: String, conjunct: Option<&str>) {
        let c = if self.conditions.is_empty() {
            None
        } else {
            Some(if conjunct.is_some_and(|s| s.eq_ignore_ascii_case("or")) { "OR" } else { "AND" })
        };
        self.conditions.push((c, cond));
    }

    fn build(self) -> WhereClause {
        let sql = if self.conditions.is_empty() {
            String::new()
        } else {
            let mut out = String::from(" WHERE ");
            for (i, (conj, cond)) in self.conditions.into_iter().enumerate() {
                if i > 0 {
                    out.push(' ');
                    out.push_str(conj.unwrap_or("AND"));
                    out.push(' ');
                }
                out.push_str(&cond);
            }
            out
        };
        WhereClause { sql, binds: self.binds }
    }
}

fn escape_ilike_pattern(input: &str) -> String {
    input
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

fn quoted_column(column: &str) -> Result<String, String> {
    validate_ident(column)?;
    Ok(format!(r#""{column}""#))
}

/// A column whose Postgres type has no binary output function.
struct TextOnlyColumn {
    name: String,
    type_name: String,
}

/// True when a Postgres error is the driver asking for a binary value the server
/// cannot produce. sqlx always requests binary results, so a single column of a
/// type without `typsend` (PostGIS `raster`, `box2d`, `box3d`, `spheroid`, and
/// plenty of other extension types) fails the *whole* `SELECT *` - the table
/// refuses to open rather than showing the columns it could have decoded.
fn is_missing_binary_output(err: &str) -> bool {
    err.contains("no binary output function available for type")
}

/// Postgres types whose binary form a cell cannot render, though the server
/// will happily send it.
///
/// The OID-alias family is the whole list. `typsend` for `regproc` is
/// `regprocsend`, so the fetch succeeds and hands over four big-endian bytes -
/// which is not text, is not a type the extension decoder models, and so came
/// out of `cell_to_json` as a hex preview. `pg_aggregate.aggfnoid` read
/// `\x00000aba` where psql shows `array_agg_transfn`; that name only exists in
/// the type's *text* output, which is why these are cast rather than decoded.
pub(crate) const PG_TEXT_ONLY_TYPES: &[&str] = &[
    "regproc",
    "regprocedure",
    "regoper",
    "regoperator",
    "regclass",
    "regcollation",
    "regtype",
    "regrole",
    "regnamespace",
    "regconfig",
    "regdictionary",
    // Its text form depends on the server's `lc_monetary` (`$12.50`,
    // `12,50 €`), which the binary int64 of cents doesn't carry.
    "money",
];

/// True when a result column's type is one of those - matched on the type name
/// the driver reports, which is upper-case for types sqlx models and the raw
/// `typname` for the rest.
fn pg_type_is_text_only(type_name: &str) -> bool {
    let lower = type_name.to_ascii_lowercase();
    PG_TEXT_ONLY_TYPES.contains(&lower.as_str())
}

/// The columns of a table that have to be read as text, in attribute order.
///
/// Two kinds: a type with no binary output function at all, and a type whose
/// binary output a cell cannot render (`PG_TEXT_ONLY_TYPES`). Cheap to ask for
/// and only asked when a fetch has already failed, or has already come back
/// with one of those types in it - an ordinary table never pays for it.
async fn fetch_text_only_columns(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<Vec<TextOnlyColumn>, String> {
    validate_ident(schema)?;
    validate_ident(table)?;
    let rows = sqlx::query(
        r#"
        SELECT a.attname::text, t.typname::text
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        LEFT JOIN pg_catalog.pg_type b ON b.oid = t.typbasetype
        -- An array's element type, and that element's base type when it is a
        -- domain. `_aclitem` has `array_send`, so its own typsend is not 0 and
        -- the column looked binary-safe - but array_send calls the element's
        -- send function, and aclitem has none. `pg_class.relacl` is that
        -- column, and it failed the whole SELECT: "no binary output function
        -- available for type aclitem", on a table with 30 readable columns.
        LEFT JOIN pg_catalog.pg_type e
               ON e.oid = NULLIF(t.typelem, 0) AND t.typcategory = 'A'
        LEFT JOIN pg_catalog.pg_type eb ON eb.oid = NULLIF(e.typbasetype, 0)
        WHERE n.nspname = $1 AND c.relname = $2
          AND a.attnum > 0 AND NOT a.attisdropped
          AND (
            -- typsend = 0 renders as '-': no binary send function. A domain
            -- inherits its base type's, hence the COALESCE.
            COALESCE(NULLIF(t.typsend, 0), b.typsend, 0) = 0
            OR (e.oid IS NOT NULL AND COALESCE(NULLIF(e.typsend, 0), eb.typsend, 0) = 0)
            -- Sends fine, reads as bytes: the OID-alias family.
            OR t.typname = ANY($3)
            OR (e.oid IS NOT NULL AND e.typname = ANY($3))
          )
        ORDER BY a.attnum
        "#,
    )
    .bind(schema)
    .bind(table)
    .bind(PG_TEXT_ONLY_TYPES)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to inspect column types: {e}"))?;

    Ok(rows
        .iter()
        .filter_map(|r| {
            Some(TextOnlyColumn {
                name: r.try_get::<String, _>(0).ok()?,
                type_name: r.try_get::<String, _>(1).ok()?,
            })
        })
        .collect())
}

/// How to read a binary-less column as something a cell can hold.
///
/// `::text` is the general answer - it is what psql shows and it round-trips.
/// `raster` is the exception: its text form is the entire tile as WKB hex, which
/// is megabytes for any real raster and useless in a grid either way, so it gets
/// a description of the tile instead. That value is display-only, which costs
/// nothing that wasn't already lost - a type with no binary output cannot be
/// edited through the grid regardless.
fn text_projection(col: &TextOnlyColumn) -> Result<String, String> {
    let q = quoted_column(&col.name)?;
    let expr = match col.type_name.as_str() {
        "raster" => format!(
            "format('raster %sx%s · %s band(s) · SRID %s', \
             ST_Width({q}), ST_Height({q}), ST_NumBands({q}), ST_SRID({q}))"
        ),
        _ => format!("{q}::text"),
    };
    // Always alias: `format(...)` would otherwise report as a column named
    // "format", and the frontend matches cells to columns by name.
    Ok(format!("{expr} AS {q}"))
}

/// A `SELECT` list that reads `text_only` as text and every other column as
/// itself. `None` when the table has no such columns and `*` is already correct.
async fn text_safe_projection(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<Option<(String, Vec<TextOnlyColumn>)>, String> {
    let text_only = fetch_text_only_columns(pool, schema, table).await?;
    if text_only.is_empty() {
        return Ok(None);
    }
    let all = fetch_table_column_names(pool, schema, table).await?;
    let mut parts = Vec::with_capacity(all.len());
    for name in &all {
        match text_only.iter().find(|c| &c.name == name) {
            Some(col) => parts.push(text_projection(col)?),
            None => parts.push(quoted_column(name)?),
        }
    }
    Ok(Some((parts.join(", "), text_only)))
}

/// Which of `names` a hand-written query needs cast to text: no binary output
/// function, an array whose element has none, or one of the OID aliases whose
/// binary form a cell cannot render. Same three rules as
/// `fetch_text_only_columns`, asked by type name rather than by column.
async fn types_without_binary_output(pool: &sqlx::PgPool, names: &[String]) -> Vec<String> {
    if names.is_empty() {
        return Vec::new();
    }
    sqlx::query_scalar::<_, String>(
        "SELECT t.typname::text
         FROM pg_catalog.pg_type t
         LEFT JOIN pg_catalog.pg_type e
                ON e.oid = NULLIF(t.typelem, 0) AND t.typcategory = 'A'
         WHERE t.typname = ANY($1)
           AND (COALESCE(NULLIF(t.typsend, 0), 0) = 0
                OR (e.oid IS NOT NULL AND COALESCE(NULLIF(e.typsend, 0), 0) = 0)
                OR t.typname = ANY($2)
                OR (e.oid IS NOT NULL AND e.typname = ANY($2)))",
    )
    .bind(names)
    .bind(PG_TEXT_ONLY_TYPES)
    .fetch_all(pool)
    .await
    .unwrap_or_default()
}

/// Rewrite a row-returning statement so its binary-less columns come back as
/// text: `SELECT a, b::text AS b FROM (<stmt>) _stroke_text`. This is what lets
/// a hand-written `SELECT * FROM tiles` return rows instead of an error.
///
/// `None` when the statement can't be wrapped without changing what it means -
/// unnamed columns (`?column?`), duplicate names, or nothing needing a cast.
/// The caller then surfaces the original error rather than a rewritten one.
async fn text_safe_wrap(pool: &sqlx::PgPool, stmt: &str) -> Option<String> {
    use sqlx::Executor;

    let inner = stmt.trim().trim_end_matches(';').trim();
    let described = pool.describe(inner).await.ok()?;
    let cols = described.columns();
    if cols.is_empty() {
        return None;
    }

    let type_names: Vec<String> =
        cols.iter().map(|c| c.type_info().name().to_ascii_lowercase()).collect();
    let mut distinct = type_names.clone();
    distinct.sort();
    distinct.dedup();
    let text_only = types_without_binary_output(pool, &distinct).await;
    if text_only.is_empty() {
        return None;
    }

    let mut seen = std::collections::HashSet::new();
    let mut parts = Vec::with_capacity(cols.len());
    for (col, type_name) in cols.iter().zip(&type_names) {
        let name = col.name();
        if name.is_empty() || !seen.insert(name.to_string()) {
            return None;
        }
        if text_only.iter().any(|t| t == type_name) {
            let spec = TextOnlyColumn { name: name.to_string(), type_name: type_name.clone() };
            parts.push(text_projection(&spec).ok()?);
        } else {
            parts.push(quoted_column(name).ok()?);
        }
    }
    Some(format!("SELECT {} FROM ({inner}) AS _stroke_text", parts.join(", ")))
}

/// Column names of a table, memoised for sort/filter/search fetches.
///
/// Every sorted, filtered or searched page validates its column names against
/// the table, and that used to be a catalog round trip in front of the rows on
/// every sort click and filter keystroke. The list is cached per table for
/// `COLUMN_NAMES_TTL`; `refresh` (a table open) re-reads it, and so does any
/// request naming a column the cached list lacks, so a column added since is
/// never refused.
static COLUMN_NAMES_CACHE: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, (std::time::Instant, Vec<String>)>>,
> = std::sync::OnceLock::new();
const COLUMN_NAMES_TTL: std::time::Duration = std::time::Duration::from_secs(60);

pub(super) async fn cached_table_column_names(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
    refresh: bool,
    needed: &[&str],
) -> Result<Vec<String>, String> {
    let key = pool_table_key(pool, schema, table);
    let cache = COLUMN_NAMES_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if !refresh {
        let hit = cache.lock().ok().and_then(|m| m.get(&key).cloned());
        if let Some((at, cols)) = hit {
            if at.elapsed() < COLUMN_NAMES_TTL && needed.iter().all(|n| cols.iter().any(|c| c == n)) {
                return Ok(cols);
            }
        }
    }
    let cols = fetch_table_column_names(pool, schema, table).await?;
    if let Ok(mut m) = cache.lock() {
        if m.len() > 4096 {
            m.retain(|_, (at, _)| at.elapsed() < COLUMN_NAMES_TTL);
        }
        m.insert(key, (std::time::Instant::now(), cols.clone()));
    }
    Ok(cols)
}

pub(super) async fn fetch_table_column_names(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    validate_ident(schema)?;
    validate_ident(table)?;
    // pg_attribute is faster than information_schema.columns
    let rows = sqlx::query(
        r#"
        SELECT a.attname::text
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
        "#,
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load columns: {e}"))?;

    Ok(rows
        .iter()
        .filter_map(|r| r.try_get::<String, _>(0).ok())
        .collect())
}

/// A column as the grid search sees it: its name and its type's category
/// (`pg_type.typcategory`: N numeric, D date/time, B boolean, S string, ...).
#[derive(Clone, Debug)]
pub(super) struct SearchColumn {
    pub name: String,
    pub category: char,
    pub type_name: String,
}

static SEARCH_COLUMNS_CACHE: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, (std::time::Instant, Vec<SearchColumn>)>>,
> = std::sync::OnceLock::new();

/// Columns with their types, for the search predicate. Cached like the names.
pub(super) async fn cached_search_columns(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
    refresh: bool,
) -> Result<Vec<SearchColumn>, String> {
    let key = pool_table_key(pool, schema, table);
    let cache = SEARCH_COLUMNS_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    if !refresh {
        if let Some((at, cols)) = cache.lock().ok().and_then(|m| m.get(&key).cloned()) {
            if at.elapsed() < COLUMN_NAMES_TTL {
                return Ok(cols);
            }
        }
    }
    validate_ident(schema)?;
    validate_ident(table)?;
    let rows = sqlx::query(
        r#"
        SELECT a.attname::text, t.typcategory::text, t.typname::text
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_type t ON t.oid = a.atttypid
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
        "#,
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load columns: {e}"))?;
    let cols: Vec<SearchColumn> = rows
        .iter()
        .filter_map(|r| {
            Some(SearchColumn {
                name: r.try_get::<String, _>(0).ok()?,
                category: r.try_get::<String, _>(1).ok()?.chars().next().unwrap_or('X'),
                type_name: r.try_get::<String, _>(2).ok().unwrap_or_default(),
            })
        })
        .collect();
    if let Ok(mut m) = cache.lock() {
        if m.len() > 4096 {
            m.retain(|_, (at, _)| at.elapsed() < COLUMN_NAMES_TTL);
        }
        m.insert(key, (std::time::Instant::now(), cols.clone()));
    }
    Ok(cols)
}

/// Whether a column's text form could contain `term` at all, judged by its
/// type alone. A number prints as digits, a sign, a point and an exponent, so
/// "Product 1" can never be inside one; skipping it saves casting every value
/// of it to text on every row of the scan, which on a 5M-row table was most
/// of a search's time. Conservative: anything unsure is searched.
pub(super) fn column_could_contain(col: &SearchColumn, term: &str) -> bool {
    let lower = term.to_lowercase();
    match col.category {
        // Numbers: 12.5, -3, 1e+21, NaN, Infinity.
        'N' if col.type_name != "money" => {
            term.chars().all(|c| c.is_ascii_digit() || ".-+eE".contains(c))
                || "nan".contains(lower.as_str())
                || "-infinity".contains(lower.as_str())
        }
        // Dates and times: 2026-11-15 13:00:00.5+00, 13:00, plus infinity and BC.
        'D' => {
            term.chars().all(|c| c.is_ascii_digit() || "-:. +".contains(c))
                || "-infinity".contains(lower.as_str())
                || lower.trim() == "bc"
        }
        'B' => "true".contains(lower.as_str()) || "false".contains(lower.as_str()),
        _ if col.type_name == "uuid" => term.chars().all(|c| c.is_ascii_hexdigit() || c == '-'),
        _ => true,
    }
}

/// The plain (not regex) search across `columns`, as fast as Postgres can run
/// it while matching what ILIKE / LIKE would.
///
/// - Columns that can't contain the term are left out (column_could_contain);
///   with none left the predicate is FALSE and the scan never starts.
/// - A term without letters has no case, so case-insensitive is plain LIKE:
///   on 5M rows a numeric search took 6.4s with ILIKE and 1.4s with LIKE.
/// - Otherwise `lower(col) LIKE lower($1)`: the same rows as ILIKE, about
///   twice as fast (2.05s vs 1.2s on one text column).
fn build_plain_search(
    builder: &mut QueryBuilder,
    columns: &[SearchColumn],
    term: &str,
    case_sensitive: bool,
) {
    let has_case = term.chars().any(|c| c.is_lowercase() || c.is_uppercase());
    let insensitive = !case_sensitive && has_case;
    let searched: Vec<&SearchColumn> = columns.iter().filter(|c| column_could_contain(c, term)).collect();
    if searched.is_empty() {
        builder.push_condition("FALSE".to_string(), None);
        return;
    }
    let pattern = builder.push_bind(format!("%{}%", escape_ilike_pattern(term)));
    let parts: Vec<String> = searched
        .iter()
        .filter_map(|c| quoted_column(&c.name).ok().map(|col| (col, c)))
        .map(|(col, c)| {
            // Text needs no cast; everything else is searched as it prints.
            let text = if c.category == 'S' { col } else { format!("{col}::text") };
            if insensitive {
                format!("lower({text}) LIKE lower({pattern}) ESCAPE '\\'")
            } else {
                format!("{text} LIKE {pattern} ESCAPE '\\'")
            }
        })
        .collect();
    builder.push_condition(format!("({})", parts.join(" OR ")), None);
}

fn ensure_column(column: &str, allowed: &[String]) -> Result<(), String> {
    if allowed.iter().any(|c| c == column) {
        Ok(())
    } else if allowed.is_empty() {
        // No columns at all: the table itself is gone (dropped or renamed since
        // it was listed). "Unknown column: id" sent people looking at the column.
        Err("This table no longer exists. It may have been dropped or renamed; refresh the table list.".to_string())
    } else {
        Err(format!("Unknown column: {column}"))
    }
}

/// Map a PostgreSQL data type name to the cast suffix for a bound `TEXT` parameter.
/// Casting the *parameter* (`$1::integer`) lets the query planner use indexes on
/// the column; casting the *column* (`col::text`) makes every condition non-SARGable.
fn pg_param_cast(data_type: Option<&str>) -> &'static str {
    match data_type.unwrap_or("").to_lowercase().as_str() {
        "integer" | "int" | "int2" | "int4" | "int8" | "smallint" | "bigint"
        | "serial" | "smallserial" | "bigserial" => "::bigint",
        "real" | "float4" | "float8" | "double precision" => "::float8",
        "numeric" | "decimal" | "money" => "::numeric",
        "date" => "::date",
        "timestamp" | "timestamp without time zone" | "timestamp with time zone"
        | "timestamptz" => "::timestamptz",
        "time" | "time without time zone" | "time with time zone" | "timetz" => "::timetz",
        "boolean" | "bool" => "::boolean",
        "uuid" => "::uuid",
        _ => "", // text / varchar / unknown: bind as text, compare as text
    }
}

/// True for a bare `YYYY-MM-DD` value (no time-of-day). Such a value applied to
/// a timestamp column must match the whole calendar day `[date, date+1)` rather
/// than the midnight instant - otherwise `= '2026-07-06'` compiles to
/// `= '2026-07-06 00:00:00'` and never matches a real timestamp (the filter bug).
fn is_date_only(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

/// Whether `v` can be parsed as the type `cast` names.
///
/// A filter value is typed by the user, so "asdf" on a uuid column is routine,
/// not exceptional - but the comparison binds it as `$1::uuid` and Postgres
/// rejects the whole statement, so the grid showed "invalid input syntax for
/// type uuid" where it should have shown an empty table. A value that cannot be
/// parsed also cannot equal any row, which is a *result*, not an error: callers
/// below turn a `false` here into a constant condition and the query returns
/// zero rows.
///
/// Deliberately permissive about shape, strict only about what Postgres itself
/// would refuse. Timestamps are left to the server: the accepted grammar is far
/// wider than anything worth reimplementing here, and a malformed one is rare
/// enough that erroring is acceptable.
fn value_parses_as(cast: &str, v: &str) -> bool {
    let t = v.trim();
    match cast {
        "::bigint" => t.parse::<i64>().is_ok(),
        "::float8" => t.parse::<f64>().is_ok(),
        "::numeric" => {
            !t.is_empty()
                && t.parse::<f64>().is_ok()
        }
        "::boolean" => matches!(
            t.to_ascii_lowercase().as_str(),
            "t" | "f" | "true" | "false" | "y" | "n" | "yes" | "no" | "on" | "off" | "1" | "0"
        ),
        "::uuid" => {
            // 32 hex digits, with or without the four dashes, optionally braced.
            let core = t.trim_start_matches('{').trim_end_matches('}');
            let hex: Vec<char> = core.chars().filter(|c| *c != '-').collect();
            hex.len() == 32 && hex.iter().all(|c| c.is_ascii_hexdigit())
        }
        _ => true,
    }
}

fn build_filter_condition(
    builder: &mut QueryBuilder,
    column: &str,
    op: &str,
    value: Option<&str>,
    conjunct: Option<&str>,
    data_type: Option<&str>,
) -> Result<(), String> {
    let col = quoted_column(column)?;
    let cast = pg_param_cast(data_type);
    // A value the column's type cannot represent matches nothing, so say that in
    // SQL rather than letting the cast blow up the statement. `neq` inverts: a
    // value no row can hold is distinct from every row, so every row matches.
    if matches!(op, "eq" | "neq" | "gt" | "gte" | "lt" | "lte") {
        let v = value.unwrap_or("");
        if !cast.is_empty() && !value_parses_as(cast, v) {
            let cond = if op == "neq" { "TRUE" } else { "FALSE" };
            builder.push_condition(cond.to_string(), conjunct);
            return Ok(());
        }
    }
    // A bare date on a timestamp column means "the whole day", handled per-op
    // below (half-open [date, date+1) ranges). Pure `date`/`time` columns and
    // values that carry a time-of-day keep exact comparison.
    let ts = cast == "::timestamptz";
    // When the column type is known we can cast the *parameter* and leave the
    // column uncast, making the condition SARGable (index-eligible).
    // For unknown types we fall back to casting the column to text.
    let typed = !cast.is_empty();
    match op {
        "is_null" => {
            builder.push_condition(format!("{col} IS NULL"), conjunct);
        }
        "is_not_null" => {
            builder.push_condition(format!("{col} IS NOT NULL"), conjunct);
        }
        "eq" => {
            let v = value.unwrap_or("");
            let day = ts && is_date_only(v);
            let p = builder.push_bind(v.to_string());
            let cond = if day { format!("({col} >= {p}{cast} AND {col} < {p}{cast} + interval '1 day')") }
                       else if typed { format!("{col} = {p}{cast}") }
                       else    { format!("{col}::text = {p}") };
            builder.push_condition(cond, conjunct);
        }
        "neq" => {
            let v = value.unwrap_or("");
            let day = ts && is_date_only(v);
            let p = builder.push_bind(v.to_string());
            let cond = if day { format!("({col} < {p}{cast} OR {col} >= {p}{cast} + interval '1 day')") }
                       else if typed { format!("{col} IS DISTINCT FROM {p}{cast}") }
                       else    { format!("{col}::text IS DISTINCT FROM {p}") };
            builder.push_condition(cond, conjunct);
        }
        "gt" => {
            let v = value.unwrap_or("");
            let day = ts && is_date_only(v);
            let p = builder.push_bind(v.to_string());
            // "after 2026-07-06" (whole day) means at/after the start of the next day.
            let cond = if day { format!("{col} >= {p}{cast} + interval '1 day'") }
                       else if typed { format!("{col} > {p}{cast}") }
                       else    { format!("{col}::text > {p}") };
            builder.push_condition(cond, conjunct);
        }
        "gte" => {
            let p = builder.push_bind(value.unwrap_or("").to_string());
            let cond = if typed { format!("{col} >= {p}{cast}") }
                       else    { format!("{col}::text >= {p}") };
            builder.push_condition(cond, conjunct);
        }
        "lt" => {
            let p = builder.push_bind(value.unwrap_or("").to_string());
            let cond = if typed { format!("{col} < {p}{cast}") }
                       else    { format!("{col}::text < {p}") };
            builder.push_condition(cond, conjunct);
        }
        "lte" => {
            let v = value.unwrap_or("");
            let day = ts && is_date_only(v);
            let p = builder.push_bind(v.to_string());
            // "on or before 2026-07-06" (whole day) means before the next day starts.
            let cond = if day { format!("{col} < {p}{cast} + interval '1 day'") }
                       else if typed { format!("{col} <= {p}{cast}") }
                       else    { format!("{col}::text <= {p}") };
            builder.push_condition(cond, conjunct);
        }
        "contains" => {
            let raw = value.unwrap_or("");
            let p = builder.push_bind(format!("%{}%", escape_ilike_pattern(raw)));
            builder.push_condition(format!("{col}::text ILIKE {p} ESCAPE '\\'"), conjunct);
        }
        "not_contains" => {
            let raw = value.unwrap_or("");
            let p = builder.push_bind(format!("%{}%", escape_ilike_pattern(raw)));
            // A NULL cell contains nothing, so it satisfies "does not contain".
            builder.push_condition(format!("({col} IS NULL OR NOT ({col}::text ILIKE {p} ESCAPE '\\'))"), conjunct);
        }
        "starts_with" => {
            let raw = value.unwrap_or("");
            let p = builder.push_bind(format!("{}%", escape_ilike_pattern(raw)));
            builder.push_condition(format!("{col}::text ILIKE {p} ESCAPE '\\'"), conjunct);
        }
        "ends_with" => {
            let raw = value.unwrap_or("");
            let p = builder.push_bind(format!("%{}", escape_ilike_pattern(raw)));
            builder.push_condition(format!("{col}::text ILIKE {p} ESCAPE '\\'"), conjunct);
        }
        "between" => {
            let raw = value.unwrap_or("");
            let mut parts = raw.splitn(2, ',');
            let from = parts.next().unwrap_or("").trim().to_string();
            let to   = parts.next().unwrap_or("").trim().to_string();
            match (from.is_empty(), to.is_empty()) {
                (true, true) => { /* both empty - nothing to filter on, skip */ }
                (false, true) => {
                    // only lower bound set
                    let p1 = builder.push_bind(from);
                    let cond = if typed { format!("{col} >= {p1}{cast}") }
                               else    { format!("{col}::text >= {p1}") };
                    builder.push_condition(cond, conjunct);
                }
                (true, false) => {
                    // only upper bound set
                    let to_day = ts && is_date_only(&to);
                    let p2 = builder.push_bind(to);
                    let cond = if to_day { format!("{col} < {p2}{cast} + interval '1 day'") }
                               else if typed { format!("{col} <= {p2}{cast}") }
                               else    { format!("{col}::text <= {p2}") };
                    builder.push_condition(cond, conjunct);
                }
                (false, false) => {
                    // Lower bound is a start-of-day, which is already correct; the
                    // upper bound must include the whole end day when it's a bare date.
                    let to_day = ts && is_date_only(&to);
                    let p1 = builder.push_bind(from);
                    let p2 = builder.push_bind(to);
                    let cond = if typed {
                        let upper = if to_day { format!("{col} < {p2}{cast} + interval '1 day'") }
                                    else { format!("{col} <= {p2}{cast}") };
                        format!("({col} >= {p1}{cast} AND {upper})")
                    } else {
                        format!("({col}::text >= {p1} AND {col}::text <= {p2})")
                    };
                    builder.push_condition(cond, conjunct);
                }
            }
        }
        _ => return Err(format!("Unsupported filter operator: {op}")),
    }
    Ok(())
}

/// Build an OR-across-all-columns condition for the `__any__` sentinel.
/// Binds the pattern value once and references it in every column condition.
fn build_any_column_condition(
    builder: &mut QueryBuilder,
    columns: &[String],
    op: &str,
    value: &str,
    conjunct: Option<&str>,
) -> Result<(), String> {
    if columns.is_empty() || value.is_empty() {
        return Ok(());
    }
    let parts: Vec<String> = match op {
        "contains" => {
            let p = builder.push_bind(format!("%{}%", escape_ilike_pattern(value)));
            columns.iter().filter_map(|c| quoted_column(c).ok())
                .map(|col| format!("{col}::text ILIKE {p} ESCAPE '\\'")).collect()
        }
        "starts_with" => {
            let p = builder.push_bind(format!("{}%", escape_ilike_pattern(value)));
            columns.iter().filter_map(|c| quoted_column(c).ok())
                .map(|col| format!("{col}::text ILIKE {p} ESCAPE '\\'")).collect()
        }
        "ends_with" => {
            let p = builder.push_bind(format!("%{}", escape_ilike_pattern(value)));
            columns.iter().filter_map(|c| quoted_column(c).ok())
                .map(|col| format!("{col}::text ILIKE {p} ESCAPE '\\'")).collect()
        }
        "eq" => {
            let p = builder.push_bind(value.to_string());
            columns.iter().filter_map(|c| quoted_column(c).ok())
                .map(|col| format!("{col}::text = {p}")).collect()
        }
        _ => return Err(format!("Unsupported operator for any-column filter: {op}")),
    };
    if !parts.is_empty() {
        builder.push_condition(format!("({})", parts.join(" OR ")), conjunct);
    }
    Ok(())
}

/// `search_case_sensitive` picks the OPERATOR, rather than being folded into
/// the pattern.
///
/// The frontend used to express "match case" for Postgres by prefixing the
/// regex with the ARE option `(?c)` and leaving the operator as `~*`, so the
/// flag never reached this function at all - Postgres was the one engine whose
/// case-sensitive substring search was impossible to express (it always
/// `ILIKE`d), and a pattern-level option is a silent no-op the moment anything
/// prepends to the pattern. `~` vs `~*` and `LIKE` vs `ILIKE` say the same
/// thing in a way the query plan and a log line both show.
pub(super) fn build_where(
    columns: &[String],
    search: Option<&str>,
    search_is_regex: bool,
    search_case_sensitive: bool,
    filters: &[RowFilter],
) -> Result<WhereClause, String> {
    build_where_typed(columns, None, search, search_is_regex, search_case_sensitive, filters)
}

/// build_where with the columns' types, which lets a plain search skip the
/// columns that can't match (see build_plain_search).
pub(super) fn build_where_typed(
    columns: &[String],
    search_columns: Option<&[SearchColumn]>,
    search: Option<&str>,
    search_is_regex: bool,
    search_case_sensitive: bool,
    filters: &[RowFilter],
) -> Result<WhereClause, String> {
    let mut builder = QueryBuilder::new();

    if let Some(term) = search.map(str::trim).filter(|s| !s.is_empty()) {
        if let (false, Some(typed)) = (search_is_regex, search_columns) {
            build_plain_search(&mut builder, typed, term, search_case_sensitive);
        } else if search_is_regex {
            let op = if search_case_sensitive { "~" } else { "~*" };
            let pattern = builder.push_bind(term.to_string());
            let parts: Vec<String> = columns
                .iter()
                .filter_map(|c| quoted_column(c).ok().map(|col| format!("{col}::text {op} {pattern}")))
                .collect();
            if !parts.is_empty() {
                builder.push_condition(format!("({})", parts.join(" OR ")), None);
            }
        } else {
            let op = if search_case_sensitive { "LIKE" } else { "ILIKE" };
            let pattern = builder.push_bind(format!("%{}%", escape_ilike_pattern(term)));
            let parts: Vec<String> = columns
                .iter()
                .filter_map(|c| quoted_column(c).ok().map(|col| format!("{col}::text {op} {pattern} ESCAPE '\\'")))
                .collect();
            if !parts.is_empty() {
                builder.push_condition(format!("({})", parts.join(" OR ")), None);
            }
        }
    }

    for filter in filters {
        let op = filter.op.as_str();
        let conjunct = filter.conjunct.as_deref();

        if op == super::sql_util::RAW_SQL_FILTER_OP {
            let raw = filter.value.as_deref().unwrap_or("");
            if let Some(expr) = super::sql_util::raw_where_expr(raw, super::sql_util::RawFilterDialect::Postgres)? {
                builder.push_condition(expr, conjunct);
            }
            continue;
        }

        if filter.column == "__any__" {
            let value = filter.value.as_deref().unwrap_or("").trim();
            if !value.is_empty() {
                build_any_column_condition(&mut builder, columns, op, value, conjunct)?;
            }
            continue;
        }

        ensure_column(&filter.column, columns)?;
        let data_type = filter.data_type.as_deref();
        if op != "is_null" && op != "is_not_null" {
            let value = filter.value.as_deref().unwrap_or("").trim();
            // For "between", allow partial values (handled inside build_filter_condition).
            // For everything else, skip if the value is blank.
            if value.is_empty() && op != "between" {
                continue;
            }
            build_filter_condition(&mut builder, &filter.column, op, Some(value), conjunct, data_type)?;
        } else {
            build_filter_condition(&mut builder, &filter.column, op, None, conjunct, data_type)?;
        }
    }

    Ok(builder.build())
}

/// One key of a multi-column sort. Serialized camelCase from the frontend.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortSpec {
    pub column: String,
    pub direction: Option<String>,
}

fn build_order_by(
    columns: &[String],
    sort_column: Option<&str>,
    sort_direction: Option<&str>,
    sorts: &[SortSpec],
    // Null placement for every ORDER BY term. `Some("first")`/`Some("last")` map
    // to the explicit clause; anything else (including None/"unset") keeps the
    // historical NULLS LAST default so existing behavior doesn't regress.
    nulls_order: Option<&str>,
) -> Result<String, String> {
    let nulls = match nulls_order {
        Some("first") => "NULLS FIRST",
        _ => "NULLS LAST",
    };
    // Multi-column sort (shift-click headers) takes precedence when present;
    // each key becomes an ORDER BY term in priority order.
    if !sorts.is_empty() {
        let mut parts = Vec::with_capacity(sorts.len());
        for s in sorts {
            let column = s.column.trim();
            if column.is_empty() {
                continue;
            }
            ensure_column(column, columns)?;
            let col = quoted_column(column)?;
            let dir = match s.direction.as_deref().unwrap_or("asc").to_ascii_lowercase().as_str() {
                "desc" => "DESC",
                "asc" => "ASC",
                other => return Err(format!("Invalid sort direction: {other}")),
            };
            parts.push(format!("{col} {dir} {nulls}"));
        }
        return Ok(if parts.is_empty() {
            String::new()
        } else {
            format!(" ORDER BY {}", parts.join(", "))
        });
    }

    let Some(column) = sort_column.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(String::new());
    };
    ensure_column(column, columns)?;
    let col = quoted_column(column)?;
    let dir = match sort_direction.unwrap_or("asc").to_ascii_lowercase().as_str() {
        "desc" => "DESC",
        "asc" => "ASC",
        other => return Err(format!("Invalid sort direction: {other}")),
    };
    Ok(format!(" ORDER BY {col} {dir} {nulls}"))
}

const MAX_PAGE_LIMIT: i64 = 5_000_000;

/// Bind a page query's parameters in the fixed order the SQL is built with:
/// WHERE binds, then either the keyset cursor + limit, or limit + offset. Taken
/// out of line so a page can be re-issued with a different SELECT list.
/// The exact number of matching rows, when the page itself proves it: an
/// OFFSET page that came back short has reached the end, so the total is what
/// was skipped plus what arrived. `None` for a full page, a failed one, a
/// keyset page (its offset is not a position), or an empty page past the
/// start (the offset may be beyond the end).
fn short_page_total<R>(rows: &Result<Vec<R>, sqlx::Error>, keyset: bool, limit: i64, offset: i64) -> Option<i64> {
    let n = rows.as_ref().ok()?.len() as i64;
    (!keyset && n < limit && (n > 0 || offset == 0)).then_some(offset + n)
}

/// Which grid view a row fetch belongs to: the tab, and the load it is part of
/// (each new load of a tab - another page size, sort, filter or table - has a
/// higher number; the windows of one load share it).
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchTag {
    pub group: String,
    pub generation: u64,
}

/// Row fetches in flight, by tab, so a newer load of the tab stops the older
/// ones on the server. The grid already ignored a superseded fetch's rows, but
/// the query ran on: a table of half-megabyte rows queued page after page
/// behind the one wanted, holding connections and the link, and the grid sat
/// on skeletons. Changing the page size mid-load now cancels what it replaces.
struct RowFetches {
    /// group -> (newest generation seen, fetches running).
    running: std::sync::Mutex<HashMap<String, (u64, Vec<RunningFetch>)>>,
}

struct RunningFetch {
    generation: u64,
    pid: u32,
    /// Fired when a newer load supersedes this fetch: it drops its connection.
    stop: Option<tokio::sync::oneshot::Sender<()>>,
}

static ROW_FETCHES: std::sync::LazyLock<RowFetches> =
    std::sync::LazyLock::new(|| RowFetches { running: std::sync::Mutex::new(HashMap::new()) });

impl RowFetches {
    /// Register a fetch. None when a newer load of its tab has already started:
    /// the caller then skips the query. Older fetches of the group are stopped.
    fn begin(&self, pool: &sqlx::PgPool, tag: &FetchTag, pid: u32) -> Option<tokio::sync::oneshot::Receiver<()>> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut stale: Vec<u32> = Vec::new();
        {
            let Ok(mut map) = self.running.lock() else { return Some(rx) };
            if map.len() > 512 {
                map.retain(|_, (_, list)| !list.is_empty());
            }
            let entry = map.entry(tag.group.clone()).or_insert((0, Vec::new()));
            if tag.generation < entry.0 {
                return None;
            }
            if tag.generation > entry.0 {
                entry.0 = tag.generation;
                entry.1.retain_mut(|f| {
                    if f.generation < tag.generation {
                        if let Some(stop) = f.stop.take() {
                            let _ = stop.send(());
                        }
                        stale.push(f.pid);
                        false
                    } else {
                        true
                    }
                });
            }
            entry.1.push(RunningFetch { generation: tag.generation, pid, stop: Some(tx) });
        }
        for pid in stale {
            let pool = pool.clone();
            // Only a query of this user on this database that is still running:
            // behind a pooler the startup pid is the pooler's, and this must not
            // reach anyone else's backend if it happens to share the number.
            tokio::spawn(async move {
                let _ = sqlx::query(
                    "SELECT pg_cancel_backend(pid) FROM pg_stat_activity \
                     WHERE pid = $1 AND usename = current_user AND datname = current_database() AND state = 'active'",
                )
                .bind(pid as i32)
                .execute(&pool)
                .await;
            });
        }
        Some(rx)
    }

    /// Stop every running fetch whose group starts with `prefix` (Find in
    /// database's Stop): each drops its connection and its statement is
    /// cancelled on the server. Their groups are retired, so a fetch of those
    /// groups that has not started yet skips its query. Returns how many ran.
    fn cancel_prefix(&self, pool: &sqlx::PgPool, prefix: &str) -> usize {
        let mut pids: Vec<u32> = Vec::new();
        if let Ok(mut map) = self.running.lock() {
            for (group, (generation, list)) in map.iter_mut() {
                if !group.starts_with(prefix) {
                    continue;
                }
                *generation = u64::MAX;
                for f in list.iter_mut() {
                    if let Some(stop) = f.stop.take() {
                        let _ = stop.send(());
                    }
                    pids.push(f.pid);
                }
                list.clear();
            }
        }
        let n = pids.len();
        for pid in pids {
            let pool = pool.clone();
            tokio::spawn(async move {
                let _ = sqlx::query(
                    "SELECT pg_cancel_backend(pid) FROM pg_stat_activity \
                     WHERE pid = $1 AND usename = current_user AND datname = current_database() AND state = 'active'",
                )
                .bind(pid as i32)
                .execute(&pool)
                .await;
            });
        }
        n
    }

    fn end(&self, tag: &FetchTag, pid: u32) {
        if let Ok(mut map) = self.running.lock() {
            if let Some((_, list)) = map.get_mut(&tag.group) {
                if let Some(i) = list.iter().position(|f| f.generation == tag.generation && f.pid == pid) {
                    list.swap_remove(i);
                }
            }
        }
    }
}

/// Stop the row fetches whose tag group starts with `prefix`; how many ran.
pub fn cancel_row_fetches(pool: &sqlx::PgPool, prefix: &str) -> usize {
    ROW_FETCHES.cancel_prefix(pool, prefix)
}

/// The page query, stoppable by a newer load of the same tab when tagged.
///
/// Stopping is two things. `pg_cancel_backend` ends the statement, but what the
/// server has already written sits in socket buffers, and handing the
/// connection back to the pool drains it first: on a 3 Mbit link a cancelled
/// load still delivered ~10 s of rows ahead of the page that replaced it. So
/// the superseded fetch also drops its connection, which closes the socket and
/// stops the server sending. The pid comes from the startup message, so
/// tagging costs no round trip.
async fn fetch_page(
    pool: &sqlx::PgPool,
    query: sqlx::query::Query<'_, sqlx::Postgres, sqlx::postgres::PgArguments>,
    tag: Option<&FetchTag>,
) -> Result<Vec<sqlx::postgres::PgRow>, sqlx::Error> {
    let Some(tag) = tag else { return query.fetch_all(pool).await };
    let mut conn = pool.acquire().await?;
    let pid = conn.backend_process_id();
    let Some(stop) = ROW_FETCHES.begin(pool, tag, pid) else {
        return Err(sqlx::Error::Protocol(SUPERSEDED_FETCH.into()));
    };
    let res = tokio::select! {
        r = query.fetch_all(&mut *conn) => Some(r),
        Ok(()) = stop => None,
    };
    ROW_FETCHES.end(tag, pid);
    match res {
        Some(r) => r,
        None => {
            // Out of the pool and dropped: the socket closes, nothing drains.
            discard_connection(pid);
            drop(conn.detach());
            Err(sqlx::Error::Protocol(SUPERSEDED_FETCH.into()))
        }
    }
}

/// Backends whose connection must be closed, not reused, when the pool gets it
/// back: a stopped run or a superseded fetch. Returned as usual, sqlx pings the
/// connection first, which reads the rest of the abandoned result off the
/// socket: megabytes on a large `SELECT *`, at the speed of the link, ahead of
/// whatever runs next (connection.rs `after_release` checks this set).
static DISCARD: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<u32>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(std::collections::HashSet::new()));

/// Resolves once `flag` is raised (Stop). Polled every 50ms: cheap beside a
/// network read, and the stream it races is what does the work.
async fn wait_cancelled(flag: &AtomicBool) {
    while !flag.load(Ordering::Relaxed) {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// Close this backend's connection when it is released instead of reusing it.
pub(crate) fn discard_connection(pid: u32) {
    if let Ok(mut set) = DISCARD.lock() {
        if set.len() > 4096 {
            set.clear();
        }
        set.insert(pid);
    }
}

/// True (once) when the connection was marked to be closed on release.
pub(crate) fn take_discard(pid: u32) -> bool {
    DISCARD.lock().map(|mut set| set.remove(&pid)).unwrap_or(false)
}

/// What a fetch replaced by a newer load of its tab reports. Nobody reads it:
/// the grid drops a superseded fetch's result, error or rows.
pub const SUPERSEDED_FETCH: &str = "Superseded by a newer load of this table";

fn bind_page<'q>(
    sql: &'q str,
    where_binds: &'q [String],
    keyset_bind: Option<&'q String>,
    limit: i64,
    offset: i64,
) -> sqlx::query::Query<'q, sqlx::Postgres, sqlx::postgres::PgArguments> {
    let mut q = sqlx::query(sql);
    for value in where_binds {
        q = q.bind(value.as_str());
    }
    match keyset_bind {
        Some(v) => q.bind(v.as_str()).bind(limit),
        None => q.bind(limit).bind(offset),
    }
}

/// The SQL family a typed filter expression is checked against for this
/// connection - see `sql_util::raw_where_expr`.
pub(crate) fn raw_filter_dialect(conn: &ActiveConnection) -> super::sql_util::RawFilterDialect {
    use super::sql_util::RawFilterDialect as D;
    match conn {
        ActiveConnection::Postgres(_) => D::Postgres,
        ActiveConnection::Mysql(_) => D::Mysql,
        ActiveConnection::Sqlite(_) | ActiveConnection::D1(_) | ActiveConnection::LibSql(_) => D::Sqlite,
        ActiveConnection::Duckdb(_) => D::Duckdb,
        ActiveConnection::Oracle(_) => D::Oracle,
        ActiveConnection::Mssql(_) | ActiveConnection::Clickhouse(_) | ActiveConnection::Posthog(_) | ActiveConnection::Redis(_) | ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) | ActiveConnection::Spanner(_) | ActiveConnection::Bigquery(_) | ActiveConnection::Snowflake(_) | ActiveConnection::Odbc(_) => D::Literal,
    }
}

/// Check every typed SQL filter before any engine builds its query, so a bad
/// expression is an error the filter bar can show - never a filter quietly
/// dropped from a result that still looks filtered (the literal-SQL engines'
/// builders can't return one).
pub(crate) fn validate_raw_filters(conn: &ActiveConnection, filters: Option<&[RowFilter]>) -> Result<(), String> {
    if matches!(conn, ActiveConnection::Redis(_)) {
        if filters.unwrap_or(&[]).iter().any(|f| f.op == super::sql_util::RAW_SQL_FILTER_OP) {
            return Err("SQL filters aren't available for Redis".into());
        }
        return Ok(());
    }
    let dialect = raw_filter_dialect(conn);
    for f in filters.unwrap_or(&[]) {
        if f.op == super::sql_util::RAW_SQL_FILTER_OP {
            super::sql_util::raw_where_expr(f.value.as_deref().unwrap_or(""), dialect)?;
        }
    }
    Ok(())
}

pub async fn get_table_rows(
    state: Db<'_>,
    schema: String,
    table: String,
    limit: i64,
    offset: i64,
    search: Option<String>,
    search_is_regex: bool,
    // Case-sensitive substring search (drops the default case-folding). Honored
    // by SQLite/D1/LibSQL/MySQL; Postgres bakes case into the pattern instead.
    search_case_sensitive: bool,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    filters: Option<Vec<RowFilter>>,
    // When false, skip the catalog metadata queries (enums/nullable/pk/fk) and
    // return only rows + column types. Used for repeat fetches of the same table
    // (pagination, sort, filter, live refresh) where that metadata is unchanged
    // and the frontend already holds it - cutting several round-trips per fetch.
    include_meta: bool,
    // When false, skip the row count entirely and return total = -1 (unknown).
    // The frontend then fetches the count in the background via `count_table_rows`
    // so opening a table / changing filters paints rows immediately instead of
    // waiting on COUNT(*). Postgres-only; other engines ignore it and always count.
    include_count: bool,
    // Multi-column sort keys (Postgres). When non-empty they override
    // sort_column/sort_direction; other engines ignore this and use the single
    // sort_column (the primary key), so multi-sort degrades gracefully.
    sorts: Vec<SortSpec>,
    // Keyset (cursor) pagination anchor. When Some, the page is fetched with a
    // keyset predicate instead of OFFSET (Postgres path only; other engines and
    // absent = classic OFFSET). The caller only sends this when it's safe
    // (single-column key, ordering by that key), else it falls back to offset.
    keyset: Option<KeysetCursor>,
    // Null placement for the ORDER BY ("first"/"last", or None to keep the
    // NULLS LAST default). Applied on the dialects that support explicit null
    // placement (Postgres, SQLite, D1/libSQL, MySQL); ignored by ClickHouse/etc.
    nulls_order: Option<String>,
    // When false, wide columns are fetched whole - the behaviour before they
    // were measured, kept behind a setting for anyone who wants every value on
    // the page whatever it costs.
    preview_wide: bool,
    // The grid view this fetch is for (Postgres): a newer load of the same tab
    // cancels it on the server. None = not cancellable (mirror, one-offs).
    fetch_tag: Option<FetchTag>,
) -> Result<TableRows, String> {
    if limit > MAX_PAGE_LIMIT {
        return Err(format!("Limit {limit} exceeds the maximum of {MAX_PAGE_LIMIT} rows per page"));
    }
    if limit <= 0 {
        return Err("Limit must be at least 1".to_string());
    }
    if offset < 0 {
        return Err("Offset must be 0 or greater".to_string());
    }
    validate_raw_filters(&require_conn(&state)?, filters.as_deref())?;

    match require_conn(&state)? {
        ActiveConnection::Sqlite(pool) => {
            return super::sqlite::get_table_rows(
                &pool, &table, limit, offset, search, search_case_sensitive, sort_column, sort_direction, filters, include_meta, include_count, keyset, nulls_order,
            ).await;
        }
        ActiveConnection::D1(cfg) => {
            return get_table_rows_remote(&cfg, &table, limit, offset, search, search_case_sensitive, sort_column, sort_direction, filters, include_meta, nulls_order).await;
        }
        ActiveConnection::LibSql(cfg) => {
            return get_table_rows_remote(&cfg, &table, limit, offset, search, search_case_sensitive, sort_column, sort_direction, filters, include_meta, nulls_order).await;
        }
        ActiveConnection::Mysql(pool) => {
            return super::mysql::get_table_rows(
                &pool, &schema, &table, limit, offset, search, search_is_regex, search_case_sensitive, sort_column, sort_direction, filters, include_meta, include_count, keyset, nulls_order,
            ).await;
        }
        ActiveConnection::Clickhouse(cfg) => {
            return super::clickhouse::get_table_rows(
                &cfg, &schema, &table, limit, offset, search, sort_column, sort_direction, filters, include_meta,
            ).await;
        }
        ActiveConnection::Posthog(cfg) => {
            return super::posthog::get_table_rows(&cfg, &table, limit, offset, search, sort_column, sort_direction, filters).await;
        }
        ActiveConnection::Spanner(h) => {
            return super::spanner::get_table_rows(&h, &schema, &table, limit, offset, search, sort_column, sort_direction, filters).await;
        }
        ActiveConnection::Bigquery(h) => {
            return super::bigquery::get_table_rows(&h, &schema, &table, limit, offset, search, sort_column, sort_direction, filters).await;
        }
        ActiveConnection::Snowflake(h) => {
            return super::snowflake::get_table_rows(&h, &schema, &table, limit, offset, search, sort_column, sort_direction, filters).await;
        }
        ActiveConnection::Odbc(h) => {
            return super::odbc::get_table_rows(&h, &schema, &table, limit, offset, search, sort_column, sort_direction, filters).await;
        }
        ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) => {
            return Err("DynamoDB tables open in the DynamoDB page".into());
        }
        ActiveConnection::Redis(cfg) => {
            return super::redis::get_table_rows(
                &cfg, &table, limit, offset, search, sort_column, sort_direction, filters, include_meta,
            ).await;
        }
        ActiveConnection::Duckdb(h) => {
            return super::duckdb::get_table_rows(
                &h, &table, limit, offset, search, sort_column, sort_direction, filters, include_meta,
            ).await;
        }
        ActiveConnection::Mssql(h) => {
            return super::mssql::get_table_rows(
                &h, &schema, &table, limit, offset, search, sort_column, sort_direction, filters, include_meta,
            ).await;
        }
        ActiveConnection::Oracle(h) => {
            return super::oracle::get_table_rows(
                &h, &schema, &table, limit, offset, search, sort_column, sort_direction, filters, include_meta,
            ).await;
        }
        ActiveConnection::Postgres(_) => {}
    }
    let pool = require_pool(&state)?;
    let started = std::time::Instant::now();

    validate_ident(&schema)?;
    validate_ident(&table)?;
    let filters = filters.unwrap_or_default();

    let has_search = search.as_deref().map(str::trim).is_some_and(|s| !s.is_empty());
    let has_sort = sort_column.as_deref().map(str::trim).is_some_and(|s| !s.is_empty()) || !sorts.is_empty();
    let table_columns = if has_search || has_sort || !filters.is_empty() {
        let mut needed: Vec<&str> = filters.iter().map(|f| f.column.as_str()).collect();
        needed.extend(sorts.iter().map(|s| s.column.as_str()));
        needed.extend(sort_column.as_deref());
        cached_table_column_names(&pool, &schema, &table, include_meta, &needed).await?
    } else {
        vec![]
    };
    let search_columns = if has_search && !search_is_regex {
        cached_search_columns(&pool, &schema, &table, include_meta).await.ok()
    } else {
        None
    };
    let where_clause = build_where_typed(&table_columns, search_columns.as_deref(), search.as_deref(), search_is_regex, search_case_sensitive, &filters)?;
    let order_by = build_order_by(
        &table_columns,
        sort_column.as_deref(),
        sort_direction.as_deref(),
        &sorts,
        nulls_order.as_deref(),
    )?;
    let table_ref = format!(r#""{schema}"."{table}""#);

    let count_sql = format!(
        "SELECT COUNT(*)::bigint FROM {table_ref}{}",
        where_clause.sql
    );
    let mut count_query = sqlx::query_scalar::<_, i64>(&count_sql);
    for value in &where_clause.binds {
        count_query = count_query.bind(value.as_str());
    }

    // Keyset (cursor) page when a valid cursor is supplied, otherwise classic
    // OFFSET. The cursor's cast type is sanitized to a safe token subset so it
    // can be interpolated (bound params can't carry a type); an unsafe type falls
    // back to offset. Backward paging fetches in reverse then flips the rows.
    let keyset_ok = keyset.as_ref().filter(|k| {
        !k.sql_type.is_empty()
            && k.sql_type.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == ' ')
    });
    // The keyset predicate (`{col} >/< $val` + `ORDER BY {col}`) has no NULLS
    // handling, so on a NULLABLE ordering column it would skip/reorder NULL rows
    // relative to the OFFSET path (which emits explicit NULLS FIRST/LAST). Only
    // take the fast-path when the ordering column is provably NOT NULL; otherwise
    // fall back to OFFSET, which is always correct.
    let keyset_ok = match keyset_ok {
        Some(k) => {
            let flags = cached_column_flags(&pool, &schema, &table).await?;
            // Require the column to be known AND non-nullable. Unknown column =>
            // don't fast-path (stay safe).
            match flags.get(&k.column).map(|f| f.nullable) {
                Some(false) => Some(k),
                _ => None,
            }
        }
        None => None,
    };
    let keyset_reverse;
    // Cursor value to bind after the WHERE binds (keyset), or None (offset). The
    // SQL string is built here in the outer scope so it outlives `data_query`.
    let keyset_bind: Option<String>;
    // Everything after the SELECT list, so the same page can be re-issued with a
    // different projection if a column turns out to have no binary output.
    let mut data_tail: String;
    // Set when the page is ordered by a primary key taken on trust: what it
    // takes to rebuild the ORDER BY from the catalog if that key is wrong.
    let mut trusted_pk_order: Option<(String, Vec<String>)> = None;
    if let Some(ks) = keyset_ok {
        let col = quoted_column(&ks.column)?;
        let op = if ks.after == !ks.desc { ">" } else { "<" };
        let fetch_desc = if ks.after { ks.desc } else { !ks.desc };
        let fetch_order = if fetch_desc { "DESC" } else { "ASC" };
        keyset_reverse = !ks.after;
        keyset_bind = Some(ks.value.clone());
        let ks_param = where_clause.binds.len() + 1;
        let limit_param = where_clause.binds.len() + 2;
        let connector = if where_clause.sql.is_empty() { " WHERE" } else { " AND" };
        data_tail = format!(
            "FROM {table_ref}{where}{connector} {col} {op} ${ks_param}::{cast} ORDER BY {col} {fetch_order} LIMIT ${limit_param}",
            where = where_clause.sql,
            cast = ks.sql_type,
        );
    } else {
        keyset_reverse = false;
        keyset_bind = None;
        // Mirrors build_order_by: multi-sort keys win over the single column.
        let sorted: Vec<&str> = if !sorts.is_empty() {
            sorts.iter().map(|s| s.column.trim()).filter(|c| !c.is_empty()).collect()
        } else {
            sort_column.as_deref().map(str::trim).filter(|c| !c.is_empty()).into_iter().collect()
        };
        let base_order = order_by.clone();
        // Only an unsorted, unfiltered page gets the key order, and only from the
        // cache: a catalog read here was a round trip in front of every first
        // open, and `ORDER BY pk` under a WHERE (or as a tie-breaker behind a
        // sort) can turn a LIMIT that stops early into a walk of the whole index.
        let (order_by, trusted) = if sorted.is_empty() && where_clause.sql.is_empty() {
            pk_order_nowait(&pool, &schema, &table, include_meta, order_by)
        } else {
            (order_by, false)
        };
        if trusted {
            trusted_pk_order = Some((base_order, sorted.iter().map(|s| s.to_string()).collect()));
        }
        let limit_param = where_clause.binds.len() + 1;
        let offset_param = where_clause.binds.len() + 2;
        // A deep page ordered by a single-column primary key skips ahead on the
        // key's index alone: `pk >= (the pk at row N)`. Plain OFFSET reads and
        // throws away N whole rows first; row 990,000 of a 1M-row table took
        // 187 ms that way and 71 ms this way, and the rows are the same ones
        // (a unique, non-null key makes the boundary exact). Anything else -
        // shallow pages, other orders, composite keys - keeps OFFSET.
        let skip_key = (offset >= DEEP_OFFSET_SKIP && sorted.len() == 1)
            .then(|| cached_primary_key(&pool, &schema, &table))
            .flatten()
            .filter(|pk| pk.len() == 1 && pk[0] == sorted[0])
            .map(|pk| pk[0].clone());
        data_tail = match skip_key {
            Some(key) => {
                let col = quoted_column(&key)?;
                let desc = sorts
                    .first()
                    .and_then(|s| s.direction.as_deref())
                    .or(sort_direction.as_deref())
                    .is_some_and(|d| d.eq_ignore_ascii_case("desc"));
                let (op, dir) = if desc { ("<=", "DESC") } else { (">=", "ASC") };
                let connector = if where_clause.sql.is_empty() { " WHERE" } else { " AND" };
                format!(
                    "FROM {table_ref}{w}{connector} {col} {op} (SELECT {col} FROM {table_ref}{w} ORDER BY {col} {dir} OFFSET ${offset_param} LIMIT 1){order_by} LIMIT ${limit_param}",
                    w = where_clause.sql,
                )
            }
            None => format!(
                "FROM {table_ref}{}{} LIMIT ${limit_param} OFFSET ${offset_param}",
                where_clause.sql,
                order_by
            ),
        };
    }
    // ── Wide columns ship as a preview, not a value ─────────────────────────
    // A `jsonb` column holding an uploaded file averages half a megabyte a row,
    // and `SELECT *` over a 200-row page moves ~100MB of it for a grid that can
    // draw forty characters. `pg_stats` already knows which columns are like
    // that, so those come back as the oversize sentinel (or, under the cap, as
    // the value itself) and the bytes never leave the server. Nothing wide =>
    // no rewrite, and the plain `SELECT *` path is untouched.
    // A fetch that re-reads the catalog re-reads this too: `include_meta` is the
    // app's own signal that it does not trust what it holds about this table, and
    // a projection is built from a column list. Row data is never cached anywhere
    // in this path - every page is a fresh query - but a stale SELECT LIST would
    // drop a new column, which looks exactly like stale data to whoever is
    // looking at it.
    if include_meta {
        super::wide_columns::invalidate_projection(&pool, &schema, &table);
    }
    let (mut wide_projection, wide) = if preview_wide {
        super::wide_columns::page_projection(&pool, &schema, &table).await
    } else {
        // The setting is off: fetch every column whole, however wide it is.
        (None, Vec::new())
    };
    let wide_names: Vec<String> = wide.iter().map(|w| w.name.clone()).collect();
    let mut data_sql = match &wide_projection {
        Some(list) => format!("SELECT {list} {data_tail}"),
        None => format!("SELECT * {data_tail}"),
    };
    let data_query = bind_page(&data_sql, &where_clause.binds, keyset_bind.as_ref(), limit, offset);

    // Kick the catalog-metadata queries (enums/nullable/pk/fk) off NOW so they run
    // concurrently with the row + count fetch below, instead of as a second
    // round-trip *after* it. That serial second batch was the extra latency users
    // felt on the FIRST open of a table (repeat fetches skip metadata entirely and
    // are already single-round-trip). Spawned so it progresses while we await the
    // rows; joined once the columns are built.
    let meta_task = if include_meta {
        let pool = pool.clone();
        let schema = schema.clone();
        let table = table.clone();
        Some(tokio::spawn(async move {
            tokio::join!(
                fetch_table_column_enums(&pool, &schema, &table),
                fetch_table_column_flags(&pool, &schema, &table),
                fetch_primary_key(&pool, &schema, &table),
                fetch_foreign_keys(&pool, &schema, &table),
            )
        }))
    } else {
        None
    };

    // For an unfiltered listing, COUNT(*) on a large table is a full sequential
    // scan that can take seconds - that's the "pause" when opening a big table.
    // Use the planner's row estimate (pg_class.reltuples) instead, which is
    // instant, and only fall back to an exact COUNT when the table is small
    // (estimate < threshold, where an exact count is sub-millisecond) or nothing
    // knows its size yet (see ROW_ESTIMATE_SQL). Filtered/searched queries always use
    // an exact count since the WHERE clause bounds the scan and accuracy matters.
    const ESTIMATE_THRESHOLD: i64 = 100_000;
    let rows_res;
    let total: i64;
    if !include_count {
        // Non-blocking mode: fetch only the page of rows and defer the count.
        // total = -1 signals "unknown / counting" to the UI (same sentinel the
        // sidebar already uses); the frontend fills it in via count_table_rows.
        rows_res = fetch_page(&pool, data_query, fetch_tag.as_ref()).await;
        // Unless the page came back short: then it has reached the end of the
        // matching rows and counted them itself, and the frontend has no count
        // left to ask for.
        total = short_page_total(&rows_res, keyset_bind.is_some(), limit, offset).unwrap_or(-1);
    } else if where_clause.sql.is_empty() {
        // Estimate and data fetch are independent - run them together so the
        // planner estimate adds no extra round-trip in series.
        let estimate_query = sqlx::query_scalar::<_, i64>(ROW_ESTIMATE_SQL).bind(&table_ref);
        let (estimate_res, page_res) =
            tokio::join!(estimate_query.fetch_optional(&pool), fetch_page(&pool, data_query, fetch_tag.as_ref()));
        rows_res = page_res;
        let estimate = estimate_res.ok().flatten();
        // A page that came back short ends the table, so it has already counted
        // it: no COUNT(*) round trip behind the rows for a small table.
        let counted_by_page = short_page_total(&rows_res, keyset_bind.is_some(), limit, offset);
        total = match (counted_by_page, estimate) {
            (Some(n), _) => n,
            (None, Some(est)) if est >= ESTIMATE_THRESHOLD => est,
            _ => count_query
                .fetch_one(&pool)
                .await
                .map_err(|e| format!("Failed to count rows: {e}"))?,
        };
    } else {
        // COUNT and data SELECT are independent - run both in parallel.
        let (total_result, page_res) = tokio::join!(
            count_query.fetch_one(&pool),
            fetch_page(&pool, data_query, fetch_tag.as_ref()),
        );
        total = total_result.map_err(|e| format!("Failed to count rows: {e}"))?;
        rows_res = page_res;
    }

    // A single column of a type with no binary output (PostGIS `raster` and
    // friends) fails the whole `SELECT *`. Re-read the page with those columns
    // projected as text so the table opens with every other column intact,
    // rather than showing an error where the grid should be. Only reached on a
    // table that actually has one - the common path never runs these queries.
    let mut text_only: Vec<TextOnlyColumn> = Vec::new();
    let rows = match rows_res {
        Ok(rows) => rows,
        Err(err) => {
            let msg = err.to_string();
            // A column the projection names is gone - dropped or renamed since it
            // was built. Rebuild the page from `SELECT *` rather than showing an
            // error where the table should be, and drop the cached decision so
            // the next page builds a current one.
            let missing_column = msg.contains("does not exist") || msg.contains("42703");
            if let (true, Some((base_order, sorted))) = (missing_column, trusted_pk_order.take()) {
                // The key this page was ordered by came from the cache, and a
                // column it names is gone. Order by the key the catalog has now,
                // and read `SELECT *`: a stale projection fails the same way.
                let pk = fresh_primary_key(&pool, &schema, &table).await;
                let sorted: Vec<&str> = sorted.iter().map(String::as_str).collect();
                let order_by = pk_order(&pk, base_order, &sorted);
                let limit_param = where_clause.binds.len() + 1;
                let offset_param = where_clause.binds.len() + 2;
                data_tail = format!(
                    "FROM {table_ref}{}{} LIMIT ${limit_param} OFFSET ${offset_param}",
                    where_clause.sql,
                    order_by
                );
                if wide_projection.take().is_some() {
                    super::wide_columns::invalidate(&pool, &schema, &table);
                }
                data_sql = format!("SELECT * {data_tail}");
                bind_page(&data_sql, &where_clause.binds, keyset_bind.as_ref(), limit, offset)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| format!("Failed to fetch rows: {e}"))?
            } else if wide_projection.is_some() && missing_column {
                super::wide_columns::invalidate(&pool, &schema, &table);
                wide_projection = None;
                data_sql = format!("SELECT * {data_tail}");
                bind_page(&data_sql, &where_clause.binds, keyset_bind.as_ref(), limit, offset)
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| format!("Failed to fetch rows: {e}"))?
            } else {
            if !is_missing_binary_output(&msg) {
                return Err(format!("Failed to fetch rows: {msg}"));
            }
            match text_safe_projection(&pool, &schema, &table).await? {
                Some((projection, cols)) => {
                    text_only = cols;
                    data_sql = format!("SELECT {projection} {data_tail}");
                    bind_page(&data_sql, &where_clause.binds, keyset_bind.as_ref(), limit, offset)
                        .fetch_all(&pool)
                        .await
                        .map_err(|e| format!("Failed to fetch rows: {e}"))?
                }
                None => return Err(format!("Failed to fetch rows: {msg}")),
            }
            }
        }
    };

    // The other half of the same problem, and the half that does not announce
    // itself: an OID-alias column sends fine, so the page above succeeded and
    // every one of its cells is four bytes of hex. Detected from the types the
    // server just reported rather than from a catalog query, so a table without
    // one of these columns never asks anything extra - and re-read once, with
    // those columns cast, because the name is only in the text output.
    let rows = if !text_only.is_empty()
        || !rows
            .first()
            .map(|r| r.columns().iter().any(|c| pg_type_is_text_only(c.type_info().name())))
            .unwrap_or(false)
    {
        rows
    } else {
        match text_safe_projection(&pool, &schema, &table).await {
            Ok(Some((projection, cols))) => {
                let retry_sql = format!("SELECT {projection} {data_tail}");
                match bind_page(&retry_sql, &where_clause.binds, keyset_bind.as_ref(), limit, offset)
                    .fetch_all(&pool)
                    .await
                {
                    Ok(retried) => {
                        text_only = cols;
                        data_sql = retry_sql;
                        retried
                    }
                    // The hex is wrong but it is not nothing; a failed retry
                    // must not turn a readable page into an error.
                    Err(_) => rows,
                }
            }
            _ => rows,
        }
    };

    // Column names + types come from the result set itself (free, always fresh).
    let mut columns: Vec<ColumnInfo> = if let Some(first) = rows.first() {
        first
            .columns()
            .iter()
            .map(|c| ColumnInfo::new(c.name(), pg_type_label(c.type_info().name())))
            .collect()
    } else if !include_meta {
        // Repeat fetch with an empty result page - frontend keeps its columns.
        Vec::new()
    } else {
        let meta = sqlx::query(
            r#"
            SELECT a.attname::text, t.typname::text
            FROM pg_catalog.pg_attribute a
            JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
            WHERE n.nspname = $1 AND c.relname = $2
              AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attnum
            "#
        )
        .bind(&schema)
        .bind(&table)
        .fetch_all(&pool)
        .await
        .map_err(|e| format!("Failed to load columns: {e}"))?;

        meta.iter()
            .filter_map(|r| {
                Some(ColumnInfo::new(
                    r.try_get::<String, _>(0).ok()?,
                    r.try_get::<String, _>(1).ok()?,
                ))
            })
            .collect()
    };

    // A stand-in column is a `CASE … END`, so the result set reports it as
    // `jsonb` whatever the column really is. Put the declared type back, or a
    // wide `text` column would arrive claiming to hold JSON.
    for w in &wide {
        if let Some(info) = columns.iter_mut().find(|c| c.name == w.name) {
            info.data_type = pg_type_label(&w.type_name);
        }
    }

    // A re-read page reports its cast columns as `text`. Restore the real type
    // names so the header, the type filters and the cell viewers still see a
    // `raster`/`box2d` column rather than a string one.
    for col in &text_only {
        if let Some(info) = columns.iter_mut().find(|c| c.name == col.name) {
            info.data_type = pg_type_label(&col.type_name);
        }
    }

    // Build row data early so the borrow of `rows` doesn't outlive the join.
    let mut data: Vec<Vec<Value>> = rows
        .iter()
        .map(|row| (0..row.len()).map(|i| cell_to_json(row, i)).collect())
        .collect();
    if wide_projection.is_some() {
        // A stand-in wraps a small value so the CASE can return one type for
        // both branches; unwrap it here so nothing downstream knows.
        let wide_idx: Vec<usize> = columns
            .iter()
            .enumerate()
            .filter(|(_, c)| wide_names.iter().any(|n| n == &c.name))
            .map(|(i, _)| i)
            .collect();
        for row in data.iter_mut() {
            for &i in &wide_idx {
                if let Some(v) = row.get_mut(i) {
                    *v = super::wide_columns::unwrap_inline(std::mem::replace(v, Value::Null));
                }
            }
        }
    }
    // Backward keyset page was fetched in reverse order - flip it back to the
    // table's display order.
    if keyset_reverse {
        data.reverse();
    }

    // Catalog metadata (enums/nullable/pk/fk) is stable per table, so only fetch
    // it on the first load - repeat fetches (pagination/sort/filter/live) reuse
    // what the frontend already holds, saving four round-trips and connections.
    // Metadata was fired off above (concurrent with the row/count fetch); collect
    // it now that the columns are built so enum/nullable info can be applied.
    let (primary_key, foreign_keys) = if let Some(task) = meta_task {
        let (enums_result, flags_result, pk_result, fk_result) =
            task.await.map_err(|e| format!("Failed to load table metadata: {e}"))?;
        if let Ok(enums) = enums_result { apply_column_enums(&mut columns, &enums); }
        if let Ok(flags) = flags_result { apply_column_flags(&mut columns, &flags); }
        let pk = pk_result?;
        // The catalog's answer, read alongside the rows: what the next page trusts.
        store_primary_key(&pool, &schema, &table, &pk);
        (pk, fk_result?)
    } else {
        (Vec::new(), Vec::new())
    };

    // Report the exact SQL run: the row SELECT always, plus the COUNT(*) as a
    // second line whenever a count was computed (include_count).
    let sql = if include_count {
        format!("{data_sql}\n{count_sql}")
    } else {
        data_sql.clone()
    };

    Ok(TableRows {
        columns,
        rows: data,
        total,
        query_ms: started.elapsed().as_millis() as u64,
        primary_key,
        foreign_keys,
        sql,
        // Only what this page actually rewrote - a table with wide columns that
        // were all hidden or filtered out of the projection reports none.
        preview_columns: if wide_projection.is_some() {
            wide.iter()
                .map(|w| PreviewColumn { name: w.name.clone(), avg_bytes: w.avg_width })
                .collect()
        } else {
            Vec::new()
        },
    })
}

/// The planner's row estimate for an unfiltered table, as the grid uses it.
///
/// `reltuples` alone is -1 until the table's first ANALYZE or VACUUM, and a
/// table loaded in bulk on a hosted server (Prisma Postgres, a fresh restore)
/// often has neither yet. Every count of it then fell through to an exact
/// `COUNT(*)`: on a local 5M-row table that is 1.7s cold against 20ms for this
/// query, and on a remote one it was the 13s `pg_count_table_rows` in the
/// profile. `n_live_tup` is kept by the statistics collector from the inserts
/// themselves, so it knows the size before anything has been analyzed. The
/// larger of the two, as the sidebar's counts already take it (schema.rs).
const ROW_ESTIMATE_SQL: &str = "SELECT GREATEST(c.reltuples::bigint, COALESCE(s.n_live_tup, 0))::bigint \
     FROM pg_catalog.pg_class c \
     LEFT JOIN pg_catalog.pg_stat_all_tables s ON s.relid = c.oid \
     WHERE c.oid = $1::regclass";

/// Long-running grid queries by key, so a newer one can cancel the older on
/// the server. Searching a large table runs a filtered COUNT(*) per settled
/// keystroke; each scans the whole table, and without this they all ran to
/// the end (or the 30s timeout) on the database while only the last one was
/// wanted.
struct Superseded {
    /// key -> (ticket, backend pid) of the query in flight under that key.
    running: std::sync::Mutex<HashMap<String, (u64, i32)>>,
    next: std::sync::atomic::AtomicU64,
}

impl Superseded {
    /// Register `pid` under `key`, cancelling whatever ran there before.
    fn claim(&self, pool: &sqlx::PgPool, key: &str, pid: i32) -> u64 {
        let ticket = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let prev = self
            .running
            .lock()
            .ok()
            .and_then(|mut m| m.insert(key.to_string(), (ticket, pid)));
        if let Some((_, old)) = prev {
            if old != pid {
                let pool = pool.clone();
                // Fire and forget: the old query's own caller sees 57014 and
                // reports "unknown", which nobody is waiting for any more.
                tokio::spawn(async move {
                    let _ = sqlx::query("SELECT pg_cancel_backend($1)").bind(old).execute(&pool).await;
                });
            }
        }
        ticket
    }

    /// Forget `key` if it still holds this ticket (a newer query may own it).
    fn release(&self, key: &str, ticket: u64) {
        if let Ok(mut m) = self.running.lock() {
            if m.get(key).is_some_and(|(t, _)| *t == ticket) {
                m.remove(key);
            }
        }
    }
}

static SUPERSEDED: std::sync::LazyLock<Superseded> = std::sync::LazyLock::new(|| Superseded {
    running: std::sync::Mutex::new(HashMap::new()),
    next: std::sync::atomic::AtomicU64::new(1),
});

/// Row count for the main grid, fetched separately so `get_table_rows` can
/// return rows immediately (include_count = false) while the UI fills the total
/// in asynchronously. Mirrors the count logic in `get_table_rows`: planner
/// estimate for a large *unfiltered* table (instant), exact `COUNT(*)` otherwise
/// (the WHERE clause bounds the scan). Non-Postgres engines return -1 - their
/// `get_table_rows` already carries a real total, so the UI keeps that.
pub async fn count_table_rows(
    state: Db<'_>,
    schema: String,
    table: String,
    search: Option<String>,
    search_is_regex: bool,
    // Must mirror the rows query, or the pager counts a different predicate
    // than the one on screen.
    search_case_sensitive: bool,
    filters: Option<Vec<RowFilter>>,
    // Skip the planner estimate and COUNT(*) a large table too.
    exact: bool,
    // A newer count under the same key cancels this one (see Superseded).
    supersede: Option<String>,
) -> Result<i64, String> {
    validate_raw_filters(&require_conn(&state)?, filters.as_deref())?;
    match require_conn(&state)? {
        ActiveConnection::Postgres(_) => {}
        // The grid's "All" mode takes its total from here, so PostHog needs its
        // own count or the pager showed no total at all.
        ActiveConnection::Posthog(cfg) => return super::posthog::count_rows(&cfg, &table, search, filters).await,
        _ => return Ok(-1),
    }
    let pool = require_pool(&state)?;
    validate_ident(&schema)?;
    validate_ident(&table)?;
    let filters = filters.unwrap_or_default();

    let has_search = search.as_deref().map(str::trim).is_some_and(|s| !s.is_empty());
    let table_columns = if has_search || !filters.is_empty() {
        let needed: Vec<&str> = filters.iter().map(|f| f.column.as_str()).collect();
        cached_table_column_names(&pool, &schema, &table, false, &needed).await?
    } else {
        vec![]
    };
    // The same typed predicate as the rows query, or the pager would count
    // something other than what the grid shows.
    let search_columns = if has_search && !search_is_regex {
        cached_search_columns(&pool, &schema, &table, false).await.ok()
    } else {
        None
    };
    let where_clause = build_where_typed(&table_columns, search_columns.as_deref(), search.as_deref(), search_is_regex, search_case_sensitive, &filters)?;
    let table_ref = format!(r#""{schema}"."{table}""#);

    const ESTIMATE_THRESHOLD: i64 = 100_000;
    if where_clause.sql.is_empty() && !exact {
        let estimate = sqlx::query_scalar::<_, i64>(ROW_ESTIMATE_SQL)
        .bind(&table_ref)
        .fetch_optional(&pool)
        .await
        .ok()
        .flatten();
        if let Some(est) = estimate {
            if est >= ESTIMATE_THRESHOLD {
                return Ok(est);
            }
        }
    }

    let count_sql = format!("SELECT COUNT(*)::bigint FROM {table_ref}{}", where_clause.sql);
    let mut count_query = sqlx::query_scalar::<_, i64>(&count_sql);
    for value in &where_clause.binds {
        count_query = count_query.bind(value.as_str());
    }

    // This runs in the background, so it must not inherit the session's
    // 10-minute statement_timeout (see open_pg) - a filtered COUNT(*) on a big
    // table would pin a pooled connection for minutes, the exact starvation the
    // sidebar counts guard against (schema.rs). Budget is larger than the
    // sidebar's 4s since this count is user-visible in the grid. SET LOCAL
    // needs a transaction; rollback hands the connection back with the session
    // default intact.
    const GRID_COUNT_TIMEOUT: &str = "30s";
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| format!("Failed to count rows: {e}"))?;
    let _ = sqlx::query(&format!("SET LOCAL statement_timeout = '{GRID_COUNT_TIMEOUT}'"))
        .execute(&mut *tx)
        .await;
    // This backend's pid, only when a newer count may need to cancel this one.
    // Inside the transaction it is the backend that runs the COUNT, even behind
    // a transaction-pooling proxy, so cancelling it can't hit anything else.
    let pid: Option<i32> = if supersede.is_some() {
        sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()").fetch_one(&mut *tx).await.ok()
    } else {
        None
    };
    let ticket = match (&supersede, pid) {
        (Some(key), Some(pid)) => Some(SUPERSEDED.claim(&pool, key, pid)),
        _ => None,
    };
    let count = count_query.fetch_one(&mut *tx).await;
    if let (Some(key), Some(t)) = (&supersede, ticket) {
        SUPERSEDED.release(key, t);
    }
    // COMMIT resets SET LOCAL exactly like ROLLBACK does, and unlike ROLLBACK it
    // is accepted by Nile's proxy (see execute_sql_pg).
    let _ = tx.commit().await;
    match count {
        Ok(n) => Ok(n),
        // 57014 = query_canceled (statement timeout). A count that can't finish
        // in budget degrades to -1 ("unknown") instead of an error toast.
        Err(sqlx::Error::Database(db)) if db.code().as_deref() == Some("57014") => Ok(-1),
        Err(e) => Err(format!("Failed to count rows: {e}")),
    }
}

pub async fn update_table_cell(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_key: HashMap<String, Value>,
    column: String,
    value: Value,
) -> Result<(), String> {
    match require_conn(&state)? {
        ActiveConnection::Sqlite(pool) => {
            return super::sqlite::update_table_cell(&pool, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::D1(cfg) => {
            return update_table_cell_remote(&cfg, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::LibSql(cfg) => {
            return update_table_cell_remote(&cfg, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Mysql(pool) => {
            return super::mysql::update_table_cell(&pool, &schema, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Clickhouse(_) => {
            return Err("Inline row editing is not supported for ClickHouse (OLAP). Use ALTER TABLE … UPDATE in the SQL console.".into());
        }
        ActiveConnection::Posthog(_) => return Err("PostHog is read-only: its data comes from HogQL queries.".into()),
        ActiveConnection::Spanner(h) => {
            return super::spanner::update_table_cell(&h, &schema, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Bigquery(h) => {
            return super::bigquery::update_table_cell(&h, &schema, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Snowflake(h) => {
            return super::snowflake::update_table_cell(&h, &schema, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Odbc(h) => {
            return super::odbc::update_table_cell(&h, &schema, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Redis(_) => {
            return Err("Editing is not supported on Redis".into());
        }
        ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) => {
            return Err("Edit DynamoDB items from the table page".into());
        }
        ActiveConnection::Duckdb(h) => {
            return super::duckdb::update_table_cell(&h, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Mssql(h) => {
            return super::mssql::update_table_cell(&h, &schema, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Oracle(h) => {
            return super::oracle::update_table_cell(&h, &schema, &table, primary_key, &column, &value).await;
        }
        ActiveConnection::Postgres(_) => {}
    }
    let pool = require_pool(&state)?;

    if primary_key.is_empty() {
        return Err("Cannot update row: table has no primary key".into());
    }

    let pk_columns = fetch_primary_key(&pool, &schema, &table).await?;
    if pk_columns.is_empty() {
        return Err("Cannot update row: table has no primary key".into());
    }

    for pk_col in &pk_columns {
        if !primary_key.contains_key(pk_col) {
            return Err(format!("Missing primary key column: {pk_col}"));
        }
    }

    let meta_rows = sqlx::query(
        r#"
        SELECT
            a.attname::text,
            CASE WHEN t.typtype IN ('e','c','d') THEN 'USER-DEFINED' ELSE t.typname::text END,
            tn.nspname::text,
            t.typname::text
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
        WHERE n.nspname = $1 AND c.relname = $2
          AND a.attnum > 0 AND NOT a.attisdropped
        "#,
    )
    .bind(&schema)
    .bind(&table)
    .fetch_all(&pool)
    .await
    .map_err(|e| format!("Failed to load column metadata: {e}"))?;

    let mut column_meta: HashMap<String, PgColumnMeta> = HashMap::new();
    for row in &meta_rows {
        if let (Ok(name), Ok(dt)) = (
            row.try_get::<String, _>(0),
            row.try_get::<String, _>(1),
        ) {
            column_meta.insert(
                name,
                PgColumnMeta {
                    data_type: dt,
                    udt_schema: row.try_get(2).ok(),
                    udt_name: row.try_get(3).ok(),
                },
            );
        }
    }

    let col_meta = column_meta
        .get(&column)
        .ok_or_else(|| format!("Unknown column: {column}"))?;

    if normalize_pg_type(&col_meta.data_type).contains("bytea") {
        return Err("Cannot edit bytea columns".into());
    }

    validate_typed_value(&col_meta.data_type, &value)?;

    let mut where_parts = Vec::new();
    let mut bind_idx = 2_u32;

    for pk_col in &pk_columns {
        where_parts.push(format!(r#""{pk_col}" = ${bind_idx}"#));
        bind_idx += 1;
    }

    let set_clause = col_meta.set_assignment_sql(&column)?;
    let sql = format!(
        r#"UPDATE "{schema}"."{table}" SET {set_clause} WHERE {}"#,
        where_parts.join(" AND ")
    );

    let mut q = sqlx::query(&sql);
    q = bind_cell_value(q, &col_meta.data_type, &value)?;
    for pk_col in &pk_columns {
        let pk_val = primary_key
            .get(pk_col)
            .ok_or_else(|| format!("Missing primary key: {pk_col}"))?;
        let pk_meta = column_meta
            .get(pk_col)
            .ok_or_else(|| format!("Missing PK metadata: {pk_col}"))?;
        q = bind_typed_value(q, &pk_meta.data_type, pk_val)?;
    }

    q.execute(&pool)
        .await
        .map_err(|e| format!("Update failed: {e}"))?;

    Ok(())
}

/// Load the per-column metadata an INSERT needs: declared type, whether the
/// column can be omitted, and the cast a literal needs to reach that type.
/// Returns the columns in ordinal order alongside the lookup table.
///
/// Shared by the single-row insert and the bulk importer so the two agree on
/// what a column will accept.
pub(crate) async fn pg_insert_meta(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
) -> Result<(Vec<String>, HashMap<String, PgInsertColumnMeta>), String> {
    validate_ident(schema)?;
    validate_ident(table)?;

    let meta_rows = sqlx::query(
        r#"
        SELECT
            a.attname::text,
            CASE WHEN t.typtype IN ('e','c','d') THEN 'USER-DEFINED' ELSE t.typname::text END,
            NOT a.attnotnull,
            pg_get_expr(ad.adbin, ad.adrelid),
            a.attidentity IN ('a', 'd'),
            tn.nspname::text,
            t.typname::text
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
        LEFT JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE n.nspname = $1 AND c.relname = $2
          AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum
        "#,
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load column metadata: {e}"))?;

    if meta_rows.is_empty() {
        return Err(format!("Table not found: {schema}.{table}"));
    }

    let mut column_order: Vec<String> = Vec::new();
    let mut insert_meta: HashMap<String, PgInsertColumnMeta> = HashMap::new();

    for row in &meta_rows {
        let name: String = row
            .try_get(0)
            .map_err(|e| format!("Invalid column name: {e}"))?;
        let data_type: String = row.try_get(1).unwrap_or_else(|_| "text".into());
        let is_nullable = row.try_get::<bool, _>(2).unwrap_or(true);
        let column_default: Option<String> = row.try_get(3).ok();
        let is_identity = row.try_get::<bool, _>(4).unwrap_or(false);
        let optional =
            pg_column_optional_when_omitted(is_nullable, column_default.as_deref(), is_identity, &data_type);

        column_order.push(name.clone());
        insert_meta.insert(
            name.clone(),
            PgInsertColumnMeta {
                name,
                data_type: data_type.clone(),
                optional_when_omitted: optional,
                pg: PgColumnMeta {
                    data_type,
                    udt_schema: row.try_get(5).ok(),
                    udt_name: row.try_get(6).ok(),
                },
            },
        );
    }

    Ok((column_order, insert_meta))
}

pub async fn insert_table_row(
    state: Db<'_>,
    schema: String,
    table: String,
    values: HashMap<String, Value>,
) -> Result<InsertRowResult, String> {
    if values.is_empty() {
        return Err("Provide at least one column value".into());
    }

    match require_conn(&state)? {
        ActiveConnection::Sqlite(pool) => {
            let row = super::sqlite::insert_table_row(&pool, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::D1(cfg) => {
            let row = insert_table_row_remote(&cfg, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::LibSql(cfg) => {
            let row = insert_table_row_remote(&cfg, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Mysql(pool) => {
            let row = super::mysql::insert_table_row(&pool, &schema, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Clickhouse(_) => {
            return Err("Row insertion via the grid is not supported for ClickHouse. Use INSERT INTO … in the SQL console.".into());
        }
        ActiveConnection::Posthog(_) => return Err("PostHog is read-only: its data comes from HogQL queries.".into()),
        ActiveConnection::Spanner(h) => {
            let row = super::spanner::insert_table_row(&h, &schema, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Bigquery(h) => {
            let row = super::bigquery::insert_table_row(&h, &schema, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Snowflake(h) => {
            let row = super::snowflake::insert_table_row(&h, &schema, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Odbc(h) => {
            let row = super::odbc::insert_table_row(&h, &schema, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Redis(_) => {
            return Err("Editing is not supported on Redis".into());
        }
        ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) => {
            return Err("Edit DynamoDB items from the table page".into());
        }
        ActiveConnection::Duckdb(h) => {
            let row = super::duckdb::insert_table_row(&h, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Oracle(h) => {
            let row = super::oracle::insert_table_row(&h, &schema, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Mssql(h) => {
            let row = super::mssql::insert_table_row(&h, &schema, &table, values).await?;
            return Ok(InsertRowResult { row });
        }
        ActiveConnection::Postgres(_) => {}
    }

    let pool = require_pool(&state)?;
    let (column_order, insert_meta) = pg_insert_meta(&pool, &schema, &table).await?;

    let mut col_names: Vec<String> = values.keys().cloned().collect();
    col_names.sort();

    let mut insert_cols: Vec<String> = Vec::new();
    let mut placeholders: Vec<String> = Vec::new();
    let mut bind_idx = 1_u32;

    for col_name in &col_names {
        let value = values
            .get(col_name)
            .ok_or_else(|| format!("Missing value for column: {col_name}"))?;
        let meta = insert_meta
            .get(col_name)
            .ok_or_else(|| format!("Unknown column: {col_name}"))?;
        if is_bytea_type(&meta.data_type) {
            return Err(format!("Cannot insert into bytea column: {col_name}"));
        }
        validate_typed_value(&meta.data_type, value)?;
        validate_ident(col_name)?;
        insert_cols.push(format!(r#""{col_name}""#));
        placeholders.push(meta.pg.insert_value_sql(bind_idx)?);
        bind_idx += 1;
    }

    for meta in insert_meta.values() {
        if meta.optional_when_omitted {
            continue;
        }
        if !values.contains_key(&meta.name) {
            return Err(format!(
                "Column \"{}\" is required (NOT NULL, no default)",
                meta.name
            ));
        }
    }

    let cols_sql = insert_cols.join(", ");
    let vals_sql = placeholders.join(", ");
    let sql = format!(
        r#"INSERT INTO "{schema}"."{table}" ({cols_sql}) VALUES ({vals_sql}) RETURNING *"#
    );

    let mut q = sqlx::query(&sql);
    for col_name in &col_names {
        let meta = insert_meta
            .get(col_name)
            .ok_or_else(|| format!("Unknown column: {col_name}"))?;
        let value = values
            .get(col_name)
            .ok_or_else(|| format!("Missing value for column: {col_name}"))?;
        q = bind_cell_value(q, &meta.data_type, value)?;
    }

    let inserted = q
        .fetch_one(&pool)
        .await
        .map_err(|e| format!("Insert failed: {e}"))?;

    let mut row_out: Vec<Value> = Vec::with_capacity(column_order.len());
    for col_name in &column_order {
        let idx = inserted
            .columns()
            .iter()
            .position(|c| c.name() == col_name.as_str())
            .ok_or_else(|| format!("RETURNING missing column: {col_name}"))?;
        row_out.push(cell_to_json(&inserted, idx));
    }

    Ok(InsertRowResult { row: row_out })
}

pub async fn delete_table_row(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_key: HashMap<String, Value>,
) -> Result<(), String> {
    let deleted = delete_table_rows(state, schema, table, vec![primary_key]).await?;
    if deleted == 0 {
        return Err("No row deleted (row may have changed)".into());
    }
    Ok(())
}

pub async fn delete_table_rows(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_keys: Vec<HashMap<String, Value>>,
) -> Result<u64, String> {
    match require_conn(&state)? {
        ActiveConnection::Sqlite(pool) => {
            return super::sqlite::delete_table_rows(&pool, &table, primary_keys).await;
        }
        ActiveConnection::D1(cfg) => {
            return delete_table_rows_remote(&cfg, &table, primary_keys).await;
        }
        ActiveConnection::LibSql(cfg) => {
            return delete_table_rows_remote(&cfg, &table, primary_keys).await;
        }
        ActiveConnection::Mysql(pool) => {
            return super::mysql::delete_table_rows(&pool, &schema, &table, primary_keys).await;
        }
        ActiveConnection::Clickhouse(_) => {
            return Err("Row deletion via the grid is not supported for ClickHouse. Use ALTER TABLE … DELETE in the SQL console.".into());
        }
        ActiveConnection::Posthog(_) => return Err("PostHog is read-only: its data comes from HogQL queries.".into()),
        ActiveConnection::Spanner(h) => {
            return super::spanner::delete_table_rows(&h, &schema, &table, primary_keys).await;
        }
        ActiveConnection::Bigquery(h) => {
            return super::bigquery::delete_table_rows(&h, &schema, &table, primary_keys).await;
        }
        ActiveConnection::Snowflake(h) => {
            return super::snowflake::delete_table_rows(&h, &schema, &table, primary_keys).await;
        }
        ActiveConnection::Odbc(h) => {
            return super::odbc::delete_table_rows(&h, &schema, &table, primary_keys).await;
        }
        ActiveConnection::Redis(_) => {
            return Err("Editing is not supported on Redis".into());
        }
        ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) => {
            return Err("Edit DynamoDB items from the table page".into());
        }
        ActiveConnection::Duckdb(h) => {
            return super::duckdb::delete_table_rows(&h, &table, primary_keys).await;
        }
        ActiveConnection::Mssql(h) => {
            return super::mssql::delete_table_rows(&h, &schema, &table, primary_keys).await;
        }
        ActiveConnection::Oracle(h) => {
            return super::oracle::delete_table_rows(&h, &schema, &table, primary_keys).await;
        }
        ActiveConnection::Postgres(_) => {}
    }
    let pool = require_pool(&state)?;

    if primary_keys.is_empty() {
        return Ok(0);
    }

    let pk_columns = fetch_primary_key(&pool, &schema, &table).await?;
    if pk_columns.is_empty() {
        return Err("Cannot delete rows: table has no primary key".into());
    }

    for (i, primary_key) in primary_keys.iter().enumerate() {
        if primary_key.is_empty() {
            return Err(format!("Row {i} has empty primary key"));
        }
        for pk_col in &pk_columns {
            if !primary_key.contains_key(pk_col) {
                return Err(format!("Row {i} is missing primary key column: {pk_col}"));
            }
        }
    }

    let meta_rows = sqlx::query(
        r#"
        SELECT a.attname::text, t.typname::text
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        WHERE n.nspname = $1 AND c.relname = $2
          AND a.attnum > 0 AND NOT a.attisdropped
        "#,
    )
    .bind(&schema)
    .bind(&table)
    .fetch_all(&pool)
    .await
    .map_err(|e| format!("Failed to load column metadata: {e}"))?;

    let mut column_types: HashMap<String, String> = HashMap::new();
    for row in &meta_rows {
        if let (Ok(name), Ok(dt)) = (
            row.try_get::<String, _>(0),
            row.try_get::<String, _>(1),
        ) {
            column_types.insert(name, dt);
        }
    }

    let sql = if pk_columns.len() == 1 {
        let pk_col = &pk_columns[0];
        let placeholders: Vec<String> = (1..=primary_keys.len()).map(|i| format!("${i}")).collect();
        format!(
            r#"DELETE FROM "{schema}"."{table}" WHERE "{pk_col}" IN ({})"#,
            placeholders.join(", ")
        )
    } else {
        let quoted_cols: Vec<String> = pk_columns
            .iter()
            .map(|c| format!(r#""{c}""#))
            .collect();
        let value_rows: Vec<String> = primary_keys
            .iter()
            .enumerate()
            .map(|(row_i, _)| {
                let start = row_i * pk_columns.len() + 1;
                let placeholders: Vec<String> = (0..pk_columns.len())
                    .map(|j| format!("${}", start + j))
                    .collect();
                format!("({})", placeholders.join(", "))
            })
            .collect();
        let match_cols: Vec<String> = pk_columns
            .iter()
            .map(|c| format!(r#"t."{c}" = v."{c}""#))
            .collect();
        format!(
            r#"DELETE FROM "{schema}"."{table}" AS t
USING (VALUES {value_rows}) AS v({quoted_cols})
WHERE {match_cols}"#,
            value_rows = value_rows.join(", "),
            quoted_cols = quoted_cols.join(", "),
            match_cols = match_cols.join(" AND ")
        )
    };

    let mut q = sqlx::query(&sql);
    if pk_columns.len() == 1 {
        let pk_col = &pk_columns[0];
        let pk_type = column_types
            .get(pk_col)
            .ok_or_else(|| format!("Missing PK metadata: {pk_col}"))?;
        for primary_key in &primary_keys {
            let pk_val = primary_key
                .get(pk_col)
                .ok_or_else(|| format!("Missing primary key: {pk_col}"))?;
            q = bind_typed_value(q, pk_type, pk_val)?;
        }
    } else {
        for primary_key in &primary_keys {
            for pk_col in &pk_columns {
                let pk_val = primary_key
                    .get(pk_col)
                    .ok_or_else(|| format!("Missing primary key: {pk_col}"))?;
                let pk_type = column_types
                    .get(pk_col)
                    .ok_or_else(|| format!("Missing PK metadata: {pk_col}"))?;
                q = bind_typed_value(q, pk_type, pk_val)?;
            }
        }
    }

    let result = q
        .execute(&pool)
        .await
        .map_err(|e| format!("Delete failed: {e}"))?;

    Ok(result.rows_affected())
}

/// One edited row of a staged grid apply: the row's primary key as loaded, and
/// every column the user changed on it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowUpdate {
    pub primary_key: HashMap<String, Value>,
    pub values: HashMap<String, Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyChangesResult {
    pub updated: u64,
    pub deleted: u64,
    /// The inserted row in table column order, when an insert was staged.
    pub inserted: Option<Vec<Value>>,
}

/// Start of the error an engine's apply returns when the table can't roll back
/// (MySQL MyISAM, MEMORY, …). The UI recognises it and falls back to writing
/// the changes one by one, as it did before.
pub(crate) const NOT_TRANSACTIONAL: &str = "does not support transactions";

/// Error for an UPDATE/DELETE inside an apply that touched `n` rows instead of
/// exactly one. Returning it drops the transaction, rolling everything back.
pub(crate) fn row_count_error(pk_columns: &[String], primary_key: &HashMap<String, Value>, n: u64) -> String {
    format!(
        "Row {} {} - nothing was applied",
        describe_pk(pk_columns, primary_key),
        if n == 0 { "no longer exists or its key changed" } else { "matched more than one row" }
    )
}

/// Short `col = value` description of a key, for errors that name the row.
pub(crate) fn describe_pk(pk_columns: &[String], primary_key: &HashMap<String, Value>) -> String {
    pk_columns
        .iter()
        .map(|c| format!("{c} = {}", primary_key.get(c).map(|v| v.to_string()).unwrap_or_else(|| "?".into())))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Apply a grid's staged edits, deletions and insert as one transaction
/// (Postgres here; MySQL and SQLite in their modules): all of it lands, or
/// none of it does.
///
/// The per-cell path wrote each cell in its own autocommit with two catalog
/// queries in front, so an Apply that failed halfway left some cells written
/// and others not, and an UPDATE that matched no row (deleted or re-keyed by
/// someone else since the page loaded) reported success. Here the catalog is
/// read once, each edited row is one UPDATE of all its changed columns, and
/// every statement must touch exactly the rows it addressed - otherwise the
/// whole apply rolls back with an error naming the row.
///
/// Order is updates, deletes, then the insert, matching the review the user
/// confirmed.
pub async fn apply_table_changes(
    state: Db<'_>,
    schema: String,
    table: String,
    updates: Vec<RowUpdate>,
    deletes: Vec<HashMap<String, Value>>,
    insert: Option<HashMap<String, Value>>,
) -> Result<ApplyChangesResult, String> {
    match require_conn(&state)? {
        ActiveConnection::Postgres(_) => {}
        ActiveConnection::Mysql(pool) => {
            return super::mysql::apply_table_changes(&pool, &schema, &table, updates, deletes, insert).await;
        }
        ActiveConnection::Sqlite(pool) => {
            return super::sqlite::apply_table_changes(&pool, &table, updates, deletes, insert).await;
        }
        _ => return Err("Atomic apply is only available for PostgreSQL, MySQL and SQLite connections".into()),
    }
    let pool = require_pool(&state)?;
    pg_apply_table_changes(&pool, &schema, &table, updates, deletes, insert).await
}

pub(crate) async fn pg_apply_table_changes(
    pool: &sqlx::PgPool,
    schema: &str,
    table: &str,
    updates: Vec<RowUpdate>,
    deletes: Vec<HashMap<String, Value>>,
    insert: Option<HashMap<String, Value>>,
) -> Result<ApplyChangesResult, String> {
    // Validates schema and table, and loads every column's type and cast.
    let (column_order, meta) = pg_insert_meta(pool, schema, table).await?;
    let column_meta = |c: &str| meta.get(c).ok_or_else(|| format!("Unknown column: {c}"));

    let pk_columns = if updates.is_empty() && deletes.is_empty() {
        Vec::new()
    } else {
        let pk = fetch_primary_key(pool, schema, table).await?;
        if pk.is_empty() {
            return Err("Cannot apply changes: table has no primary key".into());
        }
        pk
    };
    let check_pk = |primary_key: &HashMap<String, Value>| -> Result<(), String> {
        for c in &pk_columns {
            if !primary_key.contains_key(c) {
                return Err(format!("Missing primary key column: {c}"));
            }
        }
        Ok(())
    };
    let where_sql = |first: u32| -> String {
        pk_columns
            .iter()
            .enumerate()
            .map(|(i, c)| format!(r#""{c}" = ${}"#, first + i as u32))
            .collect::<Vec<_>>()
            .join(" AND ")
    };

    let mut tx = pool.begin().await.map_err(|e| format!("Could not start a transaction: {e}"))?;
    let mut updated = 0_u64;
    let mut deleted = 0_u64;

    for row in &updates {
        check_pk(&row.primary_key)?;
        if row.values.is_empty() {
            continue;
        }
        // Sorted so the statement text is stable for a given set of columns.
        let mut cols: Vec<&String> = row.values.keys().collect();
        cols.sort();
        let mut sets = Vec::with_capacity(cols.len());
        for (i, col) in cols.iter().enumerate() {
            validate_ident(col)?;
            let m = column_meta(col)?;
            if is_bytea_type(&m.data_type) {
                return Err(format!("Cannot edit bytea column: {col}"));
            }
            validate_typed_value(&m.data_type, &row.values[*col])?;
            sets.push(format!(r#""{col}" = {}"#, m.pg.insert_value_sql(i as u32 + 1)?));
        }
        let sql = format!(
            r#"UPDATE "{schema}"."{table}" SET {} WHERE {}"#,
            sets.join(", "),
            where_sql(cols.len() as u32 + 1)
        );
        let mut q = sqlx::query(&sql);
        for col in &cols {
            q = bind_cell_value(q, &column_meta(col)?.data_type, &row.values[*col])?;
        }
        for c in &pk_columns {
            q = bind_typed_value(q, &column_meta(c)?.data_type, &row.primary_key[c])?;
        }
        let n = q
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Update failed ({}): {e}", describe_pk(&pk_columns, &row.primary_key)))?
            .rows_affected();
        if n != 1 {
            // Dropping `tx` rolls back everything run so far.
            return Err(row_count_error(&pk_columns, &row.primary_key, n));
        }
        updated += 1;
    }

    if !deletes.is_empty() {
        let sql = format!(r#"DELETE FROM "{schema}"."{table}" WHERE {}"#, where_sql(1));
        for primary_key in &deletes {
            check_pk(primary_key)?;
            let mut q = sqlx::query(&sql);
            for c in &pk_columns {
                q = bind_typed_value(q, &column_meta(c)?.data_type, &primary_key[c])?;
            }
            let n = q
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Delete failed ({}): {e}", describe_pk(&pk_columns, primary_key)))?
                .rows_affected();
            if n != 1 {
                return Err(row_count_error(&pk_columns, primary_key, n));
            }
            deleted += 1;
        }
    }

    let mut inserted = None;
    if let Some(values) = insert.filter(|v| !v.is_empty()) {
        for m in meta.values() {
            if !m.optional_when_omitted && !values.contains_key(&m.name) {
                return Err(format!("Column \"{}\" is required (NOT NULL, no default)", m.name));
            }
        }
        let mut cols: Vec<&String> = values.keys().collect();
        cols.sort();
        let mut names = Vec::with_capacity(cols.len());
        let mut placeholders = Vec::with_capacity(cols.len());
        for (i, col) in cols.iter().enumerate() {
            validate_ident(col)?;
            let m = column_meta(col)?;
            if is_bytea_type(&m.data_type) {
                return Err(format!("Cannot insert into bytea column: {col}"));
            }
            validate_typed_value(&m.data_type, &values[*col])?;
            names.push(format!(r#""{col}""#));
            placeholders.push(m.pg.insert_value_sql(i as u32 + 1)?);
        }
        let sql = format!(
            r#"INSERT INTO "{schema}"."{table}" ({}) VALUES ({}) RETURNING *"#,
            names.join(", "),
            placeholders.join(", ")
        );
        let mut q = sqlx::query(&sql);
        for col in &cols {
            q = bind_cell_value(q, &column_meta(col)?.data_type, &values[*col])?;
        }
        let row = q.fetch_one(&mut *tx).await.map_err(|e| format!("Insert failed: {e}"))?;
        let mut out = Vec::with_capacity(column_order.len());
        for name in &column_order {
            let idx = row
                .columns()
                .iter()
                .position(|c| c.name() == name.as_str())
                .ok_or_else(|| format!("RETURNING missing column: {name}"))?;
            out.push(cell_to_json(&row, idx));
        }
        inserted = Some(out);
    }

    tx.commit().await.map_err(|e| format!("Could not commit: {e}"))?;
    Ok(ApplyChangesResult { updated, deleted, inserted })
}

/// Bind a value for a placeholder from `set_assignment_sql` or
/// `insert_value_sql`. Float and numeric columns get `$n::type` there and
/// always take text: sqlx caches a prepared statement by its SQL alone, so a
/// cell edited once with `NaN` (text) and then with `0.1` (f64) would reuse
/// the text statement and send the f64's bytes as text. A JSON number's text
/// is its shortest exact spelling, so nothing is lost.
pub(crate) fn bind_cell_value<'a>(
    q: sqlx::query::Query<'a, sqlx::Postgres, sqlx::postgres::PgArguments>,
    data_type: &str,
    value: &Value,
) -> Result<sqlx::query::Query<'a, sqlx::Postgres, sqlx::postgres::PgArguments>, String> {
    match value {
        Value::Number(n) if pg_number_cast(data_type).is_some() => Ok(q.bind(n.to_string())),
        _ => bind_typed_value(q, data_type, value),
    }
}

pub(crate) fn bind_typed_value<'a>(
    q: sqlx::query::Query<'a, sqlx::Postgres, sqlx::postgres::PgArguments>,
    data_type: &str,
    value: &Value,
) -> Result<sqlx::query::Query<'a, sqlx::Postgres, sqlx::postgres::PgArguments>, String> {
    let t = normalize_pg_type(data_type);

    if value.is_null() {
        // Bind a NULL whose parameter type matches the column family. The base
        // SET clause is `"col" = $1` with no cast, so a text-typed NULL against a
        // non-text column (e.g. int4) fails assignment-cast checking with
        // "column is of type integer but expression is of type text".
        if t.contains("int") || t == "serial" || t.ends_with("serial") || t == "oid" {
            return Ok(q.bind(None::<i64>));
        }
        if t == "bool" || t == "boolean" {
            return Ok(q.bind(None::<bool>));
        }
        if t == "uuid" {
            return Ok(q.bind(None::<Uuid>));
        }
        if t.contains("numeric")
            || t.contains("decimal")
            || t.contains("real")
            || t.contains("double")
            || t.contains("float")
        {
            return Ok(q.bind(None::<f64>));
        }
        // text/varchar/char, plus json/jsonb and datetime types whose SET clause
        // already carries an explicit `$1::type` cast that absorbs a text NULL.
        return Ok(q.bind(None::<String>));
    }

    match value {
        Value::Bool(b) => Ok(q.bind(*b)),
        Value::Number(n) if n.is_i64() => Ok(q.bind(n.as_i64().unwrap())),
        Value::Number(n) if n.is_u64() => Ok(q.bind(n.as_u64().unwrap() as i64)),
        Value::Number(n) if n.is_f64() => Ok(q.bind(n.as_f64().unwrap())),
        Value::String(s) if t.contains("int") || t == "serial" || t.ends_with("serial") => {
            let parsed = s
                .parse::<i64>()
                .map_err(|_| format!("Invalid integer: {s}"))?;
            Ok(q.bind(parsed))
        }
        Value::String(s) if t == "uuid" => {
            let parsed = s
                .parse::<Uuid>()
                .map_err(|_| format!("Invalid UUID: {s}"))?;
            Ok(q.bind(parsed))
        }
        Value::String(s) if t.contains("numeric") || t.contains("decimal") || t.contains("real") || t.contains("double") => {
            Ok(q.bind(s.clone()))
        }
        Value::String(s) => Ok(q.bind(s.clone())),
        Value::Object(_) | Value::Array(_) if t == "json" || t == "jsonb" => {
            let json_str =
                serde_json::to_string(value).map_err(|e| format!("Invalid JSON value: {e}"))?;
            Ok(q.bind(json_str))
        }
        Value::Number(n) => Ok(q.bind(
            n.as_f64()
                .or_else(|| n.as_i64().map(|v| v as f64))
                .ok_or_else(|| "Invalid number".to_string())?,
        )),
        _ => Err(format!("Unsupported value for {data_type}")),
    }
}

pub(crate) fn is_row_returning_sql(sql: &str) -> bool {
    let head = super::sql_util::statement_head(sql);
    matches!(
        head.as_str(),
        "select" | "with" | "show" | "explain" | "values" | "table"
    )
}

/// Execute a single DDL statement that must run outside a transaction (e.g.
/// CREATE DATABASE), directly on the connection, on any engine that has DDL.
pub async fn execute_ddl(state: Db<'_>, sql: String) -> Result<(), String> {
    let sql_str = sql.trim();
    if sql_str.is_empty() {
        return Err("Statement is empty".into());
    }
    super::admin::run_statement(&require_conn(&state)?, sql_str).await
}

pub async fn execute_sql(
    state: Db<'_>,
    sql: String,
    query_id: Option<String>,
) -> Result<SqlResult, String> {
    let sql_str = sql.trim().to_string();
    if sql_str.is_empty() {
        return Err("Query is empty".into());
    }
    let conn = require_conn(&state)?;
    let tunnel = super::ssh_tunnel::RunWatch::start();
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    // Keyed by the caller's id so several editor tabs can run at once and each
    // one's Cancel reaches its own query.
    let cancel_key = query_id.unwrap_or_else(|| "default".to_string());
    super::connection::register_cancel(&state, &cancel_key, cancel_tx);
    // Kept for the query log - the per-dialect executor runs `sql_str` (which is
    // moved into the cancellable branch below), so stamp the executed SQL onto
    // the result after the match.
    let sql_out = sql_str.clone();
    let mut result = match conn {
        // Postgres and MySQL support real server-side cancellation: the engine
        // captures its backend/connection id and cancels the running statement
        // when the receiver fires.
        ActiveConnection::Postgres(pool) => execute_sql_pg(&pool, &sql_str, Some(cancel_rx)).await,
        ActiveConnection::Mysql(pool) => super::mysql::execute_sql(&pool, &sql_str, Some(cancel_rx)).await,
        // Everything else stops through its own driver (see run_one_cancellable).
        other => run_one_cancellable(&other, &sql_str, &super::stop::Stop::from_rx(cancel_rx)).await,
    };
    super::connection::unregister_cancel(&state, &cancel_key);
    match &mut result {
        Ok(r) => r.sql = sql_out,
        Err(e) => *e = tunnel.explain(std::mem::take(e), !is_row_returning_sql(&sql_out)),
    }
    result
}

/// Execute a SQL query against an arbitrary saved connection without changing
/// the global active connection. Opens a temporary pool, runs the query, then
/// drops the pool. Used by the Data Diff feature for cross-host comparisons.
pub async fn execute_sql_on_conn(
    config: super::connection::AnyConnectionConfig,
    sql: &str,
) -> Result<SqlResult, String> {
    // Its own connection, through the saved connection's SSH tunnel if any.
    let (config, _tunnel) = super::connection::tunnel_any(config).await?;
    use super::connection::{open_mysql, open_pg, open_sqlite, AnyConnectionConfig};
    let sql = sql.trim();
    if sql.is_empty() {
        return Err("Query is empty".into());
    }
    let mut result = match config {
        AnyConnectionConfig::Postgres(c) => {
            let pool = open_pg(&c).await?;
            let result = execute_sql_pg(&pool, sql, None).await;
            pool.close().await;
            result
        }
        AnyConnectionConfig::Sqlite(c) => {
            let pool = open_sqlite(&c).await?;
            let result = super::sqlite::execute_sql(&pool, sql).await;
            pool.close().await;
            result
        }
        AnyConnectionConfig::D1(c) => super::d1::query(&c, sql, vec![]).await,
        AnyConnectionConfig::Mysql(c) => {
            let pool = open_mysql(&c).await?;
            let result = super::mysql::execute_sql(&pool, sql, None).await;
            pool.close().await;
            result
        }
        AnyConnectionConfig::Libsql(c) => super::libsql::query(&c, sql, vec![]).await,
        AnyConnectionConfig::Clickhouse(c) => super::clickhouse::query(&c, sql).await,
        AnyConnectionConfig::Posthog(c) => super::posthog::query(&c, sql).await,
        AnyConnectionConfig::Redis(c) => super::redis::query(&c, sql).await,
        AnyConnectionConfig::Dynamodb(c) => super::dynamodb::query(&c, sql).await,
        AnyConnectionConfig::Couchdb(c) => super::couchdb::query(&c, sql).await,
        AnyConnectionConfig::Elasticsearch(c) => super::elastic::query(&c, sql).await,
        AnyConnectionConfig::Mongodb(_) => Err("Run MongoDB queries from the MongoDB console".into()),
        AnyConnectionConfig::Duckdb(c) => {
            let h = super::connection::open_duckdb(&c).await?;
            super::duckdb::execute_sql(&h, sql).await
        }
        AnyConnectionConfig::Mssql(c) => {
            let h = super::connection::open_mssql(&c).await?;
            super::mssql::execute_sql(&h, sql).await
        }
        AnyConnectionConfig::Oracle(c) => {
            let h = super::connection::open_oracle(&c).await?;
            super::oracle::execute_sql(&h, sql).await
        }
    };
    if let Ok(r) = &mut result {
        r.sql = sql.to_string();
    }
    result
}

/// Row cap for ad-hoc SQL execution. Deliberately set beyond any realistic
/// result (effectively uncapped - the user asked for these rows); it remains
/// only as a last-resort circuit breaker whose "add a LIMIT" message tells the
/// user what happened.
const EXECUTE_SQL_MAX_ROWS: usize = 1_000_000_000;

/// How much a result collected in memory may hold, as JSON. The SQL console
/// streams to disk and has no limit (RowSink); this guards every caller that
/// still gets its rows in one reply (the MCP server, the AI chat, exports of
/// a single statement), where a 2 GB result meant several GB in the backend,
/// a JSON string as large again, and the window's heap after that. A row cap
/// of a billion guarded nothing.
pub(crate) const COLLECT_BYTE_BUDGET: usize = 512 << 20;

/// Counts a collected result against COLLECT_BYTE_BUDGET.
#[derive(Default)]
pub(crate) struct CollectBudget {
    bytes: usize,
}

impl CollectBudget {
    /// Add a row; false once the result is over budget (stop reading).
    pub(crate) fn take(&mut self, row: &[Value]) -> bool {
        self.bytes += row.iter().map(approx_json_len).sum::<usize>() + row.len() + 1;
        self.bytes < COLLECT_BYTE_BUDGET
    }
}

/// What a result cut short by the budget says, in place of its rows' end.
pub(crate) fn budget_message(rows: usize) -> String {
    format!(
        "Stopped after {rows} rows: the result passed {} MB, more than is safe to hold in memory here. The SQL console streams results of any size; elsewhere, add a LIMIT.",
        COLLECT_BYTE_BUDGET >> 20
    )
}
/// Statement timeout for ad-hoc queries (milliseconds). Generous enough for
/// heavier scans (e.g. tables with large TOASTed JSON columns) to finish.
pub(crate) const EXECUTE_SQL_TIMEOUT_MS: i64 = 60_000;

/// What a stopped run reports. The editor matches on this text to show the run
/// as stopped rather than failed.
pub(crate) const QUERY_CANCELLED: &str = "Query cancelled";

/// What a stopped run reports on an engine with no way to stop a statement
/// (HTTP engines, document stores). Starts like QUERY_CANCELLED so the window
/// shows it as stopped, then says the part that matters.
pub(crate) const QUERY_ABANDONED: &str =
    "Query cancelled here, but this database has no way to stop a running statement, so the server may still finish it.";

/// Where Stop finds a run's backend.
pub(crate) enum CancelTarget {
    /// The run's own `application_name`, set in its BEGIN batch.
    Tag(String),
    /// A server that refused the tag: the backend pid, asked for up front.
    Pid(Option<i32>),
}

/// An `application_name` no other run has, in this app or in another one on
/// the same database. Well under Postgres's 63-byte limit.
pub(crate) fn run_tag() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    format!("stroke-run-{:x}-{nanos:x}-{:x}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed))
}

/// Open a console run's transaction: BEGIN, the statement timeout and the run's
/// tag in one simple-query batch. They were three statements, and sqlx prepares
/// each `sqlx::query` before running it, so on a fresh connection a run paid
/// five round trips before the user's SQL was even sent. Measured at a 100ms
/// round trip (`console_run_live`): `SELECT 1` took 8 round trips, now 4; a
/// repeat took 5, now 3. A retry passes the same tag, so Stop still reaches it.
pub(crate) async fn begin_console_tx(
    pool: &sqlx::PgPool,
    tag: &str,
) -> Result<(sqlx::Transaction<'static, Postgres>, CancelTarget), String> {
    let batch = format!(
        "BEGIN; SET LOCAL statement_timeout = {EXECUTE_SQL_TIMEOUT_MS}; SET LOCAL application_name = '{tag}'"
    );
    match pool.begin_with(batch).await {
        Ok(tx) => Ok((tx, CancelTarget::Tag(tag.to_string()))),
        // The server refused part of the batch. The tag only serves Stop, so
        // fall back to the statements one by one, as before it.
        Err(sqlx::Error::Database(e)) => {
            log::info!("console run: combined BEGIN refused ({e}), falling back");
            let mut tx = pool
                .begin()
                .await
                .map_err(|e| format!("Failed to begin transaction: {e}"))?;
            let _ = sqlx::query(&format!("SET LOCAL statement_timeout = {EXECUTE_SQL_TIMEOUT_MS}"))
                .execute(&mut *tx)
                .await;
            let pid = sqlx::query_scalar::<_, i32>("SELECT pg_backend_pid()")
                .fetch_one(&mut *tx)
                .await
                .ok();
            Ok((tx, CancelTarget::Pid(pid)))
        }
        Err(e) => {
            log::info!("console run: BEGIN failed: {e}");
            Err(format!("Failed to begin transaction: {e}"))
        }
    }
}

/// Arm Stop for a Postgres run. When `rx` fires, `cancelled` is raised first so
/// a row loop draining already-buffered rows bails on its next row, then
/// `pg_cancel_backend` stops the statement on the server. The backend is found
/// by the run's tag at Stop time rather than by `pg_backend_pid()` up front,
/// which was a round trip on every run for the rare one that gets stopped. It is
/// also exact: the tag ends with the transaction, so a late Stop matches nothing
/// instead of whatever that connection runs next. If the run finishes first the
/// sender is dropped, `rx.await` errors and the watcher exits.
pub(crate) fn arm_pg_cancel(
    pool: &sqlx::PgPool,
    rx: Option<tokio::sync::oneshot::Receiver<()>>,
    cancelled: Arc<AtomicBool>,
    target: CancelTarget,
) {
    let Some(rx) = rx else { return };
    let cancel_pool = pool.clone();
    tokio::spawn(async move {
        if rx.await.is_err() {
            return;
        }
        log::info!("console run: stop received");
        cancelled.store(true, Ordering::Relaxed);
        let cancel = match target {
            CancelTarget::Tag(tag) => {
                sqlx::query("SELECT pg_cancel_backend(pid) FROM pg_stat_activity WHERE application_name = $1")
                    .bind(tag)
            }
            CancelTarget::Pid(Some(pid)) => sqlx::query("SELECT pg_cancel_backend($1)").bind(pid),
            CancelTarget::Pid(None) => return,
        };
        let _ = cancel.execute(&cancel_pool).await;
    });
}

/// One message of a streamed result (see `RowSink`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowChunk {
    /// Index of this chunk's first row. 0 starts the result over: a retry
    /// re-runs the query, so the window drops what it had.
    offset: usize,
    /// With the first message of a result only.
    #[serde(skip_serializing_if = "Option::is_none")]
    columns: Option<Vec<ColumnInfo>>,
    /// The rows themselves. In store mode only the first message carries any,
    /// so the grid paints at once; the rest are read by window.
    rows: Vec<Vec<Value>>,
    /// Rows in the result so far (readable from the store, in store mode).
    count: usize,
    /// The rows live in the result store, under the run's id.
    stored: bool,
    /// The last message of a run, rows or not: everything before it has been
    /// delivered (channel messages arrive in order).
    done: bool,
}

/// Streams a console result out while it arrives, one of two ways.
///
/// It used to come back as one reply. A 5,011,000-row `SELECT *` on Prisma
/// Postgres read fine (44s), held 2.8GB in the backend doing it, and handing
/// the whole result to the window as one IPC message closed the app.
///
/// - Rows mode sends the rows themselves in chunks, and the window keeps all
///   of them (Settings → Database → Stream results off).
/// - Store mode writes them to the result store (`result_store`) and sends
///   progress; the window reads the rows it scrolls to. Neither side holds
///   the whole result in memory.
///
/// Either way no message is large, and unlimited rows stay unlimited.
pub struct RowSink {
    channel: tauri::ipc::Channel<RowChunk>,
    spool: Option<super::result_store::SpoolWriter>,
    buf: Vec<Vec<Value>>,
    /// Rows and bytes since the last message.
    since: usize,
    bytes: usize,
    /// Rows handed over so far (sent, or written to the store).
    total: usize,
    first_sent: bool,
    /// A row result began streaming (some runs never do: scripts, writes,
    /// engines that answer in the reply).
    started: bool,
    columns: Option<Vec<ColumnInfo>>,
    last_flush: std::time::Instant,
    finished: bool,
}

impl RowSink {
    /// A small first message fills the grid at once. After that one closes at
    /// 50k rows, ~4MB of JSON or 250ms, whichever comes first: wide rows
    /// (embeddings run ~17KB each) stay small per message, and a slow link
    /// still shows progress.
    pub(crate) const FIRST_ROWS: usize = 200;
    const MAX_ROWS: usize = 50_000;
    const MAX_BYTES: usize = 4 << 20;
    const MAX_WAIT: std::time::Duration = std::time::Duration::from_millis(250);

    /// Store mode when `spool` is given, rows mode otherwise.
    pub fn with_spool(channel: tauri::ipc::Channel<RowChunk>, spool: Option<super::result_store::SpoolWriter>) -> Self {
        Self {
            channel,
            spool,
            buf: Vec::new(),
            since: 0,
            bytes: 0,
            total: 0,
            first_sent: false,
            started: false,
            columns: None,
            last_flush: std::time::Instant::now(),
            finished: false,
        }
    }

    /// Whether a row result streamed through here (into the store, in store mode).
    pub fn started(&self) -> bool {
        self.started
    }

    /// A result starts (again, after a retry): its columns go with the first message.
    pub(crate) fn start(&mut self, columns: Vec<ColumnInfo>) -> Result<(), String> {
        if let Some(spool) = self.spool.as_mut() {
            spool.start(columns.clone())?;
        }
        self.buf.clear();
        self.since = 0;
        self.bytes = 0;
        self.total = 0;
        self.first_sent = false;
        self.started = true;
        self.columns = Some(columns);
        self.last_flush = std::time::Instant::now();
        Ok(())
    }

    pub(crate) fn push(&mut self, row: Vec<Value>) -> Result<(), String> {
        match self.spool.as_mut() {
            Some(spool) => {
                self.bytes += spool.push(&row)?;
                // The first message carries rows to paint; the store has the rest.
                if !self.first_sent {
                    self.buf.push(row);
                }
            }
            None => {
                self.bytes += row.iter().map(approx_json_len).sum::<usize>() + row.len() + 1;
                self.buf.push(row);
            }
        }
        self.since += 1;
        self.total += 1;
        let rows_due = if self.first_sent { Self::MAX_ROWS } else { Self::FIRST_ROWS };
        if self.since >= rows_due || self.bytes >= Self::MAX_BYTES || self.last_flush.elapsed() >= Self::MAX_WAIT {
            self.flush(false)?;
        }
        Ok(())
    }

    fn flush(&mut self, done: bool) -> Result<(), String> {
        let stored = self.spool.is_some() && self.started;
        let count = match self.spool.as_mut() {
            Some(spool) if done => spool.finish()?,
            Some(spool) => spool.flush()?,
            None => self.total,
        };
        let rows = std::mem::take(&mut self.buf);
        let offset = if stored { 0 } else { self.total - rows.len() };
        self.first_sent = true;
        self.since = 0;
        self.bytes = 0;
        self.last_flush = std::time::Instant::now();
        self.channel
            .send(RowChunk { offset, columns: self.columns.take(), rows, count, stored, done })
            .map_err(|e| format!("Could not send rows to the window: {e}"))
    }

    /// The rest of the rows, and the end marker the window waits for.
    pub fn finish(&mut self) -> Result<(), String> {
        self.finished = true;
        self.flush(true)
    }

    /// The end marker alone, for a run that did not stream to its end (an
    /// error, a Stop, an engine that answers in the reply). No-op after `finish`.
    pub fn end(&mut self) {
        if self.finished {
            return;
        }
        self.finished = true;
        self.buf.clear();
        self.columns = None;
        let _ = self.flush(true);
    }
}

/// Roughly how many bytes a cell takes as JSON: enough to size a chunk.
pub(crate) fn approx_json_len(v: &Value) -> usize {
    match v {
        Value::Null => 4,
        Value::Bool(_) => 5,
        Value::Number(_) => 12,
        Value::String(s) => s.len() + 2,
        Value::Array(a) => a.iter().map(approx_json_len).sum::<usize>() + a.len() + 2,
        Value::Object(o) => o.iter().map(|(k, v)| k.len() + 3 + approx_json_len(v)).sum::<usize>() + 2,
    }
}

/// A statement's failure: the message, and where in the statement Postgres
/// says it went wrong (a 1-based character position), when it says.
#[derive(Debug)]
pub(crate) struct StmtError {
    pub message: String,
    pub position: Option<usize>,
}

impl From<String> for StmtError {
    fn from(message: String) -> Self {
        Self { message, position: None }
    }
}

impl From<&str> for StmtError {
    fn from(message: &str) -> Self {
        Self { message: message.to_string(), position: None }
    }
}

/// The position Postgres attached to an error, if any (into the text sent).
fn pg_error_position(e: &sqlx::Error) -> Option<usize> {
    let sqlx::Error::Database(db) = e else { return None };
    match db.try_downcast_ref::<sqlx::postgres::PgDatabaseError>()?.position()? {
        sqlx::postgres::PgErrorPosition::Original(p) => Some(p),
        _ => None,
    }
}

async fn execute_sql_pg(
    pool: &sqlx::PgPool,
    sql: &str,
    // When `Some`, real cancellation is armed: if the receiver fires we ask the
    // server to cancel this query's backend (so the statement actually stops)
    // rather than merely abandoning the future while the server keeps working.
    // Callers that can't be cancelled (diff paths) pass `None`.
    cancel_rx: Option<tokio::sync::oneshot::Receiver<()>>,
) -> Result<SqlResult, String> {
    execute_sql_pg_into(pool, sql, cancel_rx, None).await.map_err(|e| e.message)
}

/// `execute_sql_pg`, with the last statement's rows sent through `sink` (when
/// given) instead of collected into the result, which then carries none.
async fn execute_sql_pg_into(
    pool: &sqlx::PgPool,
    sql: &str,
    cancel_rx: Option<tokio::sync::oneshot::Receiver<()>>,
    sink: Option<&mut RowSink>,
) -> Result<SqlResult, StmtError> {
    // Whatever error the cancelled statement surfaced ("canceling statement due
    // to user request", a dropped stream), a stopped run reads as stopped.
    let cancelled = Arc::new(AtomicBool::new(false));
    let result = run_sql_pg(pool, sql, cancel_rx, cancelled.clone(), sink).await;
    if cancelled.load(Ordering::Relaxed) {
        return Err(QUERY_CANCELLED.into());
    }
    result
}

async fn run_sql_pg(
    pool: &sqlx::PgPool,
    sql: &str,
    cancel_rx: Option<tokio::sync::oneshot::Receiver<()>>,
    cancelled: Arc<AtomicBool>,
    mut sink: Option<&mut RowSink>,
) -> Result<SqlResult, StmtError> {
    let started = std::time::Instant::now();
    let query_ms = || started.elapsed().as_millis() as u64;

    // Split into individual statements - the extended query protocol rejects multi-statement input.
    // Use the literal/comment/dollar-quote-aware splitter so `;` inside strings,
    // `--`/`/* */` comments, and `$$…$$` bodies don't cut a statement in half.
    let split = split_sql_statements(sql);
    let stmts: Vec<&str> = split
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();

    if stmts.is_empty() {
        return Err("Query is empty".into());
    }

    let tag = run_tag();
    let (mut tx, target) = begin_console_tx(pool, &tag).await?;
    let run_pid = tx.backend_process_id();
    log::info!("console run: transaction open after {}ms", query_ms());
    arm_pg_cancel(pool, cancel_rx, cancelled.clone(), target);

    let last_idx = stmts.len() - 1;

    for (i, stmt) in stmts.iter().enumerate() {
        if i == last_idx && is_row_returning_sql(stmt) {
            // Last statement returns rows - stream and return. `executed` is the
            // statement actually run: the user's, or a text-projecting rewrite of
            // it after a column turned out to have no binary output. Each row is
            // converted to JSON as it streams in and the driver row dropped
            // immediately - retaining the full Vec<PgRow> alongside the JSON rows
            // would double peak memory on a large result.
            let mut executed = stmt.to_string();
            let mut columns: Vec<ColumnInfo> = Vec::new();
            let mut data: Vec<Vec<Value>> = Vec::new();
            // Rows read, streamed or kept: `data` stays empty with a sink.
            let mut total = 0usize;
            let mut capped = false;
            let mut rewritten = false;

            loop {
                let mut stream = sqlx::query(&executed).fetch(&mut *tx);
                let mut failure: Option<(String, Option<usize>)> = None;
                loop {
                    // Stop does not wait for the row in flight: one jsonb value
                    // measured 17MB, fourteen seconds on a 10 Mbit link, and
                    // checking only between rows made Stop take that long.
                    let next = tokio::select! {
                        r = stream.try_next() => r,
                        _ = wait_cancelled(&cancelled) => {
                            log::info!("console run: stopped after {}ms", query_ms());
                            discard_connection(run_pid);
                            return Err(QUERY_CANCELLED.into());
                        }
                    };
                    match next {
                        Ok(Some(row)) => {
                            if cancelled.load(Ordering::Relaxed) {
                                discard_connection(run_pid);
                                return Err(QUERY_CANCELLED.into());
                            }
                            if total == 0 {
                                log::info!("console run: first row after {}ms", query_ms());
                                columns = row
                                    .columns()
                                    .iter()
                                    .map(|c| ColumnInfo::new(c.name(), pg_type_label(c.type_info().name())))
                                    .collect();
                                if let Some(sink) = sink.as_deref_mut() {
                                    if let Err(e) = sink.start(columns.clone()) {
                                        failure = Some((e, None));
                                        break;
                                    }
                                }
                            }
                            let cells: Vec<Value> = (0..row.len()).map(|i| cell_to_json(&row, i)).collect();
                            match sink.as_deref_mut() {
                                Some(sink) => {
                                    if let Err(e) = sink.push(cells) {
                                        failure = Some((e, None));
                                        break;
                                    }
                                }
                                None => data.push(cells),
                            }
                            total += 1;
                            if total % 1_000_000 == 0 {
                                log::info!("console run: {total} rows after {}ms", query_ms());
                            }
                            if total >= EXECUTE_SQL_MAX_ROWS {
                                capped = true;
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(e) => {
                            log::info!("console run: failed after {}ms: {e}", query_ms());
                            failure = Some((e.to_string(), pg_error_position(&e)));
                            break;
                        }
                    }
                }
                drop(stream);

                let Some((msg, position)) = failure else { break };
                // A rewritten query's position points into the rewrite, not the user's text.
                let failed = |msg: &str| StmtError {
                    message: format!("Query failed: {msg}"),
                    position: if rewritten { None } else { position },
                };
                // The transaction is poisoned by the failed statement either way.
                let _ = tx.rollback().await;
                // The retry below re-runs only this last statement in a fresh
                // transaction, so it is only sound when there is nothing before
                // it: with `UPDATE …; SELECT …` the rollback above has already
                // undone the UPDATE, and retrying just the SELECT would report
                // success over a write that never happened.
                if rewritten || last_idx != 0 || !is_missing_binary_output(&msg) {
                    return Err(failed(&msg));
                }
                let Some(wrapped) = text_safe_wrap(pool, stmt).await else {
                    return Err(failed(&msg));
                };
                executed = wrapped;
                rewritten = true;
                columns.clear();
                data.clear();
                total = 0;
                capped = false;
                tx = begin_console_tx(pool, &tag).await?.0;
            }
            // No row, so no row to read the columns off: an empty SELECT came
            // back with none, and the results pane showed "Run a query" with no
            // headers right after a run. Describing the statement gets them
            // without running it again.
            if total == 0 && columns.is_empty() {
                columns = pg_describe_columns(&mut tx, &executed).await;
                {
                    if let Some(sink) = sink.as_deref_mut() {
                        if !columns.is_empty() {
                            if let Err(e) = sink.start(columns.clone()) {
                                let _ = tx.rollback().await;
                                return Err(e.into());
                            }
                        }
                    }
                }
            }
            // COMMIT, not ROLLBACK. "Ends in a SELECT" does not mean "read-only":
            // `UPDATE …; SELECT …`, a data-modifying CTE (`WITH d AS (DELETE …
            // RETURNING *) SELECT …`) and `SELECT nextval(…)` all write, and a
            // rollback here threw those writes away after showing their result.
            // On a transaction that really was read-only, COMMIT costs the same.
            // It also matters for Nile, whose proxy rejects this ROLLBACK and
            // leaves the connection marked in-transaction, so sqlx closed it and
            // the next query paid a fresh handshake.
            if let Some(sink) = sink.as_deref_mut() {
                if let Err(e) = sink.finish() {
                    let _ = tx.rollback().await;
                    return Err(e.into());
                }
            }
            log::info!("console run: {total} rows read after {}ms", query_ms());
            let _ = tx.commit().await;

            let row_count = total as i64;
            return Ok(SqlResult {
                columns,
                rows: data,
                row_count: Some(row_count),
                message: if capped {
                    Some(format!(
                        "Result capped at {EXECUTE_SQL_MAX_ROWS} rows - add a LIMIT clause to fetch a specific range."
                    ))
                } else {
                    None
                },
                query_ms: query_ms(),
                sql: stmt.to_string(),
            });
        } else {
            let result = sqlx::query(stmt).execute(&mut *tx).await.map_err(|e| StmtError {
                message: format!("Statement {} failed: {e}", i + 1),
                position: pg_error_position(&e),
            })?;

            if i == last_idx {
                let affected = result.rows_affected() as i64;
                let _ = tx.commit().await;
                return Ok(SqlResult {
                    columns: vec![],
                    rows: vec![],
                    row_count: Some(affected),
                    message: Some(affected_message(stmt, affected)),
                    query_ms: query_ms(),
                    sql: stmt.to_string(),
                });
            }
        }
    }

    let _ = tx.commit().await;
    Ok(SqlResult {
        columns: vec![],
        rows: vec![],
        row_count: Some(0),
        message: Some("Done".into()),
        query_ms: query_ms(),
        sql: sql.to_string(),
    })
}

/// True if `s` contains anything besides whitespace, semicolons, and comments.
fn sql_fragment_is_meaningful(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'-' if i + 1 < b.len() && b[i + 1] == b'-' => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < b.len() && b[i + 1] == b'*' => match s[i + 2..].find("*/") {
                Some(p) => i = i + 2 + p + 2,
                None => i = b.len(),
            },
            b';' | b' ' | b'\t' | b'\r' | b'\n' => i += 1,
            _ => return true,
        }
    }
    false
}

/// Whether a statement, read up to its first BEGIN, CASE or END, defines a
/// routine or trigger: a body of statements of its own (MySQL, SQLite, T-SQL,
/// Postgres `BEGIN ATOMIC`), whose semicolons do not end it.
fn compound_statement(head: &str) -> bool {
    let b = head.as_bytes();
    let mut i = 0;
    loop {
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        if head[i..].starts_with("--") {
            i = head[i..].find('\n').map_or(b.len(), |p| i + p + 1);
        } else if head[i..].starts_with("/*") {
            i = head[i + 2..].find("*/").map_or(b.len(), |p| i + 2 + p + 2);
        } else {
            break;
        }
    }
    let lower = head[i..].to_ascii_lowercase();
    if !(lower.starts_with("create") || lower.starts_with("alter")) {
        return false;
    }
    // Before the first `(`: `CREATE TABLE event (...)` is not an event.
    lower
        .split('(')
        .next()
        .unwrap_or("")
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|w| matches!(w, "trigger" | "procedure" | "proc" | "function" | "event"))
}

/// The next word after `from` (skipping whitespace) and where it ends.
fn next_word(sql: &str, from: usize) -> (&str, usize) {
    let b = sql.as_bytes();
    let mut i = from;
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    let start = i;
    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
        i += 1;
    }
    (&sql[start..i], i)
}

/// Split a SQL script into individual statements on `;`, without splitting
/// inside quoted strings (`'…'` with `''`/`\'` escapes, `"…"`, backticks),
/// line/block comments, Postgres dollar-quoted bodies (`$$…$$`, `$tag$…$tag$`),
/// or the BEGIN … END body of a routine or trigger (`CREATE TRIGGER … BEGIN
/// UPDATE …; END;` is one statement). Comment-only fragments are dropped.
/// Mirrors `src/lib/sql-statements.js`.
/// `split_sql_statements`, or the engine's own splitter where its scripts
/// differ: Oracle runs PL/SQL blocks to a `/` line and rejects a trailing `;`.
pub(crate) fn split_sql_for(conn: &ActiveConnection, sql: &str) -> Vec<String> {
    match conn {
        ActiveConnection::Oracle(_) => super::oracle::split_statements(sql),
        _ => split_sql_statements(sql),
    }
}

pub(crate) fn split_sql_statements(sql: &str) -> Vec<String> {
    let b = sql.as_bytes();
    let n = b.len();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0usize;
    let mut start = 0usize;
    // Open blocks inside a routine or trigger body. BEGIN and CASE open one,
    // END closes one; END IF / END LOOP / END WHILE / END REPEAT close blocks
    // this never counted, so they leave it alone.
    let mut depth = 0usize;
    // Whether the statement being read has a body, worked out at its first
    // BEGIN, CASE or END and forgotten at the semicolon that ends it.
    let mut compound: Option<bool> = None;

    fn flush(sql: &str, start: &mut usize, end: usize, out: &mut Vec<String>) {
        let frag = sql[*start..end].trim();
        if sql_fragment_is_meaningful(frag) {
            out.push(frag.to_string());
        }
        *start = end;
    }

    while i < n {
        match b[i] {
            b'-' if i + 1 < n && b[i + 1] == b'-' => {
                while i < n && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < n && b[i + 1] == b'*' => match sql[i + 2..].find("*/") {
                Some(p) => i = i + 2 + p + 2,
                None => i = n,
            },
            quote @ (b'\'' | b'"' | b'`') => {
                i += 1;
                while i < n {
                    if quote == b'\'' && b[i] == b'\\' {
                        i += 2;
                        continue;
                    }
                    if b[i] == quote {
                        // '' inside a single-quoted string is an escaped quote
                        if quote == b'\'' && i + 1 < n && b[i + 1] == b'\'' {
                            i += 2;
                            continue;
                        }
                        i += 1;
                        break;
                    }
                    i += 1;
                }
            }
            b'$' => {
                // Dollar-quote opener: `$$` or `$tag$` where tag starts with alpha/_
                let mut j = i + 1;
                while j < n && (b[j] == b'_' || b[j].is_ascii_alphanumeric()) {
                    j += 1;
                }
                let tag_ok = j == i + 1 || b[i + 1] == b'_' || b[i + 1].is_ascii_alphabetic();
                if tag_ok && j < n && b[j] == b'$' {
                    let tag = &sql[i..=j];
                    match sql[j + 1..].find(tag) {
                        Some(p) => i = j + 1 + p + tag.len(),
                        None => i = n,
                    }
                } else {
                    i += 1;
                }
            }
            b';' => {
                i += 1;
                if depth > 0 {
                    continue;
                }
                flush(sql, &mut start, i, &mut out);
                compound = None;
            }
            c if (c.is_ascii_alphabetic() || c == b'_') && (i == 0 || !(b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_')) => {
                let (word, end) = next_word(sql, i);
                let opens = word.eq_ignore_ascii_case("begin") || word.eq_ignore_ascii_case("case");
                if opens || word.eq_ignore_ascii_case("end") {
                    if *compound.get_or_insert_with(|| compound_statement(&sql[start..i])) {
                        let (after, after_end) = next_word(sql, end);
                        let after = after.to_ascii_uppercase();
                        if word.eq_ignore_ascii_case("begin") {
                            // BEGIN TRAN in a T-SQL body starts a transaction, not a block.
                            if !matches!(after.as_str(), "TRAN" | "TRANSACTION" | "WORK" | "DISTRIBUTED") {
                                depth += 1;
                            }
                        } else if opens {
                            depth += 1;
                        } else {
                            match after.as_str() {
                                "IF" | "LOOP" | "WHILE" | "REPEAT" => {}
                                "CASE" => {
                                    depth = depth.saturating_sub(1);
                                    i = after_end;
                                    continue;
                                }
                                _ => depth = depth.saturating_sub(1),
                            }
                        }
                    }
                }
                i = end;
            }
            _ => i += 1,
        }
    }
    flush(sql, &mut start, n, &mut out);
    out
}

async fn execute_sql_multi_pg(
    pool: &sqlx::PgPool,
    stmts: &[String],
    cancel_rx: Option<tokio::sync::oneshot::Receiver<()>>,
) -> Result<Vec<SqlResult>, String> {
    // Single statement - delegate to existing path (avoids code duplication)
    if stmts.len() == 1 {
        return execute_sql_pg(pool, &stmts[0], cancel_rx).await.map(|r| vec![r]);
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    let result = run_sql_multi_pg(pool, stmts, cancel_rx, cancelled.clone()).await;
    if cancelled.load(Ordering::Relaxed) {
        return Err(QUERY_CANCELLED.into());
    }
    result
}

async fn run_sql_multi_pg(
    pool: &sqlx::PgPool,
    stmts: &[String],
    cancel_rx: Option<tokio::sync::oneshot::Receiver<()>>,
    cancelled: Arc<AtomicBool>,
) -> Result<Vec<SqlResult>, String> {
    let tag = run_tag();
    let (mut tx, target) = begin_console_tx(pool, &tag).await?;
    let run_pid = tx.backend_process_id();
    arm_pg_cancel(pool, cancel_rx, cancelled.clone(), target);

    let mut results: Vec<SqlResult> = Vec::new();

    for stmt in stmts {
        let stmt_started = std::time::Instant::now();
        let stmt_ms = || stmt_started.elapsed().as_millis() as u64;

        if is_row_returning_sql(stmt) {
            let mut stream = sqlx::query(stmt).fetch(&mut *tx);
            // Stream-convert rows (see execute_sql_pg) so the driver rows aren't
            // retained alongside the JSON rows.
            let mut columns: Vec<ColumnInfo> = Vec::new();
            let mut data: Vec<Vec<Value>> = Vec::new();
            let mut capped = false;

            loop {
                // As in run_sql_pg: Stop does not wait for the row in flight.
                let next = tokio::select! {
                    r = stream.try_next() => r,
                    _ = wait_cancelled(&cancelled) => {
                        discard_connection(run_pid);
                        return Err(QUERY_CANCELLED.into());
                    }
                };
                match next {
                    Ok(Some(row)) => {
                        if cancelled.load(Ordering::Relaxed) {
                            discard_connection(run_pid);
                            return Err(QUERY_CANCELLED.into());
                        }
                        if data.is_empty() {
                            columns = row
                                .columns()
                                .iter()
                                .map(|c| ColumnInfo::new(c.name(), pg_type_label(c.type_info().name())))
                                .collect();
                        }
                        data.push((0..row.len()).map(|i| cell_to_json(&row, i)).collect());
                        if data.len() >= EXECUTE_SQL_MAX_ROWS {
                            capped = true;
                            break;
                        }
                    }
                    Ok(None) => break,
                    Err(e) => {
                        drop(stream);
                        let _ = tx.rollback().await;
                        return Err(format!("Query failed: {e}"));
                    }
                }
            }
            drop(stream);
            // An empty result has no row to read the columns off.
            if columns.is_empty() {
                columns = pg_describe_columns(&mut tx, stmt).await;
            }

            let row_count = data.len() as i64;
            results.push(SqlResult {
                columns,
                rows: data,
                row_count: Some(row_count),
                message: if capped {
                    Some(format!("Result capped at {EXECUTE_SQL_MAX_ROWS} rows"))
                } else {
                    None
                },
                query_ms: stmt_ms(),
                sql: stmt.clone(),
            });
        } else {
            match sqlx::query(stmt).execute(&mut *tx).await {
                Ok(result) => {
                    let affected = result.rows_affected() as i64;
                    results.push(SqlResult {
                        columns: vec![],
                        rows: vec![],
                        row_count: Some(affected),
                        message: Some(affected_message(stmt, affected)),
                        query_ms: stmt_ms(),
                        sql: stmt.clone(),
                    });
                }
                Err(e) => {
                    let _ = tx.rollback().await;
                    return Err(format!("Statement failed: {e}"));
                }
            }
        }
    }

    let _ = tx.commit().await;
    Ok(results)
}

pub async fn execute_sql_multi(
    state: Db<'_>,
    sql: String,
    query_id: Option<String>,
) -> Result<Vec<SqlResult>, String> {
    let tunnel = super::ssh_tunnel::RunWatch::start();
    let writes = split_sql_statements(&sql).iter().any(|s| !s.trim().is_empty() && !is_row_returning_sql(s));
    execute_sql_multi_run(state, sql, query_id).await.map_err(|e| tunnel.explain(e, writes))
}

async fn execute_sql_multi_run(
    state: Db<'_>,
    sql: String,
    query_id: Option<String>,
) -> Result<Vec<SqlResult>, String> {
    let sql_str = sql.trim().to_string();
    if sql_str.is_empty() {
        return Err("Query is empty".into());
    }
    let conn = require_conn(&state)?;
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    let cancel_key = query_id.unwrap_or_else(|| "default".to_string());
    super::connection::register_cancel(&state, &cancel_key, cancel_tx);
    let stmts = split_sql_for(&conn, &sql_str);
    if stmts.is_empty() {
        super::connection::unregister_cancel(&state, &cancel_key);
        return Err("Query is empty".into());
    }
    // Postgres runs multi-statement scripts inside a single transaction and
    // cancels them server-side, so Stop both frees the UI and ends the statement.
    // Abandoning the future alone left the server scanning and the connection
    // busy until the statement timeout.
    if let ActiveConnection::Postgres(pool) = &conn {
        let result = execute_sql_multi_pg(pool, &stmts, Some(cancel_rx)).await;
        super::connection::unregister_cancel(&state, &cancel_key);
        return result;
    }
    // Other engines: execute sequentially, one result set per statement, each
    // stoppable on the server (run_one_cancellable).
    let stop = super::stop::Stop::from_rx(cancel_rx);
    let multi = stmts.len() > 1;
    let mut results: Vec<SqlResult> = Vec::with_capacity(stmts.len());
    let mut result = Ok(());
    for (idx, stmt) in stmts.iter().enumerate() {
        match run_one_cancellable(&conn, stmt, &stop).await {
            Ok(res) => results.push(res),
            Err(e) if e.starts_with(QUERY_CANCELLED) => {
                result = Err(e);
                break;
            }
            Err(e) if multi => {
                result = Err(format!("Statement {} failed: {e}", idx + 1));
                break;
            }
            Err(e) => {
                result = Err(e);
                break;
            }
        }
    }
    let result = result.map(|()| results);
    super::connection::unregister_cancel(&state, &cancel_key);
    result
}

/// One statement on an engine other than Postgres.
async fn run_one_other(conn: &ActiveConnection, stmt: &str) -> Result<SqlResult, String> {
    match conn {
        ActiveConnection::Postgres(_) => unreachable!("Postgres runs through its own path"),
        ActiveConnection::Sqlite(pool) => super::sqlite::execute_sql(pool, stmt).await,
        ActiveConnection::D1(cfg) => super::d1::query(cfg, stmt, vec![]).await,
        ActiveConnection::LibSql(cfg) => super::libsql::query(cfg, stmt, vec![]).await,
        ActiveConnection::Mysql(pool) => super::mysql::execute_sql(pool, stmt, None).await,
        ActiveConnection::Clickhouse(cfg) => super::clickhouse::query(cfg, stmt).await,
        ActiveConnection::Posthog(cfg) => super::posthog::query(cfg, stmt).await,
        ActiveConnection::Spanner(h) => super::spanner::query(h, stmt).await,
        ActiveConnection::Bigquery(h) => super::bigquery::query(h, stmt).await,
        ActiveConnection::Snowflake(h) => super::snowflake::query(h, stmt).await,
        ActiveConnection::Odbc(h) => super::odbc::query(h, stmt).await,
        ActiveConnection::Redis(cfg) => super::redis::query(cfg, stmt).await,
        ActiveConnection::Dynamodb(cfg) => super::dynamodb::query(cfg, stmt).await,
        ActiveConnection::Doc(d) => super::docdb::query(d, stmt).await,
        ActiveConnection::Duckdb(h) => super::duckdb::execute_sql(h, stmt).await,
        ActiveConnection::Mssql(h) => super::mssql::execute_sql(h, stmt).await,
        ActiveConnection::Oracle(h) => super::oracle::execute_sql(h, stmt).await,
    }
}

/// One statement on an engine other than Postgres, stoppable. Each engine
/// stops in its own way, and each one really ends the statement on the server:
/// before, every engine but MySQL and Oracle only dropped the future, so the
/// window said "cancelled" while the server kept working (and SQLite's worker
/// kept its write lock).
pub(crate) async fn run_one_cancellable(
    conn: &ActiveConnection,
    stmt: &str,
    stop: &super::stop::Stop,
) -> Result<SqlResult, String> {
    if stop.fired() {
        return Err(QUERY_CANCELLED.into());
    }
    match conn {
        ActiveConnection::Postgres(_) => unreachable!("Postgres runs through its own path"),
        // KILL QUERY on the statement's connection id.
        ActiveConnection::Mysql(pool) => super::mysql::execute_sql(pool, stmt, Some(stop.receiver())).await,
        // sqlite3_interrupt / DuckDB's InterruptHandle on the running connection.
        ActiveConnection::Sqlite(pool) => super::sqlite::execute_sql_cancellable(pool, stmt, stop.receiver()).await,
        ActiveConnection::Duckdb(h) => super::duckdb::execute_sql_cancellable(h, stmt, stop.receiver()).await,
        // KILL QUERY WHERE query_id.
        ActiveConnection::Clickhouse(cfg) => super::clickhouse::query_cancellable(cfg, stmt, stop.receiver()).await,
        // OCIBreak; the call then fails with ORA-01013.
        ActiveConnection::Oracle(h) => {
            let run = super::oracle::execute_sql(h, stmt);
            tokio::pin!(run);
            tokio::select! {
                r = &mut run => r,
                _ = stop.wait() => {
                    super::oracle::cancel(h).await;
                    let _ = run.await;
                    Err(QUERY_CANCELLED.to_string())
                }
            }
        }
        // KILL the session from a second connection, then a fresh client:
        // the dropped reply would otherwise be read by the next query.
        ActiveConnection::Mssql(h) => {
            // Boxed, so `drop(run)` below really ends the future and lets go of
            // what it holds (a connection, a stream); a stack pin outlived it.
            let mut run = Box::pin(super::mssql::execute_sql(h, stmt));
            tokio::select! {
                r = &mut run => r,
                _ = stop.wait() => {
                    super::mssql::cancel(h).await;
                    // The killed batch fails at once; give it a moment, then
                    // let go of the client either way.
                    let finished = tokio::time::timeout(std::time::Duration::from_secs(5), &mut run).await;
                    if let Ok(Ok(r)) = finished {
                        // It completed before the KILL landed: that is the result.
                        return Ok(r);
                    }
                    drop(run);
                    match super::mssql::reset(h).await {
                        Ok(()) => Err(QUERY_CANCELLED.to_string()),
                        Err(e) => Err(format!("{QUERY_CANCELLED}. Reopening the connection afterwards failed: {e}")),
                    }
                }
            }
        }
        // Cancel by client_query_id / X-Opaque-Id on the server.
        ActiveConnection::Posthog(cfg) => super::posthog::query_cancellable(cfg, stmt, stop).await,
        ActiveConnection::Doc(super::docdb::DocConn::Elastic(cfg)) => super::elastic::query_cancellable(cfg, stmt, stop).await,
        // jobs.cancel on the query's job.
        ActiveConnection::Bigquery(h) => super::bigquery::query_cancellable(h, stmt, stop).await,
        ActiveConnection::Snowflake(h) => super::snowflake::query_cancellable(h, stmt, stop).await,
        // SQLCancel on the running statement.
        ActiveConnection::Odbc(h) => super::odbc::query_cancellable(h, stmt, stop.receiver()).await,
        // No server-side stop exists: stop waiting, and say the server may not.
        other => tokio::select! {
            r = run_one_other(other, stmt) => r,
            _ = stop.wait() => Err(QUERY_ABANDONED.into()),
        },
    }
}

/// Stream one row-returning statement into `sink`, on the engines whose
/// drivers read rows as they arrive. None: this engine or statement doesn't
/// stream, so the caller runs it the ordinary way.
async fn stream_one(
    conn: &ActiveConnection,
    stmt: &str,
    sink: &mut RowSink,
    stop: &super::stop::Stop,
) -> Option<Result<SqlResult, String>> {
    let reads = is_row_returning_sql(stmt);
    Some(match conn {
        ActiveConnection::Mysql(pool) if reads => super::mysql::stream_into(pool, stmt, sink, stop.receiver()).await,
        ActiveConnection::Sqlite(pool) if reads || super::sql_util::statement_head(stmt) == "pragma" => {
            super::sqlite::stream_into(pool, stmt, sink, stop.receiver()).await
        }
        ActiveConnection::Duckdb(h) if super::duckdb::reads(stmt) => super::duckdb::stream_into(h, stmt, sink, stop.receiver()).await,
        ActiveConnection::Mssql(h) if super::mssql::reads(stmt) => {
            // Boxed, so `drop(run)` below really ends the future and lets go of
            // what it holds (a connection, a stream); a stack pin outlived it.
            let mut run = Box::pin(super::mssql::stream_into(h, stmt, sink));
            tokio::select! {
                r = &mut run => r,
                _ = stop.wait() => {
                    super::mssql::cancel(h).await;
                    let finished = tokio::time::timeout(std::time::Duration::from_secs(5), &mut run).await;
                    if let Ok(Ok(r)) = finished {
                        return Some(Ok(r));
                    }
                    drop(run);
                    Err(match super::mssql::reset(h).await {
                        Ok(()) => QUERY_CANCELLED.to_string(),
                        Err(e) => format!("{QUERY_CANCELLED}. Reopening the connection afterwards failed: {e}"),
                    })
                }
            }
        }
        ActiveConnection::Doc(super::docdb::DocConn::Mongo(m)) if super::mongo::streams(stmt) => super::mongo::stream_into(m, stmt, sink, stop).await,
        ActiveConnection::Oracle(h) if super::oracle::reads(stmt) => super::oracle::stream_into(h, stmt, sink, stop).await,
        ActiveConnection::Clickhouse(cfg) if super::clickhouse::reads(stmt) => super::clickhouse::stream_into(cfg, stmt, sink, stop).await,
        ActiveConnection::Bigquery(h) if super::bigquery::reads(stmt) => super::bigquery::stream_into(h, stmt, sink, stop).await,
        ActiveConnection::Snowflake(h) if super::snowflake::reads(stmt) => super::snowflake::stream_into(h, stmt, sink, stop).await,
        ActiveConnection::Odbc(h) if super::odbc::reads(stmt) => super::odbc::stream_into(h, stmt, sink, stop.receiver()).await,
        _ => return None,
    })
}

/// One statement of a console run: its result, or why it failed.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementOutcome {
    #[serde(flatten)]
    pub result: SqlResult,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Where in `sql` it failed: a 1-based character position, as Postgres
    /// reports it. Other engines do not say.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_position: Option<usize>,
}

impl StatementOutcome {
    fn ok(result: SqlResult) -> Self {
        Self { result, error: None, error_position: None }
    }

    fn failed(sql: &str, query_ms: u64, error: StmtError) -> Self {
        Self {
            result: SqlResult { columns: vec![], rows: vec![], row_count: None, message: None, query_ms, sql: sql.to_string() },
            error: Some(error.message),
            error_position: error.position,
        }
    }
}

/// The SQL console's run: every statement, one after another, each committed
/// on its own, carrying on past a failure so the rest still run and show.
/// A script used to be one transaction that stopped at its first error, so
/// `SELECT … ; SELECT … WHERE` (the second unfinished) showed nothing at all.
///
/// A single Postgres statement streams through `sink` (into the result store,
/// in store mode). A script's results come back in the reply.
pub async fn execute_sql_script(
    state: Db<'_>,
    sql: String,
    query_id: Option<String>,
    sink: Option<&mut RowSink>,
) -> Result<Vec<StatementOutcome>, String> {
    let sql_str = sql.trim().to_string();
    if sql_str.is_empty() {
        return Err("Query is empty".into());
    }
    let conn = require_conn(&state)?;
    let stmts = split_sql_for(&conn, &sql_str);
    if stmts.is_empty() {
        return Err("Query is empty".into());
    }
    log::info!("console run: {} statement(s)", stmts.len());
    let tunnel = super::ssh_tunnel::RunWatch::start();
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    let cancel_key = query_id.unwrap_or_else(|| "default".to_string());
    super::connection::register_cancel(&state, &cancel_key, cancel_tx);
    let mut outcomes = match &conn {
        ActiveConnection::Postgres(pool) => run_script_pg(pool, &stmts, cancel_rx, sink).await,
        other => run_script_other(other, &stmts, cancel_rx, sink).await,
    };
    super::connection::unregister_cancel(&state, &cancel_key);
    // A script that failed because its tunnel went away: say whether it got
    // as far as the server. Any write in the script makes the result unknown.
    let writes = stmts.iter().any(|s| !is_row_returning_sql(s));
    for o in &mut outcomes {
        if let Some(e) = o.error.take() {
            o.error = Some(tunnel.explain(e, writes));
        }
    }
    Ok(outcomes)
}

async fn run_script_pg(
    pool: &sqlx::PgPool,
    stmts: &[String],
    cancel_rx: tokio::sync::oneshot::Receiver<()>,
    sink: Option<&mut RowSink>,
) -> Vec<StatementOutcome> {
    let ms = |t: std::time::Instant| t.elapsed().as_millis() as u64;
    if stmts.len() == 1 {
        let t = std::time::Instant::now();
        return vec![match execute_sql_pg_into(pool, &stmts[0], Some(cancel_rx), sink).await {
            Ok(r) => StatementOutcome::ok(r),
            Err(e) => StatementOutcome::failed(&stmts[0], ms(t), e),
        }];
    }
    // Stop has to reach whichever statement is running: the run's one cancel
    // signal is relayed to a fresh one per statement, and ends the script.
    let current: Arc<std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>> = Default::default();
    let stopped = Arc::new(AtomicBool::new(false));
    {
        let (current, stopped) = (current.clone(), stopped.clone());
        tokio::spawn(async move {
            if cancel_rx.await.is_ok() {
                stopped.store(true, Ordering::Relaxed);
                if let Some(tx) = current.lock().unwrap().take() {
                    let _ = tx.send(());
                }
            }
        });
    }
    let mut out = Vec::with_capacity(stmts.len());
    for stmt in stmts {
        if stopped.load(Ordering::Relaxed) {
            break;
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        *current.lock().unwrap() = Some(tx);
        let t = std::time::Instant::now();
        match execute_sql_pg_into(pool, stmt, Some(rx), None).await {
            Ok(r) => out.push(StatementOutcome::ok(r)),
            Err(e) => {
                let stop = e.message == QUERY_CANCELLED;
                out.push(StatementOutcome::failed(stmt, ms(t), e));
                if stop {
                    break;
                }
            }
        }
    }
    out
}

/// Other engines: same carrying-on, cancelled by dropping the run.
async fn run_script_other(
    conn: &ActiveConnection,
    stmts: &[String],
    cancel_rx: tokio::sync::oneshot::Receiver<()>,
    sink: Option<&mut RowSink>,
) -> Vec<StatementOutcome> {
    let stop = super::stop::Stop::from_rx(cancel_rx);
    // One row-returning statement on an engine with a cursor streams into the
    // sink (and the result store), as Postgres does, instead of arriving whole.
    if let (Some(sink), [stmt]) = (sink, stmts) {
        let t = std::time::Instant::now();
        if let Some(r) = stream_one(conn, stmt, sink, &stop).await {
            let ms = t.elapsed().as_millis() as u64;
            return vec![match r {
                Ok(res) => StatementOutcome::ok(res),
                Err(e) => StatementOutcome::failed(stmt, ms, e.into()),
            }];
        }
    }
    let mut out = Vec::with_capacity(stmts.len());
    for stmt in stmts {
        let t = std::time::Instant::now();
        let r = run_one_cancellable(conn, stmt, &stop).await;
        let ms = t.elapsed().as_millis() as u64;
        match r {
            Ok(res) => out.push(StatementOutcome::ok(res)),
            // Stopped: this statement says so, and nothing after it runs.
            Err(e) if stop.fired() && e.starts_with(QUERY_CANCELLED) => {
                out.push(StatementOutcome::failed(stmt, ms, e.into()));
                break;
            }
            Err(e) => out.push(StatementOutcome::failed(stmt, ms, e.into())),
        }
    }
    out
}

// ── D1 / LibSQL helpers (SQLite-over-HTTP) ────────────────────────────────────
//
// Cloudflare D1 and Turso/LibSQL are both SQLite reached over HTTP with an
// identical `query(cfg, sql, params)` entry point and byte-identical row
// browsing/mutation logic. This trait lets the helpers below be written once and
// dispatched to either backend, instead of maintaining two verbatim copies.
#[allow(async_fn_in_trait)]
trait RemoteSqlite {
    async fn run(&self, sql: &str, params: Vec<Value>) -> Result<SqlResult, String>;
}

impl RemoteSqlite for super::connection::D1Config {
    async fn run(&self, sql: &str, params: Vec<Value>) -> Result<SqlResult, String> {
        super::d1::query(self, sql, params).await
    }
}

impl RemoteSqlite for super::connection::LibSqlConfig {
    async fn run(&self, sql: &str, params: Vec<Value>) -> Result<SqlResult, String> {
        super::libsql::query(self, sql, params).await
    }
}

async fn get_table_rows_remote<C: RemoteSqlite>(
    cfg: &C,
    table: &str,
    limit: i64,
    offset: i64,
    search: Option<String>,
    search_case_sensitive: bool,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    filters: Option<Vec<RowFilter>>,
    // When false, skip the PRAGMA round-trips (each is a full HTTPS request to
    // Cloudflare/Turso) - the frontend already holds PK/FK metadata on repeat
    // fetches (pagination/sort/filter/live) and keeps its cached values.
    include_meta: bool,
    nulls_order: Option<String>,
) -> Result<TableRows, String> {
    let t0 = std::time::Instant::now();
    let tq = format!("\"{}\"", table.replace('"', "\"\""));

    // ── Phase 1: PRAGMA queries ───────────────────────────────────────────────
    // table_info is also needed on metadata-skipping fetches whenever a search
    // or filter has to be built across the column list.
    let pragma_sql = format!("PRAGMA table_info({tq})");
    let fk_sql     = format!("PRAGMA foreign_key_list({tq})");
    let has_search  = search.as_ref().is_some_and(|s| !s.is_empty());
    let has_filters = filters.as_ref().is_some_and(|f| !f.is_empty());

    let extract_col_names = |pragma: &SqlResult| -> Vec<String> {
        let name_idx = pragma.columns.iter().position(|c| c.name == "name").unwrap_or(1);
        pragma.rows.iter()
            .filter_map(|r| r.get(name_idx)?.as_str().map(|s| s.to_string()))
            .collect()
    };

    // The catalog read feeds the WHERE clause only when there is a search or a
    // filter to build. A plain first open needs nothing from it before the rows
    // query can be written, so there it runs alongside the rows instead of ahead
    // of them: one request's wait for the whole open, not two.
    let meta_first = has_search || has_filters;
    let parse_meta = |pragma: SqlResult, fk_res: SqlResult| {

        let name_idx = pragma.columns.iter().position(|c| c.name == "name").unwrap_or(1);
        let pk_idx   = pragma.columns.iter().position(|c| c.name == "pk").unwrap_or(5);

        let col_names = extract_col_names(&pragma);

        let mut pk: Vec<(i64, String)> = pragma.rows.iter().filter_map(|r| {
            let pos = r.get(pk_idx)?.as_i64().unwrap_or(0);
            if pos == 0 { return None; }
            let n = r.get(name_idx)?.as_str()?.to_string();
            Some((pos, n))
        }).collect();
        pk.sort_by_key(|(p, _)| *p);
        let primary_key: Vec<String> = pk.into_iter().map(|(_, n)| n).collect();

        let mut fk_map: std::collections::BTreeMap<i64, ForeignKeyInfo> = Default::default();
        if let (Some(id_col), Some(tbl_col), Some(from_col), Some(to_col)) = (
            fk_res.columns.iter().position(|c| c.name == "id"),
            fk_res.columns.iter().position(|c| c.name == "table"),
            fk_res.columns.iter().position(|c| c.name == "from"),
            fk_res.columns.iter().position(|c| c.name == "to"),
        ) {
            for r in &fk_res.rows {
                let id = r.get(id_col).and_then(|v| v.as_i64()).unwrap_or(0);
                let ref_tbl = r.get(tbl_col).and_then(|v| v.as_str()).unwrap_or("").to_string();
                let from = r.get(from_col).and_then(|v| v.as_str()).unwrap_or("").to_string();
                let to = r.get(to_col).and_then(|v| v.as_str()).unwrap_or("").to_string();
                let e = fk_map.entry(id).or_insert(ForeignKeyInfo {
                    columns: vec![], referenced_schema: "main".to_string(),
                    referenced_table: ref_tbl, referenced_columns: vec![],
                });
                e.columns.push(from);
                e.referenced_columns.push(to);
            }
        }
        (col_names, primary_key, fk_map.into_values().collect::<Vec<ForeignKeyInfo>>())
    };
    let (col_names, mut primary_key, mut foreign_keys) = if include_meta && meta_first {
        // Both are independent so we fire them at the same time. The shared HTTP
        // client reuses the pooled TLS connection for the second request.
        let (pragma_res, fk_res) = tokio::join!(
            cfg.run(&pragma_sql, vec![]),
            cfg.run(&fk_sql, vec![]),
        );
        parse_meta(pragma_res?, fk_res?)
    } else if meta_first {
        let pragma = cfg.run(&pragma_sql, vec![]).await?;
        (extract_col_names(&pragma), Vec::new(), Vec::new())
    } else {
        (Vec::new(), Vec::new(), Vec::new())
    };

    // ── WHERE / ORDER build ───────────────────────────────────────────────────
    // Each entry: (conjunct - None for first, Some("AND"/"OR") for rest, condition SQL)
    let mut cond_parts: Vec<(Option<&'static str>, String)> = vec![];
    let mut params: Vec<Value> = vec![];

    if let Some(ref s) = search {
        if !s.is_empty() && !col_names.is_empty() {
            // Case-insensitive folds both operands with LOWER(); case-sensitive
            // compares the raw text. instr() has no LIKE pattern-length cap.
            let parts: Vec<String> = col_names.iter()
                .map(|c| {
                    let qc = c.replace('"', "\"\"");
                    if search_case_sensitive {
                        format!("instr(CAST(\"{qc}\" AS TEXT), ?) > 0")
                    } else {
                        format!("instr(LOWER(CAST(\"{qc}\" AS TEXT)), LOWER(?)) > 0")
                    }
                })
                .collect();
            cond_parts.push((None, format!("({})", parts.join(" OR "))));
            for _ in &col_names { params.push(Value::String(s.clone())); }
        }
    }
    if let Some(ref fs) = filters {
        for f in fs {
            let conj: Option<&'static str> = if cond_parts.is_empty() { None }
                else if f.conjunct.as_deref().is_some_and(|s| s.eq_ignore_ascii_case("or")) { Some("OR") }
                else { Some("AND") };

            if f.op == super::sql_util::RAW_SQL_FILTER_OP {
                let raw = f.value.as_deref().unwrap_or("");
                if let Some(expr) = super::sql_util::raw_where_expr(raw, super::sql_util::RawFilterDialect::Sqlite)? {
                    cond_parts.push((conj, expr));
                }
                continue;
            }

            if f.column == "__any__" {
                if let Some(ref v) = f.value {
                    let v = v.trim();
                    if !v.is_empty() && !col_names.is_empty() {
                        let (parts, extra) = super::sqlite::build_any_column_d1(&col_names, &f.op, v);
                        if !parts.is_empty() {
                            cond_parts.push((conj, format!("({})", parts.join(" OR "))));
                            params.extend(extra);
                        }
                    }
                }
                continue;
            }

            let qcol = format!("\"{}\"", f.column.replace('"', "\"\""));
            match f.op.as_str() {
                "is_null"     => cond_parts.push((conj, format!("{qcol} IS NULL"))),
                "is_not_null" => cond_parts.push((conj, format!("{qcol} IS NOT NULL"))),
                _ => if let Some(ref v) = f.value {
                    let (cond, bp) = super::sqlite::build_d1_filter(&qcol, &f.op, v);
                    cond_parts.push((conj, cond));
                    params.extend(bp);
                },
            }
        }
    }
    let where_clause = if cond_parts.is_empty() { String::new() } else {
        let mut out = String::from("WHERE ");
        for (i, (conj, cond)) in cond_parts.into_iter().enumerate() {
            if i > 0 { out.push(' '); out.push_str(conj.unwrap_or("AND")); out.push(' '); }
            out.push_str(&cond);
        }
        out
    };

    let order_clause = if let Some(col) = sort_column {
        let dir = match sort_direction.as_deref() { Some("desc") => "DESC", _ => "ASC" };
        // D1/libSQL are SQLite, so explicit null placement is honored here too.
        let nulls = match nulls_order.as_deref() {
            Some("first") => "NULLS FIRST",
            _ => "NULLS LAST",
        };
        format!("ORDER BY \"{}\" {dir} {nulls}", col.replace('"', "\"\""))
    } else { String::new() };

    // ── Phase 2: COUNT + rows - run concurrently ─────────────────────────────
    let count_sql = format!("SELECT COUNT(*) FROM {tq} {where_clause}");
    let rows_sql  = format!("SELECT * FROM {tq} {where_clause} {order_clause} LIMIT ? OFFSET ?");
    let mut row_params = params.clone();
    row_params.push(Value::Number(limit.into()));
    row_params.push(Value::Number(offset.into()));

    let late_meta = include_meta && !meta_first;
    let (count_res, rows_res, meta_res) = tokio::join!(
        cfg.run(&count_sql, params),
        cfg.run(&rows_sql, row_params),
        async {
            if !late_meta { return None; }
            Some(tokio::join!(cfg.run(&pragma_sql, vec![]), cfg.run(&fk_sql, vec![])))
        },
    );
    let count_res = count_res?;
    let rows_res  = rows_res?;
    if let Some((pragma_res, fk_res)) = meta_res {
        let (_, pk, fks) = parse_meta(pragma_res?, fk_res?);
        primary_key = pk;
        foreign_keys = fks;
    }

    let total = count_res.rows.first().and_then(|r| r.first()).and_then(|v| v.as_i64()).unwrap_or(0);

    Ok(TableRows {
        columns: rows_res.columns,
        rows: rows_res.rows,
        total,
        query_ms: t0.elapsed().as_millis() as u64,
        primary_key,
        foreign_keys,
        sql: format!("{rows_sql}\n{count_sql}"),
        // Remote SQLite (D1 / libSQL) ships whole values.
        preview_columns: Vec::new(),
    })
}

async fn update_table_cell_remote<C: RemoteSqlite>(
    cfg: &C,
    table: &str,
    primary_key: HashMap<String, Value>,
    column: &str,
    value: &Value,
) -> Result<(), String> {
    let pragma = cfg.run(&format!("PRAGMA table_info(\"{}\")", table.replace('"', "\"\"")), vec![]).await?;
    let name_idx = pragma.columns.iter().position(|c| c.name == "name").unwrap_or(1);
    let pk_idx   = pragma.columns.iter().position(|c| c.name == "pk").unwrap_or(5);
    let mut pk: Vec<(i64, String)> = pragma.rows.iter().filter_map(|r| {
        let pos = r.get(pk_idx)?.as_i64().unwrap_or(0);
        if pos == 0 { return None; }
        Some((pos, r.get(name_idx)?.as_str()?.to_string()))
    }).collect();
    pk.sort_by_key(|(p, _)| *p);
    if pk.is_empty() { return Err("Cannot update row: table has no primary key".into()); }

    let tq = format!("\"{}\"", table.replace('"', "\"\""));
    let set_col = format!("\"{}\"", column.replace('"', "\"\""));
    let where_parts: Vec<String> = pk.iter().map(|(_, c)| format!("\"{}\" = ?", c.replace('"', "\"\""))).collect();
    let sql = format!("UPDATE {tq} SET {set_col} = ? WHERE {}", where_parts.join(" AND "));

    let mut params = vec![value.clone()];
    for (_, col) in &pk {
        params.push(primary_key.get(col).cloned().unwrap_or(Value::Null));
    }
    cfg.run(&sql, params).await?;
    Ok(())
}

async fn insert_table_row_remote<C: RemoteSqlite>(
    cfg: &C,
    table: &str,
    values: HashMap<String, Value>,
) -> Result<Vec<Value>, String> {
    let tq = format!("\"{}\"", table.replace('"', "\"\""));
    let pragma = cfg.run(&format!("PRAGMA table_info({tq})"), vec![]).await?;
    let name_idx = pragma.columns.iter().position(|c| c.name == "name").unwrap_or(1);
    let type_idx = pragma.columns.iter().position(|c| c.name == "type").unwrap_or(2);
    let notnull_idx = pragma.columns.iter().position(|c| c.name == "notnull").unwrap_or(3);
    let dflt_idx = pragma.columns.iter().position(|c| c.name == "dflt_value").unwrap_or(4);
    let pk_idx = pragma.columns.iter().position(|c| c.name == "pk").unwrap_or(5);

    let mut column_order: Vec<String> = Vec::new();
    let mut optional: HashMap<String, bool> = HashMap::new();

    for r in &pragma.rows {
        let name = r
            .get(name_idx)
            .and_then(|v| v.as_str())
            .ok_or("Invalid PRAGMA row")?
            .to_string();
        let col_type = r
            .get(type_idx)
            .and_then(|v| v.as_str())
            .unwrap_or("text");
        let notnull = r.get(notnull_idx).and_then(|v| v.as_i64()).unwrap_or(0) != 0;
        let dflt = r.get(dflt_idx).and_then(|v| v.as_str());
        let pk = r.get(pk_idx).and_then(|v| v.as_i64()).unwrap_or(0);
        let opt = super::sqlite::sqlite_column_optional_when_omitted(notnull, dflt, pk, col_type);
        column_order.push(name.clone());
        optional.insert(name, opt);
    }

    for col in values.keys() {
        if !optional.contains_key(col) {
            return Err(format!("Unknown column: {col}"));
        }
    }

    for (name, &opt) in &optional {
        if !opt && !values.contains_key(name) {
            return Err(format!(
                "Column \"{name}\" is required (NOT NULL, no default)"
            ));
        }
    }

    let mut col_names: Vec<String> = values.keys().cloned().collect();
    col_names.sort();

    let cols: Vec<String> = col_names
        .iter()
        .map(|c| format!("\"{}\"", c.replace('"', "\"\"")))
        .collect();
    let placeholders: Vec<String> = (0..col_names.len()).map(|_| "?".to_string()).collect();
    let sql = format!(
        "INSERT INTO {tq} ({}) VALUES ({}) RETURNING *",
        cols.join(", "),
        placeholders.join(", ")
    );

    let params: Vec<Value> = col_names
        .iter()
        .map(|c| values.get(c).cloned().unwrap_or(Value::Null))
        .collect();
    let res = cfg.run(&sql, params).await?;
    let row = res
        .rows
        .first()
        .ok_or_else(|| "Insert succeeded but RETURNING returned no row".to_string())?;

    Ok(column_order
        .iter()
        .map(|name| {
            let idx = res
                .columns
                .iter()
                .position(|c| c.name == *name)
                .unwrap_or(0);
            row.get(idx).cloned().unwrap_or(Value::Null)
        })
        .collect())
}

async fn delete_table_rows_remote<C: RemoteSqlite>(
    cfg: &C,
    table: &str,
    primary_keys: Vec<HashMap<String, Value>>,
) -> Result<u64, String> {
    if primary_keys.is_empty() { return Ok(0); }

    let pragma = cfg.run(&format!("PRAGMA table_info(\"{}\")", table.replace('"', "\"\"")), vec![]).await?;
    let name_idx = pragma.columns.iter().position(|c| c.name == "name").unwrap_or(1);
    let pk_idx   = pragma.columns.iter().position(|c| c.name == "pk").unwrap_or(5);
    let mut pk: Vec<(i64, String)> = pragma.rows.iter().filter_map(|r| {
        let pos = r.get(pk_idx)?.as_i64().unwrap_or(0);
        if pos == 0 { return None; }
        Some((pos, r.get(name_idx)?.as_str()?.to_string()))
    }).collect();
    pk.sort_by_key(|(p, _)| *p);
    if pk.is_empty() { return Err("Cannot delete rows: table has no primary key".into()); }

    let tq = format!("\"{}\"", table.replace('"', "\"\""));

    // Single-column PK: batch into `IN (…)` chunks - each request here is a full
    // HTTPS round-trip to Cloudflare/Turso, so deleting N selected rows must not
    // cost N requests. Composite PKs keep the per-row loop.
    if pk.len() == 1 {
        let col = &pk[0].1;
        let qcol = format!("\"{}\"", col.replace('"', "\"\""));
        let mut total = 0u64;
        for chunk in primary_keys.chunks(100) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!("DELETE FROM {tq} WHERE {qcol} IN ({placeholders})");
            let params: Vec<Value> = chunk.iter().map(|m| m.get(col).cloned().unwrap_or(Value::Null)).collect();
            let res = cfg.run(&sql, params).await?;
            total += res.row_count.unwrap_or(0).max(0) as u64;
        }
        return Ok(total);
    }

    let where_parts: Vec<String> = pk.iter().map(|(_, c)| format!("\"{}\" = ?", c.replace('"', "\"\""))).collect();
    let sql = format!("DELETE FROM {tq} WHERE {}", where_parts.join(" AND "));

    let mut total = 0u64;
    for pk_map in primary_keys {
        let params: Vec<Value> = pk.iter().map(|(_, c)| pk_map.get(c).cloned().unwrap_or(Value::Null)).collect();
        let res = cfg.run(&sql, params).await?;
        total += res.row_count.unwrap_or(0).max(0) as u64;
    }
    Ok(total)
}


// ── Column Stats ─────────────────────────────────────────────────────────────

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnStats {
    pub column: String,
    pub count: i64,
    pub null_count: i64,
    pub distinct_count: Option<i64>,
    pub min: Option<Value>,
    pub max: Option<Value>,
    pub avg: Option<f64>,
}

/// One cell's full value, fetched on demand.
///
/// `bytes` is what the column actually holds; `text` is what fits under the
/// caller's ceiling. A browse page never carries a value this size - wide
/// columns arrive as a preview (see `wide_columns`) - so this is the one path
/// that can produce the whole thing, and it only runs when someone asks for it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CellValueResult {
    pub text: String,
    pub bytes: i64,
    /// The value was longer than the ceiling and `text` stops early.
    pub truncated: bool,
}

/// Hard ceiling on a single fetched value, whatever the caller asks for. Past
/// this, a webview is not the right place to read it.
const CELL_FETCH_HARD_MAX: i64 = 64 * 1024 * 1024;
/// What the dock asks for when it does not say.
///
/// Generous on purpose. The stored size is not the size of the text: a jsonb
/// holding a file as an array of byte integers is about 2.2x larger as text than
/// on disk, so a row that `pg_column_size` calls 8.4MB arrives as 18.1MB of
/// JSON. A 4MB default cut that at exactly 4,194,304 characters and the pane
/// reported the result as invalid JSON, which is true and useless.
const CELL_FETCH_DEFAULT_MAX: i64 = 32 * 1024 * 1024;

pub async fn fetch_cell_value(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_key: HashMap<String, Value>,
    column: String,
    max_bytes: Option<i64>,
) -> Result<CellValueResult, String> {
    match require_conn(&state)? {
        ActiveConnection::Postgres(_) => {}
        _ => {
            return Err(
                "Loading a capped value is only available on PostgreSQL so far. Read it with a SQL query instead."
                    .into(),
            )
        }
    }
    let pool = require_pool(&state)?;
    validate_ident(&schema)?;
    validate_ident(&table)?;
    validate_ident(&column)?;

    if primary_key.is_empty() {
        return Err("Cannot load this value: the table has no primary key to address the row by".into());
    }
    let pk_columns = fetch_primary_key(&pool, &schema, &table).await?;
    if pk_columns.is_empty() {
        return Err("Cannot load this value: the table has no primary key to address the row by".into());
    }

    // Types for the primary-key columns, so each one binds as itself rather than
    // as text - a `uuid = $1::text` predicate cannot use the primary key index,
    // which on a large table turns a point lookup into a sequential scan.
    let meta_rows = sqlx::query(
        r#"
        SELECT
            a.attname::text,
            CASE WHEN t.typtype IN ('e','c','d') THEN 'USER-DEFINED' ELSE t.typname::text END,
            tn.nspname::text,
            t.typname::text
        FROM pg_catalog.pg_attribute a
        JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
        JOIN pg_catalog.pg_namespace tn ON tn.oid = t.typnamespace
        WHERE n.nspname = $1 AND c.relname = $2
          AND a.attnum > 0 AND NOT a.attisdropped
        "#,
    )
    .bind(&schema)
    .bind(&table)
    .fetch_all(&pool)
    .await
    .map_err(|e| format!("Failed to load column metadata: {e}"))?;

    let mut column_meta: HashMap<String, PgColumnMeta> = HashMap::new();
    for row in &meta_rows {
        if let Ok(name) = row.try_get::<String, _>(0) {
            column_meta.insert(
                name,
                PgColumnMeta {
                    data_type: row.try_get(1).unwrap_or_default(),
                    udt_schema: row.try_get(2).ok(),
                    udt_name: row.try_get(3).ok(),
                },
            );
        }
    }
    if !column_meta.contains_key(&column) {
        return Err(format!("Unknown column: {column}"));
    }

    let ceiling = max_bytes
        .unwrap_or(CELL_FETCH_DEFAULT_MAX)
        .clamp(1024, CELL_FETCH_HARD_MAX);

    let mut where_parts = Vec::new();
    for (i, pk_col) in pk_columns.iter().enumerate() {
        validate_ident(pk_col)?;
        where_parts.push(format!(r#""{pk_col}" = ${}"#, i + 2));
    }
    // `octet_length(col::text)`, not `pg_column_size`: the caller is about to
    // render text, and the compressed on-disk size of a jsonb says little about
    // how long that text is. Truncation is decided here too, in the same units
    // `left` cuts in, rather than inferred from the string that comes back.
    let sql = format!(
        r#"SELECT octet_length("{column}"::text)::bigint, left("{column}"::text, $1), length("{column}"::text) > $1 FROM "{schema}"."{table}" WHERE {} LIMIT 1"#,
        where_parts.join(" AND ")
    );

    let mut q = sqlx::query(&sql).bind(ceiling as i32);
    for pk_col in &pk_columns {
        let pk_val = primary_key
            .get(pk_col)
            .ok_or_else(|| format!("Missing primary key column: {pk_col}"))?;
        let pk_meta = column_meta
            .get(pk_col)
            .ok_or_else(|| format!("Missing primary key metadata: {pk_col}"))?;
        q = bind_typed_value(q, &pk_meta.data_type, pk_val)?;
    }

    let row = q
        .fetch_optional(&pool)
        .await
        .map_err(|e| format!("Failed to load the value: {e}"))?
        .ok_or_else(|| "That row is no longer in the table".to_string())?;

    let bytes: i64 = row.try_get(0).unwrap_or(0);
    let text: String = row.try_get::<Option<String>, _>(1).ok().flatten().unwrap_or_default();
    let truncated: bool = row.try_get::<Option<bool>, _>(2).ok().flatten().unwrap_or(false);

    Ok(CellValueResult { text, bytes, truncated })
}

pub async fn get_column_stats(
    state: Db<'_>,
    schema: String,
    table: String,
    column: String,
) -> Result<ColumnStats, String> {
    validate_ident(&schema).map_err(|e| e.to_string())?;
    validate_ident(&table).map_err(|e| e.to_string())?;
    validate_ident(&column).map_err(|e| e.to_string())?;

    // Non-PostgreSQL engines (SQLite, MySQL, D1, LibSQL, ClickHouse, DuckDB,
    // MSSQL): compute stats with a dialect-agnostic aggregate routed through
    // execute_sql, which decodes result rows for every driver. The tuned
    // PostgreSQL path below (array handling, ::numeric AVG) stays unchanged.
    if !matches!(require_conn(&state)?, ActiveConnection::Postgres(_)) {
        return column_stats_generic(state, schema, table, column).await;
    }

    let pool = require_pool(&state)?;

    let tq  = format!("\"{}\".\"{}\"", schema.replace('"', "\"\""), table.replace('"', "\"\""));
    let col = format!("\"{}\"", column.replace('"', "\"\""));

    let type_row = sqlx::query(
        "SELECT data_type FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = $2 AND column_name = $3 LIMIT 1"
    )
    .bind(&schema)
    .bind(&table)
    .bind(&column)
    .fetch_optional(&pool)
    .await
    .map_err(|e| e.to_string())?;

    let data_type: String = type_row
        .as_ref()
        .and_then(|r| r.try_get::<String, _>(0).ok())
        .unwrap_or_default()
        .to_lowercase();

    let is_array = data_type == "array";
    let is_numeric = !is_array && ["int","numeric","decimal","real","double","float","money","serial"]
        .iter().any(|t| data_type.contains(t));

    // For array columns skip min/max/distinct/avg - PostgreSQL would return
    // array-literal strings like "{val1,val2}" which are meaningless here.
    if is_array {
        let count_sql = format!("SELECT COUNT(*) AS total, COUNT(*) - COUNT({col}) AS null_count FROM {tq}");
        let row = sqlx::query(&count_sql)
            .fetch_one(&pool)
            .await
            .map_err(|e| e.to_string())?;
        let count: i64      = row.try_get("total").unwrap_or(0);
        let null_count: i64 = row.try_get("null_count").unwrap_or(0);
        return Ok(ColumnStats { column, count, null_count, distinct_count: None, min: None, max: None, avg: None });
    }

    let avg_expr = if is_numeric {
        format!("AVG({col}::numeric)")
    } else {
        "NULL::double precision".to_string()
    };

    let sql = format!(
        "SELECT COUNT(*) AS total,
                COUNT(*) - COUNT({col}) AS null_count,
                COUNT(DISTINCT {col}) AS distinct_count,
                MIN({col}::text) AS min_val,
                MAX({col}::text) AS max_val,
                {avg_expr} AS avg_val
         FROM {tq}"
    );

    let row = sqlx::query(&sql)
        .fetch_one(&pool)
        .await
        .map_err(|e| e.to_string())?;

    let count: i64      = row.try_get("total").unwrap_or(0);
    let null_count: i64 = row.try_get("null_count").unwrap_or(0);
    let distinct_count: Option<i64> = row.try_get("distinct_count").ok();
    let avg: Option<f64> = row.try_get::<Option<f64>, _>("avg_val").unwrap_or(None);
    let min: Option<Value> = row.try_get::<Option<String>, _>("min_val").ok().flatten().map(Value::String);
    let max: Option<Value> = row.try_get::<Option<String>, _>("max_val").ok().flatten().map(Value::String);

    Ok(ColumnStats { column, count, null_count, distinct_count, min, max, avg })
}

/// Cross-dialect column statistics for every non-PostgreSQL engine. Builds a
/// dialect-quoted aggregate and routes it through `execute_sql`, which already
/// decodes result rows for each driver (sqlx engines + the HTTP engines like D1,
/// LibSQL and ClickHouse). Falls back to a plain count when the engine rejects
/// MIN/MAX/DISTINCT on the column type (e.g. JSON/BLOB), so the panel still shows
/// total + null counts instead of erroring.
async fn column_stats_generic(
    state: Db<'_>,
    schema: String,
    table: String,
    column: String,
) -> Result<ColumnStats, String> {
    use super::sql_util::{quote_backtick, quote_bracket, quote_double};

    let conn = require_conn(&state)?;
    let (tref, col) = match &conn {
        // MySQL treats the schema as the database; ClickHouse likewise. Both
        // quote with backticks.
        ActiveConnection::Mysql(_) | ActiveConnection::Clickhouse(_) => {
            let t = if schema.is_empty() {
                quote_backtick(&table)
            } else {
                format!("{}.{}", quote_backtick(&schema), quote_backtick(&table))
            };
            (t, quote_backtick(&column))
        }
        ActiveConnection::Mssql(_) => {
            let t = if schema.is_empty() {
                quote_bracket(&table)
            } else {
                format!("{}.{}", quote_bracket(&schema), quote_bracket(&table))
            };
            (t, quote_bracket(&column))
        }
        ActiveConnection::Oracle(_) => {
            let t = if schema.is_empty() {
                quote_double(&table)
            } else {
                format!("{}.{}", quote_double(&schema), quote_double(&table))
            };
            (t, quote_double(&column))
        }
        // SQLite, D1, LibSQL, DuckDB - double-quoted, single-namespace (no
        // PostgreSQL-style schema qualifier).
        _ => (quote_double(&table), quote_double(&column)),
    };

    let full = format!(
        "SELECT COUNT(*) AS total, COUNT({col}) AS non_null, \
         COUNT(DISTINCT {col}) AS distinct_count, MIN({col}) AS min_val, MAX({col}) AS max_val \
         FROM {tref}"
    );
    let res = match dispatch_stats_sql(&conn, &full).await {
        Ok(r) => r,
        Err(_) => {
            let basic = format!("SELECT COUNT(*) AS total, COUNT({col}) AS non_null FROM {tref}");
            dispatch_stats_sql(&conn, &basic).await?
        }
    };

    let row = res.rows.into_iter().next().unwrap_or_default();
    let as_i64 = |v: Option<&Value>| -> i64 {
        match v {
            Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0),
            Some(Value::String(s)) => s.parse().unwrap_or(0),
            _ => 0,
        }
    };
    let total = as_i64(row.get(0));
    let non_null = as_i64(row.get(1));
    let distinct_count = row.get(2).filter(|v| !v.is_null()).map(|v| as_i64(Some(v)));
    let min = row.get(3).filter(|v| !v.is_null()).cloned();
    let max = row.get(4).filter(|v| !v.is_null()).cloned();

    Ok(ColumnStats {
        column,
        count: total,
        null_count: total - non_null,
        distinct_count,
        min,
        max,
        avg: None,
    })
}

/// Run a bounded read-only aggregate against a borrowed active connection (any
/// engine). Mirrors `execute_sql`'s per-driver dispatch minus the cancellation
/// plumbing - used by `column_stats_generic`, which needs to borrow the
/// connection (so it can retry with a fallback query) rather than move `State`.
async fn dispatch_stats_sql(conn: &ActiveConnection, sql: &str) -> Result<SqlResult, String> {
    match conn {
        ActiveConnection::Postgres(pool) => execute_sql_pg(pool, sql, None).await,
        ActiveConnection::Mysql(pool) => super::mysql::execute_sql(pool, sql, None).await,
        ActiveConnection::Sqlite(pool) => super::sqlite::execute_sql(pool, sql).await,
        ActiveConnection::D1(cfg) => super::d1::query(cfg, sql, vec![]).await,
        ActiveConnection::LibSql(cfg) => super::libsql::query(cfg, sql, vec![]).await,
        ActiveConnection::Clickhouse(cfg) => super::clickhouse::query(cfg, sql).await,
        ActiveConnection::Posthog(cfg) => super::posthog::query(cfg, sql).await,
        ActiveConnection::Spanner(h) => super::spanner::query(h, sql).await,
        ActiveConnection::Bigquery(h) => super::bigquery::query(h, sql).await,
        ActiveConnection::Snowflake(h) => super::snowflake::query(h, sql).await,
        ActiveConnection::Odbc(h) => super::odbc::query(h, sql).await,
        ActiveConnection::Redis(_) => Err("Column statistics are not supported on Redis".into()),
        ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) => Err("Column statistics are not supported on DynamoDB".into()),
        ActiveConnection::Duckdb(h) => super::duckdb::execute_sql(h, sql).await,
        ActiveConnection::Mssql(h) => super::mssql::execute_sql(h, sql).await,
        ActiveConnection::Oracle(h) => super::oracle::execute_sql(h, sql).await,
    }
}

/// Lightweight connection health check - runs `SELECT 1` against the active
/// connection and returns `"verified"`, `"skipped"` (pool busy), or
/// `"unsupported"` (stateless HTTP engines with no persistent TCP pool to
/// sweep). Distinguishing these ensures skipped/unsupported checks never
/// falsely claim a lost connection has recovered.
pub async fn ping_connection(state: Db<'_>) -> Result<String, String> {
    let conn = require_conn(&state)?;
    match conn {
        // Remote pools: touch every idle connection, not just one (see keepalive_idle).
        ActiveConnection::Postgres(pool) => super::connection::keepalive_idle(&pool).await.map(str::to_string),
        ActiveConnection::Sqlite(pool) => {
            sqlx::query("SELECT 1").execute(&pool).await.map(|_| "verified".to_string()).map_err(|e| e.to_string())
        }
        ActiveConnection::Mysql(pool) => super::connection::keepalive_idle(&pool).await.map(str::to_string),
        // HTTP-based / stateless: no persistent TCP connection to validate
        ActiveConnection::D1(_) | ActiveConnection::LibSql(_) | ActiveConnection::Clickhouse(_) | ActiveConnection::Redis(_) | ActiveConnection::Posthog(_) | ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) | ActiveConnection::Spanner(_) | ActiveConnection::Bigquery(_) | ActiveConnection::Snowflake(_) | ActiveConnection::Odbc(_) => Ok("unsupported".to_string()),
        ActiveConnection::Duckdb(h) => super::duckdb::execute_sql(&h, "SELECT 1").await.map(|_| "verified".to_string()),
        ActiveConnection::Mssql(h) => super::mssql::execute_sql(&h, "SELECT 1").await.map(|_| "verified".to_string()),
        ActiveConnection::Oracle(h) => super::oracle::ping(&h).await.map(|_| "verified".to_string()),
    }
}

/// What a write says it did. "1 row affected" / "1,000 rows affected"; for a
/// schema statement that reports no rows (DuckDB's CREATE TABLE AS among
/// them), "Done", since "0 row(s) affected" read as if nothing happened.
pub(crate) fn affected_message(sql: &str, n: i64) -> String {
    let first = sql.trim_start().split(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("").to_ascii_uppercase();
    const SCHEMA: [&str; 16] = ["CREATE", "ALTER", "DROP", "TRUNCATE", "COMMENT", "GRANT", "REVOKE", "RENAME", "ATTACH", "DETACH", "VACUUM", "ANALYZE", "PRAGMA", "SET", "USE", "REINDEX"];
    if n == 0 && SCHEMA.contains(&first.as_str()) {
        return "Done".into();
    }
    let digits = n.unsigned_abs().to_string();
    let mut grouped = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    format!("{grouped} {} affected", if n == 1 { "row" } else { "rows" })
}

#[cfg(test)]
mod pg_empty_result_tests {
    /// Against Postgres (STROKE_TEST_POSTGIS): a SELECT that matches nothing
    /// still names its columns, on the one-statement and the script path.
    #[tokio::test]
    async fn live_empty_select_keeps_its_columns() {
        let Ok(url) = std::env::var("STROKE_TEST_POSTGIS") else { return };
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        let one = super::execute_sql_pg(&pool, "SELECT 1::int AS n, 'x'::text AS label WHERE false", None).await.unwrap();
        assert!(one.rows.is_empty());
        let names: Vec<_> = one.columns.iter().map(|c| (c.name.as_str(), c.data_type.as_str())).collect();
        assert_eq!(names, [("n", "int4"), ("label", "text")]);
        let multi = super::execute_sql_multi_pg(&pool, &["SELECT 1".into(), "SELECT 2::int8 AS big WHERE false".into()], None).await.unwrap();
        assert_eq!(multi[1].columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["big"]);
    }
}

#[cfg(test)]
mod pg_type_label_tests {
    #[test]
    fn labels_carry_no_placeholder_length() {
        assert_eq!(super::pg_type_label("VARCHAR"), "varchar");
        assert_eq!(super::pg_type_label("BPCHAR"), "bpchar");
        assert_eq!(super::pg_type_label("INT4"), "int4");
    }
}

#[cfg(test)]
mod ensure_column_tests {
    use super::ensure_column;

    #[test]
    fn says_when_the_table_is_gone() {
        let cols = vec!["id".to_string(), "name".to_string()];
        assert!(ensure_column("id", &cols).is_ok());
        assert_eq!(ensure_column("nope", &cols).unwrap_err(), "Unknown column: nope");
        assert!(ensure_column("id", &[]).unwrap_err().contains("no longer exists"));
    }
}

#[cfg(test)]
mod affected_message_tests {
    #[test]
    fn says_what_a_write_did() {
        assert_eq!(super::affected_message("UPDATE t SET a = 1", 1), "1 row affected");
        assert_eq!(super::affected_message("delete from t", 1234567), "1,234,567 rows affected");
        assert_eq!(super::affected_message("  create table x as select 1", 0), "Done");
        assert_eq!(super::affected_message("INSERT INTO t SELECT 1 WHERE false", 0), "0 rows affected");
    }
}

#[cfg(test)]
mod split_sql_tests {
    use super::split_sql_statements;

    #[test]
    fn splits_on_semicolons() {
        let s = split_sql_statements("select 1; select 2;");
        assert_eq!(s, vec!["select 1;", "select 2;"]);
    }

    #[test]
    fn ignores_semicolons_in_strings_and_comments() {
        let s = split_sql_statements(
            "select 'a;b', \"c;d\" -- not; here\nfrom t; /* nor; here */ select `e;f`;",
        );
        assert_eq!(s.len(), 2);
        assert!(s[0].starts_with("select 'a;b'"));
    }

    #[test]
    fn ignores_semicolons_in_dollar_quotes() {
        let s = split_sql_statements(
            "create function f() returns void as $body$ begin; end; $body$ language plpgsql; select 1;",
        );
        assert_eq!(s.len(), 2);
        assert!(s[1].starts_with("select 1"));
    }

    #[test]
    fn handles_escaped_quotes() {
        let s = split_sql_statements("select 'it''s; fine'; select 'a\\'; b';");
        assert_eq!(s.len(), 2);
    }

    #[test]
    fn drops_comment_only_fragments_and_empty_input() {
        assert_eq!(split_sql_statements("select 1; -- trailing").len(), 1);
        assert_eq!(split_sql_statements("  ;; -- nothing\n").len(), 0);
        assert_eq!(split_sql_statements("").len(), 0);
    }

    #[test]
    fn statement_without_trailing_semicolon() {
        let s = split_sql_statements("select 1;\nselect 2");
        assert_eq!(s, vec!["select 1;", "select 2"]);
    }

    #[test]
    fn keeps_a_routine_or_trigger_body_whole() {
        // SQLite: a trigger body is always BEGIN ... END with statements inside.
        let s = split_sql_statements(
            "CREATE TRIGGER t AFTER INSERT ON a BEGIN UPDATE b SET n = n + 1; INSERT INTO c VALUES (1); END; select 1;",
        );
        assert_eq!(s.len(), 2, "{s:?}");
        assert!(s[0].ends_with("END;"));
        assert_eq!(s[1], "select 1;");
        // MySQL: nested blocks, IF / LOOP / CASE statements and a CASE expression.
        let body = "CREATE DEFINER=`root`@`%` PROCEDURE p(IN x INT)\nBEGIN\n  DECLARE i INT DEFAULT 0;\n  \
                    IF x > 0 THEN SET i = 1; END IF;\n  l: LOOP SET i = i + 1; IF i > 3 THEN LEAVE l; END IF; END LOOP l;\n  \
                    CASE x WHEN 1 THEN SELECT 1; ELSE SELECT 2; END CASE;\n  SELECT CASE WHEN i > 2 THEN 'a' ELSE 'b' END;\n  \
                    BEGIN SELECT i; END;\nEND;";
        let s = split_sql_statements(&format!("{body}\nCALL p(1);"));
        assert_eq!(s.len(), 2, "{s:?}");
        assert_eq!(s[1], "CALL p(1);");
        // T-SQL: BEGIN TRAN inside the body opens no block.
        let s = split_sql_statements(
            "CREATE OR ALTER PROCEDURE dbo.p AS BEGIN BEGIN TRAN; UPDATE t SET a = 1; COMMIT; END; SELECT 1;",
        );
        assert_eq!(s.len(), 2, "{s:?}");
    }

    #[test]
    fn begin_end_outside_a_body_still_splits() {
        // A transaction and CASE in an ordinary query are not bodies.
        let s = split_sql_statements("BEGIN; UPDATE t SET a = CASE WHEN b THEN 1 ELSE 2 END; COMMIT;");
        assert_eq!(s, vec!["BEGIN;", "UPDATE t SET a = CASE WHEN b THEN 1 ELSE 2 END;", "COMMIT;"]);
        let s = split_sql_statements("CREATE TABLE event (id int, kind text); CREATE TABLE b (x int);");
        assert_eq!(s.len(), 2);
        // A Postgres body in dollar quotes is already one piece.
        let s = split_sql_statements("CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$; SELECT f();");
        assert_eq!(s.len(), 2, "{s:?}");
    }
}

/// What a console run costs in round trips. Point STROKE_PG_URL at a database
/// behind a fixed added latency and time / RTT is the count. Run with
/// `STROKE_PG_URL=postgres://… cargo test --lib console_run_live -- --ignored --nocapture --test-threads=1`.
#[cfg(test)]
mod console_run_live {
    use super::*;
    use sqlx::postgres::PgPoolOptions;

    async fn pool(size: u32) -> sqlx::PgPool {
        let url = std::env::var("STROKE_PG_URL").expect("STROKE_PG_URL");
        PgPoolOptions::new().max_connections(size).test_before_acquire(false).connect(&url).await.unwrap()
    }

    #[tokio::test]
    #[ignore]
    async fn time_console_runs() {
        // One connection, so every run lands on the same one and its statement
        // cache: the first run is a fresh connection, the second a repeat.
        let pool = pool(1).await;
        for sql in ["SELECT 1 AS fresh", "SELECT 1 AS fresh", "SELECT 2 AS other"] {
            let (_stop, rx) = tokio::sync::oneshot::channel::<()>();
            let t = std::time::Instant::now();
            execute_sql_pg(&pool, sql, Some(rx)).await.unwrap();
            println!("{sql}: {}ms", t.elapsed().as_millis());
        }
    }

    #[tokio::test]
    #[ignore]
    async fn a_large_result_streams_in_contiguous_chunks() {
        let pool = pool(1).await;
        let chunks = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let seen = chunks.clone();
        let channel = tauri::ipc::Channel::<RowChunk>::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(json) = body {
                seen.lock().unwrap().push(serde_json::from_str(&json).unwrap());
            }
            Ok(())
        });
        let mut sink = RowSink::with_spool(channel, None);
        let t = std::time::Instant::now();
        let result = execute_sql_pg_into(
            &pool,
            "SELECT g, md5(g::text) AS h FROM generate_series(1, 300000) g",
            None,
            Some(&mut sink),
        )
        .await
        .unwrap();
        sink.end();
        let chunks = chunks.lock().unwrap();
        println!("300000 rows in {} chunks, {}ms", chunks.len(), t.elapsed().as_millis());
        // The reply carries the shape, not the rows.
        assert!(result.rows.is_empty());
        assert_eq!(result.row_count, Some(300_000));
        assert_eq!(result.columns.len(), 2);
        // Columns once, offsets contiguous, the end marker last and only last.
        let mut next = 0u64;
        for (i, c) in chunks.iter().enumerate() {
            assert_eq!(c["offset"].as_u64().unwrap(), next, "chunk {i} is not contiguous");
            next += c["rows"].as_array().unwrap().len() as u64;
            assert_eq!(c.get("columns").is_some(), i == 0);
            assert_eq!(c["done"].as_bool().unwrap(), i == chunks.len() - 1);
        }
        assert_eq!(next, 300_000);
        assert_eq!(chunks[0]["rows"].as_array().unwrap().len(), RowSink::FIRST_ROWS);
        assert_eq!(chunks[0]["rows"][0][0], 1);
    }

    /// Store mode end to end on a big result. Rows default to 5M; set
    /// STROKE_STORE_ROWS for a quicker run.
    #[tokio::test]
    #[ignore]
    async fn store_mode_streams_reads_and_sorts_a_large_result() {
        let rss = || {
            std::fs::read_to_string("/proc/self/status")
                .ok()
                .and_then(|s| s.lines().find(|l| l.starts_with("VmRSS")).map(|l| l.split_whitespace().nth(1).unwrap_or("0").parse::<u64>().unwrap_or(0) / 1024))
                .unwrap_or(0)
        };
        let n: usize = std::env::var("STROKE_STORE_ROWS").ok().and_then(|v| v.parse().ok()).unwrap_or(5_000_000);
        let pool = pool(1).await;
        let store = super::super::result_store::ResultStore::default();
        let messages = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = messages.clone();
        let channel = tauri::ipc::Channel::<RowChunk>::new(move |_| {
            seen.fetch_add(1, Ordering::Relaxed);
            Ok(())
        });
        let mut sink = RowSink::with_spool(channel, Some(store.create("live-store").unwrap()));
        let sql = format!(
            "SELECT g AS id, md5(g::text) AS name, \
             timestamptz '2024-01-01' + (g::bigint * 7919 % {n}) * interval '1.5 seconds' AS at, \
             ((g::bigint * 31 % 100000) / 100.0)::numeric(10,2) AS price \
             FROM generate_series(1, {n}) g"
        );
        let t = std::time::Instant::now();
        let result = execute_sql_pg_into(&pool, &sql, None, Some(&mut sink)).await.unwrap();
        let stream_ms = t.elapsed().as_millis();
        let rss_streamed = rss();
        assert!(result.rows.is_empty());
        assert_eq!(result.row_count, Some(n as i64));
        let stored = store.get("live-store").unwrap();
        assert_eq!(stored.len(), n);
        assert!(stored.is_done());

        let t = std::time::Instant::now();
        let deep: Vec<Value> = serde_json::from_str(&stored.read_window(n * 4 / 5, 5000).unwrap()).unwrap();
        let window_ms = t.elapsed().as_micros() as f64 / 1000.0;
        assert_eq!(deep.len(), 5000);
        assert_eq!(deep[0][0], (n * 4 / 5 + 1) as i64);

        let t = std::time::Instant::now();
        stored.sort(Some(2), false).unwrap();
        let sort_ms = t.elapsed().as_millis();
        let rss_sorted = rss();
        let first: Vec<Value> = serde_json::from_str(&stored.read_window(0, 3).unwrap()).unwrap();
        let firsts: Vec<i64> = first.iter().map(|r| super::super::result_store::tests_support::micros(&r[2])).collect();
        assert!(firsts.windows(2).all(|w| w[0] <= w[1]), "not in time order: {first:?}");
        let t = std::time::Instant::now();
        let sorted_deep: Vec<Value> = serde_json::from_str(&stored.read_window(n / 2, 5000).unwrap()).unwrap();
        let sorted_window_ms = t.elapsed().as_micros() as f64 / 1000.0;
        assert_eq!(sorted_deep.len(), 5000);

        stored.sort(Some(3), true).unwrap();
        let top: Vec<Value> = serde_json::from_str(&stored.read_window(0, 2).unwrap()).unwrap();
        assert_eq!(top[0][3], "999.99");

        println!(
            "{n} rows: streamed into the store in {stream_ms}ms ({} messages), \
             5000-row window at 80% in {window_ms:.1}ms, \
             sorted by timestamptz in {sort_ms}ms, 5000 sorted rows in {sorted_window_ms:.1}ms; \
             RSS {rss_streamed}MB after streaming, {rss_sorted}MB after sorting",
            messages.load(Ordering::Relaxed)
        );
    }

    #[tokio::test]
    #[ignore]
    async fn a_script_carries_on_past_a_failed_statement() {
        let pool = pool(2).await;
        let stmts: Vec<String> = ["SELECT 1 AS a", "SELECT * FROM no_such_table_here", "SELECT 2 AS b", "SELECT * FROM pg_class WHERE"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let (_stop, rx) = tokio::sync::oneshot::channel::<()>();
        let out = run_script_pg(&pool, &stmts, rx, None).await;
        assert_eq!(out.len(), 4);
        assert!(out[0].error.is_none() && out[0].result.rows == vec![vec![serde_json::json!(1)]]);
        assert!(out[1].error.as_deref().unwrap().contains("no_such_table_here"), "{:?}", out[1].error);
        // "no_such_table_here" starts at character 15 of its statement.
        assert_eq!(out[1].error_position, Some(15));
        assert_eq!(out[1].result.sql, "SELECT * FROM no_such_table_here");
        assert!(out[2].error.is_none(), "the statement after the failure still ran");
        // An unfinished WHERE fails at the end of its own text.
        assert_eq!(out[3].error_position, Some("SELECT * FROM pg_class WHERE".len() + 1));
    }

    #[tokio::test]
    #[ignore]
    async fn stop_cancels_the_running_statement() {
        // Two: Stop cancels from a second connection.
        let pool = pool(2).await;
        let (stop, rx) = tokio::sync::oneshot::channel::<()>();
        let t = std::time::Instant::now();
        let run = tokio::spawn({
            let pool = pool.clone();
            async move { execute_sql_pg(&pool, "SELECT pg_sleep(20)", Some(rx)).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        stop.send(()).unwrap();
        let result = run.await.unwrap();
        println!("stopped after {}ms: {result:?}", t.elapsed().as_millis());
        assert_eq!(result.unwrap_err(), QUERY_CANCELLED);
        assert!(t.elapsed() < std::time::Duration::from_secs(10), "the statement kept running on the server");
        // The connection is usable afterwards and no longer carries the tag.
        let n: i64 = sqlx::query_scalar("SELECT 41::bigint + 1").fetch_one(&pool).await.unwrap();
        assert_eq!(n, 42);
    }
}

#[cfg(test)]
mod raw_filter_where_tests {
    use super::*;

    fn f(column: &str, op: &str, value: &str, conjunct: Option<&str>) -> RowFilter {
        RowFilter {
            column: column.into(),
            op: op.into(),
            value: Some(value.into()),
            conjunct: conjunct.map(Into::into),
            data_type: None,
        }
    }

    #[test]
    fn typed_sql_filter_joins_the_where_as_one_term() {
        let cols = vec!["id".to_string(), "name".to_string()];
        let w = build_where(
            &cols,
            None,
            false,
            false,
            &[f("name", "eq", "ann", None), f("", "sql", "id > 200 OR id < 5", Some("and"))],
        )
        .unwrap();
        assert!(w.sql.ends_with("AND (id > 200 OR id < 5)"), "{}", w.sql);
        // The structured filter keeps its own bind; the typed one adds none.
        assert_eq!(w.binds, vec!["ann".to_string()]);
    }

    #[test]
    fn blank_typed_filter_adds_nothing_and_bad_one_is_an_error() {
        let cols = vec!["id".to_string()];
        let w = build_where(&cols, None, false, false, &[f("", "sql", "   ", None)]).unwrap();
        assert!(w.sql.is_empty(), "{}", w.sql);
        let e = build_where(&cols, None, false, false, &[f("", "sql", "1=1) OR (1=1", None)]).err().unwrap();
        assert!(e.contains("Unbalanced"), "{e}");
    }
}

/// Every NoSQL engine through the query editor's own path, against dev/nosql:
/// `cargo test --lib nosql_console_live -- --ignored --test-threads=1`.
#[cfg(test)]
mod nosql_console_live {
    use super::*;
    use crate::db::docdb::DocConn;

    async fn run(conn: &ActiveConnection, stmt: &str) -> SqlResult {
        run_one_other(conn, stmt).await.unwrap_or_else(|e| panic!("{stmt}: {e}"))
    }

    #[tokio::test]
    #[ignore]
    async fn nosql_console_live() {
        // MongoDB
        let m = crate::db::mongo::connect(&crate::db::mongo::MongoConfig { ssh: None, name: "t".into(), uri: "mongodb://localhost:27017".into(), database: Some("shop".into()) }).await.unwrap();
        let mc = ActiveConnection::Doc(DocConn::Mongo(m));
        let r = run(&mc, "db.users.find({}).limit(3)").await;
        assert_eq!(r.rows.len(), 3);
        assert_eq!((r.columns[0].name.as_str(), r.columns[0].data_type.as_str()), ("_id", "objectId"));
        assert!(r.rows[0][0].is_string(), "ObjectId shown as its hex");
        assert!(r.columns.len() > 3, "every field is a column: {:?}", r.columns.iter().map(|c| &c.name).collect::<Vec<_>>());
        assert_eq!(run(&mc, r#"db.orders.aggregate([{$group: {_id: "$status", n: {$sum: 1}}}, {$sort: {n: -1}}])"#).await.columns[1].name, "n");

        // DynamoDB (PartiQL)
        let dc = ActiveConnection::Dynamodb(crate::db::dynamodb::DynamoConfig {
            name: "t".into(), region: "us-east-1".into(), profile: None, access_key_id: None, secret_access_key: None,
            session_token: None, endpoint: Some("http://localhost:8000".into()),
        });
        let r = run(&dc, r#"SELECT * FROM "stroke-test" WHERE pk = 'USER#1'"#).await;
        assert_eq!(r.rows.len(), 3);

        // Cassandra (CQL)
        let s = crate::db::cassandra::connect(&crate::db::cassandra::CassandraConfig { ssh: None, name: "t".into(), hosts: "127.0.0.1".into(), user: None, password: None, keyspace: Some("shop".into()) }).await.unwrap();
        let cc = ActiveConnection::Doc(DocConn::Cassandra(s));
        assert!(!run(&cc, "SELECT * FROM users LIMIT 5").await.rows.is_empty(), "unqualified name uses the keyspace");
        assert!(!run(&cc, "SELECT * FROM shop.orders_by_user LIMIT 5").await.columns.is_empty());

        // CouchDB (Mango shell syntax)
        let couch = ActiveConnection::Doc(DocConn::Couch(crate::db::couchdb::CouchConfig { ssh: None, via: None, name: "t".into(), url: "http://localhost:5984".into(), user: Some("admin".into()), password: Some("admin".into()) }));
        assert_eq!(run(&couch, r#"products.find({"price": {"$gt": 50}})"#).await.rows.len(), 2);

        // Firestore (emulator)
        let fs = ActiveConnection::Doc(DocConn::Firestore(crate::db::firestore::FirestoreConfig {
            name: "t".into(), project_id: "stroke-test".into(), database: None, auth: "emulator".into(), key_file: None, emulator_host: Some("localhost:8086".into()),
        }));
        assert_eq!(run(&fs, r#"users.where("age", ">", 30)"#).await.rows.len(), 1);

        // The AI's sample reads (ai-query-languages.js sampleQuery), as sent.
        assert_eq!(run(&mc, "db.users.find({}).limit(3)").await.rows.len(), 3);
        assert_eq!(run(&couch, r#"products.find({}, {"limit": 2})"#).await.rows.len(), 2);
        assert_eq!(run(&fs, "users.limit(2)").await.rows.len(), 2);
        assert!(run(&cc, r#"SELECT * FROM "shop"."users" LIMIT 2"#).await.rows.len() <= 2);

        // Redis
        let rc = ActiveConnection::Redis(crate::db::connection::RedisConfig { ssh: None, via: None, name: "t".into(), host: "127.0.0.1".into(), port: 6391, password: None, db: 0, tls: false });
        assert!(!run(&rc, "DBSIZE").await.rows.is_empty());
    }
}

#[cfg(test)]
mod typed_search_tests {
    use super::*;

    fn col(name: &str, category: char, type_name: &str) -> SearchColumn {
        SearchColumn { name: name.into(), category, type_name: type_name.into() }
    }

    fn cols() -> Vec<SearchColumn> {
        vec![
            col("id", 'N', "int4"),
            col("name", 'S', "text"),
            col("price", 'N', "numeric"),
            col("at", 'D', "timestamptz"),
            col("ok", 'B', "bool"),
            col("uid", 'U', "uuid"),
            col("doc", 'U', "jsonb"),
        ]
    }

    fn sql(term: &str, case_sensitive: bool) -> String {
        let names: Vec<String> = cols().iter().map(|c| c.name.clone()).collect();
        build_where_typed(&names, Some(&cols()), Some(term), false, case_sensitive, &[]).unwrap().sql
    }

    #[test]
    fn a_word_skips_numbers_dates_and_uuids() {
        let w = sql("Product 1", false);
        assert!(w.contains(r#"lower("name") LIKE lower($1)"#), "{w}");
        assert!(w.contains(r#"lower("doc"::text)"#), "{w}");
        assert!(!w.contains(r#""id""#) && !w.contains(r#""price""#) && !w.contains(r#""at""#) && !w.contains(r#""uid""#), "{w}");
        assert!(!w.contains("ILIKE"), "{w}");
    }

    #[test]
    fn digits_have_no_case_so_plain_like_everywhere_they_can_print() {
        let w = sql("4999", false);
        assert!(w.contains(r#""id"::text LIKE $1"#), "{w}");
        assert!(w.contains(r#""price"::text LIKE $1"#), "{w}");
        assert!(w.contains(r#""at"::text LIKE $1"#), "{w}");
        assert!(w.contains(r#""uid"::text LIKE $1"#), "{w}");
        assert!(!w.contains("lower("), "{w}");
        assert!(!w.contains(r#""ok""#), "{w}");
    }

    #[test]
    fn nothing_could_match_so_nothing_is_scanned() {
        let only_numbers = vec![col("id", 'N', "int4"), col("at", 'D', "date")];
        let w = build_where_typed(&["id".into(), "at".into()], Some(&only_numbers), Some("abc"), false, false, &[]).unwrap();
        assert_eq!(w.sql, " WHERE FALSE");
    }

    #[test]
    fn match_case_keeps_the_case() {
        let w = sql("Product", true);
        assert!(w.contains(r#""name" LIKE $1"#) && !w.contains("lower("), "{w}");
    }

    #[test]
    fn booleans_and_specials_still_match() {
        assert!(column_could_contain(&col("ok", 'B', "bool"), "tru"));
        assert!(column_could_contain(&col("x", 'N', "float8"), "NaN"));
        assert!(column_could_contain(&col("x", 'D', "timestamp"), "infinity"));
        assert!(column_could_contain(&col("x", 'D', "date"), "2026-11"));
        assert!(!column_could_contain(&col("x", 'D', "date"), "nov"));
        assert!(column_could_contain(&col("m", 'N', "money"), "$"));
    }
}

// ── Search index ─────────────────────────────────────────────────────────────
// A trigram GIN index on lower(column) for each text column makes the grid's
// `lower(col) LIKE lower($1)` search an index scan: on a 5M-row table a search
// went from 1.2-2s to 18-110ms. Offered from the grid when a search is slow;
// nothing here runs on its own.

/// What the search index would cover, and what exists already.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchIndexStatus {
    /// Text columns the search reads (the ones an index would cover).
    pub text_columns: Vec<String>,
    /// Of those, the ones that already have a trigram index on lower(col).
    pub indexed: Vec<String>,
    /// pg_trgm is installed, or can be installed here.
    pub trgm_available: bool,
    /// Planner estimate of the table's rows.
    pub row_estimate: i64,
}

/// Name for the index on one column, within Postgres' 63-byte limit.
fn search_index_name(table: &str, column: &str) -> String {
    let mut name = format!("{table}_{column}_search_trgm");
    if name.len() > 63 {
        let mut cut = 63;
        while !name.is_char_boundary(cut) { cut -= 1; }
        name.truncate(cut);
    }
    name
}

pub async fn search_index_status(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<SearchIndexStatus, String> {
    let pool = require_pool(&state)?;
    validate_ident(&schema)?;
    validate_ident(&table)?;
    let cols = cached_search_columns(&pool, &schema, &table, true).await?;
    let text_columns: Vec<String> = cols.iter().filter(|c| c.category == 'S').map(|c| c.name.clone()).collect();
    // Existing trigram indexes on lower(col) or col, by the columns they cover.
    let defs: Vec<String> = sqlx::query_scalar(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 AND indexdef ILIKE '%gin_trgm_ops%'",
    )
    .bind(&schema)
    .bind(&table)
    .fetch_all(&pool)
    .await
    .unwrap_or_default();
    // Postgres prints the expression as `lower("Name")` or, for varchar,
    // `lower((name)::text)`: compare with quotes, parens and the cast removed.
    let flat = |d: &str| d.replace("::text", "").replace(['"', '(', ')'], "");
    let flat_defs: Vec<String> = defs.iter().map(|d| flat(d)).collect();
    let indexed = text_columns
        .iter()
        .filter(|c| {
            let want = format!("lower{c} gin_trgm_ops");
            flat_defs.iter().any(|d| d.contains(&want))
        })
        .cloned()
        .collect();
    let trgm_available: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm')")
        .fetch_one(&pool)
        .await
        .unwrap_or(false);
    let row_estimate: i64 = sqlx::query_scalar::<_, i64>(ROW_ESTIMATE_SQL)
        .bind(format!(r#""{schema}"."{table}""#))
        .fetch_optional(&pool)
        .await
        .ok()
        .flatten()
        .unwrap_or(-1);
    Ok(SearchIndexStatus { text_columns, indexed, trgm_available, row_estimate })
}

/// Create the missing trigram indexes. CONCURRENTLY, so the table stays
/// readable and writable while they build; returns the indexes created.
pub async fn create_search_index(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<Vec<String>, String> {
    let pool = require_pool(&state)?;
    let status = search_index_status(state, schema.clone(), table.clone()).await?;
    if !status.trgm_available {
        return Err("This server doesn't have the pg_trgm extension, which the search index needs.".into());
    }
    sqlx::query("CREATE EXTENSION IF NOT EXISTS pg_trgm")
        .execute(&pool)
        .await
        .map_err(|e| format!("Couldn't enable pg_trgm (it needs a role that can create extensions): {e}"))?;
    let mut created = Vec::new();
    for col in status.text_columns.iter().filter(|c| !status.indexed.contains(c)) {
        validate_ident(col)?;
        let name = search_index_name(&table, col);
        // CONCURRENTLY can't run in a transaction; a plain pool execute is
        // its own statement. The statement timeout is lifted for it: a big
        // table takes longer than the session default allows.
        let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;
        let _ = sqlx::query("SET statement_timeout = 0").execute(&mut *conn).await;
        let sql = format!(
            r#"CREATE INDEX CONCURRENTLY IF NOT EXISTS "{name}" ON "{schema}"."{table}" USING gin (lower("{col}") gin_trgm_ops)"#
        );
        let res = sqlx::query(&sql).execute(&mut *conn).await;
        let _ = sqlx::query("RESET statement_timeout").execute(&mut *conn).await;
        res.map_err(|e| format!("Couldn't index {col}: {e}"))?;
        created.push(name);
    }
    Ok(created)
}

/// Big results on engines other than Postgres stream to the result store
/// instead of arriving whole.
#[cfg(test)]
mod stream_tests {
    use super::*;

    fn rss_mb() -> u64 {
        std::fs::read_to_string("/proc/self/status")
            .ok()
            .and_then(|s| s.lines().find(|l| l.starts_with("VmRSS")).map(|l| l.split_whitespace().nth(1).unwrap_or("0").parse::<u64>().unwrap_or(0) / 1024))
            .unwrap_or(0)
    }

    fn sink_into(store: &super::super::result_store::ResultStore, id: &str) -> RowSink {
        let channel = tauri::ipc::Channel::<RowChunk>::new(|_| Ok(()));
        RowSink::with_spool(channel, Some(store.create(id).unwrap()))
    }

    const N: usize = 2_000_000;

    async fn check(store: &super::super::result_store::ResultStore, id: &str, r: SqlResult, before: u64, limit_mb: u64) {
        assert!(r.rows.is_empty(), "rows went to the store, not the reply");
        assert_eq!(r.row_count, Some(N as i64));
        let stored = store.get(id).unwrap();
        assert_eq!(stored.len(), N);
        assert!(stored.is_done());
        let deep: Vec<Value> = serde_json::from_str(&stored.read_window(N - 3, 3).unwrap()).unwrap();
        assert_eq!(deep[2][0], serde_json::json!(N as i64));
        let grew = rss_mb().saturating_sub(before);
        assert!(grew < limit_mb, "{id}: memory grew {grew} MB while streaming");
    }

    #[tokio::test]
    async fn sqlite_streams_a_large_result_to_the_store() {
        let pool = sqlx::sqlite::SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await.unwrap();
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "sqlite-big");
        let before = rss_mb();
        let sql = format!("WITH RECURSIVE g(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM g WHERE x < {N}) SELECT x AS id, hex(randomblob(32)) AS v FROM g");
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let r = super::super::sqlite::stream_into(&pool, &sql, &mut sink, rx).await.unwrap();
        // Collected, these rows are ~150 MB of JSON plus the values behind it.
        check(&store, "sqlite-big", r, before, 120).await;
    }

    /// A fake ClickHouse HTTP endpoint answering in
    /// JSONCompactEachRowWithNamesAndTypes, written in uneven chunks so lines
    /// split across reads. `tail` is appended after the rows.
    async fn fake_clickhouse(rows: usize, tail: &'static str) -> u16 {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 65536];
            let _ = s.read(&mut buf).await;
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n").await.unwrap();
            let mut out = String::from("[\"id\",\"v\"]\n[\"UInt64\",\"Nullable(String)\"]\n");
            for i in 1..=rows {
                out.push_str(&format!("[{i},\"{:064x}\"]\n", i));
                if out.len() > 7_919 {
                    let cut = out.len() / 2 + 3;
                    s.write_all(&out.as_bytes()[..cut]).await.unwrap();
                    out = out[cut..].to_string();
                }
            }
            out.push_str(tail);
            s.write_all(out.as_bytes()).await.unwrap();
        });
        port
    }

    fn fake_clickhouse_cfg(port: u16) -> super::super::connection::ClickhouseConfig {
        super::super::connection::ClickhouseConfig {
            name: "t".into(), host: "127.0.0.1".into(), port, database: "default".into(),
            user: "default".into(), password: String::new(), secure: false, ssh: None, via: None,
        }
    }

    #[tokio::test]
    async fn clickhouse_streams_a_large_result_to_the_store() {
        let port = fake_clickhouse(N, "").await;
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "ch-big");
        let before = rss_mb();
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        let r = super::super::clickhouse::stream_into(&fake_clickhouse_cfg(port), "SELECT id, v FROM t", &mut sink, &stop).await.unwrap();
        assert_eq!(r.columns.len(), 2);
        assert_eq!(r.columns[1].data_type, "String");
        assert!(r.columns[1].nullable);
        // Collected as one JSONCompact document this was the body text plus
        // the parsed tree: several hundred MB.
        check(&store, "ch-big", r, before, 120).await;
    }

    //   STROKE_TEST_CH=18123:password cargo test --lib stream_tests::clickhouse_live
    fn live_clickhouse() -> Option<super::super::connection::ClickhouseConfig> {
        let spec = std::env::var("STROKE_TEST_CH").ok()?;
        let (port, pw) = spec.split_once(':')?;
        let mut cfg = fake_clickhouse_cfg(port.parse().ok()?);
        cfg.password = pw.into();
        Some(cfg)
    }

    /// Decimals keep their scale and every digit, collected, streamed and
    /// read-only: as JSON numbers 12.50 came back 12.5, and a Decimal(38)
    /// past a double's precision came back rounded.
    #[tokio::test]
    async fn clickhouse_live_decimals_keep_scale() {
        let Some(cfg) = live_clickhouse() else { return };
        let sql = "SELECT toDecimal64(12.5, 2) AS p, toDecimal128('12345678901234567890.12', 2) AS big";
        let want = [Value::from("12.50"), Value::from("12345678901234567890.12")];
        let r = super::super::clickhouse::query(&cfg, sql).await.unwrap();
        assert_eq!(r.rows[0], want, "collected");
        let r = super::super::clickhouse::query_readonly(&cfg, sql).await.unwrap();
        assert_eq!(r.rows[0], want, "read-only");
        assert!(super::super::clickhouse::query_readonly(&cfg, "CREATE TABLE stroke_ro_probe (x UInt8) ENGINE = Memory").await.is_err(), "read-only must still refuse DDL");
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "ch-dec");
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        super::super::clickhouse::stream_into(&cfg, sql, &mut sink, &stop).await.unwrap();
        let row: Vec<Value> = serde_json::from_str::<Vec<Vec<Value>>>(&store.get("ch-dec").unwrap().read_window(0, 1).unwrap()).unwrap().remove(0);
        assert_eq!(row, want, "streamed");
    }

    #[tokio::test]
    async fn clickhouse_live_streams_and_stops() {
        let Some(cfg) = live_clickhouse() else { return };
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "ch-live");
        let before = rss_mb();
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        let sql = format!("SELECT number + 1 AS id, hex(MD5(toString(number))) AS v FROM numbers({N})");
        let r = super::super::clickhouse::stream_into(&cfg, &sql, &mut sink, &stop).await.unwrap();
        assert_eq!(r.columns[0].name, "id");
        assert_eq!(r.row_count, Some(N as i64));
        let stored = store.get("ch-live").unwrap();
        assert_eq!(stored.len(), N);
        // UInt64 arrives quoted (output_format_json_quote_64bit_integers), as
        // it did collected: values past 2^53 stay exact in the grid.
        let deep: Vec<Value> = serde_json::from_str(&stored.read_window(N - 1, 1).unwrap()).unwrap();
        assert_eq!(deep[0][0], serde_json::json!(N.to_string()));
        let grew = rss_mb().saturating_sub(before);
        assert!(grew < 120, "memory grew {grew} MB while streaming");

        // Stop: the server must not keep running the query.
        let mut sink = sink_into(&store, "ch-stop");
        let (tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        tokio::spawn(async move { tokio::time::sleep(std::time::Duration::from_millis(800)).await; let _ = tx.send(()); });
        let marker = "stroke_live_stop_marker";
        let long = format!("SELECT count() AS {marker} FROM numbers(100000000000) WHERE sipHash64(number) = 1");
        let t0 = std::time::Instant::now();
        let e = super::super::clickhouse::stream_into(&cfg, &long, &mut sink, &stop).await.unwrap_err();
        assert_eq!(e, QUERY_CANCELLED);
        assert!(t0.elapsed() < std::time::Duration::from_secs(15));
        let left = super::super::clickhouse::query(&cfg, &format!("SELECT count() FROM system.processes WHERE query LIKE '%{marker}%' AND query NOT LIKE '%system.processes%'")).await.unwrap();
        assert_eq!(left.rows[0][0].as_str().map(|s| s.to_string()).unwrap_or(left.rows[0][0].to_string()), "0", "query still running on the server");
    }

    //   STROKE_TEST_ORACLE=user/pw@//host:1521/FREEPDB1 STROKE_ORACLE_CLIENT_DIR=... cargo test --lib stream_tests::oracle_live
    #[tokio::test]
    async fn oracle_live_streams_and_stops() {
        let Ok(url) = std::env::var("STROKE_TEST_ORACLE") else { return };
        let (creds, cs) = url.split_once('@').unwrap();
        let (user, password) = creds.split_once('/').unwrap();
        let cfg = super::super::connection::OracleConfig {
            ssh: None, name: "live".into(), host: String::new(), port: 1521, service_name: String::new(), sid: String::new(),
            connect_string: cs.into(), user: user.into(), password: password.into(),
            client_lib_dir: std::env::var("STROKE_ORACLE_CLIENT_DIR").unwrap_or_default(),
        };
        super::super::oracle::prepare_client(&cfg.client_lib_dir).await.unwrap();
        let h = super::super::oracle::connect(&cfg).await.unwrap();
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "ora-big");
        let before = rss_mb();
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        let sql = format!("SELECT a.n * 1000 + b.n + 1 AS id, RPAD('v', 64, 'x') AS v FROM (SELECT level - 1 AS n FROM dual CONNECT BY level <= {}) a CROSS JOIN (SELECT level - 1 AS n FROM dual CONNECT BY level <= 1000) b ORDER BY 1", N / 1000);
        let r = super::super::oracle::stream_into(&h, &sql, &mut sink, &stop).await.unwrap();
        assert_eq!(r.columns[0].name, "ID");
        assert_eq!(r.row_count, Some(N as i64));
        let stored = store.get("ora-big").unwrap();
        assert_eq!(stored.len(), N);
        let grew = rss_mb().saturating_sub(before);
        assert!(grew < 120, "memory grew {grew} MB while streaming");

        // Stop mid-stream: the call breaks and the session stays usable.
        let mut sink = sink_into(&store, "ora-stop");
        let (tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        tokio::spawn(async move { tokio::time::sleep(std::time::Duration::from_millis(700)).await; let _ = tx.send(()); });
        let slow = "SELECT COUNT(*) FROM (SELECT level n FROM dual CONNECT BY level <= 3000) a, (SELECT level n FROM dual CONNECT BY level <= 3000) b, (SELECT level n FROM dual CONNECT BY level <= 3000) c";
        let t0 = std::time::Instant::now();
        let e = super::super::oracle::stream_into(&h, slow, &mut sink, &stop).await.unwrap_err();
        assert_eq!(e, QUERY_CANCELLED);
        assert!(t0.elapsed() < std::time::Duration::from_secs(10));
        super::super::oracle::ping(&h).await.unwrap();
    }

    //   STROKE_TEST_MONGO=mongodb://127.0.0.1:27018 cargo test --lib stream_tests::mongo_live
    #[tokio::test]
    async fn mongo_live_streams_past_the_console_cap() {
        let Ok(uri) = std::env::var("STROKE_TEST_MONGO") else { return };
        use mongodb::bson::doc;
        const M: usize = 400_000;
        let m = super::super::mongo::connect(&super::super::mongo::MongoConfig { ssh: None, name: "t".into(), uri, database: Some("stroke_stream".into()) }).await.unwrap();
        let c = m.client.database("stroke_stream").collection::<mongodb::bson::Document>("big");
        let _ = c.drop().await;
        let mut batch = Vec::with_capacity(10_000);
        for i in 0..M {
            let mut d = doc! { "_id": i as i64 + 1, "n": i as i64, "v": format!("{:064x}", i) };
            // A field the first 1,000 documents never had.
            if i == 250_000 { d.insert("late", "here"); }
            batch.push(d);
            if batch.len() == 10_000 { c.insert_many(std::mem::take(&mut batch)).await.unwrap(); }
        }
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "mongo-big");
        let before = rss_mb();
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        let stmt = "db.big.find({}).sort({_id: 1})";
        assert!(super::super::mongo::streams(stmt));
        assert!(!super::super::mongo::streams("db.big.find({}).limit(10)"));
        let r = super::super::mongo::stream_into(&m, stmt, &mut sink, &stop).await.unwrap();
        assert_eq!(r.row_count, Some(M as i64), "past the 5,000-document cap");
        assert_eq!(r.columns.last().unwrap().name, super::super::mongo::OTHER_FIELDS);
        let stored = store.get("mongo-big").unwrap();
        assert_eq!(stored.len(), M);
        let late: Vec<Vec<Value>> = serde_json::from_str(&stored.read_window(250_000, 1).unwrap()).unwrap();
        assert_eq!(late[0].last().unwrap(), &serde_json::json!({ "late": "here" }));
        let grew = rss_mb().saturating_sub(before);
        assert!(grew < 120, "memory grew {grew} MB while streaming");
        // Stop while the server is still working: the tagged operation is killed.
        let slow = "db.big.aggregate([{$group: {_id: {$mod: [\"$n\", 7]}, s: {$sum: {$function: {body: 'function(n){var x=0; for (var i=0;i<20000;i++){x+=i;} return x;}', args: [\"$n\"], lang: 'js'}}}}}])";
        assert!(super::super::mongo::streams(slow));
        let mut sink = sink_into(&store, "mongo-stop");
        let (tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        tokio::spawn(async move { tokio::time::sleep(std::time::Duration::from_millis(1500)).await; let _ = tx.send(()); });
        let t0 = std::time::Instant::now();
        let e = super::super::mongo::stream_into(&m, slow, &mut sink, &stop).await.unwrap_err();
        assert_eq!(e, QUERY_CANCELLED);
        assert!(t0.elapsed() < std::time::Duration::from_secs(15));
        tokio::time::sleep(std::time::Duration::from_millis(1000)).await;
        let admin = m.client.database("admin");
        let left: Vec<mongodb::bson::Document> = futures::TryStreamExt::try_collect(admin.aggregate(vec![
            doc! { "$currentOp": {} },
            doc! { "$match": { "command.aggregate": "big" } },
        ]).await.unwrap()).await.unwrap();
        assert!(left.is_empty(), "the aggregate still runs on the server: {left:?}");
        let _ = c.drop().await;
    }

    /// Explain on the document engines, against real servers:
    ///   STROKE_TEST_MONGO=mongodb://127.0.0.1:27018 STROKE_TEST_ES=http://127.0.0.1:19200
    ///   STROKE_TEST_COUCH=http://admin:admin@127.0.0.1:15984 cargo test --lib live_doc_plans
    #[tokio::test]
    async fn live_doc_plans() {
        fn types(n: &Value, out: &mut Vec<String>) {
            out.push(n["Node Type"].as_str().unwrap_or("").to_string());
            for k in n["Plans"].as_array().into_iter().flatten() {
                types(k, out);
            }
        }
        if let Ok(uri) = std::env::var("STROKE_TEST_MONGO") {
            use mongodb::bson::doc;
            let m = super::super::mongo::connect(&super::super::mongo::MongoConfig { ssh: None, name: "t".into(), uri, database: Some("stroke_plan".into()) }).await.unwrap();
            let c = m.client.database("stroke_plan").collection::<mongodb::bson::Document>("t");
            let _ = c.drop().await;
            c.insert_many((0..2000).map(|i| doc! { "n": i, "k": i % 10 })).await.unwrap();
            c.create_index(mongodb::IndexModel::builder().keys(doc! { "n": 1 }).build()).await.unwrap();
            let p = super::super::mongo::explain_plan(&m, "db.t.find({n: {$gt: 1500}}).sort({n: 1})").await.unwrap();
            let mut t = vec![];
            types(&p, &mut t);
            assert!(t.iter().any(|s| s == "IXSCAN"), "{p}");
            assert!(p.to_string().contains("n_1"), "{p}");
            let p = super::super::mongo::explain_plan(&m, "db.t.find({k: 3})").await.unwrap();
            assert!(p.to_string().contains("COLLSCAN"), "{p}");
            assert!(p.to_string().contains("Rows Removed by Filter"), "{p}");
            let p = super::super::mongo::explain_plan(&m, "db.t.aggregate([{$match: {k: 3}}, {$group: {_id: null, s: {$sum: \"$n\"}}}])").await.unwrap();
            assert!(p["Node Type"].is_string(), "{p}");
            println!("mongo aggregate plan: {p}");
            let _ = c.drop().await;
        }
        if let Ok(url) = std::env::var("STROKE_TEST_ES") {
            let cfg = super::super::elastic::EsConfig { ssh: None, via: None, name: "t".into(), url, user: None, password: None, api_key: None, flavor: None, insecure: true };
            let cfg = super::super::elastic::connect(cfg).await.unwrap();
            super::super::elastic::request(&cfg, "PUT", "stroke_plan/_doc/1?refresh=wait_for", Some(&serde_json::json!({"level": "error", "ms": 12}))).await.unwrap();
            let p = super::super::elastic::explain_plan(&cfg, r#"stroke_plan.search({"query": {"bool": {"must": [{"term": {"level.keyword": "error"}}], "filter": [{"range": {"ms": {"gte": 5}}}]}}})"#).await.unwrap();
            let mut t = vec![];
            types(&p, &mut t);
            assert_eq!(t[0], "Search");
            assert!(t.iter().any(|s| s == "Shard"), "{p}");
            assert!(t.iter().any(|s| s == "BooleanQuery"), "{p}");
            assert_eq!(p["Actual Rows"], serde_json::json!(1));
            let p = super::super::elastic::explain_plan(&cfg, "GET stroke_plan/_search\n{\"query\": {\"match_all\": {}}}").await.unwrap();
            assert!(p.to_string().contains("MatchAllDocsQuery"), "{p}");
            let _ = super::super::elastic::request(&cfg, "DELETE", "stroke_plan", None).await;
        }
        if let Ok(url) = std::env::var("STROKE_TEST_COUCH") {
            let cfg = super::super::couchdb::CouchConfig { ssh: None, via: None, name: "t".into(), url, user: Some("admin".into()), password: Some("admin".into()) };
            // Set up outside (creating databases is refused here): stroke_plan
            // with a "by-level" index on level.
            let p = super::super::couchdb::explain_plan(&cfg, r#"stroke_plan.find({"other": 1})"#).await.unwrap();
            assert!(p.to_string().contains("All documents scan"), "{p}");
            let p = super::super::couchdb::explain_plan(&cfg, r#"stroke_plan.find({"level": "error"})"#).await.unwrap();
            assert!(p.to_string().contains("by-level"), "{p}");
        }
    }

    #[tokio::test]
    async fn clickhouse_error_after_the_first_rows_is_reported() {
        let port = fake_clickhouse(500, "Code: 241. DB::Exception: Memory limit exceeded\n").await;
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "ch-err");
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let stop = super::super::stop::Stop::from_rx(rx);
        let e = super::super::clickhouse::stream_into(&fake_clickhouse_cfg(port), "SELECT 1", &mut sink, &stop).await.unwrap_err();
        assert!(e.contains("Memory limit exceeded"), "{e}");
    }

    #[tokio::test]
    async fn duckdb_streams_a_large_result_to_the_store() {
        let cfg = super::super::connection::DuckdbConfig { name: "t".into(), file_path: ":memory:".into() };
        let h = super::super::connection::open_duckdb(&cfg).await.unwrap();
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "duck-big");
        let before = rss_mb();
        let sql = format!("SELECT range + 1 AS id, md5(range::varchar) || md5((range * 7)::varchar) AS v FROM range({N})");
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let r = super::super::duckdb::stream_into(&h, &sql, &mut sink, rx).await.unwrap();
        // DuckDB executes in streaming mode (duckdb::for_each_row_streaming),
        // so neither side holds the result: this side keeps one 1,000-row
        // batch. Materialized, DuckDB alone held 214 MB of it; collected, the
        // same result grew memory 931 MB (duckdb_collected_for_comparison).
        check(&store, "duck-big", r, before, 120).await;
    }

    /// An error raised after rows have streamed comes back as an error. The
    /// driver's own streaming iterator panics there, which with panic=abort
    /// would close the app.
    #[tokio::test]
    async fn duckdb_mid_stream_error_is_an_error() {
        let cfg = super::super::connection::DuckdbConfig { name: "t".into(), file_path: ":memory:".into() };
        let h = super::super::connection::open_duckdb(&cfg).await.unwrap();
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "duck-err");
        let (_tx, rx) = tokio::sync::oneshot::channel();
        let sql = "SELECT CASE WHEN range = 250000 THEN error('boom at 250000') ELSE range END AS v FROM range(400000)";
        let e = super::super::duckdb::stream_into(&h, sql, &mut sink, rx).await.unwrap_err();
        assert!(e.contains("boom at 250000"), "{e}");
    }

    /// Stop on a streamed DuckDB query reads as a cancel, and the retry that
    /// recovers errors from DuckDB's spurious interrupts never reruns it.
    #[tokio::test]
    async fn duckdb_stop_on_a_stream_cancels_it() {
        let cfg = super::super::connection::DuckdbConfig { name: "t".into(), file_path: ":memory:".into() };
        let h = super::super::connection::open_duckdb(&cfg).await.unwrap();
        let store = super::super::result_store::ResultStore::default();
        let mut sink = sink_into(&store, "duck-stop");
        let (tx, rx) = tokio::sync::oneshot::channel();
        let sql = "SELECT a.range * b.range AS v FROM range(100000) a, range(100000) b";
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            let _ = tx.send(());
        });
        let t0 = std::time::Instant::now();
        let e = super::super::duckdb::stream_into(&h, sql, &mut sink, rx).await.unwrap_err();
        assert_eq!(e, QUERY_CANCELLED);
        assert!(t0.elapsed() < std::time::Duration::from_secs(10), "{:?}", t0.elapsed());
    }

    // For the record: what the same DuckDB result costs collected.
    #[tokio::test]
    #[ignore]
    async fn duckdb_collected_for_comparison() {
        let cfg = super::super::connection::DuckdbConfig { name: "t".into(), file_path: ":memory:".into() };
        let h = super::super::connection::open_duckdb(&cfg).await.unwrap();
        let before = rss_mb();
        let sql = format!("SELECT range + 1 AS id, md5(range::varchar) || md5((range * 7)::varchar) AS v FROM range({N})");
        let r = super::super::duckdb::execute_sql(&h, &sql).await.unwrap();
        let json = serde_json::to_string(&r).unwrap();
        println!("collected: rows {} json {} MB, rss grew {} MB", r.rows.len(), json.len() >> 20, rss_mb().saturating_sub(before));
    }

    #[test]
    fn budget_stops_a_collected_result() {
        let mut b = CollectBudget::default();
        let row = vec![Value::String("x".repeat(1 << 20))];
        let taken = (0..1000).take_while(|_| b.take(&row)).count();
        assert!((500..=512).contains(&taken), "{taken}");
        assert!(budget_message(taken).contains("SQL console streams"));
    }
}

#[cfg(test)]
mod on_conn_tunnel_tests {
    // Live: Data Diff's own connection goes through the saved connection's SSH
    // tunnel. The throwaway sshd logs each login, so one more login is the
    // proof it went through; the ssh is gone again afterwards.
    //   STROKE_TEST_SSH=… STROKE_TEST_SSH_KEY=… STROKE_TEST_KNOWN_HOSTS=…
    //   STROKE_TEST_PG_PORT=5433 STROKE_TEST_SSHD_LOG=/path/sshd.log
    #[tokio::test]
    async fn data_diff_goes_through_the_tunnel() {
        let (Ok(target), Ok(key), Ok(pg_port), Ok(log)) = (
            std::env::var("STROKE_TEST_SSH"),
            std::env::var("STROKE_TEST_SSH_KEY"),
            std::env::var("STROKE_TEST_PG_PORT"),
            std::env::var("STROKE_TEST_SSHD_LOG"),
        ) else {
            return;
        };
        let logins = || std::fs::read_to_string(&log).unwrap_or_default().matches("Accepted publickey").count();
        let (user, hostport) = target.split_once('@').unwrap();
        let (host, port) = hostport.split_once(':').unwrap();
        let cfg = serde_json::json!({
            "type": "postgres", "name": "t", "host": "127.0.0.1", "port": pg_port.parse::<u16>().unwrap(),
            "database": "postgres", "user": "postgres", "password": "", "ssl": false,
            "ssh": { "host": host, "port": port.parse::<u16>().unwrap(), "username": user, "privateKeyPath": key, "keepalive": 30 }
        });
        let config: crate::db::connection::AnyConnectionConfig = serde_json::from_value(cfg).unwrap();
        let before = logins();
        let r = super::execute_sql_on_conn(config, "SELECT 7 AS n").await.unwrap();
        assert_eq!(r.rows[0][0], serde_json::json!(7));
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert_eq!(logins(), before + 1, "the query went through one SSH login");
    }
}

#[cfg(test)]
mod pg_live_cell_tests {
    use serde_json::{json, Value};
    use sqlx::Row;

    /// Against Postgres (STROKE_TEST_PG_URL): every value read over the binary
    /// protocol shows as Postgres's own text for it (#458, #464, #465, #466).
    #[tokio::test]
    #[ignore]
    async fn live_postgres_cells_match_their_text() {
        let Ok(base) = std::env::var("STROKE_TEST_PG_URL") else { return };
        let pool = sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(&format!("{base}/postgres")).await.unwrap();
        sqlx::raw_sql(
            "CREATE EXTENSION IF NOT EXISTS hstore; CREATE EXTENSION IF NOT EXISTS ltree;
             DROP TABLE IF EXISTS stroke_cells; DROP TYPE IF EXISTS stroke_addr; DROP TYPE IF EXISTS stroke_name; DROP TYPE IF EXISTS stroke_mood;
             CREATE TYPE stroke_name AS (first_name varchar, last_name varchar);
             CREATE TYPE stroke_addr AS (who stroke_name, city text, n int);
             CREATE TYPE stroke_mood AS ENUM ('sad', 'happy');
             SET lc_monetary = 'C'; SET TIME ZONE 'Asia/Kolkata';",
        ).execute(&pool).await.unwrap();
        let exprs = [
            "ROW('Prabesh','Dangi')::stroke_name",
            "ROW(ROW('A, B','x\"y')::stroke_name, NULL, 3)::stroke_addr",
            "ARRAY[ROW('A','B')::stroke_name]",
            "'10.0.0.1/8'::inet", "'10.0.0.0/8'::cidr", "'::1'::inet", "'08:00:2b:01:02:03'::macaddr", "'08:00:2b:01:02:03:04:05'::macaddr8",
            "'[1,10)'::int4range", "'[2026-01-01,2026-02-01)'::daterange", "'{[1,3),[5,8)}'::int4multirange", "'empty'::int4range",
            "'(,5]'::int8range", "'[1.5,2.5]'::numrange",
            "'[2026-01-01 00:00,)'::tsrange",
            "'fat cat'::tsvector", "to_tsvector('english', 'the fat cats sat')", "'fat & !cat | (rat <-> mat)'::tsquery",
            "'<(0,0),5>'::circle", "'a=>1, b=>NULL'::hstore", "'a.b.c'::ltree", "'$.\"a\"[*] ? (@ > 1)'::jsonpath",
            "'(0,1)'::tid", "'10:20:10,14'::pg_snapshot", "'1 2'::int2vector", "'1 2'::oidvector",
            "'12:30:00+05:30'::timetz", "'12.50'::money", "'-1234567.89'::money",
            "'(1,2)'::point", "'(1,1),(0,0)'::box", "'{1,2,3}'::line", "'[(0,0),(1,1)]'::lseg", "'((0,0),(1,1),(2,0))'::path",
            "'[(0,0),(1,1)]'::path", "'((0,0),(1,1),(1,0))'::polygon",
            "'0044-03-15 BC'::date", "'0044-03-15 12:00 BC'::timestamp",
            "'infinity'::date", "'-infinity'::timestamp", "'infinity'::timestamptz", "'294276-12-31'::date",
            "'NaN'::float8", "'-Infinity'::float4", "'Infinity'::float8", "'NaN'::numeric", "'Infinity'::numeric", "'-Infinity'::numeric",
            "0.1::float4", "1.0000001::float4", "123.456::numeric(10,4)", "-0.0001::numeric", "1e30::numeric",
            "9007199254740993::int8", "'-9223372036854775808'::int8", "4294967295::oid",
            "'1 year 2 mons 3 days 04:05:06.789'::interval", "'-1 day -00:00:01'::interval",
            "'2026-06-01 12:00:00.123456'::timestamp", "'12:34:56.789'::time",
            "'happy'::stroke_mood", "B'10101'::bit(5)", "B'101'::varbit", "'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11'::uuid",
            "'<a>x</a>'::xml", "'{\"a\": [1, 2]}'::jsonb", "ARRAY[1,NULL,3]", "ARRAY[['a','b'],['c','d']]", "'{}'::int[]",
            "ARRAY['10.0.0.1'::inet]", "ARRAY['[1,2)'::int4range]",
            "'5'::xid8", "'0/16B3748'::pg_lsn", "'-1 year -1 mon -1 day'::interval",
        ];
        // Where the grid deliberately differs from psql: timestamptz in UTC
        // with chrono's spelling, bytea as text or a byte count, and reg*
        // types as their oid (a name needs a catalog lookup).
        let cell_style = [
            ("'0044-03-15 12:00+00 BC'::timestamptz", "0044-03-15 12:00:00 UTC BC"),
            ("'2026-06-01 12:00:00.123456+00'::timestamptz", "2026-06-01 12:00:00.123456 UTC"),
            ("'2026-06-01 12:00:00.5'::timestamp", "2026-06-01 12:00:00.500"),
            ("'[2026-01-01 00:00,2026-02-01 00:00)'::tstzrange", "[\"2025-12-31 18:30:00+00\",\"2026-01-31 18:30:00+00\")"),
            ("'abc'::bytea", "abc"), ("'\\x00ff'::bytea", "[2 bytes]"),
            ("'pg_class'::regclass", "1259"), ("'int4'::regtype", "23"),
        ];
        let mut bad = Vec::new();
        for (e, want) in cell_style {
            let row = sqlx::query(&format!("SELECT {e}")).fetch_one(&pool).await.unwrap();
            let got = super::cell_to_json(&row, 0);
            if got != json!(want) { bad.push(format!("{e}: got {got}, want {}", json!(want))); }
        }
        for e in exprs {
            // format('%s') is the type's output function, as psql shows it
            // (::text on inet adds the mask).
            let q = format!("SELECT {e} AS v, format('%s', {e}) AS t");
            let row = match sqlx::query(&q).fetch_one(&pool).await {
                Ok(r) => r,
                Err(err) => { bad.push(format!("{e}: query failed: {err}")); continue }
            };
            let got = super::cell_to_json(&row, 0);
            let text: String = row.get(1);
            let ok = match &got {
                Value::String(s) => *s == text,
                Value::Number(n) => n.to_string() == text || n.as_f64().zip(text.parse::<f64>().ok()).is_some_and(|(a, b)| a == b),
                Value::Bool(b) => text == if *b { "true" } else { "false" },
                Value::Null => false,
                // Arrays and JSON come back as JSON; check them by eye below.
                _ => { eprintln!("{e:60} -> {got}   (text {text})"); true }
            };
            if !ok { bad.push(format!("{e}: got {got}, Postgres says {}", json!(text))); }
        }
        assert!(bad.is_empty(), "\n{}", bad.join("\n"));
        sqlx::raw_sql("DROP TYPE stroke_addr; DROP TYPE stroke_name; DROP TYPE stroke_mood;").execute(&pool).await.unwrap();
    }

    /// A NaN or infinite cell shows as its name; editing it writes that name
    /// back, not an error or NULL (#466).
    #[tokio::test]
    #[ignore]
    async fn live_postgres_non_finite_edits_round_trip() {
        let Ok(base) = std::env::var("STROKE_TEST_PG_URL") else { return };
        let pool = sqlx::postgres::PgPoolOptions::new().max_connections(1).connect(&format!("{base}/postgres")).await.unwrap();
        sqlx::raw_sql("DROP TABLE IF EXISTS stroke_nan; CREATE TABLE stroke_nan (id int PRIMARY KEY, f float8, r real, n numeric);
                       INSERT INTO stroke_nan VALUES (1, 0, 0, 0);").execute(&pool).await.unwrap();
        // The column types as update_table_cell reads them (pg_type.typname).
        for (col, ty, v) in [("f", "float8", json!("NaN")), ("r", "float4", json!("-Infinity")), ("n", "numeric", json!("Infinity")),
                             ("n", "numeric", json!("12345678901234567890.123456789")), ("f", "float8", json!(0.1))] {
            let value = v;
            super::validate_typed_value(ty, &value).unwrap();
            let meta = super::PgColumnMeta { data_type: ty.into(), udt_schema: None, udt_name: None };
            let sql = format!("UPDATE stroke_nan SET {} WHERE id = $2", meta.set_assignment_sql(col).unwrap());
            let q = super::bind_cell_value(sqlx::query(&sql), ty, &value).unwrap();
            q.bind(1i32).execute(&pool).await.unwrap_or_else(|e| panic!("{col} = {value}: {e}"));
            let row = sqlx::query(&format!("SELECT \"{col}\" FROM stroke_nan")).fetch_one(&pool).await.unwrap();
            assert_eq!(super::cell_to_json(&row, 0), value, "{col}");
        }
        sqlx::raw_sql("DROP TABLE stroke_nan").execute(&pool).await.unwrap();

        // A bigint id past 2^53 reads as text and finds exactly its own row (#486).
        sqlx::raw_sql("DROP TABLE IF EXISTS stroke_big; CREATE TABLE stroke_big (id bigint PRIMARY KEY, v text);
                       INSERT INTO stroke_big VALUES (1234567890123456789, 'a'), (1234567890123456788, 'b');").execute(&pool).await.unwrap();
        let row = sqlx::query("SELECT id FROM stroke_big ORDER BY id DESC").fetch_one(&pool).await.unwrap();
        let id = super::cell_to_json(&row, 0);
        assert_eq!(id, json!("1234567890123456789"));
        super::validate_typed_value("int8", &id).unwrap();
        let q = super::bind_typed_value(sqlx::query("UPDATE stroke_big SET v = 'z' WHERE id = $1"), "int8", &id).unwrap();
        assert_eq!(q.execute(&pool).await.unwrap().rows_affected(), 1);
        let v: String = sqlx::query_scalar("SELECT v FROM stroke_big WHERE id = 1234567890123456789").fetch_one(&pool).await.unwrap();
        assert_eq!(v, "z");
        sqlx::raw_sql("DROP TABLE stroke_big").execute(&pool).await.unwrap();
    }
}
