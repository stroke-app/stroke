//! Fast, zero-scan table landmarks for Warp Scroll's live Key-Preview HUD.
//!
//! For PostgreSQL, `pg_stats.histogram_bounds` already stores ~100 equi-depth
//! quantile boundaries maintained by `ANALYZE` — reading them takes <1 ms and
//! touches zero table pages even on 100M+ row tables. For SQLite/MySQL
//! unfiltered tables, a fast index-backed `MIN`/`MAX` probe supplies endpoints
//! so numeric/date columns interpolate smoothly while warping.

use super::connection::{require_conn, ActiveConnection, Db};
use super::sql_util::{quote_backtick, quote_double};
use serde::Serialize;
use sqlx::Row;

/// A single sampled landmark along the active sort order.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TableLandmark {
    /// Fractional position in `[0.0, 1.0]` along the table's active order.
    pub fraction: f64,
    /// Human-readable display value at this position (e.g., timestamp or ID).
    pub value: String,
}

/// Parse a PostgreSQL `anyarray::text` literal (`{a,b,"c,d","e\"f"}`) into raw
/// string elements. Returns an empty vec if the input isn't a valid `{...}` array.
pub fn parse_pg_array_text(input: &str) -> Vec<String> {
    let s = input.trim();
    if s.len() < 2 || !s.starts_with('{') || !s.ends_with('}') {
        return Vec::new();
    }
    let inner = &s[1..s.len() - 1];
    if inner.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut chars = inner.chars().peekable();
    while chars.peek().is_some() {
        if chars.peek() == Some(&'"') {
            chars.next(); // opening quote
            let mut val = String::new();
            while let Some(c) = chars.next() {
                if c == '\\' {
                    if let Some(esc) = chars.next() {
                        val.push(esc);
                    }
                } else if c == '"' {
                    if chars.peek() == Some(&'"') {
                        chars.next();
                        val.push('"');
                    } else {
                        break;
                    }
                } else {
                    val.push(c);
                }
            }
            out.push(val);
            if chars.peek() == Some(&',') {
                chars.next();
            }
        } else {
            let mut val = String::new();
            while let Some(&c) = chars.peek() {
                if c == ',' {
                    chars.next();
                    break;
                }
                val.push(c);
                chars.next();
            }
            if val != "NULL" {
                out.push(val);
            }
        }
    }
    out
}

/// Downsample and orient raw ascending histogram bounds into `<= max_points`
/// landmarks in `[0.0, 1.0]`. When `desc` is true, order is reversed so
/// fraction `0.0` is the highest value and `1.0` is the lowest.
pub fn bounds_to_landmarks(bounds: &[String], desc: bool, max_points: usize) -> Vec<TableLandmark> {
    let n = bounds.len();
    if n < 2 || max_points < 2 {
        return Vec::new();
    }
    let ordered: Vec<&String> = if desc {
        bounds.iter().rev().collect()
    } else {
        bounds.iter().collect()
    };
    let count = n.min(max_points);
    let mut out = Vec::with_capacity(count);
    for i in 0..count {
        let idx = if count == 1 {
            0
        } else {
            (i * (n - 1) + (count - 1) / 2) / (count - 1)
        };
        let fraction = i as f64 / (count - 1) as f64;
        out.push(TableLandmark {
            fraction,
            value: ordered[idx].clone(),
        });
    }
    out
}

