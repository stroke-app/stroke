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
    /// The column's type, or its element type for an array.
    pub type_oid: i64,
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
    let mut all = query_tables(conn, schemas, None).await?;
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
    fill_tables(conn, &mut all).await?;
    Ok(parents_first(all))
}

/// One table (ordinary or partitioned) with its columns and primary key.
pub(crate) async fn load_table(conn: &mut PgConnection, schema: &str, name: &str) -> Result<Option<PgTable>, String> {
    let mut t = query_tables(conn, &[schema.to_string()], Some(name)).await?;
    fill_tables(conn, &mut t).await?;
    Ok(t.pop())
}

async fn query_tables(conn: &mut PgConnection, schemas: &[String], only: Option<&str>) -> Result<Vec<PgTable>, String> {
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
           AND ($2::text IS NULL OR c.relname = $2) \
         ORDER BY 2, 3"
    ))
    .bind(schemas).bind(only).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;

    Ok(rows.iter().map(|r| {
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
    }).collect())
}

/// Columns and primary keys for `all`, in two queries whatever its length.
async fn fill_tables(conn: &mut PgConnection, all: &mut [PgTable]) -> Result<(), String> {
    if all.is_empty() { return Ok(()); }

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
            type_oid: r.try_get(12).unwrap_or_default(),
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
    Ok(())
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
               LIMIT 1) END,
           (CASE WHEN t.typelem <> 0 AND t.typlen = -1 THEN t.typelem ELSE t.oid END)::int8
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
        let body = if extra.is_empty() { String::new() } else { format!(" (\n  {}\n)", extra.join(",\n  ")) };
        return format!("CREATE {unlogged}TABLE {ine}{} PARTITION OF {}{body}\n  {bound}{partby}{with};\n", t.qname(), qn(ps, pn));
    }

    let inherits = parents_here && t.partbound.is_none();
    let mut lines: Vec<String> = t.cols.iter()
        // An inherited column comes from the parent; repeating it is harmless
        // but noisy, and leaving it out keeps the child's DDL its own.
        .filter(|c| !inherits || c.local)
        .map(|c| format!("  {}", column_sql(c)))
        .collect();
    if let Some(pk) = &t.pk { lines.push(format!("  {pk}")); }
    lines.extend(extra.iter().map(|e| format!("  {e}")));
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

// ── Table DDL view ──────────────────────────────────────────────────────────

/// The full DDL of one table, for the DDL view and Copy DDL: the user types
/// its columns use (in creation order), `CREATE TABLE` with identity and
/// generated columns and every constraint, its other indexes and comments.
/// `None` when there's no such table.
pub(crate) async fn table_ddl(conn: &mut PgConnection, schema: &str, name: &str) -> Result<Option<String>, String> {
    let Some(t) = load_table(conn, schema, name).await? else { return Ok(None) };
    let mut out = String::new();

    let roots: Vec<i64> = t.cols.iter().map(|c| c.type_oid).collect();
    let types = type_closure(conn, &roots).await?;
    if !types.is_empty() {
        out.push_str(&format!("-- Types used by {}\n", t.qname()));
        for ty in &types { out.push_str(&ty.create_sql(true)); out.push_str(";\n"); }
        out.push('\n');
    }

    // Constraints a parent or partitioned table hands down come with it.
    let cons: Vec<String> = sqlx::query_scalar(
        "SELECT pg_catalog.format('CONSTRAINT %I %s', c.conname, pg_catalog.pg_get_constraintdef(c.oid)) \
         FROM pg_catalog.pg_constraint c \
         WHERE c.conrelid = $1::int8::oid AND c.contype IN ('c', 'u', 'x', 'f') AND c.coninhcount = 0 AND c.conparentid = 0 \
         ORDER BY CASE c.contype WHEN 'c' THEN 0 WHEN 'u' THEN 1 WHEN 'x' THEN 2 ELSE 3 END, c.conname"
    ).bind(t.oid).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;
    out.push_str(&create_table_sql(&t, false, |_| true, &cons));

    let idx: Vec<String> = sqlx::query_scalar(
        "SELECT pg_catalog.pg_get_indexdef(i.indexrelid) FROM pg_catalog.pg_index i \
         JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid \
         WHERE i.indrelid = $1::int8::oid \
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = i.indexrelid AND k.conrelid = i.indrelid AND k.contype IN ('p', 'u', 'x')) \
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits pi WHERE pi.inhrelid = i.indexrelid) \
         ORDER BY ic.relname"
    ).bind(t.oid).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;
    for d in &idx {
        out.push_str(&d.replacen(" ON ONLY ", " ON ", 1));
        out.push_str(";\n");
    }
    out.push_str(&comments_sql(&t));
    Ok(Some(out.trim_end().to_string()))
}

