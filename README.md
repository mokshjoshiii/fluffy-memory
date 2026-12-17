<!-- v5 — Vercel + Neon build. The v4 SQLite document lives in docs/ with superseded notes. -->
# LalaTiers — competitive Minecraft PvP tier-ranking platform

Serverless build for **Vercel + Neon Postgres**. Full-stack: public leaderboard,
player profiles, queue, tester workspace with the complete evaluation pipeline
(score sheet → suggestion engine → deviation rule → approval), admin panel with
RBAC, audit log, API keys, CSV exports — and a zero-boilerplate deploy.

> **Deploying? Start here: [`docs/DEPLOYMENT-VERCEL.md`](docs/DEPLOYMENT-VERCEL.md)** —
> Neon through the Vercel Marketplace, environment variables, safe owner setup,
> and migrating your old SQLite data. ≈15 minutes.

## What this is

- **Frontend**: exactly **three self-contained HTML pages** — `public/index.html`
  (public leaderboard + profiles + queue + docs, hash-routed),
  `public/admin.html` (admin panel, account security, first-run owner setup) and
  `public/tester.html` (tester workspace). Each page carries its own internal
  `<style>` and `<script>` (vanilla JS, design system untouched) — no external
  CSS/JS files, no build step. The strict CSP allow-lists the exact SHA-256 of
  each inline script instead of permitting `unsafe-inline` scripts.
- **Backend**: one serverless function (`api/index.js`) running the same
  request handler stack (`server/`) — security headers, CORS allowlist, rate
  limiting, sessions, CSRF, RBAC, validation, ranking engine, audit log.
- **Database**: Neon Postgres. Schema lives in `server/migrations/001_init.sql`
  and applies automatically on first boot. Sessions, rate limits and the CSRF
  secret all live in the database, so every serverless instance shares state.
- **Local dev**: `npm install && npm start` — runs the identical handler on
  in-process Postgres (`pglite`), no cloud account needed. `SEED_DEV=1 npm run dev`
  for demo data.

## Safety highlights

- Owner setup is **locked by default**: `POST /api/v1/setup` refuses unless the
  `SETUP_TOKEN` environment variable is configured and presented — a fresh
  deployment cannot be claimed by a stranger. Owner enrollment enforces 2FA.
- Audit log is append-only (database triggers block UPDATE/DELETE).
- Escalation guard: staff actions require strictly higher role level than the target.
- Every mutation is permission-checked server-side and validated
  (mass-assignment protection, bounded inputs).
- Login throttling with exponential lockout; per-IP fixed-window rate limits in Postgres.

## Repo layout

```
api/index.js            Vercel function entry (all /api/* requests)
server/                 the application (routing, auth, ranking, RBAC, …)
server/migrations/      Postgres schema + future migrations
public/                 index.html · admin.html · tester.html (self-contained) + icons/
scripts/                create-owner, migrate-data, backup, seed, verify-pages preflight
tests/                  unit + full-stack integration (28 checks, real Postgres)
e2e/                    Playwright spec (local use)
docs/                   deployment guide, API reference, porting notes
vercel.json             rewrites (API + /admin + /tester) and CDN security headers
```

> **Why three pages?** The previous build served a single `index.html` that
> lazy-loaded ten ES modules from `/js/*`; a catch-all rewrite masked any
> missing module as `index.html`, which produced the notorious
> "module script … MIME type text/html" blank page on Vercel. The three pages
> are self-contained (no module graph to break), and the rewrite table no
> longer has a catch-all — a missing asset now fails loudly with a 404.
> Run `node scripts/verify-pages.mjs` after editing any page: it re-checks the
> inline scripts, the CSP hashes and the rewrite table before you deploy.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` / `npm run dev` | local server (pglite or `DATABASE_URL`) |
| `npm test` | 28 unit + integration tests |
| `npm run migrate` | apply migrations to the configured database |
| `npm run migrate-data -- <old.db>` | migrate a v4 SQLite database into Postgres |
| `npm run create-owner -- --username <id>` | server-side owner creation |
| `npm run backup` / `npm run restore <file>` | JSON logical backup / restore |

Requirements: **Node.js ≥ 22.13** locally. On Vercel the Node runtime is
managed for you. Runtime dependency: `pg`. No other packages.
