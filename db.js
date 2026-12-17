/* LalaTiers — database layer for Postgres (Neon on Vercel).
   Replaces the node:sqlite layer with a thin async shim that keeps the same
   get/all/run/tx API so every call site ports 1:1. SQL stays in `?` style and
   is converted to Postgres `$n` placeholders here.

   Drivers (selected automatically, or forced with DB_DRIVER):
     - pg      : node-postgres Pool over TCP — used on Vercel with Neon
                 (DATABASE_URL / POSTGRES_URL env var, pooled connection string)
     - pglite  : in-process Postgres (@electric-sql/pglite) — local dev & tests
                 (no server needed; file under data/)

   Transactions run on a dedicated client tracked with AsyncLocalStorage, so
   nested get/all/run calls inside tx(fn) automatically use the same connection. */
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const als = new AsyncLocalStorage();

/** Active executor: transaction client when inside tx(), else the root pool. */
function exec() {
  return als.getStore()?.exec ?? rootExec();
}

let root = null;          // { kind: 'pg'|'pglite', pool|db, exec(sql,args) }
let rootExec = null;      // () => { query(sql, params) }
let initPromise = null;

/** Initialize (once) and apply migrations + static domain seed. */
export async function open() {
  if (root) return root;
  if (!initPromise) initPromise = init();
  await initPromise;
  return root;
}

/** Promise that resolves once the database is initialized (for the function entry). */
export function ensureDb() { return open(); }

async function init() {
  if (config.dbDriver === 'pglite' || !config.dbUrl) {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = config.dbFile;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const db = new PGlite(dir);
    root = { kind: 'pglite', db };
    rootExec = () => ({
      query: (sql, params) => db.query(sql, params),
      exec: (sql) => db.exec(sql),
    });
  } else {
    const pg = await import('pg');
    // Return int8 (COUNT/SUM) and numeric as JS numbers, not strings.
    pg.default.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));
    pg.default.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
    const needsSsl = !/(localhost|127\.0\.0\.1)/.test(config.dbUrl);
    const pool = new pg.default.Pool({
      connectionString: config.dbUrl,
      max: 4,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      application_name: 'lalatiers',
    });
    root = { kind: 'pg', pool };
    rootExec = () => ({
      query: (sql, params) => pool.query(sql, params),
      exec: (sql) => pool.query(sql),
    });
  }
  await migrate();
  await seedStaticDomain();
  return root;
}