// ── Functions ───────────────────────────────────────────────────────────────

/// `(stage, CREATE FUNCTION …)` for every function and procedure in `$1`.
/// Stage 0 can be created before any table; 1 uses a table (its row type in
/// the signature, or a table in a SQL-standard body) and 2 a view.
pub(crate) const FUNCTIONS_SQL: &str = r#"
    SELECT COALESCE((
               SELECT max(CASE WHEN rc.relkind IN ('v', 'm') THEN 2 ELSE 1 END)
               FROM pg_catalog.pg_depend d
               LEFT JOIN pg_catalog.pg_type ty ON d.refclassid = 'pg_catalog.pg_type'::regclass AND ty.oid = d.refobjid
               LEFT JOIN pg_catalog.pg_type et ON et.oid = ty.typelem AND ty.typlen = -1
               JOIN pg_catalog.pg_class rc ON rc.oid = CASE WHEN d.refclassid = 'pg_catalog.pg_class'::regclass THEN d.refobjid
                                                             ELSE COALESCE(NULLIF(ty.typrelid, 0), et.typrelid) END
               WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'n'
                 AND rc.relkind IN ('r', 'p', 'v', 'm', 'f')), 0)::int4,
           pg_catalog.pg_get_functiondef(p.oid)
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = ANY($1) AND p.prokind IN ('f', 'p')
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    ORDER BY n.nspname, p.proname, p.oid
"#;

