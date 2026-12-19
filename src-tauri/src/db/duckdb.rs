use super::connection::DuckdbHandle;
use super::query::{ColumnInfo, ForeignKeyInfo, RowFilter, SqlResult, TableRows};
use super::schema::{ColumnStructureRow, IndexInfo, TableInfo};
use ::duckdb::types::{TimeUnit, Value as DuckValue, ValueRef};
use serde_json::Value;
use std::collections::HashMap;
use std::time::Instant;

// DuckDB's driver is synchronous; every entry point hops onto a blocking thread
// and holds the connection mutex only for that one statement.

/// Validate a freshly-opened handle.
pub async fn ping(handle: &DuckdbHandle) -> Result<(), String> {
    let h = handle.clone();
    run_blocking(h, move |conn| {
        conn.execute_batch("SELECT 1").map_err(|e| format!("DuckDB ping failed: {e}"))
    })
    .await
}

/// Run a closure against the locked connection on a blocking thread.
async fn run_blocking<T, F>(handle: DuckdbHandle, f: F) -> Result<T, String>
where
    F: FnOnce(&::duckdb::Connection) -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let conn = handle.lock().map_err(|_| "DuckDB connection lock poisoned".to_string())?;
        f(&conn)
    })
    .await
    .map_err(|e| format!("DuckDB task failed: {e}"))?
}

// ── Type conversion ──────────────────────────────────────────────────────────

fn valueref_to_json(v: ValueRef<'_>) -> Value {
    match v {
        ValueRef::Null => Value::Null,
        ValueRef::Boolean(b) => Value::Bool(b),
        ValueRef::TinyInt(n) => Value::from(n),
        ValueRef::SmallInt(n) => Value::from(n),
        ValueRef::Int(n) => Value::from(n),
        ValueRef::BigInt(n) => super::pg_wire::int_json(n),
        ValueRef::HugeInt(n) => Value::String(n.to_string()),
        ValueRef::UTinyInt(n) => Value::from(n),
        ValueRef::USmallInt(n) => Value::from(n),
        ValueRef::UInt(n) => Value::from(n),
        ValueRef::UBigInt(n) => super::pg_wire::uint_json(n),
        // Big integers as strings (#486), FLOAT through its shortest decimal
        // (#488), NaN/Infinity as their names rather than null (#466).
        ValueRef::Float(f) => super::pg_wire::f32_json(f),
        ValueRef::Double(f) => super::pg_wire::f64_json(f),
        ValueRef::Decimal(d) => Value::String(d.to_string()),
        ValueRef::Text(bytes) => {
            // Cap oversized text/JSON - a multi-MB cell shipped whole freezes
            // the webview (see sql_util::CELL_VALUE_CAP), same guard as the
            // other engines.
            let s = String::from_utf8_lossy(bytes);
            if s.len() > super::sql_util::CELL_VALUE_CAP {
                super::sql_util::oversize_cell("text", s.len(), s.as_bytes())
            } else {
                Value::String(s.into_owned())
            }
        }
        ValueRef::Blob(bytes) => Value::String(format!("<blob: {} bytes>", bytes.len())),
        ValueRef::Date32(days) => Value::String(fmt_date(days as i64)),
        ValueRef::Timestamp(unit, v) => Value::String(fmt_timestamp(unit, v)),
        ValueRef::Time64(unit, v) => Value::String(fmt_time(unit, v)),
        other => Value::String(format!("{other:?}")),
    }
}

fn json_to_duck(v: &Value) -> DuckValue {
    match v {
        Value::Null => DuckValue::Null,
        Value::Bool(b) => DuckValue::Boolean(*b),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                DuckValue::BigInt(i)
            } else {
                DuckValue::Double(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => DuckValue::Text(s.clone()),
        other => DuckValue::Text(other.to_string()),
    }
}

// ── Calendar helpers (chrono-free; days/secs since the Unix epoch) ─────────────

/// Howard Hinnant's civil-from-days algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn fmt_date(days: i64) -> String {
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Split a count of `unit`s into whole seconds + leftover nanoseconds.
fn to_secs_nanos(unit: TimeUnit, v: i64) -> (i64, i64) {
    match unit {
        TimeUnit::Second => (v, 0),
        TimeUnit::Millisecond => (v.div_euclid(1_000), v.rem_euclid(1_000) * 1_000_000),
        TimeUnit::Microsecond => (v.div_euclid(1_000_000), v.rem_euclid(1_000_000) * 1_000),
        TimeUnit::Nanosecond => (v.div_euclid(1_000_000_000), v.rem_euclid(1_000_000_000)),
    }
}

fn fmt_timestamp(unit: TimeUnit, v: i64) -> String {
    let (secs, ns) = to_secs_nanos(unit, v);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400);
    let (y, mo, d) = civil_from_days(days);
    let (h, mi, s) = (tod / 3600, (tod % 3600) / 60, tod % 60);
    if ns > 0 {
        format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}.{:06}", ns / 1000)
    } else {
        format!("{y:04}-{mo:02}-{d:02} {h:02}:{mi:02}:{s:02}")
    }
}

fn fmt_time(unit: TimeUnit, v: i64) -> String {
    let (secs, ns) = to_secs_nanos(unit, v);
    let tod = secs.rem_euclid(86_400);
    let (h, mi, s) = (tod / 3600, (tod % 3600) / 60, tod % 60);
    if ns > 0 {
        format!("{h:02}:{mi:02}:{s:02}.{:06}", ns / 1000)
    } else {
        format!("{h:02}:{mi:02}:{s:02}")
    }
}

// ── Core query helpers (run inside the lock) ──────────────────────────────────

/// Run a row-returning statement and collect columns + rows.
fn collect_rows(
    conn: &::duckdb::Connection,
    sql: &str,
    params: &[DuckValue],
) -> Result<(Vec<ColumnInfo>, Vec<Vec<Value>>), String> {
    let mut columns = Vec::new();
    let mut out: Vec<Vec<Value>> = Vec::new();
    for_each_row(conn, sql, params, |c| columns = c, |r| {
        out.push(r);
        true
    })?;
    Ok((columns, out))
}

