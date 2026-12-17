/*!
Postgres binary wire values -> JSON cells and Postgres text.

sqlx requests binary results, and a cell used to be read with a cascade of
`try_get::<T>` attempts that fell back to treating the raw bytes as UTF-8. That
had three problems:

- chrono's `+` panics on `infinity` dates (and the app is `panic = "abort"`);
- binary formats made of small big-endian integers (composites, inet, ranges,
  tsvector, hstore, ...) pass a UTF-8 check and reached the grid as `\^@` soup;
- every failed `try_get` allocates an error, up to a dozen per cell.

This module decodes the bytes directly, by type OID and (for user types) the
`PgTypeKind` sqlx already resolved. Every read is bounds-checked and returns
`None` on anything it doesn't fully understand, so the caller can fall back to
a hex preview instead of showing something wrong. Nested values (composite
fields, array and range elements) are rendered in Postgres's own text form so
they read the way psql prints them and paste back into SQL unchanged.
*/

use serde_json::{json, Value};
use sqlx::postgres::{PgTypeInfo, PgTypeKind};

/// Largest integer a JavaScript number holds exactly (2^53 - 1). Anything
/// bigger ships as a string, or `JSON.parse` in the webview rounds it.
pub(crate) const JS_MAX_SAFE_INT: u64 = 9_007_199_254_740_991;

pub(crate) fn int_json(v: i64) -> Value {
    if v.unsigned_abs() > JS_MAX_SAFE_INT {
        Value::String(v.to_string())
    } else {
        json!(v)
    }
}

pub(crate) fn uint_json(v: u64) -> Value {
    if v > JS_MAX_SAFE_INT {
        Value::String(v.to_string())
    } else {
        json!(v)
    }
}

/// serde_json maps non-finite floats to `null`, which is a different value.
/// Postgres spells them `NaN`, `Infinity` and `-Infinity`.
pub(crate) fn f64_json(x: f64) -> Value {
    if x.is_finite() {
        json!(x)
    } else {
        Value::String(nonfinite(x).to_string())
    }
}

/// A single-precision value through its shortest round-trip decimal, so
/// `0.1::real` reads `0.1` and not the widened `0.10000000149011612`.
pub(crate) fn f32_json(x: f32) -> Value {
    if !x.is_finite() {
        return Value::String(nonfinite(x as f64).to_string());
    }
    match format!("{x}").parse::<f64>() {
        Ok(v) => json!(v),
        Err(_) => json!(x as f64),
    }
}

fn nonfinite(x: f64) -> &'static str {
    if x.is_nan() {
        "NaN"
    } else if x > 0.0 {
        "Infinity"
    } else {
        "-Infinity"
    }
}

fn f64_text(x: f64) -> String {
    if x.is_finite() {
        format!("{x}")
    } else {
        nonfinite(x).to_string()
    }
}

fn f32_text(x: f32) -> String {
    if x.is_finite() {
        format!("{x}")
    } else {
        nonfinite(x as f64).to_string()
    }
}

// ── Built-in type OIDs (pg_type.dat; stable across versions) ────────────────

mod oid {
    pub const BOOL: u32 = 16;
    pub const BYTEA: u32 = 17;
    pub const CHAR: u32 = 18;
    pub const NAME: u32 = 19;
    pub const INT8: u32 = 20;
    pub const INT2: u32 = 21;
    pub const INT2VECTOR: u32 = 22;
    pub const INT4: u32 = 23;
    pub const REGPROC: u32 = 24;
    // The other reg* aliases of oid. Their names need a catalog lookup, so
    // over the binary protocol they show as the oid number.
    pub const REG_OTHERS: [u32; 10] = [2202, 2203, 2204, 2205, 2206, 3734, 3769, 4089, 4096, 4191];
    pub const TEXT: u32 = 25;
    pub const OID: u32 = 26;
    pub const TID: u32 = 27;
    pub const XID: u32 = 28;
    pub const CID: u32 = 29;
    pub const OIDVECTOR: u32 = 30;
    pub const JSON: u32 = 114;
    pub const XML: u32 = 142;
    pub const POINT: u32 = 600;
    pub const LSEG: u32 = 601;
    pub const PATH: u32 = 602;
    pub const BOX: u32 = 603;
    pub const POLYGON: u32 = 604;
    pub const LINE: u32 = 628;
    pub const CIDR: u32 = 650;
    pub const FLOAT4: u32 = 700;
    pub const FLOAT8: u32 = 701;
    pub const UNKNOWN: u32 = 705;
    pub const CIRCLE: u32 = 718;
    pub const MACADDR8: u32 = 774;
    pub const MONEY: u32 = 790;
    pub const MACADDR: u32 = 829;
    pub const INET: u32 = 869;
    pub const BPCHAR: u32 = 1042;
    pub const VARCHAR: u32 = 1043;
    pub const DATE: u32 = 1082;
    pub const TIME: u32 = 1083;
    pub const TIMESTAMP: u32 = 1114;
    pub const TIMESTAMPTZ: u32 = 1184;
    pub const INTERVAL: u32 = 1186;
    pub const TIMETZ: u32 = 1266;
    pub const BIT: u32 = 1560;
    pub const VARBIT: u32 = 1562;
    pub const NUMERIC: u32 = 1700;
    pub const RECORD: u32 = 2249;
    pub const UUID: u32 = 2950;
    pub const TXID_SNAPSHOT: u32 = 2970;
    pub const PG_LSN: u32 = 3220;
    pub const TSVECTOR: u32 = 3614;
    pub const TSQUERY: u32 = 3615;
    pub const JSONB: u32 = 3802;
    pub const JSONPATH: u32 = 4072;
    pub const XID8: u32 = 5069;
    pub const PG_SNAPSHOT: u32 = 5038;
    pub const INT4RANGE: u32 = 3904;
    pub const NUMRANGE: u32 = 3906;
    pub const TSRANGE: u32 = 3908;
    pub const TSTZRANGE: u32 = 3910;
    pub const DATERANGE: u32 = 3912;
    pub const INT8RANGE: u32 = 3926;
    pub const INT4MULTIRANGE: u32 = 4451;
    pub const NUMMULTIRANGE: u32 = 4532;
    pub const TSMULTIRANGE: u32 = 4533;
    pub const TSTZMULTIRANGE: u32 = 4534;
    pub const DATEMULTIRANGE: u32 = 4535;
    pub const INT8MULTIRANGE: u32 = 4536;
}

