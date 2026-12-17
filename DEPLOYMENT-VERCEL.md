# Deploying LalaTiers on Vercel + Neon — step by step

This build runs the platform as **Vercel serverless functions** (Node runtime)
with **Neon Postgres** as the database. The UI, admin panel, tester panel,
auth (2FA), ranking engine and API are unchanged; SQLite was replaced cleanly
by Postgres. Follow the steps in order — total time ≈ 15 minutes.

---

## 0. What you need

- A Vercel account (the one you deployed the frontend with works)
- A GitHub/GitLab/Bitbucket repo (Vercel deploys from Git; the CLI path in
  step 2b needs none)
- Node.js ≥ 22.13 on your machine for the CLI/scripts

---

## 1. Push this project to a Git repository

```bash
cd lalatiers-vercel
git init && git add -A && git commit -m "LalaTiers v5 — Vercel + Neon"
# create an empty private repo on github.com, then:
git remote add origin https://github.com/<you>/lalatiers.git
git push -u origin main
```

`.gitignore` already excludes `node_modules/`, `.env`, `data/` and `.vercel/`.

## 2a. Import into Vercel (dashboard path)

1. Vercel dashboard → **Add New… → Project** → pick the repo → **Import**.
2. Framework Preset: **Other** — the committed `vercel.json` pins everything
   (exact settings in the table below; leave all dashboard overrides OFF so
   vercel.json wins).
3. Do **not** deploy yet — first connect the database (step 3), then set the
   environment variables (step 4), then deploy.

### Exact build settings (all handled by `vercel.json` — overrides OFF)

| Setting | Value |
| --- | --- |
| Framework Preset | **Other** |
| Build Command | **empty** (no build step — the three pages are pre-built) |
| Output Directory | `public` (pinned by `outputDirectory` in vercel.json) |
| Install Command | default (`npm install` — installs `pg` for the function) |
| Root Directory | *(empty — repo root)* |

## 2b. CLI path (no Git needed)

```bash
npm i -g vercel
vercel login
cd lalatiers-vercel
vercel            # link + deploy (answer the prompts; framework: Other)
```

## 3. Connect Neon through Vercel

**Option A — Neon Marketplace integration (recommended, fully managed):**

1. In your Vercel project: **Storage tab → Create Database → Neon**
   (the Neon integration on the Vercel Marketplace).
2. Choose **Create new** database, pick a region close to your users
   (Vercel functions default to `iad1` — Washington, D.C.; matching regions
   keeps latency at ~1 ms per query).
3. Accept the permissions. Vercel now injects `DATABASE_URL`
   (and `POSTGRES_URL`) into the project automatically and provisions the
   Neon database. **Use the POOLED connection** — the integration sets it by
   default and the host contains `-pooler`. Serverless functions open many
   short-lived connections; the pooler is what makes that safe.

**Option B — bring your own Neon project:**

1. Sign up at neon.tech → **Create project** (same region advice).
2. On the Neon dashboard, open the connection panel and copy the
   **Pooled connection** string (`postgresql://…-pooler…/neondb?sslmode=require`).
3. In Vercel: **Settings → Environment Variables** → add
   `DATABASE_URL` = that string (all environments).

Either way, the app reads `DATABASE_URL` (falls back to `POSTGRES_URL`) and
needs **no other database configuration** — schema migrations run
automatically on first boot.

## 4. Set the environment variables

Vercel → **Settings → Environment Variables**. Required and recommended:

| Variable | Required | Value |
| --- | --- | --- |
| `DATABASE_URL` | **yes** | Neon pooled URL (auto if you used the Marketplace integration) |
| `SETUP_TOKEN` | **yes** | Random secret that unlocks first-run owner creation — see step 6. Generate: `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"` |
| `NODE_ENV` | yes | `production` |
| `ALLOWED_ORIGINS` | optional | Comma-separated origins allowed to call the API cross-origin, e.g. `https://widget.example.com`. Leave empty when the site is the only client. The app's own origin is always allowed. |
| `PUBLIC_BASE_URL` | optional | `https://your-app.vercel.app` (shown in the OpenAPI spec; derived from the request host when unset) |
| `QUIET_ERRORS` | recommended | `1` (hides internal error details from API responses) |
| `COOKIE_SECURE` | optional | Defaults to on in production; only override for exotic setups |
| `SESSION_TTL_HOURS` / `SESSION_IDLE_MINUTES` | optional | Session lifetimes (defaults 24h / 120min) |
| `API_RATE_LIMIT` / `API_RATE_WINDOW` | optional | Global per-IP limit (defaults 120 / 60s) |
| `SCRYPT_N` | optional | Password hashing cost (default 16384; raise to 32768 if CPU allows) |

Then **redeploy** (Deployments → ⋯ → Redeploy) so the new variables take
effect.

## 5. Verify the deployment