/// Run `sql` and hand each row to `on_row` as it is read, after the columns to
/// `on_columns`. `on_row` returns false to stop reading.
fn for_each_row(
    conn: &::duckdb::Connection,
    sql: &str,
    params: &[DuckValue],
    on_columns: impl FnOnce(Vec<ColumnInfo>),
    on_row: impl FnMut(Vec<Value>) -> bool,
) -> Result<(), String> {
    for_each_row_in(conn, sql, params, false, on_columns, on_row)
}

/// `for_each_row` on DuckDB's streaming result: chunks are produced as they
/// are read, so DuckDB never holds the whole result either. For reads only
/// (streaming execution refuses DML that returns rows).
fn for_each_row_streaming(
    conn: &::duckdb::Connection,
    sql: &str,
    on_columns: impl FnOnce(Vec<ColumnInfo>),
    on_row: impl FnMut(Vec<Value>) -> bool,
) -> Result<(), String> {
    for_each_row_in(conn, sql, &[], true, on_columns, on_row)
}


/// DuckDB's SQL name for a column's logical type (the short aliases it accepts).
fn duck_type_name(id: ::duckdb::core::LogicalTypeId) -> String {
    use ::duckdb::core::LogicalTypeId as T;
    match id {
        T::Boolean => "boolean",
        T::Tinyint => "tinyint",
        T::Smallint => "smallint",
        T::Integer => "integer",
        T::Bigint => "bigint",
        T::Hugeint => "hugeint",
        T::UTinyint => "utinyint",
        T::USmallint => "usmallint",
        T::UInteger => "uinteger",
        T::UBigint => "ubigint",
        T::UHugeint => "uhugeint",
        T::Float => "float",
        T::Double => "double",
        T::Decimal => "decimal",
        T::Varchar => "varchar",
        T::Blob => "blob",
        T::Date => "date",
        T::Time => "time",
        T::TimeTZ => "timetz",
        T::Timestamp => "timestamp",
        T::TimestampS => "timestamp_s",
        T::TimestampMs => "timestamp_ms",
        T::TimestampNs => "timestamp_ns",
        T::TimestampTZ => "timestamptz",
        T::Interval => "interval",
        T::Uuid => "uuid",
        T::Enum => "enum",
        T::List => "list",
        T::Array => "array",
        T::Struct => "struct",
        T::Map => "map",
        T::Union => "union",
        T::Bit => "bit",
        T::Geometry => "geometry",
        _ => "",
    }
    .to_string()
}

fn is_spurious_interrupt(e: &str) -> bool {
    e.contains("INTERRUPT Error")
}

/// DuckDB race: when a worker thread fails, `Executor::PushError` sets the
/// context's `interrupted` flag, and a streaming fetch that checks the flag
/// first throws "Interrupted!" instead of the stored error
/// (`SimpleBufferedData::ExecuteTaskInternal`). The run's rows are already
/// spent, so the only way to the real message is to read the query again,
/// discarding its rows. Streamed queries are reads, so this repeats nothing
/// but the work. It gives up after two tries, or once Stop is pressed.
fn real_error(conn: &::duckdb::Connection, sql: &str, first: String, stop_pressed: impl Fn() -> bool) -> String {
    for _ in 0..2 {
        if stop_pressed() {
            break;
        }
        match for_each_row_streaming(conn, sql, |_| {}, |_| true) {
            Err(e) if is_spurious_interrupt(&e) => continue,
            Err(e) => return e,
            // Not reproducible (the error depended on timing or randomness).
            Ok(()) => break,
        }
    }
    first
}

fn for_each_row_in(
    conn: &::duckdb::Connection,
    sql: &str,
    params: &[DuckValue],
    streaming: bool,
    on_columns: impl FnOnce(Vec<ColumnInfo>),
    mut on_row: impl FnMut(Vec<Value>) -> bool,
) -> Result<(), String> {
    let mut stmt = conn.prepare(sql).map_err(|e| format!("DuckDB error: {e}"))?;

    // column_names()/column_count() panic before the statement is executed, so we
    // run query() first (it executes eagerly) and read metadata via rows.as_ref().
    //
    // Streaming: stream_arrow executes in DuckDB's streaming mode, and
    // raw_query reads that same result through the row API. Its own Arrow
    // iterator panics on a mid-stream error (fatal with panic=abort); the
    // row API returns the error instead.
    let mut rows = if streaming {
        drop(stmt.stream_arrow(::duckdb::params_from_iter(params.iter())).map_err(|e| format!("DuckDB error: {e}"))?);
        stmt.raw_query()
    } else {
        stmt.query(::duckdb::params_from_iter(params.iter())).map_err(|e| format!("DuckDB error: {e}"))?
    };

    let (col_names, col_count, col_types): (Vec<String>, usize, Vec<String>) = match rows.as_ref() {
        Some(s) => {
            let n = s.column_count();
            (s.column_names(), n, (0..n).map(|i| duck_type_name(s.column_logical_type(i).id())).collect())
        }
        None => (Vec::new(), 0, Vec::new()),
    };

    // Each column with DuckDB's name for its type; the grid's headers showed none.
    on_columns(col_names.into_iter().zip(col_types.into_iter().chain(std::iter::repeat(String::new()))).map(|(n, t)| ColumnInfo::new(n, t)).collect());
    while let Some(row) = rows.next().map_err(|e| format!("DuckDB row error: {e}"))? {
        let mut r = Vec::with_capacity(col_count);
        for i in 0..col_count {
            let vref = row.get_ref(i).map_err(|e| format!("DuckDB cell error: {e}"))?;
            r.push(valueref_to_json(vref));
        }
        if !on_row(r) {
            break;
        }
    }
    Ok(())
}

/// A second connection to the same database, for a transaction: DuckDB's
/// handle is one shared connection, and every other query would otherwise
/// have run inside the transaction.
pub async fn open_tx_conn(handle: &DuckdbHandle) -> Result<DuckdbHandle, String> {
    run_blocking(handle.clone(), |conn| {
        conn.try_clone()
            .map(|c| std::sync::Arc::new(std::sync::Mutex::new(c)))
            .map_err(|e| format!("DuckDB could not open a second connection: {e}"))
    })
    .await
}

/// One statement for its side effect (BEGIN, COMMIT, ROLLBACK).
pub async fn batch(handle: &DuckdbHandle, sql: &str) -> Result<(), String> {
    let sql = sql.to_string();
    run_blocking(handle.clone(), move |conn| conn.execute_batch(&sql).map_err(|e| format!("DuckDB error: {e}"))).await
}

