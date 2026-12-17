/*!
Backup and restore for all supported database engines.

Export produces a plain SQL script that can be re-executed to restore.
Options control which object types are included (schema DDL, data, sequences,
enums, functions, triggers, views).

Speed notes (why the code is shaped the way it is):

- The dump streams straight to a buffered file when the caller names one, so
  a large backup never sits in memory and never crosses IPC as one string.
- Postgres data is `COPY … TO STDOUT` passed through byte for byte and written
  as pg_dump-style `COPY … FROM stdin` blocks; restore feeds them back with
  `COPY … FROM STDIN`. Tables are copied on a small pool of connections that
  share one exported snapshot, so the dump is still a single consistent view.
- MySQL / SQLite / D1 rows go out as multi-row INSERTs, not one per row.
- Restore runs batches of INSERTs per round trip inside one transaction and
  only falls back to statement-by-statement when a batch fails, so a single
  bad row is still reported on its own.
- Progress is a per-table event, throttled while a table is being copied.
*/

use crate::db::connection::Db;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use futures::{StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use sqlx::{Column, Executor, Row, TypeInfo};
use tauri::{AppHandle, Emitter};

use super::connection::{require_conn, ActiveConnection};

/// Cooperative cancel flag for the in-flight backup/restore. The frontend sets
/// it via `backup_cancel`; the export/import loops poll it and stop early.
/// Only one backup/restore runs at a time in the UI, so a single flag suffices.
static BACKUP_CANCELLED: AtomicBool = AtomicBool::new(false);

pub(crate) fn reset_cancel() { BACKUP_CANCELLED.store(false, Ordering::SeqCst); }
fn is_cancelled() -> bool { BACKUP_CANCELLED.load(Ordering::SeqCst) }

/// Request cancellation of the running backup/restore. The loops stop at the
/// next table/statement boundary and return the work completed so far.
#[tauri::command]
pub fn backup_cancel() {
    BACKUP_CANCELLED.store(true, Ordering::SeqCst);
}

/// How often a long-running table or restore reports progress.
const PROGRESS_EVERY: Duration = Duration::from_millis(200);
/// Tables copied at once on Postgres. Each takes a pool connection (plus one
/// that holds the shared snapshot), so this leaves room for the rest of the app.
const PG_PARALLEL: usize = 3;
/// MySQL pools are 4 wide; two workers keep two free for the UI.
const MYSQL_PARALLEL: usize = 2;
/// Target size of one multi-row INSERT. Well under MySQL's default
/// max_allowed_packet (4-64 MB depending on version).
const INSERT_BATCH_BYTES: usize = 1 << 20;
/// D1 rejects statements over 100 KB, and SQLite dumps are often replayed into
/// D1, so the SQLite family stays under that.
const SQLITE_BATCH_BYTES: usize = 90 * 1024;
/// Restore: INSERTs sent per round trip.
const RESTORE_BATCH_BYTES: usize = 4 << 20;
const RESTORE_BATCH_STMTS: usize = 1000;

// ── Public types ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    /// The script, when no `path` was given. Empty when it went to a file.
    pub sql: String,
    pub table_count: usize,
    pub row_count: usize,
    /// True when the run stopped at a cancel request, so `sql` covers only the
    /// objects reached before it. The script is a partial dump and must not be
    /// offered as a usable backup. A file export deletes its partial file.
    pub cancelled: bool,
    /// File the dump was written to, when the caller asked for one.
    pub path: Option<String>,
    /// Size of the dump in bytes.
    pub bytes: u64,
    /// Tables that could not be exported (their error is in the dump and the log).
    pub failed_tables: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub statements_ok: usize,
    pub statements_err: usize,
    /// Statements never attempted because the run was cancelled. Counting these
    /// as failures (the old `total - ok`) reported a restore stopped after 10 of
    /// 1000 statements as "990 failed" with no errors to show for it.
    pub statements_skipped: usize,
    pub cancelled: bool,
    pub errors: Vec<String>,
    pub elapsed_ms: u64,
}

/// What `backup_inspect_file` learns from the first few KB of a dump.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupFileInfo {
    pub size: u64,
    /// "PostgreSQL", "MySQL", "SQLite", … when the header says so.
    pub engine: Option<String>,
    /// Written by Stroke (vs pg_dump / mysqldump / sqlite3 .dump / unknown).
    pub stroke: bool,
    /// A cancelled Stroke export: restoring it would load a fraction of the data.
    pub incomplete: bool,
    /// An end-to-end encrypted scheduled backup: opened with the sync key on restore.
    #[serde(default)]
    pub encrypted: bool,
    /// The encoding the file looks like it's in, as a WHATWG label ("utf-8",
    /// "utf-16le", "windows-1252"). The restore decodes with it unless the
    /// user picks another.
    #[serde(default)]
    pub encoding: String,
    /// The first [`PREVIEW_CHARS`] characters, decoded, for the import preview.
    #[serde(default)]
    pub preview: String,
    /// Whether the preview stops before the end of the file.
    #[serde(default)]
    pub preview_truncated: bool,
}

/// How much of a dump the restore screen shows before it runs.
pub const PREVIEW_CHARS: usize = 100_000;

/// The encoding of a dump: a byte-order mark wins, then valid UTF-8, then
/// Windows-1252 (what most "not UTF-8" dumps from older tools are).
fn sniff_encoding(head: &[u8], complete: bool) -> &'static encoding_rs::Encoding {
    if let Some((enc, _)) = encoding_rs::Encoding::for_bom(head) {
        return enc;
    }
    match std::str::from_utf8(head) {
        Ok(_) => encoding_rs::UTF_8,
        // A multi-byte character cut by the end of the sample is still UTF-8.
        Err(e) if !complete && e.error_len().is_none() => encoding_rs::UTF_8,
        Err(_) => encoding_rs::WINDOWS_1252,
    }
}

/// Decode a whole dump. `label` is what the user picked; None or "auto" sniffs.
fn decode_script(bytes: Vec<u8>, label: Option<&str>, rep: &Reporter) -> Result<String, String> {
    let enc = match label.filter(|l| !l.is_empty() && *l != "auto") {
        Some(l) => encoding_rs::Encoding::for_label(l.as_bytes())
            .ok_or_else(|| format!("Unknown encoding: {l}"))?,
        None => sniff_encoding(&bytes, true),
    };
    if enc == encoding_rs::UTF_8 {
        // The fast path: no copy when the file is valid UTF-8.
        let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF][..]).map(<[u8]>::to_vec).unwrap_or(bytes);
        return match String::from_utf8(bytes) {
            Ok(s) => Ok(s),
            Err(e) => {
                rep.log("warn", "The file is not valid UTF-8; invalid bytes were replaced. Pick another encoding if the text looks wrong.");
                Ok(String::from_utf8_lossy(e.as_bytes()).into_owned())
            }
        };
    }
    rep.log("info", &format!("Reading the file as {}", enc.name()));
    let (text, _, bad) = enc.decode(&bytes);
    if bad {
        rep.log("warn", &format!("Some bytes are not valid {}; they were replaced", enc.name()));
    }
    Ok(text.into_owned())
}

/// The preview text of a dump's first bytes, and whether there is more.
fn preview_of(head: &[u8], complete: bool, enc: &'static encoding_rs::Encoding) -> (String, bool) {
    let (text, _, _) = enc.decode(head);
    let text = text.trim_start_matches('\u{feff}');
    let cut = truncate_chars(text, PREVIEW_CHARS);
    let more = !complete || cut.len() < text.len();
    // A sample cut mid-character ends in a replacement char: drop it.
    let cut = if !complete { cut.trim_end_matches('\u{fffd}') } else { cut };
    (cut.to_string(), more)
}

fn default_true() -> bool { true }

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    #[serde(default = "default_true")]
    pub include_schema: bool,
    #[serde(default = "default_true")]
    pub include_data: bool,
    #[serde(default = "default_true")]
    pub include_sequences: bool,
    #[serde(default = "default_true")]
    pub include_enums: bool,
    #[serde(default = "default_true")]
    pub include_functions: bool,
    #[serde(default = "default_true")]
    pub include_triggers: bool,
    #[serde(default = "default_true")]
    pub include_views: bool,
    /// MySQL and SQLite: `DROP TABLE IF EXISTS` before each `CREATE TABLE`,
    /// as mysqldump's `--add-drop-table`. Off keeps existing tables, and rows
    /// that clash with theirs fail loudly instead of being skipped.
    #[serde(default = "default_true")]
    pub drop_existing: bool,
    /// MySQL: `CREATE DATABASE IF NOT EXISTS` before each `USE`. Unset means
    /// on for a whole-server backup and off for one database, whose file can
    /// then be pointed at another database by editing its `USE` line.
    #[serde(default)]
    pub create_database: Option<bool>,
    /// MySQL: keep `DEFINER=` on views, routines and triggers. Off (the
    /// default) lets any user with rights on the database restore them, as
    /// managed servers require; the restoring user becomes the definer.
    #[serde(default)]
    pub keep_definers: bool,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            include_schema: true,
            include_data: true,
            include_sequences: true,
            include_enums: true,
            include_functions: true,
            include_triggers: true,
            include_views: true,
            drop_existing: true,
            create_database: None,
            keep_definers: false,
        }
    }
}

// ── Progress reporting ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
struct BackupLog {
    level: &'static str,
    message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanEntry {
    schema: Option<String>,
    name: String,
    est_rows: Option<i64>,
}

/// `backup-progress` payload, `kind: "plan"`: every table the export will
/// visit, sent once up front so the UI can list them before any finish.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanEvent {
    kind: &'static str,
    tables: Vec<PlanEntry>,
}

/// `backup-progress` payload, `kind: "table"`: one table's state.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TableEvent<'a> {
    kind: &'static str,
    schema: Option<&'a str>,
    name: &'a str,
    /// "running" | "done" | "error"
    status: &'static str,
    rows: u64,
    error: Option<String>,
}

/// `restore-progress` payload.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RestoreProgress {
    bytes_done: u64,
    bytes_total: u64,
    ok: usize,
    failed: usize,
}

/// Where progress goes. Holding the app handle optionally lets the exporters
/// and importers run without Tauri, which is how the tests drive them.
pub(crate) struct Reporter {
    app: Option<AppHandle>,
    log_event: &'static str,
    progress_event: &'static str,
}

impl Reporter {
    fn backup(app: &AppHandle) -> Self {
        Self { app: Some(app.clone()), log_event: "backup-log", progress_event: "backup-progress" }
    }
    fn restore(app: &AppHandle) -> Self {
        Self { app: Some(app.clone()), log_event: "restore-log", progress_event: "restore-progress" }
    }
    /// No events: scheduled backups run in the background, away from the page's log.
    pub(crate) fn silent() -> Self {
        Self { app: None, log_event: "", progress_event: "" }
    }
    fn log(&self, level: &'static str, message: impl Into<String>) {
        if let Some(app) = &self.app {
            app.emit(self.log_event, BackupLog { level, message: message.into() }).ok();
        }
    }
    fn progress<T: Serialize + Clone>(&self, payload: T) {
        if let Some(app) = &self.app {
            app.emit(self.progress_event, payload).ok();
        }
    }
    fn plan(&self, tables: Vec<PlanEntry>) {
        self.progress(PlanEvent { kind: "plan", tables });
    }
    fn table(&self, schema: Option<&str>, name: &str, status: &'static str, rows: u64, error: Option<String>) {
        self.progress(TableEvent { kind: "table", schema, name, status, rows, error });
    }
}

// ── Output ────────────────────────────────────────────────────────────────────

enum Sink {
    Mem(Vec<u8>),
    File(BufWriter<File>),
}

/// The dump being written: a buffered file, or memory when the caller wants
/// the script back as a string. Write errors are latched and surfaced by
/// `check`/`finish`, so the hot path stays a plain `push_str`.
pub(crate) struct Out {
    sink: Sink,
    bytes: u64,
    err: Option<io::Error>,
}

impl Out {
    pub(crate) fn memory() -> Self {
        Self { sink: Sink::Mem(Vec::with_capacity(1 << 16)), bytes: 0, err: None }
    }

    pub(crate) fn file(path: &Path) -> Result<Self, String> {
        let f = File::create(path).map_err(|e| format!("Could not create {}: {e}", path.display()))?;
        Ok(Self { sink: Sink::File(BufWriter::with_capacity(1 << 20, f)), bytes: 0, err: None })
    }

    fn write(&mut self, b: &[u8]) {
        if self.err.is_some() { return; }
        match &mut self.sink {
            Sink::Mem(v) => v.extend_from_slice(b),
            Sink::File(w) => {
                if let Err(e) = w.write_all(b) { self.err = Some(e); return; }
            }
        }
        self.bytes += b.len() as u64;
    }

    fn push_str(&mut self, s: &str) { self.write(s.as_bytes()); }
    fn push(&mut self, c: char) {
        let mut buf = [0u8; 4];
        self.push_str(c.encode_utf8(&mut buf));
    }

    /// Append a table's buffered output (memory or spill file) in one go.
    fn append(&mut self, mut chunk: Chunk) -> Result<(), String> {
        if let Some(e) = chunk.err.take() {
            return Err(format!("Could not buffer the dump: {e}"));
        }
        match chunk.spill.take() {
            None => self.write(&chunk.mem),
            Some((path, w)) => {
                let res = (|| -> io::Result<u64> {
                    drop(w.into_inner().map_err(|e| e.into_error())?);
                    let mut r = File::open(&path)?;
                    match &mut self.sink {
                        Sink::Mem(v) => r.read_to_end(v).map(|n| n as u64),
                        Sink::File(w) => io::copy(&mut r, w),
                    }
                })();
                let _ = std::fs::remove_file(&path);
                match res {
                    Ok(n) => self.bytes += n,
                    Err(e) => return Err(format!("Could not write the dump: {e}")),
                }
            }
        }
        self.check()
    }

    fn check(&self) -> Result<(), String> {
        match &self.err {
            Some(e) => Err(format!("Could not write the dump: {e}")),
            None => Ok(()),
        }
    }

    /// Flush. Returns the script for a memory sink (empty for a file).
    fn finish(self) -> Result<(Vec<u8>, u64), String> {
        self.check()?;
        match self.sink {
            Sink::Mem(v) => Ok((v, self.bytes)),
            Sink::File(mut w) => {
                w.flush().map_err(|e| format!("Could not write the dump: {e}"))?;
                w.get_ref().sync_all().ok();
                Ok((Vec::new(), self.bytes))
            }
        }
    }
}

/// Above this a table's buffered output moves to a temp file, so tables
/// copied in parallel never hold more than a few MB of RAM each.
const SPILL_AT: usize = 32 << 20;
static SPILL_SEQ: AtomicU64 = AtomicU64::new(0);

/// One table's worth of dump, produced off the main writer so several tables
/// can be read at once and still land in the file in a fixed order.
struct Chunk {
    mem: Vec<u8>,
    spill: Option<(PathBuf, BufWriter<File>)>,
    err: Option<io::Error>,
}

impl Chunk {
    fn new() -> Self { Self { mem: Vec::with_capacity(1 << 16), spill: None, err: None } }

    fn put(&mut self, b: &[u8]) {
        if self.err.is_some() { return; }
        if let Some((_, w)) = &mut self.spill {
            if let Err(e) = w.write_all(b) { self.err = Some(e); }
            return;
        }
        self.mem.extend_from_slice(b);
        if self.mem.len() >= SPILL_AT { self.spill_now(); }
    }

    fn put_str(&mut self, s: &str) { self.put(s.as_bytes()); }

    fn spill_now(&mut self) {
        let n = SPILL_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("stroke-backup-{}-{n}.part", std::process::id()));
        match File::create(&path) {
            Ok(f) => {
                let mut w = BufWriter::with_capacity(1 << 20, f);
                if let Err(e) = w.write_all(&self.mem) { self.err = Some(e); }
                self.mem = Vec::new();
                self.spill = Some((path, w));
            }
            Err(e) => self.err = Some(e),
        }
    }
}

impl Drop for Chunk {
    fn drop(&mut self) {
        if let Some((path, w)) = self.spill.take() {
            drop(w);
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Collects rows into multi-row INSERT statements of about `max_bytes` each.
struct InsertBatcher {
    prefix: String,
    suffix: &'static str,
    buf: String,
    max_bytes: usize,
}

impl InsertBatcher {
    /// `prefix` is everything up to and including `VALUES`.
    fn new(prefix: String, suffix: &'static str, max_bytes: usize) -> Self {
        Self { prefix, suffix, buf: String::with_capacity(max_bytes + 4096), max_bytes }
    }

    /// Start a row: returns the buffer to write the comma-separated values into.
    fn row(&mut self) -> &mut String {
        if self.buf.is_empty() {
            self.buf.push_str(&self.prefix);
            self.buf.push_str("\n(");
        } else {
            self.buf.push_str(",\n(");
        }
        &mut self.buf
    }

    /// Finish a row; writes the statement out once it is big enough.
    fn end_row(&mut self, chunk: &mut Chunk) {
        self.buf.push(')');
        if self.buf.len() >= self.max_bytes { self.flush(chunk); }
    }

    fn flush(&mut self, chunk: &mut Chunk) {
        if self.buf.is_empty() { return; }
        self.buf.push_str(self.suffix);
        self.buf.push_str(";\n");
        chunk.put_str(&self.buf);
        self.buf.clear();
    }
}

/// Double-quoted identifier (Postgres / SQLite).
fn qi(s: &str) -> String { format!("\"{}\"", s.replace('"', "\"\"")) }

/// `CREATE EXTENSION` that cannot sink a restore: inside its own block, so a
/// target without the extension (or a role not allowed to add it) logs a
/// warning and the script goes on. CASCADE brings what it requires.
fn pg_create_extension_guarded(name: &str, schema: Option<&str>) -> String {
    let in_schema = match schema {
        Some(s) if s != "public" => format!("CREATE SCHEMA IF NOT EXISTS {}; ", qi(s)),
        _ => String::new(),
    };
    let with = schema.map(|s| format!(" WITH SCHEMA {}", qi(s))).unwrap_or_default();
    format!(
        "DO $$ BEGIN {in_schema}CREATE EXTENSION IF NOT EXISTS {}{with} CASCADE; \
         EXCEPTION WHEN OTHERS THEN RAISE WARNING 'extension {} was not created: %', SQLERRM; END $$;\n",
        qi(name),
        name.replace('\'', "''"),
    )
}

/// Schema-qualified double-quoted name.
fn qn(schema: &str, name: &str) -> String { format!("{}.{}", qi(schema), qi(name)) }
/// Backtick identifier (MySQL).
fn qb(s: &str) -> String { format!("`{}`", s.replace('`', "``")) }
/// Single-quoted standard SQL literal.
fn ql(s: &str) -> String { format!("'{}'", s.replace('\'', "''")) }

fn count_rows_in(buf: &[u8]) -> u64 { buf.iter().filter(|&&b| b == b'\n').count() as u64 }

fn rows_word(n: u64) -> &'static str { if n == 1 { "row" } else { "rows" } }
fn tables_word(n: usize) -> &'static str { if n == 1 { "table" } else { "tables" } }

/// Where an export streams while it runs: beside the target, renamed over it
/// only once the dump is complete, so a cancelled or failed run never leaves a
/// truncated file under the name the user picked.
fn partial_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".partial");
    path.with_file_name(name)
}

// ── Tauri commands ────────────────────────────────────────────────────────────

/// Export the connected database. With `path`, the dump streams to that file
/// (the result's `sql` is then empty); without it the script is returned.
#[tauri::command]
pub async fn backup_export(
    app: AppHandle,
    state: Db<'_>,
    schema: Option<String>,
    tables: Option<Vec<String>>,
    options: Option<ExportOptions>,
    path: Option<String>,
) -> Result<ExportResult, String> {
    let opts = options.unwrap_or_default();
    reset_cancel();
    let rep = Reporter::backup(&app);
    let conn = require_conn(&state)?;
    run_export(&rep, conn, schema, tables, &opts, path).await
}

pub(crate) async fn run_export(
    rep: &Reporter,
    conn: ActiveConnection,
    schema: Option<String>,
    tables: Option<Vec<String>>,
    opts: &ExportOptions,
    path: Option<String>,
) -> Result<ExportResult, String> {
    let started = Instant::now();
    let target = path.as_deref().map(PathBuf::from);
    let partial = target.as_deref().map(partial_path);
    let mut out = match &partial {
        Some(p) => Out::file(p)?,
        None => Out::memory(),
    };
    let discard = |p: &Option<PathBuf>| {
        if let Some(p) = p { let _ = std::fs::remove_file(p); }
    };

    let stats = match export_into(rep, conn, schema, tables, opts, &mut out).await {
        Ok(s) => s,
        Err(e) => {
            drop(out);
            discard(&partial);
            rep.log("error", format!("Export failed: {e}"));
            return Err(e);
        }
    };
    let cancelled = is_cancelled();
    let elapsed_ms = started.elapsed().as_millis() as u64;

    if cancelled {
        rep.log("warn", "Cancelled - this dump is incomplete");
        if partial.is_some() {
            // Nothing to offer: the partial file goes, the target is untouched.
            drop(out);
            discard(&partial);
            return Ok(ExportResult {
                sql: String::new(), table_count: stats.tables, row_count: stats.rows, cancelled: true,
                path: None, bytes: 0, failed_tables: stats.failed, elapsed_ms,
            });
        }
        // A cancelled export stops at whatever object it had reached, so the
        // script is a prefix of the real dump. Say so in the script itself: it
        // may well outlive this window, and a truncated backup that looks
        // complete is worse than no backup at all.
        let (bytes, _) = out.finish()?;
        let body = String::from_utf8_lossy(&bytes);
        let mut sql = String::with_capacity(body.len() + 192);
        sql.push_str("-- !! INCOMPLETE BACKUP - cancelled before it finished. Do not restore from this file. !!\n");
        sql.push_str(&body);
        sql.push_str("\n-- !! END OF INCOMPLETE BACKUP - objects after this point were never exported. !!\n");
        let n = sql.len() as u64;
        return Ok(ExportResult {
            sql, table_count: stats.tables, row_count: stats.rows, cancelled: true,
            path: None, bytes: n, failed_tables: stats.failed, elapsed_ms,
        });
    }

    let (bytes, size) = match out.finish() {
        Ok(v) => v,
        Err(e) => { discard(&partial); return Err(e); }
    };
    if let (Some(tmp), Some(dst)) = (&partial, &target) {
        if let Err(e) = std::fs::rename(tmp, dst) {
            discard(&partial);
            return Err(format!("Could not save {}: {e}", dst.display()));
        }
    }
    let sql = if target.is_some() {
        String::new()
    } else {
        String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
    };
    let secs = elapsed_ms as f64 / 1000.0;
    rep.log(
        if stats.failed > 0 { "warn" } else { "ok" },
        format!(
            "Export complete: {} {}, {} {} in {secs:.1}s",
            stats.tables, tables_word(stats.tables), stats.rows, rows_word(stats.rows as u64),
        ),
    );
    Ok(ExportResult {
        sql, table_count: stats.tables, row_count: stats.rows, cancelled: false,
        path: path.clone(), bytes: size, failed_tables: stats.failed, elapsed_ms,
    })
}

#[derive(Debug, Default, Clone, Copy)]
struct Stats {
    tables: usize,
    rows: usize,
    failed: usize,
}

async fn export_into(
    rep: &Reporter,
    conn: ActiveConnection,
    schema: Option<String>,
    tables: Option<Vec<String>>,
    opts: &ExportOptions,
    out: &mut Out,
) -> Result<Stats, String> {
    match conn {
        ActiveConnection::Sqlite(pool) => export_sqlite(rep, &pool, tables.as_deref(), opts, out).await,
        ActiveConnection::Postgres(pool) => export_postgres(rep, &pool, schema.as_deref(), tables.as_deref(), opts, out).await,
        ActiveConnection::Mysql(pool) => export_mysql(rep, &pool, schema.as_deref(), tables.as_deref(), opts, out).await,
        ActiveConnection::D1(cfg) => export_d1(rep, Remote::D1(&cfg), tables.as_deref(), opts, out).await,
        ActiveConnection::LibSql(cfg) => export_d1(rep, Remote::LibSql(&cfg), tables.as_deref(), opts, out).await,
        ActiveConnection::Clickhouse(_) => Err("Backup export is not supported for ClickHouse connections".to_string()),
        ActiveConnection::Posthog(_) => Err("Backup is not supported for PostHog".to_string()),
        c @ (ActiveConnection::Spanner(_) | ActiveConnection::Bigquery(_) | ActiveConnection::Snowflake(_) | ActiveConnection::Odbc(_)) => {
            let eng = SqlEngine::of(&c).ok_or("Not an API engine")?;
            export_api_sql(rep, &eng, schema.as_deref(), tables.as_deref(), opts, out).await
        }
        ActiveConnection::Redis(_) => Err("Backup is not supported on Redis".to_string()),
        ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) => Err("Backup is not supported on DynamoDB".to_string()),
        ActiveConnection::Duckdb(h) => export_duckdb(rep, &h, out).await,
        ActiveConnection::Mssql(h) => export_mssql(rep, &h, out).await,
        ActiveConnection::Oracle(_) => Err("Backup export is not supported for Oracle yet".to_string()),
    }
}

/// Restore a script into the connected database. Pass the script as `sql`, or
/// a file as `path` (preferred: the file is read here, not shipped over IPC).
#[tauri::command]
pub async fn backup_import(
    app: AppHandle,
    state: Db<'_>,
    sql: Option<String>,
    path: Option<String>,
    encoding: Option<String>,
) -> Result<ImportResult, String> {
    reset_cancel();
    let rep = Reporter::restore(&app);
    let script = match (sql, path) {
        (Some(s), _) => s,
        (None, Some(p)) => read_script(&app, &rep, &p, encoding.as_deref()).await?,
        (None, None) => return Err("Nothing to restore: no file or SQL given".into()),
    };
    match require_conn(&state)? {
        ActiveConnection::Sqlite(pool) => import_sqlite(&rep, &pool, &script).await,
        ActiveConnection::Postgres(pool) => import_postgres(&rep, &pool, &script).await,
        ActiveConnection::Mysql(pool) => import_mysql(&rep, &pool, &script).await,
        ActiveConnection::D1(cfg) => import_d1(&rep, Remote::D1(&cfg), &script).await,
        ActiveConnection::LibSql(cfg) => import_d1(&rep, Remote::LibSql(&cfg), &script).await,
        ActiveConnection::Clickhouse(_) => Err("Backup import is not supported for ClickHouse connections".to_string()),
        ActiveConnection::Posthog(_) => Err("Backup is not supported for PostHog".to_string()),
        c @ (ActiveConnection::Spanner(_) | ActiveConnection::Bigquery(_) | ActiveConnection::Snowflake(_) | ActiveConnection::Odbc(_)) => {
            let eng = SqlEngine::of(&c).ok_or("Not an API engine")?;
            import_api_sql(&rep, &eng, &script).await
        }
        ActiveConnection::Redis(_) => Err("Backup is not supported on Redis".to_string()),
        ActiveConnection::Dynamodb(_) | ActiveConnection::Doc(_) => Err("Backup is not supported on DynamoDB".to_string()),
        ActiveConnection::Duckdb(h) => import_duckdb(&rep, &h, &script).await,
        ActiveConnection::Mssql(h) => import_mssql(&rep, &h, &script).await,
        ActiveConnection::Oracle(_) => Err("Backup import is not supported for Oracle yet".to_string()),
    }
}

async fn read_script(app: &AppHandle, rep: &Reporter, path: &str, encoding: Option<&str>) -> Result<String, String> {
    let mut bytes = tokio::fs::read(path).await.map_err(|e| format!("Could not read {path}: {e}"))?;
    // A scheduled backup: encrypted with the account's sync key, then gzip.
    if crate::backup_crypto::is_encrypted(&bytes) {
        let (key, _) = crate::sync::load_local(app)
            .await
            .ok_or("This backup is end-to-end encrypted. Unlock sync (Settings → Sync) with your sync passphrase to restore it.")?;
        rep.log("info", "Decrypting the backup on this computer");
        let mut plain = Vec::with_capacity(bytes.len());
        crate::backup_crypto::decrypt_stream(&key, bytes.as_slice(), &mut plain, None)?;
        bytes = plain;
    }
    if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut out = Vec::with_capacity(bytes.len() * 4);
        flate2::read::GzDecoder::new(bytes.as_slice())
            .read_to_end(&mut out)
            .map_err(|e| format!("Could not unzip {path}: {e}"))?;
        bytes = out;
    }
    decode_script(bytes, encoding, rep)
}

/// Size and origin of a dump file, read from its first few KB, so the restore
/// screen can name the engine and warn about a cancelled (incomplete) export.
#[tauri::command]
pub async fn backup_inspect_file(path: String, encoding: Option<String>) -> Result<BackupFileInfo, String> {
    tokio::task::spawn_blocking(move || inspect_file(&path, encoding.as_deref()))
        .await
        .map_err(|e| e.to_string())?
}

fn inspect_file(path: &str, encoding: Option<&str>) -> Result<BackupFileInfo, String> {
    let size = std::fs::metadata(path).map_err(|e| format!("Could not open {path}: {e}"))?.len();
    let open = || File::open(path).map_err(|e| format!("Could not open {path}: {e}"));
    // Up to four bytes a character, so this always covers PREVIEW_CHARS.
    let limit = (PREVIEW_CHARS * 4) as u64;
    let mut head = Vec::new();
    open()?.take(limit).read_to_end(&mut head).map_err(|e| format!("Could not read {path}: {e}"))?;
    if crate::backup_crypto::is_encrypted(&head) {
        return Ok(BackupFileInfo { size, stroke: true, encrypted: true, ..Default::default() });
    }
    let mut complete = head.len() as u64 == size;
    if head.starts_with(&[0x1f, 0x8b]) {
        // Gzip: look at the start of what it holds.
        let mut inner = Vec::new();
        let mut dec = flate2::read::GzDecoder::new(open()?).take(limit + 1);
        let _ = dec.read_to_end(&mut inner);
        complete = inner.len() as u64 <= limit;
        inner.truncate(limit as usize);
        head = inner;
    }
    let picked = match encoding.filter(|l| !l.is_empty() && *l != "auto") {
        Some(l) => Some(encoding_rs::Encoding::for_label(l.as_bytes()).ok_or_else(|| format!("Unknown encoding: {l}"))?),
        None => None,
    };
    Ok(inspect_bytes(size, &head, complete, picked))
}

/// `encoding` is the detected one; the preview uses `picked` when given.
fn inspect_bytes(size: u64, head: &[u8], complete: bool, picked: Option<&'static encoding_rs::Encoding>) -> BackupFileInfo {
    let enc = sniff_encoding(head, complete);
    let (preview, preview_truncated) = preview_of(head, complete, picked.unwrap_or(enc));
    let info = inspect_head(size, &preview);
    BackupFileInfo { encoding: enc.name().to_ascii_lowercase(), preview, preview_truncated, ..info }
}

fn inspect_head(size: u64, head: &str) -> BackupFileInfo {
    let incomplete = head.starts_with("-- !! INCOMPLETE BACKUP");
    let stroke = head.contains("-- Stroke Backup");
    let engine = head
        .lines()
        .take(40)
        .find_map(|l| l.strip_prefix("-- Engine").map(|r| r.trim_start_matches([' ', ':']).trim().to_string()))
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if head.contains("PostgreSQL database dump") { Some("PostgreSQL".into()) }
            else if head.contains("-- MySQL dump") || head.contains("-- MariaDB dump") { Some("MySQL".into()) }
            else if head.starts_with("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;") { Some("SQLite".into()) }
            else { None }
        });
    BackupFileInfo { size, engine, stroke, incomplete, ..Default::default() }
}

// ── Shared helpers ────────────────────────────────────────────────────────────

fn backup_header(engine: &str, schema: Option<&str>) -> String {
    let schema_line = schema.map_or_else(String::new, |s| format!("-- Schema   : {s}\n"));
    format!(
        "-- Stroke Backup\n-- Engine   : {engine}\n{schema_line}-- Restore  : execute this file against a {engine} database\n\n"
    )
}