/// `CREATE AGGREGATE …` for every user-defined aggregate in `$1`.
/// pg_get_functiondef refuses aggregates, so this builds it from pg_aggregate.
pub(crate) const AGGREGATES_SQL: &str = r#"
    SELECT 'CREATE AGGREGATE ' || pg_catalog.quote_ident(n.nspname) || '.' || pg_catalog.quote_ident(p.proname)
           || '(' || CASE WHEN p.pronargs = 0 THEN '*' ELSE pg_catalog.pg_get_function_identity_arguments(p.oid) END || ') ('
           || pg_catalog.concat_ws(E',\n    ', E'\n    SFUNC = ' || a.aggtransfn::regproc::text,
                'STYPE = ' || pg_catalog.format_type(a.aggtranstype, NULL),
                CASE WHEN a.aggtransspace <> 0 THEN 'SSPACE = ' || a.aggtransspace END,
                CASE WHEN a.aggfinalfn <> 0 THEN 'FINALFUNC = ' || a.aggfinalfn::regproc::text END,
                CASE WHEN a.aggfinalfn <> 0 AND a.aggfinalextra THEN 'FINALFUNC_EXTRA' END,
                CASE WHEN a.aggfinalfn <> 0 THEN 'FINALFUNC_MODIFY = ' || CASE a.aggfinalmodify WHEN 's' THEN 'SHAREABLE' WHEN 'w' THEN 'READ_WRITE' ELSE 'READ_ONLY' END END,
                CASE WHEN a.aggcombinefn <> 0 THEN 'COMBINEFUNC = ' || a.aggcombinefn::regproc::text END,
                CASE WHEN a.aggserialfn <> 0 THEN 'SERIALFUNC = ' || a.aggserialfn::regproc::text END,
                CASE WHEN a.aggdeserialfn <> 0 THEN 'DESERIALFUNC = ' || a.aggdeserialfn::regproc::text END,
                CASE WHEN a.agginitval IS NOT NULL THEN 'INITCOND = ' || pg_catalog.quote_literal(a.agginitval) END,
                CASE WHEN a.aggmtransfn <> 0 THEN 'MSFUNC = ' || a.aggmtransfn::regproc::text END,
                CASE WHEN a.aggminvtransfn <> 0 THEN 'MINVFUNC = ' || a.aggminvtransfn::regproc::text END,
                CASE WHEN a.aggmtransfn <> 0 THEN 'MSTYPE = ' || pg_catalog.format_type(a.aggmtranstype, NULL) END,
                CASE WHEN a.aggmtransspace <> 0 THEN 'MSSPACE = ' || a.aggmtransspace END,
                CASE WHEN a.aggmfinalfn <> 0 THEN 'MFINALFUNC = ' || a.aggmfinalfn::regproc::text END,
                CASE WHEN a.aggmfinalfn <> 0 AND a.aggmfinalextra THEN 'MFINALFUNC_EXTRA' END,
                CASE WHEN a.aggmfinalfn <> 0 THEN 'MFINALFUNC_MODIFY = ' || CASE a.aggmfinalmodify WHEN 's' THEN 'SHAREABLE' WHEN 'w' THEN 'READ_WRITE' ELSE 'READ_ONLY' END END,
                CASE WHEN a.aggminitval IS NOT NULL THEN 'MINITCOND = ' || pg_catalog.quote_literal(a.aggminitval) END,
                CASE WHEN a.aggsortop <> 0 THEN (SELECT 'SORTOP = OPERATOR(' || pg_catalog.quote_ident(on_.nspname) || '.' || o.oprname || ')'
                                                FROM pg_catalog.pg_operator o JOIN pg_catalog.pg_namespace on_ ON on_.oid = o.oprnamespace
                                                WHERE o.oid = a.aggsortop) END,
                CASE p.proparallel WHEN 's' THEN 'PARALLEL = SAFE' WHEN 'r' THEN 'PARALLEL = RESTRICTED' END,
                CASE WHEN a.aggkind = 'h' THEN 'HYPOTHETICAL' END)
           || E'\n)'
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_aggregate a ON a.aggfnoid = p.oid
    WHERE n.nspname = ANY($1) AND p.prokind = 'a'
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
    ORDER BY n.nspname, p.proname, p.oid
"#;

// ── Row level security ──────────────────────────────────────────────────────

/// `(schema, table, statement)`: `ALTER TABLE … ENABLE / FORCE ROW LEVEL
/// SECURITY` and `CREATE POLICY …` for every table in `$1` that uses them.
pub(crate) const RLS_SQL: &str = r#"
    SELECT n.nspname::text, c.relname::text, s.stmt
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL (
        SELECT 0 AS ord, NULL::text AS pol, pg_catalog.format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', n.nspname, c.relname) AS stmt
        WHERE c.relrowsecurity
        UNION ALL
        SELECT 1, NULL, pg_catalog.format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', n.nspname, c.relname)
        WHERE c.relforcerowsecurity
        UNION ALL
        SELECT 2, p.polname::text, pg_catalog.format('CREATE POLICY %I ON %I.%I AS %s FOR %s TO %s%s%s',
                   p.polname, n.nspname, c.relname,
                   CASE WHEN p.polpermissive THEN 'PERMISSIVE' ELSE 'RESTRICTIVE' END,
                   CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END,
                   (SELECT pg_catalog.string_agg(CASE WHEN r.oid = 0 THEN 'PUBLIC' ELSE pg_catalog.quote_ident(ro.rolname) END, ', '
                                                 ORDER BY ro.rolname NULLS FIRST)
                    FROM pg_catalog.unnest(p.polroles) AS r(oid) LEFT JOIN pg_catalog.pg_roles ro ON ro.oid = r.oid),
                   CASE WHEN p.polqual IS NOT NULL THEN ' USING (' || pg_catalog.pg_get_expr(p.polqual, p.polrelid) || ')' ELSE '' END,
                   CASE WHEN p.polwithcheck IS NOT NULL THEN ' WITH CHECK (' || pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) || ')' ELSE '' END)
        FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid
    ) s
    WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p')
    ORDER BY 1, 2, s.ord, s.pol
"#;