/// Subtype of a built-in range (or multirange) type.
fn builtin_range_subtype(o: u32) -> Option<u32> {
    use oid::*;
    Some(match o {
        INT4RANGE | INT4MULTIRANGE => INT4,
        NUMRANGE | NUMMULTIRANGE => NUMERIC,
        TSRANGE | TSMULTIRANGE => TIMESTAMP,
        TSTZRANGE | TSTZMULTIRANGE => TIMESTAMPTZ,
        DATERANGE | DATEMULTIRANGE => DATE,
        INT8RANGE | INT8MULTIRANGE => INT8,
        _ => return None,
    })
}

fn is_builtin_multirange(o: u32) -> bool {
    (4451..=4536).contains(&o) && builtin_range_subtype(o).is_some()
}

// ── Byte cursor ──────────────────────────────────────────────────────────────

struct Cur<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Cur<'a> {
    fn new(b: &'a [u8]) -> Self {
        Self { b, at: 0 }
    }
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let end = self.at.checked_add(n)?;
        let out = self.b.get(self.at..end)?;
        self.at = end;
        Some(out)
    }
    fn u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }
    fn u16(&mut self) -> Option<u16> {
        Some(u16::from_be_bytes(self.take(2)?.try_into().ok()?))
    }
    fn i16(&mut self) -> Option<i16> {
        Some(self.u16()? as i16)
    }
    fn u32(&mut self) -> Option<u32> {
        Some(u32::from_be_bytes(self.take(4)?.try_into().ok()?))
    }
    fn i32(&mut self) -> Option<i32> {
        Some(self.u32()? as i32)
    }
    fn i64(&mut self) -> Option<i64> {
        Some(i64::from_be_bytes(self.take(8)?.try_into().ok()?))
    }
    fn f64(&mut self) -> Option<f64> {
        Some(f64::from_bits(self.i64()? as u64))
    }
    /// A length-prefixed value: `-1` is NULL.
    fn value(&mut self) -> Option<Option<&'a [u8]>> {
        let len = self.i32()?;
        if len < 0 {
            return Some(None);
        }
        Some(Some(self.take(len as usize)?))
    }
    fn cstr(&mut self) -> Option<&'a str> {
        let rest = self.b.get(self.at..)?;
        let n = rest.iter().position(|&c| c == 0)?;
        let s = std::str::from_utf8(&rest[..n]).ok()?;
        self.at += n + 1;
        Some(s)
    }
    fn done(&self) -> bool {
        self.at == self.b.len()
    }
}

fn exact<const N: usize>(b: &[u8]) -> Option<[u8; N]> {
    b.try_into().ok()
}

// ── Type description ─────────────────────────────────────────────────────────

/// What is known about a value's type: the sqlx type info when there is one
/// (it carries composite fields, domain bases and range subtypes), or just an
/// OID read off the wire.
#[derive(Clone, Copy)]
pub(crate) enum Ty<'a> {
    Info(&'a PgTypeInfo),
    Oid(u32),
}

impl<'a> Ty<'a> {
    fn oid(self) -> Option<u32> {
        match self {
            Ty::Info(i) => i.oid().map(|o| o.0),
            Ty::Oid(o) => Some(o),
        }
    }
    fn kind(self) -> Option<&'a PgTypeKind> {
        match self {
            Ty::Info(i) => Some(i.kind()),
            Ty::Oid(_) => None,
        }
    }
    fn name(self) -> Option<&'a str> {
        match self {
            Ty::Info(i) => Some(sqlx::TypeInfo::name(i)),
            Ty::Oid(_) => None,
        }
    }
}

// ── Dates and times ──────────────────────────────────────────────────────────

