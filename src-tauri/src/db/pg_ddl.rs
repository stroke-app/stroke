//! Postgres DDL rebuilt from the catalog, shared by backups and the table DDL
//! view so the two can't drift apart.
//!
//! Every catalog query here is meant to run on a connection whose
//! `search_path` is `pg_catalog` only (see [`catalog_conn`]). The server's
//! deparsers (`format_type`, `pg_get_expr`, `pg_get_viewdef`, …) then qualify
//! every user object with its schema, so the DDL restores whatever the target
//! session's `search_path` is.

use sqlx::{Executor, PgConnection, Row};
use std::collections::{HashMap, HashSet};

pub(crate) fn qi(s: &str) -> String { format!("\"{}\"", s.replace('"', "\"\"")) }
pub(crate) fn qn(schema: &str, name: &str) -> String { format!("{}.{}", qi(schema), qi(name)) }
pub(crate) fn ql(s: &str) -> String { format!("'{}'", s.replace('\'', "''")) }

/// A connection from the pool with `search_path = pg_catalog`, detached so
/// the setting never reaches the app's other queries.
pub(crate) async fn catalog_conn(pool: &sqlx::PgPool) -> Result<sqlx::pool::PoolConnection<sqlx::Postgres>, String> {
    let mut conn = pool.acquire().await.map_err(|e| e.to_string())?;
    conn.close_on_drop();
    (&mut *conn).execute("SET search_path = pg_catalog").await.map_err(|e| e.to_string())?;
    Ok(conn)
}

/// Not part of any extension: what an extension owns, it brings itself.
const NOT_EXT_CLASS: &str = "NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend xd WHERE xd.classid = 'pg_catalog.pg_class'::regclass AND xd.objid = c.oid AND xd.deptype = 'e')";

// ── Tables ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub(crate) struct PgCol {
    pub name: String,
    pub typ: String,
    pub nullable: bool,
    /// The default, or the generation expression of a generated column.
    pub default: Option<String>,
    /// `a` (ALWAYS), `d` (BY DEFAULT) or empty.
    pub identity: String,
    /// `START WITH … INCREMENT BY …` of an identity column's sequence.
    pub identity_opts: Option<String>,
    /// `s` (STORED), `v` (VIRTUAL, PG 18) or empty.
    pub generated: String,
    /// Declared on this table, not only inherited from a parent.
    pub local: bool,
    pub collation: Option<String>,
    pub comment: Option<String>,
    /// The type without modifiers (`numeric`, not `numeric(10,2)`).
    pub base: String,
}

impl PgCol {
    pub fn is_generated(&self) -> bool { !self.generated.is_empty() }
}

#[derive(Debug, Clone)]
pub(crate) struct PgTable {
    pub oid: i64,
    pub schema: String,
    pub name: String,
    /// `r` (table) or `p` (partitioned table, holds no rows itself).
    pub kind: String,
    pub est_rows: Option<i64>,
    pub cols: Vec<PgCol>,
    /// `CONSTRAINT name PRIMARY KEY (…)`.
    pub pk: Option<String>,
    pub unlogged: bool,
    pub reloptions: Vec<String>,
    /// `RANGE (at)` for a partitioned table.
    pub partkey: Option<String>,
    /// `FOR VALUES …` / `DEFAULT` for a partition.
    pub partbound: Option<String>,
    /// Inheritance or partition parents, in declaration order.
    pub parents: Vec<(String, String)>,
    pub comment: Option<String>,
}

impl PgTable {
    pub fn key(&self) -> (String, String) { (self.schema.clone(), self.name.clone()) }
    pub fn is_partitioned(&self) -> bool { self.kind == "p" }
    pub fn qname(&self) -> String { qn(&self.schema, &self.name) }
}