/// A `CREATE POLICY` that skips itself, with a warning, when it already
/// exists or names a role the target doesn't have.
pub(crate) fn policy_guarded(stmt: &str) -> String {
    format!(
        "DO $stroke$ BEGIN\n  {stmt};\nEXCEPTION WHEN duplicate_object THEN NULL;\n  WHEN undefined_object THEN RAISE WARNING 'policy skipped: %', SQLERRM;\nEND $stroke$;\n"
    )
}

// ── Views ───────────────────────────────────────────────────────────────────

/// A view or materialized view.
#[derive(Debug, Clone)]
pub(crate) struct PgView {
    pub oid: i64,
    pub schema: String,
    pub name: String,
    pub materialized: bool,
    pub def: String,
    pub populated: bool,
    pub reloptions: Vec<String>,
    /// Relations its query reads.
    deps: Vec<i64>,
}

impl PgView {
    pub fn qname(&self) -> String { qn(&self.schema, &self.name) }

    /// `CREATE VIEW` / `CREATE MATERIALIZED VIEW`. A materialized view is
    /// created empty when `no_data`, to be refreshed once everything it reads
    /// is loaded.
    pub fn create_sql(&self, no_data: bool) -> String {
        let with = if self.reloptions.is_empty() { String::new() } else { format!(" WITH ({})", self.reloptions.join(", ")) };
        let body = self.def.trim().trim_end_matches(';');
        if self.materialized {
            let data = if no_data { "\nWITH NO DATA" } else { "" };
            format!("CREATE MATERIALIZED VIEW IF NOT EXISTS {}{with} AS\n{body}{data};\n", self.qname())
        } else {
            format!("CREATE OR REPLACE VIEW {}{with} AS\n{body};\n", self.qname())
        }
    }
}

/// Views and materialized views in `schemas`, each after the views it reads.
pub(crate) async fn load_views(conn: &mut PgConnection, schemas: &[String]) -> Result<Vec<PgView>, String> {
    let rows = sqlx::query(&format!(
        "SELECT c.oid::int8, n.nspname::text, c.relname::text, c.relkind = 'm', pg_catalog.pg_get_viewdef(c.oid, true), \
                c.relispopulated, COALESCE(c.reloptions, '{{}}')::text[], \
                ARRAY(SELECT DISTINCT d.refobjid::int8 FROM pg_catalog.pg_rewrite r \
                      JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass AND d.objid = r.oid \
                       AND d.refclassid = 'pg_catalog.pg_class'::regclass \
                      WHERE r.ev_class = c.oid AND d.refobjid <> c.oid) \
         FROM pg_catalog.pg_class c \
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace \
         WHERE n.nspname = ANY($1) AND c.relkind IN ('v', 'm') AND {NOT_EXT_CLASS} \
         ORDER BY 2, 3"
    ))
    .bind(schemas).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;
    let views: Vec<PgView> = rows.iter().map(|r| PgView {
        oid: r.try_get(0).unwrap_or_default(),
        schema: r.try_get(1).unwrap_or_default(),
        name: r.try_get(2).unwrap_or_default(),
        materialized: r.try_get(3).unwrap_or(false),
        def: r.try_get(4).unwrap_or_default(),
        populated: r.try_get(5).unwrap_or(true),
        reloptions: r.try_get(6).unwrap_or_default(),
        deps: r.try_get(7).unwrap_or_default(),
    }).collect();
    Ok(order_by_deps(views, |v| v.oid, |v| &v.deps))
}

