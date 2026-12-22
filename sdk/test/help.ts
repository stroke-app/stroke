import { createStudio, type StudioOptions } from '../src/index.ts'

export const PG = process.env.TEST_PG ?? 'postgres://postgres:pw@127.0.0.1:55432/app'
export const MYSQL = process.env.TEST_MYSQL ?? 'mysql://root:pw@127.0.0.1:53306/app?allowPublicKeyRetrieval=true'
export const MARIA = process.env.TEST_MARIA ?? 'mariadb://root:pw@127.0.0.1:53307/app'

/** Calls a studio the way its page does. */
export function client(options: StudioOptions, headers: Record<string, string> = {}, context?: unknown) {
  const studio = createStudio(options)
  const raw = (name: string, body: unknown = {}, more: Record<string, string> = {}) =>
    studio.fetch(new Request(`http://localhost:3000/studio/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers, ...more }, body: JSON.stringify(body) }), context)
  const call = async (name: string, body: unknown = {}): Promise<any> => {
    const r = await raw(name, body)
    const data = (await r.json()) as any
    if (!r.ok) throw Object.assign(new Error(data.error), { status: r.status, data })
    return data
  }
  return { studio, raw, call }
}

export const pgSeed = [
  `drop schema if exists other cascade`, `drop schema if exists public cascade`, `create schema public`, `create schema other`,
  `create type mood as enum ('ok', 'it''s bad')`,
  `create table users (id serial primary key, email varchar(20) unique not null, mood mood default 'ok', big bigint, price numeric(12,4), at timestamptz, tags text[], meta jsonb, raw json, pic bytea, active boolean not null default true, up text generated always as (upper(email)) stored, note text)`,
  `insert into users (email, big, price, at, tags, meta, raw, pic, note) values ('a@x.io', 9007199254740993, 1.1000, '2024-01-02 03:04:05.123456+00', '{a,"b c"}', '{"k": 1}', '{"z":1, "a":2}', '\\xdeadbeef', repeat('x', 5000)), ('b%_!@x.io', 5, null, null, null, null, null, null, null)`,
  `insert into users (email) select 'u' || g || '@x.io' from generate_series(1, 300) g`,
  `create table "Odd ""Name" ("a b" int, "c""d" text, v text, primary key ("a b", "c""d"))`,
  `insert into "Odd ""Name" values (1, 'x', 'one'), (1, 'y', 'two'), (2, 'x', 'three')`,
  `create table orders (id int primary key, user_id int references users (id), total numeric)`,
  `insert into orders values (1, 1, 10), (2, 1, 20)`,
  `create table other.secrets (id int primary key, v text)`, `insert into other.secrets values (1, 'hidden')`,
  `create table nokey (v int)`, `insert into nokey values (1), (1)`,
  `create view v_users as select id, email from users`,
  `create index users_low on users (lower(email))`,
  `analyze`,
]

export const mySeed = [
  'set foreign_key_checks = 0', 'drop table if exists orders, users, nokey, `odd ``name`', 'drop view if exists v_users', 'set foreign_key_checks = 1',
  "create table users (id int auto_increment primary key, email varchar(20) unique not null, mood enum('ok', 'it''s bad') default 'ok', big bigint, price decimal(12,4), at datetime(6), meta json, pic varbinary(20), active tinyint(1) not null default 1, up varchar(40) generated always as (upper(email)) stored, note text)",
  `insert into users (email, big, price, at, meta, pic, note) values ('a@x.io', 9007199254740993, 1.1000, '2024-01-02 03:04:05.123456', '{"k": 1}', x'deadbeef', repeat('x', 5000)), ('b%_!@x.io', 5, null, null, null, null, null)`,
  `insert into users (email) with recursive g(n) as (select 1 union all select n + 1 from g where n < 300) select concat('u', n, '@x.io') from g`,
  'create table `odd ``name` (`a b` int, `c``d` varchar(5), v text, primary key (`a b`, `c``d`))',
  "insert into `odd ``name` values (1, 'x', 'one'), (1, 'y', 'two'), (2, 'x', 'three')",
  'create table orders (id int primary key, user_id int, total decimal(10,2), foreign key (user_id) references users (id))',
  'insert into orders values (1, 1, 10), (2, 1, 20)',
  'create table nokey (v int)', 'insert into nokey values (1), (1)',
  'create view v_users as select id, email from users',
  'analyze table users',
]

export const liteSeed = [
  `create table users (id integer primary key, email text unique not null, mood text default 'ok', big bigint, price numeric, at text, meta json, pic blob, active boolean not null default 1, up text generated always as (upper(email)) stored, note text)`,
  `insert into users (email, big, price, at, meta, pic, note) values ('a@x.io', 9007199254740993, 1.5, '2024-01-02 03:04:05.123456', '{"k": 1}', x'deadbeef', replace(hex(zeroblob(2500)), '0', 'x')), ('b%_!@x.io', 5, null, null, null, null, null)`,
  `insert into users (email) with recursive g(n) as (select 1 union all select n + 1 from g where n < 300) select 'u' || n || '@x.io' from g`,
  `create table "Odd ""Name" ("a b" int, "c""d" text, v text, primary key ("a b", "c""d")) without rowid`,
  `insert into "Odd ""Name" values (1, 'x', 'one'), (1, 'y', 'two'), (2, 'x', 'three')`,
  `create table orders (id int primary key, user_id int references users, total numeric)`,
  `insert into orders values (1, 1, 10), (2, 1, 20)`,
  `create table nokey (v int)`, `insert into nokey values (1), (1)`,
  `create view v_users as select id, email from users`,
]

/** A fresh database for one suite, so they can all run at once. */
export async function fresh(uri: string, name: string): Promise<string> {
  const u = new URL(uri.replace('mariadb:', 'mysql:'))
  if (u.protocol === 'mysql:') {
    const c = await (await import('mysql2/promise')).default.createConnection(u.href)
    await c.query(`drop database if exists ${name}`)
    await c.query(`create database ${name}`)
    await c.end()
  } else {
    const c = new (await import('pg')).default.Client(u.href)
    await c.connect()
    await c.query(`drop database if exists ${name} with (force)`)
    await c.query(`create database ${name}`)
    await c.end()
  }
  u.pathname = `/${name}`
  return u.href
}