/// Truncate a string to at most `max` characters on a UTF-8 boundary.
/// (Byte-index slicing panics when a boundary lands mid-character.)
fn truncate_chars(s: &str, max: usize) -> &str {
    match s.char_indices().nth(max) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

/// The first `n` characters of a statement, trimmed and lower-cased: enough to
/// classify it without copying a multi-megabyte INSERT.
fn head_lower(stmt: &str, n: usize) -> String {
    truncate_chars(stmt.trim_start(), n).to_ascii_lowercase()
}

fn is_insert(stmt: &str) -> bool {
    stmt.trim_start().get(..6).is_some_and(|h| h.eq_ignore_ascii_case("insert"))
}

/// Transaction control in a dump. The importers run the whole restore in their
/// own transaction, so a script's BEGIN/COMMIT would otherwise end it early.
fn is_tx_control(stmt: &str) -> bool {
    if stmt.len() > 40 { return false; }
    let words: Vec<String> = stmt.split_whitespace().map(|w| w.to_ascii_lowercase()).collect();
    let w: Vec<&str> = words.iter().map(String::as_str).collect();
    matches!(
        w.as_slice(),
        ["begin"] | ["begin", "transaction"] | ["begin", "work"] | ["begin", "deferred" | "immediate" | "exclusive", ..]
            | ["start", "transaction"] | ["commit"] | ["commit", "transaction" | "work"]
            | ["end"] | ["end", "transaction"]
    )
}

/// Build and log the result of a finished restore.
///
/// `total` is how many statements the script held; anything neither applied nor
/// failed was never attempted, which only happens when the user cancelled.
fn finish_import(rep: &Reporter, total: usize, ok: usize, errors: Vec<String>, started: Instant) -> ImportResult {
    let cancelled = is_cancelled();
    let failed = errors.len();
    let skipped = total.saturating_sub(ok + failed);
    let secs = started.elapsed().as_secs_f64();
    let msg = if cancelled {
        format!("Restore cancelled: {ok} applied, {failed} failed, {skipped} not run")
    } else {
        format!("Restore complete: {ok} ok, {failed} failed in {secs:.1}s")
    };
    let level = if cancelled || failed > 0 { "warn" } else { "ok" };
    rep.log(level, &msg);
    ImportResult {
        statements_ok: ok, statements_err: failed, statements_skipped: skipped, cancelled, errors,
        elapsed_ms: started.elapsed().as_millis() as u64,
    }
}

/// Throttled `restore-progress` sender.
struct Meter<'a> {
    rep: &'a Reporter,
    total: u64,
    last: Instant,
}

impl<'a> Meter<'a> {
    fn new(rep: &'a Reporter, total: usize) -> Self {
        Self { rep, total: total as u64, last: Instant::now() - PROGRESS_EVERY }
    }
    fn tick(&mut self, done: usize, ok: usize, failed: usize, force: bool) {
        if !force && self.last.elapsed() < PROGRESS_EVERY { return; }
        self.last = Instant::now();
        self.rep.progress(RestoreProgress { bytes_done: done as u64, bytes_total: self.total, ok, failed });
    }
}

fn stmt_error(e: impl std::fmt::Display, stmt: &str) -> String {
    format!("{e} - near: {}…", truncate_chars(stmt.trim(), 80))
}

/// How a dialect escapes a quote inside a single-quoted string literal.
///
/// This has to be explicit: the two rules are mutually incompatible. Under
/// `Standard`, `'a\'` is a complete string whose contents end in a backslash;
/// under `Backslash` the same text is an unterminated string. Guessing wrong in
/// either direction splits a statement in the middle of a literal and corrupts
/// every statement after it in the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Escapes {
    /// SQL standard: only a doubled `''` embeds a quote, and a backslash is an
    /// ordinary character. Postgres (with `standard_conforming_strings = on`,
    /// the default since 9.1), SQLite, D1, DuckDB and SQL Server.
    Standard,
    /// MySQL's default (`NO_BACKSLASH_ESCAPES` off): `\'`, `\\` and friends
    /// escape, alongside `''`. This is what our MySQL exporter emits.
    Backslash,
}

/// One unit of a restore script.
#[derive(Debug)]
enum Stmt<'a> {
    Sql(String),
    /// `COPY … FROM stdin` and the inline data block that follows it, up to
    /// the `\.` line (pg_dump's plain format, and ours).
    Copy { sql: String, data: &'a str },
}

/// Lazily splits a SQL script into statements.
///
/// Beyond simple `;` splitting this understands the constructs our exporters
/// (and pg_dump / mysqldump / sqlite3) emit, so bodies containing embedded
/// semicolons survive a round-trip:
///   - single-quoted strings (`'…''…'`, plus `\'` when `esc` is `Backslash`)
///   - double-quoted (`"…"`) and backtick (`` `…` ``) identifiers
///   - PostgreSQL dollar-quoted strings (`$$ … $$`, `$tag$ … $tag$`)
///   - line comments (`-- …`) and block comments (`/* … */`, nesting like
///     Postgres) are stripped; mysqldump's executable comments
///     (`/*!40000 … */`) go with them, which only skips tuning hints
///   - MySQL `DELIMITER` directives (change the active terminator, e.g. `//`)
///   - Postgres `COPY … FROM stdin;` data blocks, and psql `\` meta-command
///     lines (`\connect`, `\restrict`), which are skipped
///
/// It scans bytes (every delimiter is ASCII, so slicing stays on UTF-8
/// boundaries) and copies whole runs at once instead of character by character,
/// and it yields one statement at a time so a large restore never holds a
/// second copy of the script.
struct Splitter<'a> {
    src: &'a str,
    pos: usize,
    delim: Vec<u8>,
    esc: Escapes,
    /// Only whitespace since the last newline (for DELIMITER and `\` lines).
    line_start: bool,
}

impl<'a> Splitter<'a> {
    fn new(src: &'a str, esc: Escapes) -> Self {
        Self { src, pos: 0, delim: vec![b';'], esc, line_start: true }
    }

    /// Bytes consumed so far, for progress.
    fn position(&self) -> usize { self.pos }

    /// The data block after a `COPY … FROM stdin;` statement: from the next line
    /// up to the `\.` terminator line. Moves `pos` past the terminator.
    fn take_copy_data(&mut self) -> &'a str {
        let src = self.src;
        let b = src.as_bytes();
        let n = b.len();
        // The data starts on the line after the statement's terminator.
        let mut start = self.pos;
        while start < n && b[start] != b'\n' { start += 1; }
        if start < n { start += 1; }
        let is_end = |at: usize| {
            src[at..].starts_with("\\.") && matches!(b.get(at + 2), None | Some(b'\n') | Some(b'\r'))
        };
        let end = if is_end(start) {
            start
        } else {
            let mut from = start;
            loop {
                match src[from..].find("\n\\.") {
                    Some(off) => {
                        let at = from + off + 1;
                        if is_end(at) { break at; }
                        from = at;
                    }
                    None => break n,
                }
            }
        };
        let mut after = end;
        while after < n && b[after] != b'\n' { after += 1; }
        if after < n { after += 1; }
        self.pos = after;
        self.line_start = true;
        &src[start..end]
    }
}

fn is_copy_from_stdin(stmt: &str) -> bool {
    stmt.len() < 64 * 1024
        && stmt.get(..4).is_some_and(|h| h.eq_ignore_ascii_case("copy"))
        && stmt.to_ascii_lowercase().contains("from stdin")
}

/// A statement whose body holds `;`-terminated statements and only ends at
/// the `;` after its END: a SQLite `CREATE TRIGGER … BEGIN … END`, or a
/// Postgres `CREATE FUNCTION|PROCEDURE … BEGIN ATOMIC … END` (what
/// pg_get_functiondef writes for SQL-standard bodies). True while that END is
/// still to come. BEGIN (in a function, only BEGIN ATOMIC) and CASE open a
/// level, END closes one; quoted and dollar-quoted text is skipped.
fn trigger_body_open(stmt: &str) -> bool {
    let head = head_lower(stmt, 60);
    let head = head.split_whitespace().collect::<Vec<_>>();
    let is_trigger = matches!(head.as_slice(), ["create", "trigger", ..] | ["create", "temp" | "temporary", "trigger", ..]);
    let is_routine = matches!(head.as_slice(), ["create", "function" | "procedure", ..] | ["create", "or", "replace", "function" | "procedure", ..]);
    if !is_trigger && !is_routine { return false; }
    let b = stmt.as_bytes();
    let (mut i, mut depth) = (0usize, 0i32);
    let mut prev_begin = false;
    while i < b.len() {
        match b[i] {
            q @ (b'\'' | b'"' | b'`' | b'[') => {
                let close = if q == b'[' { b']' } else { q };
                i += 1;
                while i < b.len() && b[i] != close { i += 1; }
                i += 1;
            }
            b'$' if is_routine => {
                // A dollar-quoted body (`AS $$ … $$`) is one opaque string.
                let mut j = i + 1;
                while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_') { j += 1; }
                if j < b.len() && b[j] == b'$' && !(i > 0 && (b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_')) {
                    let tag = &stmt[i..=j];
                    i = match stmt[j + 1..].find(tag) { Some(off) => j + 1 + off + tag.len(), None => b.len() };
                } else {
                    i += 1;
                }
            }
            c if c.is_ascii_alphabetic() || c == b'_' => {
                let s = i;
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') { i += 1; }
                let w = &stmt[s..i];
                if is_routine {
                    if prev_begin && w.eq_ignore_ascii_case("atomic") { depth += 1; }
                    prev_begin = w.eq_ignore_ascii_case("begin");
                    if w.eq_ignore_ascii_case("case") && depth > 0 { depth += 1; }
                    else if w.eq_ignore_ascii_case("end") && depth > 0 { depth -= 1; }
                } else if w.eq_ignore_ascii_case("begin") || w.eq_ignore_ascii_case("case") { depth += 1; }
                else if w.eq_ignore_ascii_case("end") { depth -= 1; }
            }
            _ => i += 1,
        }
    }
    depth > 0
}

/// `CREATE [OR REPLACE] RULE`: its multi-action form `DO ( a; b )` holds
/// `;`s inside parentheses, the only place Postgres allows that.
fn is_create_rule(stmt: &str) -> bool {
    let head = head_lower(stmt, 40);
    let head = head.split_whitespace().collect::<Vec<_>>();
    matches!(head.as_slice(), ["create", "rule", ..] | ["create", "or", "replace", "rule", ..])
}

impl<'a> Iterator for Splitter<'a> {
    type Item = Stmt<'a>;

    fn next(&mut self) -> Option<Stmt<'a>> {
        let src = self.src;
        let b = src.as_bytes();
        let n = b.len();
        let mut cur = String::new();
        let mut seg = self.pos;
        let mut i = self.pos;
        // Parenthesis depth outside quotes and comments (for CREATE RULE).
        let mut parens = 0i32;

        loop {
            if i >= n {
                cur.push_str(&src[seg..n]);
                self.pos = n;
                let s = cur.trim();
                return if s.is_empty() { None } else { Some(Stmt::Sql(s.to_string())) };
            }
            let c = b[i];

            if self.line_start {
                // MySQL DELIMITER directive (line-level, not inside a body).
                if (c == b'D' || c == b'd')
                    && src.get(i..i + 9).is_some_and(|w| w.eq_ignore_ascii_case("DELIMITER"))
                    && b.get(i + 9).is_some_and(|c| c.is_ascii_whitespace())
                {
                    cur.push_str(&src[seg..i]);
                    i += 9;
                    while i < n && (b[i] == b' ' || b[i] == b'\t') { i += 1; }
                    let ds = i;
                    while i < n && !b[i].is_ascii_whitespace() { i += 1; }
                    if i > ds { self.delim = b[ds..i].to_vec(); }
                    while i < n && b[i] != b'\n' { i += 1; }
                    if i < n { i += 1; }
                    seg = i;
                    continue;
                }
                // psql meta-command line (`\connect db`, `\restrict key`).
                if c == b'\\' && self.esc == Escapes::Standard {
                    cur.push_str(&src[seg..i]);
                    while i < n && b[i] != b'\n' { i += 1; }
                    seg = i;
                    continue;
                }
            }

            // Statement terminator (the active delimiter).
            if b[i..].starts_with(&self.delim) {
                cur.push_str(&src[seg..i]);
                i += self.delim.len();
                self.pos = i;
                self.line_start = false;
                let s = cur.trim();
                if s.is_empty() {
                    cur.clear();
                    seg = i;
                    continue;
                }
                if trigger_body_open(s) || (parens > 0 && is_create_rule(s)) {
                    // `;` inside a trigger or BEGIN ATOMIC body, or inside a
                    // rule's parenthesised actions: keep reading.
                    cur.push_str(&src[i - self.delim.len()..i]);
                    seg = i;
                    continue;
                }
                let s = s.to_string();
                if self.esc == Escapes::Standard && is_copy_from_stdin(&s) {
                    let data = self.take_copy_data();
                    return Some(Stmt::Copy { sql: s, data });
                }
                return Some(Stmt::Sql(s));
            }

            match c {
                b'\'' => {
                    // E'…' always takes backslash escapes, whatever the dialect
                    // (Postgres escape strings), unless the E ends an identifier.
                    let e_string = i > 0 && (b[i - 1] == b'E' || b[i - 1] == b'e')
                        && !(i > 1 && (b[i - 2].is_ascii_alphanumeric() || b[i - 2] == b'_' || b[i - 2] >= 0x80));
                    let backslash = self.esc == Escapes::Backslash || e_string;
                    i += 1;
                    while i < n {
                        let c = b[i];
                        // A backslash consumes whatever follows it, so an escaped
                        // quote can't be mistaken for the end of the literal.
                        if backslash && c == b'\\' { i += 2; continue; }
                        if c == b'\'' {
                            if b.get(i + 1) == Some(&b'\'') { i += 2; continue; }
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                    self.line_start = false;
                }
                b'"' => {
                    i += 1;
                    while i < n {
                        if b[i] == b'"' {
                            if b.get(i + 1) == Some(&b'"') { i += 2; continue; }
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                    self.line_start = false;
                }
                b'`' => {
                    i += 1;
                    while i < n {
                        if b[i] == b'`' { i += 1; break; }
                        i += 1;
                    }
                    self.line_start = false;
                }
                // Dollar-quoted string ($tag$ … $tag$). Only a real tag opens one,
                // and not in the middle of an identifier (`a$b$c`); a bare `$`
                // (or `$1` param) is an ordinary character.
                b'$' => {
                    let ident_before = i > 0 && (b[i - 1].is_ascii_alphanumeric() || b[i - 1] == b'_' || b[i - 1] >= 0x80);
                    let mut j = i + 1;
                    while j < n && (b[j].is_ascii_alphanumeric() || b[j] == b'_' || b[j] >= 0x80) { j += 1; }
                    if !ident_before && j < n && b[j] == b'$' {
                        let tag = &src[i..=j];
                        i = j + 1;
                        match src[i..].find(tag) {
                            Some(off) => i += off + tag.len(),
                            None => i = n,
                        }
                    } else {
                        i += 1;
                    }
                    self.line_start = false;
                }
                // Line comment - stripped (replaced by a newline separator).
                b'-' if b.get(i + 1) == Some(&b'-') => {
                    cur.push_str(&src[seg..i]);
                    while i < n && b[i] != b'\n' { i += 1; }
                    cur.push('\n');
                    seg = i;
                }
                // Block comment - stripped. Its contents are not SQL, so a `;` in
                // there must not end the statement. Postgres nests these; the depth
                // counter is harmless for the dialects that don't.
                b'/' if b.get(i + 1) == Some(&b'*') => {
                    cur.push_str(&src[seg..i]);
                    let mut depth = 1usize;
                    i += 2;
                    while i < n && depth > 0 {
                        if b[i] == b'/' && b.get(i + 1) == Some(&b'*') { depth += 1; i += 2; }
                        else if b[i] == b'*' && b.get(i + 1) == Some(&b'/') { depth -= 1; i += 2; }
                        else { i += 1; }
                    }
                    cur.push(' ');
                    seg = i.min(n);
                    self.line_start = false;
                }
                b'\n' => { self.line_start = true; i += 1; }
                b' ' | b'\t' | b'\r' => { i += 1; }
                b'(' => { parens += 1; self.line_start = false; i += 1; }
                b')' => { parens -= 1; self.line_start = false; i += 1; }
                _ => { self.line_start = false; i += 1; }
            }
        }
    }
}

/// Split a whole script into statements (COPY blocks give their statement).
#[cfg(test)]
fn split_statements(sql: &str, esc: Escapes) -> Vec<String> {
    Splitter::new(sql, esc)
        .map(|s| match s { Stmt::Sql(s) => s, Stmt::Copy { sql, .. } => sql })
        .collect()
}

// ── SQLite export ─────────────────────────────────────────────────────────────

/// Where a virtual table's rows live, as far as a dump is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VtabRows {
    /// In the table itself (plain FTS, R*Tree): dump them through it.
    Own { with_rowid: bool },
    /// External-content FTS (`content=tbl`): no rows of its own; rebuild the
    /// index from the content table once that is loaded.
    External,
    /// Contentless FTS (`content=''`): the indexed text is gone, so there is
    /// nothing to dump and nothing to rebuild from.
    Contentless,
}

/// A `CREATE VIRTUAL TABLE` statement's module and how its rows should be
/// dumped. `None` for anything else.
fn sqlite_vtab(sql: &str) -> Option<(String, VtabRows)> {
    let head = sql.trim_start();
    if !head.get(..20).is_some_and(|h| h.eq_ignore_ascii_case("create virtual table")) { return None; }
    let low = head.to_ascii_lowercase();
    let at = low.find(" using ")? + 7;
    let rest = &head[at..];
    let end = rest.find(|c: char| c == '(' || c.is_whitespace()).unwrap_or(rest.len());
    let module = rest[..end].to_ascii_lowercase();
    let fts = module.starts_with("fts");
    let mut rows = VtabRows::Own { with_rowid: fts };
    if fts {
        let args = rest[end..].trim_start().strip_prefix('(').unwrap_or("");
        let args = args.rsplit_once(')').map_or(args, |(a, _)| a);
        for arg in split_vtab_args(args) {
            let Some((key, val)) = arg.split_once('=') else { continue };
            if !key.trim().eq_ignore_ascii_case("content") { continue; }
            let val = val.trim().trim_matches(|c| c == '\'' || c == '"' || c == '`' || c == '[' || c == ']');
            rows = if val.is_empty() { VtabRows::Contentless } else { VtabRows::External };
        }
    }
    Some((module, rows))
}

/// A virtual table's arguments, split at commas outside quotes.
fn split_vtab_args(args: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let (mut start, mut quote) = (0, None::<char>);
    for (i, c) in args.char_indices() {
        match quote {
            Some(q) => if c == q { quote = None },
            None => match c {
                '\'' | '"' | '`' => quote = Some(c),
                '[' => quote = Some(']'),
                ',' => { out.push(&args[start..i]); start = i + 1; }
                _ => {}
            },
        }
    }
    out.push(&args[start..]);
    out
}

/// Tables that a virtual table creates and owns (FTS and R*Tree shadow
/// tables). `CREATE VIRTUAL TABLE` makes them again, so dumping them would
/// fail on restore and write the index twice.
fn sqlite_shadow_tables<'a>(schema: impl Iterator<Item = (&'a str, &'a str)>) -> HashSet<String> {
    let mut shadows = HashSet::new();
    for (name, sql) in schema {
        let Some((module, _)) = sqlite_vtab(sql) else { continue };
        let suffixes: &[&str] = match module.as_str() {
            "fts5" => &["config", "content", "data", "docsize", "idx"],
            "fts3" | "fts4" => &["content", "segments", "segdir", "docsize", "stat"],
            "rtree" | "rtree_i32" | "geopoly" => &["node", "parent", "rowid"],
            _ => &[],
        };
        shadows.extend(suffixes.iter().map(|s| format!("{name}_{s}")));
    }
    shadows
}

/// `sqlite_sequence` rows for the exported tables, so AUTOINCREMENT never
/// hands out an id the source already used. Empty without any.
fn sqlite_sequence_sql(seqs: &[(String, i64)]) -> String {
    if seqs.is_empty() { return String::new(); }
    let names = seqs.iter().map(|(n, _)| ql(n)).collect::<Vec<_>>().join(", ");
    let rows = seqs.iter().map(|(n, v)| format!("({}, {v})", ql(n))).collect::<Vec<_>>().join(", ");
    format!("\nDELETE FROM sqlite_sequence WHERE name IN ({names});\nINSERT INTO sqlite_sequence (name, seq) VALUES {rows};\n")
}

async fn export_sqlite(
    rep: &Reporter,
    pool: &sqlx::SqlitePool,
    filter: Option<&[String]>,
    opts: &ExportOptions,
    out: &mut Out,
) -> Result<Stats, String> {
    rep.log("info", "Starting SQLite export…");
    out.push_str(&backup_header("SQLite", None));
    out.push_str("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n\n");

    let ddl_rows = sqlx::query(
        "SELECT type, name, tbl_name, sql FROM sqlite_master \
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' \
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, name"
    )
    .fetch_all(pool).await.map_err(|e| e.to_string())?;

    // A trigger/index belongs to `tbl_name`; only emit it when that table is in
    // the selection, or the restore would reference a table that was never created.
    let in_filter = |t: &str| filter.map_or(true, |f| f.iter().any(|x| x == t));

    let ddl: Vec<(String, String, String, String)> = ddl_rows.iter().map(|row| (
        row.try_get(0).unwrap_or_default(), row.try_get(1).unwrap_or_default(),
        row.try_get(2).unwrap_or_default(), row.try_get(3).unwrap_or_default(),
    )).collect();
    let shadows = sqlite_shadow_tables(ddl.iter().map(|(_, n, _, s)| (n.as_str(), s.as_str())));

    let mut tables: Vec<String> = Vec::new();
    let mut vtabs: HashMap<String, VtabRows> = HashMap::new();
    // Indexes, views and triggers go after the data: building an index once is
    // cheaper than maintaining it row by row, and a trigger created before the
    // rows would fire for every one of them on restore.
    let mut after: Vec<String> = Vec::new();
    for (obj_type, name, tbl_name, sql) in &ddl {
        let stmt = format!("{};\n", sql.trim());
        match obj_type.as_str() {
            "table" => {
                if shadows.contains(name) { continue; }
                if in_filter(name) {
                    if let Some((_, rows)) = sqlite_vtab(sql) { vtabs.insert(name.clone(), rows); }
                    if opts.include_schema {
                        if opts.drop_existing { out.push_str(&format!("DROP TABLE IF EXISTS {};\n", qi(name))); }
                        out.push_str(&stmt);
                    }
                    tables.push(name.clone());
                }
            }
            "view" => if opts.include_views {
                if opts.drop_existing { after.push(format!("DROP VIEW IF EXISTS {};\n", qi(name))); }
                after.push(stmt)
            },
            "trigger" => if opts.include_triggers && in_filter(tbl_name) { after.push(stmt) },
            _ => if opts.include_schema && in_filter(tbl_name) { after.push(stmt) },
        }
    }

    rep.plan(tables.iter().map(|t| PlanEntry { schema: None, name: t.clone(), est_rows: None }).collect());

    let mut stats = Stats { tables: tables.len(), ..Stats::default() };
    if opts.include_data {
        for table in &tables {
            if is_cancelled() { break; }
            let with_rowid = match vtabs.get(table) {
                None => false,
                Some(VtabRows::Own { with_rowid }) => *with_rowid,
                Some(other) => { rep.table(None, table, "done", 0, None); vtab_note(rep, out, table, *other); continue; }
            };
            rep.table(None, table, "running", 0, None);
            match sqlite_dump_rows(rep, pool, table, with_rowid).await {
                Ok((chunk, n)) => {
                    out.append(chunk)?;
                    stats.rows += n as usize;
                    rep.table(None, table, "done", n, None);
                }
                Err(e) if is_cancelled() => { let _ = e; break; }
                Err(e) => {
                    out.push_str(&format!("-- ERROR exporting {table}: {e}\n"));
                    rep.table(None, table, "error", 0, Some(e.clone()));
                    rep.log("error", format!("{table}: {e}"));
                    stats.failed += 1;
                }
            }
        }
        let seqs: Vec<(String, i64)> = sqlx::query_as::<_, (String, i64)>("SELECT name, CAST(seq AS INTEGER) FROM sqlite_sequence ORDER BY name")
            .fetch_all(pool).await.unwrap_or_default()
            .into_iter().filter(|(n, _)| tables.contains(n)).collect();
        out.push_str(&sqlite_sequence_sql(&seqs));
    } else {
        for t in &tables { rep.table(None, t, "done", 0, None); }
    }

    out.push('\n');
    for s in &after { out.push_str(s); }
    out.push_str("\nCOMMIT;\nPRAGMA foreign_keys=ON;\n");
    out.check()?;
    Ok(stats)
}

/// A virtual table whose rows are not its own: write the rebuild that refills
/// an external-content index (after every table's rows, so its content table
/// is loaded), or say why a contentless one comes back empty.
fn vtab_note(rep: &Reporter, out: &mut Out, table: &str, rows: VtabRows) {
    match rows {
        VtabRows::External => out.push_str(&format!("\nINSERT INTO {0}({0}) VALUES('rebuild');\n", qi(table))),
        VtabRows::Contentless => {
            out.push_str(&format!("\n-- {table}: contentless full-text index; its text isn't stored, so it restores empty.\n"));
            rep.log("warn", format!("{table} is a contentless full-text index: it restores empty; re-index it from its source."));
        }
        VtabRows::Own { .. } => {}
    }
}

/// One SQLite table's rows as multi-row `INSERT` statements. Not `OR REPLACE`:
/// that silently overwrote rows already in the target.
async fn sqlite_dump_rows(rep: &Reporter, pool: &sqlx::SqlitePool, table: &str, with_rowid: bool) -> Result<(Chunk, u64), String> {
    let mut chunk = Chunk::new();
    let mut col_names: Vec<String> = sqlx::query_scalar::<_, String>(
        &format!("SELECT name FROM pragma_table_info({})", ql(table))
    ).fetch_all(pool).await.map_err(|e| e.to_string())?;
    if col_names.is_empty() { return Ok((chunk, 0)); }
    // A full-text table's rowid is its document id, which other rows refer to.
    if with_rowid { col_names.insert(0, "rowid".into()); }

    // `quote()` is SQLite's own value-to-literal function: it returns X'…' for
    // a blob, an escaped 'string' for text, a bare number, or the four
    // characters NULL. Letting the engine do this removes the guesswork a
    // Rust-side decoder would need - and with it the chance of a value it
    // doesn't recognise quietly becoming NULL.
    let select_list = col_names.iter().map(|c| format!("quote({})", qi(c))).collect::<Vec<_>>().join(", ");
    let col_list = col_names.iter().map(|c| qi(c)).collect::<Vec<_>>().join(", ");
    let q = format!("SELECT {select_list} FROM {}", qi(table));

    let mut batch = InsertBatcher::new(
        format!("\nINSERT INTO {} ({col_list}) VALUES", qi(table)),
        "",
        SQLITE_BATCH_BYTES,
    );
    let mut stream = sqlx::query(&q).fetch(pool);
    let mut n = 0u64;
    let mut last = Instant::now();
    while let Some(row) = stream.try_next().await.map_err(|e| e.to_string())? {
        n += 1;
        let buf = batch.row();
        for i in 0..col_names.len() {
            let lit: Option<&str> = row.try_get(i).map_err(|e| {
                format!("Could not read {table}.\"{}\" at row {n}: {e}", col_names[i])
            })?;
            if i > 0 { buf.push_str(", "); }
            buf.push_str(lit.unwrap_or("NULL"));
        }
        batch.end_row(&mut chunk);
        if n % 1024 == 0 {
            if is_cancelled() { return Err("Cancelled".into()); }
            if last.elapsed() >= PROGRESS_EVERY {
                rep.table(None, table, "running", n, None);
                last = Instant::now();
            }
        }
    }
    batch.flush(&mut chunk);
    Ok((chunk, n))
}

// ── SQLite import ─────────────────────────────────────────────────────────────

async fn import_sqlite(rep: &Reporter, pool: &sqlx::SqlitePool, sql: &str) -> Result<ImportResult, String> {
    let started = Instant::now();
    rep.log("info", "Starting restore…");
    let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;
    // FK enforcement off for the load: SQLite checks each row as it lands, so
    // a child table that sorts before its parent would fail row by row. It has
    // to be set outside a transaction, so before the BEGIN below.
    (&mut *conn).execute("PRAGMA foreign_keys = OFF").await.ok();
    (&mut *conn).execute("BEGIN").await.map_err(|e| e.to_string())?;

    let mut run = Runner::new(rep, sql.len());
    let mut sp = Splitter::new(sql, Escapes::Standard);
    while let Some(stmt) = sp.next() {
        let Stmt::Sql(s) = stmt else { run.total += 1; run.fail("COPY blocks are Postgres-only".into()); continue };
        run.total += 1;
        let low = head_lower(&s, 24);
        if low.starts_with("pragma foreign_keys") || is_tx_control(&s) { run.ok += 1; continue; }
        if is_insert(&s) {
            run.queue(s);
            if run.batch_full() { run.flush_lite(&mut *conn).await; }
        } else {
            run.flush_lite(&mut *conn).await;
            run.single_lite(&mut *conn, &s).await;
        }
        run.meter.tick(sp.position(), run.ok, run.errors.len(), false);
        if is_cancelled() { break; }
    }
    if !is_cancelled() { run.flush_lite(&mut *conn).await; }

    let res = if is_cancelled() {
        run.total += sp.count();
        (&mut *conn).execute("ROLLBACK").await.ok();
        rep.log("warn", "Cancelled - rolled back, the database is unchanged");
        run.ok = 0;
        Ok(())
    } else {
        (&mut *conn).execute("COMMIT").await.map(|_| ()).map_err(|e| e.to_string())
    };
    (&mut *conn).execute("PRAGMA foreign_keys = ON").await.ok();
    res?;
    run.meter.tick(sql.len(), run.ok, run.errors.len(), true);
    Ok(finish_import(rep, run.total, run.ok, run.errors, started))
}

/// Shared restore loop state: counts, errors, and the pending INSERT batch.
struct Runner<'a> {
    meter: Meter<'a>,
    total: usize,
    ok: usize,
    errors: Vec<String>,
    batch: Vec<String>,
    batch_bytes: usize,
}

/// Failures streamed to the live log before it only counts them, so a script
/// where every statement fails can't flood the page.
const LOGGED_FAILURES: usize = 200;

impl Runner<'_> {
    /// Record a failed statement and stream it to the restore log.
    fn fail(&mut self, message: String) {
        if self.errors.len() < LOGGED_FAILURES {
            self.meter.rep.log("error", message.clone());
        } else if self.errors.len() == LOGGED_FAILURES {
            self.meter.rep.log("warn", "More statements failed; the rest are counted, not listed");
        }
        self.errors.push(message);
    }
}

impl<'a> Runner<'a> {
    fn new(rep: &'a Reporter, len: usize) -> Self {
        Self { meter: Meter::new(rep, len), total: 0, ok: 0, errors: Vec::new(), batch: Vec::new(), batch_bytes: 0 }
    }

    fn queue(&mut self, s: String) {
        self.batch_bytes += s.len();
        self.batch.push(s);
    }

    fn batch_full(&self) -> bool {
        self.batch_bytes >= RESTORE_BATCH_BYTES || self.batch.len() >= RESTORE_BATCH_STMTS
    }
}

/// `single_*` runs one statement inside a savepoint, so a failure undoes only
/// itself and the surrounding transaction carries on (Postgres would otherwise
/// abort it; SQLite and MySQL just need the partial work undone).
///
/// `flush_*` sends the queued INSERTs in one round trip. If any of them fails
/// the whole batch is rolled back and replayed one by one, so the error lands
/// on the statement that caused it and every other row still goes in.
///
/// One copy per connection type: a generic `Executor` bound here makes the
/// command futures fail tauri's `Send` check.
macro_rules! runner_exec {
    ($single:ident, $flush:ident, $conn:ty) => {
        impl<'a> Runner<'a> {
            async fn $single(&mut self, conn: &mut $conn, stmt: &str) {
                let sql = format!("SAVEPOINT stroke_sp;\n{stmt};\nRELEASE SAVEPOINT stroke_sp");
                match (&mut *conn).execute(sql.as_str()).await {
                    Ok(_) => self.ok += 1,
                    Err(e) => {
                        (&mut *conn).execute("ROLLBACK TO SAVEPOINT stroke_sp; RELEASE SAVEPOINT stroke_sp").await.ok();
                        self.fail(stmt_error(e, stmt));
                    }
                }
            }

            async fn $flush(&mut self, conn: &mut $conn) {
                if self.batch.is_empty() { return; }
                let batch = std::mem::take(&mut self.batch);
                self.batch_bytes = 0;
                // A failing batch is split in halves until the bad statement is
                // alone, instead of replaying all of it one by one: one bad row in
                // 1,000 costs ~20 round trips, not 1,000 (painful on a remote
                // server). Order is kept: the first half always runs first.
                let mut stack: Vec<Vec<String>> = vec![batch];
                while let Some(chunk) = stack.pop() {
                    if is_cancelled() { break; }
                    if chunk.len() == 1 {
                        self.$single(conn, &chunk[0]).await;
                        continue;
                    }
                    let mut sql = String::with_capacity(chunk.iter().map(|s| s.len() + 2).sum::<usize>() + 64);
                    sql.push_str("SAVEPOINT stroke_sp;\n");
                    for s in &chunk { sql.push_str(s); sql.push_str(";\n"); }
                    sql.push_str("RELEASE SAVEPOINT stroke_sp");
                    match (&mut *conn).execute(sql.as_str()).await {
                        Ok(_) => self.ok += chunk.len(),
                        Err(_) => {
                            (&mut *conn).execute("ROLLBACK TO SAVEPOINT stroke_sp; RELEASE SAVEPOINT stroke_sp").await.ok();
                            let mut first = chunk;
                            let second = first.split_off(first.len() / 2);
                            stack.push(second);
                            stack.push(first);
                        }
                    }
                }
            }
        }
    };
}