/// Tables (ordinary and partitioned) in `schemas`, with their columns and
/// primary keys, parents before children.
///
/// `filter` picks tables by name. A picked partitioned table brings all its
/// partitions, and a picked partition brings the tables above it, since it
/// can't be created without them.
pub(crate) async fn load_tables(conn: &mut PgConnection, schemas: &[String], filter: Option<&[String]>) -> Result<Vec<PgTable>, String> {
    let rows = sqlx::query(&format!(
        "SELECT c.oid::int8, n.nspname::text, c.relname::text, c.relkind::text, \
                CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END, \
                c.relpersistence = 'u', COALESCE(c.reloptions, '{{}}')::text[], \
                CASE WHEN c.relkind = 'p' THEN pg_catalog.pg_get_partkeydef(c.oid) END, \
                CASE WHEN c.relispartition THEN pg_catalog.pg_get_expr(c.relpartbound, c.oid) END, \
                ARRAY(SELECT pn.nspname::text FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class p ON p.oid = i.inhparent \
                      JOIN pg_catalog.pg_namespace pn ON pn.oid = p.relnamespace WHERE i.inhrelid = c.oid ORDER BY i.inhseqno), \
                ARRAY(SELECT p.relname::text FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class p ON p.oid = i.inhparent \
                      WHERE i.inhrelid = c.oid ORDER BY i.inhseqno), \
                pg_catalog.obj_description(c.oid, 'pg_class') \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p') AND {NOT_EXT_CLASS} \
         ORDER BY 2, 3"
    ))
    .bind(schemas).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;

    let mut all: Vec<PgTable> = rows.iter().map(|r| {
        let ps: Vec<String> = r.try_get(9).unwrap_or_default();
        let pn: Vec<String> = r.try_get(10).unwrap_or_default();
        PgTable {
            oid: r.try_get(0).unwrap_or_default(),
            schema: r.try_get(1).unwrap_or_default(),
            name: r.try_get(2).unwrap_or_default(),
            kind: r.try_get(3).unwrap_or_default(),
            est_rows: r.try_get(4).ok().flatten(),
            cols: Vec::new(),
            pk: None,
            unlogged: r.try_get(5).unwrap_or(false),
            reloptions: r.try_get(6).unwrap_or_default(),
            partkey: r.try_get(7).ok().flatten(),
            partbound: r.try_get(8).ok().flatten(),
            parents: ps.into_iter().zip(pn).collect(),
            comment: r.try_get(11).ok().flatten(),
        }
    }).collect();

    if let Some(f) = filter {
        let mut keep: HashSet<(String, String)> = all.iter().filter(|t| f.iter().any(|x| *x == t.name)).map(|t| t.key()).collect();
        // Close over partition trees until nothing changes: ancestors of a
        // kept partition, partitions of a kept partitioned table.
        loop {
            let before = keep.len();
            for t in &all {
                if t.partbound.is_none() { continue; }
                let Some(parent) = t.parents.first() else { continue };
                if keep.contains(&t.key()) { keep.insert(parent.clone()); }
                if keep.contains(parent) { keep.insert(t.key()); }
            }
            if keep.len() == before { break; }
        }
        all.retain(|t| keep.contains(&t.key()));
    }
    if all.is_empty() { return Ok(all); }

    let oids: Vec<i64> = all.iter().map(|t| t.oid).collect();
    let index: HashMap<i64, usize> = all.iter().enumerate().map(|(i, t)| (t.oid, i)).collect();

    let col_rows = sqlx::query(COLUMNS_SQL).bind(&oids).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;
    for r in &col_rows {
        let rel: i64 = r.try_get(0).unwrap_or_default();
        let Some(&i) = index.get(&rel) else { continue };
        all[i].cols.push(PgCol {
            name: r.try_get(1).unwrap_or_default(),
            typ: r.try_get(2).unwrap_or_default(),
            nullable: r.try_get(3).unwrap_or(true),
            default: r.try_get(4).ok().flatten(),
            identity: r.try_get(5).unwrap_or_default(),
            generated: r.try_get(6).unwrap_or_default(),
            local: r.try_get(7).unwrap_or(true),
            collation: r.try_get(8).ok().flatten(),
            comment: r.try_get(9).ok().flatten(),
            base: r.try_get(10).unwrap_or_default(),
            identity_opts: r.try_get(11).ok().flatten(),
        });
    }

    let pk_rows = sqlx::query(
        "SELECT c.conrelid::int8, pg_catalog.format('CONSTRAINT %I %s', c.conname, pg_catalog.pg_get_constraintdef(c.oid)) \
         FROM pg_catalog.pg_constraint c WHERE c.contype = 'p' AND c.conrelid = ANY($1::int8[]::oid[])"
    ).bind(&oids).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;
    for r in &pk_rows {
        let rel: i64 = r.try_get(0).unwrap_or_default();
        if let Some(&i) = index.get(&rel) { all[i].pk = r.try_get(1).ok(); }
    }

    Ok(parents_first(all))
}

