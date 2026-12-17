#!/usr/bin/env node
/* LalaTiers — JSON backup / restore for the Postgres (Neon) database.
   Replaces the SQLite online-backup file copy: tables are exported to a single
   JSON document (stable across drivers) or restored from it.

   Usage:
     node scripts/backup.js backup <destination-file.json>   # default ./data/backups/<ts>.json
     node scripts/backup.js restore <source-file.json>       # wipes data tables, then reinserts
                                                                (audit_logs trigger is temporarily
                                                                 disabled during restore)
   Run from a machine with DATABASE_URL set (your laptop, or `vercel env pull`). */
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../server/config.js';
import { open, all, run, tx } from '../server/db.js';

const [, , action, file] = process.argv;

/* parent tables before children; audit_logs handled specially (append-only) */
const TABLES = [
  'settings', 'tiers', 'regions', 'roles', 'permissions', 'role_permissions',
  'gamemodes', 'gamemode_criteria', 'seasons', 'platform_state',
  'users', 'user_roles', 'user_permission_overrides', 'players', 'player_tiers',
  'tier_history', 'test_requests', 'test_results', 'result_scores',
  'announcements', 'notifications', 'sessions', 'api_keys', 'achievements',
  'tester_assignments', 'tester_assignments_gamemodes', 'tester_assignments_regions',
  'player_link_codes', 'password_resets', 'rank_movement', 'audit_logs',
];
const DELETE_ORDER = [...TABLES].reverse(); // children first

if (action === 'backup') {
  await open();
  const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const dest = file || path.join(config.ROOT, 'data', 'backups', `lalatiers-${ts}.json`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const dump = { format: 'lalatiers-pg-dump-v1', exportedAt: new Date().toISOString(), tables: {} };
  for (const t of TABLES) {
    dump.tables[t] = await all(`SELECT * FROM ${t}`);
  }
  fs.writeFileSync(dest, JSON.stringify(dump));
  const size = fs.statSync(dest).size;
  const counts = Object.fromEntries(Object.entries(dump.tables).filter(([, rows]) => rows.length).map(([k, v]) => [k, v.length]));
  console.log(`✓ backup written: ${dest} (${(size / 1024).toFixed(1)} KiB)`);
  console.log('  tables:', JSON.stringify(counts));
  console.log('  Tip: keep copies off-machine (S3/rclone). This is a full logical export.');
  process.exit(0);
}

if (action === 'restore') {
  if (!file) { console.error('Usage: node scripts/backup.js restore <backup-file.json>'); process.exit(1); }
  if (!fs.existsSync(file)) { console.error(`✗ backup not found: ${file}`); process.exit(1); }
  await open();
  const dump = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (dump.format !== 'lalatiers-pg-dump-v1') {
    console.error(`✗ unexpected backup format "${dump.format}" — expected lalatiers-pg-dump-v1`);
    process.exit(1);
  }
  await tx(async () => {
    await run('ALTER TABLE audit_logs DISABLE TRIGGER audit_no_update');
    await run('ALTER TABLE audit_logs DISABLE TRIGGER audit_no_delete');
    try {
      for (const t of DELETE_ORDER) {
        if (t === 'platform_state') continue; // keep the live version counter
        await run(`DELETE FROM ${t}`);
      }
      for (const t of TABLES) {
        if (t === 'platform_state') continue; // live version counter, never restored
        const rows = dump.tables[t] || [];
        for (const row of rows) {
          const cols = Object.keys(row);
          const ph = cols.map(() => '?').join(',');
          await run(`INSERT INTO ${t} (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${ph})`, ...cols.map((c) => row[c]));
        }
        console.log(`  restored ${t}: ${rows.length} rows`);
      }
    } finally {
      await run('ALTER TABLE audit_logs ENABLE TRIGGER audit_no_update');
      await run('ALTER TABLE audit_logs ENABLE TRIGGER audit_no_delete');
    }
  });
  console.log(`✓ restored ${file}. Sessions from the backup are valid again (they live in the DB).`);
  process.exit(0);
}

console.error('Usage: node scripts/backup.js backup|restore [file]');
process.exit(1);