/// Stable order with every item after the items it depends on. Dependencies
/// outside the list are ignored; a cycle keeps the original order.
pub(crate) fn order_by_deps<T>(items: Vec<T>, id: impl Fn(&T) -> i64, deps: impl Fn(&T) -> &[i64]) -> Vec<T> {
    let pos: HashMap<i64, usize> = items.iter().enumerate().map(|(i, t)| (id(t), i)).collect();
    let mut state = vec![0u8; items.len()]; // 0 new, 1 visiting, 2 done
    let mut order = Vec::with_capacity(items.len());
    // Iterative DFS, so a long chain can't overflow the stack.
    for start in 0..items.len() {
        if state[start] != 0 { continue; }
        let mut stack: Vec<(usize, usize)> = vec![(start, 0)];
        state[start] = 1;
        while let Some(&mut (i, ref mut next)) = stack.last_mut() {
            let ds = deps(&items[i]);
            if *next < ds.len() {
                let d = ds[*next];
                *next += 1;
                if let Some(&j) = pos.get(&d) {
                    if state[j] == 0 { state[j] = 1; stack.push((j, 0)); }
                }
            } else {
                state[i] = 2;
                order.push(i);
                stack.pop();
            }
        }
    }
    let mut slots: Vec<Option<T>> = items.into_iter().map(Some).collect();
    order.into_iter().filter_map(|i| slots[i].take()).collect()
}

// ── Types ───────────────────────────────────────────────────────────────────

/// A user-defined enum, composite, domain or range type.
#[derive(Debug, Clone)]
pub(crate) struct PgType {
    pub oid: i64,
    pub schema: String,
    pub name: String,
    /// `e`, `c`, `d` or `r`.
    pub kind: String,
    labels: Vec<String>,
    attrs: Vec<String>,
    base: Option<String>,
    default: Option<String>,
    not_null: bool,
    collation: Option<String>,
    /// `CONSTRAINT name CHECK (…)` of a domain.
    checks: Vec<String>,
    range_opts: Option<String>,
    /// Types this one is built from (array element types resolved).
    deps: Vec<i64>,
}

const TYPES_SQL: &str = r#"
    SELECT t.oid::int8, n.nspname::text, t.typname::text, t.typtype::text,
           CASE WHEN t.typtype = 'e' THEN ARRAY(
               SELECT e.enumlabel::text FROM pg_catalog.pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) END,
           CASE WHEN t.typtype = 'c' THEN ARRAY(
               SELECT pg_catalog.quote_ident(a.attname) || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod)
                      || CASE WHEN a.attcollation <> 0 AND a.attcollation <> at.typcollation
                              THEN ' COLLATE ' || pg_catalog.quote_ident(cn.nspname) || '.' || pg_catalog.quote_ident(co.collname)
                              ELSE '' END
               FROM pg_catalog.pg_attribute a
               JOIN pg_catalog.pg_type at ON at.oid = a.atttypid
               LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
               LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
               WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
               ORDER BY a.attnum) END,
           CASE WHEN t.typtype = 'd' THEN pg_catalog.format_type(t.typbasetype, t.typtypmod) END,
           pg_catalog.pg_get_expr(t.typdefaultbin, 0),
           t.typnotnull,
           CASE WHEN t.typtype = 'd' AND t.typcollation <> 0 AND t.typcollation <> bt.typcollation THEN (
               SELECT pg_catalog.quote_ident(cn.nspname) || '.' || pg_catalog.quote_ident(co.collname)
               FROM pg_catalog.pg_collation co JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
               WHERE co.oid = t.typcollation) END,
           ARRAY(SELECT pg_catalog.format('CONSTRAINT %I %s', c.conname, pg_catalog.pg_get_constraintdef(c.oid))
                 FROM pg_catalog.pg_constraint c WHERE c.contypid = t.oid AND c.contype = 'c' ORDER BY c.conname),
           CASE WHEN t.typtype = 'r' THEN (
               SELECT pg_catalog.concat_ws(', ',
                   'SUBTYPE = ' || pg_catalog.format_type(r.rngsubtype, NULL),
                   CASE WHEN NOT opc.opcdefault THEN 'SUBTYPE_OPCLASS = ' || pg_catalog.quote_ident(opn.nspname) || '.' || pg_catalog.quote_ident(opc.opcname) END,
                   CASE WHEN r.rngcollation <> 0 AND r.rngcollation <> st.typcollation
                        THEN 'COLLATION = ' || pg_catalog.quote_ident(cn.nspname) || '.' || pg_catalog.quote_ident(co.collname) END,
                   CASE WHEN r.rngcanonical <> 0 THEN 'CANONICAL = ' || r.rngcanonical::regproc::text END,
                   CASE WHEN r.rngsubdiff <> 0 THEN 'SUBTYPE_DIFF = ' || r.rngsubdiff::regproc::text END)
               FROM pg_catalog.pg_range r
               JOIN pg_catalog.pg_type st ON st.oid = r.rngsubtype
               JOIN pg_catalog.pg_opclass opc ON opc.oid = r.rngsubopc
               JOIN pg_catalog.pg_namespace opn ON opn.oid = opc.opcnamespace
               LEFT JOIN pg_catalog.pg_collation co ON co.oid = r.rngcollation
               LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
               WHERE r.rngtypid = t.oid) END,
           ARRAY(SELECT DISTINCT (CASE WHEN dt.typelem <> 0 AND dt.typlen = -1 THEN dt.typelem ELSE dt.oid END)::int8
                 FROM pg_catalog.pg_type dt
                 WHERE dt.oid IN (SELECT a.atttypid FROM pg_catalog.pg_attribute a
                                  WHERE t.typtype = 'c' AND a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
                                  UNION ALL SELECT t.typbasetype WHERE t.typtype = 'd'
                                  UNION ALL SELECT r.rngsubtype FROM pg_catalog.pg_range r WHERE r.rngtypid = t.oid))
    FROM pg_catalog.pg_type t
    JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
    LEFT JOIN pg_catalog.pg_type bt ON bt.oid = t.typbasetype
    WHERE t.typtype IN ('e', 'c', 'd', 'r')
      AND (n.nspname = ANY($1) OR t.oid = ANY($2::int8[]::oid[]))
      AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      -- a table's row type comes with its table
      AND (t.typtype <> 'c' OR EXISTS (SELECT 1 FROM pg_catalog.pg_class rc WHERE rc.oid = t.typrelid AND rc.relkind = 'c'))
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
                      WHERE d.classid = 'pg_catalog.pg_type'::regclass AND d.objid = t.oid AND d.deptype = 'e')
    ORDER BY 2, 3