/// Whether `sql` reads (and so has rows to stream).
pub(crate) fn reads(sql: &str) -> bool {
    is_read_query(sql)
}

fn is_read_query(sql: &str) -> bool {
    let head = super::sql_util::statement_head(sql);
    matches!(
        head.as_str(),
        "select" | "with" | "show" | "describe" | "desc" | "pragma" | "explain" | "values" | "table" | "from"
    )
}

fn quote_ident(ident: &str) -> String {
    super::sql_util::quote_double(ident)
}

/// Escape LIKE/ILIKE wildcards (`%`, `_`, `\`) so user input matches literally
/// (used with `ESCAPE '\'`).
fn escape_like(input: &str) -> String {
    super::sql_util::escape_like_backslash(input)
}

// ── Public API ─────────────────────────────────────────────────────────────────

/// `execute_sql` inside a transaction that is always rolled back, so nothing
/// the statement does is kept. For read-only callers (the MCP server at "Read
/// only"); DuckDB's DDL is transactional, so this covers schema changes too.
pub async fn execute_sql_readonly(handle: &DuckdbHandle, sql: &str) -> Result<SqlResult, String> {
    let h = handle.clone();
    let sql = sql.trim().to_string();
    let t0 = Instant::now();
    run_blocking(h, move |conn| {
        conn.execute_batch("BEGIN TRANSACTION").map_err(|e| format!("DuckDB error: {e}"))?;
        let out = collect_rows(conn, &sql, &[]).map(|(columns, rows)| {
            let row_count = Some(rows.len() as i64);
            SqlResult { columns, rows, row_count, message: None, query_ms: t0.elapsed().as_millis() as u64, sql: sql.clone() }
        });
        let _ = conn.execute_batch("ROLLBACK");
        out
    })
    .await
}

/// `execute_sql`, stoppable through DuckDB's own interrupt. The interrupt
/// handle is taken inside the run (the connection's lock is held for the whole
/// statement), and a Stop that comes before the statement starts skips it.
pub async fn execute_sql_cancellable(
    handle: &DuckdbHandle,
    sql: &str,
    cancel: tokio::sync::oneshot::Receiver<()>,
) -> Result<SqlResult, String> {
    #[derive(Default)]
    struct Slot {
        stopped: bool,
        interrupt: Option<std::sync::Arc<::duckdb::InterruptHandle>>,
    }
    let slot = std::sync::Arc::new(std::sync::Mutex::new(Slot::default()));
    let s = slot.clone();
    let arm = super::stop::Arm::new(cancel, move || {
        let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
        g.stopped = true;
        if let Some(h) = &g.interrupt {
            h.interrupt();
        }
    });
    let h = handle.clone();
    let sql = sql.trim().to_string();
    let t0 = Instant::now();
    let read = is_read_query(&sql);
    let result = run_blocking(h, move |conn| {
        {
            let mut g = slot.lock().unwrap_or_else(|e| e.into_inner());
            if g.stopped {
                return Err(super::query::QUERY_CANCELLED.into());
            }
            g.interrupt = Some(conn.interrupt_handle());
        }
        let out = run_on(conn, &sql, read, t0);
        slot.lock().unwrap_or_else(|e| e.into_inner()).interrupt = None;
        out
    })
    .await;
    let stopped = arm.disarm();
    match result {
        Err(_) if stopped => Err(super::query::QUERY_CANCELLED.into()),
        other => other,
    }
}

fn run_on(conn: &::duckdb::Connection, sql: &str, read: bool, t0: Instant) -> Result<SqlResult, String> {
    if read {
        let mut columns = Vec::new();
        let mut rows: Vec<Vec<Value>> = Vec::new();
        let mut budget = super::query::CollectBudget::default();
        let mut capped = false;
        for_each_row(conn, sql, &[], |c| columns = c, |r| {
            let fits = budget.take(&r);
            rows.push(r);
            capped = !fits;
            fits
        })?;
        let row_count = Some(rows.len() as i64);
        let message = capped.then(|| super::query::budget_message(rows.len()));
        Ok(SqlResult { columns, rows, row_count, message, query_ms: t0.elapsed().as_millis() as u64, sql: sql.to_string() })
    } else {
        let affected = conn.execute(sql, []).map_err(|e| format!("DuckDB error: {e}"))?;
        Ok(SqlResult {
            columns: vec![],
            rows: vec![],
            row_count: Some(affected as i64),
            message: Some(super::query::affected_message(sql, affected as i64)),
            query_ms: t0.elapsed().as_millis() as u64,
            sql: sql.to_string(),
        })
    }
}

