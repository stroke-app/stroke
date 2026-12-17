use crate::db::connection::Db;
use std::sync::OnceLock;
use tauri::Emitter;

// ── Shared HTTP client for AI requests ────────────────────────────────────────
// One client for the whole process lifetime. reqwest maintains an internal
// connection pool, so subsequent requests to the same host reuse the TLS
// session and avoid the ~300-700 ms handshake on every call.
/// The AI client and the proxy-settings generation it was built for: a change
/// in Settings > Network rebuilds it on the next request.
static AI_CLIENT: std::sync::Mutex<Option<(u64, reqwest::Client)>> = std::sync::Mutex::new(None);

fn ai_http_client() -> reqwest::Client {
    let generation = crate::proxy::generation();
    let mut guard = AI_CLIENT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((g, c)) = guard.as_ref() {
        if *g == generation {
            return c.clone();
        }
    }
    let client = crate::proxy::http_builder(crate::proxy::Kind::Ai)
        .tcp_keepalive(std::time::Duration::from_secs(60))
        .pool_max_idle_per_host(4)
        .pool_idle_timeout(std::time::Duration::from_secs(90))
        .build()
        .expect("failed to build AI HTTP client");
    *guard = Some((generation, client.clone()));
    client
}

// ── Streaming cancellation ────────────────────────────────────────────────────
// In-flight streaming requests, keyed by request_id. Stop in the UI fires
// `ai_fetch_cancel`, which breaks the drain loop below; dropping the byte
// stream closes the connection, so a local model server (Ollama, LM Studio)
// stops generating instead of finishing the whole completion into the void.
static AI_CANCELS: OnceLock<
    std::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>,
> = OnceLock::new();

fn ai_cancel_senders(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<()>>>
{
    AI_CANCELS.get_or_init(Default::default)
}

/// Cancel an in-flight streaming `ai_fetch`. Fires the request's oneshot, which
/// interrupts the drain loop even while it is parked awaiting the next chunk.
#[tauri::command]
pub fn ai_fetch_cancel(request_id: String) {
    let sender = ai_cancel_senders()
        .lock()
        .ok()
        .and_then(|mut map| map.remove(&request_id));
    if let Some(tx) = sender {
        tx.send(()).ok();
    }
}

/// Proxy an OpenAI-compatible chat completions request through the Rust backend,
/// bypassing WebView CORS restrictions for local AI models (Ollama, LM Studio, etc.).
///
/// For streaming requests, response chunks are emitted as Tauri events:
///   `ai-stream-{request_id}`       - text chunk payload
///   `ai-stream-done-{request_id}`  - stream finished
///   `ai-stream-error-{request_id}` - error message payload
#[tauri::command]
pub async fn ai_fetch(
    app: tauri::AppHandle,
    url: String,
    api_key: Option<String>,
    body: serde_json::Value,
    stream: bool,
    request_id: String,
    extra_headers: Option<std::collections::HashMap<String, String>>,
) -> Result<Option<serde_json::Value>, String> {
    let client = ai_http_client();
    let mut builder = client
        .post(&url)
        .header("Content-Type", "application/json");

    if let Some(key) = &api_key {
        if !key.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {}", key));
        }
    }

    if let Some(headers) = extra_headers {
        for (k, v) in headers {
            builder = builder.header(k, v);
        }
    }

    let response = builder.json(&body).send().await.map_err(|e| e.to_string())?;

    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        let detail: String = text.chars().take(400).collect();
        return Err(format!("AI API {}: {}", status, detail));
    }

    if stream {
        use futures::StreamExt;
        let (cancel_tx, mut cancel_rx) = tokio::sync::oneshot::channel::<()>();
        if let Ok(mut map) = ai_cancel_senders().lock() {
            map.insert(request_id.clone(), cancel_tx);
        }
        let mut byte_stream = response.bytes_stream();
        loop {
            let chunk = tokio::select! {
                _ = &mut cancel_rx => break,
                chunk = byte_stream.next() => chunk,
            };
            let Some(chunk) = chunk else {
                app.emit(&format!("ai-stream-done-{}", request_id), true).ok();
                break;
            };
            match chunk {
                Ok(bytes) => {
                    let text = String::from_utf8_lossy(&bytes).into_owned();
                    app.emit(&format!("ai-stream-{}", request_id), text).ok();
                }
                Err(e) => {
                    app.emit(&format!("ai-stream-error-{}", request_id), e.to_string()).ok();
                    break;
                }
            }
        }
        if let Ok(mut map) = ai_cancel_senders().lock() {
            map.remove(&request_id);
        }
        Ok(None)
    } else {
        let json: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
        Ok(Some(json))
    }
}

/// Stable device identifier, used to key the free AI tier's per-device quota.
///
/// Reuses the same value the licensing/trial flow already sends, so the free tier
/// needs no second identity and no signup. It is NOT a secret and NOT a
/// credential: it identifies a device to our gateway for rate limiting, nothing
/// more, and the gateway must never let it authorise anything else.
#[tauri::command(async)]
pub fn ai_device_id() -> String {
    crate::license::device_id()
}

/// The models ollama.com currently offers, name and size.
///
/// Fetched here rather than from the webview because ollama.com sends no
/// `Access-Control-Allow-Origin`, so a browser fetch fails outright - and the
/// packaged app's origin differs per platform (`tauri://localhost` on macOS,
/// `http://tauri.localhost` on Windows and Linux), which would make a CORS
/// dependency fail differently on each. Going through Rust removes the question
/// on every OS, the same reason `ai_list_models` exists.
#[tauri::command]
pub async fn ollama_registry() -> Result<serde_json::Value, String> {
    let response = ai_http_client()
        .get("https://ollama.com/api/tags")
        .timeout(std::time::Duration::from_secs(8))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "Timed out reaching ollama.com".to_string()
            } else {
                format!("Could not reach ollama.com: {e}")
            }
        })?;

    if !response.status().is_success() {
        return Err(format!("ollama.com returned {}", response.status().as_u16()));
    }
    response.json().await.map_err(|e| e.to_string())
}

/// The models a server actually has, so the picker never guesses a tag -
/// a hardcoded preset like `llama3.1` fails against an install that has
/// `llama3.1:8b`. Goes through Rust for the same reason `ai_fetch` does: the
/// WebView can't reach localhost cross-origin.
#[tauri::command]
pub async fn ai_list_models(url: String, api_key: Option<String>) -> Result<Vec<String>, String> {
    let mut builder = ai_http_client()
        .get(&url)
        .timeout(std::time::Duration::from_secs(8));

    if let Some(key) = &api_key {
        if !key.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {}", key));
        }
    }

    let response = builder.send().await.map_err(|e| {
        // reqwest's chained source text is unreadable in a dialog; the two cases a
        // user can act on are "nothing is listening" and "it timed out".
        if e.is_connect() {
            format!("Could not reach {url} - is the server running?")
        } else if e.is_timeout() {
            format!("Timed out reaching {url}")
        } else {
            e.to_string()
        }
    })?;

    if !response.status().is_success() {
        let status = response.status().as_u16();
        let text = response.text().await.unwrap_or_default();
        let detail: String = text.chars().take(200).collect();
        return Err(format!("AI API {}: {}", status, detail));
    }

    let json: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
    Ok(json
        .get("data")
        .and_then(|d| d.as_array())
        .map(|models| {
            models
                .iter()
                .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default())
}

/// Write text content to a path chosen by the user via a native save dialog.
/// Uses async I/O so large export files don't block the Tokio executor thread.
#[tauri::command]
pub async fn save_file(path: String, content: String) -> Result<(), String> {
    tokio::fs::write(&path, content).await.map_err(|e| e.to_string())
}

/// Write binary content to a path chosen by the user via a native save dialog.
/// The webview's `<a download>` is a no-op inside WKWebView, so exports that
/// produce bytes (PNG diagrams) come through here instead.
///
/// Payload is base64 rather than `Vec<u8>`: the IPC bridge has no binary channel,
/// so raw bytes would cross it as a JSON array - one number per byte, roughly 4x
/// the payload for a multi-megabyte image.
#[tauri::command]
pub async fn save_file_bytes(path: String, base64: String) -> Result<(), String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.as_bytes())
        .map_err(|e| format!("Malformed export payload: {e}"))?;
    tokio::fs::write(&path, bytes).await.map_err(|e| e.to_string())
}

/// Search the web on the agent's behalf. Gated in the UI by the AI web-access
/// setting; the command itself is unconditional so the MCP server can use it too.
#[tauri::command]
pub async fn ai_web_search(
    query: String,
    limit: Option<usize>,
) -> Result<Vec<crate::web_search::SearchHit>, String> {
    crate::web_search::search(query, limit.unwrap_or(5)).await
}

/// Fetch one page and return its readable text, for following up a search hit.
#[tauri::command]
pub async fn ai_fetch_page(url: String) -> Result<String, String> {
    crate::web_search::fetch_page(url).await
}

/// Read a text file from disk - used by the notebook open flow.
#[tauri::command]
pub async fn read_file(path: String) -> Result<String, String> {
    tokio::fs::read_to_string(&path).await.map_err(|e| e.to_string())
}

/// Open another Stroke window.
///
/// Windows share this process, and with it the active connection: the backend
/// holds one pool, not one per window. That is the point - the second window is
/// another view of the same session (a table on one screen, the SQL editor on
/// the other), not a second client - but it does mean switching connection in
/// either window switches it for both.
///
/// The chrome is built to match the main window exactly: frameless everywhere,
/// macOS keeping its native traffic lights, and the dark base colour painted
/// before the first frame so no white flash escapes while the frontend boots.
///
/// Async on purpose. A synchronous command runs on the main thread, and
/// building a WebView2 window there deadlocks on Windows (tauri-apps/wry#583):
/// the window never appeared, and every other window froze with it, so the
/// app could not even be closed.
/// A dashboard on its own: a window with nothing but that dashboard's cards,
/// for a second screen. One window per dashboard; asking again focuses it.
/// It runs its queries on the connection the app has open, like any window.
#[tauri::command]
pub async fn open_dashboard_window(app: tauri::AppHandle, dashboard_id: String, connection_id: String, title: String) -> Result<(), String> {
    let safe = |s: &str| s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if dashboard_id.is_empty() || !safe(&dashboard_id) || !safe(&connection_id) {
        return Err("That isn't a dashboard".into());
    }
    let label = format!("main-dashboard-{}", dashboard_id.chars().filter(|c| c.is_ascii_alphanumeric()).take(40).collect::<String>());
    if let Some(w) = app.webview_windows().get(label.as_str()) {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    let url = format!("/?view=dashboard&dash={dashboard_id}&conn={connection_id}");
    let mut builder = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App(url.into()))
        .title(if title.trim().is_empty() { "Dashboard".to_string() } else { title })
        .inner_size(1440.0, 900.0)
        .min_inner_size(640.0, 420.0)
        .resizable(true)
        .visible(false)
        .background_color(tauri::window::Color(8, 8, 8, 255))
        .devtools(cfg!(debug_assertions))
        .zoom_hotkeys_enabled(false)
        .on_navigation(crate::navigation_allowed);
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(crate::mac_chrome::traffic_light_position());
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).shadow(true);
    }
    let window = builder.build().map_err(|e| e.to_string())?;
    let surface = crate::surface_for_theme(window.theme().unwrap_or(tauri::Theme::Dark));
    let _ = window.set_background_color(Some(surface));
    crate::set_webview_backdrop(&window, surface);
    crate::guard_webview(&window);
    crate::arm_reveal_failsafe(&window);
    Ok(())
}

#[tauri::command]
pub async fn open_new_window(app: tauri::AppHandle) -> Result<(), String> {
    // Labels must be unique and stable-ish; the counter restarts with the app,
    // and a closed label is free to reuse, so probe for the first gap.
    let label = (2..64)
        .map(|n| format!("main-{n}"))
        .find(|l| app.webview_windows().get(l.as_str()).is_none())
        .ok_or_else(|| "Too many windows are already open".to_string())?;

    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App("/".into()),
    )
    .title("Stroke")
    .inner_size(1280.0, 800.0)
    .min_inner_size(960.0, 600.0)
    .resizable(true)
    // Hidden until its page reveals itself, same as the main window.
    .visible(false)
    .background_color(tauri::window::Color(8, 8, 8, 255))
    // The rest of the main window's settings (lib.rs): inspector in debug
    // builds only, no injected zoom polyfill, no navigating away from the app.
    .devtools(cfg!(debug_assertions))
    .zoom_hotkeys_enabled(false)
    .on_navigation(crate::navigation_allowed);

    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .traffic_light_position(crate::mac_chrome::traffic_light_position());
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).shadow(true);
    }

    let window = builder.build().map_err(|e| e.to_string())?;
    // The surface on the OS's side of light and dark before the first frame.
    let surface = crate::surface_for_theme(window.theme().unwrap_or(tauri::Theme::Dark));
    let _ = window.set_background_color(Some(surface));
    crate::set_webview_backdrop(&window, surface);
    crate::guard_webview(&window);
    crate::arm_reveal_failsafe(&window);
    Ok(())
}

