<!-- v4 (SQLite build) document — for the Neon/Vercel build see DEPLOYMENT-VERCEL.md; most content still applies, storage details differ -->

# Security audit summary

This document states, honestly, what the platform protects against, what it
cannot protect against, and which deviations were made from the original
request and why. It is a self-audit by the implementer, not a third-party
penetration test — treat it as a starting point, not a certificate.

## Threats addressed (with controls)

| Threat | Control | Verified by |
|---|---|---|
| Broken access control / privilege escalation | Server-side RBAC on every endpoint (`requireAdmin(req, perm)`), role level comparison guard, owners cannot be suspended/deleted, last-admin protection | integration tests 6, 9, 11; UI e2e RBAC checks |
| IDOR on sessions/results | Session revocation and result access check ownership or explicit permission | integration tests 9, 16 |
| Credential theft from DB | scrypt password hashing (RFC 7914, configurable N/r/p); session/API-key tokens stored as SHA-256 — a stolen DB yields no usable credentials | unit tests 1 |
| Session hijacking via XSS/storage | Sessions in `HttpOnly; SameSite=Strict; Secure`(prod) cookies; nothing session-related in localStorage; strict CSP (`script-src 'self'`, no inline handlers) | integration test 16; e2e headers check |
| Brute force / credential stuffing | Persistent per-identity lockout with exponential backoff (5 fails → 1 min, max 30 min) + per-IP request limiter + generic error messages | integration tests 5, 17 |
| Unauthorized 2FA bypass | RFC 6238 TOTP with ±1 step window; mandatory enrollment for owner at setup (login refused until enrolled); server verifies | integration tests 3–5; unit test 3 |
| CSRF | SameSite=Strict cookies + derived per-session CSRF token required on every mutating request + Origin/Referer check | integration test 10 |
| XSS | All client rendering escapes through `esc`/`escA`; strict CSP; no inline scripts/handlers; JSON responses (no HTML injection surface in APIs) | e2e "no JS errors" run; CSP header check |
| SQL injection | 100% parameterized statements via prepared statements; `LIKE` values escaped; no string-built SQL from user input | codebase-wide; integration suite |
| Mass assignment | Request schemas reject unknown fields (unexpected keys are validation errors) | unit test 4; observed live in prod smoke |
| Ranking manipulation from the client | Ranking engine is server-only; tier ceilings, assignment scope, approval gates, duplicate + cooldown checks all server-side; client data ignored | integration tests 7, 8, 15 |
| API abuse / spam | Persistent fixed-window rate limits (global 120/min, tighter search/avatar/queue/login buckets) with `X-RateLimit-*` + `Retry-After`; queue requests capped 5/10 min | integration test 14 headers; rate-limit unit of work |
| Audit tampering | Append-only audit table with `BEFORE UPDATE/DELETE … RAISE(ABORT)` triggers; actor, target, before/after, server timestamp, request id, outcome | schema triggers; integration test 13 |
| Spreadsheet formula injection | Server CSV export neutralizes `= + - @` leading cells and strips control chars (OWASP guidance) | unit test 6; integration test 18 |
| Sensitive data exposure | Confidential staff notes gated behind `view_notes`; public API returns public fields only; password hashes/tokens never serialized; `QUIET_ERRORS` hides internals in production | integration tests 12; prod smoke |
| Clickjacking / framing | `X-Frame-Options: DENY` + CSP `frame-ancestors 'none'` | integration test 1 |

## Deliberate deviations from the original request (and why)

1. **scrypt instead of Argon2id/bcrypt.** The zero-dependency runtime cannot
   compile native Argon2. scrypt is a memory-hard KDF from the same family
   (RFC 7914), used with hardened parameters and self-describing hash strings
   so costs can be raised later without breaking old hashes. If you deploy the
   Next.js port, switch to Argon2id there (noted in PORTING-TO-NEXTJS.md).
2. **Hand-rolled validator instead of Zod.** Same job (declared schemas,
   coercion, bounds, unknown-field rejection), zero dependencies. The port maps
   each schema to Zod one-for-one.
3. **Session auth hand-rolled instead of Auth.js.** Auth.js expects the
   Next.js runtime; here sessions are conventional, boring, and fully tested:
   hashed token store, HttpOnly cookies, idle + absolute expiry, revocation,
   rotation-ready.
4. **SQLite instead of Postgres.** Local file DB with WAL and real FKs,
   transactions and indexes — chosen because this environment has no Postgres
   server. The schema maps 1:1 to Postgres (PORTING-TO-NEXTJS.md).
5. **No email service** → password resets are admin-issued one-time tokens
   (30 min, single use, shown once). This is a deliberate, honest substitution;
   wire an email provider before offering self-service resets.
6. **style-src 'unsafe-inline'** — the original design system uses inline
   `style=""` attributes extensively; keeping them CSP-legal would mean
   rewriting every template. Scripts remain strictly self-hosted with no
   inline handlers (event-handler fallbacks were ported to capture-phase
   listeners). CSS injection is low-risk, but this is still a CSP weakening —
   documented, not hidden.

## Honest limitations

- **No third-party penetration test.** The suite above covers the listed
  threats; engage a real auditor before trusting it with anything valuable.
- **No TLS termination here** — run behind a reverse proxy (Caddy/Nginx) or
  platform TLS; `COOKIE_SECURE=1` assumes HTTPS.
- **Rate limiting is per-instance.** Multiple server processes would each keep
  their own counters (the table is shared, but windows are keyed per process
  time; deploy one process per host or shard the key by host).
- **The Minecraft mod and Discord integrations are intentionally absent.**
  Nothing fakes their status; `queue:write`/`events:write` scopes are reserved
  and cannot be issued.
- **Backups are files on disk.** Off-machine replication is a deployment task,
  not included.
- **`Strict-Transport-Security` is sent unconditionally** — safe behind TLS;
  if you serve plain HTTP on a public hostname, remove it in `http.js` or the
  browser will refuse the connection.