/// One row-returning statement streamed into the console's sink as DuckDB
/// produces it. The driver is synchronous: the blocking thread reads rows and
/// sends them in batches over a small bounded channel, so it never runs far
/// ahead of the window, and a sink that fails (the window went away) stops it.
pub async fn stream_into(
    handle: &DuckdbHandle,
    sql: &str,
    sink: &mut super::query::RowSink,
    cancel: tokio::sync::oneshot::Receiver<()>,
) -> Result<SqlResult, String> {
    enum Msg {
        Columns(Vec<ColumnInfo>),
        Rows(Vec<Vec<Value>>),
    }
    const BATCH: usize = 1_000;
    let slot = std::sync::Arc::new(std::sync::Mutex::new((false, None::<std::sync::Arc<::duckdb::InterruptHandle>>)));
    let s = slot.clone();
    let arm = super::stop::Arm::new(cancel, move || {
        let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
        g.0 = true;
        if let Some(h) = &g.1 {
            h.interrupt();
        }
    });
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Msg>(8);
    let h = handle.clone();
    let sql_owned = sql.trim().to_string();
    let reader = run_blocking(h, move |conn| {
        {
            let mut g = slot.lock().unwrap_or_else(|e| e.into_inner());
            if g.0 {
                return Err(super::query::QUERY_CANCELLED.into());
            }
            g.1 = Some(conn.interrupt_handle());
        }
        let mut batch = Vec::with_capacity(BATCH);
        let out = for_each_row_streaming(
            conn,
            &sql_owned,
            |c| {
                let _ = tx.blocking_send(Msg::Columns(c));
            },
            |r| {
                batch.push(r);
                if batch.len() < BATCH {
                    return true;
                }
                tx.blocking_send(Msg::Rows(std::mem::replace(&mut batch, Vec::with_capacity(BATCH)))).is_ok()
            },
        );
        if out.is_ok() && !batch.is_empty() {
            let _ = tx.blocking_send(Msg::Rows(batch));
        }
        let stop_pressed = || slot.lock().unwrap_or_else(|e| e.into_inner()).0;
        let out = match out {
            Err(e) if is_spurious_interrupt(&e) && !stop_pressed() => Err(real_error(conn, &sql_owned, e, stop_pressed)),
            other => other,
        };
        slot.lock().unwrap_or_else(|e| e.into_inner()).1 = None;
        out
    });
    tokio::pin!(reader);
    let t0 = Instant::now();
    let mut columns = Vec::new();
    let mut total = 0usize;
    let mut sink_err: Option<String> = None;
    let mut reader_out: Option<Result<(), String>> = None;
    loop {
        tokio::select! {
            msg = rx.recv() => match msg {
                Some(Msg::Columns(c)) => columns = c,
                Some(Msg::Rows(rows)) => {
                    if sink_err.is_some() {
                        continue;
                    }
                    for r in rows {
                        if total == 0 {
                            if let Err(e) = sink.start(columns.clone()) { sink_err = Some(e); break; }
                        }
                        if let Err(e) = sink.push(r) { sink_err = Some(e); break; }
                        total += 1;
                    }
                    if sink_err.is_some() {
                        // Stop reading: the reader's next send fails.
                        rx.close();
                    }
                }
                None => break,
            },
            out = &mut reader, if reader_out.is_none() => reader_out = Some(out),
        }
    }
    let out = match reader_out {
        Some(o) => o,
        None => reader.await,
    };
    let stopped = arm.disarm();
    if let Some(e) = sink_err {
        return Err(e);
    }
    match out {
        Err(_) if stopped => return Err(super::query::QUERY_CANCELLED.into()),
        Err(e) => return Err(e),
        Ok(()) => {}
    }
    if total > 0 {
        sink.finish()?;
    }
    Ok(SqlResult { columns, rows: vec![], row_count: Some(total as i64), message: None, query_ms: t0.elapsed().as_millis() as u64, sql: sql.to_string() })
}

pub async fn execute_sql(handle: &DuckdbHandle, sql: &str) -> Result<SqlResult, String> {
    let h = handle.clone();
    let sql = sql.trim().to_string();
    let t0 = Instant::now();
    let read = is_read_query(&sql);

    run_blocking(h, move |conn| {
        if read {
            let (columns, rows) = collect_rows(conn, &sql, &[])?;
            let row_count = Some(rows.len() as i64);
            Ok(SqlResult { columns, rows, row_count, message: None, query_ms: t0.elapsed().as_millis() as u64, sql: sql.clone() })
        } else {
            let affected = conn.execute(&sql, []).map_err(|e| format!("DuckDB error: {e}"))?;
            Ok(SqlResult {
                columns: vec![],
                rows: vec![],
                row_count: Some(affected as i64),
                message: Some(super::query::affected_message(&sql, affected as i64)),
                query_ms: t0.elapsed().as_millis() as u64,
                sql: sql.clone(),
            })
        }
    })
    .await
}

pub async fn list_tables(handle: &DuckdbHandle) -> Result<Vec<TableInfo>, String> {
    let h = handle.clone();
    run_blocking(h, move |conn| {
        let (_c, rows) = collect_rows(
            conn,
            // DuckDB keeps no creation time; its object ids grow as objects are
            // made, so they give the creation order.
            "SELECT t.table_name, t.table_type, o.oid FROM information_schema.tables t \
             LEFT JOIN (SELECT table_name AS n, table_oid AS oid FROM duckdb_tables() WHERE schema_name = 'main' \
                        UNION ALL SELECT view_name, view_oid FROM duckdb_views() WHERE schema_name = 'main') o \
               ON o.n = t.table_name \
             WHERE t.table_schema = 'main' ORDER BY t.table_name",
            &[],
        )?;
        let mut tables = Vec::new();
        for row in &rows {
            let name = match row.first().and_then(|v| v.as_str()) {
                Some(n) => n.to_string(),
                None => continue,
            };
            let ttype = row.get(1).and_then(|v| v.as_str()).unwrap_or("BASE TABLE");
            let kind = if ttype.eq_ignore_ascii_case("VIEW") { "view" } else { "table" };
            // views → 0; base tables get -1 as a "needs count" sentinel, filled below.
            let row_count = if kind == "view" { 0 } else { -1 };
            let create_order = row.get(2).and_then(|v| v.as_i64());
            tables.push(TableInfo { name, kind: kind.to_string(), row_count, rls_enabled: None, created_at: None, create_order, system: None });
        }

        // Batch all COUNT(*)s into one UNION ALL statement per chunk instead of a
        // separate query per table (the whole list runs under a single lock).
        const COUNT_BATCH: usize = 200;
        let count_idx: Vec<usize> = tables
            .iter()
            .enumerate()
            .filter(|(_, t)| t.row_count < 0)
            .map(|(i, _)| i)
            .collect();
        for chunk in count_idx.chunks(COUNT_BATCH) {
            let sql = chunk
                .iter()
                .map(|&i| format!("SELECT count(*) FROM {}", quote_ident(&tables[i].name)))
                .collect::<Vec<_>>()
                .join(" UNION ALL ");
            match collect_rows(conn, &sql, &[]) {
                Ok((_, r)) if r.len() == chunk.len() => {
                    for (&i, row) in chunk.iter().zip(r.iter()) {
                        tables[i].row_count =
                            row.first().and_then(json_to_i64).unwrap_or(0);
                    }
                }
                _ => {
                    for &i in chunk {
                        let one = format!("SELECT count(*) FROM {}", quote_ident(&tables[i].name));
                        tables[i].row_count = collect_rows(conn, &one, &[])
                            .ok()
                            .and_then(|(_, r)| r.first().and_then(|row| row.first()).and_then(json_to_i64))
                            .unwrap_or(0);
                    }
                }
            }
        }
        Ok(tables)
    })
    .await
}