/// Show the calling window. Windows are built hidden and the frontend calls this
/// on its first finished screen (src/lib/app-reveal.js). An app command rather
/// than the core `window.show` so it works from every window label - the
/// capability file only grants core window permissions to `main`.
#[tauri::command]
pub fn reveal_window(window: tauri::WebviewWindow) {
    // The page drew a finished screen, so this display backend works here.
    crate::display_backend::drawn();
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Restart the application - called after an update is installed.
#[tauri::command]
pub fn restart_app(app: tauri::AppHandle) {
    app.restart();
}

/// Toggle the WebView developer tools. Only functional in debug builds;
/// in release builds this is a no-op so the command stays safe to expose.
#[tauri::command]
pub fn toggle_devtools(window: tauri::WebviewWindow) {
    #[cfg(debug_assertions)]
    {
        if window.is_devtools_open() {
            window.close_devtools();
        } else {
            window.open_devtools();
        }
    }
    #[cfg(not(debug_assertions))]
    let _ = window;
}

use crate::db::{
    connect, connect_clickhouse, connect_d1, connect_duckdb, connect_libsql, connect_mssql, connect_mysql, connect_oracle, connect_redis, connect_sqlite, disconnect,
    delete_table_row, delete_table_rows, execute_ddl, execute_sql, execute_sql_multi, get_table_rows, count_table_rows, insert_table_row,
    list_schemas, list_tables, list_indexes_for, list_enums, list_functions, list_triggers, list_sequences, ping_connection, table_row_counts,
    truncate_table, drop_table, get_table_column_structure, get_schema_column_structure, get_incoming_foreign_keys, get_table_ddl as db_get_table_ddl,
    test_clickhouse_connection, test_connection, test_d1_connection, test_duckdb_connection, test_libsql_connection, test_mssql_connection, test_mysql_connection, test_oracle_connection, test_redis_connection, test_sqlite_connection,
    update_table_cell, fetch_cell_value, ConnectionConfig, D1Config, EnumInfo, FunctionInfo, ExplainResult, IndexInfo, LibSqlConfig,
    SqlResult, SqliteConfig, TableInfo, TableRowCount, TableRows, TriggerInfo, SequenceInfo,
    ColumnStructureRow, TableColumnStructure, IncomingForeignKey, InsertRowResult, TunnelState,
    apply_table_changes, ApplyChangesResult, RowUpdate,
    explain_mysql, explain_sqlite, explain_from_text_lines, explain_from_sqlite_plan,
};
use crate::db::connection::{require_conn, ClickhouseConfig, DuckdbConfig, MssqlConfig, MysqlConfig, OracleConfig, RedisConfig};
use crate::db::ActiveConnection;
use serde_json::Value;
use std::collections::HashMap;
use tauri::{Manager, State};

// ── PostgreSQL ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_postgres_connection(config: ConnectionConfig) -> Result<(), String> {
    test_connection(config).await
}

#[tauri::command]
pub async fn connect_postgres(
    state: Db<'_>,
    tunnel_state: State<'_, TunnelState>,
    config: ConnectionConfig,
) -> Result<(), String> {
    connect(state, tunnel_state, config).await
}

// ── SQLite ────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_sqlite(config: SqliteConfig) -> Result<(), String> {
    test_sqlite_connection(config).await
}

#[tauri::command]
pub async fn connect_sqlite_db(
    state: Db<'_>,
    config: SqliteConfig,
) -> Result<(), String> {
    connect_sqlite(state, config).await
}

// ── MySQL ─────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_mysql(config: MysqlConfig) -> Result<(), String> {
    test_mysql_connection(config).await
}

#[tauri::command]
pub async fn connect_mysql_db(
    state: Db<'_>,
    tunnel_state: State<'_, TunnelState>,
    config: MysqlConfig,
) -> Result<(), String> {
    connect_mysql(state, tunnel_state, config).await
}

// ── Cloudflare D1 ─────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_d1(config: D1Config) -> Result<(), String> {
    test_d1_connection(config).await
}

#[tauri::command]
pub async fn connect_d1_db(
    state: Db<'_>,
    config: D1Config,
) -> Result<(), String> {
    connect_d1(state, config).await
}

// ── LibSQL / Turso ────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_libsql(config: LibSqlConfig) -> Result<(), String> {
    test_libsql_connection(config).await
}

#[tauri::command]
pub async fn connect_libsql_db(state: Db<'_>, config: LibSqlConfig) -> Result<(), String> {
    connect_libsql(state, config).await
}

// ── PostHog ───────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_posthog(config: crate::db::connection::PosthogConfig) -> Result<(), String> {
    crate::db::connection::test_posthog_connection(config).await
}

#[tauri::command]
pub async fn connect_posthog_db(
    state: Db<'_>,
    config: crate::db::connection::PosthogConfig,
) -> Result<(), String> {
    crate::db::connection::connect_posthog(state, config).await
}

// ── ClickHouse ────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_clickhouse(config: ClickhouseConfig) -> Result<(), String> {
    test_clickhouse_connection(config).await
}

#[tauri::command]
pub async fn connect_clickhouse_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: ClickhouseConfig) -> Result<(), String> {
    connect_clickhouse(state, tunnel_state, config).await
}

// ── Redis ─────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_redis(config: RedisConfig) -> Result<(), String> {
    test_redis_connection(config).await
}

#[tauri::command]
pub async fn connect_redis_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: RedisConfig) -> Result<(), String> {
    connect_redis(state, tunnel_state, config).await
}

/// Non-blocking keyspace iteration for the active Redis connection. Returns one
/// SCAN page (next cursor + keys); the frontend loops until the cursor is "0".
#[tauri::command]
pub async fn redis_scan(
    state: Db<'_>,
    cursor: String,
    pattern: Option<String>,
    count: u32,
) -> Result<crate::db::redis::ScanReply, String> {
    match require_conn(&state)? {
        ActiveConnection::Redis(cfg) => crate::db::redis::scan(&cfg, &cursor, pattern, count).await,
        _ => Err("Not connected to a Redis database".into()),
    }
}

fn require_redis(state: &Db<'_>) -> Result<RedisConfig, String> {
    match require_conn(state)? {
        ActiveConnection::Redis(cfg) => Ok(cfg),
        _ => Err("Not connected to a Redis database".into()),
    }
}

/// One page of the Redis keys table (keys with type, TTL, size and preview).
#[tauri::command]
pub async fn redis_key_page(
    state: Db<'_>,
    cursor: String,
    pattern: Option<String>,
    key_type: Option<String>,
    target: u32,
) -> Result<crate::db::redis::KeyPage, String> {
    let cfg = require_redis(&state)?;
    crate::db::redis::scan_rows(&cfg, &cursor, pattern, key_type, target).await
}

/// Fresh keys-table rows for specific keys.
#[tauri::command]
pub async fn redis_key_rows(
    state: Db<'_>,
    keys: Vec<crate::db::redis::KeyRef>,
) -> Result<Vec<crate::db::redis::KeyRow>, String> {
    let cfg = require_redis(&state)?;
    crate::db::redis::key_rows(&cfg, keys).await
}

/// A key's value, paged for collections.
#[tauri::command]
pub async fn redis_key_value(
    state: Db<'_>,
    key: crate::db::redis::KeyRef,
    cursor: Option<String>,
    count: u32,
) -> Result<crate::db::redis::KeyValue, String> {
    let cfg = require_redis(&state)?;
    crate::db::redis::get_value(&cfg, key, cursor, count).await
}

/// One Redis command as structured JSON, for the insight views.
#[tauri::command]
pub async fn redis_command(state: Db<'_>, args: Vec<String>) -> Result<serde_json::Value, String> {
    let cfg = require_redis(&state)?;
    crate::db::redis::command_json(&cfg, args).await
}

/// Start a Pub/Sub subscription; messages arrive as `redis-pubsub-<id>` events.
#[tauri::command]
pub async fn redis_subscribe(
    app: tauri::AppHandle,
    state: Db<'_>,
    id: String,
    channels: Vec<String>,
    patterns: Vec<String>,
) -> Result<(), String> {
    use tauri::Emitter;
    let cfg = require_redis(&state)?;
    let event = format!("redis-pubsub-{id}");
    crate::db::redis::subscribe(&cfg, id, channels, patterns, move |m| {
        app.emit(&event, m).ok();
    })
    .await
}

/// Stop a Pub/Sub subscription.
#[tauri::command]
pub fn redis_unsubscribe(id: String) {
    crate::db::redis::unsubscribe(&id);
}

/// Apply staged Redis writes in one MULTI/EXEC transaction.
#[tauri::command]
pub async fn redis_apply(
    state: Db<'_>,
    ops: Vec<crate::db::redis::RedisOp>,
) -> Result<Vec<crate::db::redis::OpOutcome>, String> {
    let cfg = require_redis(&state)?;
    crate::db::redis::apply(&cfg, ops).await
}

// ── DynamoDB ──────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_dynamodb(config: crate::db::dynamodb::DynamoConfig) -> Result<(), String> {
    crate::db::dynamodb::ping(&config).await
}

#[tauri::command]
pub async fn connect_dynamodb_db(
    state: Db<'_>,
    config: crate::db::dynamodb::DynamoConfig,
) -> Result<(), String> {
    crate::db::connection::connect_dynamodb(state, config).await
}

/// Profiles in ~/.aws, for the connection form's picker.
#[tauri::command(async)]
pub fn dynamodb_profiles() -> Vec<String> {
    crate::db::dynamodb::list_profiles()
}

/// One DynamoDB API call (`op` from an allowlist) on the active connection.
#[tauri::command]
pub async fn dynamodb_request(
    state: Db<'_>,
    op: String,
    body: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let cfg = match require_conn(&state)? {
        ActiveConnection::Dynamodb(cfg) => cfg,
        _ => return Err("Not connected to DynamoDB".into()),
    };
    crate::db::dynamodb::request(&cfg, &op, &body).await
}

// ── CouchDB ───────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_couchdb(config: crate::db::couchdb::CouchConfig) -> Result<(), String> {
    let (config, _tunnel) = crate::db::connection::resolve_couch_ssh(config).await?;
    crate::db::couchdb::ping(&config).await
}

#[tauri::command]
pub async fn connect_couchdb_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: crate::db::couchdb::CouchConfig) -> Result<(), String> {
    crate::db::connection::connect_couchdb(state, tunnel_state, config).await
}

/// One CouchDB HTTP call (path allowlisted) on the active connection.
#[tauri::command]
pub async fn couchdb_request(
    state: Db<'_>,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let cfg = match require_conn(&state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Couch(cfg)) => cfg,
        _ => return Err("Not connected to CouchDB".into()),
    };
    crate::db::couchdb::request(&cfg, &method, &path, body.as_ref()).await
}

// ── Elasticsearch / OpenSearch ────────────────────────────────────────────────

/// Connection test; answers which engine and version the server is.
#[tauri::command]
pub async fn test_elastic(config: crate::db::elastic::EsConfig) -> Result<crate::db::elastic::ServerInfo, String> {
    let (config, _tunnel) = crate::db::connection::resolve_elastic_ssh(config).await?;
    crate::db::elastic::ping(&config).await
}

#[tauri::command]
pub async fn connect_elastic_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: crate::db::elastic::EsConfig) -> Result<(), String> {
    crate::db::connection::connect_elastic(state, tunnel_state, config).await
}

/// One REST call (path allowlisted) on the active connection.
#[tauri::command]
pub async fn elastic_request(
    state: Db<'_>,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let cfg = match require_conn(&state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Elastic(cfg)) => cfg,
        _ => return Err("Not connected to Elasticsearch or OpenSearch".into()),
    };
    crate::db::elastic::request(&cfg, &method, &path, body.as_ref()).await
}

/// Import a file into an index (the preview reuses `mongo_import_preview`).
#[tauri::command]
pub async fn elastic_import(
    state: Db<'_>,
    index: String,
    path: String,
    format: Option<String>,
    infer: Option<bool>,
) -> Result<crate::db::mongo::ImportResult, String> {
    let cfg = match require_conn(&state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Elastic(cfg)) => cfg,
        _ => return Err("Not connected to Elasticsearch or OpenSearch".into()),
    };
    crate::db::elastic::import_file(&cfg, &index, &path, format.as_deref().unwrap_or(""), infer.unwrap_or(true)).await
}