runner_exec!(single_pg, flush_pg, sqlx::PgConnection);
runner_exec!(single_my, flush_my, sqlx::MySqlConnection);
runner_exec!(single_lite, flush_lite, sqlx::SqliteConnection);

// ── PostgreSQL export ─────────────────────────────────────────────────────────

/// Unwrap a secondary-object catalog query for the Postgres export. On failure
/// (permission error, catalog incompatibility) the export continues without
/// those objects, but says so - both in the log and as a WARNING line in the
/// dump - instead of silently producing an incomplete backup.
fn catalog_or_warn<T>(res: Result<Vec<T>, sqlx::Error>, rep: &Reporter, out: &mut Out, kind: &str) -> Vec<T> {
    match res {
        Ok(v) => v,
        Err(e) => {
            rep.log("warn", format!("Could not export {kind}: {e}"));
            out.push_str(&format!("-- WARNING: could not export {kind}: {e}\n\n"));
            Vec::new()
        }
    }
}

use super::pg_ddl::{self, PgTable};

/// Every foreign key in the given schemas as a ready-to-run ALTER TABLE.
///
/// This used to be written with `\` line continuations, which in Rust also eat
/// the next line's leading whitespace: `… c\` + `JOIN …` became `cJOIN`, every
/// backup failed this query with `syntax error at or near "pg_catalog"`, and
/// restores came back with no foreign keys at all. A raw string keeps the
/// newlines.
const PG_FK_SQL: &str = r#"
    SELECT n.nspname::text, t.relname::text,
           format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s',
                  n.nspname, t.relname, c.conname, pg_get_constraintdef(c.oid)),
           rn.nspname::text, r.relname::text, c.conname::text
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_catalog.pg_class r ON r.oid = c.confrelid
    JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
    WHERE c.contype = 'f' AND n.nspname = ANY($1) AND c.conparentid = 0
    ORDER BY n.nspname, t.relname, c.conname
"#;

async fn export_postgres(
    rep: &Reporter,
    pool: &sqlx::PgPool,
    schema_filter: Option<&str>,
    table_filter: Option<&[String]>,
    opts: &ExportOptions,
    out: &mut Out,
) -> Result<Stats, String> {
    // Catalog reads go through one connection whose search_path is only
    // pg_catalog, so every name the server deparses comes schema-qualified.
    let mut cat = pg_ddl::catalog_conn(pool).await?;
    let schemas: Vec<String> = if let Some(s) = schema_filter {
        vec![s.to_string()]
    } else {
        sqlx::query_scalar(
            "SELECT nspname::text FROM pg_catalog.pg_namespace \
             WHERE nspname NOT IN ('pg_catalog','information_schema','pg_toast') \
               AND nspname NOT LIKE 'pg_temp_%' AND nspname NOT LIKE 'pg_toast_temp_%' \
             ORDER BY nspname"
        )
        .fetch_all(&mut *cat).await.map_err(|e| e.to_string())?
    };

    rep.log("info", format!("Starting PostgreSQL export ({} schema{})…", schemas.len(), if schemas.len() == 1 { "" } else { "s" }));

    out.push_str(&backup_header("PostgreSQL", schema_filter));
    out.push_str("SET client_encoding = 'UTF8';\n");
    out.push_str("SET standard_conforming_strings = on;\n");
    // Function bodies are validated against tables that may not exist yet at
    // that point of the script; pg_dump turns this off for the same reason.
    out.push_str("SET check_function_bodies = false;\n\n");

    for s in &schemas {
        // `public` exists everywhere, and creating it needs CREATE on the
        // database, which most roles lack since PG 15.
        if s != "public" {
            out.push_str(&format!("CREATE SCHEMA IF NOT EXISTS {};\n", qi(s)));
        }
    }
    out.push('\n');

    // ── Extensions ── Before anything that uses them: a column defaulting to
    // uuid_generate_v4() needs uuid-ossp, a geometry column needs PostGIS.
    // Without these a restore into a fresh database (an RDS instance, say)
    // failed on every such table and rolled back. Each is guarded, so one the
    // target cannot install is a warning, not a failed restore; the objects
    // the extension owns are left out below, since it brings them itself.
    let res = sqlx::query_as::<_, (String, String)>(
        "SELECT e.extname::text, n.nspname::text \
         FROM pg_catalog.pg_extension e \
         JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace \
         WHERE e.extname <> 'plpgsql' ORDER BY e.oid"
    )
    .fetch_all(&mut *cat).await;
    let exts = catalog_or_warn(res, rep, out, "extensions");
    if !exts.is_empty() {
        out.push_str("-- Extensions\n");
        for (name, schema) in &exts {
            out.push_str(&pg_create_extension_guarded(name, Some(schema)));
        }
        out.push('\n');
    }

    // ── Catalog: one query per object kind for every schema at once. Per-table
    // lookups cost three round trips a table, which on a far host is seconds.
    let tables = pg_ddl::load_tables(&mut cat, &schemas, table_filter).await?;
    let exported: std::collections::HashSet<(String, String)> =
        tables.iter().map(|t| (t.schema.clone(), t.name.clone())).collect();

    // ── Types ── enums, composites, domains and ranges, each after the
    // types it's built from. A table using one can't be created without it.
    let mut domain_checks: Vec<String> = Vec::new();
    if opts.include_enums {
        let res = pg_ddl::load_types(&mut cat, &schemas).await;
        let types = match res {
            Ok(t) => t,
            Err(e) => {
                rep.log("warn", format!("Could not export types: {e}"));
                out.push_str(&format!("-- WARNING: could not export types: {e}\n\n"));
                Vec::new()
            }
        };
        if !types.is_empty() {
            out.push_str("-- Types\n");
            for t in &types {
                out.push_str(&pg_ddl::if_absent(&t.create_sql(false)));
                domain_checks.extend(t.checks_sql());
            }
            out.push('\n');
        }
    }
    // ── Sequences ── (created before the tables whose defaults call them)
    let mut setvals: Vec<String> = Vec::new();
    let mut owned_by: Vec<String> = Vec::new();
    if opts.include_sequences {
        let res = sqlx::query(
            r#"
            SELECT s.schemaname::text, s.sequencename::text, s.data_type::text,
                   s.start_value, s.min_value, s.max_value, s.increment_by, s.cycle, s.last_value,
                   dn.nspname::text AS ident_schema, dt.relname::text AS ident_table, da.attname::text AS ident_col,
                   d.deptype::text, s.cache_size,
                   ARRAY(SELECT un.nspname::text FROM pg_catalog.pg_depend ud
                         JOIN pg_catalog.pg_attrdef ad ON ud.classid = 'pg_catalog.pg_attrdef'::regclass AND ad.oid = ud.objid
                         JOIN pg_catalog.pg_class ut ON ut.oid = ad.adrelid
                         JOIN pg_catalog.pg_namespace un ON un.oid = ut.relnamespace
                         WHERE ud.refclassid = 'pg_catalog.pg_class'::regclass AND ud.refobjid = sc.oid ORDER BY ut.oid),
                   ARRAY(SELECT ut.relname::text FROM pg_catalog.pg_depend ud
                         JOIN pg_catalog.pg_attrdef ad ON ud.classid = 'pg_catalog.pg_attrdef'::regclass AND ad.oid = ud.objid
                         JOIN pg_catalog.pg_class ut ON ut.oid = ad.adrelid
                         WHERE ud.refclassid = 'pg_catalog.pg_class'::regclass AND ud.refobjid = sc.oid ORDER BY ut.oid)
            FROM pg_catalog.pg_sequences s
            JOIN pg_catalog.pg_namespace sn ON sn.nspname = s.schemaname
            JOIN pg_catalog.pg_class sc ON sc.relnamespace = sn.oid AND sc.relname = s.sequencename
            LEFT JOIN pg_catalog.pg_depend d
                   ON d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = sc.oid
                  AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.deptype IN ('i', 'a') AND d.refobjsubid > 0
            LEFT JOIN pg_catalog.pg_class dt ON dt.oid = d.refobjid
            LEFT JOIN pg_catalog.pg_namespace dn ON dn.oid = dt.relnamespace
            LEFT JOIN pg_catalog.pg_attribute da ON da.attrelid = d.refobjid AND da.attnum = d.refobjsubid
            WHERE s.schemaname = ANY($1)
              AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend xd
                              WHERE xd.classid = 'pg_catalog.pg_class'::regclass AND xd.objid = sc.oid AND xd.deptype = 'e')
            ORDER BY 1, 2
            "#,
        )
        .bind(&schemas).fetch_all(&mut *cat).await;
        let seqs = catalog_or_warn(res, rep, out, "sequences");
        let mut created = false;
        for r in &seqs {
            let schema: String = r.try_get(0).unwrap_or_default();
            let name: String = r.try_get(1).unwrap_or_default();
            let last: Option<i64> = r.try_get(8).ok().flatten();
            let owner_table: Option<String> = r.try_get(10).ok().flatten();
            let deptype: Option<String> = r.try_get(12).ok().flatten();
            let ident_table = owner_table.clone().filter(|_| deptype.as_deref() == Some("i"));
            if let Some(it) = ident_table {
                // An identity column's sequence comes with its table (under a
                // name the target picks), so it is only fast-forwarded.
                let is_schema: String = r.try_get(9).unwrap_or_default();
                let col: String = r.try_get(11).unwrap_or_default();
                if let Some(v) = last {
                    if exported.contains(&(is_schema.clone(), it.clone())) {
                        setvals.push(format!(
                            "SELECT pg_catalog.setval(pg_catalog.pg_get_serial_sequence({}, {}), {v}, true);\n",
                            ql(&qn(&is_schema, &it)), ql(&col)
                        ));
                    }
                }
                continue;
            }
            // A serial column's sequence (OWNED BY the column) goes with its
            // table; a standalone one with any exported table whose default
            // uses it. Without a table filter, every sequence goes.
            if table_filter.is_some() {
                let wanted = match &owner_table {
                    Some(t) => exported.contains(&(r.try_get::<String, _>(9).unwrap_or_default(), t.clone())),
                    None => {
                        let us: Vec<String> = r.try_get(14).unwrap_or_default();
                        let ut: Vec<String> = r.try_get(15).unwrap_or_default();
                        us.into_iter().zip(ut).any(|k| exported.contains(&k))
                    }
                };
                if !wanted { continue; }
            }
            if let Some(t) = &owner_table {
                let os: String = r.try_get(9).unwrap_or_default();
                let col: String = r.try_get(11).unwrap_or_default();
                owned_by.push(format!("ALTER SEQUENCE {} OWNED BY {}.{};\n", qn(&schema, &name), qn(&os, t), qi(&col)));
            }
            if !created { out.push_str("-- Sequences\n"); created = true; }
            let dtype: String = r.try_get(2).unwrap_or_else(|_| "bigint".into());
            let start: i64 = r.try_get(3).unwrap_or(1);
            let min: i64 = r.try_get(4).unwrap_or(1);
            let max: i64 = r.try_get(5).unwrap_or(i64::MAX);
            let inc: i64 = r.try_get(6).unwrap_or(1);
            let cycle: bool = r.try_get(7).unwrap_or(false);
            let cycle_str = if cycle { "CYCLE" } else { "NO CYCLE" };
            let cache: i64 = r.try_get(13).unwrap_or(1);
            out.push_str(&format!(
                "CREATE SEQUENCE IF NOT EXISTS {}\n    AS {dtype}\n    START WITH {start}\n    INCREMENT BY {inc}\n    MINVALUE {min}\n    MAXVALUE {max}\n    CACHE {cache}\n    {cycle_str};\n",
                qn(&schema, &name)
            ));
            if let Some(v) = last {
                setvals.push(format!("SELECT pg_catalog.setval({}, {v}, true);\n", ql(&qn(&schema, &name))));
            }
        }
        if created { out.push('\n'); }
    }

    // ── Functions & Procedures ── before the tables: a column default, a
    // generated column, an expression index or a CHECK may call one, and
    // check_function_bodies is off, so a body may name tables not made yet.
    // Those whose signature or SQL-standard body uses a table or view wait
    // for it (stage 1 after the tables, stage 2 after the views).
    let mut funcs: Vec<(i32, String)> = Vec::new();
    let mut aggregates: Vec<String> = Vec::new();
    if opts.include_functions {
        let res = sqlx::query_as::<_, (i32, String)>(pg_ddl::FUNCTIONS_SQL).bind(&schemas).fetch_all(&mut *cat).await;
        funcs = catalog_or_warn(res, rep, out, "functions/procedures");
        let res = sqlx::query_scalar::<_, String>(pg_ddl::AGGREGATES_SQL).bind(&schemas).fetch_all(&mut *cat).await;
        aggregates = catalog_or_warn(res, rep, out, "aggregates");
    }
    let write_funcs = |out: &mut Out, stage: i32| {
        let mut first = true;
        for (_, def) in funcs.iter().filter(|(s, _)| *s == stage) {
            if first { out.push_str("-- Functions & Procedures\n"); first = false; }
            // pg_get_functiondef already includes CREATE OR REPLACE FUNCTION
            out.push_str(def.trim());
            if !def.trim().ends_with(';') { out.push(';'); }
            out.push_str("\n\n");
        }
    };
    write_funcs(out, 0);
    if !domain_checks.is_empty() {
        out.push_str("-- Domain constraints\n");
        for c in &domain_checks { out.push_str(&pg_ddl::if_absent(c)); }
        out.push('\n');
    }

    // ── Tables ──
    if opts.include_schema {
        for t in &tables {
            out.push_str(&pg_ddl::create_table_sql(t, true, |k| exported.contains(k), &[]));
            out.push_str(&pg_ddl::comments_sql(t));
        }
        out.push('\n');
        // A serial column's sequence belongs to it again: dropping the table
        // drops it, and pg_get_serial_sequence finds it.
        if !owned_by.is_empty() {
            for o in &owned_by { out.push_str(o); }
            out.push('\n');
        }
    }
    write_funcs(out, 1);
    // Aggregates after every function they may be built from, before the
    // views that call them.
    if !aggregates.is_empty() {
        out.push_str("-- Aggregates\n");
        for a in &aggregates { out.push_str(&pg_ddl::if_absent(a)); }
        out.push('\n');
    }

    rep.plan(tables.iter().map(|t| PlanEntry {
        schema: Some(t.schema.clone()), name: t.name.clone(), est_rows: t.est_rows,
    }).collect());

    // ── Data ──
    let mut stats = Stats { tables: tables.len(), ..Stats::default() };
    if opts.include_data && !tables.is_empty() {
        pg_export_data(rep, pool, &tables, out, &mut stats).await?;
        if !setvals.is_empty() && !is_cancelled() {
            out.push_str("-- Sequence values\n");
            for s in &setvals { out.push_str(s); }
            out.push('\n');
        }
    } else {
        for t in &tables { rep.table(Some(&t.schema), &t.name, "done", 0, None); }
    }
    if is_cancelled() { return Ok(stats); }

    if opts.include_schema && !tables.is_empty() {
        // ── Indexes ── (after the data: one build beats row-by-row maintenance)
        let res = sqlx::query_as::<_, (String, String, String)>(
            "SELECT n.nspname::text, t.relname::text, pg_get_indexdef(i.oid) \
             FROM pg_catalog.pg_index ix \
             JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid \
             JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace \
             WHERE n.nspname = ANY($1) AND NOT ix.indisprimary \
               AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits pi WHERE pi.inhrelid = i.oid) \
               AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k \
                               WHERE k.conindid = i.oid AND k.conrelid = ix.indrelid AND k.contype IN ('p', 'u', 'x')) \
             ORDER BY 1, 2, i.relname"
        )
        .bind(&schemas).fetch_all(&mut *cat).await;
        let indexes = catalog_or_warn(res, rep, out, "indexes");
        let mut first = true;
        for (schema, table, def) in &indexes {
            if !exported.contains(&(schema.clone(), table.clone())) { continue; }
            if first { out.push_str("-- Indexes\n"); first = false; }
            // A partitioned table's index is written ON ONLY the parent; built
            // without ONLY it cascades to every partition, which is why the
            // partitions' own copies are left out above.
            let safe = def
                .replacen(" ON ONLY ", " ON ", 1)
                .replacen("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", 1)
                .replacen("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS ", 1);
            out.push_str(&safe);
            out.push_str(";\n");
        }
        if !first { out.push('\n'); }

        // ── CHECK, UNIQUE and exclusion constraints ── after the rows, so
        // they're checked once, and before the foreign keys that may lean
        // on a UNIQUE. Their indexes come with them (left out above).
        // Copies a parent or partitioned table hands down are skipped:
        // adding the constraint to the parent recreates them.
        let res = sqlx::query_as::<_, (String, String, String)>(
            "SELECT n.nspname::text, t.relname::text, \
                    pg_catalog.format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', n.nspname, t.relname, c.conname, pg_catalog.pg_get_constraintdef(c.oid)) \
             FROM pg_catalog.pg_constraint c \
             JOIN pg_catalog.pg_class t ON t.oid = c.conrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace \
             WHERE c.contype IN ('c', 'u', 'x') AND n.nspname = ANY($1) AND t.relkind IN ('r', 'p') \
               AND c.coninhcount = 0 AND c.conparentid = 0 \
             ORDER BY 1, 2, c.contype, c.conname"
        )
        .bind(&schemas).fetch_all(&mut *cat).await;
        let constraints = catalog_or_warn(res, rep, out, "constraints");
        let mut first = true;
        for (schema, table, def) in &constraints {
            if !exported.contains(&(schema.clone(), table.clone())) { continue; }
            if first { out.push_str("-- Constraints\n"); first = false; }
            out.push_str(def);
            out.push_str(";\n");
        }
        if !first { out.push('\n'); }

        // ── Foreign keys ── (last, once every table and row is in place)
        let res = sqlx::query_as::<_, (String, String, String, String, String, String)>(PG_FK_SQL)
            .bind(&schemas).fetch_all(&mut *cat).await;
        let fks = catalog_or_warn(res, rep, out, "foreign keys");
        let mut first = true;
        for (schema, table, def, ref_schema, ref_table, name) in &fks {
            if !exported.contains(&(schema.clone(), table.clone())) { continue; }
            if !exported.contains(&(ref_schema.clone(), ref_table.clone())) {
                // The table it points at isn't in this backup, so the
                // constraint couldn't be created on restore.
                let msg = format!("{schema}.{table}: foreign key {name} references {ref_schema}.{ref_table}, which isn't in this backup, so it was left out");
                rep.log("warn", msg.clone());
                out.push_str(&format!("-- {msg}\n"));
                continue;
            }
            if first { out.push_str("-- Foreign keys\n"); first = false; }
            out.push_str(def);
            out.push_str(";\n");
        }
        if !first { out.push('\n'); }
    }

    // ── Views and materialized views ── each after the views it reads. A
    // materialized view is created empty and refreshed at the very end,
    // once every table, function and view it may read is in place.
    let mut refresh: Vec<String> = Vec::new();
    if opts.include_views {
        let views = match pg_ddl::load_views(&mut cat, &schemas).await {
            Ok(v) => v,
            Err(e) => {
                rep.log("warn", format!("Could not export views: {e}"));
                out.push_str(&format!("-- WARNING: could not export views: {e}\n\n"));
                Vec::new()
            }
        };
        if !views.is_empty() {
            out.push_str("-- Views\n");
            for v in &views {
                out.push_str(&v.create_sql(opts.include_data));
                if v.materialized && v.populated && opts.include_data {
                    refresh.push(format!("REFRESH MATERIALIZED VIEW {};\n", v.qname()));
                }
            }
            out.push('\n');
        }
        if views.iter().any(|v| v.materialized) && opts.include_schema {
            let res = sqlx::query_scalar::<_, String>(
                "SELECT pg_catalog.pg_get_indexdef(i.oid) \
                 FROM pg_catalog.pg_index ix \
                 JOIN pg_catalog.pg_class i ON i.oid = ix.indexrelid \
                 JOIN pg_catalog.pg_class t ON t.oid = ix.indrelid \
                 JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace \
                 WHERE n.nspname = ANY($1) AND t.relkind = 'm' \
                 ORDER BY n.nspname, t.relname, i.relname"
            )
            .bind(&schemas).fetch_all(&mut *cat).await;
            let idx = catalog_or_warn(res, rep, out, "materialized view indexes");
            if !idx.is_empty() {
                out.push_str("-- Materialized view indexes\n");
                for d in &idx {
                    out.push_str(&d.replacen("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", 1)
                        .replacen("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS ", 1));
                    out.push_str(";\n");
                }
                out.push('\n');
            }
        }
    }

    write_funcs(out, 2);

    // ── Triggers ──
    if opts.include_triggers {
        let res = sqlx::query_as::<_, (String, String, String)>(
            "SELECT n.nspname::text, c.relname::text, pg_get_triggerdef(t.oid) \
             FROM pg_catalog.pg_trigger t \
             JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid \
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = ANY($1) AND NOT t.tgisinternal \
               AND COALESCE((pg_catalog.to_jsonb(t) ->> 'tgparentid')::oid, 0) = 0 \
             ORDER BY 1, 2, t.tgname"
        )
        .bind(&schemas).fetch_all(&mut *cat).await;
        let triggers = catalog_or_warn(res, rep, out, "triggers");
        let mut first = true;
        for (schema, table, def) in &triggers {
            if table_filter.is_some() && !exported.contains(&(schema.clone(), table.clone())) { continue; }
            if first { out.push_str("-- Triggers\n"); first = false; }
            out.push_str(def.trim());
            out.push_str(";\n");
        }
        if !first { out.push('\n'); }
    }

    if !refresh.is_empty() {
        out.push_str("-- Materialized view contents\n");
        for r in &refresh { out.push_str(r); }
        out.push('\n');
    }

    // ── Row level security ── last, so neither the restore's own COPY nor a
    // materialized view refresh is filtered by it. A policy naming a role
    // the target lacks is a warning, not a failed restore.
    if opts.include_schema && !tables.is_empty() {
        let res = sqlx::query_as::<_, (String, String, String)>(pg_ddl::RLS_SQL).bind(&schemas).fetch_all(&mut *cat).await;
        let rls = catalog_or_warn(res, rep, out, "row level security");
        let mut first = true;
        for (schema, table, stmt) in &rls {
            if !exported.contains(&(schema.clone(), table.clone())) { continue; }
            if first { out.push_str("-- Row level security\n"); first = false; }
            if stmt.starts_with("CREATE POLICY") {
                out.push_str(&pg_ddl::policy_guarded(stmt));
            } else {
                out.push_str(stmt);
                out.push_str(";\n");
            }
        }
        if !first { out.push('\n'); }
    }

    out.check()?;
    Ok(stats)
}

/// Copy every table's rows into the dump, `PG_PARALLEL` at a time.
///
/// All workers read from one exported snapshot (as `pg_dump -j` does), so the
/// tables are mutually consistent even though they're read on different
/// connections. Results are written in table order whatever order they finish.
async fn pg_export_data(
    rep: &Reporter,
    pool: &sqlx::PgPool,
    tables: &[PgTable],
    out: &mut Out,
    stats: &mut Stats,
) -> Result<(), String> {
    // The leader holds the snapshot open until every worker has started on it.
    let mut leader = None;
    let mut snapshot: Option<String> = None;
    if tables.len() > 1 {
        if let Ok(mut conn) = pool.acquire().await {
            if (&mut *conn).execute("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY").await.is_ok() {
                match sqlx::query_scalar::<_, String>("SELECT pg_catalog.pg_export_snapshot()").fetch_one(&mut *conn).await {
                    Ok(s) if s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') => snapshot = Some(s),
                    _ => { (&mut *conn).execute("ROLLBACK").await.ok(); }
                }
            }
            leader = Some(conn);
        }
    }

    let snap = snapshot.as_deref();
    let jobs: Vec<_> = tables.iter().map(|t| Box::pin(pg_copy_table(rep, pool, snap, t))).collect();
    let mut results = futures::stream::iter(jobs).buffered(PG_PARALLEL);
    let mut outcome = Ok(());
    let mut idx = 0usize;
    while let Some(res) = results.next().await {
        let t = &tables[idx];
        idx += 1;
        match res {
            Ok((chunk, rows)) => {
                if let Err(e) = out.append(chunk) { outcome = Err(e); break; }
                stats.rows += rows as usize;
                rep.table(Some(&t.schema), &t.name, "done", rows, None);
            }
            Err(_) if is_cancelled() => break,
            Err(e) => {
                out.push_str(&format!("-- ERROR exporting {}.{}: {e}\n\n", t.schema, t.name));
                rep.table(Some(&t.schema), &t.name, "error", 0, Some(e.clone()));
                rep.log("error", format!("{}.{}: {e}", t.schema, t.name));
                stats.failed += 1;
            }
        }
    }
    drop(results);

    if let Some(mut conn) = leader {
        if snapshot.is_some() { (&mut *conn).execute("COMMIT").await.ok(); }
    }
    outcome
}

/// One table through `COPY … TO STDOUT`, passed through untouched as a
/// pg_dump-style `COPY … FROM stdin` block.
async fn pg_copy_table(
    rep: &Reporter,
    pool: &sqlx::PgPool,
    snapshot: Option<&str>,
    t: &PgTable,
) -> Result<(Chunk, u64), String> {
    let mut chunk = Chunk::new();
    // A generated column rejects an explicit value, so it's left out of the
    // copy. A partitioned table holds no rows itself; its partitions do.
    let cols: Vec<&pg_ddl::PgCol> = t.cols.iter().filter(|c| !c.is_generated()).collect();
    if cols.is_empty() || t.is_partitioned() || is_cancelled() {
        return if is_cancelled() { Err("Cancelled".into()) } else { Ok((chunk, 0)) };
    }
    let target = qn(&t.schema, &t.name);
    let col_list = cols.iter().map(|c| qi(&c.name)).collect::<Vec<_>>().join(", ");
    let copy_out = if cols.iter().any(|c| c.base.eq_ignore_ascii_case("money")) {
        // money's text form is locale-formatted ("$1,234.56") and only reads
        // back under the same lc_monetary. numeric is portable.
        let sel = cols.iter().map(|c| {
            if c.base.eq_ignore_ascii_case("money") { format!("{}::numeric", qi(&c.name)) } else { qi(&c.name) }
        }).collect::<Vec<_>>().join(", ");
        format!("COPY (SELECT {sel} FROM {target}) TO STDOUT")
    } else {
        format!("COPY {target} ({col_list}) TO STDOUT")
    };

    rep.table(Some(&t.schema), &t.name, "running", 0, None);
    let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;

    let res: Result<u64, String> = async {
        // SET LOCAL keeps these off the pooled connection afterwards.
        //  - extra_float_digits 3: floats read back bit-identical (pre-PG12)
        //  - ISO dates / postgres intervals: the forms every server parses
        //  - row_security off: a role that row level security filters gets
        //    an error instead of a silently partial table (pg_dump does this)
        let settings = "SET LOCAL extra_float_digits = 3; SET LOCAL datestyle = 'ISO, YMD'; SET LOCAL intervalstyle = 'postgres'; SET LOCAL row_security = off";
        let snapped = match snapshot {
            Some(s) => (&mut *conn).execute(format!(
                "BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY; SET TRANSACTION SNAPSHOT '{s}'; {settings}"
            ).as_str()).await.is_ok(),
            None => false,
        };
        if !snapped {
            if snapshot.is_some() { (&mut *conn).execute("ROLLBACK").await.ok(); }
            (&mut *conn).execute(format!("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY; {settings}").as_str()).await.map_err(|e| e.to_string())?;
        }

        chunk.put_str(&format!("COPY {target} ({col_list}) FROM stdin;\n"));
        let mut rows = 0u64;
        let mut last = Instant::now();
        {
            let mut stream = conn.copy_out_raw(&copy_out).await.map_err(|e| e.to_string())?;
            while let Some(buf) = stream.try_next().await.map_err(|e| e.to_string())? {
                rows += count_rows_in(&buf);
                chunk.put(&buf);
                if is_cancelled() { return Err("Cancelled".to_string()); }
                if last.elapsed() >= PROGRESS_EVERY {
                    rep.table(Some(&t.schema), &t.name, "running", rows, None);
                    last = Instant::now();
                }
            }
        }
        (&mut *conn).execute("COMMIT").await.map_err(|e| e.to_string())?;
        chunk.put_str("\\.\n\n");
        Ok(rows)
    }.await;

    match res {
        Ok(rows) => Ok((chunk, rows)),
        Err(e) => {
            // Mid-COPY or mid-transaction: don't hand this back to the pool.
            conn.close_on_drop();
            Err(pg_explain_copy_error(e))
        }
    }
}

/// The server's RLS refusal names the policy but not what to do about it.
fn pg_explain_copy_error(e: String) -> String {
    if e.contains("row-level security") {
        format!("{e}. Row level security hides rows of this table from the backup's role, so it was not backed up. Back up as the table owner or a role with BYPASSRLS")
    } else {
        e
    }
}

// ── PostgreSQL import ─────────────────────────────────────────────────────────

fn pg_error_code(e: &sqlx::Error) -> Option<String> {
    match e {
        sqlx::Error::Database(d) => d.code().map(|c| c.into_owned()),
        _ => None,
    }
}

/// `COPY target (cols) FROM stdin` → (`target`, `Some("cols")`).
fn parse_copy_target(stmt: &str) -> Option<(String, Option<String>)> {
    let rest = stmt.trim_start().get(4..)?.trim_start();
    let lower = rest.to_ascii_lowercase();
    let from = lower.rfind(" from stdin")?;
    let head = rest[..from].trim();
    match (head.find('('), head.rfind(')')) {
        (Some(o), Some(c)) if c > o => Some((head[..o].trim().to_string(), Some(head[o + 1..c].trim().to_string()))),
        _ => Some((head.to_string(), None)),
    }
}

/// Statements that can go in a multi-statement batch inside the restore's
/// transaction. `low` is the lowercased head of the statement.
fn pg_batchable(low: &str) -> bool {
    let no = ["create database", "drop database", "vacuum", "create index concurrently",
        "drop index concurrently", "reindex", "alter system", "cluster", "alter database"];
    !no.iter().any(|p| low.starts_with(p))
        && !(low.starts_with("create unique index concurrently"))
}

/// What a script's DDL calls or declares, and the extension that provides it.
/// Matched against lowercased DDL only, never row data.
const SCRIPT_EXTENSIONS: &[(&str, &[&str])] = &[
    ("uuid-ossp", &["uuid_generate_v1", "uuid_generate_v3", "uuid_generate_v4", "uuid_generate_v5", "uuid_nil()"]),
    ("pgcrypto", &["gen_salt(", "pgp_sym_encrypt", "pgp_sym_decrypt", "hmac("]),
    ("citext", &[" citext", ".citext", "\"citext\""]),
    ("hstore", &[" hstore", ".hstore", "\"hstore\""]),
    ("postgis", &["geometry(", "geography(", ".geometry", ".geography", " geometry,", " geometry\n", " geometry not null", " geography,"]),
    ("pg_trgm", &["gin_trgm_ops", "gist_trgm_ops"]),
    ("vector", &[" vector(", ".vector(", "vector_cosine_ops", "vector_l2_ops", "vector_ip_ops"]),
    ("ltree", &[" ltree", ".ltree"]),
    ("unaccent", &["unaccent("]),
];

/// Most a script's head is scanned for DDL when it has no COPY block to stop at.
const EXT_SCAN_MAX: usize = 64 * 1024 * 1024;