/// Days since 2000-01-01 (the Postgres epoch) to a proleptic Gregorian civil
/// date with an astronomical year. Pure integer arithmetic (Hinnant's
/// algorithm), valid for every value Postgres can store, so nothing here can
/// overflow the way chrono's `+` did.
fn civil_from_pg_days(days: i64) -> (i64, u32, u32) {
    let z = days + 10_957 + 719_468; // shift to 0000-03-01
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

/// `(date text, is_bc)`. Astronomical year 0 is 1 BC, the way Postgres
/// prints it, not chrono's `-0000`.
fn date_parts(days: i64) -> (String, bool) {
    let (y, m, d) = civil_from_pg_days(days);
    let (year, bc) = if y <= 0 { (1 - y, true) } else { (y, false) };
    (format!("{year:04}-{m:02}-{d:02}"), bc)
}

/// How a timestamp is spelled. `Cell` keeps the format the grid has always
/// had (chrono's `Display`: `.123` / `.123456` fractions and a ` UTC` suffix);
/// `Pg` is Postgres's text output, for values nested inside other values.
#[derive(Clone, Copy, PartialEq)]
enum Style {
    Cell,
    Pg,
}

fn time_text(us: i64, style: Style) -> String {
    let us = us.max(0);
    let (secs, frac) = (us / 1_000_000, us % 1_000_000);
    let mut s = format!("{:02}:{:02}:{:02}", secs / 3600, (secs % 3600) / 60, secs % 60);
    if frac != 0 {
        match style {
            Style::Cell if frac % 1000 == 0 => s.push_str(&format!(".{:03}", frac / 1000)),
            Style::Cell => s.push_str(&format!(".{frac:06}")),
            Style::Pg => s.push_str(format!(".{frac:06}").trim_end_matches('0')),
        }
    }
    s
}

pub(crate) fn date_text(days: i32) -> String {
    match days {
        i32::MAX => "infinity".into(),
        i32::MIN => "-infinity".into(),
        _ => {
            let (d, bc) = date_parts(i64::from(days));
            if bc { format!("{d} BC") } else { d }
        }
    }
}

fn timestamp_text(us: i64, tz: bool, style: Style) -> String {
    match us {
        i64::MAX => return "infinity".into(),
        i64::MIN => return "-infinity".into(),
        _ => {}
    }
    const DAY: i64 = 86_400_000_000;
    let (d, bc) = date_parts(us.div_euclid(DAY));
    let mut s = format!("{d} {}", time_text(us.rem_euclid(DAY), style));
    if tz {
        s.push_str(if style == Style::Cell { " UTC" } else { "+00" });
    }
    if bc {
        s.push_str(" BC");
    }
    s
}

/// A UTC offset in Postgres's spelling: `+05:30`, `-08`, `+00`.
fn offset_text(east_secs: i32) -> String {
    let sign = if east_secs < 0 { '-' } else { '+' };
    let a = east_secs.unsigned_abs();
    let (h, m, s) = (a / 3600, (a % 3600) / 60, a % 60);
    match (m, s) {
        (0, 0) => format!("{sign}{h:02}"),
        (_, 0) => format!("{sign}{h:02}:{m:02}"),
        _ => format!("{sign}{h:02}:{m:02}:{s:02}"),
    }
}

/// Postgres's own interval output: `1 year 2 mons 3 days 04:05:06.5`.
/// Months and days are kept apart; they're not fixed lengths of time.
pub(crate) fn interval_text(months: i32, days: i32, micros: i64) -> String {
    let mut parts: Vec<String> = Vec::new();
    // Postgres drops the "s" for exactly 1 only: `1 day`, but `-1 days`.
    let plural = |n: i64| if n == 1 { "" } else { "s" };
    let (years, mons) = (months / 12, months % 12);
    if years != 0 {
        parts.push(format!("{years} year{}", plural(years.into())));
    }
    if mons != 0 {
        parts.push(format!("{mons} mon{}", plural(mons.into())));
    }
    if days != 0 {
        parts.push(format!("{days} day{}", plural(days.into())));
    }
    if micros != 0 || parts.is_empty() {
        let abs = micros.unsigned_abs();
        let (total, frac) = (abs / 1_000_000, abs % 1_000_000);
        let mut t = format!(
            "{}{:02}:{:02}:{:02}",
            if micros < 0 { "-" } else { "" },
            total / 3600,
            (total % 3600) / 60,
            total % 60
        );
        if frac != 0 {
            t.push_str(format!(".{frac:06}").trim_end_matches('0'));
        }
        parts.push(t);
    }
    parts.join(" ")
}

// ── Numeric ──────────────────────────────────────────────────────────────────

/// `numeric` in full: any precision (`rust_decimal` stops at 28 digits and
/// can't hold NaN or Infinity, which sent those values to a hex preview).
pub(crate) fn numeric_text(b: &[u8]) -> Option<String> {
    let mut c = Cur::new(b);
    let ndigits = c.i16()?;
    let weight = c.i16()? as i32;
    let sign = c.u16()?;
    let dscale = c.u16()? as usize;
    match sign {
        0xC000 => return Some("NaN".into()),
        0xD000 => return Some("Infinity".into()),
        0xF000 => return Some("-Infinity".into()),
        0x0000 | 0x4000 => {}
        _ => return None,
    }
    if ndigits < 0 {
        return None;
    }
    let mut digits = Vec::with_capacity(ndigits as usize);
    for _ in 0..ndigits {
        let d = c.i16()?;
        if !(0..10_000).contains(&d) {
            return None;
        }
        digits.push(d as u32);
    }
    if !c.done() {
        return None;
    }
    let digit = |i: i32| -> u32 {
        if i >= 0 { digits.get(i as usize).copied().unwrap_or(0) } else { 0 }
    };
    let mut s = String::with_capacity(digits.len() * 4 + dscale + 3);
    if sign == 0x4000 {
        s.push('-');
    }
    if weight < 0 {
        s.push('0');
    } else {
        for i in 0..=weight {
            if i == 0 {
                s.push_str(&digit(i).to_string());
            } else {
                s.push_str(&format!("{:04}", digit(i)));
            }
        }
    }
    if dscale > 0 {
        s.push('.');
        let start = s.len();
        let mut i = weight + 1;
        while s.len() - start < dscale {
            s.push_str(&format!("{:04}", digit(i)));
            i += 1;
        }
        s.truncate(start + dscale);
    }
    Some(s)
}

// ── Network, geometry, misc ──────────────────────────────────────────────────

fn inet_text(b: &[u8]) -> Option<String> {
    let mut c = Cur::new(b);
    let family = c.u8()?;
    let bits = c.u8()?;
    let is_cidr = c.u8()? != 0;
    let n = c.u8()? as usize;
    let addr = c.take(n)?;
    if !c.done() {
        return None;
    }
    let (ip, full) = match (family, n) {
        (2, 4) => (std::net::Ipv4Addr::from(exact::<4>(addr)?).to_string(), 32),
        (3, 16) => (std::net::Ipv6Addr::from(exact::<16>(addr)?).to_string(), 128),
        _ => return None,
    };
    Some(if is_cidr || bits != full { format!("{ip}/{bits}") } else { ip })
}

fn mac_text(b: &[u8]) -> Option<String> {
    if b.len() != 6 && b.len() != 8 {
        return None;
    }
    Some(b.iter().map(|x| format!("{x:02x}")).collect::<Vec<_>>().join(":"))
}

fn points(c: &mut Cur, n: usize) -> Option<Vec<String>> {
    let mut out = Vec::with_capacity(n.min(4096));
    for _ in 0..n {
        let (x, y) = (c.f64()?, c.f64()?);
        out.push(format!("({},{})", f64_text(x), f64_text(y)));
    }
    Some(out)
}

fn geometric_text(o: u32, b: &[u8]) -> Option<String> {
    let mut c = Cur::new(b);
    let s = match o {
        oid::POINT => points(&mut c, 1)?.remove(0),
        oid::LSEG => format!("[{}]", points(&mut c, 2)?.join(",")),
        oid::BOX => points(&mut c, 2)?.join(","),
        oid::PATH => {
            let closed = c.u8()? != 0;
            let n = c.i32()?;
            let pts = points(&mut c, usize::try_from(n).ok()?)?.join(",");
            if closed { format!("({pts})") } else { format!("[{pts}]") }
        }
        oid::POLYGON => {
            let n = c.i32()?;
            format!("({})", points(&mut c, usize::try_from(n).ok()?)?.join(","))
        }
        oid::LINE => {
            let (a, bb, cc) = (c.f64()?, c.f64()?, c.f64()?);
            format!("{{{},{},{}}}", f64_text(a), f64_text(bb), f64_text(cc))
        }
        oid::CIRCLE => {
            let p = points(&mut c, 1)?.remove(0);
            format!("<{p},{}>", f64_text(c.f64()?))
        }
        _ => return None,
    };
    c.done().then_some(s)
}

/// `money` is an int64 count of cents. Its text form depends on the server's
/// `lc_monetary`, which the bytes don't carry; this is the common `C`/`en_US`
/// spelling. The table browser reads money as `::text`, so the grid shows
/// exactly what the server prints; this only covers hand-written queries.
fn money_text(b: &[u8]) -> Option<String> {
    let v = i64::from_be_bytes(exact::<8>(b)?);
    let abs = v.unsigned_abs();
    let units = (abs / 100).to_string();
    let mut grouped = String::with_capacity(units.len() + units.len() / 3);
    for (i, ch) in units.chars().enumerate() {
        if i > 0 && (units.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    Some(format!("{}${grouped}.{:02}", if v < 0 { "-" } else { "" }, abs % 100))
}

fn snapshot_text(b: &[u8]) -> Option<String> {
    let mut c = Cur::new(b);
    let n = c.i32()?;
    let xmin = c.i64()? as u64;
    let xmax = c.i64()? as u64;
    let mut xip = Vec::new();
    for _ in 0..n.max(0) {
        xip.push((c.i64()? as u64).to_string());
    }
    c.done().then(|| format!("{xmin}:{xmax}:{}", xip.join(",")))
}

/// Quote a lexeme the way tsvector/tsquery output does.
fn ts_lexeme(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' || ch == '\\' {
            out.push(ch);
        }
        out.push(ch);
    }
    out.push('\'');
    out
}

fn tsvector_text(b: &[u8]) -> Option<String> {
    let mut c = Cur::new(b);
    let n = c.i32()?;
    let mut parts = Vec::with_capacity(n.clamp(0, 4096) as usize);
    for _ in 0..n.max(0) {
        let mut lex = ts_lexeme(c.cstr()?);
        let npos = c.u16()?;
        for i in 0..npos {
            let wp = c.u16()?;
            lex.push(if i == 0 { ':' } else { ',' });
            lex.push_str(&(wp & 0x3fff).to_string());
            match wp >> 14 {
                3 => lex.push('A'),
                2 => lex.push('B'),
                1 => lex.push('C'),
                _ => {}
            }
        }
        parts.push(lex);
    }
    c.done().then(|| parts.join(" "))
}

fn tsquery_text(b: &[u8]) -> Option<String> {
    // Items are stored in prefix order with the right operand first:
    // `'fat' & 'cat'` is [&, 'cat', 'fat'].
    enum Item<'a> {
        Val { weight: u8, prefix: bool, s: &'a str },
        Op { op: u8, dist: i16 },
    }
    let mut c = Cur::new(b);
    let n = c.i32()?;
    let mut items = Vec::with_capacity(n.clamp(0, 4096) as usize);
    for _ in 0..n.max(0) {
        match c.u8()? {
            1 => {
                let weight = c.u8()?;
                let prefix = c.u8()? != 0;
                items.push(Item::Val { weight, prefix, s: c.cstr()? });
            }
            2 => {
                let op = c.u8()?;
                let dist = if op == 4 { c.i16()? } else { 0 };
                items.push(Item::Op { op, dist });
            }
            _ => return None,
        }
    }
    if !c.done() {
        return None;
    }
    if items.is_empty() {
        return Some(String::new());
    }
    // (text, priority) of the subtree at `i`, and the index after it.
    fn walk(items: &[Item], i: usize, depth: usize) -> Option<(String, u8, usize)> {
        if depth > 1000 {
            return None;
        }
        match items.get(i)? {
            Item::Val { weight, prefix, s } => {
                let mut t = ts_lexeme(s);
                if *prefix || *weight != 0 {
                    t.push(':');
                    if *prefix {
                        t.push('*');
                    }
                    for (bit, ch) in [(8, 'A'), (4, 'B'), (2, 'C'), (1, 'D')] {
                        if weight & bit != 0 {
                            t.push(ch);
                        }
                    }
                }
                Some((t, 5, i + 1))
            }
            Item::Op { op: 1, .. } => {
                let (t, p, next) = walk(items, i + 1, depth + 1)?;
                let t = if p < 4 { format!("!( {t} )") } else { format!("!{t}") };
                Some((t, 4, next))
            }
            Item::Op { op, dist } => {
                let (sym, prio) = match op {
                    2 => (" & ".to_string(), 2),
                    3 => (" | ".to_string(), 1),
                    4 if *dist == 1 => (" <-> ".to_string(), 3),
                    4 => (format!(" <{dist}> "), 3),
                    _ => return None,
                };
                let (r, rp, after_r) = walk(items, i + 1, depth + 1)?;
                let (l, lp, after_l) = walk(items, after_r, depth + 1)?;
                let l = if lp < prio { format!("( {l} )") } else { l };
                let r = if rp < prio || (rp == prio && prio == 3) { format!("( {r} )") } else { r };
                Some((format!("{l}{sym}{r}"), prio, after_l))
            }
        }
    }
    let (t, _, next) = walk(&items, 0, 0)?;
    (next == items.len()).then_some(t)
}

fn hstore_text(b: &[u8]) -> Option<String> {
    let quote = |s: &str| {
        let mut o = String::with_capacity(s.len() + 2);
        o.push('"');
        for ch in s.chars() {
            if ch == '"' || ch == '\\' {
                o.push('\\');
            }
            o.push(ch);
        }
        o.push('"');
        o
    };
    let mut c = Cur::new(b);
    let n = c.i32()?;
    let mut parts = Vec::with_capacity(n.clamp(0, 4096) as usize);
    for _ in 0..n.max(0) {
        let k = std::str::from_utf8(c.value()??).ok()?;
        let v = match c.value()? {
            Some(v) => quote(std::str::from_utf8(v).ok()?),
            None => "NULL".to_string(),
        };
        parts.push(format!("{}=>{v}", quote(k)));
    }
    c.done().then(|| parts.join(", "))
}

/// Types whose binary form is a version byte followed by their text form.
fn versioned_text(b: &[u8]) -> Option<String> {
    match b.split_first() {
        Some((1, rest)) => Some(std::str::from_utf8(rest).ok()?.to_string()),
        _ => None,
    }
}

fn utf8(b: &[u8]) -> Option<String> {
    std::str::from_utf8(b).ok().map(str::to_string)
}

fn bytea_text(b: &[u8]) -> String {
    let mut s = String::with_capacity(2 + b.len() * 2);
    s.push_str("\\x");
    for x in b {
        s.push_str(&format!("{x:02x}"));
    }
    s
}

// ── Containers ───────────────────────────────────────────────────────────────

/// Quote one element of an array/composite/range text form when it needs it.
fn quote_elem(s: &str, always: impl Fn(char) -> bool, empty_quoted: bool, double_escape: bool) -> String {
    let needs = (empty_quoted && s.is_empty()) || s.chars().any(|c| always(c) || c.is_whitespace());
    if !needs {
        return s.to_string();
    }
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for ch in s.chars() {
        if ch == '"' || ch == '\\' {
            o.push(if double_escape { ch } else { '\\' });
        }
        o.push(ch);
    }
    o.push('"');
    o
}

struct ArrayValue<'a> {
    elem: u32,
    dims: Vec<usize>,
    items: Vec<Option<&'a [u8]>>,
}

