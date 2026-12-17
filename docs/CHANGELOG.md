# Changelog — v5.0.0 (Vercel serverless + Neon Postgres)

All changes are relative to v4.0.0 (the Node + SQLite server build, kept in
`docs/` with superseded notes). The UI, admin panel, tester panel, auth flow
(2FA), ranking engine and API surface are unchanged.

## Platform

- **Runs fully on Vercel**: one serverless function (`api/index.js`) handles
  every `/api/*` request; static assets are served from `public/` by the CDN.
  `vercel.json` wires the API catch-all, SPA fallback and CDN security headers.
- **Neon Postgres replaces SQLite** (`server/migrations/001_init.sql`): the
  schema is a faithful port (BIGINT epoch-ms timestamps, `LOWER()` unique
  indexes for case-insensitive names, PL/pgSQL triggers keeping the audit log
  append-only). Migrations apply automatically on boot.
- **Async db layer** (`server/db.js`): keeps the `get/all/run/tx` API, converts
  `?` placeholders to `$n`, transactions via AsyncLocalStorage (nested `tx()`
  safely participates instead of deadlocking), `pg` on Vercel + `pglite`
  locally/tests. COUNT/SUM come back as real numbers on both drivers.

## Security

- **Owner setup is claim-proof**: `POST /api/v1/setup` requires the
  `SETUP_TOKEN` environment variable (`X-Setup-Token` header or wizard field);
  without it the endpoint is hard-locked (403). The setup wizard gained a
  token field; `GET /api/v1/setup/status` reports `locked`.
- **CORS**: `ALLOWED_ORIGINS` allowlist with preflight handling on every API
  path; cross-origin mutating requests still require session CSRF or API key.
- `clientIp()` trusts the platform proxy headers (`x-vercel-forwarded-for` /
  `x-forwarded-for` first value) so rate limits key on real client IPs.
