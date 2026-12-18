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