/// Extensions a backup relies on, created before it runs when the target
/// lacks them.
///
/// A backup made before Stroke wrote extensions into its scripts (or by a
/// tool that leaves them out) restored into a fresh database - a new RDS
/// database, say - failed on every table defaulting to uuid_generate_v4():
/// "function uuid_generate_v4() does not exist", 93 failures, rolled back.
/// The DDL says which extensions it needs, so this reads it (the part before
/// the first COPY block and after the last; the rows in between are never
/// scanned) and adds what is missing. Each in a savepoint: one the server or
/// the role will not allow is a warning naming the fix, and the restore goes
/// on to report the real failures.
async fn pg_ensure_script_extensions(conn: &mut sqlx::PgConnection, sql: &str, rep: &Reporter) {
    let floor = |i: usize| { let mut i = i.min(sql.len()); while !sql.is_char_boundary(i) { i -= 1; } i };
    let head_end = sql.find("\nCOPY ").unwrap_or_else(|| floor(EXT_SCAN_MAX));
    let mut ddl = sql[..head_end].to_ascii_lowercase();
    if let Some(i) = sql.rfind("\n\\.\n") {
        if i > head_end {
            let start = floor(i.max(sql.len().saturating_sub(EXT_SCAN_MAX)));
            ddl.push_str(&sql[start..].to_ascii_lowercase());
        }
    }
    let mut wanted: Vec<&str> = SCRIPT_EXTENSIONS
        .iter()
        .filter(|(_, needles)| needles.iter().any(|n| ddl.contains(n)))
        .map(|(name, _)| *name)
        .collect();
    // Built into Postgres 13 and later; from pgcrypto before that.
    if ddl.contains("gen_random_uuid") {
        let builtin: Option<bool> = sqlx::Executor::fetch_one(&mut *conn, "SELECT to_regproc('gen_random_uuid') IS NOT NULL")
            .await.ok().and_then(|r| r.try_get::<bool, _>(0).ok());
        if builtin == Some(false) && !wanted.contains(&"pgcrypto") { wanted.push("pgcrypto"); }
    }
    for name in wanted {
        // A name from SCRIPT_EXTENSIONS, quoted as a literal: no bind needed.
        let probe = format!("SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = {})", ql(name));
        let have: Option<bool> = sqlx::Executor::fetch_one(&mut *conn, probe.as_str())
            .await.ok().and_then(|r| r.try_get::<bool, _>(0).ok());
        if have != Some(false) { continue; }
        let create = format!("SAVEPOINT stroke_ext; CREATE EXTENSION IF NOT EXISTS {} CASCADE; RELEASE SAVEPOINT stroke_ext", qi(name));
        match sqlx::Executor::execute(&mut *conn, create.as_str()).await {
            Ok(_) => rep.log("info", format!("Added the {name} extension, which this backup's tables use.")),
            Err(e) => {
                let _ = sqlx::Executor::execute(&mut *conn, "ROLLBACK TO SAVEPOINT stroke_ext; RELEASE SAVEPOINT stroke_ext").await;
                let msg = e.to_string();
                let msg = msg.strip_prefix("error returned from database: ").unwrap_or(&msg);
                rep.log("warn", format!(
                    "This backup uses the {name} extension, which could not be added ({msg}). An admin can run CREATE EXTENSION \"{name}\"; on the target, then restore again."
                ));
            }
        }
    }
}

async fn import_postgres(rep: &Reporter, pool: &sqlx::PgPool, sql: &str) -> Result<ImportResult, String> {
    let started = Instant::now();
    rep.log("info", "Starting restore…");
    let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;
    // The dump's SETs (and our own) are session-level; this connection is
    // closed afterwards rather than returned to the pool carrying them.
    conn.close_on_drop();

    (&mut *conn).execute("BEGIN").await.map_err(|e| e.to_string())?;
    // Skip triggers and FK checks during the load when the role may (superuser
    // or granted). Inside a savepoint: a refused SET would otherwise abort the
    // whole transaction and fail every statement after it. Our own dumps add
    // FKs and triggers after the data, so they don't need it.
    if (&mut *conn).execute("SAVEPOINT stroke_rr; SET LOCAL session_replication_role = replica; RELEASE SAVEPOINT stroke_rr").await.is_err()
    {
        (&mut *conn).execute("ROLLBACK TO SAVEPOINT stroke_rr; RELEASE SAVEPOINT stroke_rr").await.ok();
    }
    pg_ensure_script_extensions(&mut conn, sql, rep).await;

    let mut run = Runner::new(rep, sql.len());
    let mut sp = Splitter::new(sql, Escapes::Standard);
    while let Some(stmt) = sp.next() {
        run.total += 1;
        match stmt {
            Stmt::Sql(s) => {
                let low = head_lower(&s, 40);
                if low.starts_with("set session_replication_role")
                    || low.starts_with("set client_encoding")
                    || low.starts_with("set standard_conforming")
                    || is_tx_control(&s)
                {
                    run.ok += 1;
                    continue;
                }
                // Postgres DDL is transactional, so schema statements batch like
                // INSERTs: one round trip per ~1,000 instead of one each. Only
                // what cannot run inside a transaction goes alone.
                if is_insert(&s) || pg_batchable(&low) {
                    run.queue(s);
                    if run.batch_full() { run.flush_pg(&mut *conn).await; }
                } else {
                    run.flush_pg(&mut *conn).await;
                    run.single_pg(&mut *conn, &s).await;
                }
            }
            Stmt::Copy { sql: copy_sql, data } => {
                run.flush_pg(&mut *conn).await;
                match pg_copy_in(&mut conn, &copy_sql, data).await {
                    Ok(()) => run.ok += 1,
                    Err(e) => run.fail(stmt_error(e, &copy_sql)),
                }
            }
        }
        run.meter.tick(sp.position(), run.ok, run.errors.len(), false);
        if is_cancelled() { break; }
    }
    if !is_cancelled() { run.flush_pg(&mut *conn).await; }

    if is_cancelled() {
        run.total += sp.count();
        // Everything so far is inside this transaction, so cancelling can still
        // undo it in full. Committing here would leave the database holding an
        // arbitrary prefix of the dump - the one outcome a cancel must not have.
        (&mut *conn).execute("ROLLBACK").await.map_err(|e| e.to_string())?;
        rep.log("warn", "Cancelled - rolled back, the database is unchanged");
        return Ok(finish_import(rep, run.total, 0, run.errors, started));
    }
    (&mut *conn).execute("COMMIT").await.map_err(|e| e.to_string())?;
    run.meter.tick(sql.len(), run.ok, run.errors.len(), true);
    Ok(finish_import(rep, run.total, run.ok, run.errors, started))
}

/// Feed one COPY block. A table that already holds some of the rows rejects
/// the whole COPY on the first duplicate key; in that case the rows go through
/// a temp table and `ON CONFLICT DO NOTHING`, which is what the old
/// INSERT-per-row dumps did, so restoring over existing data still works.
async fn pg_copy_in(
    conn: &mut sqlx::pool::PoolConnection<sqlx::Postgres>,
    stmt: &str,
    data: &str,
) -> Result<(), String> {
    async fn send(conn: &mut sqlx::PgConnection, stmt: &str, data: &str) -> Result<u64, sqlx::Error> {
        let mut copy = conn.copy_in_raw(stmt).await?;
        for piece in data.as_bytes().chunks(1 << 20) {
            if is_cancelled() {
                copy.abort("cancelled").await.ok();
                return Err(sqlx::Error::Protocol("Cancelled".into()));
            }
            copy.send(piece).await?;
        }
        copy.finish().await
    }

    (&mut **conn).execute("SAVEPOINT stroke_sp").await.map_err(|e| e.to_string())?;
    match send(&mut *conn, stmt, data).await {
        Ok(_) => {
            (&mut **conn).execute("RELEASE SAVEPOINT stroke_sp").await.map_err(|e| e.to_string())?;
            Ok(())
        }
        Err(e) => {
            (&mut **conn).execute("ROLLBACK TO SAVEPOINT stroke_sp; RELEASE SAVEPOINT stroke_sp").await.ok();
            if pg_error_code(&e).as_deref() != Some("23505") {
                return Err(e.to_string());
            }
            let Some((target, cols)) = parse_copy_target(stmt) else { return Err(e.to_string()) };
            let (into, select) = match &cols {
                Some(c) => (format!("{target} ({c})"), c.clone()),
                None => (target.clone(), "*".to_string()),
            };
            let tmp_copy = match &cols {
                Some(c) => format!("COPY stroke_restore_tmp ({c}) FROM STDIN"),
                None => "COPY stroke_restore_tmp FROM STDIN".to_string(),
            };
            (&mut **conn).execute(format!(
                "SAVEPOINT stroke_sp; CREATE TEMP TABLE stroke_restore_tmp (LIKE {target})"
            ).as_str()).await.map_err(|e2| e2.to_string())?;
            let merged = async {
                send(&mut *conn, &tmp_copy, data).await?;
                (&mut **conn).execute(format!(
                    "INSERT INTO {into} SELECT {select} FROM stroke_restore_tmp ON CONFLICT DO NOTHING; \
                     DROP TABLE stroke_restore_tmp; RELEASE SAVEPOINT stroke_sp"
                ).as_str()).await
            }.await;
            match merged {
                Ok(_) => Ok(()),
                Err(e2) => {
                    (&mut **conn).execute("ROLLBACK TO SAVEPOINT stroke_sp; RELEASE SAVEPOINT stroke_sp").await.ok();
                    Err(e2.to_string())
                }
            }
        }
    }
}

// ── MySQL export ──────────────────────────────────────────────────────────────

async fn export_mysql(
    rep: &Reporter,
    pool: &sqlx::MySqlPool,
    schema_filter: Option<&str>,
    table_filter: Option<&[String]>,
    opts: &ExportOptions,
    out: &mut Out,
) -> Result<Stats, String> {
    let schemas: Vec<String> = if let Some(s) = schema_filter {
        vec![s.to_string()]
    } else {
        sqlx::query_scalar::<_, String>(
            "SELECT CAST(SCHEMA_NAME AS CHAR) FROM information_schema.SCHEMATA \
             WHERE SCHEMA_NAME NOT IN ('information_schema','performance_schema','mysql','sys') \
             ORDER BY SCHEMA_NAME"
        )
        .fetch_all(pool).await.map_err(|e| e.to_string())?
    };

    rep.log("info", format!("Starting MySQL export ({} schema{})…", schemas.len(), if schemas.len() == 1 { "" } else { "s" }));

    out.push_str(&backup_header("MySQL", schema_filter));
    out.push_str("SET NAMES utf8mb4;\nSET FOREIGN_KEY_CHECKS=0;\nSET UNIQUE_CHECKS=0;\nSET AUTOCOMMIT=0;\n");
    // Rows go in with plain INSERTs, so strict mode reports a value that does
    // not fit instead of truncating it. Zero dates are allowed (the source
    // held them), and an explicit 0 in an AUTO_INCREMENT column stays 0.
    // TIMESTAMP values below are in UTC (as mysqldump writes them).
    out.push_str("SET time_zone = '+00:00';\n");
    out.push_str("SET SESSION sql_mode = CONCAT_WS(',', REPLACE(REPLACE(@@sql_mode, 'NO_ZERO_IN_DATE', ''), 'NO_ZERO_DATE', ''), 'NO_AUTO_VALUE_ON_ZERO');\n\n");
    // SHOW CREATE for views, routines and triggers on a connection with
    // ANSI_QUOTES off, so the dump uses backticks (see backtick_conn).
    let mut ddl_conn = super::mysql::backtick_conn(pool).await?;
    (&mut ddl_conn).execute("SET time_zone = '+00:00'").await.map_err(|e| e.to_string())?;

    // Every table up front, for the progress plan.
    let mut by_schema: Vec<(String, Vec<(String, Option<i64>)>)> = Vec::new();
    for schema in &schemas {
        let rows = sqlx::query(
            "SELECT TABLE_NAME, CAST(TABLE_ROWS AS SIGNED) FROM information_schema.TABLES \
             WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' \
             ORDER BY TABLE_NAME"
        )
        .bind(schema).fetch_all(pool).await.map_err(|e| e.to_string())?;
        let list = rows.iter().filter_map(|r| {
            let name = super::mysql::my_text(r, 0)?;
            if !table_filter.map_or(true, |f| f.iter().any(|x| *x == name)) { return None; }
            Some((name, r.try_get::<Option<i64>, _>(1).ok().flatten()))
        }).collect();
        by_schema.push((schema.clone(), list));
    }
    rep.plan(by_schema.iter().flat_map(|(s, ts)| ts.iter().map(move |(t, est)| PlanEntry {
        schema: Some(s.clone()), name: t.clone(), est_rows: *est,
    })).collect());

    let mut stats = Stats::default();
    let create_db = opts.create_database.unwrap_or(schema_filter.is_none());
    for (schema, tables) in &by_schema {
        if is_cancelled() { break; }
        if create_db {
            // With its charset and collation, so a fresh server gets the same database.
            let cs = sqlx::query_as::<_, (String, String)>(
                "SELECT CAST(DEFAULT_CHARACTER_SET_NAME AS CHAR), CAST(DEFAULT_COLLATION_NAME AS CHAR) \
                 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?"
            ).bind(schema).fetch_optional(pool).await.ok().flatten();
            match cs {
                Some((charset, collation)) => out.push_str(&format!(
                    "CREATE DATABASE IF NOT EXISTS {} DEFAULT CHARACTER SET {charset} COLLATE {collation};\n", qb(schema)
                )),
                None => out.push_str(&format!("CREATE DATABASE IF NOT EXISTS {};\n", qb(schema))),
            }
        }
        out.push_str(&format!("USE {};\n\n", qb(schema)));
        stats.tables += tables.len();

        // ── Tables (DDL + rows, a couple at a time, written in order) ──
        let jobs: Vec<_> = tables.iter().map(|(t, _)| Box::pin(my_dump_table(rep, pool, schema, t, opts))).collect();
        let mut results = futures::stream::iter(jobs).buffered(MYSQL_PARALLEL);
        let mut idx = 0usize;
        while let Some(res) = results.next().await {
            let table = &tables[idx].0;
            idx += 1;
            match res {
                Ok((chunk, rows)) => {
                    out.append(chunk)?;
                    stats.rows += rows as usize;
                    rep.table(Some(schema), table, "done", rows, None);
                }
                Err(_) if is_cancelled() => break,
                Err(e) => {
                    out.push_str(&format!("-- ERROR exporting {schema}.{table}: {e}\n\n"));
                    rep.table(Some(schema), table, "error", 0, Some(e.clone()));
                    rep.log("error", format!("{schema}.{table}: {e}"));
                    stats.failed += 1;
                }
            }
        }
        drop(results);
        if is_cancelled() { break; }

        // ── Views ──
        if opts.include_views {
            let view_names: Vec<String> = sqlx::query_scalar::<_, String>(
                "SELECT CAST(TABLE_NAME AS CHAR) FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME"
            )
            .bind(schema).fetch_all(pool).await.unwrap_or_default();
            if !view_names.is_empty() {
                let mut creates: Vec<(i64, String, Vec<i64>)> = Vec::new();
                for view in &view_names {
                    if let Ok(row) = sqlx::query(&format!("SHOW CREATE VIEW {}.{}", qb(schema), qb(view))).fetch_one(&mut ddl_conn).await {
                        creates.push((creates.len() as i64, super::mysql::my_text(&row, 1).unwrap_or_default(), Vec::new()));
                    }
                }
                // A view reading another must come after it. SHOW CREATE VIEW
                // names every relation as `name` (or `db`.`name`), so a view
                // whose text holds another's quoted name depends on it; an
                // extra edge from a lookalike only costs ordering freedom.
                let quoted: Vec<String> = view_names.iter().map(|v| qb(v)).collect();
                for i in 0..creates.len() {
                    let deps = (0..creates.len())
                        .filter(|&j| j != i && creates[i].1.contains(&quoted[j]))
                        .map(|j| j as i64).collect();
                    creates[i].2 = deps;
                }
                let ordered = super::pg_ddl::order_by_deps(creates, |c| c.0, |c| &c.2);
                out.push_str("-- Views\n");
                for (_, create, _) in &ordered {
                    let create = if opts.keep_definers { create.clone() } else { strip_definer(create) };
                    out.push_str(&create.replacen("CREATE ", "CREATE OR REPLACE ", 1));
                    out.push_str(";\n");
                }
                out.push('\n');
            }
        }

        // ── Functions & Procedures ──
        if opts.include_functions {
            let routines: Vec<(String, String)> = sqlx::query_as::<_, (String, String)>(
                "SELECT CAST(ROUTINE_NAME AS CHAR), CAST(ROUTINE_TYPE AS CHAR) FROM information_schema.ROUTINES \
                 WHERE ROUTINE_SCHEMA = ? \
                 ORDER BY ROUTINE_TYPE, ROUTINE_NAME"
            )
            .bind(schema).fetch_all(pool).await.unwrap_or_default();
            if !routines.is_empty() {
                out.push_str("-- Functions & Procedures\nDELIMITER //\n");
                for (name, rtype) in &routines {
                    let keyword = if rtype == "FUNCTION" { "FUNCTION" } else { "PROCEDURE" };
                    if let Ok(row) = sqlx::query(&format!("SHOW CREATE {keyword} {}.{}", qb(schema), qb(name))).fetch_one(&mut ddl_conn).await {
                        let create = super::mysql::my_text(&row, 2).unwrap_or_default();
                        out.push_str(&if opts.keep_definers { create } else { strip_definer(&create) });
                        out.push_str("//\n\n");
                    }
                }
                out.push_str("DELIMITER ;\n\n");
            }
        }

        // ── Triggers ──
        if opts.include_triggers {
            let triggers: Vec<(String, String)> = sqlx::query_as::<_, (String, String)>(
                "SELECT CAST(TRIGGER_NAME AS CHAR), CAST(EVENT_OBJECT_TABLE AS CHAR) FROM information_schema.TRIGGERS \
                 WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME"
            )
            .bind(schema).fetch_all(pool).await.unwrap_or_default();
            let triggers: Vec<_> = triggers.into_iter()
                .filter(|(_, tbl)| table_filter.is_none() || tables.iter().any(|(t, _)| t == tbl))
                .collect();
            if !triggers.is_empty() {
                out.push_str("-- Triggers\nDELIMITER //\n");
                for (trig, _) in &triggers {
                    if let Ok(row) = sqlx::query(&format!("SHOW CREATE TRIGGER {}.{}", qb(schema), qb(trig))).fetch_one(&mut ddl_conn).await {
                        let create = super::mysql::my_text(&row, 2).unwrap_or_default();
                        out.push_str(&if opts.keep_definers { create } else { strip_definer(&create) });
                        out.push_str("//\n\n");
                    }
                }
                out.push_str("DELIMITER ;\n\n");
            }
        }
    }

    out.push_str("\nSET FOREIGN_KEY_CHECKS=1;\nSET UNIQUE_CHECKS=1;\nCOMMIT;\n");
    out.check()?;
    Ok(stats)
}

/// `CREATE … DEFINER=`root`@`%` … VIEW|FUNCTION|PROCEDURE|TRIGGER` without
/// the DEFINER clause, so the restoring user becomes the definer (setting
/// another needs SUPER or SET_USER_ID, which managed servers don't grant).
/// `SQL SECURITY DEFINER` is kept.
fn strip_definer(create: &str) -> String {
    // Only in the statement head, before the body could mention it.
    let head_end = create.find(['(', '\n']).unwrap_or(create.len()).min(512);
    let Some(at) = create[..head_end].to_ascii_uppercase().find("DEFINER=") else { return create.to_string() };
    let b = create.as_bytes();
    let mut i = at + "DEFINER=".len();
    while i < b.len() && !b[i].is_ascii_whitespace() {
        if b[i] == b'`' || b[i] == b'\'' || b[i] == b'"' {
            let q = b[i];
            i += 1;
            while i < b.len() && b[i] != q { i += 1; }
        }
        i += 1;
    }
    while i < b.len() && b[i] == b' ' { i += 1; }
    format!("{}{}", &create[..at], &create[i.min(b.len())..])
}

/// How a MySQL column's text-protocol value becomes a literal.
#[derive(Clone, Copy, PartialEq, Eq)]
enum MyKind {
    /// Numbers: the server's own text is already an exact literal.
    Num,
    /// Bytes: hex, which never needs escaping and survives any charset.
    Bin,
    /// Everything else: a backslash-escaped string.
    Text,
}

fn my_kind(type_name: &str) -> MyKind {
    let t = type_name.to_ascii_uppercase();
    let base = t.split_whitespace().next().unwrap_or("");
    match base {
        "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "INTEGER" | "BIGINT" | "DECIMAL" | "FLOAT" | "DOUBLE"
        | "YEAR" | "BOOLEAN" => MyKind::Num,
        "BINARY" | "VARBINARY" | "TINYBLOB" | "BLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BIT" | "GEOMETRY" => MyKind::Bin,
        _ => MyKind::Text,
    }
}

const HEX: &[u8; 16] = b"0123456789abcdef";

fn push_hex(buf: &mut String, bytes: &[u8]) {
    if bytes.is_empty() {
        buf.push_str("''");
        return;
    }
    buf.reserve(bytes.len() * 2 + 2);
    buf.push_str("0x");
    for &b in bytes {
        buf.push(HEX[(b >> 4) as usize] as char);
        buf.push(HEX[(b & 15) as usize] as char);
    }
}

/// MySQL string literal with mysqldump's escapes. Newlines are escaped too, so
/// every row stays on one line of the dump.
fn push_my_str(buf: &mut String, s: &str) {
    buf.reserve(s.len() + 2);
    buf.push('\'');
    let mut start = 0;
    for (i, b) in s.bytes().enumerate() {
        let esc = match b {
            b'\\' => "\\\\",
            b'\'' => "\\'",
            b'\0' => "\\0",
            b'\n' => "\\n",
            b'\r' => "\\r",
            0x1a => "\\Z",
            _ => continue,
        };
        buf.push_str(&s[start..i]);
        buf.push_str(esc);
        start = i + 1;
    }
    buf.push_str(&s[start..]);
    buf.push('\'');
}

/// One MySQL table: `SHOW CREATE TABLE` plus multi-row `INSERT`s.
///
/// Rows are read over the text protocol (an unprepared query), where every value
/// arrives in the server's own canonical text form - exact DECIMALs, full
/// DATETIME precision, TIME past 24h - so there is no per-type decoding to get
/// wrong (the old binary-protocol decoder had to guess, and DECIMAL once came
/// out truncated to its integer part).
async fn my_dump_table(
    rep: &Reporter,
    pool: &sqlx::MySqlPool,
    schema: &str,
    table: &str,
    opts: &ExportOptions,
) -> Result<(Chunk, u64), String> {
    let mut chunk = Chunk::new();
    if is_cancelled() { return Err("Cancelled".into()); }
    rep.table(Some(schema), table, "running", 0, None);
    let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;

    if opts.include_schema {
        // Backticks, whatever the pool's ANSI_QUOTES (see backtick_conn),
        // and TIMESTAMP defaults in UTC, like the rows.
        let mut ddl = super::mysql::backtick_conn(pool).await?;
        (&mut ddl).execute("SET time_zone = '+00:00'").await.map_err(|e| e.to_string())?;
        let row = sqlx::query(&format!("SHOW CREATE TABLE {}.{}", qb(schema), qb(table)))
            .fetch_one(&mut ddl).await
            .map_err(|e| format!("SHOW CREATE TABLE failed: {e}"))?;
        let create_sql = super::mysql::my_text(&row, 1).unwrap_or_default();
        if opts.drop_existing {
            // A table left by an earlier restore or an older schema would
            // otherwise be kept, and its narrower columns would reject or
            // mangle the rows.
            chunk.put_str(&format!("DROP TABLE IF EXISTS {};\n", qb(table)));
            chunk.put_str(&create_sql);
        } else {
            chunk.put_str(&create_sql.replacen("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ", 1));
        }
        chunk.put_str(";\n\n");
    }
    if !opts.include_data { return Ok((chunk, 0)); }

    // Columns by name, never `*`: generated columns (STORED/VIRTUAL, MariaDB
    // PERSISTENT) reject an explicit value on MySQL 8 (ERROR 3105, losing the
    // whole batch), and `*` skips INVISIBLE columns.
    let cols: Vec<(String, String)> = sqlx::query_as::<_, (String, String)>(
        "SELECT CAST(COLUMN_NAME AS CHAR), CAST(EXTRA AS CHAR) FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION"
    )
    .bind(schema).bind(table).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;
    let cols: Vec<String> = cols.into_iter()
        .filter(|(_, extra)| !extra.to_ascii_uppercase().contains("GENERATED"))
        .map(|(c, _)| c).collect();
    if cols.is_empty() { return Ok((chunk, 0)); }

    // TIMESTAMPs are read in UTC, which the dump's own `SET time_zone` says,
    // so they land on the same instant whatever zone restores them. The
    // connection's zone is put back before it returns to the pool.
    (&mut *conn).execute("SET @stroke_tz = @@session.time_zone, time_zone = '+00:00'").await.map_err(|e| e.to_string())?;
    let q = format!("SELECT {} FROM {}.{}", cols.iter().map(|c| qb(c)).collect::<Vec<_>>().join(", "), qb(schema), qb(table));
    let mut n = 0u64;
    let mut last = Instant::now();
    let res: Result<(), String> = async {
        let mut stream = (&mut *conn).fetch(q.as_str());
        let mut kinds: Vec<MyKind> = Vec::new();
        let mut batch: Option<InsertBatcher> = None;
        while let Some(row) = stream.try_next().await.map_err(|e| e.to_string())? {
            if batch.is_none() {
                kinds = row.columns().iter().map(|c| my_kind(c.type_info().name())).collect();
                let cols = row.columns().iter().map(|c| qb(c.name())).collect::<Vec<_>>().join(", ");
                // Unqualified: the dump's `USE` picks the database, so the
                // script can be pointed at another one by editing one line.
                // Plain INSERT: IGNORE turned every truncation, bad date and
                // duplicate key into a warning nobody read.
                batch = Some(InsertBatcher::new(format!("INSERT INTO {} ({cols}) VALUES", qb(table)), "", INSERT_BATCH_BYTES));
            }
            let b = batch.as_mut().expect("batch set above");
            n += 1;
            let buf = b.row();
            for (i, kind) in kinds.iter().enumerate() {
                if i > 0 { buf.push_str(", "); }
                let v: Option<&[u8]> = row.try_get_unchecked(i).map_err(|e| {
                    format!("Could not read {table}.{} at row {n}: {e}", row.column(i).name())
                })?;
                match (v, kind) {
                    (None, _) => buf.push_str("NULL"),
                    (Some(bytes), MyKind::Num) => match std::str::from_utf8(bytes) {
                        Ok(s) if !s.is_empty() => buf.push_str(s),
                        _ => push_hex(buf, bytes),
                    },
                    (Some(bytes), MyKind::Bin) => push_hex(buf, bytes),
                    (Some(bytes), MyKind::Text) => match std::str::from_utf8(bytes) {
                        Ok(s) => push_my_str(buf, s),
                        Err(_) => push_hex(buf, bytes),
                    },
                }
            }
            b.end_row(&mut chunk);
            if n % 1024 == 0 {
                if is_cancelled() { return Err("Cancelled".into()); }
                if last.elapsed() >= PROGRESS_EVERY {
                    rep.table(Some(schema), table, "running", n, None);
                    last = Instant::now();
                }
            }
        }
        if let Some(mut b) = batch { b.flush(&mut chunk); }
        Ok(())
    }.await;
    if let Err(e) = res {
        conn.close_on_drop();
        return Err(e);
    }
    if (&mut *conn).execute("SET time_zone = @stroke_tz").await.is_err() { conn.close_on_drop(); }
    chunk.put_str("\n");
    Ok((chunk, n))
}

// ── MySQL import ──────────────────────────────────────────────────────────────

async fn import_mysql(rep: &Reporter, pool: &sqlx::MySqlPool, sql: &str) -> Result<ImportResult, String> {
    let started = Instant::now();
    rep.log("info", "Starting restore…");
    // One connection for the whole restore: the dump carries per-schema `USE …;`
    // directives, which are connection-scoped - on a pool, the USE and the
    // unqualified statements that depend on it could land on different
    // connections, restoring tables into the wrong database. It is closed
    // afterwards so neither the USE nor the session flags below leak.
    let mut conn = pool.acquire().await.map_err(|e| format!("Failed to acquire connection: {e}"))?;
    conn.close_on_drop();
    // autocommit off keeps a transaction open, which is what lets a failed
    // INSERT batch roll back to its savepoint. FK and unique checks are off
    // for the load, as mysqldump does: the rows came from a consistent database.
    (&mut *conn).execute("SET autocommit = 0, foreign_key_checks = 0, unique_checks = 0").await.map_err(|e| e.to_string())?;

    let mut run = Runner::new(rep, sql.len());
    let mut sp = Splitter::new(sql, Escapes::Backslash);
    while let Some(stmt) = sp.next() {
        let Stmt::Sql(s) = stmt else { continue };
        run.total += 1;
        if is_insert(&s) {
            run.queue(s);
            if run.batch_full() { run.flush_my(&mut *conn).await; }
        } else {
            run.flush_my(&mut *conn).await;
            // DDL commits implicitly in MySQL, so a savepoint would not survive
            // it; a failing statement is atomic on its own.
            match (&mut *conn).execute(s.as_str()).await {
                Ok(_) => run.ok += 1,
                Err(e) => run.fail(stmt_error(e, &s)),
            }
        }
        run.meter.tick(sp.position(), run.ok, run.errors.len(), false);
        if is_cancelled() { break; }
    }
    if is_cancelled() {
        run.total += sp.count();
        (&mut *conn).execute("ROLLBACK").await.ok();
    } else {
        run.flush_my(&mut *conn).await;
        (&mut *conn).execute("COMMIT").await.map_err(|e| e.to_string())?;
    }
    run.meter.tick(sql.len(), run.ok, run.errors.len(), true);
    Ok(finish_import(rep, run.total, run.ok, run.errors, started))
}

// ── D1 export ─────────────────────────────────────────────────────────────────

/// Cloudflare D1 rejects access to its internal tables (prefixed `_cf_`) with a
/// `SQLITE_AUTH` error, and SQLite's own `sqlite_*` tables aren't user data.
/// Skip both so a backup doesn't abort on e.g. `SELECT * FROM "_cf_KV"`.
fn is_d1_internal_table(name: &str) -> bool {
    name.starts_with("_cf_") || name.starts_with("sqlite_")
}

/// SQLite served over HTTP: Cloudflare D1 and libSQL/Turso. Both take one
/// statement per request, keep no client transaction between requests and
/// always enforce foreign keys, so they share the export and the restore.
#[derive(Clone, Copy)]
enum Remote<'a> {
    D1(&'a super::connection::D1Config),
    LibSql(&'a super::connection::LibSqlConfig),
}

impl Remote<'_> {
    async fn query(&self, sql: &str) -> Result<super::query::SqlResult, String> {
        match self {
            Remote::D1(c) => super::d1::query(c, sql, vec![]).await,
            Remote::LibSql(c) => super::libsql::query(c, sql, vec![]).await,
        }
    }
    fn label(&self) -> &'static str {
        match self {
            Remote::D1(_) => "Cloudflare D1 (SQLite)",
            Remote::LibSql(_) => "libSQL / Turso (SQLite)",
        }
    }
}

/// Tables in an order that loads parents before the rows that point at them:
/// a table follows every table its foreign keys reference. Cycles (and
/// self-references) keep their given order; the restore's retry pass settles
/// those. `deps[i]` lists the tables `tables[i]` references.
fn fk_order(tables: &[String], deps: &[Vec<String>]) -> Vec<String> {
    let mut placed: Vec<String> = Vec::with_capacity(tables.len());
    let mut left: Vec<usize> = (0..tables.len()).collect();
    while !left.is_empty() {
        let ready: Vec<usize> = left
            .iter()
            .copied()
            .filter(|&i| deps[i].iter().all(|d| d == &tables[i] || placed.contains(d) || !tables.contains(d)))
            .collect();
        // A cycle: take the next one as it came, so the order stays stable.
        let take = if ready.is_empty() { vec![left[0]] } else { ready };
        for i in &take { placed.push(tables[*i].clone()); }
        left.retain(|i| !take.contains(i));
    }
    placed
}