/// Indexes: the PRIMARY KEY and UNIQUE constraints (DuckDB backs each with an
/// ART index that `duckdb_indexes()` does not list) and every CREATE INDEX,
/// with its columns. One statement for the database.
const DUCK_INDEXES_SQL: &str = "\
    SELECT table_name, \
           coalesce(constraint_name, table_name || CASE WHEN constraint_type = 'PRIMARY KEY' THEN '_pkey' ELSE '_' || list_aggregate(constraint_column_names, 'string_agg', '_') || '_key' END) AS name, \
           list_aggregate(constraint_column_names, 'string_agg', ', ') AS cols, \
           true AS is_unique, constraint_type = 'PRIMARY KEY' AS is_primary, 'art' AS kind \
    FROM duckdb_constraints() \
    WHERE schema_name = 'main' AND database_name = current_database() AND constraint_type IN ('PRIMARY KEY', 'UNIQUE') \
    UNION ALL \
    SELECT table_name, index_name, CAST(expressions AS VARCHAR), is_unique, false, 'art' \
    FROM duckdb_indexes() \
    WHERE schema_name = 'main' AND database_name = current_database() \
    ORDER BY 1, 5 DESC, 2";

/// `duckdb_indexes().expressions` reads `[a, "b c"]`: the column list inside.
fn index_expr_columns(s: &str) -> String {
    s.trim().trim_start_matches('[').trim_end_matches(']').replace('"', "").replace('\'', "")
}

pub async fn list_indexes(handle: &DuckdbHandle) -> Result<Vec<IndexInfo>, String> {
    let h = handle.clone();
    run_blocking(h, move |conn| {
        let (_c, rows) = collect_rows(conn, DUCK_INDEXES_SQL, &[])?;
        Ok(rows
            .iter()
            .filter_map(|r| {
                Some(IndexInfo {
                    table_name: r.first()?.as_str()?.to_string(),
                    name: r.get(1)?.as_str()?.to_string(),
                    columns: index_expr_columns(r.get(2).and_then(|v| v.as_str()).unwrap_or("")),
                    is_unique: r.get(3).and_then(|v| v.as_bool()).unwrap_or(false),
                    is_primary: r.get(4).and_then(|v| v.as_bool()).unwrap_or(false),
                    index_type: "art".to_string(),
                    condition: None,
                    comment: None,
                })
            })
            .collect())
    })
    .await
}

/// Every column with its declared type, whether it is in the primary key, and
/// the foreign key it belongs to (matched by position, so each column of a
/// composite key points at its own referenced column).
const DUCK_COLUMNS_SQL: &str = "\
    WITH fk AS ( \
        SELECT table_name, constraint_name, referenced_table, \
               unnest(constraint_column_names) AS col, unnest(referenced_column_names) AS ref_col \
        FROM duckdb_constraints() \
        WHERE schema_name = 'main' AND database_name = current_database() AND constraint_type = 'FOREIGN KEY' \
    ), pk AS ( \
        SELECT table_name, unnest(constraint_column_names) AS col \
        FROM duckdb_constraints() \
        WHERE schema_name = 'main' AND database_name = current_database() AND constraint_type = 'PRIMARY KEY' \
    ) \
    SELECT c.table_name, c.column_index, c.column_name, c.data_type, c.is_nullable, c.column_default, \
           pk.col IS NOT NULL AS is_pk, \
           CASE WHEN fk.col IS NULL THEN NULL ELSE 'main.' || fk.referenced_table || '.' || fk.ref_col END AS fk_ref, \
           fk.constraint_name, c.comment \
    FROM duckdb_columns() c \
    LEFT JOIN pk ON pk.table_name = c.table_name AND pk.col = c.column_name \
    LEFT JOIN (SELECT DISTINCT ON (table_name, col) * FROM fk) fk ON fk.table_name = c.table_name AND fk.col = c.column_name \
    WHERE c.schema_name = 'main' AND c.database_name = current_database()";

fn columns_from_rows(rows: &[Vec<Value>]) -> Vec<(String, ColumnStructureRow)> {
    rows.iter()
        .enumerate()
        .filter_map(|(i, r)| {
            let table = r.first()?.as_str()?.to_string();
            let name = r.get(2)?.as_str()?.to_string();
            let text = |k: usize| r.get(k).and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(String::from);
            Some((
                table,
                ColumnStructureRow {
                    ordinal_position: r.get(1).and_then(json_to_i64).unwrap_or((i + 1) as i64) as i32,
                    name,
                    data_type: text(3).unwrap_or_default(),
                    is_nullable: r.get(4).and_then(|v| v.as_bool()).unwrap_or(true),
                    column_default: text(5),
                    is_primary_key: r.get(6).and_then(|v| v.as_bool()).unwrap_or(false),
                    foreign_key: text(7),
                    fk_constraint_name: text(8),
                    comment: text(9),
                },
            ))
        })
        .collect()
}

pub async fn get_column_structure(handle: &DuckdbHandle, table: &str) -> Result<Vec<ColumnStructureRow>, String> {
    let h = handle.clone();
    let table = table.to_string();
    run_blocking(h, move |conn| {
        let sql = format!("{DUCK_COLUMNS_SQL} AND c.table_name = ? ORDER BY c.column_index");
        let (_c, rows) = collect_rows(conn, &sql, &[DuckValue::Text(table.clone())])?;
        Ok(columns_from_rows(&rows).into_iter().map(|(_, c)| c).collect())
    })
    .await
}

/// Every table's columns, in one statement.
pub async fn schema_column_structure(handle: &DuckdbHandle) -> Result<Vec<super::schema::TableColumnStructure>, String> {
    let h = handle.clone();
    run_blocking(h, move |conn| {
        let sql = format!("{DUCK_COLUMNS_SQL} ORDER BY c.table_name, c.column_index");
        let (_c, rows) = collect_rows(conn, &sql, &[])?;
        let mut out: Vec<super::schema::TableColumnStructure> = Vec::new();
        for (table, col) in columns_from_rows(&rows) {
            match out.last_mut() {
                Some(last) if last.table == table => last.columns.push(col),
                _ => out.push(super::schema::TableColumnStructure { table, columns: vec![col] }),
            }
        }
        Ok(out)
    })
    .await
}

pub async fn get_ddl(handle: &DuckdbHandle, table: &str) -> Result<String, String> {
    let h = handle.clone();
    let table = table.to_string();
    run_blocking(h, move |conn| {
        let ddl = collect_rows(
            conn,
            "SELECT sql FROM duckdb_tables() WHERE table_name = ? AND schema_name = 'main'",
            &[DuckValue::Text(table.clone())],
        )
        .ok()
        .and_then(|(_, r)| r.first().and_then(|row| row.first()).and_then(|v| v.as_str()).map(String::from))
        .unwrap_or_default();
        Ok(ddl)
    })
    .await
}