// ── MongoDB ───────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_mongo(config: crate::db::mongo::MongoConfig) -> Result<(), String> {
    let (config, _tunnel) = crate::db::connection::resolve_mongo_ssh(config).await?;
    crate::db::mongo::connect(&config).await.map(|_| ())
}

#[tauri::command]
pub async fn connect_mongo_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: crate::db::mongo::MongoConfig) -> Result<(), String> {
    crate::db::connection::connect_mongo(state, tunnel_state, config).await
}

fn require_mongo(state: &Db<'_>) -> Result<crate::db::mongo::MongoHandle, String> {
    match require_conn(state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Mongo(m)) => Ok(m),
        _ => Err("Not connected to MongoDB".into()),
    }
}

/// Point the query editor at the sidebar's schema: MongoDB's `db`, Cassandra's
/// keyspace for unqualified table names. A no-op for the other engines.
#[tauri::command]
pub async fn doc_use_schema(state: Db<'_>, schema: String) -> Result<(), String> {
    match require_conn(&state)? {
        ActiveConnection::Doc(d) => crate::db::docdb::use_schema(&d, &schema).await,
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn mongo_collections(state: Db<'_>) -> Result<Vec<String>, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::list_collections(&m).await
}

#[tauri::command]
pub async fn mongo_describe(state: Db<'_>, collection: String) -> Result<crate::db::mongo::CollInfo, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::describe(&m, &collection).await
}

#[tauri::command]
pub async fn mongo_find(
    state: Db<'_>,
    collection: String,
    filter: String,
    sort: Option<String>,
    projection: Option<String>,
    skip: Option<u64>,
    limit: Option<i64>,
) -> Result<crate::db::mongo::DocPage, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::find_page_with(
        &m,
        &collection,
        &filter,
        sort.as_deref().unwrap_or(""),
        projection.as_deref().unwrap_or(""),
        skip.unwrap_or(0),
        limit.unwrap_or(20),
    )
    .await
}

#[tauri::command]
pub async fn mongo_count(state: Db<'_>, collection: String, filter: String) -> Result<u64, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::count(&m, &collection, &filter).await
}

#[tauri::command]
pub async fn mongo_save(
    state: Db<'_>,
    collection: String,
    doc: serde_json::Value,
    prev_id: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::save(&m, &collection, &doc, prev_id.as_ref()).await
}

#[tauri::command]
pub async fn mongo_delete(state: Db<'_>, collection: String, id: serde_json::Value) -> Result<(), String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::delete(&m, &collection, &id).await
}

#[tauri::command]
pub async fn mongo_explain(
    state: Db<'_>,
    collection: String,
    filter: String,
    sort: Option<String>,
    projection: Option<String>,
) -> Result<crate::db::mongo::ExplainSummary, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::explain(&m, &collection, &filter, sort.as_deref().unwrap_or(""), projection.as_deref().unwrap_or("")).await
}

#[tauri::command]
pub async fn mongo_schema(state: Db<'_>, collection: String, filter: String, size: Option<i64>) -> Result<crate::db::mongo::SchemaSample, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::schema_sample(&m, &collection, &filter, size.unwrap_or(1000)).await
}

#[tauri::command]
pub async fn mongo_indexes(state: Db<'_>, collection: String) -> Result<Vec<crate::db::mongo::IndexDetail>, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::index_details(&m, &collection).await
}

#[tauri::command]
pub async fn mongo_create_index(
    state: Db<'_>,
    collection: String,
    keys: String,
    options: Option<crate::db::mongo::NewIndexOptions>,
) -> Result<String, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::create_index(&m, &collection, &keys, options.unwrap_or_default()).await
}

#[tauri::command]
pub async fn mongo_drop_index(state: Db<'_>, collection: String, name: String) -> Result<(), String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::drop_index(&m, &collection, &name).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn mongo_update_field(
    state: Db<'_>,
    collection: String,
    id: serde_json::Value,
    path: String,
    value: serde_json::Value,
    type_hint: Option<String>,
    unset: Option<bool>,
) -> Result<serde_json::Value, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::update_field(&m, &collection, &id, &path, &value, type_hint.as_deref(), unset.unwrap_or(false)).await
}

#[tauri::command]
pub async fn mongo_aggregate(state: Db<'_>, collection: String, pipeline: String, limit: Option<i64>) -> Result<Vec<serde_json::Value>, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::aggregate_preview(&m, &collection, &pipeline, limit.unwrap_or(10)).await
}

#[tauri::command]
pub async fn mongo_import_preview(path: String, format: Option<String>, infer: Option<bool>) -> Result<crate::db::mongo::ImportPreview, String> {
    let fmt = format.unwrap_or_default();
    tokio::task::spawn_blocking(move || crate::db::mongo::import_preview(&path, &fmt, infer.unwrap_or(true)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mongo_import(
    state: Db<'_>,
    collection: String,
    path: String,
    format: Option<String>,
    infer: Option<bool>,
) -> Result<crate::db::mongo::ImportResult, String> {
    let m = require_mongo(&state)?;
    crate::db::mongo::import_file(&m, &collection, &path, format.as_deref().unwrap_or(""), infer.unwrap_or(true)).await
}

// ── Firestore ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_firestore(config: crate::db::firestore::FirestoreConfig) -> Result<(), String> {
    crate::db::firestore::ping(&config).await
}

#[tauri::command]
pub async fn connect_firestore_db(state: Db<'_>, config: crate::db::firestore::FirestoreConfig) -> Result<(), String> {
    crate::db::connection::connect_firestore(state, config).await
}

/// Google Cloud Spanner (beta): the database answers, with these credentials.
#[tauri::command]
pub async fn test_spanner(config: crate::db::spanner::SpannerConfig) -> Result<(), String> {
    let h = crate::db::spanner::connect(&config).await?;
    crate::db::spanner::ping(&h).await
}

#[tauri::command]
pub async fn connect_spanner_db(state: Db<'_>, config: crate::db::spanner::SpannerConfig) -> Result<String, String> {
    crate::db::connection::connect_spanner(state, config).await
}

/// Google BigQuery (beta): the project answers, with these credentials.
#[tauri::command]
pub async fn test_bigquery(config: crate::db::bigquery::BigQueryConfig) -> Result<(), String> {
    let h = crate::db::bigquery::connect(&config).await?;
    crate::db::bigquery::ping(&h).await
}

#[tauri::command]
pub async fn connect_bigquery_db(state: Db<'_>, config: crate::db::bigquery::BigQueryConfig) -> Result<(), String> {
    crate::db::connection::connect_bigquery(state, config).await
}

/// A database through ODBC (beta): the driver connects and the link is alive.
/// Returns what the driver reports itself as (`DB2/LINUXX8664`, `HDB`, ...).
#[tauri::command]
pub async fn test_odbc(config: crate::db::odbc::OdbcConfig) -> Result<String, String> {
    let (config, _tunnel) = crate::db::connection::resolve_odbc_ssh(config).await?;
    let h = crate::db::odbc::connect(&config).await?;
    crate::db::odbc::ping(&h).await?;
    Ok(h.info.dbms.clone())
}

#[tauri::command]
pub async fn connect_odbc_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: crate::db::odbc::OdbcConfig) -> Result<crate::db::odbc::OdbcSummary, String> {
    crate::db::connection::connect_odbc(state, tunnel_state, config).await
}

/// The ODBC drivers installed on this machine.
#[tauri::command]
pub async fn odbc_drivers() -> Result<Vec<crate::db::odbc::OdbcDriver>, String> {
    crate::db::odbc::drivers().await
}

/// The ODBC data sources (DSNs) configured on this machine.
#[tauri::command]
pub async fn odbc_data_sources() -> Result<Vec<crate::db::odbc::OdbcDataSource>, String> {
    crate::db::odbc::data_sources().await
}

/// Snowflake (beta): signs in and the warehouse answers.
#[tauri::command]
pub async fn test_snowflake(config: crate::db::snowflake::SnowflakeConfig) -> Result<(), String> {
    crate::db::snowflake::connect(&config).await.map(|_| ())
}

#[tauri::command]
pub async fn connect_snowflake_db(state: Db<'_>, config: crate::db::snowflake::SnowflakeConfig) -> Result<(), String> {
    crate::db::connection::connect_snowflake(state, config).await
}

// ── Neo4j (beta) ──────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_neo4j(config: crate::db::neo4j::Neo4jConfig) -> Result<(), String> {
    crate::db::neo4j::connect(&config).await.map(|_| ())
}

#[tauri::command]
pub async fn connect_neo4j_db(state: Db<'_>, config: crate::db::neo4j::Neo4jConfig) -> Result<(), String> {
    crate::db::connection::connect_neo4j(state, config).await
}

fn require_neo4j(state: &Db<'_>) -> Result<crate::db::neo4j::Neo4jConfig, String> {
    match require_conn(state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Neo4j(cfg)) => Ok(cfg),
        _ => Err("Not connected to Neo4j".into()),
    }
}

/// Node labels with their node counts.
#[tauri::command]
pub async fn neo4j_labels(state: Db<'_>) -> Result<Vec<(String, i64)>, String> {
    crate::db::neo4j::labels(&require_neo4j(&state)?).await
}

#[tauri::command]
pub async fn neo4j_describe(state: Db<'_>, label: String) -> Result<serde_json::Value, String> {
    crate::db::neo4j::describe(&require_neo4j(&state)?, &label).await
}

#[tauri::command]
pub async fn neo4j_page(state: Db<'_>, label: String, filter: Option<String>, skip: i64, limit: i64) -> Result<serde_json::Value, String> {
    crate::db::neo4j::page(&require_neo4j(&state)?, &label, filter.as_deref().unwrap_or(""), skip, limit).await
}

#[tauri::command]
pub async fn neo4j_save(state: Db<'_>, label: String, doc: serde_json::Value) -> Result<serde_json::Value, String> {
    crate::db::neo4j::save(&require_neo4j(&state)?, &label, &doc).await
}

#[tauri::command]
pub async fn neo4j_delete(state: Db<'_>, id: String) -> Result<(), String> {
    crate::db::neo4j::remove(&require_neo4j(&state)?, &id).await
}

// ── InfluxDB (beta) ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_influx(config: crate::db::influx::InfluxConfig) -> Result<(), String> {
    crate::db::influx::connect(&config).await.map(|_| ())
}

#[tauri::command]
pub async fn connect_influx_db(state: Db<'_>, config: crate::db::influx::InfluxConfig) -> Result<(), String> {
    crate::db::connection::connect_influx(state, config).await
}

fn require_influx(state: &Db<'_>) -> Result<crate::db::influx::InfluxConfig, String> {
    match require_conn(state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Influx(cfg)) => Ok(cfg),
        _ => Err("Not connected to InfluxDB".into()),
    }
}

#[tauri::command]
pub async fn influx_measurements(state: Db<'_>) -> Result<Vec<String>, String> {
    crate::db::influx::measurements(&require_influx(&state)?).await
}

#[tauri::command]
pub async fn influx_describe(state: Db<'_>, measurement: String) -> Result<serde_json::Value, String> {
    crate::db::influx::describe(&require_influx(&state)?, &measurement).await
}

#[tauri::command]
pub async fn influx_page(state: Db<'_>, measurement: String, filter: Option<String>, skip: i64, limit: i64) -> Result<serde_json::Value, String> {
    crate::db::influx::page(&require_influx(&state)?, &measurement, filter.as_deref().unwrap_or(""), skip, limit).await
}

/// One Firestore REST call (document paths of this database only).
#[tauri::command]
pub async fn firestore_request(
    state: Db<'_>,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let cfg = match require_conn(&state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Firestore(cfg)) => cfg,
        _ => return Err("Not connected to Firestore".into()),
    };
    crate::db::firestore::request(&cfg, &method, &path, body.as_ref()).await
}

// ── Convex ────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_convex(config: crate::db::convex::ConvexConfig) -> Result<(), String> {
    crate::db::convex::ping(&config).await
}

#[tauri::command]
pub async fn connect_convex_db(state: Db<'_>, config: crate::db::convex::ConvexConfig) -> Result<(), String> {
    crate::db::connection::connect_convex(state, config).await
}

/// One of the dashboard's system functions (`db::convex::SYSTEM` only).
#[tauri::command]
pub async fn convex_call(state: Db<'_>, path: String, args: serde_json::Value) -> Result<serde_json::Value, String> {
    let cfg = match require_conn(&state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Convex(cfg)) => cfg,
        _ => return Err("Not connected to Convex".into()),
    };
    crate::db::convex::system_call(&cfg, &path, args).await
}

// ── Cassandra ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_cassandra(config: crate::db::cassandra::CassandraConfig) -> Result<(), String> {
    let (config, _tunnel) = crate::db::connection::resolve_cassandra_ssh(config).await?;
    crate::db::cassandra::connect(&config).await.map(|_| ())
}

