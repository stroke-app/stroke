use super::query::{ColumnInfo, ForeignKeyInfo, RowFilter, SqlResult, TableRows};
use super::pg_wire::{f32_json, f64_json, int_json, uint_json};
use chrono::{NaiveDate, NaiveDateTime, NaiveTime};
use futures::TryStreamExt;
use rust_decimal::Decimal;
use serde_json::{json, Value};
use sqlx::{Column, MySqlPool, Row, TypeInfo};
use std::collections::HashMap;
use std::time::Instant;

const EXECUTE_SQL_MAX_ROWS: usize = 1_000_000_000;

/// A text value out of MySQL's `information_schema`.
///
/// Those columns are declared `varchar` but carry a `utf8mb3_bin` collation, so
/// MySQL sets the protocol's BINARY flag on them and sqlx types the column
/// `VARBINARY`. `try_get::<String>` then fails on a column that is plainly
/// text - `mismatched types; Rust type String (as SQL type VARCHAR) is not
/// compatible with SQL type VARBINARY`.
///
/// Every metadata decode in this file read `try_get::<String>(i).ok()?`, which
/// *drops the row* on that error. The result was a MySQL connection whose
/// sidebar said "No tables" for a database that had them, with no error
/// anywhere to say why - and the same silence behind blank index, trigger,
/// function and column metadata. Read the bytes when the string decode is
/// refused, and take the text from them.
pub(crate) fn my_text(row: &sqlx::mysql::MySqlRow, idx: usize) -> Option<String> {
    if let Ok(s) = row.try_get::<Option<String>, _>(idx) {
        return s;
    }
    match row.try_get::<Option<Vec<u8>>, _>(idx) {
        Ok(Some(b)) => Some(String::from_utf8_lossy(&b).into_owned()),
        _ => None,
    }
}

/// The same, by column name.
pub(crate) fn my_text_named(row: &sqlx::mysql::MySqlRow, name: &str) -> Option<String> {
    if let Ok(s) = row.try_get::<Option<String>, _>(name) {
        return s;
    }
    match row.try_get::<Option<Vec<u8>>, _>(name) {
        Ok(Some(b)) => Some(String::from_utf8_lossy(&b).into_owned()),
        _ => None,
    }
}

/// An integer out of `information_schema`, whatever numeric type it arrives as.
///
/// `COALESCE(TABLE_ROWS, 0)` is `decimal(21,0)`, not the `bigint unsigned` the
/// column is declared as - so `try_get::<u64>` fails and the estimate silently
/// read 0 for every table.
pub(crate) fn my_int(row: &sqlx::mysql::MySqlRow, idx: usize) -> Option<i64> {
    if let Ok(v) = row.try_get::<Option<i64>, _>(idx) {
        return v;
    }
    if let Ok(v) = row.try_get::<Option<u64>, _>(idx) {
        return v.map(|n| n as i64);
    }
    if let Ok(v) = row.try_get::<Option<f64>, _>(idx) {
        return v.map(|n| n as i64);
    }
    my_text(row, idx).and_then(|t| t.trim().parse::<i64>().ok())
}

fn bt(s: &str) -> String {
    super::sql_util::quote_backtick(s)
}