```bash
BASE=https://your-app.vercel.app
curl -s $BASE/api/v1/meta | head -c 120          # {"ok":true,"data":{"platform":…
curl -s $BASE/api/v1/setup/status               # {"ok":true,"data":{"needed":true,"locked":false}}
curl -s $BASE/            | grep -o '<title>[^<]*'   # public leaderboard page
curl -s $BASE/admin       | grep -o '<title>[^<]*'   # LalaTiers — Admin Panel
curl -s $BASE/tester      | grep -o '<title>[^<]*'   # LalaTiers — Tester Workspace
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' $BASE/api/v1/meta   # 200 application/json
```

Open the site — the UI renders, `/api/v1/meta` returns data, and the setup
wizard appears on **/admin** (because no owner exists yet). Two quick sanity
checks that used to bite this project:

- `/admin` and `/tester` must return their pages **directly** (they are
  explicit rewrites, not catch-alls — a wrong deploy can never serve
  `index.html` for a missing asset again; missing paths return a real 404).
- `/api/…` must always answer `application/json`, never HTML.

## 6. Create the owner — safely (cannot be claimed publicly)

Owner creation is **locked behind `SETUP_TOKEN`**:

- With no `SETUP_TOKEN` configured, `POST /api/v1/setup` is refused with 403 —
  a stranger who finds the fresh deployment **cannot claim the platform**.
