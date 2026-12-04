'use strict';

const path = require('path');

const IS_PROD = !!process.env.VERCEL || process.env.NODE_ENV === 'production';

// Neon-integrasjonen i Vercel setter DATABASE_URL (og POSTGRES_URL). Hvis integrasjonen ble koblet til med et
// prefiks (f.eks. STORAGE_DATABASE_URL), finner vi den også. Uten noen av disse brukes innebygd Postgres lokalt.
function findDatabaseUrl() {
  const env = process.env;
  if (env.DATABASE_URL) return { name: 'DATABASE_URL', url: env.DATABASE_URL };
  if (env.POSTGRES_URL) return { name: 'POSTGRES_URL', url: env.POSTGRES_URL };
  const key = Object.keys(env)
    .filter((k) => /_(DATABASE_URL|POSTGRES_URL)$/.test(k) && env[k])
    .sort((a, b) => Number(/POSTGRES/.test(a)) - Number(/POSTGRES/.test(b)) || a.localeCompare(b))[0];
  return key ? { name: key, url: env[key] } : null;
}
const DB_SOURCE = findDatabaseUrl();
const DATABASE_URL = DB_SOURCE && DB_SOURCE.url;

const SCHEMA = [
  `create table if not exists sessions (
    code text primary key,
    created_at timestamptz not null default now(),
    topic text not null default '',
    rounds int not null,
    round_seconds int not null default 0,
    show_authors boolean not null default false,
    status text not null default 'lobby',
    round int not null default 0,
    ends_at timestamptz,
    locked_at timestamptz,
    version int not null default 1
  )`,
  `create table if not exists students (
    id text primary key,
    session_code text not null references sessions(code) on delete cascade,
    name text not null,
    name_key text not null,
    token text not null,
    is_bot boolean not null default false,
    joined_at timestamptz not null default now(),
    unique (session_code, name_key)
  )`,
  `create table if not exists texts (
    id text primary key,
    session_code text not null references sessions(code) on delete cascade,
    owner_id text not null references students(id) on delete cascade,
    n int not null,
    unique (session_code, n)
  )`,
  `create table if not exists parts (
    text_id text not null references texts(id) on delete cascade,
    session_code text not null references sessions(code) on delete cascade,
    round int not null,
    author_id text not null references students(id) on delete cascade,
    content text not null default '',
    submitted boolean not null default false,
    hidden boolean not null default false,
    updated_at timestamptz not null default now(),
    primary key (text_id, round),
    unique (session_code, round, author_id)
  )`,
  `create table if not exists rate_limits (
    key text primary key,
    window_start bigint not null,
    count int not null
  )`,
];

// Endringer for databaser som ble opprettet med en eldre versjon. Må være trygge å kjøre flere ganger.
const MIGRATIONS = [
  `alter table students add column if not exists allow_rejoin boolean not null default false`,
];

let dbPromise;

function getDb() {
  if (!dbPromise) {
    dbPromise = init().catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

function rowsOf(r) {
  const rows = r.rows;
  rows.rowCount = r.rowCount != null ? r.rowCount : r.affectedRows || 0;
  return rows;
}

async function initPg() {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX) || 5,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
  });
  pool.on('error', (e) => console.error('Postgres-feil:', e.message));
  try {
    const { attachDatabasePool } = require('@vercel/functions');
    if (typeof attachDatabasePool === 'function') attachDatabasePool(pool);
  } catch (e) {
    // Ikke på Vercel, eller eldre versjon av pakken
  }
  return {
    kind: 'postgres',
    query: async (text, params) => rowsOf(await pool.query(text, params)),
    tx: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('begin');
        const out = await fn(async (text, params) => rowsOf(await client.query(text, params)));
        await client.query('commit');
        return out;
      } catch (e) {
        try {
          await client.query('rollback');
        } catch (e2) {
          // ignorer
        }
        throw e;
      } finally {
        client.release();
      }
    },
  };
}

async function initPglite() {
  // Lastes dynamisk slik at pakken ikke bygges inn i produksjonsfunksjonen
  const modName = '@electric-sql/pglite';
  const { PGlite } = await import(modName);
  const dir = process.env.PGLITE_DIR || path.join(__dirname, '..', 'data', 'pglite');
  const pg = new PGlite(dir);
  await pg.waitReady;
  return {
    kind: 'pglite',
    query: async (text, params) => rowsOf(await pg.query(text, params)),
    tx: (fn) =>
      pg.transaction((t) => fn(async (text, params) => rowsOf(await t.query(text, params)))),
  };
}

async function ensureSchema(db) {
  const r = await db.query(
    `select to_regclass('public.parts')::text as t,
       exists (select 1 from information_schema.columns
               where table_name = 'students' and column_name = 'allow_rejoin') as c`
  );
  if (r[0] && r[0].t && r[0].c) return;
  await db.tx(async (q) => {
    await q('select pg_advisory_xact_lock(727274)');
    for (const stmt of SCHEMA) await q(stmt);
    for (const stmt of MIGRATIONS) await q(stmt);
  });
}

async function init() {
  if (!DATABASE_URL && IS_PROD) {
    // Den innebygde databasen finnes ikke på Vercel. Uten denne sjekken feiler alt med en uforståelig 500-feil.
    const e = new Error(
      'Ingen database er satt opp. Koble Neon til prosjektet i Vercel (Storage) for dette miljøet, slik at DATABASE_URL blir satt.'
    );
    e.status = 503;
    e.code = 'dbNotConfigured';
    throw e;
  }
  const db = DATABASE_URL ? await initPg() : await initPglite();
  await ensureSchema(db);
  return db;
}

function dbConfig() {
  return { kind: DATABASE_URL ? 'postgres' : IS_PROD ? 'missing' : 'pglite', envVar: DB_SOURCE ? DB_SOURCE.name : null };
}

module.exports = { getDb, dbConfig };