/// Primary-key columns for a table (empty if none).
/// `constraint_column_names` is a LIST, so unnest it to one scalar row per column.
fn primary_key(conn: &::duckdb::Connection, table: &str) -> Vec<String> {
    let res = collect_rows(
        conn,
        "SELECT unnest(constraint_column_names) AS col FROM duckdb_constraints() \
         WHERE table_name = ? AND schema_name = 'main' AND constraint_type = 'PRIMARY KEY'",
        &[DuckValue::Text(table.to_string())],
    );
    match res {
        Ok((_, rows)) => rows.iter().filter_map(|r| r.first().and_then(|v| v.as_str()).map(String::from)).collect(),
        Err(_) => Vec::new(),
    }
}

pub async fn get_table_rows(
    handle: &DuckdbHandle,
    table: &str,
    limit: i64,
    offset: i64,
    search: Option<String>,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    filters: Option<Vec<RowFilter>>,
    // When false, skip the primary-key lookup - the frontend keeps it across
    // repeat fetches (pagination/sort/filter). The column list is still fetched
    // because sort-column validation depends on it.
    include_meta: bool,
) -> Result<TableRows, String> {
    let h = handle.clone();
    let table = table.to_string();
    let t0 = Instant::now();

    run_blocking(h, move |conn| {
        let tq = quote_ident(&table);
        let cols = {
            let (_c, rows) = collect_rows(
                conn,
                "SELECT column_name FROM duckdb_columns() WHERE table_name = ? AND schema_name = 'main' ORDER BY column_index",
                &[DuckValue::Text(table.clone())],
            )?;
            rows.iter().filter_map(|r| r.first().and_then(|v| v.as_str()).map(String::from)).collect::<Vec<_>>()
        };

        let (where_clause, params) = build_where(&cols, search.as_deref(), filters.as_deref());

        let count_sql = format!("SELECT count(*) FROM {tq}{where_clause}");
        let total = collect_rows(conn, &count_sql, &params)?
            .1
            .first()
            .and_then(|r| r.first())
            .and_then(json_to_i64)
            .unwrap_or(0);

        let order = match sort_column.as_deref() {
            Some(c) if !c.trim().is_empty() && cols.iter().any(|k| k == c) => {
                let dir = if sort_direction.as_deref().map(|d| d.eq_ignore_ascii_case("desc")).unwrap_or(false) {
                    "DESC"
                } else {
                    "ASC"
                };
                format!(" ORDER BY {} {dir}", quote_ident(c))
            }
            _ => String::new(),
        };

        let data_sql = format!("SELECT * FROM {tq}{where_clause}{order} LIMIT {limit} OFFSET {offset}");
        let (columns, rows) = collect_rows(conn, &data_sql, &params)?;

        Ok(TableRows {
        // Preview fetching is a Postgres path (pg_stats + pg_column_size).
        preview_columns: Vec::new(),
            columns,
            rows,
            total,
            query_ms: t0.elapsed().as_millis() as u64,
            primary_key: if include_meta { primary_key(conn, &table) } else { Vec::new() },
            foreign_keys: Vec::<ForeignKeyInfo>::new(),
            sql: format!("{data_sql}\n{count_sql}"),
        })
    })
    .await
}

/// Build a parameterized WHERE clause from the global search box + structured filters.
fn build_where(
    cols: &[String],
    search: Option<&str>,
    filters: Option<&[RowFilter]>,
) -> (String, Vec<DuckValue>) {
    let known: std::collections::HashSet<&str> = cols.iter().map(|s| s.as_str()).collect();
    let mut clauses: Vec<String> = Vec::new();
    let mut params: Vec<DuckValue> = Vec::new();

    if let Some(q) = search.map(str::trim).filter(|s| !s.is_empty()) {
        let ors: Vec<String> = cols
            .iter()
            .map(|c| {
                params.push(DuckValue::Text(format!("%{}%", escape_like(q))));
                format!("CAST({} AS VARCHAR) ILIKE ? ESCAPE '\\'", quote_ident(c))
            })
            .collect();
        if !ors.is_empty() {
            clauses.push(format!("({})", ors.join(" OR ")));
        }
    }

    for f in filters.unwrap_or(&[]) {
        // Typed SQL filter. Already checked in `query::validate_raw_filters`
        // before this builder runs; an error here can't happen, and nothing is
        // dropped silently.
        if f.op == super::sql_util::RAW_SQL_FILTER_OP {
            let raw = f.value.as_deref().unwrap_or("");
            if let Ok(Some(expr)) = super::sql_util::raw_where_expr(raw, super::sql_util::RawFilterDialect::Duckdb) {
                clauses.push(expr);
            }
            continue;
        }
        if !known.contains(f.column.as_str()) {
            continue;
        }
        let col = quote_ident(&f.column);
        let v = f.value.clone().unwrap_or_default();
        let clause = match f.op.as_str() {
            // No CAST for eq/ne: bind the value and let DuckDB coerce types, so numeric
            // equality compares natively (05 == 5) and typed indexes stay usable.
            "=" | "eq" => { params.push(DuckValue::Text(v)); format!("{col} = ?") }
            "!=" | "ne" | "neq" => { params.push(DuckValue::Text(v)); format!("{col} != ?") }
            ">" | "gt" => { params.push(DuckValue::Text(v)); format!("{col} > ?") }
            ">=" | "gte" => { params.push(DuckValue::Text(v)); format!("{col} >= ?") }
            "<" | "lt" => { params.push(DuckValue::Text(v)); format!("{col} < ?") }
            "<=" | "lte" => { params.push(DuckValue::Text(v)); format!("{col} <= ?") }
            "contains" => { params.push(DuckValue::Text(format!("%{}%", escape_like(&v)))); format!("CAST({col} AS VARCHAR) ILIKE ? ESCAPE '\\'") }
            "not_contains" => { params.push(DuckValue::Text(format!("%{}%", escape_like(&v)))); format!("({col} IS NULL OR NOT (CAST({col} AS VARCHAR) ILIKE ? ESCAPE '\\'))") }
            "starts_with" => { params.push(DuckValue::Text(format!("{}%", escape_like(&v)))); format!("CAST({col} AS VARCHAR) ILIKE ? ESCAPE '\\'") }
            "ends_with" => { params.push(DuckValue::Text(format!("%{}", escape_like(&v)))); format!("CAST({col} AS VARCHAR) ILIKE ? ESCAPE '\\'") }
            "between" => {
                let mut parts = v.splitn(2, ',');
                let from = parts.next().unwrap_or("").trim().to_string();
                let to = parts.next().unwrap_or("").trim().to_string();
                params.push(DuckValue::Text(from));
                params.push(DuckValue::Text(to));
                format!("{col} BETWEEN ? AND ?")
            }
            "is_null" => format!("{col} IS NULL"),
            "is_not_null" => format!("{col} IS NOT NULL"),
            _ => continue,
        };
        clauses.push(clause);
    }

    if clauses.is_empty() {
        (String::new(), params)
    } else {
        (format!(" WHERE {}", clauses.join(" AND ")), params)
    }
}

