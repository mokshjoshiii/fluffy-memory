#!/usr/bin/env node
/* LalaTiers — one-time data migration: SQLite file → Neon Postgres.
   Reads the old node:sqlite database (data/lalatiers.db from the v4 build)
   and copies every table into the Postgres database pointed at by DATABASE_URL.

     DATABASE_URL="postgres://…" node scripts/migrate-sqlite.js ./data/lalatiers.db

   What is migrated: all platform data (players, tiers, results, queue, users,
   sessions, audit logs, settings, API keys, …). Static domain rows (tiers,
   regions, gamemodes, roles, settings defaults) are UPSERTED so admin
   customizations survive. Ephemeral tables (rate limits, login throttle,
   schema_migrations) are skipped.
   The Postgres tables must be EMPTY (fresh deployment) unless --force. */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { open, run, get, tx } from '../server/db.js';
import { config } from '../server/config.js';

const file = process.argv[2];
const force = process.argv.includes('--force');
if (!file || !fs.existsSync(file)) {
  console.error('Usage: DATABASE_URL="postgres://…" node scripts/migrate-sqlite.js <lalatiers.db> [--force]');
  process.exit(1);
}
if (!config.dbUrl && config.dbDriver !== 'pglite') {
  console.error('✗ No target database. Set DATABASE_URL (Neon), or DB_DRIVER=pglite for a local dry run.');
  process.exit(1);
}

const sqlite = new DatabaseSync(file, { readOnly: true });
const tables = sqlite
  .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'rate_limits' AND name NOT LIKE 'login_throttle' AND name != 'schema_migrations'")
  .all().map((r) => r.name);

/* parents before children (Postgres enforces FKs) */
const ORDER = [
  'platform_state', 'tiers', 'regions', 'roles', 'permissions', 'role_permissions',
  'gamemodes', 'gamemode_criteria', 'settings', 'seasons',
  'users', 'user_roles', 'user_permission_overrides', 'players', 'tester_assignments',
  'tester_assignments_gamemodes', 'tester_assignments_regions',
  'player_tiers', 'tier_history', 'test_requests', 'test_results', 'result_scores',
  'announcements', 'notifications', 'sessions', 'api_keys', 'achievements',
  'player_link_codes', 'password_resets', 'rank_movement', 'audit_logs',
];
const upsertTargets = new Set(['tiers', 'regions', 'roles', 'permissions', 'role_permissions', 'gamemodes', 'gamemode_criteria', 'settings']);
const skipped = tables.filter((t) => !ORDER.includes(t));

await open();

/* safety: refuse to overwrite a populated deployment */
const existingUsers = (await get('SELECT COUNT(*)::int c FROM users')).c;
const existingPlayers = (await get('SELECT COUNT(*)::int c FROM players')).c;
if (!force && (existingUsers > 0 || existingPlayers > 0)) {
  console.error(`✗ target database is not empty (users: ${existingUsers}, players: ${existingPlayers}).`);
  console.error('  Run against a fresh Neon database, or pass --force to merge anyway (PK conflicts are skipped).');
  process.exit(1);
}

console.log(`Reading ${file} …`);
const counts = {};
await tx(async () => {
  for (const t of ORDER) {
    if (!tables.includes(t)) continue;
    const info = sqlite.prepare(`PRAGMA table_info(${t})`).all();
    const cols = info.map((c) => c.name);
    const pkCols = info.filter((c) => c.pk).map((c) => c.name);
    const rows = sqlite.prepare(`SELECT * FROM ${t}`).all();
    let inserted = 0;
    for (const row of rows) {
      const vals = cols.map((c) => row[c]);
      const ph = cols.map(() => '?').join(',');
      const colList = cols.map((c) => `"${c}"`).join(',');
      let sql;
      if (upsertTargets.has(t) && pkCols.length) {
        // Postgres requires an inferred conflict target for DO UPDATE
        const target = pkCols.map((c) => `"${c}"`).join(',');
        const updates = cols.filter((c) => !pkCols.includes(c)).map((c) => `"${c}" = excluded."${c}"`).join(', ');
        sql = `INSERT INTO ${t} (${colList}) VALUES (${ph}) ON CONFLICT (${target}) DO ${updates ? `UPDATE SET ${updates}` : 'NOTHING'}`;
      } else {
        sql = `INSERT INTO ${t} (${colList}) VALUES (${ph}) ON CONFLICT DO NOTHING`;
      }
      const res = await run(sql, ...vals);
      inserted += res.changes;
    }
    counts[t] = `${inserted}/${rows.length}`;
  }
});

console.log('✓ migration complete (rows inserted / read):');
for (const [t, c] of Object.entries(counts)) console.log(`   ${t}: ${c}`);
if (skipped.length) console.log(`   (skipped, not in schema): ${skipped.join(', ')}`);
console.log('\nNext: start the platform on Vercel (or locally) and sign in as the migrated owner —');
console.log('passwords, 2FA secrets and sessions carried over unchanged.');
process.exit(0);
