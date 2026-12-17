<!-- v4 (SQLite build) document — for the Neon/Vercel build see DEPLOYMENT-VERCEL.md; most content still applies, storage details differ -->

# Database

SQLite (via Node's built-in `node:sqlite`), WAL journal mode, foreign keys ON,
busy timeout 5 s. Schema lives in versioned SQL files under `server/migrations/`,
applied inside a transaction on boot and tracked in `schema_migrations`.

> Porting note: `docs/PORTING-TO-NEXTJS.md` contains the equivalent Prisma
> schema for Postgres/Neon.

## Entity overview

| Table | Purpose | Notable constraints |
|---|---|---|
| `roles`, `permissions`, `role_permissions` | RBAC definitions | seeded immutable system roles (owner/admin/tester) |
| `users` | staff accounts | unique username (case-insensitive), scrypt hash, TOTP secret/flag, status |
| `user_roles` | many-to-many user↔role | PK (user_id, role_id) |
| `user_permission_overrides` | per-user plus/minus perms | PK (user_id, permission_id), granted_by audited |
| `tester_assignments` (+ gamemodes/regions children) | certification scope | unique per user; max tier ceiling, approval flag, concurrency limit |
| `regions`, `tiers`, `gamemodes`, `gamemode_criteria` | domain config | tiers carry the point table (HT1 60 … UNR 0) |
| `seasons` | ladder snapshots | one `is_current` |
| `players` | ranked profiles | unique name (case-insensitive), region FK, verified flag |
| `player_tiers` | current ranking per (player, gamemode) | **UNIQUE (player_id, gamemode_id)**; tier/peak/prev FKs; retired flag |
| `tier_history` | immutable change log per change | indexed by player+time and season |
| `test_requests` | the queue | status CHECK over the 10 statuses; FK player/gamemode/region |
| `test_results` | evaluations | status CHECK; confidential `staff_notes`; reviewer + timestamps |
| `result_scores` | per-criterion score sheet | CHECK 1–10; PK (result_id, criterion_id) |
| `announcements`, `notifications` | content + inbox | audience CHECK; FKs cascade on delete |
| `audit_logs` | append-only staff trail | **BEFORE UPDATE/DELETE triggers abort** — entries cannot be altered |
| `sessions` | server-side sessions | stores SHA-256 of the cookie token; expiry + revocation columns |
| `api_keys` | scoped integration keys | unique token hash (secret itself never stored) |
| `rate_limits`, `login_throttle` | persistent abuse controls | survive restarts |
| `settings` | JSON configuration (branding, scoring, queue, security, flags) | validated before write at the API layer |
| `achievements` | materialized from history | maintained transactionally on every publish/retire |
| `password_resets`, `player_link_codes` | one-time tokens | expiry + used flags |

Key indexes: `player_tiers(gamemode_id, retired, tier_id)` for board queries,
`tier_history(player_id, changed_at DESC)`, `test_results(status, submitted_at)`,
`audit_logs(at DESC)`, `sessions(user_id, expires_at)`.

## Transactions

Every mutation that touches rankings runs inside `BEGIN IMMEDIATE … COMMIT`
via `server/db.js#tx()`, with automatic rollback on any error — the direct
replacement for the original app's JSON-snapshot rollback. Publishing a result
updates `player_tiers`, `tier_history`, `players`, `test_results`,
`test_requests`, `rank_movement` and `achievements` **atomically**; a failure
mid-way leaves no partial state. `rank_movement` stores the delta between the
player's board position before and after the change (computed with the same
ordering as the leaderboard query).

## Migration process

1. Add `server/migrations/NNN_description.sql` (use `CREATE TABLE IF NOT
   EXISTS` / idempotent statements for SQLite).
2. Restart the server (or `npm run migrate`) — new files apply in order, each
   in its own transaction.
3. Migrations are recorded in `schema_migrations` and never re-applied.

For data-shape changes across environments: take a backup first (below), apply
migrations, run `npm test` against a copy of the production database.

## Backup & recovery runbook

```bash
# online backup — safe while the server runs (node:sqlite backup API)
npm run backup                       # → data/backups/lalatiers-<timestamp>.db
npm run backup /backups/nightly.db   # custom destination

# verified restore — STOP THE SERVER FIRST
npm stop                             # or: kill the node process
npm run restore /backups/nightly.db  # copies + verifies schema (33 tables)
npm start
```

- The backup is a single self-contained file; WAL/SHM side files are not
  needed for the copy.
- Schedule nightly `npm run backup` (cron/systemd timer) and sync
  `data/backups/` off-machine (rsync/S3 — see DEPLOYMENT.md).
- Retention suggestion: keep 30 daily + 12 monthly copies.
- Recovery drill: restore a backup into a scratch directory, boot the server
  against it with `DB_PATH` pointed there, and verify `/api/v1/meta` returns
  the expected data version before touching production.

## Data lifecycle

- **Production starts empty.** Demo/seed data only loads when `SEED_DEV=1` is
  explicitly set and `NODE_ENV` is not `production` — the seed function
  refuses to run in production and skips if players already exist.
- **Legacy migration** never auto-runs: `npm run import-legacy <file>` shows a
  diff-style summary and requires typing `YES`. It imports player identities
  only, never rankings or accounts (the legacy app had no real credentials).
- Player deletion cascades (`ON DELETE CASCADE`) through tiers, history,
  results, requests and movement so no orphans remain; the audit trail records
  the deletion itself.