fn parse_array(b: &[u8]) -> Option<ArrayValue<'_>> {
    let mut c = Cur::new(b);
    let ndim = c.i32()?;
    let _has_null = c.i32()?;
    let elem = c.u32()?;
    if !(0..=6).contains(&ndim) {
        return None;
    }
    let mut dims = Vec::with_capacity(ndim as usize);
    let mut total: usize = 1;
    for _ in 0..ndim {
        let len = usize::try_from(c.i32()?).ok()?;
        let _lbound = c.i32()?;
        total = total.checked_mul(len)?;
        dims.push(len);
    }
    if ndim == 0 {
        total = 0;
    }
    if total > b.len() / 4 + 1 {
        return None;
    }
    let mut items = Vec::with_capacity(total);
    for _ in 0..total {
        items.push(c.value()?);
    }
    c.done().then_some(ArrayValue { elem, dims, items })
}

/// The element type of an array: sqlx's resolved element when present (it
/// knows about composites), else the OID the array carries.
fn elem_ty<'a>(ty: Ty<'a>, carried: u32) -> Ty<'a> {
    match ty.kind() {
        Some(PgTypeKind::Array(e)) if e.oid().map(|o| o.0) == Some(carried) => Ty::Info(e),
        _ => Ty::Oid(carried),
    }
}