// ── Row editing ────────────────────────────────────────────────────────────────

pub async fn update_table_cell(
    handle: &DuckdbHandle,
    table: &str,
    primary_key: HashMap<String, Value>,
    column: &str,
    value: &Value,
) -> Result<(), String> {
    if primary_key.is_empty() {
        return Err("Cannot update row: table has no primary key".into());
    }
    let h = handle.clone();
    let (table, column, value) = (table.to_string(), column.to_string(), value.clone());
    run_blocking(h, move |conn| {
        let mut params: Vec<DuckValue> = vec![json_to_duck(&value)];
        let (where_sql, pk_params) = pk_where(&primary_key);
        params.extend(pk_params);
        let sql = format!("UPDATE {} SET {} = ?{}", quote_ident(&table), quote_ident(&column), where_sql);
        let n = conn
            .execute(&sql, ::duckdb::params_from_iter(params.iter()))
            .map_err(|e| format!("DuckDB update failed: {e}"))?;
        if n == 0 {
            return Err("No row updated (row may have changed)".into());
        }
        Ok(())
    })
    .await
}

pub async fn insert_table_row(
    handle: &DuckdbHandle,
    table: &str,
    values: HashMap<String, Value>,
) -> Result<Vec<Value>, String> {
    let h = handle.clone();
    let table = table.to_string();
    run_blocking(h, move |conn| {
        let cols: Vec<String> = values.keys().cloned().collect();
        let placeholders = vec!["?"; cols.len()].join(", ");
        let col_list = cols.iter().map(|c| quote_ident(c)).collect::<Vec<_>>().join(", ");
        let params: Vec<DuckValue> = cols.iter().map(|c| json_to_duck(&values[c])).collect();
        let sql = format!(
            "INSERT INTO {} ({col_list}) VALUES ({placeholders}) RETURNING *",
            quote_ident(&table)
        );
        let (_c, rows) = collect_rows(conn, &sql, &params)?;
        Ok(rows.into_iter().next().unwrap_or_default())
    })
    .await
}

pub async fn delete_table_rows(
    handle: &DuckdbHandle,
    table: &str,
    primary_keys: Vec<HashMap<String, Value>>,
) -> Result<u64, String> {
    if primary_keys.is_empty() {
        return Ok(0);
    }
    let h = handle.clone();
    let table = table.to_string();
    run_blocking(h, move |conn| {
        let mut deleted = 0u64;
        for pk in &primary_keys {
            if pk.is_empty() {
                return Err("Cannot delete rows: table has no primary key".into());
            }
            let (where_sql, params) = pk_where(pk);
            let sql = format!("DELETE FROM {}{}", quote_ident(&table), where_sql);
            deleted += conn
                .execute(&sql, ::duckdb::params_from_iter(params.iter()))
                .map_err(|e| format!("DuckDB delete failed: {e}"))? as u64;
        }
        Ok(deleted)
    })
    .await
}

/// Build a ` WHERE col1 = ? AND col2 = ?` clause + params from a primary-key map.
fn pk_where(pk: &HashMap<String, Value>) -> (String, Vec<DuckValue>) {
    let mut clauses = Vec::new();
    let mut params = Vec::new();
    for (col, val) in pk {
        clauses.push(format!("{} = ?", quote_ident(col)));
        params.push(json_to_duck(val));
    }
    (format!(" WHERE {}", clauses.join(" AND ")), params)
}

// ── Helpers ──────────────────────────────────────────────────────────────────

fn json_to_i64(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok()))
}

#[cfg(test)]
mod tests {

    /// Values a JSON number can't carry exactly ship as text (#486, #488, #466).
    #[tokio::test]
    async fn numbers_keep_their_value() {
        let h: DuckdbHandle = std::sync::Arc::new(std::sync::Mutex::new(duckdb::Connection::open_in_memory().unwrap()));
        let r = execute_sql(&h, "SELECT 1234567890123456789::BIGINT AS a, 18446744073709551615::UBIGINT AS b, 42::BIGINT AS c, \
                                 0.1::FLOAT AS d, 'NaN'::DOUBLE AS e, '-inf'::FLOAT AS f").await.unwrap();
        assert_eq!(r.rows[0], vec![
            serde_json::json!("1234567890123456789"), serde_json::json!("18446744073709551615"), serde_json::json!(42),
            serde_json::json!(0.1), serde_json::json!("NaN"), serde_json::json!("-Infinity"),
        ]);
    }

    /// A transaction lives on its own connection: the shared one (grid,
    /// sidebar) never sees uncommitted rows, and ROLLBACK throws them away.
    #[tokio::test]
    async fn tx_conn_isolates_and_rolls_back() {
        let shared: DuckdbHandle = std::sync::Arc::new(std::sync::Mutex::new(duckdb::Connection::open_in_memory().unwrap()));
        batch(&shared, "CREATE TABLE t (id INTEGER)").await.unwrap();
        let tx = open_tx_conn(&shared).await.unwrap();
        batch(&tx, "BEGIN TRANSACTION").await.unwrap();
        batch(&tx, "INSERT INTO t VALUES (1)").await.unwrap();
        let inside = execute_sql(&tx, "SELECT count(*) AS n FROM t").await.unwrap();
        assert_eq!(inside.rows[0][0], serde_json::json!(1));
        let outside = execute_sql(&shared, "SELECT count(*) AS n FROM t").await.unwrap();
        assert_eq!(outside.rows[0][0], serde_json::json!(0));
        batch(&tx, "ROLLBACK").await.unwrap();
        let after = execute_sql(&shared, "SELECT count(*) AS n FROM t").await.unwrap();
        assert_eq!(after.rows[0][0], serde_json::json!(0));
    }