async fn export_d1(
    rep: &Reporter,
    cfg: Remote<'_>,
    filter: Option<&[String]>,
    opts: &ExportOptions,
    out: &mut Out,
) -> Result<Stats, String> {
    rep.log("info", format!("Starting {} export…", cfg.label()));
    out.push_str(&backup_header(cfg.label(), None));
    out.push_str("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n\n");

    let ddl_result = cfg.query(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, name",
    ).await?;

    let type_idx = ddl_result.columns.iter().position(|c| c.name == "type").unwrap_or(0);
    let name_idx = ddl_result.columns.iter().position(|c| c.name == "name").unwrap_or(1);
    let tbl_idx  = ddl_result.columns.iter().position(|c| c.name == "tbl_name").unwrap_or(2);
    let sql_idx  = ddl_result.columns.iter().position(|c| c.name == "sql").unwrap_or(3);

    let in_filter = |t: &str| filter.map_or(true, |f| f.iter().any(|x| x == t));
    fn cell(row: &[serde_json::Value], i: usize) -> &str { row.get(i).and_then(|v| v.as_str()).unwrap_or("") }
    let shadows = sqlite_shadow_tables(ddl_result.rows.iter().map(|r| (cell(r, name_idx), cell(r, sql_idx))));

    let mut tables: Vec<String> = Vec::new();
    let mut vtabs: HashMap<String, VtabRows> = HashMap::new();
    let mut creates: Vec<String> = Vec::new();
    let mut after: Vec<String> = Vec::new();
    for row in &ddl_result.rows {
        let obj_type = row.get(type_idx).and_then(|v| v.as_str()).unwrap_or("");
        let name     = row.get(name_idx).and_then(|v| v.as_str()).unwrap_or("");
        let tbl_name = row.get(tbl_idx).and_then(|v| v.as_str()).unwrap_or("");
        let ddl_sql  = row.get(sql_idx).and_then(|v| v.as_str()).unwrap_or("");
        let stmt = format!("{};\n", ddl_sql.trim());
        match obj_type {
            "table" => {
                // Skip Cloudflare D1 internal tables (e.g. _cf_KV): D1 rejects
                // SELECT against them with SQLITE_AUTH.
                if is_d1_internal_table(name) || shadows.contains(name) || !in_filter(name) { continue; }
                if let Some((_, rows)) = sqlite_vtab(ddl_sql) { vtabs.insert(name.to_string(), rows); }
                tables.push(name.to_string());
                if opts.include_schema { creates.push(stmt); }
            }
            "view" => if opts.include_views {
                if opts.drop_existing { after.push(format!("DROP VIEW IF EXISTS {};\n", qi(name))); }
                after.push(stmt)
            },
            "trigger" => if opts.include_triggers && in_filter(tbl_name) { after.push(stmt) },
            _ => if opts.include_schema && in_filter(tbl_name) { after.push(stmt) },
        }
    }

    // Rows go out parents first: these engines enforce foreign keys on every
    // statement, so a dump in name order (movie_cast before movies) could not
    // be loaded back.
    let drop_first = opts.include_schema && opts.drop_existing;
    if (opts.include_data || drop_first) && tables.len() > 1 {
        let mut deps = Vec::with_capacity(tables.len());
        for t in &tables {
            let sql = format!("SELECT DISTINCT \"table\" FROM pragma_foreign_key_list({})", ql(t));
            let refs = cfg.query(&sql).await.map(|r| {
                r.rows.iter().filter_map(|row| row.first().and_then(|v| v.as_str()).map(str::to_string)).collect()
            }).unwrap_or_default();
            deps.push(refs);
        }
        tables = fk_order(&tables, &deps);
    }
    if drop_first {
        // Children first: with foreign keys enforced, dropping a parent that
        // still has rows pointing at it fails.
        for t in tables.iter().rev() { out.push_str(&format!("DROP TABLE IF EXISTS {};\n", qi(t))); }
    }
    for c in &creates { out.push_str(c); }

    rep.plan(tables.iter().map(|t| PlanEntry { schema: None, name: t.clone(), est_rows: None }).collect());

    let mut stats = Stats { tables: tables.len(), ..Stats::default() };
    for table in &tables {
        if is_cancelled() { break; }
        if !opts.include_data { rep.table(None, table, "done", 0, None); continue; }
        let select = match vtabs.get(table) {
            None | Some(VtabRows::Own { with_rowid: false }) => "*",
            Some(VtabRows::Own { with_rowid: true }) => "rowid, *",
            Some(other) => { rep.table(None, table, "done", 0, None); vtab_note(rep, out, table, *other); continue; }
        };
        rep.table(None, table, "running", 0, None);
        let data_result = match cfg.query(&format!("SELECT {select} FROM {}", qi(table))).await {
            Ok(r) => r,
            Err(e) => {
                // A single unreadable/prohibited table shouldn't abort the whole backup.
                out.push_str(&format!("-- ERROR exporting {table}: {e}\n"));
                rep.table(None, table, "error", 0, Some(e.clone()));
                rep.log("error", format!("{table}: {e}"));
                stats.failed += 1;
                continue;
            }
        };
        let n = data_result.rows.len();
        let mut chunk = Chunk::new();
        if n > 0 {
            let col_list = data_result.columns.iter().map(|c| qi(&c.name)).collect::<Vec<_>>().join(", ");
            let mut batch = InsertBatcher::new(
                format!("\nINSERT INTO {} ({col_list}) VALUES", qi(table)), "", SQLITE_BATCH_BYTES,
            );
            for row in &data_result.rows {
                let buf = batch.row();
                for i in 0..data_result.columns.len() {
                    if i > 0 { buf.push_str(", "); }
                    buf.push_str(&row.get(i).map_or("NULL".into(), json_to_sql_val));
                }
                batch.end_row(&mut chunk);
            }
            batch.flush(&mut chunk);
        }
        out.append(chunk)?;
        stats.rows += n;
        rep.table(None, table, "done", n as u64, None);
    }
    if opts.include_data && !is_cancelled() {
        // No sqlite_sequence (no AUTOINCREMENT table) is an error here: none to keep.
        let seqs: Vec<(String, i64)> = cfg.query("SELECT name, CAST(seq AS INTEGER) AS seq FROM sqlite_sequence ORDER BY name").await
            .map(|r| r.rows.iter().filter_map(|row| Some((
                row.first()?.as_str()?.to_string(),
                row.get(1)?.as_i64()?,
            ))).filter(|(n, _)| tables.contains(n)).collect())
            .unwrap_or_default();
        out.push_str(&sqlite_sequence_sql(&seqs));
    }

    out.push('\n');
    for s in &after { out.push_str(s); }
    out.push_str("\nCOMMIT;\nPRAGMA foreign_keys=ON;\n");
    out.check()?;
    Ok(stats)
}

fn json_to_sql_val(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::Null => "NULL".into(),
        serde_json::Value::Bool(b) => if *b { "1" } else { "0" }.into(),
        serde_json::Value::Number(n) => n.to_string(),
        serde_json::Value::String(s) => ql(s),
        // D1's HTTP API returns BLOB columns as JSON arrays of byte integers.
        // Emit them as SQLite hex blob literals (X'…') so binary data round-trips
        // instead of being stored as the literal text "[1,2,3]".
        serde_json::Value::Array(arr) => {
            let bytes: Option<Vec<u8>> = arr.iter()
                .map(|b| b.as_u64().filter(|n| *n <= 255).map(|n| n as u8))
                .collect();
            match bytes {
                Some(b) => format!("X'{}'", hex::encode(b)),
                None => ql(&v.to_string()),
            }
        }
        other => ql(&other.to_string()),
    }
}

// ── D1 import ────────────────────────────────────────────────────────────────

/// A foreign key failed: the parent row may simply not be loaded yet.
fn is_fk_error(e: &str) -> bool {
    let l = e.to_ascii_lowercase();
    l.contains("foreign key constraint") || l.contains("constraint_foreignkey")
}

async fn import_d1(rep: &Reporter, cfg: Remote<'_>, sql: &str) -> Result<ImportResult, String> {
    let started = Instant::now();
    rep.log("info", "Starting restore…");
    let mut run = Runner::new(rep, sql.len());
    let mut sp = Splitter::new(sql, Escapes::Standard);
    // Rows a foreign key turned away, tried again once the rest are in.
    let mut waiting: Vec<(String, String)> = Vec::new();
    while let Some(stmt) = sp.next() {
        let Stmt::Sql(s) = stmt else { continue };
        run.total += 1;
        // No client transactions over HTTP, and no turning foreign keys off:
        // D1 and libSQL enforce them on every statement.
        if head_lower(&s, 24).starts_with("pragma foreign_keys") || is_tx_control(&s) { run.ok += 1; continue; }
        match cfg.query(&s).await {
            Ok(_) => run.ok += 1,
            Err(e) if is_fk_error(&e) => waiting.push((s, e)),
            Err(e) => run.fail(stmt_error(e, &s)),
        }
        run.meter.tick(sp.position(), run.ok, run.errors.len(), false);
        if is_cancelled() { run.total += sp.count(); break; }
    }
    // A dump in name order (or one with references in a cycle) loads children
    // before parents. Retry what a foreign key refused while a pass still lands
    // something; only rows whose parent is really missing end as errors.
    let mut pass = 0;
    while !waiting.is_empty() && !is_cancelled() {
        pass += 1;
        rep.log("info", format!("Retrying {} statement(s) that waited on a parent row (pass {pass})…", waiting.len()));
        let before = waiting.len();
        let mut still = Vec::new();
        for (s, _) in waiting {
            match cfg.query(&s).await {
                Ok(_) => run.ok += 1,
                Err(e) if is_fk_error(&e) => still.push((s, e)),
                Err(e) => run.fail(stmt_error(e, &s)),
            }
        }
        waiting = still;
        if waiting.len() == before { break; }
    }
    for (s, e) in waiting { run.fail(stmt_error(e, &s)); }
    run.meter.tick(sql.len(), run.ok, run.errors.len(), true);
    Ok(finish_import(rep, run.total, run.ok, run.errors, started))
}

// ── DuckDB export / import ────────────────────────────────────────────────────

/// DuckDB's `EXPORT`/`IMPORT DATABASE` operate on a *directory* of Parquet files
/// (schema.sql + load.sql + one file per table), not a single SQL script. The
/// engine is embedded, so that directory lives on this client's filesystem.
///
/// The whole database is exported - DuckDB has no per-table/schema `EXPORT`, so
/// the schema/table selection used by the SQL-scripting engines doesn't apply.
/// The export directory is derived next to the database file (a `:memory:`
/// database falls back to the system temp dir). The returned "script" records
/// the directory and, when re-imported, runs `IMPORT DATABASE` against it.
async fn export_duckdb(
    rep: &Reporter,
    handle: &super::connection::DuckdbHandle,
    out: &mut Out,
) -> Result<Stats, String> {
    rep.log("info", "Starting DuckDB export…");

    let db_path = duckdb_database_path(handle).await;
    let export_dir = derive_duckdb_export_dir(db_path.as_deref());
    std::fs::create_dir_all(&export_dir)
        .map_err(|e| format!("Failed to create export directory {}: {e}", export_dir.display()))?;
    let dir_str = export_dir.to_string_lossy().to_string();
    let dir_esc = dir_str.replace('\'', "''");

    rep.log("info", format!("Exporting database to {dir_str}…"));
    super::duckdb::execute_sql(handle, &format!("EXPORT DATABASE '{dir_esc}' (FORMAT PARQUET)")).await?;

    // Best-effort table count for the UI; the export has already succeeded.
    let table_count = duckdb_table_count(handle).await;

    out.push_str(&backup_header("DuckDB", None));
    out.push_str(
        "-- NOTE: DuckDB EXPORT/IMPORT DATABASE operate on a directory of Parquet\n\
         --       files on the local filesystem. The data was written to the path\n\
         --       below; keep that directory to restore. Re-running this script\n\
         --       executes IMPORT DATABASE against it.\n\n",
    );
    out.push_str(&format!("IMPORT DATABASE '{dir_esc}';\n"));

    rep.log("ok", format!("Exported {table_count} tables to {dir_str}"));
    Ok(Stats { tables: table_count, rows: 0, failed: 0 })
}

/// Path of the current DuckDB database file (`None` for an in-memory database).
async fn duckdb_database_path(handle: &super::connection::DuckdbHandle) -> Option<String> {
    let res = super::duckdb::execute_sql(
        handle,
        "SELECT path FROM duckdb_databases() WHERE path IS NOT NULL AND path <> '' LIMIT 1",
    )
    .await
    .ok()?;
    res.rows.first()?.first()?.as_str().map(|s| s.to_string())
}

/// Fresh, timestamped export directory beside the database file (or in the system
/// temp dir when the database has no on-disk path).
fn derive_duckdb_export_dir(db_path: Option<&str>) -> std::path::PathBuf {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    match db_path {
        Some(p) => {
            let path = std::path::Path::new(p);
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("duckdb");
            let parent = match path.parent() {
                Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
                _ => std::path::PathBuf::from("."),
            };
            parent.join(format!("{stem}_stroke_backup_{ts}"))
        }
        None => std::env::temp_dir().join(format!("duckdb_stroke_backup_{ts}")),
    }
}

async fn duckdb_table_count(handle: &super::connection::DuckdbHandle) -> usize {
    super::duckdb::execute_sql(
        handle,
        "SELECT count(*) FROM information_schema.tables WHERE table_type = 'BASE TABLE'",
    )
    .await
    .ok()
    .and_then(|r| r.rows.into_iter().next())
    .and_then(|row| row.into_iter().next())
    .and_then(|v| v.as_i64())
    .unwrap_or(0) as usize
}

async fn import_duckdb(
    rep: &Reporter,
    handle: &super::connection::DuckdbHandle,
    sql: &str,
) -> Result<ImportResult, String> {
    let started = Instant::now();
    rep.log("info", "Starting restore…");
    let mut run = Runner::new(rep, sql.len());
    let mut sp = Splitter::new(sql, Escapes::Standard);
    while let Some(stmt) = sp.next() {
        let Stmt::Sql(s) = stmt else { continue };
        run.total += 1;
        if head_lower(&s, 24).starts_with("pragma foreign_keys") { run.ok += 1; continue; }
        match super::duckdb::execute_sql(handle, &s).await {
            Ok(_) => run.ok += 1,
            Err(e) => run.fail(stmt_error(e, &s)),
        }
        run.meter.tick(sp.position(), run.ok, run.errors.len(), false);
        if is_cancelled() { run.total += sp.count(); break; }
    }
    Ok(finish_import(rep, run.total, run.ok, run.errors, started))
}

// ── MS SQL Server export / import ─────────────────────────────────────────────

/// SQL Server backup/restore is a whole-database, server-side operation:
/// `BACKUP`/`RESTORE` write/read a file on the **SQL Server host** filesystem,
/// not on this client. A bare filename lands in the instance's configured default
/// backup directory. The returned "script" records the matching `RESTORE`.
async fn export_mssql(
    rep: &Reporter,
    handle: &super::connection::MssqlHandle,
    out: &mut Out,
) -> Result<Stats, String> {
    rep.log("info", "Starting MS SQL Server export…");

    // The database name comes from the live connection - the active-connection
    // handle carries the client, not the MssqlConfig.
    let db = mssql_current_db(handle).await?;
    let bak_file = format!("{db}_stroke_backup.bak");
    let db_ident = db.replace(']', "]]"); // bracket-quoted identifier
    let path_esc = bak_file.replace('\'', "''"); // single-quoted literal

    rep.log("info", format!("Backing up [{db}] to server-side file {bak_file}…"));
    super::mssql::execute_sql(
        handle,
        &format!("BACKUP DATABASE [{db_ident}] TO DISK = N'{path_esc}' WITH FORMAT, INIT"),
    )
    .await?;

    let table_count = mssql_table_count(handle).await;

    out.push_str(&backup_header("MS SQL Server", None));
    out.push_str(
        "-- NOTE: BACKUP/RESTORE operate on a file on the SQL Server host filesystem\n\
         --       (server-side), not on this client. The database was written to the\n\
         --       server-side path below. Re-running this script issues RESTORE.\n\n",
    );
    out.push_str(&format!("RESTORE DATABASE [{db_ident}] FROM DISK = N'{path_esc}' WITH REPLACE;\n"));

    rep.log("ok", format!("Backed up [{db}] to {bak_file}"));
    Ok(Stats { tables: table_count, rows: 0, failed: 0 })
}

/// Name of the database the active MS SQL connection is currently using.
async fn mssql_current_db(handle: &super::connection::MssqlHandle) -> Result<String, String> {
    let res = super::mssql::execute_sql(handle, "SELECT DB_NAME()").await?;
    res.rows
        .first()
        .and_then(|r| r.first())
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Could not determine current MS SQL Server database name".to_string())
}

async fn mssql_table_count(handle: &super::connection::MssqlHandle) -> usize {
    super::mssql::execute_sql(handle, "SELECT count(*) FROM sys.tables")
        .await
        .ok()
        .and_then(|r| r.rows.into_iter().next())
        .and_then(|row| row.into_iter().next())
        .and_then(|v| v.as_i64())
        .unwrap_or(0) as usize
}

async fn import_mssql(
    rep: &Reporter,
    handle: &super::connection::MssqlHandle,
    sql: &str,
) -> Result<ImportResult, String> {
    let started = Instant::now();
    rep.log("info", "Starting restore…");
    let mut run = Runner::new(rep, sql.len());
    let mut sp = Splitter::new(sql, Escapes::Standard);
    while let Some(stmt) = sp.next() {
        let Stmt::Sql(s) = stmt else { continue };
        run.total += 1;
        match super::mssql::execute_sql(handle, &s).await {
            Ok(_) => run.ok += 1,
            Err(e) => run.fail(stmt_error(e, &s)),
        }
        run.meter.tick(sp.position(), run.ok, run.errors.len(), false);
        if is_cancelled() { run.total += sp.count(); break; }
    }
    Ok(finish_import(rep, run.total, run.ok, run.errors, started))
}

// ── Spanner, BigQuery, Snowflake and ODBC ──────────────────────────────────
//
// These answer over an API or a driver rather than a wire protocol with a dump
// tool, so the backup is built from what every driver already has: the table
// list, each table's own DDL, and its rows read page by page through the grid's
// reader (for BigQuery that is tabledata.list, which runs no query and bills
// nothing). Rows are written as INSERTs in the engine's own literal syntax, and
// a restore runs the script back statement by statement through the driver.

/// How an engine writes a literal.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum LitStyle {
    /// Standard SQL: '' inside strings.
    Ansi,
    /// Standard SQL, but 1 and 0 for booleans (SQL Server, Oracle, Sybase ...).
    AnsiNumericBool,
    /// GoogleSQL (Spanner, BigQuery): backslash escapes, typed JSON and arrays.
    GoogleSql,
    /// Snowflake: semi-structured values through PARSE_JSON.
    Snowflake,
    /// MySQL and MariaDB through ODBC: a backslash in a string is an escape.
    MySql,
}

pub(crate) enum SqlEngine {
    Spanner(super::spanner::SpannerHandle),
    Bigquery(super::bigquery::BigQueryHandle),
    Snowflake(super::snowflake::SnowflakeHandle),
    Odbc(super::odbc::OdbcHandle),
}

impl SqlEngine {
    pub(crate) fn of(conn: &ActiveConnection) -> Option<Self> {
        Some(match conn {
            ActiveConnection::Spanner(h) => Self::Spanner(h.clone()),
            ActiveConnection::Bigquery(h) => Self::Bigquery(h.clone()),
            ActiveConnection::Snowflake(h) => Self::Snowflake(h.clone()),
            ActiveConnection::Odbc(h) => Self::Odbc(h.clone()),
            _ => return None,
        })
    }

    pub(crate) fn label(&self) -> String {
        match self {
            Self::Spanner(_) => "Spanner".into(),
            Self::Bigquery(_) => "BigQuery".into(),
            Self::Snowflake(_) => "Snowflake".into(),
            Self::Odbc(h) => format!("ODBC ({})", h.info.dbms),
        }
    }

    pub(crate) fn style(&self) -> LitStyle {
        match self {
            Self::Spanner(h) if h.dialect == super::spanner::Dialect::Postgres => LitStyle::Ansi,
            Self::Spanner(_) | Self::Bigquery(_) => LitStyle::GoogleSql,
            Self::Snowflake(_) => LitStyle::Snowflake,
            Self::Odbc(h) => {
                let d = h.info.dbms.to_ascii_lowercase();
                if d.contains("mysql") || d.contains("mariadb") {
                    return LitStyle::MySql;
                }
                if ["sql server", "oracle", "sybase", "adaptive server", "informix", "teradata", "access"].iter().any(|w| d.contains(w)) {
                    LitStyle::AnsiNumericBool
                } else {
                    LitStyle::Ansi
                }
            }
        }
    }

    pub(crate) fn quote(&self, id: &str) -> String {
        match self {
            Self::Spanner(h) => super::spanner::quote_ident(h, id),
            Self::Bigquery(_) => qb(id),
            Self::Snowflake(_) => super::snowflake::quote(id),
            Self::Odbc(h) => super::odbc::quote(&h.info, id),
        }
    }

    /// The table as a restore writes it: without the project or database, so
    /// the script loads into whichever one it is run against.
    pub(crate) fn table_ref(&self, schema: &str, table: &str) -> String {
        match self {
            Self::Spanner(h) => super::spanner::table_ref(h, schema, table),
            Self::Bigquery(_) => format!("{}.{}", qb(schema), qb(table)),
            Self::Snowflake(_) => format!("{}.{}", super::snowflake::quote(schema), super::snowflake::quote(table)),
            Self::Odbc(h) => super::odbc::table_ref(&h.info, schema, table),
        }
    }

    pub(crate) async fn schemas(&self) -> Result<Vec<String>, String> {
        match self {
            Self::Spanner(h) => super::spanner::list_schemas(h).await,
            Self::Bigquery(h) => super::bigquery::list_schemas(h).await,
            Self::Snowflake(h) => super::snowflake::list_schemas(h).await,
            Self::Odbc(h) => super::odbc::list_schemas(h).await,
        }
    }

    async fn tables(&self, schema: &str) -> Result<Vec<super::schema::TableInfo>, String> {
        match self {
            Self::Spanner(h) => super::spanner::list_tables(h, schema).await,
            Self::Bigquery(h) => super::bigquery::list_tables(h, schema).await,
            Self::Snowflake(h) => super::snowflake::list_tables(h, schema).await,
            Self::Odbc(h) => super::odbc::list_tables(h, schema).await,
        }
    }

    pub(crate) async fn columns(&self, schema: &str, table: &str) -> Result<Vec<super::schema::ColumnStructureRow>, String> {
        match self {
            Self::Spanner(h) => super::spanner::get_column_structure(h, schema, table).await,
            Self::Bigquery(h) => super::bigquery::get_column_structure(h, schema, table).await,
            Self::Snowflake(h) => super::snowflake::get_column_structure(h, schema, table).await,
            Self::Odbc(h) => super::odbc::get_column_structure(h, schema, table).await,
        }
    }

    async fn ddl(&self, schema: &str, table: &str) -> Result<String, String> {
        let ddl = match self {
            Self::Spanner(h) => super::spanner::get_ddl(h, schema, table).await?,
            Self::Bigquery(h) => {
                // INFORMATION_SCHEMA writes `project.dataset.table`: drop the
                // project so the script restores into any project.
                let p = h.project_id.trim();
                super::bigquery::get_ddl(h, schema, table).await?.replace(&format!("`{p}`."), "").replace(&format!("`{p}."), "`")
            }
            Self::Snowflake(h) => super::snowflake::get_ddl(h, schema, table).await?,
            Self::Odbc(h) => super::odbc::get_ddl(h, schema, table).await?,
        };
        Ok(ddl)
    }

    async fn page(&self, schema: &str, table: &str, limit: i64, offset: i64) -> Result<super::query::TableRows, String> {
        match self {
            Self::Spanner(h) => super::spanner::get_table_rows(h, schema, table, limit, offset, None, None, None, None).await,
            Self::Bigquery(h) => super::bigquery::get_table_rows(h, schema, table, limit, offset, None, None, None, None).await,
            Self::Snowflake(h) => super::snowflake::get_table_rows(h, schema, table, limit, offset, None, None, None, None).await,
            Self::Odbc(h) => super::odbc::get_table_rows(h, schema, table, limit, offset, None, None, None, None).await,
        }
    }

    pub(crate) async fn exec(&self, sql: &str) -> Result<(), String> {
        match self {
            Self::Spanner(h) => super::spanner::query(h, sql).await.map(|_| ()),
            Self::Bigquery(h) => super::bigquery::query(h, sql).await.map(|_| ()),
            Self::Snowflake(h) => super::snowflake::query(h, sql).await.map(|_| ()),
            Self::Odbc(h) => super::odbc::query(h, sql).await.map(|_| ()),
        }
    }

    /// Whether this engine's grid pages are ordered (by primary key, or by
    /// BigQuery's storage order) so that reading page after page never skips
    /// or repeats a row.
    fn pages_are_stable(&self, has_key: bool) -> bool {
        matches!(self, Self::Bigquery(_) | Self::Spanner(_)) || has_key
    }
}

fn base_type_of(ty: &str) -> String {
    ty.trim().to_ascii_uppercase().split(['(', '<', ' ']).next().unwrap_or("").to_string()
}

/// A string literal in the engine's syntax.
fn str_lit(s: &str, style: LitStyle) -> String {
    match style {
        LitStyle::GoogleSql => {
            let mut out = String::with_capacity(s.len() + 2);
            out.push('\'');
            for c in s.chars() {
                match c {
                    '\\' => out.push_str("\\\\"),
                    '\'' => out.push_str("\\'"),
                    '\n' => out.push_str("\\n"),
                    '\r' => out.push_str("\\r"),
                    '\t' => out.push_str("\\t"),
                    c => out.push(c),
                }
            }
            out.push('\'');
            out
        }
        LitStyle::Snowflake | LitStyle::MySql => format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''")),
        _ => ql(s),
    }
}

/// Field names of a `STRUCT<a INT64, b STRING>` type, top level only.
fn struct_fields(ty: &str) -> Vec<String> {
    let Some(inner) = ty.trim().strip_prefix("STRUCT<").and_then(|r| r.strip_suffix('>')) else { return vec![] };
    let mut out = Vec::new();
    let mut depth = 0;
    let mut cur = String::new();
    for c in inner.chars() {
        match c {
            '<' | '(' => { depth += 1; cur.push(c) }
            '>' | ')' => { depth -= 1; cur.push(c) }
            ',' if depth == 0 => { out.push(std::mem::take(&mut cur)) }
            c => cur.push(c),
        }
    }
    if !cur.trim().is_empty() { out.push(cur) }
    out.into_iter().filter_map(|f| f.split_whitespace().next().map(String::from)).collect()
}

fn is_text_type(base: &str) -> bool {
    base.is_empty() || ["CHAR", "TEXT", "STRING", "CLOB", "NCHAR", "NVARCHAR", "VARCHAR", "NTEXT", "LONGVARCHAR", "CHARACTER", "VARIANT", "JSON"].iter().any(|t| base.contains(t))
}

fn is_number_type(base: &str) -> bool {
    ["INT", "NUMBER", "NUMERIC", "DECIMAL", "FLOAT", "DOUBLE", "REAL", "BIGINT", "SMALLINT", "TINYINT"].iter().any(|t| base.contains(t))
        && !base.contains("INTERVAL")
        && !base.contains("POINT")
}

fn parse_bool(s: &str) -> Option<bool> {
    match s.trim().to_ascii_lowercase().as_str() {
        "true" | "t" | "1" | "yes" | "y" => Some(true),
        "false" | "f" | "0" | "no" | "n" => Some(false),
        _ => None,
    }
}

/// A grid value as a literal for a column of type `ty`.
pub(crate) fn value_lit(v: &serde_json::Value, ty: &str, style: LitStyle) -> String {
    use serde_json::Value;
    let base = base_type_of(ty);
    match v {
        Value::Null => "NULL".into(),
        Value::Bool(b) => match style {
            LitStyle::AnsiNumericBool => if *b { "1" } else { "0" }.into(),
            _ => if *b { "TRUE" } else { "FALSE" }.into(),
        },
        Value::Number(n) => n.to_string(),
        // Text into a typed column (a CSV cell, a grid's formatted timestamp):
        // empty is NULL, numbers and booleans go in bare, and GoogleSQL dates
        // and times as typed literals. BigQuery will not cast '123' into INT64.
        Value::String(s) if s.is_empty() && !is_text_type(&base) => "NULL".into(),
        Value::String(s) if is_number_type(&base) && s.trim().parse::<f64>().is_ok_and(f64::is_finite) && !(style == LitStyle::GoogleSql && matches!(base.as_str(), "NUMERIC" | "BIGNUMERIC")) => {
            s.trim().to_string()
        }
        Value::String(s) if matches!(base.as_str(), "BOOL" | "BOOLEAN" | "BIT") && parse_bool(s).is_some() => {
            value_lit(&Value::Bool(parse_bool(s).unwrap_or(false)), ty, style)
        }
        Value::String(s) if style == LitStyle::GoogleSql && matches!(base.as_str(), "DATE" | "DATETIME" | "TIMESTAMP" | "TIME") => {
            format!("{base} {}", str_lit(s, style))
        }
        Value::String(s) => match (style, base.as_str()) {
            (LitStyle::GoogleSql, "BYTES") => format!("FROM_BASE64({})", str_lit(s, style)),
            (LitStyle::GoogleSql, "JSON") => format!("JSON {}", str_lit(s, style)),
            (LitStyle::GoogleSql, "NUMERIC" | "BIGNUMERIC") => format!("NUMERIC {}", str_lit(s, style)),
            (LitStyle::Snowflake, "VARIANT" | "OBJECT" | "ARRAY") => format!("PARSE_JSON({})", str_lit(s, style)),
            (LitStyle::Snowflake, "BINARY" | "VARBINARY") => format!("TO_BINARY({}, 'HEX')", str_lit(s, style)),
            _ => str_lit(s, style),
        },
        Value::Array(items) => match style {
            LitStyle::GoogleSql => {
                // ARRAY<T>: the element type from inside the brackets.
                let elem = ty.trim().strip_prefix("ARRAY<").and_then(|r| r.strip_suffix('>')).unwrap_or("");
                format!("[{}]", items.iter().map(|x| value_lit(x, elem, style)).collect::<Vec<_>>().join(", "))
            }
            LitStyle::Snowflake => format!("PARSE_JSON({})", str_lit(&v.to_string(), style)),
            _ => str_lit(&v.to_string(), style),
        },
        Value::Object(map) => match (style, base.as_str()) {
            (LitStyle::GoogleSql, "STRUCT") => {
                let names = struct_fields(ty);
                let parts: Vec<String> = map
                    .iter()
                    .enumerate()
                    .map(|(i, (_, x))| value_lit(x, "", style) + &names.get(i).map(|n| format!(" AS {}", qb(n))).unwrap_or_default())
                    .collect();
                format!("STRUCT({})", parts.join(", "))
            }
            (LitStyle::GoogleSql, _) => format!("JSON {}", str_lit(&v.to_string(), style)),
            (LitStyle::Snowflake, _) => format!("PARSE_JSON({})", str_lit(&v.to_string(), style)),
            _ => str_lit(&v.to_string(), style),
        },
    }
}

/// Rows written per INSERT statement: small enough for every engine's limits
/// (Spanner's mutations, BigQuery's statement size).
const API_BATCH_ROWS: usize = 200;
/// Rows read per page.
const API_PAGE_ROWS: i64 = 1000;

/// One INSERT for a batch of rows. Snowflake takes PARSE_JSON only in a
/// SELECT, so it gets INSERT ... SELECT ... UNION ALL SELECT ...
pub(crate) fn insert_stmt(target: &str, cols: &str, rows: &[String], style: LitStyle) -> String {
    if style == LitStyle::Snowflake {
        let selects: Vec<String> = rows.iter().map(|r| format!("SELECT {r}")).collect();
        format!("INSERT INTO {target} ({cols})\n{};\n", selects.join("\nUNION ALL "))
    } else {
        let values: Vec<String> = rows.iter().map(|r| format!("({r})")).collect();
        format!("INSERT INTO {target} ({cols}) VALUES\n{};\n", values.join(",\n"))
    }
}

async fn export_api_sql(
    rep: &Reporter,
    eng: &SqlEngine,
    schema: Option<&str>,
    filter: Option<&[String]>,
    opts: &ExportOptions,
    out: &mut Out,
) -> Result<Stats, String> {
    let label = eng.label();
    rep.log("info", format!("Starting {label} export…"));
    let schema = match schema.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => eng.schemas().await?.into_iter().next().ok_or("This database has no schemas to export")?,
    };
    out.push_str(&backup_header(&label, Some(&schema)));
    let style = eng.style();
    let all = eng.tables(&schema).await?;
    let in_filter = |t: &str| filter.map_or(true, |f| f.iter().any(|x| x == t));
    let tables: Vec<&super::schema::TableInfo> = all.iter().filter(|t| t.kind == "table" && in_filter(&t.name)).collect();
    let views: Vec<&super::schema::TableInfo> = all.iter().filter(|t| t.kind == "view" && in_filter(&t.name)).collect();
    rep.plan(
        tables
            .iter()
            .map(|t| PlanEntry { schema: Some(schema.clone()), name: t.name.clone(), est_rows: (t.row_count >= 0).then_some(t.row_count) })
            .collect(),
    );

    let mut stats = Stats { tables: tables.len(), ..Stats::default() };
    for t in &tables {
        if is_cancelled() { break; }
        let name = &t.name;
        rep.table(Some(&schema), name, "running", 0, None);
        if opts.include_schema {
            match eng.ddl(&schema, name).await {
                Ok(ddl) if !ddl.trim().is_empty() => {
                    let ddl = ddl.trim();
                    out.push_str(&format!("\n{ddl}{}\n", if ddl.ends_with(';') { "" } else { ";" }));
                }
                Ok(_) => out.push_str(&format!("\n-- No DDL available for {name}\n")),
                Err(e) => {
                    out.push_str(&format!("\n-- ERROR reading the DDL of {name}: {e}\n"));
                    rep.log("warn", format!("{name}: no DDL ({e})"));
                }
            }
        }
        if !opts.include_data {
            rep.table(Some(&schema), name, "done", 0, None);
            continue;
        }
        let cols = match eng.columns(&schema, name).await {
            Ok(c) => c,
            Err(e) => {
                out.push_str(&format!("-- ERROR exporting {name}: {e}\n"));
                rep.table(Some(&schema), name, "error", 0, Some(e.clone()));
                stats.failed += 1;
                continue;
            }
        };
        let has_key = cols.iter().any(|c| c.is_primary_key);
        if !eng.pages_are_stable(has_key) {
            rep.log("warn", format!("{name} has no primary key: its rows are read in pages without a fixed order, so a table that changes during the backup may come out with rows missing or doubled"));
        }
        let target = eng.table_ref(&schema, name);
        let col_list = cols.iter().map(|c| eng.quote(&c.name)).collect::<Vec<_>>().join(", ");
        let mut chunk = Chunk::new();
        let mut batch: Vec<String> = Vec::new();
        let mut n = 0u64;
        let mut offset = 0i64;
        let mut failed: Option<String> = None;
        loop {
            if is_cancelled() { break; }
            let page = match eng.page(&schema, name, API_PAGE_ROWS, offset).await {
                Ok(p) => p,
                Err(e) => { failed = Some(e); break; }
            };
            // The page's own columns, matched to the table's by name.
            let idx: Vec<Option<usize>> = cols.iter().map(|c| page.columns.iter().position(|pc| pc.name == c.name)).collect();
            let got = page.rows.len();
            for row in &page.rows {
                let lits: Vec<String> = cols
                    .iter()
                    .zip(&idx)
                    .map(|(c, i)| i.and_then(|i| row.get(i)).map_or("NULL".into(), |v| value_lit(v, &c.data_type, style)))
                    .collect();
                batch.push(lits.join(", "));
                if batch.len() >= API_BATCH_ROWS {
                    chunk.put_str(&insert_stmt(&target, &col_list, &batch, style));
                    batch.clear();
                }
            }
            n += got as u64;
            offset += got as i64;
            rep.table(Some(&schema), name, "running", n, None);
            if (got as i64) < API_PAGE_ROWS { break; }
        }
        if !batch.is_empty() {
            chunk.put_str(&insert_stmt(&target, &col_list, &batch, style));
        }
        out.append(chunk)?;
        stats.rows += n as usize;
        match failed {
            Some(e) => {
                out.push_str(&format!("-- ERROR exporting {name} after {n} rows: {e}\n"));
                rep.table(Some(&schema), name, "error", n, Some(e.clone()));
                rep.log("error", format!("{name}: {e}"));
                stats.failed += 1;
            }
            None => rep.table(Some(&schema), name, "done", n, None),
        }
    }
    if opts.include_views {
        for v in &views {
            if let Ok(ddl) = eng.ddl(&schema, &v.name).await {
                let ddl = ddl.trim();
                if !ddl.is_empty() {
                    out.push_str(&format!("\n{ddl}{}\n", if ddl.ends_with(';') { "" } else { ";" }));
                }
            }
        }
    }
    out.check()?;
    Ok(stats)
}