fn array_text(ty: Ty, b: &[u8], depth: usize) -> Option<String> {
    let a = parse_array(b)?;
    let et = elem_ty(ty, a.elem);
    // int2vector / oidvector print space separated, without braces.
    if matches!(ty.oid(), Some(oid::INT2VECTOR | oid::OIDVECTOR)) {
        let parts: Option<Vec<String>> =
            a.items.iter().map(|v| text_of(et, (*v)?, depth + 1)).collect();
        return Some(parts?.join(" "));
    }
    if a.dims.is_empty() {
        return Some("{}".into());
    }
    let mut texts = Vec::with_capacity(a.items.len());
    for v in &a.items {
        texts.push(match v {
            None => "NULL".to_string(),
            Some(v) => {
                let t = text_of(et, v, depth + 1)?;
                let special = |c: char| matches!(c, '{' | '}' | ',' | '"' | '\\');
                if t.eq_ignore_ascii_case("NULL") {
                    format!("\"{t}\"")
                } else {
                    quote_elem(&t, special, true, false)
                }
            }
        });
    }
    fn nest(texts: &[String], dims: &[usize]) -> String {
        if dims.len() <= 1 {
            return format!("{{{}}}", texts.join(","));
        }
        let chunk = texts.len() / dims[0].max(1);
        let inner: Vec<String> = texts.chunks(chunk.max(1)).map(|c| nest(c, &dims[1..])).collect();
        format!("{{{}}}", inner.join(","))
    }
    Some(nest(&texts, &a.dims))
}

fn array_json(ty: Ty, b: &[u8], depth: usize) -> Option<Value> {
    let a = parse_array(b)?;
    let et = elem_ty(ty, a.elem);
    let mut vals = Vec::with_capacity(a.items.len());
    for v in &a.items {
        vals.push(match v {
            None => Value::Null,
            Some(v) => json_of(et, v, depth + 1)?,
        });
    }
    fn nest(vals: Vec<Value>, dims: &[usize]) -> Value {
        if dims.len() <= 1 {
            return Value::Array(vals);
        }
        let chunk = (vals.len() / dims[0].max(1)).max(1);
        let mut out = Vec::with_capacity(dims[0]);
        let mut it = vals.into_iter().peekable();
        while it.peek().is_some() {
            let part: Vec<Value> = it.by_ref().take(chunk).collect();
            out.push(nest(part, &dims[1..]));
        }
        Value::Array(out)
    }
    Some(nest(vals, &a.dims))
}

fn composite_text(ty: Ty, b: &[u8], depth: usize) -> Option<String> {
    let fields = match ty.kind() {
        Some(PgTypeKind::Composite(f)) => Some(f.clone()),
        _ => None,
    };
    let mut c = Cur::new(b);
    let n = c.i32()?;
    if n < 0 || n as usize > b.len() / 8 + 1 {
        return None;
    }
    let mut parts = Vec::with_capacity(n as usize);
    for i in 0..n as usize {
        let field_oid = c.u32()?;
        let val = c.value()?;
        let fty = match &fields {
            Some(f) => match f.get(i) {
                Some((_, info)) if info.oid().map(|o| o.0) == Some(field_oid) => Ty::Info(info),
                _ => Ty::Oid(field_oid),
            },
            None => Ty::Oid(field_oid),
        };
        parts.push(match val {
            None => String::new(),
            Some(v) => {
                let t = text_of(fty, v, depth + 1)?;
                quote_elem(&t, |c| matches!(c, '(' | ')' | ',' | '"' | '\\'), true, true)
            }
        });
    }
    c.done().then(|| format!("({})", parts.join(",")))
}

fn range_subtype<'a>(ty: Ty<'a>) -> Option<Ty<'a>> {
    if let Some(PgTypeKind::Range(sub)) = ty.kind() {
        return Some(Ty::Info(sub));
    }
    builtin_range_subtype(ty.oid()?).map(Ty::Oid)
}

fn range_text_with(sub: Ty, b: &[u8], depth: usize) -> Option<String> {
    let mut c = Cur::new(b);
    let flags = c.u8()?;
    if flags & 0x01 != 0 {
        return c.done().then(|| "empty".into());
    }
    let mut bound = |inf: u8| -> Option<String> {
        if flags & inf != 0 {
            return Some(String::new());
        }
        let v = c.value()??;
        let t = text_of(sub, v, depth + 1)?;
        let special = |c: char| matches!(c, '"' | '\\' | '(' | ')' | '[' | ']' | ',');
        Some(quote_elem(&t, special, true, true))
    };
    let lower = bound(0x08)?;
    let upper = bound(0x10)?;
    let s = format!(
        "{}{lower},{upper}{}",
        if flags & 0x02 != 0 { '[' } else { '(' },
        if flags & 0x04 != 0 { ']' } else { ')' }
    );
    c.done().then_some(s)
}