#[tauri::command]
pub async fn connect_cassandra_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: crate::db::cassandra::CassandraConfig) -> Result<(), String> {
    crate::db::connection::connect_cassandra(state, tunnel_state, config).await
}

fn require_cassandra(state: &Db<'_>) -> Result<crate::db::cassandra::CassandraHandle, String> {
    match require_conn(state)? {
        ActiveConnection::Doc(crate::db::docdb::DocConn::Cassandra(s)) => Ok(s),
        _ => Err("Not connected to Cassandra".into()),
    }
}

#[tauri::command]
pub async fn cassandra_tables(state: Db<'_>) -> Result<Vec<String>, String> {
    let s = require_cassandra(&state)?;
    crate::db::cassandra::list_tables(&s).await
}

#[tauri::command]
pub async fn cassandra_describe(state: Db<'_>, table: String) -> Result<crate::db::cassandra::TableShape, String> {
    let s = require_cassandra(&state)?;
    crate::db::cassandra::describe(&s, &table).await
}

#[tauri::command]
pub async fn cassandra_page(
    state: Db<'_>,
    table: String,
    filter: String,
    cursor: Option<String>,
    size: Option<i32>,
) -> Result<crate::db::cassandra::JsonPage, String> {
    let s = require_cassandra(&state)?;
    crate::db::cassandra::page(&s, &table, &filter, cursor, size.unwrap_or(100)).await
}

#[tauri::command]
pub async fn cassandra_save(
    state: Db<'_>,
    table: String,
    row: serde_json::Value,
    prev: Option<serde_json::Value>,
) -> Result<(), String> {
    let s = require_cassandra(&state)?;
    crate::db::cassandra::save(&s, &table, &row, prev.as_ref()).await
}

#[tauri::command]
pub async fn cassandra_delete(state: Db<'_>, table: String, row: serde_json::Value) -> Result<(), String> {
    let s = require_cassandra(&state)?;
    crate::db::cassandra::delete(&s, &table, &row).await
}

// ── DuckDB ────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_duckdb(config: DuckdbConfig) -> Result<(), String> {
    test_duckdb_connection(config).await
}

#[tauri::command]
pub async fn connect_duckdb_db(state: Db<'_>, config: DuckdbConfig) -> Result<(), String> {
    connect_duckdb(state, config).await
}

// ── MS SQL Server ───────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_mssql(config: MssqlConfig) -> Result<(), String> {
    test_mssql_connection(config).await
}

#[tauri::command]
pub async fn connect_mssql_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: MssqlConfig) -> Result<(), String> {
    connect_mssql(state, tunnel_state, config).await
}

// ── Oracle ──────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn test_oracle(config: OracleConfig) -> Result<(), String> {
    test_oracle_connection(config).await
}

#[tauri::command]
pub async fn connect_oracle_db(state: Db<'_>, tunnel_state: State<'_, TunnelState>, config: OracleConfig) -> Result<(), String> {
    connect_oracle(state, tunnel_state, config).await
}

/// The Oracle container the active connection is in (FREEPDB1, CDB$ROOT).
#[tauri::command]
pub async fn oracle_container_name(state: Db<'_>) -> Result<String, String> {
    match crate::db::connection::require_conn(&state)? {
        ActiveConnection::Oracle(h) => crate::db::oracle::container_name(&h).await,
        _ => Err("Not connected to Oracle".into()),
    }
}

// ── Live mode ─────────────────────────────────────────────────────────────────

use crate::db::live::{self, LiveState};

/// Start pushing change notifications for `schema.table` (Postgres / SQLite only).
#[tauri::command]
pub async fn live_start(
    app: tauri::AppHandle,
    state: Db<'_>,
    live_state: State<'_, LiveState>,
    schema: String,
    table: String,
) -> Result<(), String> {
    let conn = require_conn(&state)?;
    live::start(app, conn, &live_state, schema, table)
}

/// Stop live mode.
#[tauri::command]
pub async fn live_stop(live_state: State<'_, LiveState>) -> Result<(), String> {
    live::stop(&live_state);
    Ok(())
}

// ── Shared disconnect ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn disconnect_postgres(
    state: Db<'_>,
    tunnel_state: State<'_, TunnelState>,
    live_state: State<'_, LiveState>,
) -> Result<(), String> {
    live::stop(&live_state);
    disconnect(state, tunnel_state).await
}

/// Flatten an EXPLAIN result set to plan lines (first column of each row) for
/// engines whose EXPLAIN returns a textual, indented plan.
fn explain_rows_to_lines(res: &SqlResult) -> Vec<String> {
    res.rows
        .iter()
        .filter_map(|r| r.first())
        .map(|v| v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()))
        .collect()
}

/// Turn a SQL Server SHOWPLAN_XML document into indented plan lines - one line
/// per `<RelOp>` operator, indented by its RelOp-nesting depth - so the shared
/// `explain_from_text_lines` builder produces the same `{Node Type, Plans}` tree
/// the renderer already draws for other engines. Uses a lightweight tag scan
/// (no XML crate is available) that only tracks `<RelOp>` open/close: the
/// intermediate elements between a parent and child RelOp don't affect depth,
/// so the counter mirrors the operator hierarchy exactly.
fn mssql_plan_lines(xml: &str) -> Vec<String> {
    // Read the value of `name="..."` out of an element's attribute text.
    fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
        let key = format!("{name}=\"");
        let start = tag.find(&key)? + key.len();
        let rest = &tag[start..];
        rest.find('"').map(|end| &rest[..end])
    }

    let mut lines: Vec<String> = Vec::new();
    let mut depth: usize = 0;
    let mut rest = xml;
    while let Some(lt) = rest.find('<') {
        rest = &rest[lt + 1..];
        let Some(gt) = rest.find('>') else { break };
        let tag = &rest[..gt];
        rest = &rest[gt + 1..];

        if tag == "/RelOp" {
            depth = depth.saturating_sub(1);
        } else if let Some(after) = tag.strip_prefix("RelOp") {
            // Opening RelOp tag (the name is followed by whitespace before its
            // attributes, or nothing at all) - not `RelOpXyz` or a comment.
            if after.is_empty() || after.starts_with(char::is_whitespace) {
                let phys = attr(tag, "PhysicalOp");
                let logi = attr(tag, "LogicalOp");
                let label = match (phys, logi) {
                    (Some(p), Some(l)) if !l.eq_ignore_ascii_case(p) => format!("{p} ({l})"),
                    (Some(p), _) => p.to_string(),
                    (None, Some(l)) => l.to_string(),
                    (None, None) => "RelOp".to_string(),
                };
                lines.push(format!("{}{label}", "  ".repeat(depth)));
                // `<RelOp .../>` (self-closing) carries no child operators.
                if !tag.trim_end().ends_with('/') {
                    depth += 1;
                }
            }
        }
    }
    lines
}

#[tauri::command]
pub async fn pg_explain_sql(
    state: Db<'_>,
    sql: String,
    analyze: Option<bool>,
    // Names the run for `cancel_query`, like a console run's queryId.
    query_id: Option<String>,
) -> Result<ExplainResult, String> {
    match require_conn(&state)? {
        ActiveConnection::Postgres(pool) => {
            let (tx, rx) = tokio::sync::oneshot::channel::<()>();
            let key = query_id.unwrap_or_else(|| "default".to_string());
            crate::db::connection::register_cancel(&state, &key, tx);
            let r = crate::db::explain::explain_pg_stoppable(&pool, &sql, analyze.unwrap_or(true), Some(rx)).await;
            crate::db::connection::unregister_cancel(&state, &key);
            r
        }
        ActiveConnection::Mysql(pool) => explain_mysql(&pool, &sql).await,
        ActiveConnection::Sqlite(pool) => explain_sqlite(&pool, &sql).await,
        ActiveConnection::Duckdb(h) => {
            let res = crate::db::duckdb::execute_sql(&h, &format!("EXPLAIN {sql}")).await?;
            Ok(explain_from_text_lines(explain_rows_to_lines(&res), "duckdb"))
        }
        ActiveConnection::Clickhouse(cfg) => {
            let res = crate::db::clickhouse::query(&cfg, &format!("EXPLAIN {sql}")).await?;
            Ok(explain_from_text_lines(explain_rows_to_lines(&res), "clickhouse"))
        }
        ActiveConnection::D1(cfg) => {
            // D1 is SQLite over HTTP - EXPLAIN QUERY PLAN returns the same
            // (id, parent, notused, detail) rows the SQLite path builds its tree from.
            let res = crate::db::d1::query(&cfg, &format!("EXPLAIN QUERY PLAN {sql}"), vec![]).await?;
            Ok(explain_from_sqlite_plan(&res, "d1"))
        }
        ActiveConnection::Mssql(h) => {
            // SHOWPLAN_XML is session state: turning it ON makes the *next* query
            // return its plan as an XML column instead of executing it. All three
            // statements must therefore run on the same tiberius session - and it
            // is a single persistent connection (no pool), so holding the guard
            // across the sequence keeps them on that session with no interleaving.
            // `SET SHOWPLAN_XML ON` must also be alone in its batch, which each
            // separate `simple_query` call satisfies.
            let query = {
                let q = sql.trim().trim_end_matches(';').trim();
                match q.get(..8) {
                    Some(p) if p.eq_ignore_ascii_case("EXPLAIN ") => q[8..].trim_start(),
                    _ => q,
                }
            };
            let mut client = h.lock().await;

            // Bail before running the query if plan capture can't be enabled -
            // otherwise the query would execute for real (e.g. a DML statement).
            match client.simple_query("SET SHOWPLAN_XML ON").await {
                Ok(stream) => {
                    stream.into_results().await.map_err(|e| format!("EXPLAIN failed: {e}"))?;
                }
                Err(e) => return Err(format!("EXPLAIN failed: {e}")),
            }
            // Run the target query; with SHOWPLAN on it yields the plan XML.
            let captured = match client.simple_query(query).await {
                Ok(stream) => stream.into_results().await,
                Err(e) => Err(e),
            };
            // Restore session state no matter what - this connection is reused
            // for every later query, so it must not stay in plan-only mode.
            if let Ok(off) = client.simple_query("SET SHOWPLAN_XML OFF").await {
                let _ = off.into_results().await;
            }

            let result_sets = captured.map_err(|e| format!("EXPLAIN failed: {e}"))?;
            let mut xml = String::new();
            for rows in &result_sets {
                for row in rows {
                    if let Ok(Some(x)) = row.try_get::<&tiberius::xml::XmlData, _>(0usize) {
                        xml.push_str(x.as_ref());
                    } else if let Ok(Some(s)) = row.try_get::<&str, _>(0usize) {
                        xml.push_str(s);
                    }
                }
            }
            drop(client);

            if xml.trim().is_empty() {
                return Err("Empty EXPLAIN result".into());
            }
            Ok(explain_from_text_lines(mssql_plan_lines(&xml), "mssql"))
        }
        ActiveConnection::Oracle(h) => {
            let lines = crate::db::oracle::explain_lines(&h, &sql).await?;
            Ok(explain_from_text_lines(lines, "oracle"))
        }
        ActiveConnection::LibSql(cfg) => {
            // libSQL is SQLite: the same (id, parent, notused, detail) rows.
            let res = crate::db::libsql::query(&cfg, &format!("EXPLAIN QUERY PLAN {sql}"), vec![]).await?;
            Ok(explain_from_sqlite_plan(&res, "libsql"))
        }
        ActiveConnection::Doc(crate::db::docdb::DocConn::Mongo(m)) => Ok(ExplainResult {
            plan: crate::db::mongo::explain_plan(&m, &sql).await?,
            planning_time: 0.0,
            execution_time: 0.0,
            driver: "mongodb".into(),
        }),
        ActiveConnection::Doc(crate::db::docdb::DocConn::Elastic(cfg)) => Ok(ExplainResult {
            plan: crate::db::elastic::explain_plan(&cfg, &sql).await?,
            planning_time: 0.0,
            execution_time: 0.0,
            driver: "elasticsearch".into(),
        }),
        ActiveConnection::Doc(crate::db::docdb::DocConn::Couch(cfg)) => Ok(ExplainResult {
            plan: crate::db::couchdb::explain_plan(&cfg, &sql).await?,
            planning_time: 0.0,
            execution_time: 0.0,
            driver: "couchdb".into(),
        }),
        ActiveConnection::Doc(crate::db::docdb::DocConn::Neo4j(cfg)) => Ok(ExplainResult {
            plan: crate::db::neo4j::explain_plan(&cfg, &sql).await?,
            planning_time: 0.0,
            execution_time: 0.0,
            driver: "neo4j".into(),
        }),
        // Redis, DynamoDB, Firestore, Cassandra/ScyllaDB and PostHog's HogQL
        // API expose no query plan.
        ActiveConnection::Spanner(h) => Ok(ExplainResult {
            plan: crate::db::spanner::explain_plan(&h, &sql).await?,
            planning_time: 0.0,
            execution_time: 0.0,
            driver: "spanner".into(),
        }),
        ActiveConnection::Bigquery(h) => Ok(ExplainResult {
            plan: crate::db::bigquery::explain_plan(&h, &sql).await?,
            planning_time: 0.0,
            execution_time: 0.0,
            driver: "bigquery".into(),
        }),
        ActiveConnection::Snowflake(h) => Ok(ExplainResult {
            plan: crate::db::snowflake::explain_plan(&h, &sql).await?,
            planning_time: 0.0,
            execution_time: 0.0,
            driver: "snowflake".into(),
        }),
        _ => Err("This engine doesn't expose a query plan".into()),
    }
}

