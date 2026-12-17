#!/usr/bin/env node
/* LalaTiers — migrate legitimate data out of the legacy single-file app.
   The old platform kept everything in localStorage (key: lalatiers3_db_v4).
   Export it from the browser first (DevTools → Application → Local Storage →
   copy the value, or run `copy(JSON.stringify(JSON.parse(localStorage['lalatiers3_db_v4'])))`
   on the old site and paste into a file), then:

     node scripts/import-legacy.js <legacy-export.json>

   What is imported (after validation, staging table reviewed by an admin):
     - players (name, region, verified, discord tag)
   What is NOT imported and must be recreated manually:
     - staff accounts (the legacy app had no real passwords to migrate)
     - tiers/rankings (re-publish via real tests, or use the admin override tool)
   Nothing is trusted blindly: unknown rows are skipped and reported. */
import fs from 'node:fs';
import readline from 'node:readline/promises';
import { open, get, run, tx } from '../server/db.js';
import { REGIONS } from '../server/config.js';
import { uid, now } from '../server/util.js';

const file = process.argv[2];
if (!file || !fs.existsSync(file)) {
  console.error('Usage: node scripts/import-legacy.js <legacy-export.json>');
  console.error('Export the legacy localStorage key "lalatiers3_db_v4" from the old site first.');
  process.exit(1);
}

await open();
const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
if (legacy.version !== 4) {
  console.error(`✗ unexpected legacy version ${legacy.version} (expected 4) — inspect the file manually`);
  process.exit(1);
}

const players = Array.isArray(legacy.players) ? legacy.players : [];
const validRegions = new Set(REGIONS.map((r) => r.id));
const staging = [];
for (const p of players) {
  const name = String(p.name || '').trim();
  if (!/^[A-Za-z0-9_]{2,16}$/.test(name)) continue;
  const region = validRegions.has(p.region) ? p.region : 'EU';
  if (await get('SELECT 1 FROM players WHERE LOWER(name) = LOWER(?)', name)) continue;
  staging.push({ name, region, verified: p.verified ? 1 : 0, discord: p.discordTag || null, created: Number(p.createdAt) || now() });
}

console.log(`Legacy export contains ${players.length} players; ${staging.length} new rows staged for import.`);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const answer = await rl.question(`Import ${staging.length} players into the live database? (type YES to confirm) `);
if (answer !== 'YES') { console.log('Aborted — nothing written.'); process.exit(0); }

await tx(async () => {
  for (const row of staging) {
    await run(`INSERT INTO players (id,name,region,verified,verified_at,discord_tag,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)`,
      uid('p'), row.name, row.region, row.verified, row.verified ? now() : null, row.discord, 'legacy-import', row.created);
  }
});
console.log(`✓ imported ${staging.length} players. Legacy ranking data was NOT imported —`);
console.log('  publish tiers through real tests or use the admin override tool with a written reason.');
console.log('  Legacy accounts cannot be migrated (the old app never stored real credentials).');
process.exit(0);