    use super::*;
    use std::sync::{Arc, Mutex};

    fn handle() -> DuckdbHandle {
        Arc::new(Mutex::new(::duckdb::Connection::open_in_memory().unwrap()))
    }

    #[tokio::test]
    async fn tables_carry_their_creation_order() {
        let h = handle();
        for sql in ["CREATE TABLE zeta (id INTEGER)", "CREATE TABLE alpha (id INTEGER)", "CREATE VIEW mid AS SELECT 1 AS x"] {
            execute_sql(&h, sql).await.unwrap();
        }
        let tables = list_tables(&h).await.unwrap();
        let order = |n: &str| tables.iter().find(|t| t.name == n).and_then(|t| t.create_order);
        let (z, a, m) = (order("zeta").unwrap(), order("alpha").unwrap(), order("mid").unwrap());
        // Listed by name, ordered by creation: zeta first, then alpha, then the view.
        assert!(z < a && a < m, "zeta {z}, alpha {a}, mid {m}");
        assert_eq!(tables.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), ["alpha", "mid", "zeta"]);
    }

    /// The tree's catalog reads: declared types, keys from duckdb_constraints
    /// (composite foreign keys matched column by column), and PRIMARY KEY /
    /// UNIQUE constraints listed with the CREATE INDEX ones.
    #[tokio::test]
    async fn tree_catalog_keys_indexes_and_types() {
        let h = handle();
        for sql in [
            "CREATE TABLE orgs (a INTEGER, b INTEGER, name VARCHAR(40), PRIMARY KEY (a, b))",
            "CREATE TYPE mood AS ENUM ('ok', 'sad')",
            "CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR UNIQUE, bal DECIMAL(10,2), tags VARCHAR[], m mood, meta JSON)",
            "CREATE TABLE members (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id), oa INTEGER, ob INTEGER, \
               FOREIGN KEY (oa, ob) REFERENCES orgs(a, b))",
            "CREATE INDEX members_user_idx ON members(user_id)",
        ] {
            execute_sql(&h, sql).await.unwrap();
        }
        let all = schema_column_structure(&h).await.unwrap();
        assert_eq!(all.iter().map(|t| t.table.as_str()).collect::<Vec<_>>(), ["members", "orgs", "users"]);
        let users = &all[2].columns;
        let ty = |n: &str| users.iter().find(|c| c.name == n).unwrap().data_type.clone();
        assert_eq!(ty("bal"), "DECIMAL(10,2)");
        assert_eq!(ty("tags"), "VARCHAR[]");
        assert_eq!(ty("m"), "ENUM('ok', 'sad')");
        assert!(users[0].is_primary_key && !users[1].is_primary_key);
        let members = get_column_structure(&h, "members").await.unwrap();
        let col = |n: &str| members.iter().find(|c| c.name == n).unwrap();
        assert_eq!(col("user_id").foreign_key.as_deref(), Some("main.users.id"));
        assert_eq!(col("oa").foreign_key.as_deref(), Some("main.orgs.a"));
        assert_eq!(col("ob").foreign_key.as_deref(), Some("main.orgs.b"));
        assert_eq!(col("oa").fk_constraint_name, col("ob").fk_constraint_name);
        let orgs = &all[1].columns;
        assert!(orgs.iter().filter(|c| c.is_primary_key).count() == 2);

        let idx = list_indexes(&h).await.unwrap();
        let of = |t: &str| idx.iter().filter(|i| i.table_name == t).collect::<Vec<_>>();
        let m = of("members");
        assert!(m.iter().any(|i| i.is_primary && i.columns == "id"), "{m:?}");
        assert!(m.iter().any(|i| i.name == "members_user_idx" && i.columns == "user_id" && !i.is_unique), "{m:?}");
        assert!(of("orgs").iter().any(|i| i.is_primary && i.columns == "a, b"));
        assert!(of("users").iter().any(|i| !i.is_primary && i.is_unique && i.columns == "email"));
    }

    #[tokio::test]
    async fn introspection_roundtrip() {
        let h = handle();
        execute_sql(&h, "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, born DATE)")
            .await
            .unwrap();
        execute_sql(&h, "INSERT INTO users VALUES (1, 'ada', DATE '1815-12-10'), (2, 'alan', DATE '1912-06-23')")
            .await
            .unwrap();

        // list_tables must surface the new table with a real row count.
        let tables = list_tables(&h).await.unwrap();
        assert!(tables.iter().any(|t| t.name == "users" && t.row_count == 2), "tables: {tables:?}");

        // columns
        let cols = get_column_structure(&h, "users").await.unwrap();
        assert_eq!(cols.len(), 3, "cols: {cols:?}");
        assert_eq!(cols[0].name, "id");

        // primary key + row browsing
        let rows = get_table_rows(&h, "users", 10, 0, None, None, None, None, true).await.unwrap();
        assert_eq!(rows.total, 2);
        assert_eq!(rows.rows.len(), 2);
        assert_eq!(rows.primary_key, vec!["id".to_string()], "pk: {:?}", rows.primary_key);
        // the DATE column must render as an ISO string, not a debug blob
        let date_cell = &rows.rows[0][2];
        assert!(date_cell.as_str().map(|s| s.starts_with("18")).unwrap_or(false), "date: {date_cell:?}");

        // indexes (PK shows up as an ART index in duckdb_indexes or not at all - must not error)
        let _ = list_indexes(&h).await.unwrap();

        // editing
        update_table_cell(&h, "users", HashMap::from([("id".into(), Value::from(1))]), "name", &Value::from("ada2"))
            .await
            .unwrap();
        let deleted = delete_table_rows(&h, "users", vec![HashMap::from([("id".into(), Value::from(2))])])
            .await
            .unwrap();
        assert_eq!(deleted, 1);
        let after = get_table_rows(&h, "users", 10, 0, None, None, None, None, true).await.unwrap();
        assert_eq!(after.total, 1);
    }
}