- With the token set, only requests carrying it (`X-Setup-Token` header, or
  the wizard's "Setup token" field) can create the owner.
- The wizard enforces mandatory 2FA: it shows the TOTP secret, you scan it
  with your authenticator app, and the platform only becomes usable after a
  correct 6-digit code. The token itself is never stored client-side.

Steps:

1. Generate a token (see the table above) and set it as `SETUP_TOKEN`, then
   redeploy.
2. Open `https://your-app.vercel.app/#/setup`, fill in the **setup token**,
   owner ID, display name, password → **Create owner & continue**.
3. Scan the shown secret with Aegis/1Password/Google Authenticator, enter the
   6-digit code → **Verify & finish setup**. You are signed in and land in the
   admin panel.
4. Rotate the token afterwards (set a new `SETUP_TOKEN` value, redeploy) —
   setup is closed forever once an owner exists; the token only matters for
   fresh deployments.

Alternative (server-side, no web exposure): from your machine with
`DATABASE_URL` exported — `npm install && node scripts/create-owner.js --username lala --display "Lala"`.

## 7. Migrate your existing data (optional)

If your old build accumulated real data in `data/lalatiers.db` (SQLite),
migrate it into Neon:

```bash
# on your machine
vercel env pull .env.vercel          # or copy DATABASE_URL from Neon/Vercel
export DATABASE_URL=$(grep DATABASE_URL .env.vercel | cut -d= -f2-)
npm install
node scripts/migrate-data ./path/to/lalatiers.db
```

- Copies **all** platform data: players, tiers, tier history, results, queue,
  staff accounts (passwords + 2FA secrets), sessions, settings, API keys,
  audit log.
- Admin-customized static domain rows (tiers, gamemodes, regions, roles,
  settings) are **upserted**, so your edits survive.
- The target must be an **empty** database (fresh Neon project) unless you
  pass `--force`.
- Verify after migration: leaderboard, a profile page, then sign in with your
  old owner credentials (they were re-hashed for Postgres unchanged — scrypt
  hashes are portable).

No old data? Skip this — a fresh database self-seeds its static domain and
you create the owner in step 6.

## 8. CORS

- Same-origin (the normal case) needs no configuration.
- Extra origins (widgets, external tools): set `ALLOWED_ORIGINS`.
  Preflights (`OPTIONS`) are answered with
  `Access-Control-Allow-Methods: GET, POST, PATCH, DELETE, OPTIONS` and
  `Access-Control-Allow-Headers: Content-Type, Authorization, X-CSRF-Token, X-Setup-Token`.
- Cross-origin **mutating** requests additionally need the session CSRF token
  or an API key, exactly like same-origin ones.
- `*` is supported (public read everywhere) but discouraged.

## 9. Backups

```bash
export DATABASE_URL=…        # from Neon/Vercel
npm run backup               # → data/backups/<ts>.json (full logical export)
npm run restore <file>       # wipes data tables, then reinserts (audit trigger temporarily disabled)
```

Keep copies off-machine (S3/rclone). Neon also offers point-in-time restore
on paid plans — enable it in the Neon console if you want a second net.

## 10. Operations notes

- **Cold starts**: the first request after idling pays ~1–3 s (function boot +
  Neon connect). Subsequent requests are warm and fast.
- **Connection safety**: the app caps its pool at 4 per instance; always use
  the pooled Neon endpoint (the Marketplace integration does this by default).
- **Migrations**: applied automatically on boot from `server/migrations/*.sql`
  and tracked in `schema_migrations`. Adding a new migration file is enough.
- **Local development**: `npm install && npm start` runs the same handler on
  in-process Postgres (`pglite`, stored under `data/`) — no Neon needed. Add
  `DATABASE_URL=…` to `.env` to develop against Neon itself. `SEED_DEV=1 npm run dev`
  fills demo data.
- **Tests**: `npm test` — 28 checks (unit + full-stack integration on real
  Postgres), including the setup-lock, CSRF, RBAC, throttling and atomicity
  suites.
- **Logs**: Vercel → Deployments → Functions / the Observability tab.

## 11. What changed vs the SQLite build

| Area | v4 (SQLite) | v5 (this build) |
| --- | --- | --- |
| Database | `node:sqlite` file at `data/lalatiers.db` | Neon Postgres (`pg` driver, pooled) |
| Hosting | long-running Node server | Vercel serverless function (`api/index.js`) |
| Static files | served by the Node server | served by Vercel's CDN from `public/` |
| Owner setup | open to first visitor | gated behind `SETUP_TOKEN` (locked without it) |
| Rate limiting | SQLite table | Postgres table, shared by all instances (one atomic upsert) |
| CSRF secret | generated into SQLite settings | generated into Postgres settings (shared across instances) |
| Data version / ETags | in-memory counter | `platform_state` table, bumped inside transactions |
| Sessions | SQLite table | Postgres table (survive redeploys and cold starts) |
| Avatars | disk cache under `data/` | `/tmp` cache (ephemeral on serverless; upstream fetch unchanged) |
| Backup | SQLite online file copy | JSON logical export/restore script |
| Case-insensitive names | `COLLATE NOCASE` | `LOWER()` indexes |
| Timestamps | INTEGER ms | BIGINT ms (same values, portable) |

Not carried over: `scripts/backup.js` file-restore of `-wal/-shm` (Postgres
has none), and the in-process cleanup timer (replaced by opportunistic
cleanup on ~1% of requests).

## 12. Verified here vs. not verifiable from a sandbox

Verified in this workspace before packaging:

- `npm test` — 28/28: full-stack integration against real Postgres (pglite):
  token-gated setup + 2FA enrollment, RBAC denials, CSRF, login throttling,
  API keys + scopes, publish pipeline with points/rank math, audit entries,
  CSV export safety, transaction atomicity.
- SQLite → Postgres data migration executed end-to-end against a real seeded
  database; leaderboard/profile output byte-identical between the old build
  on SQLite and the new build on the migrated data.
- Backup → restore round-trip over a populated deployment (including one that
  already had an owner).
- Local server boot: static shell, security headers, API, seed.

**Not verifiable from this sandbox** (check after your first deploy):

1. The actual Neon TCP connection from Vercel's runtime — no Neon account was
   available here. If `/api/v1/meta` 500s on Vercel, check `DATABASE_URL` is
   the **pooled** string and the region is reachable.
2. The Vercel build/deploy itself and `vercel.json` header injection on the
   CDN paths (headers are exercised by the function path in tests).
3. Cold-start timing and function duration limits under your traffic.
4. The Minecraft avatar proxy (`mc-heads.net`) reachability from Vercel — the
   procedural SVG fallback covers failures either way.
5. `e2e/lalatiers.spec.js` (Playwright) — needs `npx playwright install`
   browsers; pointed at `http://127.0.0.1:8787` for local runs.

## 13. Troubleshooting: the historical blank page ("MIME type text/html")

Earlier builds of this project showed a blank page on Vercel with the console
error `Failed to load module script: Expected a JavaScript-or-Wasm module
script but the server responded with a MIME type of "text/html"`. Root causes,
and how this build eliminates them:

1. **Catch-all rewrite masked missing assets.** The old `vercel.json` rewrote
   every non-API path to `/index.html`. Vercel checks the filesystem first, so
   when a file was missing from the deployed output the request silently fell
   through to the rewrite and the browser received HTML instead of the
   JavaScript module. This build has **no catch-all rewrite** — only
   `/api`, `/admin` and `/tester` are rewritten, everything else 404s loudly.
2. **Fragile module graph.** The old frontend lazy-loaded ten ES modules from
   `/js/*`; any one of them missing from the deploy broke the whole app. The
   three pages are now **self-contained** (internal CSS + JS), so there is no
   module graph left to break.
3. **Implicit output directory.** The old build relied on Vercel's
   "serve `public/` if it exists" default for the Other preset. `vercel.json`
   now pins `outputDirectory: "public"` explicitly, so the static output can
   never drift.

If you ever see the error again: deploy, then run
`curl -s -o /dev/null -w '%{http_code} %{content_type}\n' https://<app>/admin`
— it must say `200 text/html`. Anything else means the deploy did not include
the `public/` files (check the repo the Vercel project builds from, and the
Root Directory setting). `node scripts/verify-pages.mjs` validates the pages,
CSP hashes and rewrite table locally before you push.
