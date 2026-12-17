<!-- v4 (SQLite build) document — for the Neon/Vercel build see DEPLOYMENT-VERCEL.md; most content still applies, storage details differ -->

# LalaTiers 3.0 — Source Inspection Report

Scope: full read of `upload/lalatiers-3.0.html` (3,347 lines, ~377 KB; one inline
script of ~340 KB including a 108 KB base64 asset block). This report drove the
rebuild; every item below is either fixed, preserved, or explicitly deferred —
see `CHANGELOG.md` and `SECURITY.md`.

## 1. Architecture of the original

- **Single-file SPA.** One `<script>` block (~2,900 lines) contains: icon path
  table, domain constants, a deterministic demo-data seed builder (~190 lines),
  persistence, auth, RBAC, ranking engine, canvas charts, page template
  functions, and a delegated event system.
- **State.** One global `DB` object serialized wholesale to
  `localStorage["lalatiers3_db_v4"]` (seed version 4). A session id is kept in
  `localStorage["lalatiers3_session"]`.
- **Routing.** Hash router (`#/...`), `ROUTES` table with pattern matching,
  `render()` rebuilds the whole `#app` DOM via `innerHTML` on every navigation.
- **Events.** Document-level delegation: `data-action` (click), `data-submit`
  (form submit), `data-input` (live input), `data-change` (change) dispatch into
  `ACTIONS` / `INPUTS` / `CHANGES` maps assigned across the file.
- **Assets.** 11 gamemode icons + logo embedded as base64 PNG data URIs
  (`ASSETS`, 108 KB). Avatars: external `https://mc-heads.net/avatar/<name>`
  images with a procedural pixel-art SVG fallback (`headSVG`/`headURI`).
- **Charts.** Hand-rolled canvas line/bar/horizontal-bar/donut charts.
- **XLSX export.** A dependency-free OOXML zip writer (store-only zip, CRC32,
  6 sheets) built in client JS.

## 2. Feature inventory (preserved in the rebuild unless noted)

Public: overall leaderboard + 12 gamemode tabs (vanilla, nethpot, diapot, uhc,
axe, mace, pot, smp, sword, cart, spearmace, diasmp; hidden: manhunt), latest
results feed, player profile (progression chart, ranking history, public
results, achievements, shareable rank card PNG, JSON export), player compare,
testing queue (join/cancel, live queues, waiting list, retest cooldowns),
hall of fame, announcements, methodology, rules, FAQ, changelog, API docs,
privacy, status.

Staff: login (admin/tester chooser + dedicated pages), first-run owner setup,
player dashboard (overview / my requests / notifications+preferences / security:
sessions, revoke, revoke-all, login activity, Minecraft linking), tester panel
(submit result, change password, display name), admin panel (overview stats,
demo-data wipe, content clear, Excel/CSV exports, player create/remove, tester
list, account create/suspend/delete/password-reset with last-admin and
self-protection, audit log with filters and CSV export).

Registered but UI-less handlers left over from a stripped "Owner Center"
(v3.0.x): role/permission matrix, per-user permission overrides (+/- with
escalation guard), gamemode create/edit (extra criteria, cooldowns), announcement
create/edit, branding/scoring/threshold/point-value settings, regions/seasons,
feature flags, maintenance toggle, Discord/Minecraft integration config, API key
creation, tester invitations and assignments.

## 3. Domain semantics (preserved exactly)

- **Tiers/points:** HT1 60 · LT1 45 · HT2 30 · LT2 20 · HT3 10 · LT3 6 · HT4 4 ·
  LT4 3 · HT5 2 · LT5 1 · UNR 0. Tier colors and HT/LT halves per level.
- **Titles:** Combat Grandmaster 400+ · Master 250+ · Ace 100+ · Specialist 50+ ·
  Cadet 20+ · Novice 10+ · Rookie 0+.
- **Overall score:** sum of tier points across non-retired gamemode rankings;
  basis `current` or `peak` (platform setting). Season points = Σ(points(to) −
  points(from)) over history inside the season.
- **Leaderboard ordering:** points desc → best tier held → earliest first test →
  name. Movement = previous position − new position on the overall board.
- **Suggestion engine:** 11 base criteria (weights 1–1.3) + per-gamemode extra
  criteria; weighted average maps through configurable thresholds
  (9→HT1, 8→LT1, 7→HT2, 6→LT2, 5→HT3, 4→LT3, 3→HT4, 2→LT4, 1→HT5, 0→LT5).
- **Tester assignments:** gamemodes, regions, max tier ceiling, requiresApproval,
  canEditPublished, canCreatePlayers, maxAssigned, canViewNotes.
- **Queue:** statuses Waiting → Assigned → Accepted → Scheduled → Testing →
  Awaiting Result → Awaiting Approval → Completed (+ Cancelled/Expired);
  duplicate active request per gamemode blocked; retest cooldown per gamemode
  (default 14 days) from last published result.
- **Retirement:** retired rankings keep their badge, contribute 0 points,
  appear in "Retired legends".

## 4. Bugs found