- Fixed a latent v4 bug: `PATCH /api/v1/auth/me` referenced an unimported
  `run` helper (would have 500'd on display-name changes).

## Performance

- The leaderboard and admin boards compute rank/points with a single windowed
  query + bulk tier fetches, replacing the per-row N×M SQLite scans (required
  for network round-trips).
- Rate limiting is one atomic `INSERT … ON CONFLICT … RETURNING` instead of a
  three-statement transaction.

## Scripts & ops

- `scripts/migrate-data` (was `import-legacy`'s SQLite cousin): one-command
  SQLite → Postgres migration with upserted static rows and an empty-target
  safety check.
- `scripts/backup.js` becomes a JSON logical export/restore (audit trigger
  temporarily disabled during restore; `platform_state` counter preserved).
- `scripts/create-owner.js` keeps the non-interactive `--password/--no-verify`
  flags for console bootstrapping.
- Local server (`npm start`) now serves `public/` with the same security
  headers as the function path.

## Verified / not verified

28/28 tests pass (unit + full-stack integration on real Postgres), including
new suites for the setup lock and transaction atomicity. Data migration,
backup/restore and parity with the v4 build were executed end-to-end. See
`docs/DEPLOYMENT-VERCEL.md` §12 for what cannot be verified outside a live
Vercel + Neon deployment.

---

# Changelog — v4.0.0 (production upgrade & security overhaul)

All changes are relative to the legacy single-file `lalatiers-3.0.html`
(full audit: `docs/INSPECTION.md`).

## Security (breaking changes for the better)

- **Real server-side authentication.** Passwords hashed with scrypt (RFC 7914),
  parameters recorded in the hash string. Replaces the legacy double-FNV-1a
  "hash" (trivially reversible).
- **Sessions moved out of localStorage** into HttpOnly / SameSite=Strict /
  Secure cookies with server-side session store (SHA-256 token at rest),
  absolute expiry, idle timeout, and instant revocation. Replaces the
  stealable localStorage session id that could resurrect revoked sessions.
- **Hardcoded demo 2FA code removed.** Replaced by RFC 6238 TOTP with
  per-user secrets; owner accounts must enroll 2FA during setup before they
  can sign in.
- **Demo credentials removed.** Production databases start empty; the first
  owner is created via `npm run create-owner` (interactive) or the first-run
  setup screen with mandatory 2FA. Dev-only demo accounts (SEED_DEV=1) are
  flagged "must change password".
- **Every admin/tester/public action is permission-checked server-side**
  (32 permissions, role + per-user plus/minus overrides, escalation guard,
  tester assignment scoping) — previously all checks lived in client JS and
  could be bypassed from DevTools.
- **Append-only audit log** with database triggers blocking UPDATE/DELETE;
  records actor, action, target, before/after values, server timestamp,
  request id, outcome, IP.
- **Persistent rate limiting** (fixed-window, SQLite-backed) on all API
  traffic plus dedicated login lockout with exponential backoff. Replaces the
  client-side "loginAttempts" object reset by clearing localStorage.
- **CSRF protection** (SameSite=Strict + per-session token + origin check) on
  every mutating request; origin checks reject cross-origin writes.
- **Security headers** on every response: CSP (scripts strictly self-hosted,
  no inline handlers), HSTS, X-Content-Type-Options, X-Frame-Options DENY,
  CSP frame-ancestors 'none', Referrer-Policy, Permissions-Policy, COOP.
- **CSV exports are formula-injection safe** (OWASP guidance: leading
  `= + - @` neutralized, control characters stripped) and generated
  server-side under permission checks — replacing the client-side XLSX/CSV
  writers that trusted client data.
- **Public API is real.** Scoped API keys (SHA-256 at rest, shown once),
  rate limits with headers, ETag caching. The legacy "API explorer" returned
  simulated responses; the status page claimed "Public API v1 — operational
  (simulated)". Both replaced by working endpoints.
- **Secrets live in `.env`** (never committed; `.env.example` documents every
  key). The legacy app stored a masked "bot token" in a JSON settings blob —
  removed along with the fake Discord integration.

## Fixed bugs

1. **Search input focus/cursor loss** — `navSearch()` re-rendered the entire
   DOM per keystroke and papered over it with a `setTimeout` refocus hack; the
   same pattern broke the admin players search, audit filter and rankings
   filter. Rebuilt: inputs are created once in persistent chrome, results
   update in place, debounced 220 ms, stale responses dropped
   (AbortController + sequence counter), keyboard navigation, loading/empty/
   error states, dedicated mobile search in the drawer.
2. **Owner setup redirected to `#/owner`, a route that did not exist** —
   users landed on a 404 right after creating their platform. Setup now
   completes with a verified session and lands in the admin panel.
3. **Testers could bypass the entire approval pipeline** — v3.0.5's
   "direct-post" published results instantly with empty score sheets,
   ignoring `requiresApproval`, the suggestion engine, deviation rules and
   tester identity (free-text tester name). Server-side submission now
   enforces: assignment scope, tier ceiling, duplicate + cooldown checks,
   authoritative previous tier, weighted suggestion, deviation justification,
   approval gate → review queue.
4. **Dead v3.0.x handlers without UI** (roles/permissions matrix, gamemode
   editing, announcements, settings, API keys, tester invitations) — either
   properly re-implemented in the admin panel against audited endpoints, or
   removed. Dead `rv_*`, `rk_*`, `au_*`, `ro_*`, `te_*` client code dropped.
5. **Multi-tab session resurrection** — the per-device localStorage session
   fallback could re-inject sessions deleted elsewhere. Single server-side
   session store now.
6. **`wipeDemoPlayers` left inconsistent state** — replaced by a cascading
   transactional wipe with typed confirmation (`REMOVE`).
7. **`queue_join` created player profiles from arbitrary input with fake
   UUIDs** — now rate-limited (5/10 min), creates unverified profiles only,
   never fabricates UUIDs; Minecraft linking is deferred to the (future)
   verified integration instead of being simulated.
8. **Tester name impersonation** — tester identity now comes from the session;
   the free-text "tester name" field is gone.
9. **`fakeUuid` presented as real Minecraft UUIDs** — removed; the UUID field
   will only be populated by the verified integration.
10. **CSV/XLSX export trusted client data and the XLSX writer duplicated the
    whole dataset client-side** — server-side, permission-gated CSV exports.
11. **`lastAdmin` protections had gaps** (suspension path) — suspend/delete
    checks now consider active admins and owners explicitly.
12. **Login page logged out wrong-rank users silently** — unified login with
    clear messaging; server enforces role↔panel access regardless.
13. **Console noise / broken charts on missing canvases** — chart registry
    guarded; charts render only on pages that own them.

## Changed

- **Stack:** single-file localStorage app → Node.js server + SQLite
  (WAL, foreign keys, transactions, migrations) + ES-module SPA. No npm
  dependencies; runs on Node ≥ 22.5. See PORTING-TO-NEXTJS.md for the
  Postgres/Prisma/Vercel path.
- **Staff Directory page stays removed** (owner request); a single "Staff"
  entry point appears in the header for signed-out users only, hidden on the
  authentication pages themselves, replaced by an account menu after login
  (dashboard, role panels, Back to Home, sign out).
- **Minecraft mod & Discord integrations:** explicitly not connected (per
  spec) — the status page shows honest "not connected" states, reserved API
  scopes cannot be issued, and no fake token storage remains.
- **Performance:** server-side pagination with SQL indexes; leaderboard
  queries aggregated in SQL; avatar proxy with 24 h disk cache + procedural
  SVG fallback (removes third-party IP leakage and per-image hotlinks);
  gzip for text assets; ETag/immutable caching for icons; particles respect
  `prefers-reduced-motion` (already honored by the original CSS).
- **Icons:** all 11 gamemode icons + logo (formerly 108 KB of inline base64
  PNGs) replaced by 15 hand-drawn, consistent badge-style SVGs served as
  cached static assets through a central registry with accessible labels and
  a fallback icon; reviewed visually via a vision model and reworked where
  the review flagged ambiguity (axe, mace, nethpot).

## Added

- First-run owner setup with two-step mandatory 2FA enrollment (UI + CLI).
- Results review queue (approve / override with justification / reject /
  request changes) with tester notifications.
- One-time password reset tokens (admin-issued; no email service in scope).
- 2FA self-service enrollment/disable flows in the dashboard.
- Hall of Fame data pipeline note + current-leaders view (per-season podiums
  return when the first season closes; the history data is already recorded).
- 18-scenario integration suite + 7 unit suites + 25 browser checks
  (`npm test`, `e2e/`).
