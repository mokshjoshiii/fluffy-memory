# API v1

Base URL: `/api/v1` · Content type: `application/json` · Interactive docs with
a live explorer: `#/api-docs` · Machine spec: `GET /api/v1/openapi.json`

## Conventions

- **Envelope:** success `{ "ok": true, "data": …, "meta": { "total", "page", "per" } }`,
  failure `{ "ok": false, "error": "message", "issues": [ { "path", "msg" } ] }`.
- **Auth:** anonymous public reads work; scoped API keys via
  `Authorization: Bearer ltk_…`; staff endpoints use the session cookie.
- **CSRF:** every mutating request needs the `X-CSRF-Token` header (the SPA
  sends it automatically; it is issued by `/auth/login`, `/auth/me`,
  `/setup/verify`).
- **Rate limits:** global 120 req/min per IP; search 60/min; avatars 120/min;
  queue requests 5/10 min; login 10/5 min + per-identity lockout. Headers:
  `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `Retry-After` on 429.
- **Validation:** every input is schema-validated; unknown fields are rejected.

## Public endpoints (anonymous or `public:read` / `queue:read` keys)

| Method | Path | Scope | Description |
|---|---|---|---|
| GET | `/meta` | public:read | platform config, tier ladder, titles, regions, gamemodes (+ per-mode criteria), season, flags |
| GET | `/leaderboard?mode=current|peak&region=&q=&page=&per=` | public:read | overall board, ordered server-side |
| GET | `/rankings` | public:read | alias of `/leaderboard` |
| GET | `/search?q=` | public:read | partial, case-insensitive match on name + discord tag |
| GET | `/players?page=&per=` | public:read | ranked players (paginated) |
| GET | `/players/:name` | public:read | public profile: points, tiers, history, public results, achievements |
| GET | `/gamemodes` | public:read | enabled gamemodes with queue counters |
| GET | `/gamemodes/:id` | public:read | gamemode detail + extra criteria |
| GET | `/gamemodes/:id/board?page=` | public:read | per-gamemode rankings |
| GET | `/results?page=` | public:read | published results, public fields only |
| GET | `/announcements` | public:read | public announcements |
| GET | `/queue` | queue:read | queue state + waiting list |
| GET | `/avatar/:name` | — | cached avatar proxy (procedural SVG fallback) |
| GET | `/openapi.json` | — | live OpenAPI 3.1 spec |

## Unauthenticated flows

| Method | Path | Description |
|---|---|---|
| GET | `/setup/status` | `{ needed }` — first-run gate |
| POST | `/setup` | create owner → returns one-time setup token + TOTP secret (2FA mandatory) |
| POST | `/setup/verify` | confirm TOTP code → session + CSRF |
| POST | `/auth/login` | `{ username, password, code? }` → sets HttpOnly session cookie; generic errors; 2FA lockout enforced |
| POST | `/queue/request` | `{ name, gmId, regionId }` — public queue join (rate limited, cooldown + duplicate checks) |
| POST | `/auth/reset` | consume an admin-issued one-time reset token `{ token, password }` |

## Session endpoints (cookie + CSRF)

| Method | Path | Description |
|---|---|---|
| GET | `/auth/me` | current user, roles, effective permissions, CSRF token |
| PATCH | `/auth/me` | update own display name |
| POST | `/auth/logout` | destroy the current session |
| POST | `/auth/change-password` | `{ current, next, confirm }` |
| GET/POST | `/auth/sessions`, `/auth/sessions/revoke`, `/auth/sessions/revoke-others` | session management |
| POST | `/auth/totp/enroll`, `/auth/totp/verify`, `/auth/totp/disable` | 2FA lifecycle (disable requires password + code; owners cannot disable) |
| GET | `/dashboard` | linked player, own requests, notifications |

## Tester endpoints (perm: `view_tester_dashboard`, scoped by assignment)

| Method | Path | Description |
|---|---|---|
| GET | `/tester/overview` | assignment scope, queue in scope, own results |
| POST | `/tester/requests/:id/claim` | claim a Waiting request (assignment + concurrency checks) |
| POST | `/tester/requests/:id/advance` | `{ status }` — enforce lifecycle transitions |
| POST | `/tester/results` | full submission: score sheet → suggestion → deviation rule → approval gate |
| GET | `/tester/results/:id` | own result incl. score sheet |
| PATCH | `/tester/results/:id` | edit draft/pending/changes_requested results |

## Admin endpoints (each requires the named permission; every mutation is audit-logged)

| Method | Path | Permission |
|---|---|---|
| GET | `/admin/overview` | view_admin_panel |
| GET/POST/DELETE | `/admin/players…`, `/admin/players/:id/suspend` | create_players / manage_users |
| POST | `/admin/tiers/override` | override_tiers (+ mandatory reason) |
| POST | `/admin/tiers/restore` | restore_records |
| POST | `/admin/tiers/retire` | remove_rankings |
| GET | `/admin/results?status=` | view_admin_panel (notes gated by view_notes) |
| POST | `/admin/results/:id/approve`, `/reject`, `/changes` | approve_results / reject_results |
| GET/POST | `/admin/accounts…`, password/reset-token/suspend/DELETE | manage_users (+ escalation guard) |
| POST | `/admin/accounts/:id/assignments` | manage_testers |
| GET | `/admin/audit?action=&q=&page=` | view_audit |
| GET/POST/PATCH/DELETE | `/admin/announcements…` | manage_announcements |
| PATCH | `/admin/gamemodes/:id` | manage_gamemodes |
| GET/PATCH | `/admin/settings` | manage_settings (maintenance also needs maintenance_mode) |
| GET/POST/DELETE | `/admin/keys…` | manage_api_keys (scopes limited to public:read, queue:read) |
| POST | `/admin/demo/wipe`, `/admin/content/clear` | manage_owner (typed confirmation) |
| GET | `/admin/export/:what.csv` | export_data (+ view_audit for staff) — `what`: players, results, queue, audit, staff |

`queue:write` and `events:write` are **reserved** for the future Minecraft
integration; the key API refuses to issue them.