| # | Bug | Disposition in rebuild |
|---|-----|------------------------|
| B1 | **Search focus loss** — `navSearch()` calls `render()` per keystroke; the input is destroyed and recreated; a `setTimeout(...,0)` refocus hack tries to restore focus/caret (line ~3292). Same full-render pattern on `ax_pl_q`, `ax_aud_q`, `rk_q` inputs. | Root cause removed: search is a dedicated component that never re-renders the input; results update in place, debounced, with stale-response guard. |
| B2 | **Dead owner route** — first-run setup redirects to `#/owner`, which is not in `ROUTES` → 404 right after creating the owner. | Owner setup issues a real session and redirects to the admin panel. |
| B3 | **Orphaned handlers** — `ro_*`, `gm_add_do`, `an_*`, `se_*`, `in_*`, `te_*`, `rv_tab` handlers exist with no page/route (v3.0.x stripped the Owner Center UI). `usermenu` emits an unhandled `data-action-close` attribute. | All orphaned capabilities re-implemented in the Admin Panel against the server, or explicitly removed; dead code dropped. |
| B4 | **Tester bypass of the approval pipeline** — v3.0.5 "direct-post" publishes instantly with `scores:{}`, ignoring `requiresApproval`, the suggestion engine, deviation justification, and score sheets; tester name is free text (impersonation). | Server-side submission enforces the full pipeline: score sheet, suggestion, deviation rule, `requiresApproval` → review queue; tester identity comes from the session. |
| B5 | **Session resurrection** — revoked sessions can come back via the per-device `_localSessions` fallback and multi-tab `storage` handler. | Single source of truth: server-side session store; revocation is immediate and global. |
| B6 | **2FA is decorative** — hardcoded demo code `315720`; enforced only when `twoFAEnforced && u.twoFA`, and defaults are off/false. | RFC-6238 TOTP with per-user secrets; mandatory for owner accounts at setup. |
| B7 | **`fakeUuid`** — deterministic "Minecraft UUID"s presented as real. | Players created without UUIDs; the field is only populated by a future verified Minecraft integration (explicitly out of scope). |
| B8 | **Race/consistency nits** — `wipeDemoPlayers` leaves queue/result counters inconsistent vs. audit; `pageState` merges stale keys; `PageAdminLogin` silently logs out wrong-rank users without message on refresh. | Handled by transactions, server-side state, and a single role-aware login flow. |
| B9 | **CSV formula injection** — `csvOf()` does not neutralize `=`,`+`,`-`,`@` prefixes. | Server CSV export escapes per OWASP spreadsheet guidance. |
| B10 | **XLSX built client-side** from unaudited data; heavy duplicated logic. | Server-side CSV export (audited, permission-gated); XLSX writer dropped. |
| B11 | **Scroll jump on filter typing** (full render → `window.scrollTo(0,0)`). | In-place updates preserve scroll. |
| B12 | **`queue_join` spam vector** — anyone can create player profiles from arbitrary names (with fake UUIDs). | Rate-limited queue endpoint; profile creation by testers/admins only; unverified self-created profiles require staff approval. |

Note: the public **Staff Directory** page was removed at the owner's explicit
request in a prior change and stays removed in the rebuild.

## 5. Security weaknesses (client-only architecture)

1. **No server.** Every check — auth, permissions, tier ceilings, queue locks,
   approval gates — runs in the browser against a localStorage blob. Any user
   can edit `lalatiers3_db_v4` in DevTools and become admin, grant themselves
   HT1, or rewrite the audit log. Nothing is authoritative.
2. **Password "hashing"** is two FNV-1a 32-bit hashes (`hashPass`) — not a
   password KDF; brute-forcing is trivial. Demo credentials are printed on the
   login page (`admin/admin123`, `tester/tester123`).
3. **Sessions in localStorage** — any XSS steals the session; no HttpOnly
   cookie, no expiry, no revocation on logout across devices, no rotation.
4. **Audit log** is client state (cap 500, editable, spoofable actor).
5. **Login throttling** stored in the same client blob (reset by clearing
   localStorage); no server-side lockout.
6. **API keys** exist as display records only; the API explorer returns
   **simulated** responses and the status page says "operational (simulated)".
   Integration config (`minecraft.integrationEnabled: true`) pretends a mod
   integration exists.
7. **No security headers, no CSP, no CSRF protection, no rate limiting** —
   inapplicable in a static file, absent entirely.
8. **Third-party exposure** — Google Fonts, mc-heads.net (IP leakage), inline
   `onerror` handlers, 108 KB of inline base64 (no caching), favicon from
   ibb.co.
9. **XSS surface** — template literals with `esc`/`escA` applied manually;
   a single missed call injects markup. New client keeps the same rendering
   discipline plus a strict CSP as defense in depth, while all authority moves
   server-side.

## 6. What "preserve" means here

The rebuild keeps: the exact design system (CSS ported verbatim, same classes,
same palette/fonts/layout), all public pages and their copy, the full ranking
semantics above, the panel feature set (restoring the orphaned Owner-Center
capabilities properly), the command palette, notifications, achievements, rank
card, exports (CSV), seasons, regions, gamemode management, and the Information
modal — now backed by real authentication, a real database, and a real API.