"#;

async fn fetch_types(conn: &mut PgConnection, schemas: &[String], oids: &[i64]) -> Result<Vec<PgType>, String> {
    let rows = sqlx::query(TYPES_SQL).bind(schemas).bind(oids).fetch_all(&mut *conn).await.map_err(|e| e.to_string())?;
    Ok(rows.iter().map(|r| PgType {
        oid: r.try_get(0).unwrap_or_default(),
        schema: r.try_get(1).unwrap_or_default(),
        name: r.try_get(2).unwrap_or_default(),
        kind: r.try_get(3).unwrap_or_default(),
        labels: r.try_get::<Option<Vec<String>>, _>(4).ok().flatten().unwrap_or_default(),
        attrs: r.try_get::<Option<Vec<String>>, _>(5).ok().flatten().unwrap_or_default(),
        base: r.try_get(6).ok().flatten(),
        default: r.try_get(7).ok().flatten(),
        not_null: r.try_get(8).unwrap_or(false),
        collation: r.try_get(9).ok().flatten(),
        checks: r.try_get(10).unwrap_or_default(),
        range_opts: r.try_get(11).ok().flatten(),
        deps: r.try_get(12).unwrap_or_default(),
    }).collect())
}

/// Every user-defined type in `schemas`, each after the types it's built from.
pub(crate) async fn load_types(conn: &mut PgConnection, schemas: &[String]) -> Result<Vec<PgType>, String> {
    Ok(order_types(fetch_types(conn, schemas, &[]).await?))
}

/// The user-defined types among `roots` and everything they're built from,
/// in creation order. Built-in and extension types are left out.
pub(crate) async fn type_closure(conn: &mut PgConnection, roots: &[i64]) -> Result<Vec<PgType>, String> {
    let mut seen: HashSet<i64> = HashSet::new();
    let mut found: Vec<PgType> = Vec::new();
    let mut pending: Vec<i64> = roots.to_vec();
    for _ in 0..32 {
        pending.retain(|o| seen.insert(*o));
        if pending.is_empty() { break; }
        let batch = fetch_types(conn, &[], &pending).await?;
        pending = batch.iter().flat_map(|t| t.deps.iter().copied()).collect();
        found.extend(batch);
    }
    Ok(order_types(found))
}