fn multirange_text(sub: Ty, b: &[u8], depth: usize) -> Option<String> {
    let mut c = Cur::new(b);
    let n = c.i32()?;
    let mut parts = Vec::with_capacity(n.clamp(0, 4096) as usize);
    for _ in 0..n.max(0) {
        parts.push(range_text_with(sub, c.value()??, depth + 1)?);
    }
    c.done().then(|| format!("{{{}}}", parts.join(",")))
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

/// Decoders keyed on a type's name, for extension types whose OIDs differ
/// between databases.
fn by_name(name: &str, b: &[u8]) -> Option<String> {
    match name.to_ascii_lowercase().as_str() {
        "hstore" => hstore_text(b),
        "ltree" | "lquery" | "ltxtquery" => versioned_text(b),
        "citext" => utf8(b),
        _ => super::pg_ext_types::decode_ext_type(name, b),
    }
}

/// Postgres text form of one value. `None` when the bytes don't decode, so
/// the caller can fall back to something honest.
pub(crate) fn text_of(ty: Ty, b: &[u8], depth: usize) -> Option<String> {
    if depth > 32 {
        return None;
    }
    use oid::*;
    if let Some(o) = ty.oid() {
        let t = match o {
            BOOL => match b {
                [0] => "f".into(),
                [_] => "t".into(),
                _ => return None,
            },
            BYTEA => bytea_text(b),
            CHAR => match b {
                [c] if c.is_ascii() => (*c as char).to_string(),
                _ => utf8(b)?,
            },
            NAME | TEXT | BPCHAR | VARCHAR | UNKNOWN | JSON | XML => utf8(b)?,
            JSONB | JSONPATH => versioned_text(b)?,
            INT2 => i16::from_be_bytes(exact(b)?).to_string(),
            INT4 => i32::from_be_bytes(exact(b)?).to_string(),
            INT8 => i64::from_be_bytes(exact(b)?).to_string(),
            OID | XID | CID | REGPROC => u32::from_be_bytes(exact(b)?).to_string(),
            _ if REG_OTHERS.contains(&o) => u32::from_be_bytes(exact(b)?).to_string(),
            XID8 => u64::from_be_bytes(exact(b)?).to_string(),
            FLOAT4 => f32_text(f32::from_be_bytes(exact(b)?)),
            FLOAT8 => f64_text(f64::from_be_bytes(exact(b)?)),
            NUMERIC => numeric_text(b)?,
            MONEY => money_text(b)?,
            DATE => date_text(i32::from_be_bytes(exact(b)?)),
            TIME => time_text(i64::from_be_bytes(exact(b)?), Style::Pg),
            TIMETZ => {
                let mut c = Cur::new(b);
                let us = c.i64()?;
                let west = c.i32()?;
                c.done().then_some(())?;
                format!("{}{}", time_text(us, Style::Pg), offset_text(-west))
            }
            TIMESTAMP => timestamp_text(i64::from_be_bytes(exact(b)?), false, Style::Pg),
            TIMESTAMPTZ => timestamp_text(i64::from_be_bytes(exact(b)?), true, Style::Pg),
            INTERVAL => {
                let mut c = Cur::new(b);
                let (us, d, m) = (c.i64()?, c.i32()?, c.i32()?);
                c.done().then_some(())?;
                interval_text(m, d, us)
            }
            UUID => uuid::Uuid::from_bytes(exact(b)?).to_string(),
            INET | CIDR => inet_text(b)?,
            MACADDR | MACADDR8 => mac_text(b)?,
            POINT | LSEG | PATH | BOX | POLYGON | LINE | CIRCLE => geometric_text(o, b)?,
            TID => {
                let mut c = Cur::new(b);
                let (blk, off) = (c.u32()?, c.u16()?);
                c.done().then_some(())?;
                format!("({blk},{off})")
            }
            BIT | VARBIT => super::pg_ext_types::varbit_to_text(b)?,
            PG_LSN => super::pg_ext_types::decode_ext_type("PG_LSN", b)?,
            TSVECTOR => tsvector_text(b)?,
            TSQUERY => tsquery_text(b)?,
            PG_SNAPSHOT | TXID_SNAPSHOT => snapshot_text(b)?,
            RECORD => composite_text(ty, b, depth)?,
            INT2VECTOR | OIDVECTOR => array_text(ty, b, depth)?,
            o if is_builtin_multirange(o) => multirange_text(Ty::Oid(builtin_range_subtype(o)?), b, depth)?,
            o if builtin_range_subtype(o).is_some() => range_text_with(Ty::Oid(builtin_range_subtype(o)?), b, depth)?,
            _ => return user_text(ty, b, depth),
        };
        return Some(t);
    }
    user_text(ty, b, depth)
}

/// Types not in the built-in table: use what sqlx resolved, then the type
/// name, then the shape of the bytes.
fn user_text(ty: Ty, b: &[u8], depth: usize) -> Option<String> {
    match ty.kind() {
        Some(PgTypeKind::Composite(_)) => return composite_text(ty, b, depth),
        Some(PgTypeKind::Array(_)) => return array_text(ty, b, depth),
        Some(PgTypeKind::Domain(base)) => return text_of(Ty::Info(base), b, depth + 1),
        Some(PgTypeKind::Range(sub)) => return range_text_with(Ty::Info(sub), b, depth),
        Some(PgTypeKind::Enum(_)) => return utf8(b),
        _ => {}
    }
    if let Some(name) = ty.name() {
        if let Some(t) = by_name(name, b) {
            return Some(t);
        }
        // sqlx names a multirange it resolved as Simple; its subtype is unknown.
        if name.ends_with("[]") {
            if let Some(t) = array_text(ty, b, depth) {
                return Some(t);
            }
        }
    }
    guess_text(ty, b, depth)
}

/// Last resort for an unknown OID. Postgres text never contains a NUL byte,
/// while composite and array headers always start with one, so the two can't
/// be confused: a payload with no NUL that is valid UTF-8 is text (enums,
/// domains over text, extension types with textual send functions), and one
/// with a NUL is only accepted if it parses exactly as a record or an array.
fn guess_text(ty: Ty, b: &[u8], depth: usize) -> Option<String> {
    if !b.contains(&0) {
        if let Ok(s) = std::str::from_utf8(b) {
            if !s.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) {
                return Some(s.to_string());
            }
        }
        return None;
    }
    composite_text(ty, b, depth).or_else(|| array_text(ty, b, depth))
}