// ── DB-agnostic query commands ────────────────────────────────────────────────

#[tauri::command]
pub async fn pg_list_schemas(state: Db<'_>) -> Result<Vec<String>, String> {
    list_schemas(state).await
}

#[tauri::command]
pub async fn pg_list_tables(
    state: Db<'_>,
    schema: String,
) -> Result<Vec<TableInfo>, String> {
    list_tables(state, schema).await
}

/// Background pass: exact COUNT(*) for tables `pg_list_tables` returned with an
/// unknown (-1) row count. See `db::schema::table_row_counts`.
#[tauri::command]
pub async fn pg_table_row_counts(
    state: Db<'_>,
    schema: String,
    tables: Vec<String>,
) -> Result<Vec<TableRowCount>, String> {
    table_row_counts(state, schema, tables).await
}

#[tauri::command]
pub async fn pg_list_indexes(
    state: Db<'_>,
    schema: String,
    table: Option<String>,
) -> Result<Vec<IndexInfo>, String> {
    list_indexes_for(state, schema, table).await
}

#[tauri::command]
pub async fn pg_get_table_column_structure(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<Vec<ColumnStructureRow>, String> {
    get_table_column_structure(state, schema, table).await
}

/// Column structure for every table in one schema - one call instead of one per
/// table. Used by the ER diagram, which needs the whole schema up front.
#[tauri::command]
pub async fn pg_get_schema_column_structure(
    state: Db<'_>,
    schema: String,
) -> Result<Vec<TableColumnStructure>, String> {
    get_schema_column_structure(state, schema).await
}

#[tauri::command]
pub async fn pg_get_incoming_foreign_keys(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<Vec<IncomingForeignKey>, String> {
    get_incoming_foreign_keys(state, schema, table).await
}

#[tauri::command]
pub async fn pg_list_enums(
    state: Db<'_>,
    schema: String,
) -> Result<Vec<EnumInfo>, String> {
    list_enums(state, schema).await
}

#[tauri::command]
pub async fn pg_list_triggers(
    state: Db<'_>,
    schema: String,
) -> Result<Vec<TriggerInfo>, String> {
    list_triggers(state, schema).await
}

#[tauri::command]
pub async fn pg_list_sequences(
    state: Db<'_>,
    schema: String,
) -> Result<Vec<SequenceInfo>, String> {
    list_sequences(state, schema).await
}

#[tauri::command]
pub async fn pg_list_functions(
    state: Db<'_>,
    schema: String,
) -> Result<Vec<FunctionInfo>, String> {
    list_functions(state, schema).await
}

/// Functions, procedures, triggers, sequences, types and events in one schema,
/// and which of those kinds the engine has (the sidebar's Objects tab).
#[tauri::command]
pub async fn list_db_objects(
    state: Db<'_>,
    schema: String,
) -> Result<crate::db::objects::ObjectListing, String> {
    crate::db::objects::list_db_objects(state, schema).await
}

#[tauri::command]
pub async fn get_object_definition(
    state: Db<'_>,
    kind: String,
    schema: String,
    name: String,
    args: Option<String>,
    table: Option<String>,
) -> Result<String, String> {
    crate::db::objects::get_object_definition(state, kind, schema, name, args.unwrap_or_default(), table.unwrap_or_default()).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn drop_db_object(
    state: Db<'_>,
    kind: String,
    schema: String,
    name: String,
    args: Option<String>,
    table: Option<String>,
    subtype: Option<String>,
    cascade: Option<bool>,
) -> Result<String, String> {
    crate::db::objects::drop_object(
        state,
        kind,
        schema,
        name,
        args.unwrap_or_default(),
        table.unwrap_or_default(),
        subtype.unwrap_or_default(),
        cascade.unwrap_or(false),
    )
    .await
}

/// Table and view comments for one schema (the sidebar's comments setting).
#[tauri::command]
pub async fn list_object_comments(
    state: Db<'_>,
    schema: String,
) -> Result<Vec<crate::db::objects::ObjectComment>, String> {
    crate::db::objects::list_object_comments(state, schema).await
}

#[tauri::command]
pub async fn ping_db_connection(state: Db<'_>) -> Result<String, String> {
    ping_connection(state).await
}

#[tauri::command]
pub async fn pg_truncate_table(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<(), String> {
    truncate_table(state, schema, table).await
}

#[tauri::command]
pub async fn pg_drop_table(
    state: Db<'_>,
    schema: String,
    table: String,
    cascade: bool,
    // `table` (the default), `view` or `materialized_view`.
    kind: Option<String>,
) -> Result<(), String> {
    drop_table(state, schema, table, cascade, kind).await
}

/// Copy a database on the current server under a new name, structure and rows.
#[tauri::command]
pub async fn pg_clone_database(
    state: Db<'_>,
    source: String,
    target: String,
) -> Result<crate::db::admin::CloneSummary, String> {
    let conn = crate::db::connection::require_conn(&state)?;
    crate::db::admin::clone_database(&conn, &source, &target).await
}

#[tauri::command]
pub async fn get_table_ddl(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<String, String> {
    db_get_table_ddl(state, schema, table).await
}

#[tauri::command]
pub async fn get_table_ddl_on_connection(
    config: crate::db::AnyConnectionConfig,
    schema: String,
    table: String,
) -> Result<String, String> {
    crate::db::get_table_ddl_on_conn(config, schema, table).await
}

#[tauri::command]
pub async fn pg_get_table_rows(
    state: Db<'_>,
    schema: String,
    table: String,
    limit: i64,
    offset: i64,
    search: Option<String>,
    search_is_regex: Option<bool>,
    // Optional - defaults to false. Case-sensitive substring search.
    search_case_sensitive: Option<bool>,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    filters: Option<Vec<crate::db::RowFilter>>,
    // Optional - defaults to true (full metadata). Repeat fetches pass false.
    include_meta: Option<bool>,
    // Optional - defaults to true. When false, the count is skipped (total = -1)
    // and fetched separately via `pg_count_table_rows` so rows paint immediately.
    include_count: Option<bool>,
    // Multi-column sort keys (Postgres); overrides sort_column when non-empty.
    sorts: Option<Vec<crate::db::SortSpec>>,
    // Keyset (cursor) pagination anchor; absent = classic OFFSET.
    keyset: Option<crate::db::KeysetCursor>,
    // Null placement for ORDER BY ("first"/"last"); absent keeps NULLS LAST.
    // Applied on dialects with explicit null placement (Postgres, SQLite, D1/libSQL).
    nulls_order: Option<String>,
    // Optional - defaults to true. When false, a wide column is fetched whole
    // like every other column, which is what the app did before and what the
    // setting turns back on for anyone who wants it.
    preview_wide: Option<bool>,
    // The grid view this fetch is for; a newer load of the tab cancels it.
    fetch_tag: Option<crate::db::FetchTag>,
) -> Result<TableRows, String> {
    let _foreground = ForegroundFetch::begin();
    get_table_rows(
        state,
        schema,
        table,
        limit,
        offset,
        search,
        search_is_regex.unwrap_or(false),
        search_case_sensitive.unwrap_or(false),
        sort_column,
        sort_direction,
        filters,
        include_meta.unwrap_or(true),
        include_count.unwrap_or(true),
        sorts.unwrap_or_default(),
        keyset,
        nulls_order,
        preview_wide.unwrap_or(true),
        fetch_tag,
    )
    .await
}

/// Same query as `pg_get_table_rows`, packed in the compact `STRW` v1 binary
/// wire format (`row_wire.rs`) and sent via `tauri::ipc::Response` so large
/// windows skip JSON escaping in Rust and synchronous `JSON.parse` on the UI
/// thread during 120 Hz scrolling.
#[tauri::command]
pub async fn pg_get_table_rows_bin(
    state: Db<'_>,
    schema: String,
    table: String,
    limit: i64,
    offset: i64,
    search: Option<String>,
    search_is_regex: Option<bool>,
    search_case_sensitive: Option<bool>,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    filters: Option<Vec<crate::db::RowFilter>>,
    include_meta: Option<bool>,
    include_count: Option<bool>,
    sorts: Option<Vec<crate::db::SortSpec>>,
    keyset: Option<crate::db::KeysetCursor>,
    nulls_order: Option<String>,
    preview_wide: Option<bool>,
    fetch_tag: Option<crate::db::FetchTag>,
) -> Result<tauri::ipc::Response, String> {
    let _foreground = ForegroundFetch::begin();
    let rows = get_table_rows(
        state,
        schema,
        table,
        limit,
        offset,
        search,
        search_is_regex.unwrap_or(false),
        search_case_sensitive.unwrap_or(false),
        sort_column,
        sort_direction,
        filters,
        include_meta.unwrap_or(true),
        include_count.unwrap_or(true),
        sorts.unwrap_or_default(),
        keyset,
        nulls_order,
        preview_wide.unwrap_or(true),
        fetch_tag,
    )
    .await?;
    let bytes = crate::db::row_wire::encode_table_rows(&rows)?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Lightweight table landmarks for Warp Scroll's Key-Preview HUD (zero-scan
/// `pg_stats.histogram_bounds` on Postgres; index `MIN`/`MAX` fallback on
/// SQLite/MySQL). Returns `[]` whenever unavailable.
#[tauri::command]
pub async fn pg_table_landmarks(
    state: Db<'_>,
    schema: String,
    table: String,
    column: String,
    desc: Option<bool>,
    filtered: Option<bool>,
) -> Result<Vec<crate::db::landmarks::TableLandmark>, String> {
    crate::db::landmarks::table_landmarks(
        state,
        schema,
        table,
        column,
        desc.unwrap_or(false),
        filtered.unwrap_or(false),
    )
    .await
}

/// Stop the row fetches tagged with a group starting with `group_prefix`, on
/// the server too: Find in database's Stop. Postgres only (other engines do not
/// tag fetches); elsewhere nothing is running under a tag and this returns 0.
#[tauri::command]
pub async fn pg_cancel_row_fetches(state: Db<'_>, group_prefix: String) -> Result<usize, String> {
    if group_prefix.is_empty() {
        return Ok(0);
    }
    match crate::db::connection::require_pool(&state) {
        Ok(pool) => Ok(crate::db::cancel_row_fetches(&pool, &group_prefix)),
        Err(_) => Ok(0),
    }
}

/// Background row count for the main grid (see `count_table_rows`). Called
/// after `pg_get_table_rows` returns rows with `include_count: false`, so the
/// total streams in without blocking the initial paint.
#[tauri::command]
pub async fn pg_count_table_rows(
    state: Db<'_>,
    schema: String,
    table: String,
    search: Option<String>,
    search_is_regex: Option<bool>,
    // Optional - defaults to false. Mirrors the rows query's own flag.
    search_case_sensitive: Option<bool>,
    filters: Option<Vec<crate::db::RowFilter>>,
    // Optional - defaults to false. True counts a large table instead of
    // taking the planner's estimate (the "Exact row count" setting).
    exact: Option<bool>,
    // Optional. A newer count under the same key cancels this one on the
    // server (the grid passes one per tab), so typing a search doesn't leave
    // a full-table COUNT(*) running for every keystroke.
    supersede: Option<String>,
) -> Result<i64, String> {
    count_table_rows(
        state,
        schema,
        table,
        search,
        search_is_regex.unwrap_or(false),
        search_case_sensitive.unwrap_or(false),
        filters,
        exact.unwrap_or(false),
        supersede,
    )
    .await
}

/// Which text columns a search index would cover, and which have one.
#[tauri::command]
pub async fn pg_search_index_status(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<crate::db::SearchIndexStatus, String> {
    crate::db::search_index_status(state, schema, table).await
}

/// Create trigram indexes so the grid's search is an index scan.
#[tauri::command]
pub async fn pg_create_search_index(
    state: Db<'_>,
    schema: String,
    table: String,
) -> Result<Vec<String>, String> {
    crate::db::create_search_index(state, schema, table).await
}

#[tauri::command]
pub async fn pg_get_column_stats(
    state: Db<'_>,
    schema: String,
    table: String,
    column: String,
) -> Result<crate::db::ColumnStats, String> {
    crate::db::get_column_stats(state, schema, table, column).await
}

// ── Geo view (PostGIS) ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn geo_overview(
    state: Db<'_>,
) -> Result<crate::db::GeoOverview, String> {
    crate::db::geo_overview(state).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn geo_features(
    state: Db<'_>,
    schema: String,
    table: String,
    column: String,
    kind: String,
    srid: i32,
    geom_type: String,
    bbox: Option<crate::db::GeoBbox>,
    limit: i64,
    simplify: f64,
    cluster_cell: f64,
    filters: Option<Vec<crate::db::RowFilter>>,
    include_extent: bool,
) -> Result<crate::db::GeoFeatures, String> {
    crate::db::geo_features(
        state, schema, table, column, kind, srid, geom_type, bbox, limit, simplify, cluster_cell,
        filters, include_extent,
    )
    .await
}

// ── Instance Insights (PostgreSQL + MySQL monitoring dashboard) ────────────────

#[tauri::command]
pub async fn instance_version(
    state: Db<'_>,
) -> Result<crate::db::InstanceVersion, String> {
    crate::db::instance_version(state).await
}

#[tauri::command]
pub async fn instance_activity(
    state: Db<'_>,
) -> Result<crate::db::InstanceActivity, String> {
    crate::db::instance_activity(state).await
}

#[tauri::command]
pub async fn instance_state(
    state: Db<'_>,
) -> Result<crate::db::InstanceState, String> {
    crate::db::instance_state(state).await
}

#[tauri::command]
pub async fn instance_config(
    state: Db<'_>,
) -> Result<Vec<crate::db::ConfigSetting>, String> {
    crate::db::instance_config(state).await
}

/// Write one server setting (Postgres `ALTER SYSTEM`, MySQL `SET PERSIST`).
/// `value = None` resets it to the server default.
#[tauri::command]
pub async fn instance_set_config(
    state: Db<'_>,
    name: String,
    value: Option<String>,
) -> Result<crate::db::SetConfigResult, String> {
    crate::db::instance_set_config(state, name, value).await
}

/// Read-only lint pass over the connected database (Advisor tab). Catalog queries
/// only - it never reads user rows and never writes.
#[tauri::command]
pub async fn advisor_scan(
    state: Db<'_>,
) -> Result<crate::db::advisor::AdvisorReport, String> {
    let conn = crate::db::connection::require_conn(&state)?;
    crate::db::advisor::scan(&conn).await
}

#[tauri::command]
pub async fn instance_replication(
    state: Db<'_>,
) -> Result<crate::db::InstanceReplication, String> {
    crate::db::instance_replication(state).await
}

/// `queryId` (optional) names this run so `cancel_query` can target it. Omitting
/// it keeps the single-slot behaviour older callers relied on.
#[tauri::command]
pub async fn pg_execute_sql(
    state: Db<'_>,
    sql: String,
    query_id: Option<String>,
) -> Result<SqlResult, String> {
    execute_sql(state, sql, query_id).await
}

/// A shared studio's SQL (Labs: Share in a connection's menu). Read-only
/// shares go through the MCP server's own path: the access classifier first
/// (one reading statement), then the engine's read-only transaction
/// (Postgres, MySQL) or a transaction that is always rolled back (SQLite).
/// Returns the MCP tool's JSON: { columns, rows, row_count, truncated }.
#[tauri::command]
pub async fn share_execute_sql(state: Db<'_>, sql: String, read_only: bool) -> Result<String, String> {
    use crate::mcp::access;
    let conn = require_conn(&state)?;
    if read_only {
        let dialect = access::Dialect::for_driver(conn.driver());
        if access::script_level_in(dialect, &sql) > access::READ || access::statement_count(dialect, &sql) > 1 {
            return Err("This shared studio is read-only: run one SELECT, WITH, EXPLAIN or SHOW at a time.".into());
        }
    }
    crate::mcp::tools::call_tool(&conn, "execute_sql", &serde_json::json!({ "sql": sql, "max_rows": 1000 }), read_only).await
}

/// The access level a script needs on the open connection (0 read, 1 read &
/// write, 2 modify schema, 3 dangerous), by the classifier the MCP server
/// enforces. The built-in AI chat checks it before running a statement, so
/// its access setting holds the same way a local agent's does.
#[tauri::command]
pub async fn sql_access_level(state: Db<'_>, sql: String) -> Result<u8, String> {
    use crate::mcp::access;
    let dialect = require_conn(&state).map(|c| access::Dialect::for_driver(c.driver())).unwrap_or(access::Dialect::Sql);
    Ok(access::script_level_in(dialect, &sql))
}

#[tauri::command]
pub async fn pg_execute_sql_multi(
    state: Db<'_>,
    sql: String,
    query_id: Option<String>,
) -> Result<Vec<SqlResult>, String> {
    execute_sql_multi(state, sql, query_id).await
}

/// `pg_execute_sql_multi` for the SQL console: a single Postgres statement's
/// rows arrive through `on_rows` in chunks while they stream in, and the reply
/// carries none. The channel always ends with a `done` chunk, whatever the
/// engine or outcome, so the window knows every row has landed.
///
/// `keep_in_store`: the rows go to the result store under `query_id` instead
/// of through the channel, which then carries progress (Settings → Database →
/// Stream results). The window reads them with `result_window`.
#[tauri::command]
pub async fn pg_execute_sql_stream(
    state: Db<'_>,
    store: State<'_, crate::db::result_store::ResultStore>,
    sql: String,
    query_id: Option<String>,
    on_rows: tauri::ipc::Channel<crate::db::RowChunk>,
    keep_in_store: Option<bool>,
) -> Result<Vec<crate::db::StatementOutcome>, String> {
    let store_id = query_id.clone().filter(|_| keep_in_store == Some(true));
    let spool = match store_id.as_deref() {
        Some(id) => Some(store.create(id)?),
        None => None,
    };
    let mut sink = crate::db::RowSink::with_spool(on_rows, spool);
    let result = crate::db::execute_sql_script(state, sql, query_id, Some(&mut sink)).await;
    // A streamed run already sent its end marker; anything else gets one now.
    sink.end();
    // Nothing streamed (a script, a write, an engine that answers in the
    // reply) or the run failed: no stored result to keep.
    if let Some(id) = store_id.as_deref() {
        let failed = result.as_ref().map_or(true, |o| o.iter().any(|s| s.error.is_some()));
        if !sink.started() || failed {
            store.drop_result(id);
        }
    }
    result
}

/// The key a table mirror walks by: the same seek the grid's windows use
/// (`seekKeyFor` in src/lib/keyset.js), plus where it sits in a row.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)] // The view's key; its presence is what makes paging by offset exact.
pub struct MirrorSeek {
    column: String,
    sql_type: String,
    desc: bool,
    index: usize,
}

/// Rows per page while a table mirror streams. Large enough that a far link
/// is not all round trips, small enough that a page in flight holds up a
/// window the user asks for by well under a second.
const MIRROR_PAGE: i64 = 5_000;

/// Mirror pages in flight at once.
const MIRROR_PARALLEL: usize = 2;

/// How long the grid must have been quiet (no row fetch running or just
/// finished) before a mirror page starts. Opening a table or jumping fires
/// several window fetches in a row; a copy page squeezed in between them
/// shared the link with the next one and made the rows on screen slower.
const MIRROR_QUIET: std::time::Duration = std::time::Duration::from_millis(750);

/// When the last grid row fetch finished, as ms since the first one (0 = never).
static FOREGROUND_LAST_END_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static FOREGROUND_EPOCH: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

fn foreground_now_ms() -> u64 {
    FOREGROUND_EPOCH.get_or_init(std::time::Instant::now).elapsed().as_millis() as u64
}

/// Wait until no grid fetch is running and none has for MIRROR_QUIET.
async fn wait_for_quiet_grid() {
    loop {
        let busy = FOREGROUND_ROW_FETCHES.load(std::sync::atomic::Ordering::SeqCst) > 0;
        let last = FOREGROUND_LAST_END_MS.load(std::sync::atomic::Ordering::SeqCst);
        let since = foreground_now_ms().saturating_sub(last);
        if !busy && (last == 0 || since >= MIRROR_QUIET.as_millis() as u64) {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
}

/// Grid row fetches in flight (`pg_get_table_rows`). A table mirror is
/// background work sharing the same link and pool: it waits while any is
/// running, so the rows on screen never queue behind the copy.
static FOREGROUND_ROW_FETCHES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Counts one foreground fetch for as long as it lives.
struct ForegroundFetch;
impl ForegroundFetch {
    fn begin() -> Self {
        FOREGROUND_ROW_FETCHES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        ForegroundFetch
    }
}
impl Drop for ForegroundFetch {
    fn drop(&mut self) {
        FOREGROUND_LAST_END_MS.store(foreground_now_ms().max(1), std::sync::atomic::Ordering::SeqCst);
        FOREGROUND_ROW_FETCHES.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Copy a windowed table view into the result store, in its own order, so the
/// grid can read any window locally.
///
/// Scrolled deep into a large table, every window was a remote `OFFSET n`:
/// the server reads and throws away n rows first, so row 196,000 of a remote
/// table took seconds and the grid sat on skeletons labelled "slow
/// connection". This reads the same query once, a few pages at a time, and
/// spools the rows under `id` in order. The window reads whatever has landed
/// with `result_window` and fetches the rest as before. Same rows, same shape
/// (wide-column previews included): it is the grid's query, not the console's.
///
/// Returns the number of rows mirrored. Stops quietly once `id` is dropped (a
/// reload, a sort or filter change, an edit, the tab closing) or at `max_rows`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn table_mirror(
    state: Db<'_>,
    store: State<'_, crate::db::result_store::ResultStore>,
    id: String,
    schema: String,
    table: String,
    search: Option<String>,
    search_is_regex: Option<bool>,
    search_case_sensitive: Option<bool>,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    sorts: Option<Vec<crate::db::SortSpec>>,
    filters: Option<Vec<crate::db::RowFilter>>,
    nulls_order: Option<String>,
    preview_wide: Option<bool>,
    seek: MirrorSeek,
    max_rows: usize,
    page_rows: Option<i64>,
    parallel: Option<usize>,
) -> Result<usize, String> {
    use futures::StreamExt;
    let mut writer = store.create(&id)?;
    // Sized by the grid from the row width (pickMirrorPage): a page in flight
    // is what a scroll waits behind, so it is kept to a few hundred KB.
    let page_limit = page_rows.unwrap_or(MIRROR_PAGE).clamp(100, MIRROR_PAGE);
    let page_rows = page_limit as usize;
    let parallel = parallel.unwrap_or(MIRROR_PARALLEL).clamp(1, MIRROR_PARALLEL);
    let chunks = max_rows.div_ceil(page_rows).max(1);
    // Every page is addressed by its offset, which on a single-column primary
    // key is an index skip (see get_table_rows), so pages need not wait on the
    // one before them for a key: MIRROR_PARALLEL are in flight at once and
    // written in order. A far link is then bandwidth-bound instead of a round
    // trip per page. The view's order is a unique key (the mirror only starts
    // with a seek), so page k is exactly rows k*page..(k+1)*page.
    let _ = &seek;
    let fetch_page = |k: usize| {
        let state = state.clone();
        let (store, id) = (store.clone(), id.clone());
        let (schema, table) = (schema.clone(), table.clone());
        let (search, sort_column, sort_direction) = (search.clone(), sort_column.clone(), sort_direction.clone());
        let (filters, sorts, nulls_order) = (filters.clone(), sorts.clone().unwrap_or_default(), nulls_order.clone());
        async move {
            // Rows on screen first: start only once the grid has been quiet.
            wait_for_quiet_grid().await;
            // Dropped by the window: the view it mirrors is gone.
            if store.get(&id).is_none() {
                return Ok(None);
            }
            get_table_rows(
                state,
                schema,
                table,
                page_limit,
                (k * page_rows) as i64,
                search,
                search_is_regex.unwrap_or(false),
                search_case_sensitive.unwrap_or(false),
                sort_column,
                sort_direction,
                filters,
                k == 0,
                false,
                sorts,
                None,
                nulls_order,
                preview_wide.unwrap_or(true),
                None,
            )
            .await
            .map(Some)
        }
    };
    let mut pages = futures::stream::iter(0..chunks).map(fetch_page).buffered(parallel);
    let mut total = 0usize;
    let mut first = true;
    while let Some(res) = pages.next().await {
        let page = match res {
            Ok(Some(p)) => p,
            Ok(None) => return Ok(total),
            Err(e) => {
                store.drop_result(&id);
                return Err(e);
            }
        };
        if first {
            writer.start(page.columns.clone())?;
            first = false;
        }
        let take = page.rows.len().min(max_rows.saturating_sub(total));
        for row in &page.rows[..take] {
            writer.push(row)?;
        }
        total += take;
        writer.flush()?;
        if page.rows.len() < page_rows || total >= max_rows {
            break;
        }
    }
    writer.finish()?;
    Ok(total)
}

/// Rows `[start, start + count)` of a stored result, in its current order, as
/// a JSON array of row arrays (sent as stored, never re-encoded).
#[tauri::command]
pub async fn result_window(
    store: State<'_, crate::db::result_store::ResultStore>,
    id: String,
    start: usize,
    count: usize,
) -> Result<tauri::ipc::Response, String> {
    let result = store.get(&id).ok_or("This result is no longer available. Run the query again.")?;
    let text = tauri::async_runtime::spawn_blocking(move || result.read_window(start, count))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(text))
}

/// Sort a stored result by a column (typed by the column's database type), or
/// back to the order it streamed in with `column: null`.
#[tauri::command]
pub async fn result_sort(
    store: State<'_, crate::db::result_store::ResultStore>,
    id: String,
    column: Option<usize>,
    desc: bool,
) -> Result<(), String> {
    let result = store.get(&id).ok_or("This result is no longer available. Run the query again.")?;
    tauri::async_runtime::spawn_blocking(move || result.sort(column, desc))
        .await
        .map_err(|e| e.to_string())?
}

/// A line from the dev-only frame probe (src/lib/perf-probe.js) into the log.
#[tauri::command]
pub fn perf_log(line: String) {
    log::info!("perf: {line}");
}

/// Forget a stored result (its tab ran again or closed); its file goes with it.
#[tauri::command]
pub fn result_drop(store: State<'_, crate::db::result_store::ResultStore>, id: String) {
    store.drop_result(&id);
}

/// Execute SQL against an arbitrary saved connection without switching the
/// global active connection. Used by Data Diff for cross-host comparisons.
#[tauri::command]
pub async fn execute_sql_on_connection(
    config: crate::db::AnyConnectionConfig,
    sql: String,
) -> Result<SqlResult, String> {
    crate::db::execute_sql_on_conn(config, &sql).await
}

/// List schemas for a saved connection without switching the active connection.
#[tauri::command]
pub async fn list_schemas_on_connection(
    config: crate::db::AnyConnectionConfig,
) -> Result<Vec<String>, String> {
    crate::db::list_schemas_on_conn(config).await
}

/// List table names for a saved connection + schema without switching the active connection.
#[tauri::command]
pub async fn list_tables_on_connection(
    config: crate::db::AnyConnectionConfig,
    schema: String,
) -> Result<Vec<String>, String> {
    crate::db::list_tables_on_conn(config, schema).await
}

/// Run a DDL statement outside a transaction (required for CREATE/DROP DATABASE etc.).
#[tauri::command]
pub async fn pg_execute_ddl(state: Db<'_>, sql: String) -> Result<(), String> {
    execute_ddl(state, sql).await
}

#[tauri::command]
pub async fn pg_update_table_cell(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_key: HashMap<String, Value>,
    column: String,
    value: Value,
) -> Result<(), String> {
    update_table_cell(state, schema, table, primary_key, column, value).await
}

/// Load one cell in full - the value a browse page deliberately did not fetch.
#[tauri::command]
pub async fn pg_fetch_cell_value(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_key: HashMap<String, Value>,
    column: String,
    max_bytes: Option<i64>,
) -> Result<crate::db::CellValueResult, String> {
    fetch_cell_value(state, schema, table, primary_key, column, max_bytes).await
}

#[tauri::command]
pub async fn pg_delete_table_row(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_key: HashMap<String, Value>,
) -> Result<(), String> {
    delete_table_row(state, schema, table, primary_key).await
}

#[tauri::command]
pub async fn pg_delete_table_rows(
    state: Db<'_>,
    schema: String,
    table: String,
    primary_keys: Vec<HashMap<String, Value>>,
) -> Result<u64, String> {
    delete_table_rows(state, schema, table, primary_keys).await
}

/// Staged grid changes as one transaction (Postgres, MySQL, SQLite) - see `apply_table_changes`.
#[tauri::command]
pub async fn pg_apply_table_changes(
    state: Db<'_>,
    schema: String,
    table: String,
    updates: Vec<RowUpdate>,
    deletes: Vec<HashMap<String, Value>>,
    insert: Option<HashMap<String, Value>>,
) -> Result<ApplyChangesResult, String> {
    apply_table_changes(state, schema, table, updates, deletes, insert).await
}

#[tauri::command]
pub async fn pg_insert_table_row(
    state: Db<'_>,
    schema: String,
    table: String,
    values: HashMap<String, Value>,
) -> Result<InsertRowResult, String> {
    insert_table_row(state, schema, table, values).await
}

// ── Cancel running query ──────────────────────────────────────────────────────

/// Cancel one running query by the `queryId` it was started with. Without an id,
/// cancels every query in flight (the old whole-app "stop" behaviour).
#[tauri::command]
pub async fn cancel_query(
    state: Db<'_>,
    query_id: Option<String>,
) -> Result<(), String> {
    log::info!("cancel_query: {}", query_id.as_deref().unwrap_or("(all)"));
    if let Ok(mut map) = state.cancels.lock() {
        match query_id {
            Some(id) => {
                if let Some(tx) = map.remove(&id) {
                    let _ = tx.send(());
                }
            }
            None => {
                for (_, tx) in map.drain() {
                    let _ = tx.send(());
                }
            }
        }
    }
    Ok(())
}

// ── Saved connections ─────────────────────────────────────────────────────────

/// The durable saved-connections payload, or `null` before the first write.
#[tauri::command(async)]
pub fn connections_store_read(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::connection_store::read(&dir)
}

#[tauri::command(async)]
pub fn connections_store_write(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    crate::connection_store::write(&dir, &json)
}

// ── License ───────────────────────────────────────────────────────────────────

// `async` so the first call (device fingerprint, cache read) runs off the main
// thread instead of blocking the UI during startup. Pro comes from the
// signed-in account only (see account::license_status).
#[tauri::command(async)]
pub fn check_license_status(app: tauri::AppHandle) -> crate::license::LicenseStatus {
    match app.path().app_data_dir() {
        Ok(dir) => crate::account::license_status(&dir),
        Err(e) => crate::license::LicenseStatus::Error {
            message: e.to_string(),
        },
    }
}

// ── Sample database ────────────────────────────────────────────────────────────

/// Ensures the bundled sample SQLite database exists in the app data directory.
/// Creates and seeds it on first call; subsequent calls are a no-op.
/// Returns the absolute path to the database file.
#[tauri::command]
pub async fn init_sample_db(app: tauri::AppHandle) -> Result<String, String> {
    use sqlx::sqlite::SqlitePoolOptions;

    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&data_dir).map_err(|e| e.to_string())?;

    let db_path = data_dir.join("sample.db");
    let db_path_str = db_path.to_string_lossy().to_string();

    if db_path.exists() {
        return Ok(db_path_str);
    }

    let url = format!("sqlite:{}", db_path_str);
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .map_err(|e| e.to_string())?;

    seed_sample_database(&pool).await?;
    pool.close().await;

    Ok(db_path_str)
}

// ── Autostart ─────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn enable_autostart(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().enable().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn disable_autostart(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().disable().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_autostart_status(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    // Reads a file on macOS and Linux and the registry on Windows; kept off the async workers anyway.
    tokio::task::spawn_blocking(move || app.autolaunch().is_enabled().map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

async fn seed_sample_database(pool: &sqlx::SqlitePool) -> Result<(), String> {
    let stmts: &[&str] = &[
        // ── Schema ───────────────────────────────────────────────────────────
        "PRAGMA foreign_keys = ON",
        "CREATE TABLE IF NOT EXISTS users (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT    NOT NULL,
            email      TEXT    UNIQUE NOT NULL,
            country    TEXT,
            created_at TEXT    DEFAULT (datetime('now'))
        )",
        "CREATE TABLE IF NOT EXISTS categories (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            name        TEXT NOT NULL,
            description TEXT
        )",
        "CREATE TABLE IF NOT EXISTS products (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            category_id INTEGER REFERENCES categories(id),
            name        TEXT    NOT NULL,
            price       REAL    NOT NULL,
            stock       INTEGER NOT NULL DEFAULT 0,
            description TEXT
        )",
        "CREATE TABLE IF NOT EXISTS orders (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    INTEGER REFERENCES users(id),
            status     TEXT NOT NULL DEFAULT 'pending',
            total      REAL NOT NULL,
            created_at TEXT DEFAULT (datetime('now'))
        )",
        "CREATE TABLE IF NOT EXISTS order_items (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            order_id   INTEGER REFERENCES orders(id),
            product_id INTEGER REFERENCES products(id),
            quantity   INTEGER NOT NULL,
            unit_price REAL    NOT NULL
        )",
        // ── Seed: categories ─────────────────────────────────────────────────
        "INSERT INTO categories (name, description) VALUES
            ('Electronics',   'Gadgets, devices, and accessories'),
            ('Clothing',       'Apparel for all seasons'),
            ('Books',          'Fiction, non-fiction, and technical titles'),
            ('Home & Garden',  'Everything for your living space'),
            ('Sports',         'Gear and equipment for active lifestyles')",
        // ── Seed: users ───────────────────────────────────────────────────────
        "INSERT INTO users (name, email, country, created_at) VALUES
            ('Alice Martin',    'alice@example.com',   'US', '2024-01-10 08:00:00'),
            ('Bob Chen',        'bob@example.com',     'CN', '2024-01-15 09:30:00'),
            ('Clara Smith',     'clara@example.com',   'GB', '2024-02-01 10:00:00'),
            ('David Nguyen',    'david@example.com',   'VN', '2024-02-14 11:00:00'),
            ('Eva Rossi',       'eva@example.com',     'IT', '2024-03-01 12:00:00'),
            ('Frank Müller',    'frank@example.com',   'DE', '2024-03-20 13:00:00'),
            ('Grace Kim',       'grace@example.com',   'KR', '2024-04-05 14:00:00'),
            ('Hiro Tanaka',     'hiro@example.com',    'JP', '2024-04-18 15:00:00'),
            ('Isabel Ferreira', 'isabel@example.com',  'BR', '2024-05-02 16:00:00'),
            ('James Okafor',    'james@example.com',   'NG', '2024-05-19 17:00:00'),
            ('Karen Lee',       'karen@example.com',   'US', '2024-06-01 08:00:00'),
            ('Luca Bianchi',    'luca@example.com',    'IT', '2024-06-15 09:00:00'),
            ('Maria Garcia',    'maria@example.com',   'ES', '2024-07-01 10:00:00'),
            ('Noah Wilson',     'noah@example.com',    'AU', '2024-07-20 11:00:00'),
            ('Olivia Patel',    'olivia@example.com',  'IN', '2024-08-05 12:00:00')",
        // ── Seed: products ───────────────────────────────────────────────────
        "INSERT INTO products (category_id, name, price, stock, description) VALUES
            (1, 'Wireless Headphones',     89.99,  42, 'Over-ear noise-cancelling headphones'),
            (1, 'USB-C Hub 7-in-1',        34.99, 120, 'Expand your laptop ports'),
            (1, 'Mechanical Keyboard',    109.00,  55, 'Tactile switches, RGB backlight'),
            (1, 'Webcam 1080p',            49.99,  88, 'Crystal-clear video calls'),
            (1, 'Portable SSD 1TB',        79.99,  30, 'Fast NVMe external storage'),
            (2, 'Classic T-Shirt',         19.99, 200, 'Comfortable everyday cotton tee'),
            (2, 'Slim-Fit Jeans',          49.99,  75, 'Modern cut, stretch denim'),
            (2, 'Hoodie - Charcoal',       39.99,  60, 'Warm fleece-lined pullover'),
            (2, 'Running Shorts',          24.99, 110, 'Lightweight moisture-wicking'),
            (3, 'Clean Code',              35.00,  40, 'Robert C. Martin - software craftsmanship'),
            (3, 'The Pragmatic Programmer',33.00,  38, 'Hunt & Thomas - timeless dev advice'),
            (3, 'Designing Data-Intensive', 55.00,  25, 'Martin Kleppmann - distributed systems'),
            (4, 'Succulent Plant Set',     22.00,  90, 'Set of 4 low-maintenance succulents'),
            (4, 'Ceramic Pour-Over Kit',   45.00,  35, 'Elegant coffee brewing set'),
            (4, 'LED Desk Lamp',           38.50,  68, 'Adjustable colour temperature'),
            (5, 'Yoga Mat Pro',            28.00,  50, 'Non-slip 6mm thickness'),
            (5, 'Resistance Bands Set',    18.00,  95, 'Five resistance levels'),
            (5, 'Water Bottle 1L',         15.99, 140, 'BPA-free insulated stainless'),
            (5, 'Jump Rope Speed',         12.00,  80, 'Ball-bearing handles'),
            (1, 'Smart LED Strip 5m',      25.99,  65, 'Wi-Fi, 16M colours, app-controlled')",
        // ── Seed: orders ─────────────────────────────────────────────────────
        "INSERT INTO orders (user_id, status, total, created_at) VALUES
            ( 1, 'delivered',  124.98, '2024-03-05 10:00:00'),
            ( 2, 'delivered',   34.99, '2024-03-12 11:30:00'),
            ( 3, 'shipped',    188.99, '2024-04-01 09:00:00'),
            ( 4, 'delivered',   19.99, '2024-04-10 14:00:00'),
            ( 5, 'processing',  68.00, '2024-05-02 16:00:00'),
            ( 6, 'pending',     55.00, '2024-05-20 08:00:00'),
            ( 7, 'delivered',  149.98, '2024-06-01 12:00:00'),
            ( 8, 'cancelled',   35.00, '2024-06-15 10:00:00'),
            ( 9, 'shipped',     84.99, '2024-07-01 11:00:00'),
            (10, 'delivered',   46.00, '2024-07-18 15:00:00'),
            (11, 'delivered',   63.98, '2024-08-01 09:00:00'),
            (12, 'processing', 109.00, '2024-08-10 14:00:00'),
            (13, 'pending',     22.00, '2024-08-20 10:00:00'),
            (14, 'shipped',    118.49, '2024-08-25 13:00:00'),
            (15, 'delivered',   43.99, '2024-09-01 08:00:00')",
        // ── Seed: order_items ────────────────────────────────────────────────
        "INSERT INTO order_items (order_id, product_id, quantity, unit_price) VALUES
            ( 1,  1, 1,  89.99),
            ( 1,  2, 1,  34.99),
            ( 2,  2, 1,  34.99),
            ( 3,  3, 1, 109.00),
            ( 3,  4, 1,  49.99),
            ( 3,  5, 1,  79.99),
            ( 4,  6, 1,  19.99),
            ( 5, 10, 1,  35.00),
            ( 5, 16, 1,  28.00),
            ( 6, 12, 1,  55.00),
            ( 7,  1, 1,  89.99),
            ( 7,  9, 1,  24.99),
            ( 7, 18, 2,  15.99),
            ( 8, 10, 1,  35.00),
            ( 9,  1, 1,  89.99),
            (10, 13, 1,  22.00),
            (10, 17, 1,  18.00),
            (10, 19, 1,   6.00),
            (11,  6, 1,  19.99),
            (11,  9, 1,  24.99),
            (11, 18, 1,  18.00),
            (12,  3, 1, 109.00),
            (13, 13, 1,  22.00),
            (14,  1, 1,  89.99),
            (14,  4, 1,  49.99),
            (15,  7, 1,  49.99),
            (15, 19, 2,  12.00)",
    ];

    let mut tx = pool.begin().await.map_err(|e| e.to_string())?;
    for stmt in stmts {
        sqlx::query(stmt)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Seed error: {e}"))?;
    }
    tx.commit().await.map_err(|e| e.to_string())?;
    Ok(())
}


/// Turn the window's native translucency on or off - the Glass themes.
///
/// macOS: an `NSVisualEffectView` behind the (transparent) webview, using the
/// Sidebar material - the frosted desktop-behind look of Finder's sidebar - in
/// the appearance the theme asks for, kept active whether or not the window
/// has focus. The page
/// then paints translucent surfaces over it. Off restores the opaque surface.
/// Other platforms keep an opaque window; the Glass palettes still apply.
#[tauri::command]
pub fn set_window_glass(window: tauri::WebviewWindow, enabled: bool, dark: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::window::{Color, Effect, EffectState, EffectsBuilder};
        let theme = if dark { tauri::Theme::Dark } else { tauri::Theme::Light };
        if enabled {
            // The material takes its light/dark look from the window's
            // appearance. Drop the old effect view first: switching Glass Dark
            // to Glass Light otherwise kept the dark material's view in place.
            let _ = window.set_effects(None);
            window.set_theme(Some(theme)).map_err(|e| e.to_string())?;
            window
                .set_effects(
                    EffectsBuilder::new()
                        .effect(Effect::Sidebar)
                        // Follow native macOS active/inactive material dimming
                        // just like Finder and system windows.
                        .state(EffectState::FollowsWindowActiveState)
                        .build(),
                )
                .map_err(|e| e.to_string())?;
            window.set_background_color(Some(Color(0, 0, 0, 0))).map_err(|e| e.to_string())?;
        } else {
            window.set_effects(None).map_err(|e| e.to_string())?;
            window.set_theme(None).map_err(|e| e.to_string())?;
            let surface = crate::surface_for_theme(theme);
            window.set_background_color(Some(surface)).map_err(|e| e.to_string())?;
        }
    }
    #[cfg(target_os = "windows")]
    {
        use tauri::window::{Effect, EffectsBuilder};
        let theme = if dark { tauri::Theme::Dark } else { tauri::Theme::Light };
        if enabled {
            let _ = window.set_theme(Some(theme));
            let _ = window.set_effects(EffectsBuilder::new().effect(Effect::Mica).build());
        } else {
            let _ = window.set_effects(None);
            let _ = window.set_theme(None);
            let surface = crate::surface_for_theme(theme);
            let _ = window.set_background_color(Some(surface));
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = (window, enabled, dark);
    Ok(())
}

/// D1 Time Travel: the bookmark for now, or for the moment nearest `timestamp`.
#[tauri::command]
pub async fn d1_bookmark(state: Db<'_>, timestamp: Option<String>) -> Result<String, String> {
    match require_conn(&state)? {
        ActiveConnection::D1(cfg) => crate::db::d1::bookmark(&cfg, timestamp.as_deref()).await,
        _ => Err("Time Travel is a Cloudflare D1 feature.".into()),
    }
}

/// D1 Time Travel: rewind the database to a bookmark; returns the previous one.
#[tauri::command]
pub async fn d1_restore(state: Db<'_>, bookmark: String) -> Result<String, String> {
    match require_conn(&state)? {
        ActiveConnection::D1(cfg) => crate::db::d1::restore(&cfg, &bookmark).await,
        _ => Err("Time Travel is a Cloudflare D1 feature.".into()),
    }
}


/// Write a result as a Parquet file, through an in-memory DuckDB (bundled, so
/// nothing is needed on the machine). `types` per column: BIGINT, DOUBLE,
/// BOOLEAN or VARCHAR, inferred by the page from the values.
#[tauri::command]
pub async fn export_parquet(
    path: String,
    columns: Vec<String>,
    types: Vec<String>,
    rows: Vec<Vec<serde_json::Value>>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_parquet(&path, &columns, &types, &rows))
        .await
        .map_err(|e| e.to_string())?
}

fn write_parquet(
    path: &str,
    columns: &[String],
    types: &[String],
    rows: &[Vec<serde_json::Value>],
) -> Result<(), String> {
    use ::duckdb::types::Value as V;
    if columns.is_empty() {
        return Err("Nothing to export: the result has no columns.".into());
    }
    let ty = |i: usize| match types.get(i).map(|t| t.to_ascii_uppercase()) {
        Some(t) if t == "BIGINT" || t == "DOUBLE" || t == "BOOLEAN" => t,
        _ => "VARCHAR".to_string(),
    };
    let ident = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
    let conn = ::duckdb::Connection::open_in_memory().map_err(|e| e.to_string())?;
    // Parquet is a DuckDB extension. The bundled build doesn't compile it in
    // (it doubles the C++ build); DuckDB fetches it once and keeps it in its
    // own cache, so later exports work offline.
    conn.execute_batch("INSTALL parquet; LOAD parquet;").map_err(|e| {
        format!("Parquet needs DuckDB's parquet extension, downloaded once from extensions.duckdb.org: {e}")
    })?;
    let cols = columns
        .iter()
        .enumerate()
        .map(|(i, c)| format!("{} {}", ident(c), ty(i)))
        .collect::<Vec<_>>()
        .join(", ");
    conn.execute_batch(&format!("CREATE TABLE t ({cols})"))
        .map_err(|e| e.to_string())?;
    {
        let mut app = conn.appender("t").map_err(|e| e.to_string())?;
        for row in rows {
            let vals: Vec<V> = (0..columns.len())
                .map(|i| {
                    let v = row.get(i).unwrap_or(&serde_json::Value::Null);
                    match (ty(i).as_str(), v) {
                        (_, serde_json::Value::Null) => V::Null,
                        ("BIGINT", serde_json::Value::Number(n)) => {
                            n.as_i64().map(V::BigInt).unwrap_or(V::Null)
                        }
                        ("DOUBLE", serde_json::Value::Number(n)) => {
                            n.as_f64().map(V::Double).unwrap_or(V::Null)
                        }
                        ("BOOLEAN", serde_json::Value::Bool(b)) => V::Boolean(*b),
                        (_, serde_json::Value::String(s)) => V::Text(s.clone()),
                        (_, other) => V::Text(other.to_string()),
                    }
                })
                .collect();
            app.append_row(::duckdb::appender_params_from_iter(vals))
                .map_err(|e| e.to_string())?;
        }
        app.flush().map_err(|e| e.to_string())?;
    }
    conn.execute_batch(&format!(
        "COPY t TO '{}' (FORMAT PARQUET, COMPRESSION ZSTD)",
        path.replace('\'', "''")
    ))
    .map_err(|e| format!("Couldn't write the Parquet file: {e}"))?;
    Ok(())
}

/// What a title-bar double-click does, the way every Mac app does it: the
/// System Settings choice "Double-click a window's title bar to" (Desktop &
/// Dock), stored as `AppleActionOnDoubleClick` = `Maximize` (Zoom), `Fill`,
/// `Minimize` or `None`. Tauri's drag-region script always zoomed instead, so a
/// Mac set to minimize, or to do nothing, still got the zoom animation.
///
/// Runs AppKit's own `performZoom:` / `performMiniaturize:`, so the animation is
/// the system's. Elsewhere it toggles maximize, which is what Windows and the
/// Linux desktops do on a title-bar double-click.
#[tauri::command]
pub fn title_bar_double_click(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let ns_window = window.ns_window().map_err(|e| e.to_string())? as usize;
        window
            .run_on_main_thread(move || unsafe { mac_title_bar_double_click(ns_window as *mut std::ffi::c_void) })
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(not(target_os = "macos"))]
    {
        if !window.is_resizable().unwrap_or(true) {
            return Ok(());
        }
        let result = if window.is_maximized().unwrap_or(false) { window.unmaximize() } else { window.maximize() };
        result.map_err(|e| e.to_string())
    }
}

/// `AppleActionOnDoubleClick` from the global domain, or `None` when unset.
#[cfg(target_os = "macos")]
unsafe fn mac_double_click_action() -> Option<String> {
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::msg_send;
    let defaults_cls = AnyClass::get(c"NSUserDefaults")?;
    let string_cls = AnyClass::get(c"NSString")?;
    let defaults: *mut AnyObject = msg_send![defaults_cls, standardUserDefaults];
    if defaults.is_null() {
        return None;
    }
    let key: *mut AnyObject = msg_send![string_cls, stringWithUTF8String: c"AppleActionOnDoubleClick".as_ptr()];
    let value: *mut AnyObject = msg_send![defaults, stringForKey: key];
    if !value.is_null() {
        let utf8: *const std::ffi::c_char = msg_send![value, UTF8String];
        if !utf8.is_null() {
            return Some(std::ffi::CStr::from_ptr(utf8).to_string_lossy().into_owned());
        }
    }
    // Before macOS 10.11 the only choice was "minimize" (a bool).
    let old_key: *mut AnyObject = msg_send![string_cls, stringWithUTF8String: c"AppleMiniaturizeOnDoubleClick".as_ptr()];
    let minimize: bool = msg_send![defaults, boolForKey: old_key];
    minimize.then(|| "Minimize".to_string())
}

#[cfg(target_os = "macos")]
unsafe fn mac_title_bar_double_click(ns_window: *mut std::ffi::c_void) {
    use objc2::runtime::AnyObject;
    use objc2::msg_send;
    let win = ns_window as *mut AnyObject;
    if win.is_null() {
        return;
    }
    let nil: *mut AnyObject = std::ptr::null_mut();
    match mac_double_click_action().as_deref() {
        Some("None") => {}
        Some("Minimize") => {
            let _: () = msg_send![win, performMiniaturize: nil];
        }
        // "Maximize" is the Zoom choice and the default. "Fill" (macOS 15)
        // fills the screen, which is what zoom does for this window too.
        _ => {
            let _: () = msg_send![win, performZoom: nil];
        }
    }
}
