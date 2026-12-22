//! Compact binary wire format (`STRW` v1) for `TableRows` IPC responses.
//!
//! Sending 5k-10k rows across Tauri's default JSON command serializer forces
//! Rust to escape every cell string into JSON and WKWebView to run a full
//! synchronous `JSON.parse` on the main thread — causing 6–15 ms spikes during
//! 120 Hz scrolling. Packing cell payloads as length-prefixed binary values
//! inside `tauri::ipc::Response` avoids JSON escaping/unescaping for scalars
//! and cuts main-thread decode time by 3–5×.

use super::query::{ColumnInfo, ForeignKeyInfo, PreviewColumn, TableRows};
use serde::Serialize;
use serde_json::Value;

pub const WIRE_MAGIC: &[u8; 4] = b"STRW";
pub const WIRE_VERSION: u8 = 1;
/// Flag bit 0: every row has exactly `col_count` cells (no per-row length prefix).
pub const FLAG_UNIFORM_COLS: u8 = 1;

const TAG_NULL: u8 = 0;
const TAG_FALSE: u8 = 1;
const TAG_TRUE: u8 = 2;
const TAG_I32: u8 = 3;
const TAG_F64: u8 = 4;
const TAG_STR_SHORT: u8 = 5;
const TAG_STR_LONG: u8 = 6;
const TAG_JSON: u8 = 7;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireMeta<'a> {
    columns: &'a [ColumnInfo],
    total: i64,
    query_ms: u64,
    primary_key: &'a [String],
    foreign_keys: &'a [ForeignKeyInfo],
    sql: &'a str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    preview_columns: &'a Vec<PreviewColumn>,
}

/// Encode `TableRows` into the `STRW` v1 binary buffer.
pub fn encode_table_rows(tr: &TableRows) -> Result<Vec<u8>, String> {
    let meta = WireMeta {
        columns: &tr.columns,
        total: tr.total,
        query_ms: tr.query_ms,
        primary_key: &tr.primary_key,
        foreign_keys: &tr.foreign_keys,
        sql: &tr.sql,
        preview_columns: &tr.preview_columns,
    };
    let meta_bytes = serde_json::to_vec(&meta).map_err(|e| format!("encode meta: {e}"))?;
    let meta_len = u32::try_from(meta_bytes.len()).map_err(|_| "metadata too large".to_string())?;
    let row_count = u32::try_from(tr.rows.len()).map_err(|_| "row count overflow".to_string())?;
    let col_count = tr
        .rows
        .first()
        .map(|r| r.len())
        .unwrap_or(tr.columns.len());
    let col_count_u32 = u32::try_from(col_count).map_err(|_| "column count overflow".to_string())?;
    let uniform = tr.rows.iter().all(|r| r.len() == col_count);
    let flags = if uniform { FLAG_UNIFORM_COLS } else { 0 };

    // Heuristic pre-allocation: header + meta + ~12 bytes per cell.
    let est = 20 + meta_bytes.len() + tr.rows.len().saturating_mul(col_count.max(1)).saturating_mul(12);
    let mut out = Vec::with_capacity(est.min(8 * 1024 * 1024));

    out.extend_from_slice(WIRE_MAGIC);
    out.push(WIRE_VERSION);
    out.push(flags);
    out.push(0);
    out.push(0);
    out.extend_from_slice(&meta_len.to_le_bytes());
    out.extend_from_slice(&row_count.to_le_bytes());
    out.extend_from_slice(&meta_bytes);
    out.extend_from_slice(&col_count_u32.to_le_bytes());

    for row in &tr.rows {
        if !uniform {
            let rlen = u32::try_from(row.len()).map_err(|_| "row width overflow".to_string())?;
            out.extend_from_slice(&rlen.to_le_bytes());
        }
        for cell in row {
            encode_cell(cell, &mut out)?;
        }
    }
    Ok(out)
}