/** Convert `?` placeholders to Postgres `$1…$n`. */
export function pgSql(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

/* ---------- primitive query helpers (async) ---------- */
export async function get(sql, ...args) {
  const res = await exec().query(pgSql(sql), args);
  return res.rows[0] ?? undefined;
}
export async function all(sql, ...args) {
  const res = await exec().query(pgSql(sql), args);
  return res.rows;
}
/** Mutation. Returns { changes } so legacy `.changes` call sites keep working. */
export async function run(sql, ...args) {
  const res = await exec().query(pgSql(sql), args);
  return { changes: res.rowCount ?? res.affectedRows ?? 0, rows: res.rows };
}

/** Transaction helper: runs fn on a dedicated client; rollback on throw.
    Nested tx() calls participate in the surrounding transaction (the SQLite
    build treated nesting as caller responsibility; here we make it safe). */
export async function tx(fn) {
  if (als.getStore()) return fn();
  const kind = root?.kind;
  if (kind === 'pglite') {
    return root.db.transaction(async (txq) => {
      const out = await als.run({ exec: txq }, fn);
      await bumpVersionTx(txq);
      return out;
    });
  }
  const client = await root.pool.connect();
  try {
    await client.query('BEGIN');
    const out = await als.run({ exec: client }, fn);
    await bumpVersionTx(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* already aborted */ }
    throw e;
  } finally {
    client.release();
  }
}

async function bumpVersionTx(execq) {
  await execq.query('UPDATE platform_state SET version = version + 1');
}

/** Data version — bumped on every transaction; used for cache invalidation. */
export async function dataVersion() {
  const row = await get('SELECT version FROM platform_state');
  return row?.version ?? 0;
}

export async function getSetting(key) {
  const row = await get('SELECT value FROM settings WHERE key = ?', key);
  return row ? JSON.parse(row.value) : undefined;
}
export async function setSetting(key, value) {
  await run('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
}

/* ---------- migrations ---------- */
async function migrate() {
  const e = rootExec();
  await e.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)`);
  const done = new Set((await e.query('SELECT id FROM schema_migrations')).rows.map((r) => r.id));
  const dir = path.join(__dirname, 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    try {
      await e.exec(sql); // multi-statement DDL (no parameters) via simple protocol
      await e.query('INSERT INTO schema_migrations (id, applied_at) VALUES ($1, $2)', [f, Date.now()]);
      console.log(`[db] applied migration ${f}`);
    } catch (err) {
      throw new Error(`migration ${f} failed: ${err.message}`);
    }
  }
}

/* ---------- static domain seed (tiers, regions, gamemodes, RBAC, settings) ---------- */
async function seedStaticDomain() {
  const { TIER_META, REGIONS, GM_DEFS, PERMS, ROLE_DEFS_LIST, TST_CORE, DEFAULT_SETTINGS } = await import('./config.js');
  await tx(async () => {
    for (let i = 0; i < TIER_META.length; i++) {
      const t = TIER_META[i];
      await run('INSERT INTO tiers (id,label,points,color,lvl,low,sort_order) VALUES (?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING',
        t.id, t.label, t.points, t.c, t.lvl, t.low, i);
    }
    for (const r of REGIONS) await run('INSERT INTO regions (id,name) VALUES (?,?) ON CONFLICT (id) DO NOTHING', r.id, r.name);
    let order = 0;
    for (const g of GM_DEFS) {
      await run('INSERT INTO gamemodes (id,name,icon,short,description,rules,method,enabled,hidden,sort_order,retest_cooldown_days) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO NOTHING',
        g.id, g.name, g.icon, g.short, g.desc, JSON.stringify(g.rules), g.method, 1, g.hidden ? 1 : 0, order++, null);
      for (const c of g.critExtra || []) {
        await run('INSERT INTO gamemode_criteria (gamemode_id,criterion_id,label,weight) VALUES (?,?,?,?) ON CONFLICT (gamemode_id,criterion_id) DO NOTHING',
          g.id, c.id, c.label, c.weight);
      }
    }
    for (const p of PERMS) await run('INSERT INTO permissions (id,label,category) VALUES (?,?,?) ON CONFLICT (id) DO NOTHING', p.id, p.label, p.cat);
    for (const r of ROLE_DEFS_LIST) {
      await run('INSERT INTO roles (id,name,level,color,is_system) VALUES (?,?,?,?,1) ON CONFLICT (id) DO NOTHING', r.id, r.name, r.level, r.color);
      const perms = (r.id === 'owner' || r.id === 'admin') ? PERMS.map((p) => p.id) : [...TST_CORE, 'create_players', 'edit_own_results'];
      for (const pid of perms) {
        await run('INSERT INTO role_permissions (role_id,permission_id) VALUES (?,?) ON CONFLICT (role_id,permission_id) DO NOTHING', r.id, pid);
      }
    }
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      await run('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT (key) DO NOTHING', k, JSON.stringify(v));
    }
    await run('INSERT INTO platform_state (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING');
    if (!(await get('SELECT 1 FROM seasons LIMIT 1'))) {
      await run('INSERT INTO seasons (id,name,start_at,end_at,is_current) VALUES (?,?,?,?,1)', 's1', 'Season 1', Date.now() - 30 * 864e5, Date.now() + 300 * 864e5);
    }
  });
}

/** Local cache dir that works on serverless (only /tmp is writable there). */
export function cacheDir(sub) {
  const dir = path.join(os.tmpdir(), 'lalatiers-cache', sub || '');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