/// Stable order with every type after the ones it depends on.
fn order_types(types: Vec<PgType>) -> Vec<PgType> {
    let pos: HashMap<i64, usize> = types.iter().enumerate().map(|(i, t)| (t.oid, i)).collect();
    let mut done = vec![false; types.len()];
    let mut order = Vec::with_capacity(types.len());
    fn visit(i: usize, types: &[PgType], pos: &HashMap<i64, usize>, done: &mut [bool], order: &mut Vec<usize>, depth: usize) {
        if done[i] || depth > 64 { return; }
        done[i] = true;
        for d in &types[i].deps {
            if let Some(&j) = pos.get(d) { visit(j, types, pos, done, order, depth + 1); }
        }
        order.push(i);
    }
    for i in 0..types.len() { visit(i, &types, &pos, &mut done, &mut order, 0); }
    let mut slots: Vec<Option<PgType>> = types.into_iter().map(Some).collect();
    order.into_iter().filter_map(|i| slots[i].take()).collect()
}

impl PgType {
    pub fn qname(&self) -> String { qn(&self.schema, &self.name) }

    /// `CREATE TYPE` / `CREATE DOMAIN`, without a domain's CHECK constraints
    /// when `with_checks` is false (they may call functions created later).
    pub fn create_sql(&self, with_checks: bool) -> String {
        match self.kind.as_str() {
            "e" => format!("CREATE TYPE {} AS ENUM ({})", self.qname(), self.labels.iter().map(|l| ql(l)).collect::<Vec<_>>().join(", ")),
            "c" => {
                if self.attrs.is_empty() { return format!("CREATE TYPE {} AS ()", self.qname()); }
                format!("CREATE TYPE {} AS (\n  {}\n)", self.qname(), self.attrs.join(",\n  "))
            }
            "r" => format!("CREATE TYPE {} AS RANGE ({})", self.qname(), self.range_opts.clone().unwrap_or_default()),
            _ => {
                let mut s = format!("CREATE DOMAIN {} AS {}", self.qname(), self.base.clone().unwrap_or_else(|| "text".into()));
                if let Some(c) = &self.collation { s.push_str(&format!(" COLLATE {c}")); }
                if let Some(d) = &self.default { s.push_str(&format!(" DEFAULT {d}")); }
                if self.not_null { s.push_str(" NOT NULL"); }
                if with_checks { for c in &self.checks { s.push_str(&format!("\n  {c}")); } }
                s
            }
        }
    }

    /// A domain's CHECK constraints as `ALTER DOMAIN … ADD`.
    pub fn checks_sql(&self) -> Vec<String> {
        self.checks.iter().map(|c| format!("ALTER DOMAIN {} ADD {c}", self.qname())).collect()
    }
}