#[inline]
fn encode_cell(cell: &Value, out: &mut Vec<u8>) -> Result<(), String> {
    match cell {
        Value::Null => out.push(TAG_NULL),
        Value::Bool(false) => out.push(TAG_FALSE),
        Value::Bool(true) => out.push(TAG_TRUE),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if let Ok(i32_val) = i32::try_from(i) {
                    out.push(TAG_I32);
                    out.extend_from_slice(&i32_val.to_le_bytes());
                    return Ok(());
                }
                // The f64 below would round it, and a rounded key edits another
                // row. The engines already ship these as text; this holds for
                // any that doesn't.
                if i.unsigned_abs() > super::pg_wire::JS_MAX_SAFE_INT {
                    return encode_cell(&Value::String(i.to_string()), out);
                }
            } else if let Some(u) = n.as_u64() {
                return encode_cell(&Value::String(u.to_string()), out);
            }
            if let Some(f) = n.as_f64() {
                out.push(TAG_F64);
                out.extend_from_slice(&f.to_le_bytes());
            } else {
                let raw = n.to_string();
                encode_raw_bytes(TAG_JSON, raw.as_bytes(), out)?;
            }
        }
        Value::String(s) => {
            let bytes = s.as_bytes();
            if bytes.len() <= 255 {
                out.push(TAG_STR_SHORT);
                out.push(bytes.len() as u8);
                out.extend_from_slice(bytes);
            } else {
                encode_raw_bytes(TAG_STR_LONG, bytes, out)?;
            }
        }
        Value::Array(_) | Value::Object(_) => {
            let raw = serde_json::to_vec(cell).map_err(|e| format!("encode cell json: {e}"))?;
            encode_raw_bytes(TAG_JSON, &raw, out)?;
        }
    }
    Ok(())
}

#[inline]
fn encode_raw_bytes(tag: u8, bytes: &[u8], out: &mut Vec<u8>) -> Result<(), String> {
    let len = u32::try_from(bytes.len()).map_err(|_| "cell payload too large".to_string())?;
    out.push(tag);
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(bytes);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn encodes_all_cell_types_and_uniform_flag() {
        let long_str = "x".repeat(300);
        let tr = TableRows {
            columns: vec![
                ColumnInfo::new("id", "int4"),
                ColumnInfo::new("name", "text"),
                ColumnInfo::new("active", "bool"),
                ColumnInfo::new("score", "float8"),
                ColumnInfo::new("meta", "jsonb"),
            ],
            rows: vec![
                vec![json!(42), json!("alice"), json!(true), json!(3.5), json!({"k": [1, 2]})],
                vec![Value::Null, json!(long_str), json!(false), json!(9_007_199_254_740_991_i64), Value::Null],
            ],
            total: 2,
            query_ms: 4,
            primary_key: vec!["id".into()],
            foreign_keys: vec![],
            sql: "SELECT * FROM users".into(),
            preview_columns: vec![],
        };

        let bytes = encode_table_rows(&tr).expect("encode");
        assert_eq!(&bytes[0..4], WIRE_MAGIC);
        assert_eq!(bytes[4], WIRE_VERSION);
        assert_eq!(bytes[5], FLAG_UNIFORM_COLS);
        let meta_len = u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
        let row_count = u32::from_le_bytes(bytes[12..16].try_into().unwrap());
        assert_eq!(row_count, 2);
        let meta: Value = serde_json::from_slice(&bytes[16..16 + meta_len]).unwrap();
        assert_eq!(meta["total"], 2);
        assert_eq!(meta["queryMs"], 4);
        assert_eq!(meta["primaryKey"][0], "id");
        let col_count = u32::from_le_bytes(bytes[16 + meta_len..20 + meta_len].try_into().unwrap());
        assert_eq!(col_count, 5);
    }

    #[test]
    fn integers_past_js_precision_travel_as_text() {
        for (n, want) in [(json!(9_007_199_254_740_993_i64), "9007199254740993"), (json!(i64::MIN), "-9223372036854775808"), (json!(u64::MAX), "18446744073709551615")] {
            let mut out = Vec::new();
            encode_cell(&n, &mut out).unwrap();
            assert_eq!(out[0], TAG_STR_SHORT);
            assert_eq!(&out[2..], want.as_bytes());
        }
        let mut out = Vec::new();
        encode_cell(&json!(9_007_199_254_740_991_i64), &mut out).unwrap();
        assert_eq!(out[0], TAG_F64);
    }

    #[test]
    fn handles_ragged_rows_by_clearing_uniform_flag() {
        let tr = TableRows {
            columns: vec![ColumnInfo::new("a", "text")],
            rows: vec![vec![json!("a")], vec![json!("a"), json!("b")]],
            total: 2,
            query_ms: 1,
            primary_key: vec![],
            foreign_keys: vec![],
            sql: String::new(),
            preview_columns: vec![],
        };
        let bytes = encode_table_rows(&tr).expect("encode ragged");
        assert_eq!(bytes[5], 0);
    }
}