pub fn cell_to_json(row: &sqlx::mysql::MySqlRow, idx: usize) -> Value {
    // DECIMAL/NUMERIC must decode as an exact Decimal *first*. MySQL sends these as
    // text and the generic integer arms below can otherwise consume the value and
    // keep only its integer part (e.g. 9.99 → 9, 0.99 → 0), silently corrupting it.
    // Route by column type before the i64/u64/bool/f64 attempts.
    let type_name = row.column(idx).type_info().name();
    if type_name.eq_ignore_ascii_case("DECIMAL") || type_name.eq_ignore_ascii_case("NEWDECIMAL") {
        if let Ok(v) = row.try_get::<Option<Decimal>, _>(idx) {
            return v.map(|d| json!(d.to_string())).unwrap_or(Value::Null);
        }
    }
    // Fast path: route the common column types by name so a plain text/date cell
    // doesn't pay for a cascade of failed try_get attempts (each mismatch makes
    // sqlx allocate a boxed "mismatched types" error - up to 9 per text cell).
    // A failed route falls through to the full chain below, so unmatched or
    // alias types behave exactly as before.
    match type_name {
        "VARCHAR" | "CHAR" | "TEXT" | "TINYTEXT" | "MEDIUMTEXT" | "LONGTEXT" | "ENUM" | "SET" => {
            if let Ok(v) = row.try_get::<Option<String>, _>(idx) {
                return text_cell(row, idx, v);
            }
        }
        // Integers past 2^53 go out as strings, or the webview rounds them (#486).
        "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => {
            if let Ok(v) = row.try_get::<Option<i64>, _>(idx) {
                return v.map(int_json).unwrap_or(Value::Null);
            }
        }
        "TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED" | "INT UNSIGNED"
        | "BIGINT UNSIGNED" => {
            if let Ok(v) = row.try_get::<Option<u64>, _>(idx) {
                return v.map(uint_json).unwrap_or(Value::Null);
            }
        }
        // A FLOAT is single precision: through f32, so 0.1 reads 0.1 (#488).
        "FLOAT" => {
            if let Ok(v) = row.try_get::<Option<f32>, _>(idx) {
                return v.map(f32_json).unwrap_or(Value::Null);
            }
        }
        "DOUBLE" => {
            if let Ok(v) = row.try_get::<Option<f64>, _>(idx) {
                return v.map(f64_json).unwrap_or(Value::Null);
            }
        }
        // chrono refuses zero dates (0000-00-00) and dates with a zero part;
        // read those from the wire instead of showing NULL (#487).
        // sqlx also reports a binary zero date as NULL, so only a value it
        // decodes is taken from it.
        "DATETIME" | "TIMESTAMP" => {
            if let Ok(Some(d)) = row.try_get::<Option<NaiveDateTime>, _>(idx) {
                return json!(d.to_string());
            }
            if let Some(v) = raw_temporal(row, idx, true) {
                return v;
            }
        }
        "DATE" => {
            if let Ok(Some(d)) = row.try_get::<Option<NaiveDate>, _>(idx) {
                return json!(d.to_string());
            }
            if let Some(v) = raw_temporal(row, idx, false) {
                return v;
            }
        }
        // TIME is a duration: -838:59:59 to 838:59:59. NaiveTime can't hold
        // negative or 24h+ values and dropped the sign of a negative one.
        "TIME" => {
            if let Ok(v) = row.try_get::<Option<sqlx::mysql::types::MySqlTime>, _>(idx) {
                return v.map(|t| json!(time_text(&t))).unwrap_or(Value::Null);
            }
        }
        "GEOMETRY" => {
            if let Ok(v) = row.try_get_unchecked::<Option<&[u8]>, _>(idx) {
                return v.map(geometry_cell).unwrap_or(Value::Null);
            }
        }
        "JSON" => {
            if let Ok(v) = row.try_get::<Option<serde_json::Value>, _>(idx) {
                return json_cell(row, idx, v);
            }
        }
        _ => {}
    }
    if let Ok(v) = row.try_get::<Option<i64>, _>(idx) {
        return v.map(int_json).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<u64>, _>(idx) {
        return v.map(uint_json).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<bool>, _>(idx) {
        return v.map(|b| json!(b)).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<f64>, _>(idx) {
        return v.map(f64_json).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<Decimal>, _>(idx) {
        return v.map(|d| json!(d.to_string())).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<NaiveDateTime>, _>(idx) {
        return v.map(|d| json!(d.to_string())).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<NaiveDate>, _>(idx) {
        return v.map(|d| json!(d.to_string())).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<NaiveTime>, _>(idx) {
        return v.map(|t| json!(t.to_string())).unwrap_or(Value::Null);
    }
    if let Ok(v) = row.try_get::<Option<serde_json::Value>, _>(idx) {
        return json_cell(row, idx, v);
    }
    if let Ok(v) = row.try_get::<Option<String>, _>(idx) {
        return text_cell(row, idx, v);
    }
    if let Ok(v) = row.try_get::<Option<Vec<u8>>, _>(idx) {
        return v.map(|b| binary_cell(row, idx, b)).unwrap_or(Value::Null);
    }
    // A value nothing above decodes is still a value: show its bytes, never NULL.
    match row.try_get_unchecked::<Option<&[u8]>, _>(idx) {
        Ok(Some(b)) => match std::str::from_utf8(b) {
            Ok(t) if is_plain_text(t) => text_cell(row, idx, Some(t.to_string())),
            _ => json!(super::pg_ext_types::hex_preview(b, 64)),
        },
        _ => Value::Null,
    }
}

/// A DATE/DATETIME chrono refused (a zero date, or a zero month or day),
/// spelled the way MySQL prints it. Over the text protocol the bytes are
/// that text already; over the binary one they are `len, year (u16 LE),
/// month, day[, hour, minute, second[, micros (u32 LE)]]`, with `len` 0 for
/// an all-zero value. None when the bytes are neither.
fn raw_temporal(row: &sqlx::mysql::MySqlRow, idx: usize, with_time: bool) -> Option<Value> {
    // Not through Option: that asks sqlx's is_null, which says yes to a zero
    // date. Reading the bytes fails only for a real NULL.
    let Ok(b) = row.try_get_unchecked::<&[u8], _>(idx) else { return Some(Value::Null) };
    if b.first().is_some_and(u8::is_ascii_digit) {
        let t = std::str::from_utf8(b).ok()?;
        return Some(json!(match t.split_once('.') {
            // DATETIME(6) text carries every fractional digit; spell it as
            // the binary protocol's value is spelled.
            Some((whole, frac)) => {
                let mut out = whole.to_string();
                push_fraction(&mut out, format!("{frac:0<6}").get(..6)?.parse().ok()?);
                out
            }
            None => t.to_string(),
        }));
    }
    let (&len, rest) = b.split_first()?;
    if rest.len() != len as usize || !matches!(len, 0 | 4 | 7 | 11) {
        return None;
    }
    let at = |i: usize| rest.get(i).copied().unwrap_or(0);
    let year = u16::from_le_bytes([at(0), at(1)]);
    let mut out = format!("{year:04}-{:02}-{:02}", at(2), at(3));
    if with_time {
        out.push_str(&format!(" {:02}:{:02}:{:02}", at(4), at(5), at(6)));
        let micros = u32::from_le_bytes([at(7), at(8), at(9), at(10)]);
        push_fraction(&mut out, micros);
    }
    Some(json!(out))
}

/// Fractional seconds as chrono prints them, which the grid has always shown:
/// `.500` for whole milliseconds, `.123456` otherwise.
fn push_fraction(out: &mut String, micros: u32) {
    if micros == 0 {
        return;
    }
    if micros % 1000 == 0 {
        out.push_str(&format!(".{:03}", micros / 1000));
    } else {
        out.push_str(&format!(".{micros:06}"));
    }
}

/// A TIME as MySQL prints it: `-01:30:00`, `838:59:59`.
fn time_text(t: &sqlx::mysql::types::MySqlTime) -> String {
    let mut out = format!(
        "{}{:02}:{:02}:{:02}",
        if t.sign().is_negative() { "-" } else { "" },
        t.hours(),
        t.minutes(),
        t.seconds()
    );
    push_fraction(&mut out, t.microseconds());
    out
}

/// A GEOMETRY value is a 4-byte little-endian SRID and then WKB. Show it as
/// WKT (with `SRID=n;` in front when it has one), as `ST_AsText` would.
fn geometry_cell(b: &[u8]) -> Value {
    let wkt = (b.len() > 4)
        .then(|| super::pg_ext_types::ewkb_to_ewkt(&b[4..]))
        .flatten();
    match wkt {
        Some(wkt) => {
            let srid = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            if srid == 0 { json!(wkt) } else { json!(format!("SRID={srid};{wkt}")) }
        }
        None => json!(super::pg_ext_types::hex_preview(b, 64)),
    }
}

/// A binary column that is plainly text comes back as text.
///
/// MySQL types the result columns of `SHOW …` statements (and several
/// `information_schema` views) as VARBINARY even though they hold names, so
/// `try_get::<String>` refuses them - sqlx will not decode binary as UTF-8 - and
/// they fell through to the byte-count placeholder. `SHOW DATABASES` therefore
/// returned `"[18 bytes]"` for every row: the database switcher listed one
/// indistinguishable entry per database, and the sidebar's keyed `{#each}` threw
/// `each_key_duplicate` and took the whole panel down.
///
/// The test is stricter than "valid UTF-8": a real BLOB can be valid UTF-8 by
/// accident, so the bytes must also carry no control characters other than tab,
/// newline and carriage return. Anything else keeps the placeholder, because a
/// grid cell is the wrong place to dump a megabyte of PNG.
fn binary_cell(row: &sqlx::mysql::MySqlRow, idx: usize, bytes: Vec<u8>) -> Value {
    if bytes.len() <= super::sql_util::CELL_VALUE_CAP {
        if let Ok(text) = std::str::from_utf8(&bytes) {
            if is_plain_text(text) {
                return text_cell(row, idx, Some(text.to_string()));
            }
        }
    }
    json!(format!("[{} bytes]", bytes.len()))
}

/// Text a person could read in a table cell: no C0 controls beyond the three
/// whitespace ones, and no NULs.
fn is_plain_text(s: &str) -> bool {
    !s.is_empty()
        && !s.chars().any(|c| {
            (c.is_control() && c != '\t' && c != '\n' && c != '\r') || c == '\u{0}'
        })
}

/// String cell, capped - a multi-MB cell shipped whole freezes the webview
/// (see sql_util::CELL_VALUE_CAP).
fn text_cell(row: &sqlx::mysql::MySqlRow, idx: usize, v: Option<String>) -> Value {
    match v {
        Some(s) if s.len() > super::sql_util::CELL_VALUE_CAP => super::sql_util::oversize_cell(
            &row.column(idx).type_info().name().to_lowercase(),
            s.len(),
            s.as_bytes(),
        ),
        Some(s) => json!(s),
        None => Value::Null,
    }
}

/// JSON document cell, capped the same way as text.
fn json_cell(row: &sqlx::mysql::MySqlRow, idx: usize, v: Option<serde_json::Value>) -> Value {
    match v {
        Some(val) => super::sql_util::cap_json_value(
            &row.column(idx).type_info().name().to_lowercase(),
            val,
        ),
        None => Value::Null,
    }
}

pub async fn fetch_primary_key<'e, E>(ex: E, schema: &str, table: &str) -> Result<Vec<String>, String>
where
    E: sqlx::Executor<'e, Database = sqlx::MySql>,
{
    let rows = sqlx::query(
        "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' \
         ORDER BY ORDINAL_POSITION",
    )
    .bind(schema)
    .bind(table)
    .fetch_all(ex)
    .await
    .map_err(|e| format!("Failed to load primary key: {e}"))?;
    Ok(rows.iter().filter_map(|r| my_text(r, 0)).collect())
}

fn escape_like(input: &str) -> String {
    super::sql_util::escape_like_backslash(input)
}

struct WhereClause {
    sql: String,
    binds: Vec<String>,
}

/// The category Postgres would give a MySQL DATA_TYPE, for the search's type
/// pruning (query::column_could_contain): N numeric, D date/time, S the rest.
fn search_category(data_type: &str) -> char {
    match data_type.to_ascii_lowercase().as_str() {
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "decimal" | "numeric" | "float" | "double" | "real" | "bit" | "year" => 'N',
        "date" | "datetime" | "timestamp" | "time" => 'D',
        _ => 'S',
    }
}

/// The columns a plain search should read: those whose type can print the term.
/// A word never appears in an INT or a DATETIME, and casting every one of them
/// to text on every row was most of a search's time on a large table.
fn searchable_columns(columns: &[(String, String)], term: &str) -> Vec<String> {
    columns
        .iter()
        .filter(|(name, ty)| {
            let col = super::query::SearchColumn { name: name.clone(), category: search_category(ty), type_name: ty.to_ascii_lowercase() };
            super::query::column_could_contain(&col, term)
        })
        .map(|(n, _)| n.clone())
        .collect()
}

/// The values of a MySQL `enum('a','b','it''s')` column type, in order.
fn enum_values(column_type: &str) -> Option<Vec<String>> {
    let t = column_type.trim();
    let inner = t.strip_prefix("enum(").or_else(|| t.strip_prefix("ENUM("))?.strip_suffix(')')?;
    let mut out = Vec::new();
    let mut chars = inner.chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| *c == ',' || c.is_whitespace()) {
            chars.next();
        }
        if chars.next()? != '\'' {
            return None;
        }
        let mut v = String::new();
        loop {
            match chars.next()? {
                '\'' if chars.peek() == Some(&'\'') => {
                    chars.next();
                    v.push('\'');
                }
                '\'' => break,
                '\\' => v.push(chars.next()?),
                c => v.push(c),
            }
        }
        out.push(v);
        if chars.peek().is_none() {
            return Some(out);
        }
    }
}

#[cfg(test)]
mod enum_values_tests {
    #[test]
    fn reads_an_enum_column_type() {
        assert_eq!(super::enum_values("enum('book','game','tool')").unwrap(), ["book", "game", "tool"]);
        // As information_schema writes them: a quote doubled, a backslash escaped.
        assert_eq!(super::enum_values(r"ENUM('it''s', 'a,b', 'x\\y')").unwrap(), ["it's", "a,b", r"x\y"]);
        assert_eq!(super::enum_values("varchar(20)"), None);
        assert_eq!(super::enum_values("enum('open"), None);
    }
}

#[cfg(test)]
fn build_where(columns: &[String], search: Option<&str>, search_is_regex: bool, search_case_sensitive: bool, filters: &[RowFilter]) -> Result<WhereClause, String> {
    build_where_searching(columns, None, search, search_is_regex, search_case_sensitive, filters)
}

/// build_where with the columns a plain search reads (see searchable_columns);
/// None searches every column, as before.
fn build_where_searching(columns: &[String], search_columns: Option<&[String]>, search: Option<&str>, search_is_regex: bool, search_case_sensitive: bool, filters: &[RowFilter]) -> Result<WhereClause, String> {
    // (conjunct - None for first condition, Some("AND"/"OR") for subsequent)
    let mut cond_parts: Vec<(Option<&'static str>, String)> = Vec::new();
    let mut binds: Vec<String> = Vec::new();

    if let Some(term) = search.map(str::trim).filter(|s| !s.is_empty()) {
        // CAST to CHAR/BINARY makes the operand a string LIKE/REGEXP can match;
        // BINARY additionally forces case-sensitivity. Regex uses the ICU
        // REGEXP operator; the pattern arrives pre-built from the frontend.
        let cast = if search_case_sensitive { "BINARY" } else { "CHAR" };
        let pattern = if search_is_regex { term.to_string() } else { format!("%{}%", escape_like(term)) };
        let searched: &[String] = match (search_is_regex, search_columns) {
            (false, Some(cols)) => cols,
            _ => columns,
        };
        let parts: Vec<String> = searched
            .iter()
            .map(|c| {
                let qc = bt(c);
                if search_is_regex { format!("CAST({qc} AS {cast}) REGEXP ?") }
                else { format!("CAST({qc} AS {cast}) LIKE ? ESCAPE '\\\\'") }
            })
            .collect();
        if !parts.is_empty() {
            cond_parts.push((None, format!("({})", parts.join(" OR "))));
            for _ in searched { binds.push(pattern.clone()); }
        } else if search_columns.is_some() && !search_is_regex && !columns.is_empty() {
            // No column can hold the term: nothing matches, and nothing is scanned.
            cond_parts.push((None, "FALSE".to_string()));
        }
    }

    for f in filters {
        let conj: Option<&'static str> = if cond_parts.is_empty() { None }
            else if f.conjunct.as_deref().is_some_and(|s| s.eq_ignore_ascii_case("or")) { Some("OR") }
            else { Some("AND") };

        if f.column == "__any__" {
            let v = f.value.as_deref().unwrap_or("").trim();
            if !v.is_empty() && !columns.is_empty() {
                let (pattern, like_op) = match f.op.as_str() {
                    "contains"    => (format!("%{}%", escape_like(v)), "LIKE"),
                    "starts_with" => (format!("{}%",  escape_like(v)), "LIKE"),
                    "ends_with"   => (format!("%{}",  escape_like(v)), "LIKE"),
                    "eq"          => (v.to_string(), "="),
                    _             => { continue; }
                };
                let parts: Vec<String> = columns.iter().map(|c| {
                    let qc = bt(c);
                    if like_op == "=" { format!("CAST({qc} AS CHAR) = ?") }
                    else              { format!("CAST({qc} AS CHAR) {like_op} ? ESCAPE '\\\\'") }
                }).collect();
                cond_parts.push((conj, format!("({})", parts.join(" OR "))));
                for _ in columns { binds.push(pattern.clone()); }
            }
            continue;
        }

        if f.op == super::sql_util::RAW_SQL_FILTER_OP {
            let raw = f.value.as_deref().unwrap_or("");
            if let Some(expr) = super::sql_util::raw_where_expr(raw, super::sql_util::RawFilterDialect::Mysql)? {
                cond_parts.push((conj, expr));
            }
            continue;
        }

        // Validate the filter column against the fetched columns so an unknown
        // name never reaches the query (mirrors the Postgres ensure_column check).
        if !columns.iter().any(|c| c == &f.column) {
            return Err(format!("Unknown column: {}", f.column));
        }
        let col = bt(&f.column);
        match f.op.as_str() {
            "is_null"     => cond_parts.push((conj, format!("{col} IS NULL"))),
            "is_not_null" => cond_parts.push((conj, format!("{col} IS NOT NULL"))),
            op => {
                let v = f.value.as_deref().unwrap_or("").trim();
                if v.is_empty() { continue; }
                // Comparison operators: NO CAST - MySQL performs implicit type coercion
                // from the string parameter to the column's actual type, which means the
                // database can use indexes on typed columns (INT, DECIMAL, DATETIME, etc.).
                // Only text-search ops (LIKE) need CAST since LIKE is inherently string-only.
                match op {
                    "eq"  => { cond_parts.push((conj, format!("{col} = ?"))); binds.push(v.to_string()); }
                    "neq" => { cond_parts.push((conj, format!("{col} != ?"))); binds.push(v.to_string()); }
                    "gt"  => { cond_parts.push((conj, format!("{col} > ?"))); binds.push(v.to_string()); }
                    "gte" => { cond_parts.push((conj, format!("{col} >= ?"))); binds.push(v.to_string()); }
                    "lt"  => { cond_parts.push((conj, format!("{col} < ?"))); binds.push(v.to_string()); }
                    "lte" => { cond_parts.push((conj, format!("{col} <= ?"))); binds.push(v.to_string()); }
                    "contains" => {
                        cond_parts.push((conj, format!("CAST({col} AS CHAR) LIKE ? ESCAPE '\\\\'")));
                        binds.push(format!("%{}%", escape_like(v)));
                    }
                    "not_contains" => {
                        // A NULL cell contains nothing, so it satisfies "does not contain".
                        cond_parts.push((conj, format!("({col} IS NULL OR CAST({col} AS CHAR) NOT LIKE ? ESCAPE '\\\\')")));
                        binds.push(format!("%{}%", escape_like(v)));
                    }
                    "starts_with" => {
                        cond_parts.push((conj, format!("CAST({col} AS CHAR) LIKE ? ESCAPE '\\\\'")));
                        binds.push(format!("{}%", escape_like(v)));
                    }
                    "ends_with" => {
                        cond_parts.push((conj, format!("CAST({col} AS CHAR) LIKE ? ESCAPE '\\\\'")));
                        binds.push(format!("%{}", escape_like(v)));
                    }
                    "between" => {
                        let mut parts = v.splitn(2, ',');
                        let from = parts.next().unwrap_or("").trim().to_string();
                        let to   = parts.next().unwrap_or("").trim().to_string();
                        cond_parts.push((conj, format!("({col} >= ? AND {col} <= ?)")));
                        binds.push(from);
                        binds.push(to);
                    }
                    _ => return Err(format!("Unsupported filter operator: {op}")),
                }
            }
        }
    }

    let sql = if cond_parts.is_empty() { String::new() } else {
        let mut out = String::from(" WHERE ");
        for (i, (conj, cond)) in cond_parts.into_iter().enumerate() {
            if i > 0 { out.push(' '); out.push_str(conj.unwrap_or("AND")); out.push(' '); }
            out.push_str(&cond);
        }
        out
    };
    Ok(WhereClause { sql, binds })
}

pub async fn get_table_rows(
    pool: &MySqlPool,
    schema: &str,
    table: &str,
    limit: i64,
    offset: i64,
    search: Option<String>,
    // Search-box modifiers: ICU `REGEXP` instead of substring, and case-sensitive
    // matching (BINARY cast). Apply to the global search only, not column filters.
    search_is_regex: bool,
    search_case_sensitive: bool,
    sort_column: Option<String>,
    sort_direction: Option<String>,
    filters: Option<Vec<RowFilter>>,
    // When false, skip the primary-key/foreign-key catalog round-trips - the
    // frontend already holds them for repeat fetches (pagination/sort/filter/live).
    include_meta: bool,
    // When false, skip `SELECT COUNT(*)` and return total = -1 on window fetches.
    include_count: bool,
    // Keyset (cursor) pagination anchor; enables O(log N) B-tree index seeks.
    keyset: Option<crate::db::KeysetCursor>,
    nulls_order: Option<String>,
) -> Result<TableRows, String> {
    let started = Instant::now();
    // One catalog round-trip per fetch: the WHERE/sort builders need the column
    // names before the count/data queries can be built, so fetch the full
    // name/type/nullability projection upfront and reuse it below for the
    // nullable map and the empty-table column fallback (instead of a second
    // information_schema.COLUMNS query inside the join).
    // Every catalog and data query of a table open, in as few round trips as
    // the dependencies allow. Against a remote MySQL each sequential query costs
    // a full round trip (~300ms to a US region from South Asia), and this used to
    // run four in a row: columns, then count + rows, then primary key, then
    // foreign keys. PK and FK depend on nothing, so they always join the page
    // fetch; and a plain open (no search, filter or sort) doesn't need the column
    // list to build its query, so the column metadata joins it too: one stage.
    let meta_q = sqlx::query(
        "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, EXTRA, COLUMN_DEFAULT, COLUMN_TYPE \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION",
    )
    .bind(schema)
    .bind(table);
    let pk_fk = async {
        if include_meta {
            let (pk, fks) = tokio::join!(fetch_primary_key(pool, schema, table), fetch_foreign_keys(pool, schema, table));
            (pk.unwrap_or_default(), fks.unwrap_or_default())
        } else {
            // The frontend keeps the values it already loaded for this table.
            (Vec::new(), Vec::new())
        }
    };
    let filters = filters.unwrap_or_default();
    let sort_col = sort_column.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let needs_columns_first =
        sort_col.is_some() || keyset.is_some() || !filters.is_empty() || search.as_deref().is_some_and(|q| !q.trim().is_empty());

    let table_ref = format!("{}.{}", bt(schema), bt(table));
    // MySQL types COUNT(*) as BIGINT UNSIGNED, but MariaDB types it as signed
    // BIGINT - decoding the wrong signedness is a hard type-mismatch in sqlx.
    // CAST(... AS SIGNED) normalizes both to i64, which comfortably holds any
    // real row count.
    let build = |table_columns: &[String], typed: Option<&[(String, String)]>, nullable_map: Option<&HashMap<String, bool>>| -> Result<(String, String, Vec<String>, Option<String>, bool, bool), String> {
        let search_cols = match (typed, search.as_deref().map(str::trim).filter(|t| !t.is_empty())) {
            (Some(t), Some(term)) if !search_is_regex => Some(searchable_columns(t, term)),
            _ => None,
        };
        let where_clause = build_where_searching(table_columns, search_cols.as_deref(), search.as_deref(), search_is_regex, search_case_sensitive, &filters)?;
        let is_unfiltered = where_clause.sql.is_empty();

        // Keyset fast path when cursor column is provably NOT NULL (every PK).
        let keyset_ok = keyset.as_ref().filter(|ks| {
            table_columns.iter().any(|c| c == &ks.column)
                && nullable_map.and_then(|m| m.get(&ks.column)).copied() == Some(false)
        });
        if let Some(ks) = keyset_ok {
            let qc = bt(&ks.column);
            let op = if ks.after == !ks.desc { ">" } else { "<" };
            let fetch_desc = if ks.after { ks.desc } else { !ks.desc };
            let fetch_dir = if fetch_desc { "DESC" } else { "ASC" };
            let connector = if where_clause.sql.is_empty() { " WHERE" } else { " AND" };
            let data_sql = format!(
                "SELECT * FROM {table_ref}{w}{connector} {qc} {op} ? ORDER BY {qc} {fetch_dir} LIMIT ?",
                w = where_clause.sql,
            );
            return Ok((
                format!("SELECT CAST(COUNT(*) AS SIGNED) FROM {table_ref}{}", where_clause.sql),
                data_sql,
                where_clause.binds,
                Some(ks.value.clone()),
                !ks.after,
                is_unfiltered,
            ));
        }

        let order_by = if let Some(col) = sort_col.as_deref() {
            // Validate the sort column against the fetched columns so an unknown
            // name never reaches the query (mirrors the Postgres ensure_column check).
            if !table_columns.iter().any(|c| c == col) {
                return Err(format!("Unknown column: {col}"));
            }
            let dir = match sort_direction.as_deref().unwrap_or("asc") {
                "desc" => "DESC",
                _ => "ASC",
            };
            let qc = bt(col);
            // Omit `ISNULL(col)` whenever the column is NOT NULL (every PK!):
            // `ORDER BY ISNULL(id), id ASC` disables MySQL B-tree indexes and
            // forces a full-table filesort across millions of rows on every page.
            let is_not_null = nullable_map.and_then(|m| m.get(col)).copied() == Some(false);
            if is_not_null {
                format!(" ORDER BY {qc} {dir}")
            } else {
                // Emulate NULLS FIRST/LAST - real MySQL (unlike MariaDB) rejects the
                // `NULLS FIRST/LAST` syntax. `ISNULL(col)` yields 0 for non-NULLs and
                // 1 for NULLs: ordering it ASC keeps NULLs last, DESC puts NULLs first.
                match nulls_order.as_deref() {
                    Some("first") => format!(" ORDER BY ISNULL({qc}) DESC, {qc} {dir}"),
                    _ => format!(" ORDER BY ISNULL({qc}), {qc} {dir}"),
                }
            }
        } else {
            String::new()
        };
        Ok((
            format!("SELECT CAST(COUNT(*) AS SIGNED) FROM {table_ref}{}", where_clause.sql),
            format!("SELECT * FROM {table_ref}{}{} LIMIT ? OFFSET ?", where_clause.sql, order_by),
            where_clause.binds,
            None,
            false,
            is_unfiltered,
        ))
    };
    let run_page = |count_sql: String, data_sql: String, binds: Vec<String>, ks_bind: Option<String>, is_unfiltered: bool| async move {
        let mut data_q = sqlx::query(&data_sql);
        for b in &binds {
            data_q = data_q.bind(b.clone());
        }
        if let Some(ref kval) = ks_bind {
            data_q = data_q.bind(kval.clone()).bind(limit);
        } else {
            data_q = data_q.bind(limit).bind(offset);
        }
        if !include_count {
            let r = data_q.fetch_all(pool).await;
            return (Ok(-1_i64), r, String::new(), data_sql);
        }
        let count_fut = async {
            // For huge unfiltered InnoDB tables (>=100k rows), read the instant
            // information_schema estimate (<1ms) instead of blocking first paint
            // on a multi-second full-table COUNT(*).
            if is_unfiltered {
                if let Ok(Some(est)) = sqlx::query_scalar::<_, Option<i64>>(
                    "SELECT CAST(TABLE_ROWS AS SIGNED) FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
                )
                .bind(schema)
                .bind(table)
                .fetch_optional(pool)
                .await
                {
                    if let Some(n) = est {
                        if n >= 100_000 {
                            return Ok(n);
                        }
                    }
                }
            }
            let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql);
            for b in &binds {
                count_q = count_q.bind(b.clone());
            }
            count_q.fetch_one(pool).await
        };
        let (t, r) = tokio::join!(count_fut, data_q.fetch_all(pool));
        (t, r, count_sql, data_sql)
    };

    let (meta_rows, (total_res, rows_res, count_sql, data_sql), (pk, fks), keyset_reverse) = if needs_columns_first {
        // The WHERE and ORDER BY are built from, and validated against, the
        // column list, so it has to land first.
        let meta_rows = meta_q.fetch_all(pool).await.map_err(|e| format!("Failed to load columns: {e}"))?;
        let names: Vec<String> = meta_rows.iter().filter_map(|r| my_text(r, 0)).collect();
        let typed: Vec<(String, String)> = meta_rows
            .iter()
            .filter_map(|r| Some((my_text(r, 0)?, my_text(r, 1).unwrap_or_default())))
            .collect();
        let nullable_map: HashMap<String, bool> = meta_rows
            .iter()
            .filter_map(|r| Some((my_text(r, 0)?, my_text(r, 2)?.eq_ignore_ascii_case("YES"))))
            .collect();
        let (count_sql, data_sql, binds, ks_bind, ks_rev, is_unfiltered) = build(&names, Some(&typed), Some(&nullable_map))?;
        let (page, meta) = tokio::join!(run_page(count_sql, data_sql, binds, ks_bind, is_unfiltered), pk_fk);
        (meta_rows, page, meta, ks_rev)
    } else {
        let (count_sql, data_sql, binds, ks_bind, ks_rev, is_unfiltered) = build(&[], None, None)?;
        let (meta_rows, page, meta) = tokio::join!(meta_q.fetch_all(pool), run_page(count_sql, data_sql, binds, ks_bind, is_unfiltered), pk_fk);
        (meta_rows.map_err(|e| format!("Failed to load columns: {e}"))?, page, meta, ks_rev)
    };
    let total: i64 = total_res.map_err(|e| format!("Failed to count rows: {e}"))?;
    let mut rows = rows_res.map_err(|e| format!("Failed to fetch rows: {e}"))?;
    if keyset_reverse {
        rows.reverse();
    }

    // Column flags from information_schema. EXTRA carries `auto_increment` and
    // the generated-column markers; a column with either of those, or with any
    // DEFAULT, is one the insert row must not demand a value for.
    let flags_map: HashMap<String, super::query::ColumnFlags> = meta_rows
        .iter()
        .filter_map(|r| {
            let name = my_text(r, 0)?;
            let nullable = my_text(r, 2)?;
            let extra = my_text(r, 3).unwrap_or_default().to_ascii_lowercase();
            let default = my_text(r, 4);
            let auto_generated = extra.contains("auto_increment") || extra.contains("generated");
            Some((
                name,
                super::query::ColumnFlags {
                    nullable: nullable.eq_ignore_ascii_case("YES"),
                    auto_generated,
                    has_default: auto_generated || default.is_some(),
                },
            ))
        })
        .collect();

    let mut columns: Vec<ColumnInfo> = if let Some(first) = rows.first() {
        first
            .columns()
            .iter()
            .map(|c| ColumnInfo::new(c.name(), c.type_info().name().to_lowercase()))
            .collect()
    } else {
        // Empty table: derive column definitions from information_schema
        meta_rows
            .iter()
            .filter_map(|r| {
                Some(ColumnInfo::new(my_text(r, 0)?, my_text(r, 1)?.to_lowercase()))
            })
            .collect()
    };

    // The catalog's type over the wire's: a result names a binary-collation
    // text column "BLOB", which is how MariaDB's JSON (LONGTEXT, utf8mb4_bin)
    // read in the grid header, and an ENUM can come back as plain CHAR.
    let declared: HashMap<String, String> = meta_rows
        .iter()
        .filter_map(|r| Some((my_text(r, 0)?, my_text(r, 1)?.to_lowercase())))
        .collect();
    // An ENUM's values, so its cell edits from a list as a Postgres enum does;
    // it opened as free text, where a typo is an error from the server.
    let enums: HashMap<String, Vec<String>> = meta_rows
        .iter()
        .filter_map(|r| Some((my_text(r, 0)?, enum_values(&my_text(r, 5)?)?)))
        .collect();
    for col in &mut columns {
        if let Some(t) = declared.get(&col.name).filter(|t| !t.is_empty()) {
            col.data_type = t.clone();
        }
        if let Some(v) = enums.get(&col.name) {
            col.enum_values = Some(v.clone());
        }
        if let Some(f) = flags_map.get(&col.name) {
            col.nullable = f.nullable;
            col.auto_generated = f.auto_generated;
            col.has_default = f.has_default;
        }
    }

    let data: Vec<Vec<Value>> = rows
        .iter()
        .map(|row| (0..row.len()).map(|i| cell_to_json(row, i)).collect())
        .collect();

    Ok(TableRows {
        // Preview fetching is a Postgres path (pg_stats + pg_column_size).
        preview_columns: Vec::new(),
        columns,
        rows: data,
        total,
        query_ms: started.elapsed().as_millis() as u64,
        primary_key: pk,
        foreign_keys: fks,
        sql: format!("{data_sql}\n{count_sql}"),
    })
}

async fn fetch_foreign_keys(pool: &MySqlPool, schema: &str, table: &str) -> Result<Vec<ForeignKeyInfo>, String> {
    // No join to REFERENTIAL_CONSTRAINTS: REFERENCED_TABLE_NAME already marks a
    // foreign key. A key's name is only unique within its table on TiDB, which
    // calls the first one of every table `fk_1`, so a join by name repeated each
    // column once per table and a click on a key opened six equal filters.
    let rows = sqlx::query(
        "SELECT kcu.CONSTRAINT_NAME, kcu.COLUMN_NAME, \
                kcu.REFERENCED_TABLE_SCHEMA, kcu.REFERENCED_TABLE_NAME, kcu.REFERENCED_COLUMN_NAME \
         FROM information_schema.KEY_COLUMN_USAGE kcu \
         WHERE kcu.TABLE_SCHEMA = ? AND kcu.TABLE_NAME = ? \
           AND kcu.REFERENCED_TABLE_NAME IS NOT NULL \
         ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION",
    )
    .bind(schema)
    .bind(table)
    .fetch_all(pool)
    .await
    .map_err(|e| format!("Failed to load foreign keys: {e}"))?;

    let mut out: Vec<ForeignKeyInfo> = Vec::new();
    let mut current: Option<String> = None;
    for row in &rows {
        // my_text: a refused VARBINARY decode here blanked every foreign key on
        // MySQL 8+, so FK jumps and relation chips silently disappeared.
        let constraint = my_text(row, 0).unwrap_or_default();
        let column = my_text(row, 1).unwrap_or_default();
        let ref_schema = my_text(row, 2).unwrap_or_default();
        let ref_table = my_text(row, 3).unwrap_or_default();
        let ref_col = my_text(row, 4).unwrap_or_default();
        if current.as_deref() == Some(&constraint) {
            if let Some(fk) = out.last_mut() {
                fk.columns.push(column);
                fk.referenced_columns.push(ref_col);
            }
        } else {
            current = Some(constraint);
            out.push(ForeignKeyInfo {
                columns: vec![column],
                referenced_schema: ref_schema,
                referenced_table: ref_table,
                referenced_columns: vec![ref_col],
            });
        }
    }
    Ok(out)
}

pub async fn execute_sql(
    pool: &MySqlPool,
    sql: &str,
    // When `Some`, real cancellation is armed: we capture this connection's id and
    // issue `KILL QUERY <id>` on a separate connection if the receiver fires, so
    // the running statement stops server-side. Callers that can't be cancelled
    // (diff/multi paths) pass `None`.
    cancel_rx: Option<tokio::sync::oneshot::Receiver<()>>,
) -> Result<SqlResult, String> {
    let started = Instant::now();
    let query_ms = || started.elapsed().as_millis() as u64;

    // Run on a dedicated connection so its CONNECTION_ID() identifies the exact
    // backend to cancel.
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| format!("Failed to acquire connection: {e}"))?;
    if let Some(rx) = cancel_rx {
        arm_kill(pool, &mut conn, rx).await;
    }

    // A script (`CREATE DATABASE x; USE x; CREATE TABLE …`) cannot go through
    // the prepared protocol: MySQL answers 1064 and TiDB 8115 "Can not prepare
    // multiple statements", so the whole call failed. Run its statements one
    // by one on this one connection instead, which also keeps a `USE` in the
    // script in effect for the statements after it.
    let stmts = super::query::split_sql_statements(sql);
    let switches_db = stmts.iter().any(|s| super::sql_util::statement_head(s) == "use");
    let result = if stmts.len() > 1 {
        run_script_on(&mut *conn, &stmts, started).await
    } else {
        run_one_on(&mut *conn, sql).await.map(|mut out| {
            if switches_db {
                // Each call takes a connection from the pool, so a lone USE is
                // gone by the next call. Say so, rather than let the next CREATE
                // TABLE land in the connection's own database without a word.
                out.message = Some(USE_DOES_NOT_PERSIST.to_string());
            }
            out.query_ms = query_ms();
            out
        })
    };
    if switches_db {
        restore_default_database(pool, &mut conn).await;
    }
    result
}

/// Arm Stop for a run on `conn`: `KILL QUERY` its connection id from another
/// pooled connection when `rx` fires. The run's end drops the sender, which
/// disarms it.
async fn arm_kill(pool: &MySqlPool, conn: &mut sqlx::pool::PoolConnection<sqlx::MySql>, rx: tokio::sync::oneshot::Receiver<()>) {
    if let Ok(conn_id) = sqlx::query_scalar::<_, u64>("SELECT CONNECTION_ID()").fetch_one(&mut **conn).await {
        let cancel_pool = pool.clone();
        tokio::spawn(async move {
            if rx.await.is_ok() {
                // conn_id is a numeric id from the server; safe to inline.
                let _ = sqlx::query(&format!("KILL QUERY {conn_id}")).execute(&cancel_pool).await;
            }
        });
    }
}

/// One row-returning statement, streamed into the console's sink as it
/// arrives instead of collected: a 2 GB result no longer needs 2 GB here, a
/// JSON reply as large, and the window's heap after that. Rows go to the
/// result store when the sink has one. Stop is KILL QUERY, as in `execute_sql`.
pub async fn stream_into(
    pool: &MySqlPool,
    sql: &str,
    sink: &mut super::query::RowSink,
    cancel_rx: tokio::sync::oneshot::Receiver<()>,
) -> Result<SqlResult, String> {
    let started = Instant::now();
    let mut conn = pool.acquire().await.map_err(|e| format!("Failed to acquire connection: {e}"))?;
    arm_kill(pool, &mut conn, cancel_rx).await;
    let mut columns: Vec<ColumnInfo> = Vec::new();
    let mut total = 0usize;
    let mut text_protocol = false;
    loop {
        let mut stream = if text_protocol { sqlx::Executor::fetch(&mut *conn, sql) } else { sqlx::query(sql).fetch(&mut *conn) };
        let outcome: Result<(), sqlx::Error> = async {
            while let Some(row) = stream.try_next().await? {
                if total == 0 {
                    columns = row.columns().iter().map(|c| ColumnInfo::new(c.name(), c.type_info().name().to_lowercase())).collect();
                    sink.start(columns.clone()).map_err(sqlx::Error::Protocol)?;
                }
                sink.push((0..row.len()).map(|i| cell_to_json(&row, i)).collect()).map_err(sqlx::Error::Protocol)?;
                total += 1;
            }
            Ok(())
        }
        .await;
        drop(stream);
        match outcome {
            // Some statements can't be prepared: run them again as text, once,
            // if nothing has streamed yet.
            Err(e) if total == 0 && !text_protocol && unsupported_in_prepared(&e) => text_protocol = true,
            Err(e) => return Err(format!("Query failed: {e}")),
            Ok(()) => break,
        }
    }
    if total > 0 {
        sink.finish()?;
    } else {
        // No row to read the columns off: an empty SELECT showed no headers.
        columns = describe_columns(&mut conn, sql).await;
    }
    Ok(SqlResult {
        columns,
        rows: vec![],
        row_count: Some(total as i64),
        message: None,
        query_ms: started.elapsed().as_millis() as u64,
        sql: sql.to_string(),
    })
}

/// Put a connection that ran `USE` back on the pool's own database. Left as it
/// was, the connection went back to the pool still pointed at the other
/// database, and whichever later call happened to draw it ran there: a
/// `CREATE TABLE orders … REFERENCES customers` failed with "Table
/// 'ecommerce.customers' doesn't exist" while the call before it, on another
/// connection, had made `customers` in the connection's database. When there
/// is no default to go back to, the connection is closed instead of reused.
async fn restore_default_database(pool: &MySqlPool, conn: &mut sqlx::pool::PoolConnection<sqlx::MySql>) {
    let opts = pool.connect_options();
    let restored = match opts.get_database().filter(|d| !d.is_empty()) {
        Some(db) => sqlx::Executor::execute(&mut **conn, format!("USE {}", bt(db)).as_str()).await.is_ok(),
        None => false,
    };
    if !restored {
        conn.close_on_drop();
    }
}

/// What a lone `USE db` reports: it switched one pooled connection, not the session.
pub(crate) const USE_DOES_NOT_PERSIST: &str = "USE only applies to this call: every call runs on a pooled connection. \
     Qualify names (`db`.`table`), put USE in the same call as the statements that need it, \
     or switch database from Stroke's database picker.";

/// The statements of a script, in order, on one connection. Stops at the
/// first failure and says which statement it was and that the ones before it
/// already ran (MySQL commits DDL implicitly, so there is nothing to roll back).
/// The last statement that returned rows is the result; otherwise the summed
/// affected-row count.
async fn run_script_on(
    conn: &mut sqlx::MySqlConnection,
    stmts: &[String],
    started: Instant,
) -> Result<SqlResult, String> {
    let n = stmts.len();
    let mut affected: i64 = 0;
    let mut last_rows: Option<SqlResult> = None;
    for (i, stmt) in stmts.iter().enumerate() {
        match run_one_on(conn, stmt).await {
            Ok(r) if !r.columns.is_empty() => last_rows = Some(r),
            Ok(r) => affected += r.row_count.unwrap_or(0),
            Err(e) => {
                let done = if i == 0 {
                    "Nothing ran.".to_string()
                } else if i == 1 {
                    "Statement 1 already ran.".to_string()
                } else {
                    format!("Statements 1-{i} already ran.")
                };
                let e = e.trim_start_matches("Statement failed: ").trim_start_matches("Query failed: ");
                return Err(format!("Statement {} of {n} failed: {e}\nFailed statement: {}\n{done}", i + 1, first_line(stmt)));
            }
        }
    }
    let query_ms = started.elapsed().as_millis() as u64;
    let joined = stmts.join(";\n");
    if let Some(mut r) = last_rows {
        r.query_ms = query_ms;
        r.sql = joined;
        return Ok(r);
    }
    Ok(SqlResult {
        columns: vec![],
        rows: vec![],
        row_count: Some(affected),
        message: Some(format!("{n} statements ran, {}", super::query::affected_message("", affected))),
        query_ms,
        sql: joined,
    })
}

/// A connection that writes DDL the way a stock server reads it. The app's pool
/// turns on ANSI_QUOTES (see connection.rs), which makes SHOW CREATE use double
/// quotes: a dump restored with the mysql client, or DDL pasted elsewhere,
/// failed on CREATE TABLE "products". This one has ANSI_QUOTES off, and is
/// detached so the changed mode never goes back into the pool.
pub(crate) async fn backtick_conn(pool: &MySqlPool) -> Result<sqlx::MySqlConnection, String> {
    let mut conn = pool.acquire().await.map_err(|e| format!("Failed to acquire connection: {e}"))?.detach();
    sqlx::query("SET SESSION sql_mode = TRIM(BOTH ',' FROM REPLACE(CONCAT(',', @@SESSION.sql_mode, ','), ',ANSI_QUOTES,', ','))")
        .execute(&mut conn)
        .await
        .map_err(|e| format!("Failed to set sql_mode: {e}"))?;
    Ok(conn)
}

/// A statement's result columns, without running it again: what an empty result
/// reports. Empty when the server can't prepare it (SHOW and the like).
async fn describe_columns(conn: &mut sqlx::MySqlConnection, sql: &str) -> Vec<ColumnInfo> {
    match sqlx::Executor::describe(conn, sql).await {
        Ok(d) => d.columns().iter().map(|c| ColumnInfo::new(c.name(), c.type_info().name().to_lowercase())).collect(),
        Err(_) => Vec::new(),
    }
}

/// A statement's first line, cut to 120 characters, for an error message.
fn first_line(sql: &str) -> String {
    let line = sql.trim().lines().next().unwrap_or("");
    match line.char_indices().nth(120) {
        Some((at, _)) => format!("{}…", &line[..at]),
        None => line.to_string(),
    }
}

/// One statement on `conn`: prepared first, then the text protocol for the
/// statements the server refuses to prepare.
async fn run_one_on(conn: &mut sqlx::MySqlConnection, sql: &str) -> Result<SqlResult, String> {
    let started = Instant::now();
    let query_ms = || started.elapsed().as_millis() as u64;
    let head = super::sql_util::statement_head(sql);
    let is_select = matches!(head.as_str(), "select" | "show" | "explain" | "describe" | "desc" | "with" | "call");

    if is_select {
        let first = collect_result_rows(sqlx::query(sql).fetch(&mut *conn)).await;
        let (columns, data, capped) = match first {
            Err(e) if unsupported_in_prepared(&e) => collect_result_rows(sqlx::Executor::fetch(&mut *conn, sql)).await,
            other => other,
        }
        .map_err(|e| format!("Query failed: {e}"))?;
        // An empty result has no row to read its columns off.
        let columns = if columns.is_empty() { describe_columns(conn, sql).await } else { columns };

        let row_count = data.len() as i64;
        return Ok(SqlResult {
            columns,
            rows: data,
            row_count: Some(row_count),
            message: if capped { Some(super::query::budget_message(row_count as usize)) } else { None },
            query_ms: query_ms(),
            sql: sql.to_string(),
        });
    }

    let result = match sqlx::query(sql).execute(&mut *conn).await {
        Ok(r) => r,
        Err(e) if unsupported_in_prepared(&e) => sqlx::Executor::execute(&mut *conn, sql).await.map_err(|e| format!("Statement failed: {e}"))?,
        Err(e) => return Err(format!("Statement failed: {e}")),
    };
    let affected = result.rows_affected() as i64;
    Ok(SqlResult {
        columns: vec![],
        rows: vec![],
        row_count: Some(affected),
        message: Some(super::query::affected_message(sql, affected)),
        query_ms: query_ms(),
        sql: sql.to_string(),
    })
}

/// MySQL refuses to prepare some statements: CREATE / DROP PROCEDURE,
/// FUNCTION, TRIGGER and EVENT, SHOW CREATE TRIGGER and a few more (error
/// 1295). `sqlx::query` always prepares, so those are run again as a bare
/// `&str`, which sqlx sends over the text protocol. TiDB refuses a script
/// with 8115 ("Can not prepare multiple statements").
fn unsupported_in_prepared(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(|d| d.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>())
        .is_some_and(|m| matches!(m.number(), 1295 | 8115))
}

/// Rows of a result as JSON, converted as they stream in so the driver rows
/// are dropped at once (keeping the Vec<MySqlRow> beside the JSON would double
/// peak memory on a large result). Stops at EXECUTE_SQL_MAX_ROWS.
async fn collect_result_rows(
    mut stream: futures::stream::BoxStream<'_, Result<sqlx::mysql::MySqlRow, sqlx::Error>>,
) -> Result<(Vec<ColumnInfo>, Vec<Vec<Value>>, bool), sqlx::Error> {
    let mut columns: Vec<ColumnInfo> = Vec::new();
    let mut data: Vec<Vec<Value>> = Vec::new();
    let mut budget = super::query::CollectBudget::default();
    while let Some(row) = stream.try_next().await? {
        if data.is_empty() {
            columns = row
                .columns()
                .iter()
                .map(|c| ColumnInfo::new(c.name(), c.type_info().name().to_lowercase()))
                .collect();
        }
        let cells: Vec<Value> = (0..row.len()).map(|i| cell_to_json(&row, i)).collect();
        let fits = budget.take(&cells);
        data.push(cells);
        if !fits || data.len() >= EXECUTE_SQL_MAX_ROWS {
            return Ok((columns, data, true));
        }
    }
    Ok((columns, data, false))
}

pub async fn update_table_cell(
    pool: &MySqlPool,
    schema: &str,
    table: &str,
    primary_key: HashMap<String, Value>,
    column: &str,
    value: &Value,
) -> Result<(), String> {
    let pk_columns = fetch_primary_key(pool, schema, table).await?;
    if pk_columns.is_empty() {
        return Err("Cannot update row: table has no primary key".into());
    }
    let pk_parts: Vec<String> = pk_columns.iter().map(|c| format!("{} = ?", bt(c))).collect();
    let sql = format!("UPDATE {}.{} SET {} = ? WHERE {}", bt(schema), bt(table), bt(column), pk_parts.join(" AND "));

    let mut q = sqlx::query(&sql);
    q = bind_value(q, value);
    for col in &pk_columns {
        let pk_val = primary_key.get(col).ok_or_else(|| format!("Missing primary key column: {col}"))?;
        q = bind_value(q, pk_val);
    }
    q.execute(pool).await.map_err(|e| format!("Update failed: {e}"))?;
    Ok(())
}

pub async fn insert_table_row(
    pool: &MySqlPool,
    schema: &str,
    table: &str,
    values: HashMap<String, Value>,
) -> Result<Vec<Value>, String> {
    // The INSERT and the LAST_INSERT_ID()/re-fetch run on ONE pinned connection:
    // LAST_INSERT_ID() is connection-scoped, and a second pool acquire can land
    // on a different connection (returning 0 or a stale id) whenever background
    // work is also using the pool.
    let mut conn = pool
        .acquire()
        .await
        .map_err(|e| format!("Failed to acquire connection: {e}"))?;
    insert_row_on(&mut conn, schema, table, &values).await
}

/// Insert one row on the given connection and read it back. Shared by the
/// single-row insert and the transactional apply (which passes its transaction).
async fn insert_row_on(
    conn: &mut sqlx::MySqlConnection,
    schema: &str,
    table: &str,
    values: &HashMap<String, Value>,
) -> Result<Vec<Value>, String> {
    let meta_rows = sqlx::query(
        "SELECT COLUMN_NAME, IS_NULLABLE, COLUMN_DEFAULT, EXTRA \
         FROM information_schema.COLUMNS \
         WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
         ORDER BY ORDINAL_POSITION",
    )
    .bind(schema)
    .bind(table)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| format!("Failed to load column metadata: {e}"))?;

    if meta_rows.is_empty() {
        return Err(format!("Table not found: {schema}.{table}"));
    }

    let mut column_order: Vec<String> = Vec::new();
    let mut optional: HashMap<String, bool> = HashMap::new();
    let mut auto_increment_col: Option<String> = None;

    for row in &meta_rows {
        // my_text throughout: on MySQL 8+ these can arrive VARBINARY. A refused
        // decode of EXTRA silently lost AUTO_INCREMENT, so the new id was never
        // read back and the inserted row came back with a NULL key.
        let name = my_text(row, 0).ok_or("Invalid column name in information_schema")?;
        let is_nullable = my_text(row, 1).unwrap_or_else(|| "NO".to_string());
        let default_val = my_text(row, 2);
        let extra = my_text(row, 3).unwrap_or_default();
        let is_auto = extra.to_lowercase().contains("auto_increment");
        let opt = is_auto || default_val.is_some() || is_nullable.eq_ignore_ascii_case("YES");
        if is_auto {
            auto_increment_col = Some(name.clone());
        }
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
            return Err(format!("Column \"{name}\" is required (NOT NULL, no default)"));
        }
    }

    let mut col_names: Vec<String> = values.keys().cloned().collect();
    col_names.sort();

    let cols: Vec<String> = col_names.iter().map(|c| bt(c)).collect();
    let placeholders: Vec<&str> = col_names.iter().map(|_| "?").collect();
    let sql = format!("INSERT INTO {}.{} ({}) VALUES ({})", bt(schema), bt(table), cols.join(", "), placeholders.join(", "));

    let mut q = sqlx::query(&sql);
    for col in &col_names {
        let value = values
            .get(col)
            .ok_or_else(|| format!("Missing value for column: {col}"))?;
        q = bind_value(q, value);
    }
    q.execute(&mut *conn).await.map_err(|e| format!("Insert failed: {e}"))?;

    // Re-fetch the inserted row
    let fetched = if let Some(ai_col) = &auto_increment_col {
        let last_id: u64 = sqlx::query_scalar("SELECT LAST_INSERT_ID()")
            .fetch_one(&mut *conn)
            .await
            .map_err(|e| format!("Failed to get last insert ID: {e}"))?;
        let sel = format!("SELECT * FROM {}.{} WHERE {} = ? LIMIT 1", bt(schema), bt(table), bt(ai_col));
        sqlx::query(&sel).bind(last_id as i64).fetch_optional(&mut *conn).await
            .map_err(|e| format!("Failed to fetch inserted row: {e}"))?
    } else {
        let pk_cols = fetch_primary_key(&mut *conn, schema, table).await.unwrap_or_default();
        if !pk_cols.is_empty() && pk_cols.iter().all(|c| values.contains_key(c)) {
            let where_parts: Vec<String> = pk_cols.iter().map(|c| format!("{} = ?", bt(c))).collect();
            let sel = format!("SELECT * FROM {}.{} WHERE {} LIMIT 1", bt(schema), bt(table), where_parts.join(" AND "));
            let mut sel_q = sqlx::query(&sel);
            for pk_col in &pk_cols {
                let value = values
                    .get(pk_col)
                    .ok_or_else(|| format!("Missing value for column: {pk_col}"))?;
                sel_q = bind_value(sel_q, value);
            }
            sel_q.fetch_optional(&mut *conn).await.map_err(|e| format!("Failed to fetch inserted row: {e}"))?
        } else {
            None
        }
    };

    if let Some(row) = fetched {
        Ok(column_order
            .iter()
            .map(|name| {
                let idx = row.columns().iter().position(|c| c.name() == name.as_str()).unwrap_or(0);
                cell_to_json(&row, idx)
            })
            .collect())
    } else {
        Ok(column_order.iter().map(|name| values.get(name).cloned().unwrap_or(Value::Null)).collect())
    }
}

pub async fn delete_table_rows(
    pool: &MySqlPool,
    schema: &str,
    table: &str,
    primary_keys: Vec<HashMap<String, Value>>,
) -> Result<u64, String> {
    if primary_keys.is_empty() {
        return Ok(0);
    }
    let pk_columns = fetch_primary_key(pool, schema, table).await?;
    if pk_columns.is_empty() {
        return Err("Cannot delete rows: table has no primary key".into());
    }

    // Single-column PK: batch into `IN (…)` chunks so deleting N selected rows
    // doesn't cost N round-trips. Composite PKs keep the per-row loop.
    if pk_columns.len() == 1 {
        let col = &pk_columns[0];
        let mut total = 0u64;
        for chunk in primary_keys.chunks(100) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!("DELETE FROM {}.{} WHERE {} IN ({placeholders})", bt(schema), bt(table), bt(col));
            let mut q = sqlx::query(&sql);
            for pk_map in chunk {
                let val = pk_map.get(col).ok_or_else(|| format!("Missing primary key: {col}"))?;
                q = bind_value(q, val);
            }
            let res = q.execute(pool).await.map_err(|e| format!("Delete failed: {e}"))?;
            total += res.rows_affected();
        }
        return Ok(total);
    }

    let where_parts: Vec<String> = pk_columns.iter().map(|c| format!("{} = ?", bt(c))).collect();
    let sql = format!("DELETE FROM {}.{} WHERE {}", bt(schema), bt(table), where_parts.join(" AND "));

    let mut total = 0u64;
    for pk_map in primary_keys {
        let mut q = sqlx::query(&sql);
        for col in &pk_columns {
            let val = pk_map.get(col).ok_or_else(|| format!("Missing primary key: {col}"))?;
            q = bind_value(q, val);
        }
        let res = q.execute(pool).await.map_err(|e| format!("Delete failed: {e}"))?;
        total += res.rows_affected();
    }
    Ok(total)
}