/// A cell's JSON value. Numbers stay numbers where JSON can hold them
/// exactly; everything else is its text form. `None` when the bytes don't
/// decode as the type claims.
pub(crate) fn json_of(ty: Ty, b: &[u8], depth: usize) -> Option<Value> {
    use oid::*;
    if let Some(o) = ty.oid() {
        let v = match o {
            BOOL => match b {
                [x] => Value::Bool(*x != 0),
                _ => return None,
            },
            INT2 => json!(i16::from_be_bytes(exact(b)?)),
            INT4 => json!(i32::from_be_bytes(exact(b)?)),
            INT8 => int_json(i64::from_be_bytes(exact(b)?)),
            OID | XID | CID => json!(u32::from_be_bytes(exact(b)?)),
            XID8 => Value::String(u64::from_be_bytes(exact(b)?).to_string()),
            FLOAT4 => f32_json(f32::from_be_bytes(exact(b)?)),
            FLOAT8 => f64_json(f64::from_be_bytes(exact(b)?)),
            TIME => Value::String(time_text(i64::from_be_bytes(exact(b)?), Style::Cell)),
            TIMESTAMP => Value::String(timestamp_text(i64::from_be_bytes(exact(b)?), false, Style::Cell)),
            TIMESTAMPTZ => Value::String(timestamp_text(i64::from_be_bytes(exact(b)?), true, Style::Cell)),
            JSON => serde_json::from_slice(b).ok()?,
            JSONB => match b.split_first() {
                Some((1, rest)) => serde_json::from_slice(rest).ok()?,
                _ => return None,
            },
            _ if is_array(ty) => return array_json(ty, b, depth),
            _ => return text_of(ty, b, depth).map(Value::String),
        };
        return Some(v);
    }
    if is_array(ty) {
        return array_json(ty, b, depth);
    }
    text_of(ty, b, depth).map(Value::String)
}