/// Fetch lightweight landmarks for Warp Scroll HUD. Best-effort: returns an
/// empty vec on unsupported engines or when no stats/bounds exist (never errors
/// out the grid).
pub async fn table_landmarks(
    state: Db<'_>,
    schema: String,
    table: String,
    column: String,
    desc: bool,
    filtered: bool,
) -> Result<Vec<TableLandmark>, String> {
    // Filtered views don't match whole-table histogram statistics; the frontend
    // populates landmarks from resident filtered windows instead.
    if filtered || column.is_empty() || table.is_empty() {
        return Ok(Vec::new());
    }
    let conn = match require_conn(&state) {
        Ok(c) => c,
        Err(_) => return Ok(Vec::new()),
    };

    match conn {
        ActiveConnection::Postgres(pool) => {
            let row = sqlx::query(
                "SELECT histogram_bounds::text AS bounds \
                 FROM pg_stats \
                 WHERE schemaname = $1 AND tablename = $2 AND attname = $3 \
                 LIMIT 1",
            )
            .bind(&schema)
            .bind(&table)
            .bind(&column)
            .fetch_optional(&pool)
            .await
            .ok()
            .flatten();

            if let Some(r) = row {
                let text: Option<String> = r.try_get("bounds").ok().flatten();
                if let Some(raw) = text {
                    let parsed = parse_pg_array_text(&raw);
                    if parsed.len() >= 2 {
                        return Ok(bounds_to_landmarks(&parsed, desc, 64));
                    }
                }
            }
            // Fallback: fast index-only MIN/MAX on Postgres when histogram is absent
            // (e.g., freshly created table before ANALYZE).
            let q_schema = quote_double(&schema);
            let q_table = quote_double(&table);
            let q_col = quote_double(&column);
            let sql = format!(
                "SELECT MIN({q_col})::text AS lo, MAX({q_col})::text AS hi FROM {q_schema}.{q_table}"
            );
            if let Ok(Some(r)) = sqlx::query(&sql).fetch_optional(&pool).await {
                let lo: Option<String> = r.try_get("lo").ok().flatten();
                let hi: Option<String> = r.try_get("hi").ok().flatten();
                if let (Some(a), Some(b)) = (lo, hi) {
                    return Ok(bounds_to_landmarks(&[a, b], desc, 2));
                }
            }
            Ok(Vec::new())
        }
        ActiveConnection::Sqlite(pool) => {
            let q_table = quote_double(&table);
            let q_col = quote_double(&column);
            let sql = format!(
                "SELECT CAST(MIN({q_col}) AS TEXT) AS lo, CAST(MAX({q_col}) AS TEXT) AS hi FROM {q_table}"
            );
            if let Ok(Some(r)) = sqlx::query(&sql).fetch_optional(&pool).await {
                let lo: Option<String> = r.try_get("lo").ok().flatten();
                let hi: Option<String> = r.try_get("hi").ok().flatten();
                if let (Some(a), Some(b)) = (lo, hi) {
                    return Ok(bounds_to_landmarks(&[a, b], desc, 2));
                }
            }
            Ok(Vec::new())
        }
        ActiveConnection::Mysql(pool) => {
            let q_schema = quote_backtick(&schema);
            let q_table = quote_backtick(&table);
            let q_col = quote_backtick(&column);
            let sql = format!(
                "SELECT CAST(MIN({q_col}) AS CHAR) AS lo, CAST(MAX({q_col}) AS CHAR) AS hi FROM {q_schema}.{q_table}"
            );
            if let Ok(Some(r)) = sqlx::query(&sql).fetch_optional(&pool).await {
                let lo: Option<String> = r.try_get("lo").ok().flatten();
                let hi: Option<String> = r.try_get("hi").ok().flatten();
                if let (Some(a), Some(b)) = (lo, hi) {
                    return Ok(bounds_to_landmarks(&[a, b], desc, 2));
                }
            }
            Ok(Vec::new())
        }
        _ => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pg_histogram_arrays_including_quoted_timestamps_and_escapes() {
        let raw = r#"{"2026-01-01 00:00:00+00","2026-06-15 12:30:00+00","2026-12-31 23:59:59+00"}"#;
        assert_eq!(
            parse_pg_array_text(raw),
            vec![
                "2026-01-01 00:00:00+00",
                "2026-06-15 12:30:00+00",
                "2026-12-31 23:59:59+00",
            ]
        );
        let escaped = r#"{1,2,"a,b","x\"y"}"#;
        assert_eq!(parse_pg_array_text(escaped), vec!["1", "2", "a,b", "x\"y"]);
        assert!(parse_pg_array_text("").is_empty());
        assert!(parse_pg_array_text("{}").is_empty());
    }

    #[test]
    fn maps_bounds_to_landmarks_in_asc_and_desc_order() {
        let bounds: Vec<String> = (0..101).map(|i| (i * 1000).to_string()).collect();
        let asc = bounds_to_landmarks(&bounds, false, 64);
        assert_eq!(asc.len(), 64);
        assert_eq!(asc.first().unwrap().fraction, 0.0);
        assert_eq!(asc.first().unwrap().value, "0");
        assert_eq!(asc.last().unwrap().fraction, 1.0);
        assert_eq!(asc.last().unwrap().value, "100000");

        let desc = bounds_to_landmarks(&bounds, true, 64);
        assert_eq!(desc.first().unwrap().value, "100000");
        assert_eq!(desc.last().unwrap().value, "0");
    }
}
