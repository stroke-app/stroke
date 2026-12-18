//! The mobile companion's HTTP API (`/api/v1/*`). See `mobile/mod.rs`.
//!
//! Every route but `/info` and `/pair` needs `Authorization: Bearer <device
//! token>`. Requests that carry an `Origin` header are refused: the phone app
//! sends none, and a web page on the network has no business here.

use axum::{
    extract::{Query, Request, State},
    http::{header, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::oneshot;

use super::{DeviceInfo, Registry};
use crate::db::connection::Db;
use crate::db::DbState;
use crate::mcp::McpState;

/// Rows per page the phone may ask for.
const MAX_PAGE: i64 = 200;
/// Longest text value sent to the phone; the rest stays on the computer.
const MAX_CELL_CHARS: usize = 4000;
/// Tables per row-count request.
const MAX_COUNT_TABLES: usize = 100;

pub struct Ctx<R: Runtime> {
    app: AppHandle<R>,
    registry: Arc<Mutex<Registry>>,
}

impl<R: Runtime> Clone for Ctx<R> {
    fn clone(&self) -> Self {
        Self { app: self.app.clone(), registry: Arc::clone(&self.registry) }
    }
}

impl<R: Runtime> Ctx<R> {
    pub fn new(app: AppHandle<R>, registry: Arc<Mutex<Registry>>) -> Self {
        Self { app, registry }
    }
}

/// An error the phone shows as is.
pub struct ApiError(StatusCode, String);

impl ApiError {
    fn bad(msg: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, msg.into())
    }
    fn db(msg: impl Into<String>) -> Self {
        Self(StatusCode::UNPROCESSABLE_ENTITY, msg.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

type ApiResult<T> = Result<Json<T>, ApiError>;

pub fn router<R: Runtime>(ctx: Ctx<R>) -> Router {
    let authed = Router::new()
        .route("/api/v1/session", get(session::<R>))
        .route("/api/v1/connect", post(connect::<R>))
        .route("/api/v1/schemas", get(schemas::<R>))
        .route("/api/v1/tables", get(tables::<R>))
        .route("/api/v1/row-counts", post(row_counts::<R>))
        .route("/api/v1/rows", post(rows::<R>))
        .route_layer(middleware::from_fn_with_state(ctx.clone(), require_device::<R>));
    Router::new()
        .route("/api/v1/info", get(info))
        .route("/api/v1/pair", post(pair::<R>))
        .merge(authed)
        .layer(middleware::from_fn(refuse_browsers))
        .with_state(ctx)
}

pub async fn serve<R: Runtime>(listener: tokio::net::TcpListener, ctx: Ctx<R>, shutdown: oneshot::Receiver<()>) {
    let app = router(ctx);
    if let Err(e) = axum::serve(listener, app)
        .with_graceful_shutdown(async {
            shutdown.await.ok();
        })
        .await
    {
        eprintln!("[mobile] server error: {e}");
    }
}

async fn refuse_browsers(req: Request, next: Next) -> Response {
    if req.headers().contains_key(header::ORIGIN) {
        return ApiError(StatusCode::FORBIDDEN, "Browsers can't use this server.".into()).into_response();
    }
    next.run(req).await
}

async fn require_device<R: Runtime>(State(ctx): State<Ctx<R>>, mut req: Request, next: Next) -> Response {
    let token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("")
        .trim()
        .to_string();
    let device = ctx.registry.lock().ok().and_then(|mut r| r.authenticate(&token));
    match device {
        Some(d) => {
            req.extensions_mut().insert(d);
            next.run(req).await
        }
        None => ApiError(StatusCode::UNAUTHORIZED, "This phone isn't paired with Stroke any more. Pair it again.".into()).into_response(),
    }
}

// ── Unauthenticated ──────────────────────────────────────────────────────────

async fn info() -> Json<Value> {
    Json(json!({ "app": "stroke", "version": env!("CARGO_PKG_VERSION"), "api": 1 }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairBody {
    code: String,
    device_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PairReply {
    token: String,
    device_id: String,
    host_name: String,
}

async fn pair<R: Runtime>(State(ctx): State<Ctx<R>>, Json(body): Json<PairBody>) -> ApiResult<PairReply> {
    let mut r = ctx.registry.lock().map_err(|e| ApiError::db(e.to_string()))?;
    r.redeem(&body.code, std::time::Instant::now())
        .map_err(|e| ApiError(StatusCode::FORBIDDEN, e.message()))?;
    let (device, token) = r.add_device(&body.device_name).map_err(ApiError::db)?;
    drop(r);
    super::emit_paired(&DeviceInfo::from(&device));
    Ok(Json(PairReply { token, device_id: device.id, host_name: super::host_name() }))
}

// ── Session and connections ──────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionReply {
    host_name: String,
    version: &'static str,
    device_name: String,
    connections: Vec<crate::mcp::ConnMeta>,
    active_id: Option<String>,
    connected: bool,
}

fn active_id<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let mcp = app.try_state::<McpState>()?;
    let id = mcp.active_conn_id.lock().ok()?.clone();
    id
}

fn is_connected<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<DbState>().is_some_and(|s| s.conn.lock().map(|c| c.is_some()).unwrap_or(false))
}

async fn session<R: Runtime>(State(ctx): State<Ctx<R>>, Extension(device): Extension<DeviceInfo>) -> ApiResult<SessionReply> {
    let connections = ctx
        .app
        .try_state::<McpState>()
        .and_then(|m| m.connections.lock().ok().map(|c| c.clone()))
        .unwrap_or_default();
    let connected = is_connected(&ctx.app);
    Ok(Json(SessionReply {
        host_name: super::host_name(),
        version: env!("CARGO_PKG_VERSION"),
        device_name: device.name,
        connections,
        active_id: if connected { active_id(&ctx.app) } else { None },
        connected,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectBody {
    id: String,
}

async fn connect<R: Runtime>(
    State(ctx): State<Ctx<R>>,
    Extension(device): Extension<DeviceInfo>,
    Json(body): Json<ConnectBody>,
) -> ApiResult<Value> {
    let known = ctx
        .app
        .try_state::<McpState>()
        .and_then(|m| m.connections.lock().ok().map(|c| c.iter().any(|c| c.id == body.id)))
        .unwrap_or(false);
    if !known {
        return Err(ApiError(StatusCode::NOT_FOUND, "That connection isn't saved in Stroke any more.".into()));
    }
    let already = is_connected(&ctx.app) && active_id(&ctx.app).as_deref() == Some(body.id.as_str());
    if !already {
        super::request_connect(&body.id, &device.name).await.map_err(ApiError::db)?;
    }
    Ok(Json(json!({ "activeId": body.id })))
}

/// The front pool, after checking the phone and the computer agree on which
/// database it is: the person at the computer can switch at any time.
fn front_for<'a, R: Runtime>(app: &'a AppHandle<R>, expected: Option<&str>) -> Result<Db<'a>, ApiError> {
    if !is_connected(app) {
        return Err(ApiError(StatusCode::CONFLICT, "Stroke isn't connected to a database.".into()));
    }
    if let Some(expected) = expected {
        if active_id(app).as_deref() != Some(expected) {
            return Err(ApiError(StatusCode::CONFLICT, "Stroke on your computer switched to another database.".into()));
        }
    }
    let state = app.try_state::<DbState>().ok_or_else(|| ApiError::db("Stroke isn't ready."))?;
    Ok(Db::front(state))
}

// ── Catalog ──────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnQuery {
    connection_id: Option<String>,
    schema: Option<String>,
}

async fn schemas<R: Runtime>(State(ctx): State<Ctx<R>>, Query(q): Query<ConnQuery>) -> ApiResult<Value> {
    let db = front_for(&ctx.app, q.connection_id.as_deref())?;
    let schemas = crate::db::list_schemas(db).await.map_err(ApiError::db)?;
    Ok(Json(json!({ "schemas": schemas })))
}

async fn tables<R: Runtime>(State(ctx): State<Ctx<R>>, Query(q): Query<ConnQuery>) -> ApiResult<Value> {
    let schema = q.schema.ok_or_else(|| ApiError::bad("Missing schema."))?;
    let db = front_for(&ctx.app, q.connection_id.as_deref())?;
    let tables = crate::db::list_tables(db, schema).await.map_err(ApiError::db)?;
    Ok(Json(json!({ "tables": tables })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CountsBody {
    connection_id: Option<String>,
    schema: String,
    tables: Vec<String>,
}

async fn row_counts<R: Runtime>(State(ctx): State<Ctx<R>>, Json(body): Json<CountsBody>) -> ApiResult<Value> {
    if body.tables.len() > MAX_COUNT_TABLES {
        return Err(ApiError::bad(format!("Ask for at most {MAX_COUNT_TABLES} tables at a time.")));
    }
    let db = front_for(&ctx.app, body.connection_id.as_deref())?;
    let counts = crate::db::table_row_counts(db, body.schema, body.tables).await.map_err(ApiError::db)?;
    Ok(Json(json!({ "counts": counts })))
}

// ── Rows ─────────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RowsBody {
    connection_id: Option<String>,
    schema: String,
    table: String,
    #[serde(default)]
    offset: i64,
    limit: Option<i64>,
    search: Option<String>,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    // No `filters`: Stroke's filter layer has a raw-SQL operator, and this API
    // promises read-only. Unknown fields are refused rather than ignored.
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ColumnOut {
    name: String,
    data_type: String,
    nullable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RowsReply {
    columns: Vec<ColumnOut>,
    rows: Vec<Vec<Value>>,
    total: i64,
    primary_key: Vec<String>,
    query_ms: u64,
    /// Columns sent as a size preview rather than their value (very wide ones).
    preview_columns: Vec<String>,
    /// Some text was cut to MAX_CELL_CHARS.
    truncated: bool,
}

/// Cut long text so one huge cell can't fill the phone's memory.
fn clip(v: Value, truncated: &mut bool) -> Value {
    match v {
        Value::String(s) if s.chars().count() > MAX_CELL_CHARS => {
            *truncated = true;
            let mut cut: String = s.chars().take(MAX_CELL_CHARS).collect();
            cut.push('…');
            Value::String(cut)
        }
        Value::Object(_) | Value::Array(_) => {
            let text = v.to_string();
            if text.chars().count() > MAX_CELL_CHARS {
                *truncated = true;
                let mut cut: String = text.chars().take(MAX_CELL_CHARS).collect();
                cut.push('…');
                Value::String(cut)
            } else {
                v
            }
        }
        other => other,
    }
}

async fn rows<R: Runtime>(State(ctx): State<Ctx<R>>, Json(body): Json<RowsBody>) -> ApiResult<RowsReply> {
    let limit = body.limit.unwrap_or(50).clamp(1, MAX_PAGE);
    let offset = body.offset.max(0);
    let sort_direction = match body.sort_direction.as_deref() {
        None => None,
        Some(d) if d.eq_ignore_ascii_case("asc") || d.eq_ignore_ascii_case("desc") => Some(d.to_ascii_lowercase()),
        Some(_) => return Err(ApiError::bad("sortDirection is asc or desc.")),
    };
    let search = body.search.filter(|s| !s.trim().is_empty());
    let db = front_for(&ctx.app, body.connection_id.as_deref())?;
    let page = crate::db::get_table_rows(
        db,
        body.schema,
        body.table,
        limit,
        offset,
        search,
        false,
        false,
        body.sort_column.filter(|c| !c.is_empty()),
        sort_direction,
        None,
        true,
        true,
        Vec::new(),
        None,
        None,
        true,
        None,
    )
    .await
    .map_err(ApiError::db)?;
    let mut truncated = false;
    let rows = page
        .rows
        .into_iter()
        .map(|row| row.into_iter().map(|v| clip(v, &mut truncated)).collect())
        .collect();
    Ok(Json(RowsReply {
        columns: page
            .columns
            .into_iter()
            .map(|c| ColumnOut { name: c.name, data_type: c.data_type, nullable: c.nullable })
            .collect(),
        rows,
        total: page.total,
        primary_key: page.primary_key,
        query_ms: page.query_ms,
        preview_columns: page.preview_columns.into_iter().map(|p| p.name).collect(),
        truncated,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use tower::ServiceExt;

    struct Harness {
        app: tauri::App<tauri::test::MockRuntime>,
        registry: Arc<Mutex<Registry>>,
        token: String,
        _dir: std::path::PathBuf,
    }

    /// A mock Stroke with one saved SQLite database holding 250 rows, connected.
    async fn harness() -> Harness {
        let dir = std::env::temp_dir().join(format!("stroke-mobile-api-{}-{}", std::process::id(), super::super::new_code().unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("shop.db");
        {
            let opts = sqlx::sqlite::SqliteConnectOptions::new().filename(&file).create_if_missing(true);
            let pool = sqlx::SqlitePool::connect_with(opts).await.unwrap();
            sqlx::query("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, note TEXT)").execute(&pool).await.unwrap();
            for i in 1..=250 {
                let note = if i == 7 { "x".repeat(MAX_CELL_CHARS + 50) } else { format!("note {i}") };
                sqlx::query("INSERT INTO items (id, name, note) VALUES (?, ?, ?)")
                    .bind(i)
                    .bind(format!("item {i:03}"))
                    .bind(note)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            pool.close().await;
        }

        let conn: Arc<Mutex<Option<crate::db::ActiveConnection>>> = Arc::new(Mutex::new(None));
        let app = tauri::test::mock_app();
        app.manage(DbState { conn: Arc::clone(&conn), ..DbState::default() });
        let mcp = McpState::new(conn);
        *mcp.connections.lock().unwrap() = vec![crate::mcp::ConnMeta {
            id: "c1".into(),
            name: "Shop".into(),
            conn_type: "sqlite".into(),
            host: None,
            port: None,
            database: None,
            file_path: Some(file.to_string_lossy().into()),
        }];
        *mcp.active_conn_id.lock().unwrap() = Some("c1".into());
        app.manage(mcp);
        crate::db::connect_sqlite(
            Db::front(app.state::<DbState>()),
            crate::db::SqliteConfig { name: "Shop".into(), file_path: file.to_string_lossy().into() },
        )
        .await
        .unwrap();

        let registry = Arc::new(Mutex::new(Registry::default()));
        let (_, token) = registry.lock().unwrap().add_device("Test phone").unwrap();
        Harness { app, registry, token, _dir: dir }
    }

    impl Harness {
        fn router(&self) -> Router {
            router(Ctx::new(self.app.handle().clone(), Arc::clone(&self.registry)))
        }

        async fn call(&self, method: &str, uri: &str, body: Option<Value>, token: Option<&str>) -> (StatusCode, Value) {
            let mut req = HttpRequest::builder().method(method).uri(uri);
            if let Some(t) = token {
                req = req.header(header::AUTHORIZATION, format!("Bearer {t}"));
            }
            let req = match body {
                Some(b) => req.header(header::CONTENT_TYPE, "application/json").body(Body::from(b.to_string())),
                None => req.body(Body::empty()),
            }
            .unwrap();
            let res = self.router().oneshot(req).await.unwrap();
            let status = res.status();
            let bytes = axum::body::to_bytes(res.into_body(), 64 << 20).await.unwrap();
            (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
        }

        async fn authed(&self, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
            self.call(method, uri, body, Some(&self.token.clone())).await
        }
    }

    #[tokio::test]
    async fn every_data_route_needs_a_paired_device() {
        let h = harness().await;
        for (m, uri) in [("GET", "/api/v1/session"), ("GET", "/api/v1/schemas"), ("GET", "/api/v1/tables?schema=main"), ("POST", "/api/v1/rows")] {
            let (status, body) = h.call(m, uri, Some(json!({})), None).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
            assert!(body["error"].as_str().unwrap().contains("Pair it again"));
            let (status, _) = h.call(m, uri, Some(json!({})), Some("not-a-token")).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED, "{uri}");
        }
        let (status, body) = h.call("GET", "/api/v1/info", None, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["app"], "stroke");
    }

    #[tokio::test]
    async fn browsers_are_refused() {
        let h = harness().await;
        let req = HttpRequest::builder()
            .uri("/api/v1/info")
            .header(header::ORIGIN, "http://evil.example")
            .body(Body::empty())
            .unwrap();
        let res = h.router().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn pairing_hands_out_a_working_token() {
        let h = harness().await;
        let (status, body) = h.call("POST", "/api/v1/pair", Some(json!({ "code": "AAAAAAAA", "deviceName": "x" })), None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body["error"].as_str().unwrap().contains("no pairing code"));

        let code = h.registry.lock().unwrap().open_code().unwrap();
        let (status, body) = h.call("POST", "/api/v1/pair", Some(json!({ "code": code.to_lowercase(), "deviceName": "Ana's iPhone" })), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let token = body["token"].as_str().unwrap().to_string();
        let (status, session) = h.call("GET", "/api/v1/session", None, Some(&token)).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(session["deviceName"], "Ana's iPhone");

        // The code is spent.
        let (status, _) = h.call("POST", "/api/v1/pair", Some(json!({ "code": code, "deviceName": "again" })), None).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn session_lists_the_saved_connections() {
        let h = harness().await;
        let (status, body) = h.authed("GET", "/api/v1/session", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["connected"], true);
        assert_eq!(body["activeId"], "c1");
        assert_eq!(body["connections"][0]["name"], "Shop");
        assert_eq!(body["connections"][0]["type"], "sqlite");
        assert!(body["connections"][0].get("password").is_none());
    }

    #[tokio::test]
    async fn browse_schemas_tables_and_pages_of_rows() {
        let h = harness().await;
        let (status, body) = h.authed("GET", "/api/v1/schemas?connectionId=c1", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let schema = body["schemas"][0].as_str().unwrap().to_string();

        let (status, body) = h.authed("GET", &format!("/api/v1/tables?connectionId=c1&schema={schema}"), None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let items = body["tables"].as_array().unwrap().iter().find(|t| t["name"] == "items").unwrap().clone();
        assert_eq!(items["rowCount"], 250);

        let page = |offset: i64| json!({ "connectionId": "c1", "schema": schema, "table": "items", "offset": offset, "limit": 100, "sortColumn": "id", "sortDirection": "asc" });
        let (status, first) = h.authed("POST", "/api/v1/rows", Some(page(0))).await;
        assert_eq!(status, StatusCode::OK, "{first}");
        assert_eq!(first["total"], 250);
        assert_eq!(first["rows"].as_array().unwrap().len(), 100);
        assert_eq!(first["primaryKey"], json!(["id"]));
        let names: Vec<&str> = first["columns"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["id", "name", "note"]);
        assert_eq!(first["rows"][0][1], "item 001");
        // Row 7's note is longer than the cap: cut, and said so.
        let long = first["rows"][6][2].as_str().unwrap();
        assert_eq!(long.chars().count(), MAX_CELL_CHARS + 1);
        assert!(long.ends_with('…'));
        assert_eq!(first["truncated"], true);

        let (_, last) = h.authed("POST", "/api/v1/rows", Some(page(200))).await;
        assert_eq!(last["rows"].as_array().unwrap().len(), 50);
        assert_eq!(last["rows"][49][1], "item 250");

        // Search and descending sort.
        let (_, found) = h
            .authed("POST", "/api/v1/rows", Some(json!({ "connectionId": "c1", "schema": schema, "table": "items", "search": "item 24", "sortColumn": "id", "sortDirection": "desc" })))
            .await;
        let ids: Vec<i64> = found["rows"].as_array().unwrap().iter().map(|r| r[0].as_i64().unwrap()).collect();
        assert_eq!(ids, [249, 248, 247, 246, 245, 244, 243, 242, 241, 240], "names are zero-padded, so item 024 does not match");

        // A page never exceeds the cap, whatever the phone asks for.
        let (_, big) = h.authed("POST", "/api/v1/rows", Some(json!({ "connectionId": "c1", "schema": schema, "table": "items", "limit": 10000 }))).await;
        assert_eq!(big["rows"].as_array().unwrap().len(), MAX_PAGE as usize);

        let (status, bad) = h.authed("POST", "/api/v1/rows", Some(json!({ "connectionId": "c1", "schema": schema, "table": "items", "sortColumn": "id", "sortDirection": "sideways" }))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");

        // Filters (which can carry raw SQL) are not part of this API.
        let (status, _) = h
            .authed("POST", "/api/v1/rows", Some(json!({ "connectionId": "c1", "schema": schema, "table": "items", "filters": [{ "column": "id", "op": "raw", "value": "1=1" }] })))
            .await;
        assert!(status.is_client_error(), "filters must be refused, got {status}");
    }

    #[tokio::test]
    async fn a_switch_on_the_computer_is_reported_not_served() {
        let h = harness().await;
        *h.app.state::<McpState>().active_conn_id.lock().unwrap() = Some("other".into());
        let (status, body) = h.authed("GET", "/api/v1/schemas?connectionId=c1", None).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body["error"].as_str().unwrap().contains("switched"));
    }

    #[tokio::test]
    async fn connecting_to_the_open_database_answers_at_once() {
        let h = harness().await;
        let (status, body) = h.authed("POST", "/api/v1/connect", Some(json!({ "id": "c1" }))).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (status, _) = h.authed("POST", "/api/v1/connect", Some(json!({ "id": "gone" }))).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn a_revoked_phone_is_cut_off() {
        let h = harness().await;
        let id = h.registry.lock().unwrap().devices[0].id.clone();
        h.registry.lock().unwrap().revoke(&id).unwrap();
        let (status, _) = h.authed("GET", "/api/v1/session", None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    /// Not a check: serves a fixture on a real port so the phone app (or its
    /// client run from a script) can be tried against the real API.
    ///
    ///   STROKE_MOBILE_FIXTURE_PORT=39851 cargo test --lib fixture_server -- --ignored --nocapture
    ///
    /// Prints a pairing code, then serves for STROKE_MOBILE_FIXTURE_SECS (120).
    /// Data: the 250-row `items` table, a 10,000-row `orders` table and 300
    /// small tables, the worst realistic case for the lists.
    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn fixture_server() {
        let h = harness().await;
        let file = h._dir.join("shop.db");
        {
            let pool = sqlx::SqlitePool::connect_with(sqlx::sqlite::SqliteConnectOptions::new().filename(&file)).await.unwrap();
            let mut tx = pool.begin().await.unwrap();
            sqlx::query("CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT NOT NULL, total REAL NOT NULL, paid INTEGER NOT NULL, notes TEXT, placed_at TEXT NOT NULL)").execute(&mut *tx).await.unwrap();
            for i in 1..=10_000 {
                sqlx::query("INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?)")
                    .bind(i)
                    .bind(format!("customer-{}", i % 997))
                    .bind((i as f64) * 1.25)
                    .bind(i % 3 == 0)
                    .bind(if i % 10 == 0 { None } else { Some(format!("Order {i}\nsecond line")) })
                    .bind(format!("2026-12-{:02} 10:{:02}:00", 1 + i % 28, i % 60))
                    .execute(&mut *tx)
                    .await
                    .unwrap();
            }
            for t in 0..300 {
                sqlx::query(&format!("CREATE TABLE t_{t:03} (id INTEGER PRIMARY KEY, v TEXT)")).execute(&mut *tx).await.unwrap();
            }
            sqlx::query("CREATE VIEW unpaid AS SELECT * FROM orders WHERE paid = 0").execute(&mut *tx).await.unwrap();
            tx.commit().await.unwrap();
            pool.close().await;
        }
        let port: u16 = std::env::var("STROKE_MOBILE_FIXTURE_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(39851);
        let secs: u64 = std::env::var("STROKE_MOBILE_FIXTURE_SECS").ok().and_then(|p| p.parse().ok()).unwrap_or(120);
        let code = h.registry.lock().unwrap().open_code().unwrap();
        let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.unwrap();
        println!("FIXTURE port={port} code={code}");
        let (tx, rx) = oneshot::channel();
        let server = tokio::spawn(serve(listener, Ctx::new(h.app.handle().clone(), Arc::clone(&h.registry)), rx));
        tokio::time::sleep(std::time::Duration::from_secs(secs)).await;
        let _ = tx.send(());
        let _ = server.await;
    }
}