fn is_array(ty: Ty) -> bool {
    match ty {
        Ty::Info(i) => {
            matches!(i.kind(), PgTypeKind::Array(_)) || sqlx::TypeInfo::name(i).ends_with("[]")
        }
        Ty::Oid(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(o: u32, b: &[u8]) -> Option<String> {
        text_of(Ty::Oid(o), b, 0)
    }

    #[test]
    fn infinity_dates_and_timestamps_decode_instead_of_panicking() {
        assert_eq!(t(oid::DATE, &i32::MAX.to_be_bytes()).unwrap(), "infinity");
        assert_eq!(t(oid::DATE, &i32::MIN.to_be_bytes()).unwrap(), "-infinity");
        assert_eq!(t(oid::TIMESTAMP, &i64::MAX.to_be_bytes()).unwrap(), "infinity");
        assert_eq!(t(oid::TIMESTAMPTZ, &i64::MIN.to_be_bytes()).unwrap(), "-infinity");
        // Past chrono's range but valid in Postgres: 294276-12-31.
        let days: i64 = 106_751_982; // '294276-12-31'::date - '2000-01-01'
        assert!(t(oid::DATE, &(days as i32).to_be_bytes()).unwrap().starts_with("294276-"));
    }

    #[test]
    fn dates_match_postgres_including_bc() {
        assert_eq!(date_text(0), "2000-01-01");
        assert_eq!(date_text(-1), "1999-12-31");
        assert_eq!(date_text(9_497), "2026-01-01");
        // '0001-01-01 BC'::date is -730485 days from 2000-01-01.
        assert_eq!(date_text(-730_485), "0001-01-01 BC");
        assert_eq!(date_text(-730_119), "0001-01-01");
        // The wire value from #465: '0044-03-15 BC'::timestamp.
        let us = i64::from_be_bytes([0xff, 0x1a, 0xf9, 0xde, 0xec, 0x5b, 0x20, 0x00]);
        assert_eq!(timestamp_text(us, false, Style::Pg), "0044-03-15 00:00:00 BC");
    }

    #[test]
    fn cell_timestamps_keep_the_grids_existing_format() {
        let us = 9_497i64 * 86_400_000_000 + 12 * 3_600_000_000 + 500_000;
        assert_eq!(timestamp_text(us, false, Style::Cell), "2026-01-01 12:00:00.500");
        assert_eq!(timestamp_text(us, true, Style::Cell), "2026-01-01 12:00:00.500 UTC");
        assert_eq!(timestamp_text(us + 1, true, Style::Pg), "2026-01-01 12:00:00.500001+00");
    }

    #[test]
    fn floats_keep_nan_infinity_and_drop_f32_noise() {
        assert_eq!(f64_json(f64::NAN), json!("NaN"));
        assert_eq!(f64_json(f64::INFINITY), json!("Infinity"));
        assert_eq!(f32_json(f32::NEG_INFINITY), json!("-Infinity"));
        assert_eq!(serde_json::to_string(&f32_json(0.1)).unwrap(), "0.1");
        assert_eq!(serde_json::to_string(&f32_json(3.402_823_5e38)).unwrap(), "3.4028235e+38");
    }

    #[test]
    fn big_integers_ship_as_strings() {
        assert_eq!(int_json(9_007_199_254_740_991), json!(9_007_199_254_740_991i64));
        assert_eq!(int_json(9_007_199_254_740_993), json!("9007199254740993"));
        assert_eq!(int_json(i64::MIN), json!("-9223372036854775808"));
        assert_eq!(uint_json(u64::MAX), json!("18446744073709551615"));
    }

    fn numeric(ndigits: &[i16], weight: i16, sign: u16, dscale: u16) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(&(ndigits.len() as i16).to_be_bytes());
        b.extend_from_slice(&weight.to_be_bytes());
        b.extend_from_slice(&sign.to_be_bytes());
        b.extend_from_slice(&dscale.to_be_bytes());
        for d in ndigits {
            b.extend_from_slice(&d.to_be_bytes());
        }
        b
    }

    #[test]
    fn numeric_specials_and_precision() {
        assert_eq!(numeric_text(&numeric(&[], 0, 0xC000, 0)).unwrap(), "NaN");
        assert_eq!(numeric_text(&numeric(&[], 0, 0xD000, 0)).unwrap(), "Infinity");
        assert_eq!(numeric_text(&numeric(&[], 0, 0xF000, 0)).unwrap(), "-Infinity");
        assert_eq!(numeric_text(&numeric(&[12, 5000], 0, 0, 2)).unwrap(), "12.50");
        assert_eq!(numeric_text(&numeric(&[1, 2345], 1, 0x4000, 0)).unwrap(), "-12345");
        assert_eq!(numeric_text(&numeric(&[5], -2, 0, 8)).unwrap(), "0.00000005");
        assert_eq!(numeric_text(&numeric(&[], 0, 0, 3)).unwrap(), "0.000");
    }

    #[test]
    fn network_types() {
        assert_eq!(t(oid::INET, &[2, 8, 0, 4, 10, 0, 0, 1]).unwrap(), "10.0.0.1/8");
        assert_eq!(t(oid::INET, &[2, 32, 0, 4, 10, 0, 0, 1]).unwrap(), "10.0.0.1");
        assert_eq!(t(oid::CIDR, &[2, 8, 1, 4, 10, 0, 0, 0]).unwrap(), "10.0.0.0/8");
        assert_eq!(t(oid::MACADDR, &[8, 0, 0x2b, 1, 2, 3]).unwrap(), "08:00:2b:01:02:03");
    }

    #[test]
    fn composite_from_issue_458() {
        // record_send of ROW('Prabesh','Dangi')::name_type.
        let hex = "0000000200000413000000075072616265736800000413000000054461 6e6769";
        let b: Vec<u8> = hex
            .replace(' ', "")
            .as_bytes()
            .chunks(2)
            .map(|p| u8::from_str_radix(std::str::from_utf8(p).unwrap(), 16).unwrap())
            .collect();
        assert_eq!(t(oid::RECORD, &b).unwrap(), "(Prabesh,Dangi)");
        // Unknown OID (a user composite): detected by shape.
        assert_eq!(t(99_999, &b).unwrap(), "(Prabesh,Dangi)");
    }

    #[test]
    fn composite_quoting_and_nulls() {
        let mut b = Vec::new();
        b.extend_from_slice(&2i32.to_be_bytes());
        b.extend_from_slice(&oid::TEXT.to_be_bytes());
        b.extend_from_slice(&3i32.to_be_bytes());
        b.extend_from_slice(b"a,b");
        b.extend_from_slice(&oid::TEXT.to_be_bytes());
        b.extend_from_slice(&(-1i32).to_be_bytes());
        assert_eq!(t(oid::RECORD, &b).unwrap(), "(\"a,b\",)");
    }

    #[test]
    fn ranges_and_multiranges() {
        // int4range [1,10)
        let mut r = vec![0x02u8];
        r.extend_from_slice(&4i32.to_be_bytes());
        r.extend_from_slice(&1i32.to_be_bytes());
        r.extend_from_slice(&4i32.to_be_bytes());
        r.extend_from_slice(&10i32.to_be_bytes());
        assert_eq!(t(oid::INT4RANGE, &r).unwrap(), "[1,10)");
        assert_eq!(t(oid::INT4RANGE, &[0x01]).unwrap(), "empty");
        // (,5]
        let mut r2 = vec![0x08u8 | 0x04];
        r2.extend_from_slice(&4i32.to_be_bytes());
        r2.extend_from_slice(&5i32.to_be_bytes());
        assert_eq!(t(oid::INT4RANGE, &r2).unwrap(), "(,5]");
        let mut m = Vec::new();
        m.extend_from_slice(&2i32.to_be_bytes());
        for x in [&r, &r2] {
            m.extend_from_slice(&(x.len() as i32).to_be_bytes());
            m.extend_from_slice(x);
        }
        assert_eq!(t(oid::INT4MULTIRANGE, &m).unwrap(), "{[1,10),(,5]}");
    }

    #[test]
    fn text_search_types() {
        // 'cat':2 'fat':1
        let mut v = Vec::new();
        v.extend_from_slice(&2i32.to_be_bytes());
        for (lex, pos) in [("cat", 2u16), ("fat", 1)] {
            v.extend_from_slice(lex.as_bytes());
            v.push(0);
            v.extend_from_slice(&1u16.to_be_bytes());
            v.extend_from_slice(&pos.to_be_bytes());
        }
        assert_eq!(t(oid::TSVECTOR, &v).unwrap(), "'cat':2 'fat':1");
        // 'fat' & 'cat' is stored as [&, 'cat', 'fat'].
        let mut q = Vec::new();
        q.extend_from_slice(&3i32.to_be_bytes());
        q.extend_from_slice(&[2, 2]);
        for lex in ["cat", "fat"] {
            q.extend_from_slice(&[1, 0, 0]);
            q.extend_from_slice(lex.as_bytes());
            q.push(0);
        }
        assert_eq!(t(oid::TSQUERY, &q).unwrap(), "'fat' & 'cat'");
    }

    #[test]
    fn geometry_money_timetz_tid() {
        let mut p = Vec::new();
        p.extend_from_slice(&1f64.to_be_bytes());
        p.extend_from_slice(&2f64.to_be_bytes());
        assert_eq!(t(oid::POINT, &p).unwrap(), "(1,2)");
        let mut c = p.clone();
        c.extend_from_slice(&5f64.to_be_bytes());
        assert_eq!(t(oid::CIRCLE, &c).unwrap(), "<(1,2),5>");
        assert_eq!(t(oid::MONEY, &123_450i64.to_be_bytes()).unwrap(), "$1,234.50");
        let mut tz = (45_000_000_000i64).to_be_bytes().to_vec();
        tz.extend_from_slice(&(-19_800i32).to_be_bytes());
        assert_eq!(t(oid::TIMETZ, &tz).unwrap(), "12:30:00+05:30");
        assert_eq!(t(oid::TID, &[0, 0, 0, 0, 0, 1]).unwrap(), "(0,1)");
    }

    #[test]
    fn hstore_and_versioned_types() {
        let mut h = Vec::new();
        h.extend_from_slice(&1i32.to_be_bytes());
        h.extend_from_slice(&1i32.to_be_bytes());
        h.push(b'a');
        h.extend_from_slice(&1i32.to_be_bytes());
        h.push(b'1');
        assert_eq!(hstore_text(&h).unwrap(), "\"a\"=>\"1\"");
        assert_eq!(by_name("ltree", b"\x01a.b.c").unwrap(), "a.b.c");
        assert_eq!(t(oid::JSONPATH, b"\x01$.\"a\"").unwrap(), "$.\"a\"");
    }

    #[test]
    fn arrays_of_unknown_elements_and_int2vector() {
        // int2vector '1 2'
        let mut a = Vec::new();
        a.extend_from_slice(&1i32.to_be_bytes());
        a.extend_from_slice(&0i32.to_be_bytes());
        a.extend_from_slice(&oid::INT2.to_be_bytes());
        a.extend_from_slice(&2i32.to_be_bytes());
        a.extend_from_slice(&0i32.to_be_bytes());
        for v in [1i16, 2] {
            a.extend_from_slice(&2i32.to_be_bytes());
            a.extend_from_slice(&v.to_be_bytes());
        }
        assert_eq!(t(oid::INT2VECTOR, &a).unwrap(), "1 2");
    }

    #[test]
    fn garbage_is_refused_not_misread() {
        assert!(t(oid::INET, &[2, 8]).is_none());
        assert!(t(oid::RECORD, &[0, 0, 0, 5]).is_none());
        assert!(t(99_999, &[0, 0, 0, 5]).is_none());
        assert!(numeric_text(&[0, 1]).is_none());
    }
}