/// Apply a grid's staged edits, deletions and insert as one transaction - the
/// MySQL side of `query::apply_table_changes`. Each edited row is one UPDATE of
/// all its changed columns, and every UPDATE/DELETE must match exactly one row
/// (sqlx connects with CLIENT_FOUND_ROWS, so a row rewritten with the value it
/// already held still counts as matched).
///
/// A table on a non-transactional engine (MyISAM, MEMORY, …) can't roll back,
/// so this refuses it with `NOT_TRANSACTIONAL` rather than promise an
/// all-or-nothing write it can't deliver; the UI then writes change by change.
pub async fn apply_table_changes(
    pool: &MySqlPool,
    schema: &str,
    table: &str,
    updates: Vec<super::query::RowUpdate>,
    deletes: Vec<HashMap<String, Value>>,
    insert: Option<HashMap<String, Value>>,
) -> Result<super::query::ApplyChangesResult, String> {
    use super::query::{row_count_error, describe_pk, ApplyChangesResult, NOT_TRANSACTIONAL};

    let engine_row = sqlx::query("SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?")
        .bind(schema)
        .bind(table)
        .fetch_optional(pool)
        .await
        .map_err(|e| format!("Failed to load table metadata: {e}"))?
        .ok_or_else(|| format!("Table not found: {schema}.{table}"))?;
    // A view has no engine of its own (NULL); its writes land in the base table.
    if let Some(engine) = my_text(&engine_row, 0) {
        let transactional = ["innodb", "ndbcluster", "ndb", "rocksdb", "tokudb"]
            .contains(&engine.to_ascii_lowercase().as_str());
        if !transactional {
            return Err(format!("Table engine {engine} {NOT_TRANSACTIONAL}"));
        }
    }

    let pk_columns = if updates.is_empty() && deletes.is_empty() {
        Vec::new()
    } else {
        let pk = fetch_primary_key(pool, schema, table).await?;
        if pk.is_empty() {
            return Err("Cannot apply changes: table has no primary key".into());
        }
        pk
    };
    let pk_value = |primary_key: &HashMap<String, Value>, c: &str| -> Result<Value, String> {
        primary_key.get(c).cloned().ok_or_else(|| format!("Missing primary key column: {c}"))
    };
    let where_sql = pk_columns.iter().map(|c| format!("{} = ?", bt(c))).collect::<Vec<_>>().join(" AND ");
    let table_ref = format!("{}.{}", bt(schema), bt(table));

    let mut tx = pool.begin().await.map_err(|e| format!("Could not start a transaction: {e}"))?;
    let mut updated = 0_u64;
    let mut deleted = 0_u64;

    for row in &updates {
        if row.values.is_empty() {
            continue;
        }
        let pk_vals = pk_columns.iter().map(|c| pk_value(&row.primary_key, c)).collect::<Result<Vec<_>, _>>()?;
        let mut cols: Vec<&String> = row.values.keys().collect();
        cols.sort();
        let sets = cols.iter().map(|c| format!("{} = ?", bt(c))).collect::<Vec<_>>().join(", ");
        let sql = format!("UPDATE {table_ref} SET {sets} WHERE {where_sql}");
        let mut q = sqlx::query(&sql);
        for c in &cols {
            q = bind_value(q, &row.values[*c]);
        }
        for v in &pk_vals {
            q = bind_value(q, v);
        }
        let n = q
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Update failed ({}): {e}", describe_pk(&pk_columns, &row.primary_key)))?
            .rows_affected();
        if n != 1 {
            return Err(row_count_error(&pk_columns, &row.primary_key, n));
        }
        updated += 1;
    }

    if !deletes.is_empty() {
        let sql = format!("DELETE FROM {table_ref} WHERE {where_sql}");
        for primary_key in &deletes {
            let pk_vals = pk_columns.iter().map(|c| pk_value(primary_key, c)).collect::<Result<Vec<_>, _>>()?;
            let mut q = sqlx::query(&sql);
            for v in &pk_vals {
                q = bind_value(q, v);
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

    let inserted = match insert.filter(|v| !v.is_empty()) {
        Some(values) => Some(insert_row_on(&mut tx, schema, table, &values).await?),
        None => None,
    };

    tx.commit().await.map_err(|e| format!("Could not commit: {e}"))?;
    Ok(ApplyChangesResult { updated, deleted, inserted })
}

fn bind_value<'q>(
    q: sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments>,
    value: &'q Value,
) -> sqlx::query::Query<'q, sqlx::MySql, sqlx::mysql::MySqlArguments> {
    match value {
        Value::Null => q.bind(None::<String>),
        Value::Bool(b) => q.bind(*b as i64),
        Value::Number(n) if n.is_i64() => q.bind(n.as_i64().unwrap()),
        Value::Number(n) if n.is_u64() => q.bind(n.as_u64().unwrap()),
        Value::Number(n) => q.bind(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => q.bind(s.as_str()),
        other => q.bind(other.to_string()),
    }
}


#[cfg(test)]
mod tests {
    use super::is_plain_text;

    #[test]
    fn a_database_name_is_plain_text() {
        // The case that broke the switcher: `SHOW DATABASES` types this column
        // as VARBINARY, so it arrived as bytes and was rendered "[18 bytes]".
        assert!(is_plain_text("information_schema"));
        assert!(is_plain_text("shop"));
    }

    #[test]
    fn text_with_ordinary_whitespace_is_still_text() {
        assert!(is_plain_text("two words"));
        assert!(is_plain_text("a\tb\nc\r"));
    }

    #[test]
    fn control_bytes_and_nuls_are_not_text() {
        assert!(!is_plain_text("\u{0}"));
        assert!(!is_plain_text("png\u{1}\u{2}"));
        assert!(!is_plain_text("\u{7}bell"));
    }

    #[test]
    fn empty_is_not_text() {
        // An empty BLOB is not a name; let it report its length instead.
        assert!(!is_plain_text(""));
    }
}

/// Against the dialect-matrix container (`docker compose -f docker/dialects.yml
/// up -d mysql`), like `dialect_matrix`: `cargo test --lib mysql_live -- --ignored`.
#[cfg(test)]
mod mysql_live {
    use super::*;

    async fn pool() -> MySqlPool {
        MySqlPool::connect("mysql://root:stroke@127.0.0.1:53306/shop").await.expect("stroke-test-mysql is running")
    }

    /// A plain open fetches everything in one stage; a sorted one fetches the
    /// columns first. Both must return the same rows, columns, key and count.
    #[tokio::test]
    #[ignore]
    async fn plain_and_sorted_opens_agree() {
        let pool = pool().await;
        let plain = get_table_rows(&pool, "shop", "customers", 50, 0, None, false, false, None, None, None, true, true, None, None)
            .await
            .unwrap();
        assert!(!plain.columns.is_empty() && !plain.rows.is_empty());
        assert_eq!(plain.total, plain.rows.len() as i64);
        assert!(!plain.primary_key.is_empty(), "primary key read back");
        let first = plain.columns[0].name.clone();
        let sorted = get_table_rows(&pool, "shop", "customers", 50, 0, None, false, false, Some(first), Some("desc".into()), None, true, true, None, None)
            .await
            .unwrap();
        assert_eq!(sorted.columns.len(), plain.columns.len());
        assert_eq!(sorted.total, plain.total);
        assert_eq!(sorted.primary_key, plain.primary_key);
        assert!(get_table_rows(&pool, "shop", "customers", 50, 0, None, false, false, Some("nope".into()), None, None, true, true, None, None)
            .await
            .unwrap_err()
            .contains("Unknown column"));
    }

    /// The bug behind "No columns visible": an empty table must still come back
    /// with its columns, from the catalog.
    #[tokio::test]
    #[ignore]
    async fn an_empty_table_still_has_columns() {
        let pool = pool().await;
        sqlx::query("CREATE TABLE IF NOT EXISTS stroke_empty_probe (id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY, name TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        let r = get_table_rows(&pool, "shop", "stroke_empty_probe", 50, 0, None, false, false, None, None, None, true, true, None, None)
            .await
            .unwrap();
        let names: Vec<&str> = r.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["id", "name"]);
        assert_eq!((r.total, r.rows.len()), (0, 0));
        assert_eq!(r.primary_key, ["id"]);
        sqlx::query("DROP TABLE stroke_empty_probe").execute(&pool).await.unwrap();
    }
}

/// The AI chat's `execute_sql` path (`open_mysql` pool with its after-connect
/// session setup, then `execute_sql`), run with the statements a model sends
/// for "create the ecommerce db and seed". Point it at MySQL or TiDB:
/// `STROKE_AI_MYSQL=127.0.0.1:4000:root::test cargo test --lib ai_tool_live -- --ignored --nocapture`
/// (host:port:user:password:database).
#[cfg(test)]
mod ai_tool_live {
    use super::*;
    use crate::db::connection::{open_mysql, MysqlConfig};

    fn config() -> Option<MysqlConfig> {
        let spec = std::env::var("STROKE_AI_MYSQL").ok()?;
        let p: Vec<&str> = spec.splitn(5, ':').collect();
        Some(MysqlConfig {
            via: None,
            name: "ai".into(),
            host: p[0].into(),
            port: p[1].parse().unwrap(),
            user: p[2].into(),
            password: p[3].into(),
            database: p[4].into(),
            ssl: false,
            ssl_mode: None,
            ssl_root_cert: None,
            ssh: None,
            timezone: None,
        })
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore]
    async fn ai_tool_live_ecommerce_script() {
        let Some(cfg) = config() else { return };
        let pool = open_mysql(&cfg).await.expect("connect");
        let tables = ["order_items", "orders", "products", "customers", "a1", "a2"];
        for t in tables {
            let _ = execute_sql(&pool, &format!("DROP TABLE IF EXISTS `{t}`"), None).await;
        }
        let _ = execute_sql(&pool, "DROP DATABASE IF EXISTS ecommerce", None).await;
        let steps = [
            "CREATE TABLE `customers` (\n  `id` INT AUTO_INCREMENT PRIMARY KEY,\n  `name` VARCHAR(100) NOT NULL,\n  `email` VARCHAR(255) NOT NULL UNIQUE,\n  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP\n)",
            "CREATE DATABASE ecommerce",
            "CREATE TABLE `products` (`id` INT AUTO_INCREMENT PRIMARY KEY, `name` VARCHAR(200) NOT NULL, `price` DECIMAL(10,2) NOT NULL, `stock` INT NOT NULL DEFAULT 0)",
            "CREATE TABLE `orders` (`id` INT AUTO_INCREMENT PRIMARY KEY, `customer_id` INT NOT NULL, `status` VARCHAR(20) NOT NULL DEFAULT 'pending', `ordered_at` DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`))",
            "CREATE TABLE `order_items` (`id` INT AUTO_INCREMENT PRIMARY KEY, `order_id` INT NOT NULL, `product_id` INT NOT NULL, `quantity` INT NOT NULL, `unit_price` DECIMAL(10,2) NOT NULL, FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`), FOREIGN KEY (`product_id`) REFERENCES `products`(`id`))",
            "INSERT INTO `customers` (`name`, `email`) VALUES ('Alice Smith', 'alice@example.com'), ('Bob Jones', 'bob@example.com')",
            "INSERT INTO `products` (`name`, `price`, `stock`) VALUES ('Laptop', 999.99, 10), ('Mouse', 19.99, 200)",
            "INSERT INTO `orders` (`customer_id`, `status`) VALUES (1, 'shipped'), (2, 'pending')",
            "INSERT INTO `order_items` (`order_id`, `product_id`, `quantity`, `unit_price`) VALUES (1, 1, 1, 999.99), (1, 2, 2, 19.99), (2, 2, 1, 19.99)",
            // A script in one call: refused by the prepared protocol before.
            "CREATE TABLE a1 (id INT PRIMARY KEY); CREATE TABLE a2 (id INT PRIMARY KEY);",
            "CREATE TABLE ecommerce.t1 (id INT PRIMARY KEY)",
            // USE inside the script holds for the rest of it.
            "USE ecommerce; CREATE TABLE t2 (id INT PRIMARY KEY); INSERT INTO t2 VALUES (1), (2)",
        ];
        let mut failed = Vec::new();
        for sql in steps {
            match execute_sql(&pool, sql, None).await {
                Ok(r) => println!("OK   {:?} :: {}", r.message, sql.lines().next().unwrap()),
                Err(e) => {
                    println!("FAIL {e} :: {}", sql.lines().next().unwrap());
                    failed.push((sql, e));
                }
            }
        }
        let t2 = execute_sql(&pool, "SELECT COUNT(*) FROM ecommerce.t2", None).await;
        // A lone USE says it does not carry over to the next call.
        let used = execute_sql(&pool, "USE ecommerce", None).await.unwrap();
        // A failing script says which statement failed and what already ran.
        let partial = execute_sql(&pool, "INSERT INTO a1 VALUES (1); INSERT INTO nope VALUES (1); INSERT INTO a1 VALUES (2)", None).await;
        // ANSI_QUOTES is on: a double-quoted value is a column name.
        let quoted = execute_sql(&pool, "INSERT INTO customers (name, email) VALUES (\"Carol\", \"c@x.io\")", None).await;
        for t in tables {
            let _ = execute_sql(&pool, &format!("DROP TABLE IF EXISTS `{t}`"), None).await;
        }
        let _ = execute_sql(&pool, "DROP DATABASE IF EXISTS ecommerce", None).await;
        assert!(failed.is_empty(), "{failed:#?}");
        assert_eq!(t2.unwrap().rows[0][0], json!(2));
        assert_eq!(used.message.as_deref(), Some(USE_DOES_NOT_PERSIST));
        let partial = partial.unwrap_err();
        println!("{partial}");
        assert!(partial.starts_with("Statement 2 of 3 failed") && partial.contains("Statement 1 already ran"), "{partial}");
        let quoted = quoted.unwrap_err();
        println!("{quoted}");
        assert!(quoted.contains("Unknown column"), "{quoted}");
    }
}

#[cfg(test)]
mod search_pruning_tests {
    use super::*;

    fn typed() -> Vec<(String, String)> {
        vec![
            ("id".into(), "int".into()),
            ("name".into(), "varchar".into()),
            ("price".into(), "decimal".into()),
            ("created_at".into(), "datetime".into()),
            ("meta".into(), "json".into()),
        ]
    }

    #[test]
    fn a_word_reads_only_text_columns() {
        assert_eq!(searchable_columns(&typed(), "Product"), vec!["name".to_string(), "meta".to_string()]);
    }

    #[test]
    fn digits_read_numbers_and_dates_too() {
        assert_eq!(searchable_columns(&typed(), "2026"), vec!["id", "name", "price", "created_at", "meta"]);
    }

    #[test]
    fn nothing_searchable_is_false_not_unfiltered() {
        let names: Vec<String> = vec!["id".into(), "created_at".into()];
        let w = build_where_searching(&names, Some(&[]), Some("abc"), false, false, &[]).unwrap();
        assert!(w.sql.contains("FALSE"), "{}", w.sql);
        assert!(w.binds.is_empty());
    }

    #[test]
    fn untyped_search_is_unchanged() {
        let names: Vec<String> = vec!["id".into(), "name".into()];
        let a = build_where(&names, Some("x"), false, false, &[]).unwrap();
        assert_eq!(a.binds.len(), 2);
    }
}

#[cfg(test)]
mod empty_result_tests {
    /// Against MySQL or MariaDB (STROKE_TEST_MYSQL_URL, a mysql:// URL with a
    /// database): a SELECT that matches nothing still names its columns.
    #[tokio::test]
    async fn live_empty_select_keeps_its_columns() {
        let Ok(url) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let pool = sqlx::MySqlPool::connect(&url).await.unwrap();
        let mut conn = pool.acquire().await.unwrap();
        let r = super::run_one_on(&mut conn, "SELECT 1 AS n, 'x' AS label FROM DUAL WHERE 1 = 0").await.unwrap();
        assert!(r.rows.is_empty());
        assert_eq!(r.columns.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["n", "label"]);
    }
}

#[cfg(test)]
mod live_cell_tests {
    use serde_json::{json, Value};

    /// Against MySQL (STROKE_TEST_MYSQL_URL): values chrono and serde_json
    /// can't hold show as MySQL prints them, over the text protocol (the
    /// console) and the binary one (the table browser) alike (#486, #487, #488).
    #[tokio::test]
    #[ignore]
    async fn live_mysql_cells_show_what_mysql_stores() {
        let Ok(base) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let admin = sqlx::MySqlPool::connect(&base).await.unwrap();
        sqlx::raw_sql("DROP DATABASE IF EXISTS stroke_cells; CREATE DATABASE stroke_cells;").execute(&admin).await.unwrap();
        let pool = sqlx::mysql::MySqlPoolOptions::new().max_connections(1).connect(&format!("{base}/stroke_cells")).await.unwrap();
        sqlx::raw_sql(
            "SET SESSION sql_mode = '';
             CREATE TABLE c (d DATE, d2 DATE, dt DATETIME(6), ts TIMESTAMP NULL, t1 TIME, t2 TIME, t3 TIME(3), t4 TIME,
                             pt GEOMETRY, pt2 POINT SRID 4326, f FLOAT, f2 FLOAT, db DOUBLE,
                             u BIGINT UNSIGNED, i BIGINT, i2 BIGINT, small BIGINT);
             INSERT INTO c VALUES ('0000-00-00', '2026-00-15', '0000-00-00 00:00:00', '0000-00-00 00:00:00',
                                   '838:59:59', '-01:30:00', '25:00:00.5', '12:34:56',
                                   ST_GeomFromText('POINT(1 2)'), ST_GeomFromText('POINT(45 10)', 4326), 0.1, 3.4028235e38, 0.1,
                                   18446744073709551615, 1234567890123456789, -9223372036854775808, 42);",
        ).execute(&pool).await.unwrap();
        let want = [
            ("d", json!("0000-00-00")), ("d2", json!("2026-00-15")), ("dt", json!("0000-00-00 00:00:00")),
            ("ts", json!("0000-00-00 00:00:00")), ("t1", json!("838:59:59")), ("t2", json!("-01:30:00")),
            ("t3", json!("25:00:00.500")), ("t4", json!("12:34:56")),
            // Storage order (x = longitude), as EWKT readers expect; MySQL's
            // ST_AsText flips a geographic SRS to latitude first.
            ("pt", json!("POINT(1 2)")), ("pt2", json!("SRID=4326;POINT(10 45)")),
            ("f", json!(0.1)), ("db", json!(0.1)),
            ("u", json!("18446744073709551615")), ("i", json!("1234567890123456789")),
            ("i2", json!("-9223372036854775808")), ("small", json!(42)),
        ];
        let cols = want.iter().map(|(c, _)| *c).collect::<Vec<_>>().join(", ");
        let sql = format!("SELECT {cols} FROM c");
        let text = sqlx::raw_sql(&sql).fetch_one(&pool).await.unwrap();
        let binary = sqlx::query(&format!("{sql} WHERE ? = 1")).bind(1).fetch_one(&pool).await.unwrap();
        let mut bad = Vec::new();
        for (proto, row) in [("text", &text), ("binary", &binary)] {
            for (i, (col, want)) in want.iter().enumerate() {
                let got = super::cell_to_json(row, i);
                if got != *want { bad.push(format!("{proto} {col}: got {got}, want {want}")); }
            }
        }
        assert!(bad.is_empty(), "\n{}", bad.join("\n"));
        // The largest FLOAT: the binary value is the f32 itself, the text one
        // is MySQL's own 6-digit spelling, as the mysql client shows it.
        let bin = sqlx::query("SELECT f2 FROM c WHERE ? = 1").bind(1).fetch_one(&pool).await.unwrap();
        assert_eq!(super::cell_to_json(&bin, 0), json!(3.4028235e38));
        let txt = sqlx::raw_sql("SELECT f2 FROM c").fetch_one(&pool).await.unwrap();
        assert_eq!(super::cell_to_json(&txt, 0), json!(3.40282e38));
        let null: Value = super::cell_to_json(&sqlx::query("SELECT CAST(NULL AS TIME)").fetch_one(&pool).await.unwrap(), 0);
        assert_eq!(null, Value::Null);
        pool.close().await;
        sqlx::query("DROP DATABASE stroke_cells").execute(&admin).await.unwrap();
    }
}

#[cfg(test)]
mod foreign_key_tests {
    /// Against TiDB (STROKE_TEST_MYSQL_URL, a mysql:// URL without a database),
    /// where the keys of every table are called fk_1, fk_2 and so on. MySQL and
    /// MariaDB give each its own name, so there it only checks the plain case.
    #[tokio::test]
    #[ignore]
    async fn live_foreign_key_columns_come_once() {
        let Ok(url) = std::env::var("STROKE_TEST_MYSQL_URL") else { return };
        let pool = sqlx::MySqlPool::connect(&url).await.unwrap();
        sqlx::raw_sql(
            "DROP DATABASE IF EXISTS stroke_fks; CREATE DATABASE stroke_fks;
             CREATE TABLE stroke_fks.cats (id BIGINT PRIMARY KEY);
             CREATE TABLE stroke_fks.photos (id BIGINT PRIMARY KEY, cat BIGINT, FOREIGN KEY (cat) REFERENCES stroke_fks.cats (id));
             CREATE TABLE stroke_fks.swipes (a BIGINT, b BIGINT, PRIMARY KEY (a, b),
               FOREIGN KEY (a) REFERENCES stroke_fks.cats (id), FOREIGN KEY (b) REFERENCES stroke_fks.cats (id));
             CREATE TABLE stroke_fks.matches (id BIGINT PRIMARY KEY, x BIGINT, y BIGINT,
               FOREIGN KEY (x, y) REFERENCES stroke_fks.swipes (a, b));",
        ).execute(&pool).await.unwrap();
        let keys = |fks: Vec<super::ForeignKeyInfo>| fks.into_iter().map(|f| (f.columns.join(","), f.referenced_table, f.referenced_columns.join(","))).collect::<Vec<_>>();
        let of = |a: &str, b: &str, c: &str| (a.to_string(), b.to_string(), c.to_string());
        let swipes = keys(super::fetch_foreign_keys(&pool, "stroke_fks", "swipes").await.unwrap());
        assert_eq!(swipes, [of("a", "cats", "id"), of("b", "cats", "id")]);
        let matches = keys(super::fetch_foreign_keys(&pool, "stroke_fks", "matches").await.unwrap());
        assert_eq!(matches, [of("x,y", "swipes", "a,b")]);
        sqlx::raw_sql("DROP DATABASE stroke_fks").execute(&pool).await.unwrap();
    }
}
