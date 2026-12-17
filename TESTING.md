# Testing & QA report

## What is automated

### Unit tests (`tests/unit.test.js`, run with `npm test`)
- scrypt password hashing round-trip, wrong-password rejection, policy checks
- TOTP: base32 round-trip, verification window acceptance/rejection, format checks
- Validation schemas: required fields, coercion, patterns, unknown-field
  (mass assignment) rejection
- Score map bounds (1–10, id format)
- CSV formula-injection neutralization (OWASP cases)
- Tier point table matches the specification exactly (HT1 60 … UNR 0)

### Integration tests (`tests/integration.test.js`, `npm test`)
Boots a real server on a temp database and exercises 18 end-to-end scenarios
over HTTP, including:
1. Security headers on every response (CSP, HSTS, frame-ancestors, nosniff)
2. Setup gate + anonymous public reads
3. Owner setup issues TOTP secret; **login refused until 2FA enrolled**
4. Setup verify → session; 5. wrong TOTP/generic errors
6. Admin creates tester with assignments (RBAC bootstrap)
7. Tester submits evaluated result → `pending` (pipeline enforced)
8. Deviation rule: far-from-suggestion recommendation requires justification
9. Tester cannot approve own result (403)
10. Mutating request without CSRF token → 403
11. Anonymous + invalid API key → 401 on admin endpoints
12. Admin approves → publish is transactional; leaderboard reflects HT2 = 30
    points; profile shows tier + promotion history
13. Audit entry recorded with before/after values
14. API key with `public:read` works, rate headers present, revocation is
    immediate, revoked key → 401
15. Retest cooldown blocks immediate re-test
16. Logout revokes the session instantly
17. Login throttling locks the identity after repeated failures (429)
18. CSV export permission-gated and formula-safe

**Current status: 18/18 integration, 7/7 unit — passing.**

### Browser E2E (`e2e/lalatiers.spec.js` — requires Playwright locally)
25 checks were executed against this codebase during development via the
Playwright API (script preserved in the repo history of this workspace; the
shipped spec mirrors them): single Staff entry point, hidden on auth pages,
account menu after login, logout/refresh/back-forward auth persistence,
search focus + input persistence + debounce + keyboard nav + empty state,
icon/avatar loading (zero broken images), admin panel load, tester RBAC
denial, 375 px layout without horizontal overflow, drawer search on mobile,
zero console errors across the session. **Status: 25/25 passing.**

### Production smoke (manual, executed)
- `NODE_ENV=production` boot; generic error bodies (`QUIET_ERRORS=1`)
- `Set-Cookie` carries `HttpOnly; SameSite=Strict; Secure`
- Online backup while the server runs; verified restore (33 tables)
- Mass-assignment rejection observed live (extra field → 400 with issue list)

## Known gaps / honest notes

- The shipped Playwright spec requires `npm i -D @playwright/test` (an npm
  dependency) and was **not executed from this environment** — the equivalent
  checks were executed with the sandbox's Python Playwright installation
  instead. The spec is a faithful transcription; if a selector drifts after
  future edits, update it alongside the UI.
- No load testing was performed (the platform targets hundreds of players,
  not thousands of concurrent requests; the SQL indexes and caching are
  designed for that scale).
- No third-party security audit.
- The maintenance-mode gate is covered by the settings API and guard module;
  a dedicated end-to-end toggle test is a sensible follow-up.
- Accessibility was carried over from the original design (skip link, focus
  styles, aria-labels on search/icons) but no full screen-reader pass was done.

## Running the tests

```bash
npm test                    # unit + integration (no services needed)
# E2E (requires npm + browsers):
npm i -D @playwright/test && npx playwright install chromium
SEED_DEV=1 npm start &      # seeded dev server on :8787
npx playwright test e2e/
```