/// `stmt` wrapped so that an object that already exists is skipped instead
/// of failing the restore.
pub(crate) fn if_absent(stmt: &str) -> String {
    format!("DO $stroke$ BEGIN\n  {stmt};\nEXCEPTION WHEN duplicate_object THEN NULL;\nEND $stroke$;\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, typ: &str) -> PgCol {
        PgCol {
            name: name.into(), typ: typ.into(), nullable: true, default: None, identity: String::new(),
            identity_opts: None, generated: String::new(), local: true, collation: None, comment: None, base: typ.into(),
            type_oid: 0,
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
            "CREATE UNLOGGED TABLE IF NOT EXISTS \"public\".\"cache_t\" (\n  \"k\" text,\n  CONSTRAINT cache_t_pkey PRIMARY KEY (k)\n) WITH (fillfactor=70);\n"
        );

        let mut inherited = col("id", "integer");
        inherited.local = false;
        let mut child = table("child_t", vec![inherited, col("extra", "integer")]);
        child.parents = vec![("public".into(), "parent_t".into())];
        assert_eq!(
            create_table_sql(&child, false, |_| true, &[]),
            "CREATE TABLE \"public\".\"child_t\" (\n  \"extra\" integer\n) INHERITS (\"public\".\"parent_t\");\n"
        );
        // Without its parent the child stands alone with every column.
        assert!(create_table_sql(&child, false, |_| false, &[]).contains("\"id\" integer,\n  \"extra\" integer\n);"));

        let mut part = table("events_2026", vec![col("id", "integer")]);
        part.parents = vec![("public".into(), "events".into())];
        part.partbound = Some("FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')".into());
        assert_eq!(
            create_table_sql(&part, true, |_| true, &[]),
            "CREATE TABLE IF NOT EXISTS \"public\".\"events_2026\" PARTITION OF \"public\".\"events\"\n  FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');\n"
        );
    }

    fn ty(oid: i64, name: &str, kind: &str, deps: Vec<i64>) -> PgType {
        PgType {
            oid, schema: "public".into(), name: name.into(), kind: kind.into(), labels: vec![], attrs: vec![], base: None,
            default: None, not_null: false, collation: None, checks: vec![], range_opts: None, deps,
        }
    }

    #[test]
    fn types_come_after_what_they_use() {
        // address uses street and city; a domain over the enum; an unrelated builtin dep.
        let names: Vec<String> = order_types(vec![
            ty(1, "address_type", "c", vec![2, 3, 25]),
            ty(4, "email_type", "d", vec![25]),
            ty(5, "mood_d", "d", vec![6]),
            ty(6, "mood", "e", vec![]),
            ty(3, "street_type", "c", vec![]),
            ty(2, "city_type", "c", vec![]),
        ]).into_iter().map(|t| t.name).collect();
        let pos = |n: &str| names.iter().position(|x| x == n).unwrap();
        assert!(pos("street_type") < pos("address_type") && pos("city_type") < pos("address_type"));
        assert!(pos("mood") < pos("mood_d"));
        assert_eq!(names.len(), 6);
    }

    #[test]
    fn type_ddl_reads_like_the_source() {
        let mut d = ty(1, "email_type", "d", vec![]);
        d.base = Some("text".into());
        d.not_null = true;
        d.checks = vec!["CONSTRAINT email_type_check CHECK ((VALUE ~ '@'::text))".into()];
        assert_eq!(d.create_sql(false), r#"CREATE DOMAIN "public"."email_type" AS text NOT NULL"#);
        assert_eq!(d.checks_sql(), [r#"ALTER DOMAIN "public"."email_type" ADD CONSTRAINT email_type_check CHECK ((VALUE ~ '@'::text))"#]);
        let mut c = ty(2, "name_type", "c", vec![]);
        c.attrs = vec!["first_name character varying".into(), "last_name character varying".into()];
        assert_eq!(c.create_sql(true), "CREATE TYPE \"public\".\"name_type\" AS (\n  first_name character varying,\n  last_name character varying\n)");
        let mut e = ty(3, "mood", "e", vec![]);
        e.labels = vec!["ok".into(), "it's".into()];
        assert_eq!(e.create_sql(true), r#"CREATE TYPE "public"."mood" AS ENUM ('ok', 'it''s')"#);
    }

    #[test]
    fn views_come_after_the_views_they_read() {
        let v = |oid: i64, name: &str, deps: Vec<i64>| PgView {
            oid, schema: "public".into(), name: name.into(), materialized: false, def: "SELECT 1".into(),
            populated: true, reloptions: vec![], deps,
        };
        // a_view reads b_view reads c_view (plus a table, 99, not in the list).
        let names: Vec<String> = order_by_deps(vec![v(1, "a_view", vec![2]), v(2, "b_view", vec![3, 99]), v(3, "c_view", vec![99])], |x| x.oid, |x| &x.deps)
            .into_iter().map(|x| x.name).collect();
        assert_eq!(names, ["c_view", "b_view", "a_view"]);
        // A cycle still lists everything once.
        assert_eq!(order_by_deps(vec![v(1, "x", vec![2]), v(2, "y", vec![1])], |x| x.oid, |x| &x.deps).len(), 2);
        let mut m = v(4, "totals", vec![]);
        m.materialized = true;
        assert_eq!(m.create_sql(true), "CREATE MATERIALIZED VIEW IF NOT EXISTS \"public\".\"totals\" AS\nSELECT 1\nWITH NO DATA;\n");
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