async fn import_api_sql(rep: &Reporter, eng: &SqlEngine, sql: &str) -> Result<ImportResult, String> {
    let started = Instant::now();
    rep.log("info", format!("Starting {} restore…", eng.label()));
    // GoogleSQL, Snowflake and MySQL read a backslash in a string as an escape.
    let esc = if matches!(eng.style(), LitStyle::GoogleSql | LitStyle::Snowflake | LitStyle::MySql) { Escapes::Backslash } else { Escapes::Standard };
    let mut run = Runner::new(rep, sql.len());
    let mut sp = Splitter::new(sql, esc);
    while let Some(stmt) = sp.next() {
        let Stmt::Sql(s) = stmt else { continue };
        run.total += 1;
        match eng.exec(&s).await {
            Ok(()) => run.ok += 1,
            Err(e) => run.fail(stmt_error(e, &s)),
        }
        run.meter.tick(sp.position(), run.ok, run.errors.len(), false);
        if is_cancelled() { run.total += sp.count(); break; }
    }
    Ok(finish_import(rep, run.total, run.ok, run.errors, started))
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    // ── Spanner, BigQuery, Snowflake and ODBC ────────────────────────────────

    #[test]
    fn api_literals_follow_each_dialect() {
        use serde_json::json;
        assert_eq!(value_lit(&json!("it's \\ \n"), "STRING", LitStyle::GoogleSql), "'it\\'s \\\\ \\n'");
        assert_eq!(value_lit(&json!("it's"), "VARCHAR", LitStyle::Ansi), "'it''s'");
        assert_eq!(value_lit(&json!("a\\b'c"), "VARCHAR", LitStyle::MySql), "'a\\\\b''c'");
        assert_eq!(value_lit(&json!(true), "BIT", LitStyle::AnsiNumericBool), "1");
        assert_eq!(value_lit(&json!(["a", "b"]), "ARRAY<STRING>", LitStyle::GoogleSql), "['a', 'b']");
        assert_eq!(value_lit(&json!({ "a": 1, "b": "x" }), "STRUCT<a INT64, b STRING>", LitStyle::GoogleSql), "STRUCT(1 AS `a`, 'x' AS `b`)");
        assert_eq!(value_lit(&json!({ "k": 1 }), "JSON", LitStyle::GoogleSql), "JSON '{\"k\":1}'");
        assert_eq!(value_lit(&json!("aGk="), "BYTES", LitStyle::GoogleSql), "FROM_BASE64('aGk=')");
        assert_eq!(value_lit(&json!({ "k": 1 }), "VARIANT", LitStyle::Snowflake), "PARSE_JSON('{\"k\":1}')");
        assert_eq!(value_lit(&serde_json::Value::Null, "INT64", LitStyle::GoogleSql), "NULL");
        assert_eq!(value_lit(&json!("42"), "INT64", LitStyle::GoogleSql), "42");
        assert_eq!(value_lit(&json!(""), "INT64", LitStyle::GoogleSql), "NULL");
        assert_eq!(value_lit(&json!(""), "STRING", LitStyle::GoogleSql), "''");
        assert_eq!(value_lit(&json!("yes"), "BOOL", LitStyle::GoogleSql), "TRUE");
        assert_eq!(value_lit(&json!("2026-11-21"), "DATE", LitStyle::GoogleSql), "DATE '2026-11-21'");
        assert_eq!(value_lit(&json!("12.5"), "NUMERIC", LitStyle::GoogleSql), "NUMERIC '12.5'");
        assert_eq!(value_lit(&json!("abc"), "INT64", LitStyle::GoogleSql), "'abc'");
        assert_eq!(struct_fields("STRUCT<a INT64, b STRUCT<x INT64, y STRING>, c ARRAY<STRING>>"), vec!["a", "b", "c"]);
    }

    #[test]
    fn api_inserts_batch_rows() {
        assert_eq!(insert_stmt("t", "a, b", &["1, 'x'".into(), "2, 'y'".into()], LitStyle::Ansi), "INSERT INTO t (a, b) VALUES\n(1, 'x'),\n(2, 'y');\n");
        assert_eq!(
            insert_stmt("t", "a", &["PARSE_JSON('1')".into(), "PARSE_JSON('2')".into()], LitStyle::Snowflake),
            "INSERT INTO t (a)\nSELECT PARSE_JSON('1')\nUNION ALL SELECT PARSE_JSON('2');\n"
        );
    }

    /// Dump a table, drop it, restore the dump, and read it back: through a
    /// real ODBC driver (STROKE_TEST_ODBC), the BigQuery emulator
    /// (STROKE_TEST_BIGQUERY) and the Spanner emulator (STROKE_TEST_SPANNER).
    #[tokio::test]
    async fn live_api_engines_round_trip() {
        use serde_json::json;
        let tid = format!("stroke_bk_{}", std::process::id());
        if let Ok(cs) = std::env::var("STROKE_TEST_ODBC") {
            let cfg = super::super::odbc::OdbcConfig { name: "t".into(), preset: None, dsn: None, connection_string: Some(cs), user: None, password: None, ssh: None, target_host: None, target_port: None };
            let h = super::super::odbc::connect(&cfg).await.unwrap();
            let schema = match h.info.namespace {
                super::super::odbc::Namespace::Schema => "public".to_string(),
                super::super::odbc::Namespace::Catalog => h.info.catalog.clone(),
                super::super::odbc::Namespace::Flat => super::super::odbc::FLAT_SCHEMA.to_string(),
            };
            let tref = super::super::odbc::table_ref(&h.info, &schema, &tid);
            super::super::odbc::query(&h, &format!("CREATE TABLE {tref} (id INTEGER NOT NULL PRIMARY KEY, label VARCHAR(40), ok BOOLEAN)")).await.unwrap();
            super::super::odbc::query(&h, &format!("INSERT INTO {tref} VALUES (1, 'it''s a \\ test', TRUE), (2, NULL, FALSE)")).await.unwrap();
            let eng = SqlEngine::Odbc(h.clone());
            // What the database stored (MySQL reads `\ ` in a literal as an escape).
            let before = super::super::odbc::query(&h, &format!("SELECT id, label, ok FROM {tref} ORDER BY id")).await.unwrap().rows;
            let res = run_export(&Reporter::silent(), ActiveConnection::Odbc(h.clone()), Some(schema.clone()), Some(vec![tid.clone()]), &ExportOptions::default(), None).await.unwrap();
            assert_eq!(res.row_count, 2, "{}", res.sql);
            super::super::odbc::query(&h, &format!("DROP TABLE {tref}")).await.unwrap();
            let r = import_api_sql(&Reporter::silent(), &eng, &res.sql).await.unwrap();
            assert!(r.errors.is_empty(), "{:?}\n{}", r.errors, res.sql);
            let back = super::super::odbc::query(&h, &format!("SELECT id, label, ok FROM {tref} ORDER BY id")).await.unwrap();
            assert_eq!(back.rows, before);
            assert!(back.rows[0][1].as_str().unwrap().starts_with("it's a"));
            super::super::odbc::query(&h, &format!("DROP TABLE {tref}")).await.unwrap();
        }
        if let Ok(spec) = std::env::var("STROKE_TEST_BIGQUERY") {
            let mut parts = spec.splitn(3, '/');
            let (host, project, dataset) = (parts.next().unwrap(), parts.next().unwrap(), parts.next().unwrap());
            let cfg = super::super::bigquery::BigQueryConfig {
                name: "t".into(), project_id: project.into(), dataset: Some(dataset.into()), location: None,
                auth: "emulator".into(), key_file: None, emulator_host: Some(host.into()),
            };
            let h = super::super::bigquery::connect(&cfg).await.unwrap();
            super::super::bigquery::query(&h, &format!("CREATE TABLE {dataset}.{tid} (id INT64, label STRING, tags ARRAY<STRING>, seen TIMESTAMP)")).await.unwrap();
            super::super::bigquery::query(&h, &format!("INSERT INTO {dataset}.{tid} (id, label, tags, seen) VALUES (1, 'it\\'s \\\\ x', ['a', 'b'], TIMESTAMP '2026-11-21 05:00:00 UTC'), (2, NULL, [], NULL)")).await.unwrap();
            let eng = SqlEngine::Bigquery(h.clone());
            let res = run_export(&Reporter::silent(), ActiveConnection::Bigquery(h.clone()), Some(dataset.into()), Some(vec![tid.clone()]), &ExportOptions::default(), None).await.unwrap();
            assert_eq!(res.row_count, 2, "{}", res.sql);
            assert!(!res.sql.contains(&format!("`{project}`.")), "the dump names no project:\n{}", res.sql);
            super::super::bigquery::query(&h, &format!("DROP TABLE {dataset}.{tid}")).await.unwrap();
            let r = import_api_sql(&Reporter::silent(), &eng, &res.sql).await.unwrap();
            assert!(r.errors.is_empty(), "{:?}\n{}", r.errors, res.sql);
            let back = super::super::bigquery::query(&h, &format!("SELECT id, label, tags, seen FROM {dataset}.{tid} ORDER BY id")).await.unwrap();
            assert_eq!(back.rows.len(), 2);
            assert_eq!(back.rows[0][1], json!("it's \\ x"));
            assert_eq!(back.rows[0][2], json!(["a", "b"]));
            assert_eq!(back.rows[0][3], json!("2026-11-21T05:00:00Z"));
            // An import's rows: every value text, as a CSV gives them, typed
            // by the table's columns (BigQuery won't cast '3' into INT64).
            let cols = eng.columns(dataset, &tid).await.unwrap();
            let names = ["id", "label", "seen"];
            let types: Vec<String> = names.iter().map(|n| cols.iter().find(|c| c.name == *n).unwrap().data_type.clone()).collect();
            let csv = [json!("3"), json!("from csv"), json!("2026-11-22 10:00:00")];
            let lits: Vec<String> = csv.iter().zip(&types).map(|(v, t)| value_lit(v, t, eng.style())).collect();
            let target = eng.table_ref(dataset, &tid);
            let cl = names.iter().map(|n| eng.quote(n)).collect::<Vec<_>>().join(", ");
            eng.exec(&insert_stmt(&target, &cl, &[lits.join(", ")], eng.style())).await.unwrap();
            let r = super::super::bigquery::query(&h, &format!("SELECT label, seen FROM {dataset}.{tid} WHERE id = 3")).await.unwrap();
            assert_eq!(r.rows[0], vec![json!("from csv"), json!("2026-11-22T10:00:00Z")]);
            super::super::bigquery::query(&h, &format!("DROP TABLE {dataset}.{tid}")).await.unwrap();
        }
        if let Ok(spec) = std::env::var("STROKE_TEST_SPANNER") {
            let mut parts = spec.splitn(4, '/');
            let (host, project, instance, database) = (parts.next().unwrap(), parts.next().unwrap(), parts.next().unwrap(), parts.next().unwrap());
            let cfg = super::super::spanner::SpannerConfig {
                name: "t".into(), project_id: project.into(), instance_id: instance.into(), database_id: database.into(),
                auth: "emulator".into(), key_file: None, emulator_host: Some(host.into()),
            };
            let h = super::super::spanner::connect(&cfg).await.unwrap();
            super::super::spanner::query(&h, &format!("CREATE TABLE {tid} (id INT64 NOT NULL, label STRING(MAX), tags ARRAY<STRING(MAX)>, ok BOOL) PRIMARY KEY (id)")).await.unwrap();
            super::super::spanner::query(&h, &format!("INSERT INTO {tid} (id, label, tags, ok) VALUES (1, 'it\\'s', ['x'], TRUE), (2, NULL, NULL, FALSE)")).await.unwrap();
            let eng = SqlEngine::Spanner(h.clone());
            let res = run_export(&Reporter::silent(), ActiveConnection::Spanner(h.clone()), Some("default".into()), Some(vec![tid.clone()]), &ExportOptions::default(), None).await.unwrap();
            assert_eq!(res.row_count, 2, "{}", res.sql);
            super::super::spanner::query(&h, &format!("DROP TABLE {tid}")).await.unwrap();
            let r = import_api_sql(&Reporter::silent(), &eng, &res.sql).await.unwrap();
            assert!(r.errors.is_empty(), "{:?}\n{}", r.errors, res.sql);
            let back = super::super::spanner::query(&h, &format!("SELECT id, label, tags, ok FROM {tid} ORDER BY id")).await.unwrap();
            assert_eq!(back.rows[0][1], json!("it's"));
            assert_eq!(back.rows[0][2], json!(["x"]));
            assert_eq!(back.rows[1][3], json!(false));
            super::super::spanner::query(&h, &format!("DROP TABLE {tid}")).await.unwrap();
        }
    }

    use super::*;

    /// Most dialects we export to use standard string rules.
    fn split(sql: &str) -> Vec<String> { split_statements(sql, Escapes::Standard) }

    #[test]
    fn splits_basic_statements() {
        let s = split("SELECT 1; SELECT 2;");
        assert_eq!(s, vec!["SELECT 1".to_string(), "SELECT 2".to_string()]);
    }

    #[test]
    fn ignores_semicolons_inside_strings() {
        let s = split("INSERT INTO t VALUES ('a;b', 'c''d;e');");
        assert_eq!(s.len(), 1);
        assert!(s[0].contains("'a;b'"));
    }

    #[test]
    fn keeps_dollar_quoted_body_intact() {
        // A Postgres enum DO-block: internal semicolons must not split it.
        let sql = "DO $$ BEGIN\n  CREATE TYPE \"s\" AS ENUM ('a','b');\nEXCEPTION WHEN duplicate_object THEN NULL;\nEND $$;\nSELECT 1;";
        let s = split(sql);
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert!(s[0].starts_with("DO $$"));
        assert!(s[0].contains("EXCEPTION"));
        assert_eq!(s[1], "SELECT 1");
    }

    #[test]
    fn handles_tagged_dollar_quotes() {
        let sql = "CREATE FUNCTION f() RETURNS int AS $func$ BEGIN RETURN 1; END; $func$ LANGUAGE plpgsql;";
        let s = split(sql);
        assert_eq!(s.len(), 1, "got: {s:?}");
        assert!(s[0].contains("RETURN 1;"));
    }

    #[test]
    fn a_dollar_inside_an_identifier_is_not_a_quote() {
        let s = split("SELECT a$b$c FROM t; SELECT 2;");
        assert_eq!(s, vec!["SELECT a$b$c FROM t".to_string(), "SELECT 2".to_string()]);
    }

    #[test]
    fn respects_mysql_delimiter() {
        let sql = "DELIMITER //\nCREATE TRIGGER t BEFORE INSERT ON x FOR EACH ROW BEGIN INSERT INTO log VALUES (1); UPDATE c SET n=n+1; END//\nDELIMITER ;\nSELECT 1;";
        let s = split(sql);
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert!(s[0].starts_with("CREATE TRIGGER"));
        assert!(s[0].contains("UPDATE c SET n=n+1"));
        assert_eq!(s[1], "SELECT 1");
    }

    #[test]
    fn keeps_a_sqlite_trigger_body_together() {
        // SQLite has no DELIMITER: the trigger ends at the `;` after its END.
        // Splitting at the first `;` broke every exported SQLite trigger.
        let sql = "CREATE TRIGGER t AFTER UPDATE ON x BEGIN UPDATE x SET n = CASE WHEN 1 THEN 'end;' END WHERE id=NEW.id; INSERT INTO l VALUES (1); END;\nSELECT 1;";
        let s = split(sql);
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert!(s[0].ends_with("END"), "got: {s:?}");
        assert_eq!(s[1], "SELECT 1");
    }

    #[test]
    fn keeps_a_begin_atomic_function_body_together() {
        let sql = "CREATE OR REPLACE FUNCTION public.add_atomic(a integer, b integer)\n RETURNS integer\n LANGUAGE sql\nBEGIN ATOMIC\n SELECT 1;\n SELECT (a + b);\nEND;\nSELECT 42;";
        let v = split(sql);
        assert_eq!(v.len(), 2, "{v:?}");
        assert!(v[0].ends_with("SELECT (a + b);\nEND"), "{v:?}");
        assert_eq!(v[1], "SELECT 42");
        // CASE … END inside the body doesn't close it early.
        let v = split("CREATE PROCEDURE p() LANGUAGE sql BEGIN ATOMIC SELECT CASE WHEN true THEN 1 END; SELECT 2; END; SELECT 3;");
        assert_eq!(v.len(), 2, "{v:?}");
        // A dollar-quoted body is left alone, whatever words it holds.
        let v = split("CREATE FUNCTION f() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$; SELECT 2;");
        assert_eq!(v.len(), 2, "{v:?}");
    }

    #[test]
    fn e_strings_take_backslash_escapes() {
        let v = split("INSERT INTO t VALUES (E'it\\'s; fine');\nSELECT 42;");
        assert_eq!(v, vec!["INSERT INTO t VALUES (E'it\\'s; fine')".to_string(), "SELECT 42".into()]);
        // A column ending in e before a plain string is not an E string.
        let v = split("SELECT name='a\\'; SELECT 2;");
        assert_eq!(v.len(), 2, "{v:?}");
    }

    #[test]
    fn keeps_a_multi_action_rule_together() {
        let v = split("CREATE RULE r AS ON INSERT TO t DO ALSO (INSERT INTO log VALUES (1); INSERT INTO log VALUES (2));\nSELECT 1;");
        assert_eq!(v.len(), 2, "{v:?}");
        assert!(v[0].ends_with("INSERT INTO log VALUES (2))"), "{v:?}");
        // Any other statement still ends at its `;`, even with a stray paren.
        let v = split("SELECT (1; SELECT 2;");
        assert_eq!(v.len(), 2, "{v:?}");
    }

    #[test]
    fn strips_line_comments() {
        let s = split("SELECT 1; -- a trailing note\nSELECT 2;");
        assert_eq!(s, vec!["SELECT 1".to_string(), "SELECT 2".to_string()]);
    }

    #[test]
    fn dump_encodings_are_sniffed_and_decoded() {
        let rep = Reporter::silent();
        // Valid UTF-8, with and without a BOM.
        assert_eq!(sniff_encoding("SELECT 'é';".as_bytes(), true), encoding_rs::UTF_8);
        let bom = [&[0xEF, 0xBB, 0xBF][..], b"SELECT 1;"].concat();
        assert_eq!(decode_script(bom, None, &rep).unwrap(), "SELECT 1;");
        // Latin-1 bytes are not UTF-8: read as Windows-1252.
        let latin = b"INSERT INTO t VALUES ('caf\xe9');".to_vec();
        assert_eq!(sniff_encoding(&latin, true), encoding_rs::WINDOWS_1252);
        assert_eq!(decode_script(latin.clone(), None, &rep).unwrap(), "INSERT INTO t VALUES ('café');");
        // A picked encoding wins over the sniff.
        assert!(decode_script(latin, Some("utf-8"), &rep).unwrap().contains('\u{fffd}'));
        // UTF-16 with a BOM.
        let mut u16 = vec![0xFF, 0xFE];
        for c in "SELECT 2;".encode_utf16() { u16.extend_from_slice(&c.to_le_bytes()); }
        assert_eq!(decode_script(u16, None, &rep).unwrap(), "SELECT 2;");
        // A sample cut inside a UTF-8 character is still UTF-8, and the cut is dropped.
        let cut = &"ab é".as_bytes()[..4];
        assert_eq!(sniff_encoding(cut, false), encoding_rs::UTF_8);
        assert_eq!(preview_of(cut, false, encoding_rs::UTF_8), ("ab ".to_string(), true));
        assert!(decode_script(b"x".to_vec(), Some("klingon"), &rep).is_err());
    }

    #[test]
    fn inspect_previews_the_start_of_a_dump() {
        let i = inspect_bytes(9, b"-- MySQL dump\nSELECT 1;", true, None);
        assert_eq!(i.engine.as_deref(), Some("MySQL"));
        assert_eq!(i.encoding, "utf-8");
        assert_eq!(i.preview, "-- MySQL dump\nSELECT 1;");
        assert!(!i.preview_truncated);
        let long = "x".repeat(PREVIEW_CHARS + 5);
        let i = inspect_bytes(long.len() as u64, long.as_bytes(), true, None);
        assert_eq!(i.preview.len(), PREVIEW_CHARS);
        assert!(i.preview_truncated);
        // A picked encoding changes the preview, not what was detected.
        let i = inspect_bytes(4, b"caf\xe9", true, Some(encoding_rs::UTF_8));
        assert_eq!((i.encoding.as_str(), i.preview.as_str()), ("windows-1252", "caf\u{fffd}"));
    }

    #[test]
    fn truncate_chars_is_utf8_safe() {
        // Would panic with byte slicing when the boundary lands mid-character.
        let s = "😀😀😀😀";
        assert_eq!(truncate_chars(s, 2), "😀😀");
        assert_eq!(truncate_chars(s, 10), s);
    }

    #[test]
    fn mysql_backslash_escaped_quote_does_not_end_the_literal() {
        // Exactly what the MySQL exporter emits for the value `it's; and \`.
        // Read with standard rules the literal ends at `it\'`, the `;` then
        // splits the row in half and every later statement inherits the damage.
        let sql = "INSERT INTO t VALUES ('it\\'s; and \\\\');\nSELECT 1;";
        let s = split_statements(sql, Escapes::Backslash);
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert!(s[0].starts_with("INSERT INTO t"), "got: {s:?}");
        assert!(s[0].contains("it\\'s; and"), "got: {s:?}");
        assert_eq!(s[1], "SELECT 1");
    }

    #[test]
    fn standard_dialects_treat_a_trailing_backslash_as_data() {
        // The mirror image: in Postgres `'a\'` is a complete string. Applying
        // MySQL's rule here would swallow the terminator and join statements.
        let s = split("INSERT INTO t VALUES ('a\\');\nSELECT 1;");
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert!(s[0].contains("'a\\'"));
        assert_eq!(s[1], "SELECT 1");
    }

    #[test]
    fn strips_block_comments_including_their_semicolons() {
        let s = split("SELECT 1; /* a note; with a semicolon */ SELECT 2;");
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert_eq!(s[0], "SELECT 1");
        assert!(s[1].contains("SELECT 2"), "got: {s:?}");
        assert!(!s[1].contains("a note"), "comment leaked into the statement: {s:?}");
    }

    #[test]
    fn strips_nested_block_comments() {
        // Postgres nests these; stopping at the first `*/` would leave
        // `still a comment */` sitting in front of the next statement.
        let s = split("SELECT 1; /* outer /* inner; */ still a comment */ SELECT 2;");
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert!(!s[1].contains("comment"), "got: {s:?}");
    }

    #[test]
    fn keeps_a_block_comment_inside_a_string_literal() {
        let s = split("INSERT INTO t VALUES ('/* not a comment; */');");
        assert_eq!(s.len(), 1, "got: {s:?}");
        assert!(s[0].contains("/* not a comment; */"));
    }

    #[test]
    fn drops_mysqldump_executable_comments() {
        let sql = "/*!40101 SET NAMES utf8 */;\nINSERT INTO t VALUES (1);";
        let s = split_statements(sql, Escapes::Backslash);
        assert_eq!(s, vec!["INSERT INTO t VALUES (1)".to_string()], "got: {s:?}");
    }

    #[test]
    fn division_is_not_a_block_comment() {
        let s = split("SELECT a/b FROM t; SELECT 2;");
        assert_eq!(s.len(), 2, "got: {s:?}");
        assert!(s[0].contains("a/b"));
    }

    #[test]
    fn reads_copy_blocks_with_their_data() {
        let sql = "SET x = 1;\nCOPY public.t (a, b) FROM stdin;\n1\tit's; fine\n2\t\\N\n\\.\nCOPY public.e (a) FROM stdin;\n\\.\n\nSELECT 1;";
        let stmts: Vec<Stmt> = Splitter::new(sql, Escapes::Standard).collect();
        assert_eq!(stmts.len(), 4, "got: {stmts:?}");
        match &stmts[1] {
            Stmt::Copy { sql, data } => {
                assert_eq!(sql, "COPY public.t (a, b) FROM stdin");
                assert_eq!(*data, "1\tit's; fine\n2\t\\N\n");
            }
            other => panic!("expected COPY, got {other:?}"),
        }
        match &stmts[2] {
            Stmt::Copy { data, .. } => assert_eq!(*data, ""),
            other => panic!("expected empty COPY, got {other:?}"),
        }
        assert!(matches!(&stmts[3], Stmt::Sql(s) if s == "SELECT 1"));
    }

    #[test]
    fn skips_psql_meta_commands() {
        // pg_dump 17.6+ writes `\restrict <key>` / `\unrestrict <key>` lines.
        let s = split("\\restrict abc123\nSELECT 1;\n\\connect other\nSELECT 2;\n\\unrestrict abc123\n");
        assert_eq!(s, vec!["SELECT 1".to_string(), "SELECT 2".to_string()]);
    }

    #[test]
    fn recognises_transaction_control() {
        for s in ["BEGIN", "begin transaction", "COMMIT", "END", "START TRANSACTION", "BEGIN IMMEDIATE"] {
            assert!(is_tx_control(s), "{s}");
        }
        for s in ["BEGIN; SELECT 1", "COMMIT AND CHAIN NOW PLEASE", "END_DATE", "INSERT INTO t VALUES (1)"] {
            assert!(!is_tx_control(s), "{s}");
        }
    }

    #[test]
    fn parses_copy_targets() {
        assert_eq!(
            parse_copy_target("COPY \"public\".\"t\" (\"a\", \"b\") FROM stdin"),
            Some(("\"public\".\"t\"".into(), Some("\"a\", \"b\"".into())))
        );
        assert_eq!(parse_copy_target("copy t from stdin"), Some(("t".into(), None)));
    }

    #[test]
    fn inspects_dump_headers() {
        let i = inspect_head(10, &backup_header("PostgreSQL", Some("public")));
        assert!(i.stroke && !i.incomplete);
        assert_eq!(i.engine.as_deref(), Some("PostgreSQL"));
        let i = inspect_head(10, "-- !! INCOMPLETE BACKUP - cancelled\n-- Stroke Backup\n-- Engine   : MySQL\n");
        assert!(i.incomplete);
        assert_eq!(i.engine.as_deref(), Some("MySQL"));
        assert_eq!(inspect_head(1, "--\n-- PostgreSQL database dump\n").engine.as_deref(), Some("PostgreSQL"));
    }

    #[test]
    fn escapes_mysql_strings_like_mysqldump() {
        let mut b = String::new();
        push_my_str(&mut b, "it's\\ a\nline\0é");
        assert_eq!(b, "'it\\'s\\\\ a\\nline\\0é'");
        let s = split_statements(&format!("INSERT INTO t VALUES ({b});SELECT 1;"), Escapes::Backslash);
        assert_eq!(s.len(), 2, "got: {s:?}");
        let mut h = String::new();
        push_hex(&mut h, &[0, 255, 16]);
        assert_eq!(h, "0x00ff10");
    }

    #[test]
    fn strips_mysql_definers_but_not_sql_security() {
        assert_eq!(
            strip_definer("CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`%` SQL SECURITY DEFINER VIEW `v_a` AS select 1"),
            "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v_a` AS select 1"
        );
        assert_eq!(
            strip_definer("CREATE DEFINER=`app user`@`10.0.%` TRIGGER `t` BEFORE INSERT ON `x` FOR EACH ROW SET NEW.a = 'DEFINER=1'"),
            "CREATE TRIGGER `t` BEFORE INSERT ON `x` FOR EACH ROW SET NEW.a = 'DEFINER=1'"
        );
        assert_eq!(strip_definer("CREATE DEFINER=root@localhost FUNCTION `f`() RETURNS int RETURN 1"), "CREATE FUNCTION `f`() RETURNS int RETURN 1");
        assert_eq!(strip_definer("CREATE VIEW `v` AS select 1"), "CREATE VIEW `v` AS select 1");
    }

    #[test]
    fn batches_rows_into_multi_row_inserts() {
        let mut chunk = Chunk::new();
        let mut b = InsertBatcher::new("INSERT INTO t (a) VALUES".into(), "", 40);
        for i in 0..5 {
            b.row().push_str(&i.to_string());
            b.end_row(&mut chunk);
        }
        b.flush(&mut chunk);
        let text = String::from_utf8(chunk.mem.clone()).unwrap();
        let stmts = split(&text);
        assert!(stmts.len() >= 2 && stmts.len() < 5, "got: {stmts:?}");
        assert!(stmts.iter().all(|s| s.starts_with("INSERT INTO t (a) VALUES")));
        assert_eq!(text.matches('(').count() - stmts.len(), 5);
    }

    // ── SQLite round trip (runs everywhere: no server needed) ────────────────

    async fn sqlite_pool(path: &Path) -> sqlx::SqlitePool {
        let opts: sqlx::sqlite::SqliteConnectOptions =
            format!("sqlite://{}", path.display()).parse().unwrap();
        sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts.create_if_missing(true))
            .await
            .unwrap()
    }

    fn scratch(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("stroke-backup-test-{}-{name}", std::process::id()));
        let _ = std::fs::remove_file(&p);
        p
    }

    #[test]
    fn fk_order_loads_parents_first() {
        let t = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let tables = t(&["genres", "movie_cast", "movie_genres", "movies", "people"]);
        let deps = vec![t(&[]), t(&["movies", "people"]), t(&["movies", "genres"]), t(&["people"]), t(&[])];
        let order = fk_order(&tables, &deps);
        let pos = |n: &str| order.iter().position(|x| x == n).unwrap();
        assert!(pos("people") < pos("movies"));
        assert!(pos("movies") < pos("movie_cast"));
        assert!(pos("genres") < pos("movie_genres"));
        assert_eq!(order.len(), 5);
        // A cycle and a self-reference still place every table once.
        let cyc = fk_order(&t(&["a", "b", "c"]), &[t(&["b"]), t(&["a"]), t(&["c"])]);
        assert_eq!(cyc.len(), 3);
        assert!(is_fk_error("FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)"));
        assert!(!is_fk_error("UNIQUE constraint failed"));
    }

    #[tokio::test]
    async fn sqlite_round_trip_keeps_rows_foreign_keys_and_triggers() {
        let src_path = scratch("src.db");
        let dst_path = scratch("dst.db");
        let src = sqlite_pool(&src_path).await;
        // `a_child` sorts before `z_parent`: the restore loads it first, which
        // only works with FK enforcement off for the load.
        sqlx::raw_sql(
            "CREATE TABLE z_parent (id INTEGER PRIMARY KEY, name TEXT);
             CREATE TABLE a_child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES z_parent(id), note TEXT, blob BLOB);
             CREATE INDEX a_child_parent ON a_child(parent_id);
             CREATE TABLE log (n INTEGER);
             CREATE TRIGGER a_child_log AFTER INSERT ON a_child BEGIN INSERT INTO log VALUES (NEW.id); END;
             CREATE VIEW v AS SELECT id FROM a_child;",
        ).execute(&src).await.unwrap();
        sqlx::raw_sql(
            "WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g+1 FROM s WHERE g < 300)
             INSERT INTO z_parent SELECT g, 'O''Brien; ' || g || char(10) || 'é' FROM s;
             WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g+1 FROM s WHERE g < 3000)
             INSERT INTO a_child SELECT g, 1 + g % 300, printf('%.200c', 'x'), randomblob(32) FROM s;
             DELETE FROM log;",
        ).execute(&src).await.unwrap();

        let rep = Reporter::silent();
        let mut out = Out::memory();
        let stats = export_sqlite(&rep, &src, None, &ExportOptions::default(), &mut out).await.unwrap();
        let (bytes, _) = out.finish().unwrap();
        let dump = String::from_utf8(bytes).unwrap();
        assert_eq!(stats.rows, 3300);
        assert!(dump.matches("INSERT INTO").count() < 100, "rows should be batched");
        assert!(!dump.contains("OR REPLACE"), "rows must not overwrite existing ones");

        let dst = sqlite_pool(&dst_path).await;
        let res = import_sqlite(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "restore errors: {:?}", res.errors);

        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM a_child").fetch_one(&dst).await.unwrap();
        assert_eq!(n, 3000);
        let name: String = sqlx::query_scalar("SELECT name FROM z_parent WHERE id = 7").fetch_one(&dst).await.unwrap();
        assert_eq!(name, "O'Brien; 7\né");
        let same_blob: i64 = sqlx::query_scalar("SELECT count(*) FROM a_child WHERE length(blob) = 32").fetch_one(&dst).await.unwrap();
        assert_eq!(same_blob, 3000);
        // The trigger was created after the rows, so it never fired on restore.
        let logged: i64 = sqlx::query_scalar("SELECT count(*) FROM log").fetch_one(&dst).await.unwrap();
        assert_eq!(logged, 0);
        let fks: i64 = sqlx::query_scalar("SELECT count(*) FROM pragma_foreign_key_list('a_child')").fetch_one(&dst).await.unwrap();
        assert_eq!(fks, 1);
        let trig: i64 = sqlx::query_scalar("SELECT count(*) FROM sqlite_master WHERE type='trigger'").fetch_one(&dst).await.unwrap();
        assert_eq!(trig, 1);
        // FK enforcement is back on for the connection after the restore.
        assert!(sqlx::query("INSERT INTO a_child (id, parent_id) VALUES (99999, 424242)").execute(&dst).await.is_err());
        // Restoring again over the restored copy replaces its tables cleanly.
        sqlx::query("UPDATE z_parent SET name = 'changed' WHERE id = 7").execute(&dst).await.unwrap();
        let res = import_sqlite(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "second restore errors: {:?}", res.errors);
        let name: String = sqlx::query_scalar("SELECT name FROM z_parent WHERE id = 7").fetch_one(&dst).await.unwrap();
        assert_eq!(name, "O'Brien; 7\né");
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM a_child").fetch_one(&dst).await.unwrap();
        assert_eq!(n, 3000);

        src.close().await;
        dst.close().await;
        let _ = std::fs::remove_file(src_path);
        let _ = std::fs::remove_file(dst_path);
    }

    #[test]
    fn sqlite_virtual_tables_are_classified() {
        let v = |s: &str| sqlite_vtab(s);
        assert_eq!(v("CREATE VIRTUAL TABLE docs USING fts5(title, body)"), Some(("fts5".into(), VtabRows::Own { with_rowid: true })));
        assert_eq!(v("create virtual table \"d\" using FTS5 (b, content='notes', content_rowid='id')"), Some(("fts5".into(), VtabRows::External)));
        assert_eq!(v("CREATE VIRTUAL TABLE d USING fts5(b, content='')"), Some(("fts5".into(), VtabRows::Contentless)));
        assert_eq!(v("CREATE VIRTUAL TABLE d USING fts4(b, content=\"notes\")"), Some(("fts4".into(), VtabRows::External)));
        // A column named content, or a comma inside a quoted option, is not the option.
        assert_eq!(v("CREATE VIRTUAL TABLE d USING fts5(content, tokenize='unicode61 separators '',=''')"), Some(("fts5".into(), VtabRows::Own { with_rowid: true })));
        assert_eq!(v("CREATE VIRTUAL TABLE r USING rtree(id, x0, x1)"), Some(("rtree".into(), VtabRows::Own { with_rowid: false })));
        assert_eq!(v("CREATE TABLE docs_data (id INTEGER PRIMARY KEY, block BLOB)"), None);
        let sh = sqlite_shadow_tables([("docs", "CREATE VIRTUAL TABLE docs USING fts5(b)"), ("docs_audit", "CREATE TABLE docs_audit (x)")].into_iter());
        assert!(sh.contains("docs_idx") && sh.contains("docs_config") && !sh.contains("docs_audit"));
        assert_eq!(sqlite_sequence_sql(&[]), "");
        assert_eq!(sqlite_sequence_sql(&[("it's".into(), 3)]),
            "\nDELETE FROM sqlite_sequence WHERE name IN ('it''s');\nINSERT INTO sqlite_sequence (name, seq) VALUES ('it''s', 3);\n");
    }

    #[tokio::test]
    async fn sqlite_round_trip_keeps_virtual_tables_and_autoincrement() {
        let src_path = scratch("vt-src.db");
        let dst_path = scratch("vt-dst.db");
        let src = sqlite_pool(&src_path).await;
        sqlx::raw_sql(
            "CREATE VIRTUAL TABLE docs USING fts5(title, body);
             INSERT INTO docs (rowid, title, body) VALUES (10, 'hello', 'world'), (20, 'second', 'doc');
             CREATE TABLE notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT);
             INSERT INTO notes (body) VALUES ('alpha beta'), ('gamma'), ('delta');
             DELETE FROM notes WHERE id = 3;
             CREATE VIRTUAL TABLE notes_fts USING fts5(body, content='notes', content_rowid='id');
             INSERT INTO notes_fts(notes_fts) VALUES('rebuild');
             CREATE VIRTUAL TABLE blind USING fts5(body, content='');
             INSERT INTO blind (rowid, body) VALUES (1, 'gone');
             CREATE VIRTUAL TABLE old USING fts4(body);
             INSERT INTO old (docid, body) VALUES (5, 'four score');
             CREATE VIRTUAL TABLE boxes USING rtree(id, x0, x1, y0, y1);
             INSERT INTO boxes VALUES (1, 0, 10, 0, 5), (2, -3.5, 2.25, 1, 1);",
        ).execute(&src).await.unwrap();

        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_sqlite(&rep, &src, None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        for shadow in ["docs_config", "docs_data", "docs_idx", "notes_fts_data", "old_segdir", "boxes_node"] {
            assert!(!dump.contains(&format!("\"{shadow}\"")) && !dump.contains(&format!("'{shadow}'")), "{shadow} in dump:\n{dump}");
        }
        assert!(!dump.contains("INSERT INTO \"notes_fts\" ("), "{dump}");
        assert!(dump.contains("INSERT INTO \"notes_fts\"(\"notes_fts\") VALUES('rebuild');"), "{dump}");

        let dst = sqlite_pool(&dst_path).await;
        for pass in 0..2 {
            let res = import_sqlite(&rep, &dst, &dump).await.unwrap();
            assert!(res.errors.is_empty(), "restore {pass} errors: {:?}\n{dump}", res.errors);
        }
        let hit: i64 = sqlx::query_scalar("SELECT rowid FROM docs WHERE docs MATCH 'world'").fetch_one(&dst).await.unwrap();
        assert_eq!(hit, 10);
        let hit: i64 = sqlx::query_scalar("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'beta'").fetch_one(&dst).await.unwrap();
        assert_eq!(hit, 1);
        let hit: i64 = sqlx::query_scalar("SELECT docid FROM old WHERE old MATCH 'score'").fetch_one(&dst).await.unwrap();
        assert_eq!(hit, 5);
        for check in ["INSERT INTO docs(docs) VALUES('integrity-check')", "INSERT INTO notes_fts(notes_fts) VALUES('integrity-check')"] {
            sqlx::query(check).execute(&dst).await.unwrap();
        }
        let area: f64 = sqlx::query_scalar("SELECT sum((x1 - x0) * (y1 - y0)) FROM boxes").fetch_one(&dst).await.unwrap();
        assert_eq!(area, 50.0);
        let inside: i64 = sqlx::query_scalar("SELECT id FROM boxes WHERE x0 <= -1 AND x1 >= -1").fetch_one(&dst).await.unwrap();
        assert_eq!(inside, 2);
        // AUTOINCREMENT keeps its counter: id 3 was used and deleted.
        sqlx::query("INSERT INTO notes (body) VALUES ('new')").execute(&dst).await.unwrap();
        let id: i64 = sqlx::query_scalar("SELECT id FROM notes WHERE body = 'new'").fetch_one(&dst).await.unwrap();
        assert_eq!(id, 4);

        src.close().await;
        dst.close().await;
        let _ = std::fs::remove_file(src_path);
        let _ = std::fs::remove_file(dst_path);
    }

    #[tokio::test]
    async fn file_export_streams_to_disk_and_leaves_no_partial() {
        let src_path = scratch("file-src.db");
        let src = sqlite_pool(&src_path).await;
        sqlx::raw_sql("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, 'a'), (2, 'b');")
            .execute(&src).await.unwrap();
        let target = scratch("dump.sql");
        let res = run_export(
            &Reporter::silent(), ActiveConnection::Sqlite(src.clone()), None, None,
            &ExportOptions::default(), Some(target.to_string_lossy().into_owned()),
        ).await.unwrap();
        assert!(res.sql.is_empty());
        assert_eq!(res.row_count, 2);
        let on_disk = std::fs::read_to_string(&target).unwrap();
        assert_eq!(on_disk.len() as u64, res.bytes);
        assert!(on_disk.contains("INSERT INTO \"t\""));
        assert!(!partial_path(&target).exists());
        src.close().await;
        let _ = std::fs::remove_file(src_path);
        let _ = std::fs::remove_file(target);
    }

    // ── Live servers (ignored; point them at throwaway databases) ────────────
    //
    //   STROKE_TEST_PG_URL=postgres://postgres@127.0.0.1:55871 \
    //   STROKE_TEST_MYSQL_URL=mysql://root@127.0.0.1:33871 \
    //   cargo test --lib backup::tests::live_ -- --ignored
    //
    // Each creates and drops its own databases (stroke_bk_*) on that server.

    /// A database whose tables lean on extensions (uuid_generate_v4() defaults,
    /// citext, PostGIS) restores into a fresh database: the dump creates its
    /// extensions and leaves out what they own, and an older dump without them
    /// gets them added from its DDL before it runs.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_restore_brings_its_extensions() {
        let Ok(base) = std::env::var("STROKE_TEST_PG_URL") else { return };
        let admin = sqlx::PgPool::connect(&format!("{base}/postgres")).await.unwrap();
        for db in ["stroke_bk_ext_src", "stroke_bk_ext_dst", "stroke_bk_ext_old"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {db}")).execute(&admin).await.unwrap();
        }
        let src = sqlx::postgres::PgPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_ext_src")).await.unwrap();
        let postgis: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'postgis')").fetch_one(&src).await.unwrap();
        sqlx::raw_sql(
            r#"CREATE EXTENSION "uuid-ossp"; CREATE EXTENSION citext;
               CREATE TABLE job (id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), email citext NOT NULL);
               INSERT INTO job (email) SELECT 'U' || g || '@x.io' FROM generate_series(1, 25) g;"#,
        ).execute(&src).await.unwrap();
        if postgis {
            sqlx::raw_sql(
                "CREATE EXTENSION postgis;
                 CREATE TABLE place (id serial PRIMARY KEY, geom geometry(Point, 4326));
                 INSERT INTO place (geom) SELECT ST_SetSRID(ST_MakePoint(g, g), 4326) FROM generate_series(1, 5) g;",
            ).execute(&src).await.unwrap();
        }

        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_postgres(&rep, &src, Some("public"), None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert!(dump.contains(r#"CREATE EXTENSION IF NOT EXISTS "uuid-ossp""#), "no uuid-ossp in dump");
        assert!(dump.contains(r#"CREATE EXTENSION IF NOT EXISTS "citext""#), "no citext in dump");
        if postgis {
            assert!(!dump.contains("spatial_ref_sys"), "an extension's own table was dumped");
            assert!(!dump.contains("geometry_columns"), "an extension's own view was dumped");
        }

        // A new dump restores as is.
        let dst = sqlx::postgres::PgPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_ext_dst")).await.unwrap();
        let res = import_postgres(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "restore errors: {:?}", res.errors);
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM job WHERE email = 'u7@X.IO'").fetch_one(&dst).await.unwrap();
        assert_eq!(n, 1, "citext lost its case-insensitivity");
        sqlx::query("INSERT INTO job (email) VALUES ('new@x.io')").execute(&dst).await.unwrap();
        if postgis {
            let p: i64 = sqlx::query_scalar("SELECT count(*) FROM place WHERE ST_X(geom) > 2").fetch_one(&dst).await.unwrap();
            assert_eq!(p, 3);
        }

        // An older dump, made before extensions were written into it.
        let old: String = dump.lines().filter(|l| !l.contains("CREATE EXTENSION")).collect::<Vec<_>>().join("\n");
        let dst_old = sqlx::postgres::PgPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_ext_old")).await.unwrap();
        let res = import_postgres(&rep, &dst_old, &old).await.unwrap();
        assert!(res.errors.is_empty(), "old dump restore errors: {:?}", res.errors);
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM job").fetch_one(&dst_old).await.unwrap();
        assert_eq!(n, 25);

        src.close().await;
        dst.close().await;
        dst_old.close().await;
        for db in ["stroke_bk_ext_src", "stroke_bk_ext_dst", "stroke_bk_ext_old"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)")).execute(&admin).await.ok();
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_dump_restores_with_its_foreign_keys() {
        let Ok(base) = std::env::var("STROKE_TEST_PG_URL") else { return };
        let admin = sqlx::PgPool::connect(&format!("{base}/postgres")).await.unwrap();
        // Separate statements: DROP/CREATE DATABASE refuse multi-statement strings.
        for db in ["stroke_bk_src", "stroke_bk_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {db}")).execute(&admin).await.unwrap();
        }
        let src = sqlx::postgres::PgPoolOptions::new().max_connections(6).connect(&format!("{base}/stroke_bk_src")).await.unwrap();
        sqlx::raw_sql(
            "CREATE TYPE mood AS ENUM ('ok', 'a,b');
             CREATE TABLE parent (id serial PRIMARY KEY, name text NOT NULL, m mood, price money);
             CREATE TABLE child (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
                                 parent_id int NOT NULL REFERENCES parent(id) ON DELETE CASCADE,
                                 doc jsonb, raw bytea, at timestamptz, span interval, f float8,
                                 total numeric GENERATED ALWAYS AS (id * 2) STORED);
             CREATE INDEX child_parent ON child (parent_id);
             INSERT INTO parent (name, m, price) SELECT 'p' || g || E' it''s;\\n\\\\', 'a,b', 12.5 FROM generate_series(1, 50) g;
             INSERT INTO child (parent_id, doc, raw, at, span, f)
               SELECT 1 + g % 50, jsonb_build_object('g', g), '\\x00ff'::bytea, now(), '1 day 2 hours', 0.1 + g
               FROM generate_series(1, 2000) g;",
        ).execute(&src).await.unwrap();

        let rep = Reporter::silent();
        let mut out = Out::memory();
        let stats = export_postgres(&rep, &src, Some("public"), None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert_eq!(stats.rows, 2050);
        assert!(!dump.contains("WARNING: could not export"), "catalog query failed:\n{dump}");
        assert!(dump.contains("ADD CONSTRAINT child_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES"), "no FK in dump");

        let dst = sqlx::postgres::PgPoolOptions::new().max_connections(6).connect(&format!("{base}/stroke_bk_dst")).await.unwrap();
        let res = import_postgres(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "restore errors: {:?}", res.errors);

        let fks: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_constraint WHERE contype = 'f'").fetch_one(&dst).await.unwrap();
        assert_eq!(fks, 1, "foreign key missing after restore");
        let orphan = sqlx::query("INSERT INTO child (parent_id) VALUES (999999)").execute(&dst).await;
        assert!(orphan.is_err(), "FK is not enforced after restore");
        let name: String = sqlx::query_scalar("SELECT name FROM parent WHERE id = 3").fetch_one(&dst).await.unwrap();
        assert_eq!(name, "p3 it's;\n\\");
        let total: f64 = sqlx::query_scalar("SELECT sum(f) FROM child").fetch_one(&dst).await.unwrap();
        let src_total: f64 = sqlx::query_scalar("SELECT sum(f) FROM child").fetch_one(&src).await.unwrap();
        assert_eq!(total, src_total);
        // Sequences were fast-forwarded: new rows don't collide with restored ids.
        sqlx::query("INSERT INTO parent (name) VALUES ('new')").execute(&dst).await.unwrap();
        sqlx::query("INSERT INTO child (parent_id) VALUES (1)").execute(&dst).await.unwrap();

        // Restoring the same dump again over the data: COPY hits duplicates and
        // falls back to ON CONFLICT DO NOTHING. Only "already exists" errors.
        let again = import_postgres(&rep, &dst, &dump).await.unwrap();
        assert!(again.errors.iter().all(|e| e.contains("already exists")), "{:?}", again.errors);
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM child").fetch_one(&dst).await.unwrap();
        assert_eq!(n, 2001);

        src.close().await;
        dst.close().await;
        for db in ["stroke_bk_src", "stroke_bk_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)")).execute(&admin).await.ok();
        }
    }

    /// Back up `setup` from a fresh database and restore it into another one.
    /// Returns (source, restored copy, dump, restore errors). The databases
    /// are dropped first, so a failed run leaves them behind for a look.
    async fn pg_round_trip(tag: &str, setup: &str, opts: ExportOptions, filter: Option<&[String]>) -> Option<(sqlx::PgPool, sqlx::PgPool, String, Vec<String>)> {
        let base = std::env::var("STROKE_TEST_PG_URL").ok()?;
        let admin = sqlx::PgPool::connect(&format!("{base}/postgres")).await.unwrap();
        let (src_db, dst_db) = (format!("stroke_bk_{tag}_src"), format!("stroke_bk_{tag}_dst"));
        for db in [&src_db, &dst_db] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db} WITH (FORCE)")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {db}")).execute(&admin).await.unwrap();
        }
        admin.close().await;
        let src = sqlx::postgres::PgPoolOptions::new().max_connections(6).connect(&format!("{base}/{src_db}")).await.unwrap();
        sqlx::raw_sql(setup).execute(&src).await.unwrap();
        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_postgres(&rep, &src, None, filter, &opts, &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert!(!dump.contains("WARNING: could not export") && !dump.contains("-- ERROR"), "export problem:\n{dump}");
        let dst = sqlx::postgres::PgPoolOptions::new().max_connections(6).connect(&format!("{base}/{dst_db}")).await.unwrap();
        let res = import_postgres(&rep, &dst, &dump).await.unwrap();
        Some((src, dst, dump, res.errors))
    }

    /// Rows of `sql` as text, for comparing a source with its restored copy.
    async fn pg_rows(pool: &sqlx::PgPool, sql: &str) -> Vec<String> {
        sqlx::query_scalar::<_, String>(&format!("SELECT t::text FROM ({sql}) t")).fetch_all(pool).await
            .unwrap_or_else(|e| panic!("{sql}: {e}"))
    }

    /// Partitioned tables (range, list, hash, default and sub-partitions),
    /// inheritance, UNLOGGED, collations, comments, storage parameters and
    /// identity columns all come back as they were.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_tables_keep_their_definition() {
        let setup = r#"
            CREATE TABLE events (id int, at date NOT NULL, note text) PARTITION BY RANGE (at);
            CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
            CREATE TABLE events_rest PARTITION OF events DEFAULT PARTITION BY LIST (note);
            CREATE TABLE events_rest_a PARTITION OF events_rest FOR VALUES IN ('a');
            CREATE TABLE events_rest_other PARTITION OF events_rest DEFAULT;
            CREATE INDEX events_at ON events (at);
            INSERT INTO events VALUES (1,'2026-05-01','hello'), (2,'2026-06-01','world'), (3,'2020-01-01','a'), (4,'2019-01-01','zz');
            CREATE TABLE h (id int PRIMARY KEY) PARTITION BY HASH (id);
            CREATE TABLE h0 PARTITION OF h FOR VALUES WITH (MODULUS 2, REMAINDER 0);
            CREATE TABLE h1 PARTITION OF h FOR VALUES WITH (MODULUS 2, REMAINDER 1);
            INSERT INTO h SELECT generate_series(1, 100);
            CREATE TABLE parent_t (id int, name text);
            CREATE TABLE child_t (extra int) INHERITS (parent_t);
            INSERT INTO parent_t VALUES (1, 'p');
            INSERT INTO child_t VALUES (2, 'c', 9);
            CREATE UNLOGGED TABLE cache_t (k text PRIMARY KEY, email text COLLATE "C") WITH (fillfactor = 70);
            INSERT INTO cache_t VALUES ('a', 'B'), ('b', 'a');
            COMMENT ON TABLE cache_t IS 'it''s a cache';
            COMMENT ON COLUMN cache_t.email IS 'who';
            CREATE TABLE orders (id int GENERATED ALWAYS AS IDENTITY (START WITH 1000 INCREMENT BY 10) PRIMARY KEY, qty int);
            INSERT INTO orders (qty) VALUES (1), (2);
        "#;
        let Some((src, dst, dump, errors)) = pg_round_trip("tables", setup, ExportOptions::default(), None).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        for q in [
            "SELECT tableoid::regclass::text, * FROM events ORDER BY id",
            "SELECT count(*), sum(id) FROM h0",
            "SELECT tableoid::regclass::text, id, name FROM parent_t ORDER BY id",
            "SELECT * FROM child_t",
            "SELECT email FROM cache_t ORDER BY email",
            "SELECT relname, relkind, relpersistence, reloptions, pg_get_partkeydef(oid), pg_get_expr(relpartbound, oid), obj_description(oid, 'pg_class') FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY relname",
            "SELECT inhrelid::regclass::text, inhparent::regclass::text FROM pg_inherits WHERE inhrelid::regclass::text NOT LIKE '%idx' AND inhrelid::regclass::text NOT LIKE '%pkey' ORDER BY 1",
            "SELECT col_description('cache_t'::regclass, 2)",
            "SELECT attrelid::regclass::text, attname, attidentity, attcollation::regcollation::text FROM pg_attribute WHERE attrelid IN ('orders'::regclass, 'cache_t'::regclass) AND attnum > 0 ORDER BY 1, attnum",
            "SELECT seqstart, seqincrement FROM pg_sequence WHERE seqrelid = pg_get_serial_sequence('orders', 'id')::regclass",
            "SELECT * FROM orders ORDER BY id",
            "SELECT indexrelid::regclass::text FROM pg_index WHERE indrelid = 'events_2026'::regclass ORDER BY 1",
        ] {
            assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await, "{q}\n{dump}");
        }
        // Still GENERATED ALWAYS: an explicit id is refused, the next one continues the sequence.
        assert!(sqlx::query("INSERT INTO orders (id, qty) VALUES (5, 1)").execute(&dst).await.is_err());
        let next: i32 = sqlx::query_scalar("INSERT INTO orders (qty) VALUES (3) RETURNING id").fetch_one(&dst).await.unwrap();
        assert_eq!(next, 1020);

        // A single partition picked: its parent comes along, the rows stay put.
        let only: Vec<String> = vec!["events_2026".into()];
        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_postgres(&rep, &src, None, Some(&only), &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert!(dump.contains("PARTITION BY RANGE (at)") && dump.contains("PARTITION OF \"public\".\"events\""), "{dump}");
        src.close().await;
        dst.close().await;
    }

    /// Composites (nested), domains (over an enum, with CHECKs), ranges and
    /// types in another schema are created before the tables that use them.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_types_restore_before_their_tables() {
        let setup = r#"
            CREATE EXTENSION IF NOT EXISTS citext;
            CREATE SCHEMA other;
            CREATE TYPE name_type AS (first_name varchar, last_name varchar);
            CREATE TYPE street_type AS (street varchar, house_number varchar);
            CREATE TYPE city_type AS (city varchar, postal_code varchar);
            CREATE TYPE address_type AS (street street_type, city city_type, state varchar);
            CREATE DOMAIN email_type AS text CHECK (VALUE ~ '@');
            CREATE TYPE mood AS ENUM ('ok', 'sad');
            CREATE DOMAIN good_mood AS mood NOT NULL DEFAULT 'ok' CHECK (VALUE <> 'sad');
            CREATE TYPE other.tagged AS (tags email_type[], m good_mood, label citext);
            CREATE TYPE other.floatrange AS RANGE (subtype = float8, subtype_diff = float8mi);
            CREATE TABLE person (name name_type, address address_type, email email_type, telephone bigint, dateofbirth date,
                                 t other.tagged, r other.floatrange, m good_mood);
            INSERT INTO person VALUES (ROW('Prabesh','Dangi'), ROW(ROW('Mustergasse','42a'), ROW('Musterdorf','01234'), 'Saxony'),
                                       'p@example.com', 123, '2000-01-01', ROW(ARRAY['a@b','c@d']::email_type[], 'ok', 'Hi'), '[1.5,2.5)', 'ok');
        "#;
        let Some((src, dst, dump, errors)) = pg_round_trip("types", setup, ExportOptions::default(), None).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        assert!(!dump.contains("CREATE TYPE \"public\".\"citext\""), "an extension's type was dumped");
        for q in [
            "SELECT * FROM person",
            "SELECT n.nspname, t.typname, t.typtype, pg_get_expr(t.typdefaultbin, 0), t.typnotnull FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname IN ('public', 'other') AND t.typtype IN ('c','d','e','r') AND t.typname NOT LIKE '\\_%' AND t.typrelid = 0 OR t.typrelid IN (SELECT oid FROM pg_class WHERE relkind = 'c' AND relnamespace IN ('public'::regnamespace, 'other'::regnamespace)) ORDER BY 1, 2",
            "SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE contypid <> 0 ORDER BY 1",
            "SELECT attname, format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = 'person'::regclass AND attnum > 0 ORDER BY attnum",
        ] {
            assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await, "{q}\n{dump}");
        }
        assert!(sqlx::query("INSERT INTO person (email) VALUES ('nope')").execute(&dst).await.is_err(), "domain CHECK lost");
        src.close().await;
        dst.close().await;
    }

    /// Functions come before the tables whose defaults, generated columns and
    /// indexes call them; those using a table or view row type wait for it;
    /// aggregates come back and the views using them restore.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_functions_restore_before_their_users() {
        let setup = r#"
            SET check_function_bodies = false;
            CREATE FUNCTION next_code() RETURNS text LANGUAGE sql AS $$ SELECT 'C-' || (SELECT count(*) FROM orders) $$;
            CREATE FUNCTION twice(int) RETURNS int LANGUAGE sql IMMUTABLE AS $$ SELECT $1 * 2 $$;
            CREATE FUNCTION lower_trim(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT lower(trim($1)) $$;
            CREATE TABLE orders (id int PRIMARY KEY, code text DEFAULT next_code(), qty int,
                                 dbl int GENERATED ALWAYS AS (twice(qty)) STORED, name text);
            CREATE INDEX orders_name ON orders (lower_trim(name));
            CREATE FUNCTION big_orders() RETURNS SETOF orders LANGUAGE sql AS $$ SELECT * FROM orders WHERE qty > 1 $$;
            CREATE AGGREGATE textcat_all(text) (SFUNC = textcat, STYPE = text, INITCOND = '');
            CREATE AGGREGATE sum_twice(int) (SFUNC = int4pl, STYPE = int, COMBINEFUNC = int4pl, PARALLEL = SAFE,
                                             MSFUNC = int4pl, MINVFUNC = int4mi, MSTYPE = int);
            CREATE VIEW all_codes AS SELECT textcat_all(code) AS codes, sum_twice(qty) AS s FROM orders;
            CREATE FUNCTION codes_of() RETURNS SETOF all_codes LANGUAGE sql AS $$ SELECT * FROM all_codes $$;
            INSERT INTO orders (id, qty, name) VALUES (1, 1, ' A '), (2, 3, 'b');
        "#;
        let Some((src, dst, dump, errors)) = pg_round_trip("funcs", setup, ExportOptions::default(), None).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        for q in [
            "SELECT * FROM orders ORDER BY id",
            "SELECT * FROM all_codes",
            "SELECT * FROM big_orders()",
            "SELECT * FROM codes_of()",
            "SELECT indexdef FROM pg_indexes WHERE tablename = 'orders' ORDER BY 1",
            "SELECT p.proname, a.aggtransfn::regproc::text, a.aggcombinefn::regproc::text, a.aggmtransfn::regproc::text, a.aggminvtransfn::regproc::text, a.agginitval, p.proparallel FROM pg_aggregate a JOIN pg_proc p ON p.oid = a.aggfnoid WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1",
        ] {
            assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await, "{q}\n{dump}");
        }
        let code: String = sqlx::query_scalar("INSERT INTO orders (id, qty) VALUES (3, 1) RETURNING code").fetch_one(&dst).await.unwrap();
        assert_eq!(code, "C-2");
        src.close().await;
        dst.close().await;
    }

    /// CHECK, UNIQUE and exclusion constraints survive and are enforced.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_constraints_survive() {
        let setup = r#"
            CREATE EXTENSION IF NOT EXISTS btree_gist;
            CREATE TABLE orders (id int PRIMARY KEY, qty int CHECK (qty > 0), sku text CONSTRAINT sku_u UNIQUE,
                                 CONSTRAINT qty_small CHECK (qty < 1000), CONSTRAINT later CHECK (id > 0) NOT VALID);
            CREATE TABLE rooms (id int PRIMARY KEY, room int, during tsrange,
                                EXCLUDE USING gist (room WITH =, during WITH &&));
            CREATE TABLE lines (id int PRIMARY KEY, sku text REFERENCES orders (sku));
            CREATE TABLE parent_t (id int CHECK (id > 0));
            CREATE TABLE child_t () INHERITS (parent_t);
            CREATE TABLE ev (id int, at date, CONSTRAINT ev_u UNIQUE (id, at), CHECK (id > 0)) PARTITION BY RANGE (at);
            CREATE TABLE ev_1 PARTITION OF ev FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
            INSERT INTO orders VALUES (1, 5, 'a'), (2, 6, 'b');
            INSERT INTO rooms VALUES (1, 1, '[2026-01-01 10:00, 2026-01-01 11:00)');
            INSERT INTO lines VALUES (1, 'a');
            INSERT INTO ev VALUES (1, '2026-02-01');
        "#;
        let Some((src, dst, dump, errors)) = pg_round_trip("cons", setup, ExportOptions::default(), None).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        let q = "SELECT conrelid::regclass::text, conname, contype, convalidated, conislocal, coninhcount, pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2";
        assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await, "{dump}");
        let q = "SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2";
        assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await, "{dump}");
        assert!(sqlx::query("INSERT INTO orders VALUES (3, -5, 'c')").execute(&dst).await.is_err(), "CHECK lost");
        assert!(sqlx::query("INSERT INTO rooms VALUES (2, 1, '[2026-01-01 10:30, 2026-01-01 12:00)')").execute(&dst).await.is_err(), "EXCLUDE lost");
        assert!(sqlx::query("INSERT INTO child_t VALUES (-1)").execute(&dst).await.is_err(), "inherited CHECK lost");
        sqlx::query("INSERT INTO orders VALUES (3, 1, 'c') ON CONFLICT ON CONSTRAINT sku_u DO NOTHING").execute(&dst).await.unwrap();
        src.close().await;
        dst.close().await;
    }

    /// Views on views (created in reverse name order) and materialized views
    /// with their indexes restore, populated.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_views_restore_in_dependency_order() {
        let setup = r#"
            CREATE SCHEMA analytics;
            CREATE TABLE orders (id int PRIMARY KEY, qty int);
            INSERT INTO orders SELECT g, g % 5 FROM generate_series(1, 50) g;
            CREATE VIEW c_view AS SELECT * FROM orders WHERE qty > 1;
            CREATE VIEW b_view AS SELECT * FROM c_view WHERE qty > 2;
            CREATE VIEW a_view WITH (security_barrier) AS SELECT count(*) AS n FROM b_view;
            CREATE MATERIALIZED VIEW order_totals AS SELECT qty, count(*) AS n FROM b_view GROUP BY qty;
            CREATE UNIQUE INDEX order_totals_qty ON order_totals (qty);
            CREATE VIEW analytics.a_on_totals AS SELECT sum(n) AS total FROM order_totals;
            CREATE MATERIALIZED VIEW analytics.empty_mv AS SELECT 1 AS x WITH NO DATA;
        "#;
        let Some((src, dst, dump, errors)) = pg_round_trip("views", setup, ExportOptions::default(), None).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        for q in [
            "SELECT * FROM a_view",
            "SELECT * FROM order_totals ORDER BY qty",
            "SELECT * FROM analytics.a_on_totals",
            "SELECT relname, relkind, relispopulated, reloptions FROM pg_class WHERE relkind IN ('v', 'm') AND relnamespace IN ('public'::regnamespace, 'analytics'::regnamespace) ORDER BY 1",
            "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'order_totals'",
        ] {
            assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await, "{q}\n{dump}");
        }
        sqlx::query("REFRESH MATERIALIZED VIEW CONCURRENTLY order_totals").execute(&dst).await.unwrap();
        src.close().await;
        dst.close().await;
    }

    /// RLS stays on (and forced) with its policies; a policy for a role the
    /// target lacks is skipped with a warning instead of failing the restore.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_row_level_security_survives() {
        let setup = r#"
            DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stroke_bk_tenant') THEN CREATE ROLE stroke_bk_tenant; END IF;
                       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stroke_bk_reader') THEN CREATE ROLE stroke_bk_reader; END IF; END $$;
            CREATE TABLE orders (id int PRIMARY KEY, email text, qty int);
            INSERT INTO orders VALUES (1, 'a', 1), (2, 'b', 2);
            ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
            ALTER TABLE orders FORCE ROW LEVEL SECURITY;
            CREATE POLICY own_rows ON orders USING (email = current_user);
            CREATE POLICY no_big ON orders AS RESTRICTIVE FOR INSERT TO stroke_bk_tenant, stroke_bk_reader WITH CHECK (qty < 100);
            CREATE TABLE open_t (id int);
            ALTER TABLE open_t ENABLE ROW LEVEL SECURITY;
        "#;
        let Some((src, dst, dump, errors)) = pg_round_trip("rlsdef", setup, ExportOptions::default(), None).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        for q in [
            "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY 1",
            "SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies ORDER BY 1, 2",
        ] {
            assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await, "{q}\n{dump}");
        }
        // The rows went in before RLS was switched on (a superuser sees them all).
        assert_eq!(pg_rows(&dst, "SELECT * FROM orders ORDER BY id").await, pg_rows(&src, "SELECT * FROM orders ORDER BY id").await);

        // A missing role: the policy is skipped, the restore still succeeds.
        let dump2 = dump.replace("stroke_bk_tenant", "stroke_bk_no_such_role");
        let base = std::env::var("STROKE_TEST_PG_URL").unwrap();
        let admin = sqlx::PgPool::connect(&format!("{base}/postgres")).await.unwrap();
        sqlx::query("DROP DATABASE IF EXISTS stroke_bk_rlsdef_dst2 WITH (FORCE)").execute(&admin).await.unwrap();
        sqlx::query("CREATE DATABASE stroke_bk_rlsdef_dst2").execute(&admin).await.unwrap();
        let dst2 = sqlx::PgPool::connect(&format!("{base}/stroke_bk_rlsdef_dst2")).await.unwrap();
        let res = import_postgres(&Reporter::silent(), &dst2, &dump2).await.unwrap();
        assert!(res.errors.is_empty(), "{:?}", res.errors);
        let pols: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_policies").fetch_one(&dst2).await.unwrap();
        assert_eq!(pols, 1);
        dst2.close().await;
        sqlx::query("DROP DATABASE IF EXISTS stroke_bk_rlsdef_dst2 WITH (FORCE)").execute(&admin).await.ok();
        src.close().await;
        dst.close().await;
    }

    /// Backing up one table leaves out foreign keys to tables not in the file
    /// (with a warning) and the sequences of other tables, and serial
    /// sequences stay OWNED BY their column.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_table_filter_and_serial_sequences() {
        let setup = r#"
            CREATE SEQUENCE shared_seq START 500;
            CREATE SEQUENCE unused_seq;
            CREATE TABLE customers (id serial PRIMARY KEY, name text);
            CREATE TABLE invoices (id serial PRIMARY KEY, customer_id int REFERENCES customers(id), n int DEFAULT nextval('shared_seq'));
            INSERT INTO customers (name) VALUES ('a'), ('b');
            INSERT INTO invoices (customer_id) VALUES (1), (2), (2);
        "#;
        let only: Vec<String> = vec!["invoices".into()];
        let Some((src, dst, dump, errors)) = pg_round_trip("filter", setup, ExportOptions::default(), Some(&only)).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        assert!(dump.contains("foreign key invoices_customer_id_fkey references public.customers, which isn't in this backup"), "{dump}");
        assert!(!dump.contains("customers_id_seq") && !dump.contains("unused_seq"), "other tables' sequences were written:\n{dump}");
        let q = "SELECT * FROM invoices ORDER BY id";
        assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await);
        let seq: Option<String> = sqlx::query_scalar("SELECT pg_get_serial_sequence('invoices', 'id')").fetch_one(&dst).await.unwrap();
        assert_eq!(seq.as_deref(), Some("public.invoices_id_seq"));
        let next: i32 = sqlx::query_scalar("INSERT INTO invoices DEFAULT VALUES RETURNING id").fetch_one(&dst).await.unwrap();
        assert_eq!(next, 4);
        sqlx::query("DROP TABLE invoices").execute(&dst).await.unwrap();
        let left: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_class WHERE relname = 'invoices_id_seq'").fetch_one(&dst).await.unwrap();
        assert_eq!(left, 0, "the serial sequence outlived its table");

        // Whole database: every sequence, still owned.
        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_postgres(&rep, &src, None, None, &ExportOptions::default(), &mut out).await.unwrap();
        let full = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert!(full.contains("unused_seq") && full.contains("ALTER SEQUENCE \"public\".\"customers_id_seq\" OWNED BY \"public\".\"customers\".\"id\""), "{full}");
        src.close().await;
        dst.close().await;
    }

    /// A SQL-standard (BEGIN ATOMIC) function survives backup and restore, and
    /// a hand-written script with an E'' string and a multi-action rule
    /// restores statement by statement.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_restore_splits_bodies_and_strings_right() {
        let setup = r#"
            CREATE TABLE t (v text);
            CREATE FUNCTION add_atomic(a int, b int) RETURNS int LANGUAGE sql
            BEGIN ATOMIC SELECT 1; SELECT CASE WHEN a > 0 THEN a + b ELSE b END; END;
            CREATE VIEW sums AS SELECT add_atomic(1, 2) AS s;
        "#;
        let Some((src, dst, dump, errors)) = pg_round_trip("split", setup, ExportOptions::default(), None).await else { return };
        assert!(errors.is_empty(), "restore errors: {errors:?}\n{dump}");
        let q = "SELECT * FROM sums";
        assert_eq!(pg_rows(&dst, q).await, pg_rows(&src, q).await);

        let script = "CREATE TABLE log (n int);\n\
                      CREATE RULE r AS ON INSERT TO t DO ALSO (INSERT INTO log VALUES (1); INSERT INTO log VALUES (2));\n\
                      INSERT INTO t VALUES (E'it\\'s; fine');\n\
                      SELECT 42;";
        let res = import_postgres(&Reporter::silent(), &dst, script).await.unwrap();
        assert!(res.errors.is_empty(), "{:?}", res.errors);
        let v: String = sqlx::query_scalar("SELECT v FROM t").fetch_one(&dst).await.unwrap();
        assert_eq!(v, "it's; fine");
        // The restore loads with session_replication_role = replica, so the
        // rule fires only for inserts made afterwards.
        sqlx::query("INSERT INTO t VALUES ('x')").execute(&dst).await.unwrap();
        let n: i64 = sqlx::query_scalar("SELECT count(*) FROM log").fetch_one(&dst).await.unwrap();
        assert_eq!(n, 2);
        src.close().await;
        dst.close().await;
    }

    /// A role that row level security filters used to get a silently partial
    /// table. It now fails that table loudly; the owner still gets every row.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_postgres_rls_never_writes_a_partial_table() {
        let Ok(base) = std::env::var("STROKE_TEST_PG_URL") else { return };
        let admin = sqlx::PgPool::connect(&format!("{base}/postgres")).await.unwrap();
        sqlx::query("DROP DATABASE IF EXISTS stroke_bk_rls WITH (FORCE)").execute(&admin).await.unwrap();
        sqlx::query("CREATE DATABASE stroke_bk_rls").execute(&admin).await.unwrap();
        sqlx::raw_sql(
            "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stroke_bk_reader') THEN \
             CREATE ROLE stroke_bk_reader LOGIN PASSWORD 'reader'; END IF; END $$;",
        ).execute(&admin).await.unwrap();
        let owner = sqlx::postgres::PgPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_rls")).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE orders (id int PRIMARY KEY, email text);
             INSERT INTO orders VALUES (1, 'a@x.io'), (2, 'b@x.io');
             CREATE TABLE open_t (id int);
             INSERT INTO open_t VALUES (1);
             ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
             CREATE POLICY own_rows ON orders USING (email = current_user);
             GRANT USAGE ON SCHEMA public TO stroke_bk_reader;
             GRANT SELECT ON ALL TABLES IN SCHEMA public TO stroke_bk_reader;",
        ).execute(&owner).await.unwrap();

        let reader_url = format!("{base}/stroke_bk_rls").replacen("://", "://stroke_bk_reader:reader@", 1);
        let reader_url = match reader_url.split_once('@') {
            // Drop any user already in the base URL.
            Some((head, rest)) if rest.contains('@') => format!("{head}@{}", rest.rsplit_once('@').unwrap().1),
            _ => reader_url,
        };
        let reader = sqlx::postgres::PgPoolOptions::new().max_connections(4).connect(&reader_url).await.unwrap();
        let rep = Reporter::silent();
        let mut out = Out::memory();
        let stats = export_postgres(&rep, &reader, Some("public"), None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert_eq!(stats.failed, 1, "{dump}");
        assert!(dump.contains("-- ERROR exporting public.orders") && dump.contains("BYPASSRLS"), "{dump}");
        assert!(!dump.contains("COPY \"public\".\"orders\""), "a partial copy was written:\n{dump}");
        assert_eq!(stats.rows, 1);

        let mut out = Out::memory();
        let stats = export_postgres(&rep, &owner, Some("public"), None, &ExportOptions::default(), &mut out).await.unwrap();
        assert_eq!((stats.failed, stats.rows), (0, 3));

        reader.close().await;
        owner.close().await;
        sqlx::query("DROP DATABASE IF EXISTS stroke_bk_rls WITH (FORCE)").execute(&admin).await.ok();
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_mysql_dump_restores_with_its_foreign_keys() {
        let Ok(base) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let admin = sqlx::mysql::MySqlPoolOptions::new().max_connections(2).connect(&base).await.unwrap();
        for db in ["stroke_bk_src", "stroke_bk_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {db}")).execute(&admin).await.unwrap();
        }
        let src = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_src")).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE z_parent (id INT PRIMARY KEY, name TEXT, price DECIMAL(10,2), at DATETIME(6), t TIME);
             CREATE TABLE a_child (id INT AUTO_INCREMENT PRIMARY KEY, parent_id INT NOT NULL, raw BLOB, doc JSON,
                                   CONSTRAINT fk_child FOREIGN KEY (parent_id) REFERENCES z_parent(id));
             INSERT INTO z_parent VALUES (1, 'it''s; \\\\ \\n é', 9.99, '2024-01-02 03:04:05.123456', '-838:59:59'),
                                         (2, NULL, 0.01, NULL, '25:00:00');
             INSERT INTO a_child (parent_id, raw, doc) VALUES (1, UNHEX('00FF10'), JSON_OBJECT('a', 'q\"s')), (2, '', NULL);",
        ).execute(&src).await.unwrap();

        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_mysql(&rep, &src, Some("stroke_bk_src"), None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap()
            .replace("USE `stroke_bk_src`;", "USE `stroke_bk_dst`;");

        let dst = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_dst")).await.unwrap();
        let res = import_mysql(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "restore errors: {:?}", res.errors);

        let fks: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'stroke_bk_dst'",
        ).fetch_one(&dst).await.unwrap();
        assert_eq!(fks, 1, "foreign key missing after restore");
        let row = sqlx::raw_sql(
            "SELECT CONCAT_WS('|', name, price, at, t, HEX((SELECT raw FROM a_child WHERE id = 1)), (SELECT doc FROM a_child WHERE id = 1)) FROM z_parent WHERE id = 1",
        ).fetch_one(&dst).await.unwrap();
        let got = super::super::mysql::my_text(&row, 0).unwrap();
        let row = sqlx::raw_sql(
            "SELECT CONCAT_WS('|', name, price, at, t, HEX((SELECT raw FROM a_child WHERE id = 1)), (SELECT doc FROM a_child WHERE id = 1)) FROM z_parent WHERE id = 1",
        ).fetch_one(&src).await.unwrap();
        let want = super::super::mysql::my_text(&row, 0).unwrap();
        assert_eq!(got, want);

        src.close().await;
        dst.close().await;
        for db in ["stroke_bk_src", "stroke_bk_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.ok();
        }
    }

    /// Restoring over an older, narrower table used to keep that table and push
    /// every row through INSERT IGNORE: strings cut, dates zeroed, numbers
    /// clamped, duplicates dropped, and the restore still reported success.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_mysql_restore_never_truncates_rows() {
        let Ok(base) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let admin = sqlx::mysql::MySqlPoolOptions::new().max_connections(2).connect(&base).await.unwrap();
        for db in ["stroke_bk_trunc_src", "stroke_bk_trunc_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {db}")).execute(&admin).await.unwrap();
        }
        let src = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_trunc_src")).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE t (id INT PRIMARY KEY, code VARCHAR(10), d DATE, n INT);
             INSERT INTO t VALUES (0, 'ABCDEF', '2026-02-27', 999), (1, 'dup', '2026-01-01', 1);",
        ).execute(&src).await.unwrap();
        let dst = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_trunc_dst")).await.unwrap();
        let narrow = "DROP TABLE IF EXISTS t; CREATE TABLE t (id INT PRIMARY KEY, code VARCHAR(3), d DATE, n TINYINT); INSERT INTO t VALUES (1, 'old', NULL, 1);";

        let rep = Reporter::silent();
        let dump_with = |opts: ExportOptions| {
            let (rep, src) = (&rep, &src);
            async move {
                let mut out = Out::memory();
                export_mysql(rep, src, Some("stroke_bk_trunc_src"), None, &opts, &mut out).await.unwrap();
                String::from_utf8(out.finish().unwrap().0).unwrap()
                    .replace("USE `stroke_bk_trunc_src`;", "USE `stroke_bk_trunc_dst`;")
            }
        };

        // Default: the stale table is replaced, every row comes back as it was.
        let dump = dump_with(ExportOptions::default()).await;
        assert!(!dump.contains("INSERT IGNORE"), "{dump}");
        sqlx::raw_sql(narrow).execute(&dst).await.unwrap();
        let res = import_mysql(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "restore errors: {:?}", res.errors);
        let rows: Vec<(i32, String, String, i32)> = sqlx::query_as(
            "SELECT id, code, CAST(d AS CHAR), n FROM t ORDER BY id",
        ).fetch_all(&dst).await.unwrap();
        assert_eq!(rows, vec![(0, "ABCDEF".into(), "2026-02-27".into(), 999), (1, "dup".into(), "2026-01-01".into(), 1)]);

        // Keeping existing tables: the rows that don't fit fail loudly.
        let dump = dump_with(ExportOptions { drop_existing: false, ..ExportOptions::default() }).await;
        assert!(!dump.contains("DROP TABLE"), "{dump}");
        sqlx::raw_sql(narrow).execute(&dst).await.unwrap();
        let res = import_mysql(&rep, &dst, &dump).await.unwrap();
        assert!(!res.errors.is_empty(), "a truncating restore reported success");
        let old: String = sqlx::query_scalar("SELECT code FROM t WHERE id = 1").fetch_one(&dst).await.unwrap();
        assert_eq!(old, "old", "an existing row was overwritten");
        let cut: i64 = sqlx::query_scalar("SELECT count(*) FROM t WHERE code = 'ABC'").fetch_one(&dst).await.unwrap();
        assert_eq!(cut, 0, "a value was truncated");

        src.close().await;
        dst.close().await;
        for db in ["stroke_bk_trunc_src", "stroke_bk_trunc_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.ok();
        }
    }

    /// Generated columns stay out of the INSERTs (MySQL 8 rejects a value for
    /// them, losing the whole batch) and INVISIBLE columns stay in.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_mysql_generated_and_invisible_columns_restore() {
        let Ok(base) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let admin = sqlx::mysql::MySqlPoolOptions::new().max_connections(2).connect(&base).await.unwrap();
        for db in ["stroke_bk_gen_src", "stroke_bk_gen_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {db}")).execute(&admin).await.unwrap();
        }
        let src = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_gen_src")).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE g (id int PRIMARY KEY, price int, qty int,
                             total int GENERATED ALWAYS AS (price*qty) STORED,
                             half int AS (price DIV 2) VIRTUAL,
                             secret int INVISIBLE);
             INSERT INTO g (id, price, qty, secret) VALUES (1, 10, 3, 42), (2, 7, 1, 43);",
        ).execute(&src).await.unwrap();
        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_mysql(&rep, &src, Some("stroke_bk_gen_src"), None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap()
            .replace("USE `stroke_bk_gen_src`;", "USE `stroke_bk_gen_dst`;");
        let dst = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_gen_dst")).await.unwrap();
        let res = import_mysql(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "restore errors: {:?}\n{dump}", res.errors);
        let q = "SELECT CONCAT_WS('|', id, price, qty, total, half, secret) FROM g ORDER BY id";
        let got: Vec<String> = sqlx::query_scalar(q).fetch_all(&dst).await.unwrap();
        let want: Vec<String> = sqlx::query_scalar(q).fetch_all(&src).await.unwrap();
        assert_eq!(got, want);
        assert_eq!(got[0], "1|10|3|30|5|42");
        src.close().await;
        dst.close().await;
        for db in ["stroke_bk_gen_src", "stroke_bk_gen_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.ok();
        }
    }

    /// TIMESTAMPs keep their instant when the backup and the restore run in
    /// different session time zones; the pool's own zone is left as it was.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_mysql_timestamps_keep_their_instant() {
        let Ok(base) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let admin = sqlx::mysql::MySqlPoolOptions::new().max_connections(2).connect(&base).await.unwrap();
        for db in ["stroke_bk_tz_src", "stroke_bk_tz_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.unwrap();
            sqlx::query(&format!("CREATE DATABASE {db}")).execute(&admin).await.unwrap();
        }
        let zoned = |db: &'static str, tz: &'static str| {
            let url = format!("{base}/{db}");
            async move {
                sqlx::mysql::MySqlPoolOptions::new().max_connections(2)
                    .after_connect(move |c, _| Box::pin(async move { sqlx::query(&format!("SET time_zone = '{tz}'")).execute(c).await?; Ok(()) }))
                    .connect(&url).await.unwrap()
            }
        };
        let src = zoned("stroke_bk_tz_src", "+05:30").await;
        sqlx::raw_sql("CREATE TABLE t (id int PRIMARY KEY, at TIMESTAMP NULL DEFAULT '2026-01-01 00:00:00', d DATETIME);
                       INSERT INTO t (id, at, d) VALUES (1, '2026-06-01 17:30:00', '2026-06-01 12:00:00');")
            .execute(&src).await.unwrap();
        let rep = Reporter::silent();
        let mut out = Out::memory();
        export_mysql(&rep, &src, Some("stroke_bk_tz_src"), None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap().replace("USE `stroke_bk_tz_src`;", "USE `stroke_bk_tz_dst`;");
        let dst = zoned("stroke_bk_tz_dst", "-08:00").await;
        let res = import_mysql(&rep, &dst, &dump).await.unwrap();
        assert!(res.errors.is_empty(), "{:?}", res.errors);
        let q = "SELECT CAST(CONCAT_WS('|', UNIX_TIMESTAMP(at), d) AS CHAR) FROM t";
        let got: String = sqlx::query_scalar(q).fetch_one(&dst).await.unwrap();
        let want: String = sqlx::query_scalar(q).fetch_one(&src).await.unwrap();
        assert_eq!(got, want, "{dump}");
        assert_eq!(want, "1780315200|2026-06-01 12:00:00");
        let tz: String = sqlx::query_scalar("SELECT @@session.time_zone").fetch_one(&src).await.unwrap();
        assert_eq!(tz, "+05:30", "the backup left its zone on a pooled connection");
        src.close().await;
        dst.close().await;
        for db in ["stroke_bk_tz_src", "stroke_bk_tz_dst"] {
            sqlx::query(&format!("DROP DATABASE IF EXISTS {db}")).execute(&admin).await.ok();
        }
    }

    /// A backup with CREATE DATABASE restores onto a server without that
    /// database; views on views come back in order, and views, a function
    /// and a trigger restore as a user without SUPER (definers stripped).
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn live_mysql_restores_onto_a_fresh_server_as_a_plain_user() {
        let Ok(base) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let admin = sqlx::mysql::MySqlPoolOptions::new().max_connections(2).connect(&base).await.unwrap();
        sqlx::query("DROP DATABASE IF EXISTS stroke_bk_fresh").execute(&admin).await.unwrap();
        sqlx::query("CREATE DATABASE stroke_bk_fresh CHARACTER SET latin1 COLLATE latin1_swedish_ci").execute(&admin).await.unwrap();
        let src = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/stroke_bk_fresh")).await.unwrap();
        sqlx::raw_sql(
            "CREATE TABLE t (id int PRIMARY KEY, n int);
             INSERT INTO t VALUES (1, 5), (2, 7);
             CREATE VIEW v_b AS SELECT * FROM t WHERE n > 1;
             CREATE VIEW v_a AS SELECT count(*) AS c FROM v_b;
             CREATE TABLE log (id int);
             CREATE FUNCTION twice(x int) RETURNS int DETERMINISTIC RETURN x * 2;
             CREATE TRIGGER t_log AFTER INSERT ON t FOR EACH ROW INSERT INTO log VALUES (NEW.id);",
        ).execute(&src).await.unwrap();
        let rep = Reporter::silent();
        let mut out = Out::memory();
        let opts = ExportOptions { create_database: Some(true), ..ExportOptions::default() };
        export_mysql(&rep, &src, Some("stroke_bk_fresh"), None, &opts, &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert!(dump.contains("CREATE DATABASE IF NOT EXISTS `stroke_bk_fresh` DEFAULT CHARACTER SET latin1 COLLATE latin1_swedish_ci;"), "{dump}");
        assert!(!dump.contains("DEFINER=`"), "{dump}");
        assert!(dump.find("VIEW `v_b`").zip(dump.find("VIEW `v_a`")).is_some_and(|(b, a)| b < a), "{dump}");
        src.close().await;
        sqlx::query("DROP DATABASE stroke_bk_fresh").execute(&admin).await.unwrap();

        // A plain user: every right on that database, no SUPER / SET_USER_ID.
        sqlx::raw_sql(
            "DROP USER IF EXISTS 'stroke_bk_app'@'%'; DROP USER IF EXISTS 'stroke_bk_app'@'localhost';
             CREATE USER 'stroke_bk_app'@'%' IDENTIFIED BY 'app'; CREATE USER 'stroke_bk_app'@'localhost' IDENTIFIED BY 'app';
             GRANT ALL ON stroke_bk_fresh.* TO 'stroke_bk_app'@'%'; GRANT ALL ON stroke_bk_fresh.* TO 'stroke_bk_app'@'localhost';",
        ).execute(&admin).await.unwrap();
        // With binary logging on, only SUPER may create routines and triggers
        // unless the server trusts function creators; that is server policy,
        // not something a dump can change (mysqldump output fails the same way).
        let trust: i64 = sqlx::query_scalar("SELECT @@global.log_bin_trust_function_creators").fetch_one(&admin).await.unwrap();
        sqlx::query("SET GLOBAL log_bin_trust_function_creators = 1").execute(&admin).await.unwrap();
        let host = base.split_once('@').map(|(_, h)| h.to_string()).unwrap_or_default();
        let app = sqlx::mysql::MySqlPoolOptions::new().max_connections(2).connect(&format!("mysql://stroke_bk_app:app@{host}")).await.unwrap();
        let res = import_mysql(&rep, &app, &dump).await.unwrap();
        sqlx::query(&format!("SET GLOBAL log_bin_trust_function_creators = {trust}")).execute(&admin).await.unwrap();
        assert!(res.errors.is_empty(), "restore errors: {:?}\n{dump}", res.errors);
        let c: i64 = sqlx::query_scalar("SELECT c FROM stroke_bk_fresh.v_a").fetch_one(&app).await.unwrap();
        assert_eq!(c, 2);
        let two: i64 = sqlx::query_scalar("SELECT stroke_bk_fresh.twice(21)").fetch_one(&app).await.unwrap();
        assert_eq!(two, 42);
        sqlx::query("INSERT INTO stroke_bk_fresh.t VALUES (3, 1)").execute(&app).await.unwrap();
        let logged: i64 = sqlx::query_scalar("SELECT count(*) FROM stroke_bk_fresh.log").fetch_one(&app).await.unwrap();
        assert_eq!(logged, 1);
        app.close().await;
        sqlx::raw_sql("DROP DATABASE IF EXISTS stroke_bk_fresh; DROP USER IF EXISTS 'stroke_bk_app'@'%'; DROP USER IF EXISTS 'stroke_bk_app'@'localhost';")
            .execute(&admin).await.ok();
    }

    /// The app's MySQL pool runs with ANSI_QUOTES (connection.rs), which made
    /// SHOW CREATE write double quotes into the dump, and the mysql client then
    /// rejected CREATE TABLE "t". The dump's DDL must use backticks regardless.
    #[tokio::test(flavor = "multi_thread")]
    async fn live_mysql_dump_ddl_uses_backticks_under_ansi_quotes() {
        let Ok(base) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        // The other live tests take a server URL; this one also accepts a database URL.
        let trimmed = base.trim_end_matches('/');
        let base = if trimmed.matches('/').count() > 2 { trimmed.rsplit_once('/').map(|(b, _)| b.to_string()).unwrap_or(base) } else { trimmed.to_string() };
        let admin = sqlx::mysql::MySqlPoolOptions::new().max_connections(1).connect(&base).await.unwrap();
        sqlx::query("DROP DATABASE IF EXISTS stroke_bk_ansi").execute(&admin).await.unwrap();
        sqlx::query("CREATE DATABASE stroke_bk_ansi").execute(&admin).await.unwrap();
        let pool = sqlx::mysql::MySqlPoolOptions::new()
            .max_connections(3)
            .after_connect(|conn, _| Box::pin(async move {
                sqlx::query("SET sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES')").execute(&mut *conn).await?;
                Ok(())
            }))
            .connect(&format!("{base}/stroke_bk_ansi")).await.unwrap();
        sqlx::raw_sql("CREATE TABLE t_ansi (id INT PRIMARY KEY, note VARCHAR(20)); CREATE VIEW v_ansi AS SELECT id FROM t_ansi;")
            .execute(&pool).await.unwrap();
        let mut out = Out::memory();
        export_mysql(&Reporter::silent(), &pool, Some("stroke_bk_ansi"), None, &ExportOptions::default(), &mut out).await.unwrap();
        let dump = String::from_utf8(out.finish().unwrap().0).unwrap();
        assert!(dump.contains("CREATE TABLE `t_ansi`"), "{dump}");
        assert!(!dump.contains("\"t_ansi\"") && !dump.contains("\"note\""), "double quotes in the dump:\n{dump}");
        // The pool itself kept ANSI_QUOTES: the changed mode stayed on the detached connection.
        let mode: String = sqlx::query_scalar("SELECT @@SESSION.sql_mode").fetch_one(&pool).await.unwrap();
        assert!(mode.contains("ANSI_QUOTES"), "{mode}");
        pool.close().await;
        sqlx::query("DROP DATABASE IF EXISTS stroke_bk_ansi").execute(&admin).await.ok();
    }

    // ── Benchmark (ignored) ───────────────────────────────────────────────────
    //
    //   STROKE_BENCH_DIR=<dir with bench.db, dumps land here>
    //   STROKE_TEST_PG_URL=… (a `bench` database to dump; `bench_restore` is recreated)
    //   STROKE_TEST_MYSQL_URL=… (same)
    //   cargo test --release --lib backup::tests::bench_ -- --ignored --nocapture --test-threads=1

    fn bench_dir() -> Option<PathBuf> { std::env::var("STROKE_BENCH_DIR").ok().map(PathBuf::from) }

    async fn export_to_file<F, Fut>(path: &Path, f: F) -> (Stats, u64, Duration)
    where
        F: FnOnce(Out) -> Fut,
        Fut: std::future::Future<Output = (Out, Result<Stats, String>)>,
    {
        let t = Instant::now();
        let (out, stats) = f(Out::file(path).unwrap()).await;
        let (_, bytes) = out.finish().unwrap();
        (stats.unwrap(), bytes, t.elapsed())
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn bench_postgres() {
        let (Some(dir), Ok(base)) = (bench_dir(), std::env::var("STROKE_TEST_PG_URL")) else { return };
        let pool = sqlx::postgres::PgPoolOptions::new().max_connections(10).connect(&format!("{base}/bench")).await.unwrap();
        let rep = Reporter::silent();
        let file = dir.join("bench_pg.sql");
        let (stats, bytes, ex) = export_to_file(&file, |mut out| async {
            let r = export_postgres(&rep, &pool, Some("public"), None, &ExportOptions::default(), &mut out).await;
            (out, r)
        }).await;
        let admin = sqlx::PgPool::connect(&format!("{base}/postgres")).await.unwrap();
        sqlx::query("DROP DATABASE IF EXISTS bench_restore WITH (FORCE)").execute(&admin).await.unwrap();
        sqlx::query("CREATE DATABASE bench_restore").execute(&admin).await.unwrap();
        let rp = sqlx::postgres::PgPoolOptions::new().max_connections(10).connect(&format!("{base}/bench_restore")).await.unwrap();
        let t = Instant::now();
        let script = tokio::fs::read_to_string(&file).await.unwrap();
        let ir = import_postgres(&rep, &rp, &script).await.unwrap();
        let im = t.elapsed();
        let fks: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_constraint WHERE contype = 'f'").fetch_one(&rp).await.unwrap();
        eprintln!("NEW PG export {ex:?} ({} rows, {bytes} bytes) restore {im:?} ok={} err={} fks={fks} errs={:?}",
            stats.rows, ir.statements_ok, ir.statements_err, ir.errors.iter().take(3).collect::<Vec<_>>());
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn bench_mysql() {
        let (Some(dir), Ok(base)) = (bench_dir(), std::env::var("STROKE_TEST_MYSQL_URL")) else { return };
        let pool = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/bench")).await.unwrap();
        let rep = Reporter::silent();
        let file = dir.join("bench_mysql.sql");
        let (stats, bytes, ex) = export_to_file(&file, |mut out| async {
            let r = export_mysql(&rep, &pool, Some("bench"), None, &ExportOptions::default(), &mut out).await;
            (out, r)
        }).await;
        sqlx::query("DROP DATABASE IF EXISTS bench_restore").execute(&pool).await.unwrap();
        sqlx::query("CREATE DATABASE bench_restore").execute(&pool).await.unwrap();
        let rp = sqlx::mysql::MySqlPoolOptions::new().max_connections(4).connect(&format!("{base}/bench_restore")).await.unwrap();
        let t = Instant::now();
        let script = tokio::fs::read_to_string(&file).await.unwrap().replace("USE `bench`;", "USE `bench_restore`;");
        let ir = import_mysql(&rep, &rp, &script).await.unwrap();
        let im = t.elapsed();
        let fks: i64 = sqlx::query_scalar("SELECT count(*) FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = 'bench_restore'").fetch_one(&rp).await.unwrap();
        eprintln!("NEW MYSQL export {ex:?} ({} rows, {bytes} bytes) restore {im:?} ok={} err={} fks={fks} errs={:?}",
            stats.rows, ir.statements_ok, ir.statements_err, ir.errors.iter().take(3).collect::<Vec<_>>());
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn bench_sqlite() {
        let Some(dir) = bench_dir() else { return };
        let pool = sqlite_pool(&dir.join("bench.db")).await;
        let rep = Reporter::silent();
        let file = dir.join("bench_sqlite.sql");
        let (stats, bytes, ex) = export_to_file(&file, |mut out| async {
            let r = export_sqlite(&rep, &pool, None, &ExportOptions::default(), &mut out).await;
            (out, r)
        }).await;
        let dst = dir.join("restore_new.db");
        let _ = std::fs::remove_file(&dst);
        let rp = sqlite_pool(&dst).await;
        let t = Instant::now();
        let script = tokio::fs::read_to_string(&file).await.unwrap();
        let ir = import_sqlite(&rep, &rp, &script).await.unwrap();
        let im = t.elapsed();
        let fks: i64 = sqlx::query_scalar("SELECT count(*) FROM sqlite_master m, pragma_foreign_key_list(m.name) WHERE m.type = 'table'").fetch_one(&rp).await.unwrap();
        eprintln!("NEW SQLITE export {ex:?} ({} rows, {bytes} bytes) restore {im:?} ok={} err={} fks={fks} errs={:?}",
            stats.rows, ir.statements_ok, ir.statements_err, ir.errors.iter().take(3).collect::<Vec<_>>());
    }
}