const COLUMNS_SQL: &str = r#"
    SELECT a.attrelid::int8,
           a.attname::text,
           pg_catalog.format_type(a.atttypid, a.atttypmod),
           NOT a.attnotnull,
           pg_catalog.pg_get_expr(d.adbin, d.adrelid),
           a.attidentity::text,
           a.attgenerated::text,
           a.attislocal,
           CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation
                THEN pg_catalog.quote_ident(cn.nspname) || '.' || pg_catalog.quote_ident(co.collname) END,
           pg_catalog.col_description(a.attrelid, a.attnum),
           pg_catalog.format_type(a.atttypid, NULL),
           CASE WHEN a.attidentity <> '' THEN (
               SELECT pg_catalog.format('START WITH %s INCREMENT BY %s MINVALUE %s MAXVALUE %s CACHE %s%s',
                          s.seqstart, s.seqincrement, s.seqmin, s.seqmax, s.seqcache,
                          CASE WHEN s.seqcycle THEN ' CYCLE' ELSE '' END)
               FROM pg_catalog.pg_depend dep
               JOIN pg_catalog.pg_sequence s ON s.seqrelid = dep.objid
               WHERE dep.classid = 'pg_catalog.pg_class'::regclass AND dep.refclassid = 'pg_catalog.pg_class'::regclass
                 AND dep.refobjid = a.attrelid AND dep.refobjsubid = a.attnum AND dep.deptype = 'i'
               LIMIT 1) END
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
    LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
    WHERE a.attrelid = ANY($1::int8[]::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attrelid, a.attnum
"#;

/// Stable order with every parent (inheritance or partition) before its
/// children, as `CREATE TABLE … INHERITS / PARTITION OF` needs.
fn parents_first(tables: Vec<PgTable>) -> Vec<PgTable> {
    let pos: HashMap<(String, String), usize> = tables.iter().enumerate().map(|(i, t)| (t.key(), i)).collect();
    let mut done = vec![false; tables.len()];
    let mut order: Vec<usize> = Vec::with_capacity(tables.len());
    fn visit(i: usize, tables: &[PgTable], pos: &HashMap<(String, String), usize>, done: &mut [bool], order: &mut Vec<usize>, depth: usize) {
        if done[i] || depth > 64 { return; }
        done[i] = true;
        for p in &tables[i].parents {
            if let Some(&j) = pos.get(p) { visit(j, tables, pos, done, order, depth + 1); }
        }
        order.push(i);
    }
    for i in 0..tables.len() { visit(i, &tables, &pos, &mut done, &mut order, 0); }
    let mut slots: Vec<Option<PgTable>> = tables.into_iter().map(Some).collect();
    order.into_iter().filter_map(|i| slots[i].take()).collect()
}

/// One column as it appears in `CREATE TABLE`.
pub(crate) fn column_sql(c: &PgCol) -> String {
    let mut def = format!("{} {}", qi(&c.name), c.typ);
    if let Some(coll) = &c.collation { def.push_str(&format!(" COLLATE {coll}")); }
    if c.is_generated() {
        // A generated column computes itself. As a DEFAULT it would become
        // writable and hold whatever was inserted.
        if let Some(d) = &c.default {
            let kind = if c.generated == "v" { "VIRTUAL" } else { "STORED" };
            def.push_str(&format!(" GENERATED ALWAYS AS ({d}) {kind}"));
        }
    } else if !c.identity.is_empty() {
        let kind = if c.identity == "a" { "ALWAYS" } else { "BY DEFAULT" };
        def.push_str(&format!(" GENERATED {kind} AS IDENTITY"));
        if let Some(o) = &c.identity_opts { def.push_str(&format!(" ({o})")); }
    } else if let Some(d) = &c.default {
        def.push_str(&format!(" DEFAULT {d}"));
    }
    if !c.nullable { def.push_str(" NOT NULL"); }
    def
}

/// `CREATE TABLE` for `t`. `has_parent` says whether a parent table exists
/// where this DDL will run: a partition or inheritance child whose parent is
/// missing is written as a standalone table with all its columns instead.
/// `extra` lines (constraints) go inside the parentheses.
pub(crate) fn create_table_sql(t: &PgTable, if_not_exists: bool, has_parent: impl Fn(&(String, String)) -> bool, extra: &[String]) -> String {
    let ine = if if_not_exists { "IF NOT EXISTS " } else { "" };
    let unlogged = if t.unlogged { "UNLOGGED " } else { "" };
    let with = if t.reloptions.is_empty() { String::new() } else { format!(" WITH ({})", t.reloptions.join(", ")) };
    let partby = t.partkey.as_ref().map(|k| format!(" PARTITION BY {k}")).unwrap_or_default();
    let parents_here = !t.parents.is_empty() && t.parents.iter().all(&has_parent);

    if let (Some(bound), true) = (&t.partbound, parents_here) {
        // A partition takes its columns from the parent.
        let (ps, pn) = &t.parents[0];
        let body = if extra.is_empty() { String::new() } else { format!(" (\n    {}\n)", extra.join(",\n    ")) };
        return format!("CREATE {unlogged}TABLE {ine}{} PARTITION OF {}{body}\n    {bound}{partby}{with};\n", t.qname(), qn(ps, pn));
    }

    let inherits = parents_here && t.partbound.is_none();
    let mut lines: Vec<String> = t.cols.iter()
        // An inherited column comes from the parent; repeating it is harmless
        // but noisy, and leaving it out keeps the child's DDL its own.
        .filter(|c| !inherits || c.local)
        .map(|c| format!("    {}", column_sql(c)))
        .collect();
    if let Some(pk) = &t.pk { lines.push(format!("    {pk}")); }
    lines.extend(extra.iter().map(|e| format!("    {e}")));
    let inh = if inherits {
        format!(" INHERITS ({})", t.parents.iter().map(|(s, n)| qn(s, n)).collect::<Vec<_>>().join(", "))
    } else { String::new() };
    format!("CREATE {unlogged}TABLE {ine}{} (\n{}\n){inh}{partby}{with};\n", t.qname(), lines.join(",\n"))
}

/// `COMMENT ON` statements for a table and its columns.
pub(crate) fn comments_sql(t: &PgTable) -> String {
    let mut out = String::new();
    if let Some(c) = &t.comment { out.push_str(&format!("COMMENT ON TABLE {} IS {};\n", t.qname(), ql(c))); }
    for col in &t.cols {
        if let Some(c) = &col.comment {
            out.push_str(&format!("COMMENT ON COLUMN {}.{} IS {};\n", t.qname(), qi(&col.name), ql(c)));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, typ: &str) -> PgCol {
        PgCol {
            name: name.into(), typ: typ.into(), nullable: true, default: None, identity: String::new(),
            identity_opts: None, generated: String::new(), local: true, collation: None, comment: None, base: typ.into(),
        }
    }

    fn table(name: &str, cols: Vec<PgCol>) -> PgTable {
        PgTable {
            oid: 1, schema: "public".into(), name: name.into(), kind: "r".into(), est_rows: None, cols, pk: None,
            unlogged: false, reloptions: vec![], partkey: None, partbound: None, parents: vec![], comment: None,
        }
    }

    #[test]
    fn columns_keep_identity_generation_and_collation() {
        let mut id = col("id", "integer");
        id.identity = "a".into();
        id.identity_opts = Some("START WITH 1000 INCREMENT BY 10".into());
        id.nullable = false;
        assert_eq!(column_sql(&id), r#""id" integer GENERATED ALWAYS AS IDENTITY (START WITH 1000 INCREMENT BY 10) NOT NULL"#);
        let mut total = col("total", "numeric");
        total.generated = "s".into();
        total.default = Some("(qty * price)".into());
        assert_eq!(column_sql(&total), r#""total" numeric GENERATED ALWAYS AS ((qty * price)) STORED"#);
        let mut email = col("email", "text");
        email.collation = Some(r#"pg_catalog."C""#.into());
        email.default = Some("''::text".into());
        assert_eq!(column_sql(&email), r#""email" text COLLATE pg_catalog."C" DEFAULT ''::text"#);
    }

    #[test]
    fn tables_keep_their_shape() {
        let mut t = table("cache_t", vec![col("k", "text")]);
        t.unlogged = true;
        t.reloptions = vec!["fillfactor=70".into()];
        t.pk = Some("CONSTRAINT cache_t_pkey PRIMARY KEY (k)".into());
        assert_eq!(
            create_table_sql(&t, true, |_| true, &[]),
            "CREATE UNLOGGED TABLE IF NOT EXISTS \"public\".\"cache_t\" (\n    \"k\" text,\n    CONSTRAINT cache_t_pkey PRIMARY KEY (k)\n) WITH (fillfactor=70);\n"
        );

        let mut inherited = col("id", "integer");
        inherited.local = false;
        let mut child = table("child_t", vec![inherited, col("extra", "integer")]);
        child.parents = vec![("public".into(), "parent_t".into())];
        assert_eq!(
            create_table_sql(&child, false, |_| true, &[]),
            "CREATE TABLE \"public\".\"child_t\" (\n    \"extra\" integer\n) INHERITS (\"public\".\"parent_t\");\n"
        );
        // Without its parent the child stands alone with every column.
        assert!(create_table_sql(&child, false, |_| false, &[]).contains("\"id\" integer,\n    \"extra\" integer\n);"));

        let mut part = table("events_2026", vec![col("id", "integer")]);
        part.parents = vec![("public".into(), "events".into())];
        part.partbound = Some("FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')".into());
        assert_eq!(
            create_table_sql(&part, true, |_| true, &[]),
            "CREATE TABLE IF NOT EXISTS \"public\".\"events_2026\" PARTITION OF \"public\".\"events\"\n    FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');\n"
        );
    }

    #[test]
    fn parents_come_before_children() {
        let mut a = table("a_child", vec![]);
        a.parents = vec![("public".into(), "m_mid".into())];
        let mut m = table("m_mid", vec![]);
        m.parents = vec![("public".into(), "z_root".into())];
        let z = table("z_root", vec![]);
        let names: Vec<String> = parents_first(vec![a, m, z]).into_iter().map(|t| t.name).collect();
        assert_eq!(names, ["z_root", "m_mid", "a_child"]);
    }
}
