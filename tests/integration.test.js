/* LalaTiers — full-stack integration test (Vercel build).
   Boots the real request handler (the same one Vercel runs) on an in-process
   Postgres (pglite) and exercises the complete pipeline: token-gated owner
   setup → 2FA verify → owner creates tester → tester login → queue claim →
   result submission (score sheet, suggestion, deviation rule) → admin review →
   publish → leaderboard reflects points. Also covers RBAC denials, CSRF,
   rate limiting headers, API keys and the setup lock. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const DBDIR = `/tmp/lt_pg_integration_${process.pid}`;
const SETUP_TOKEN = 'itest-setup-token-4242';

let child;
let ownerCookie = '';
let ownerCsrf = '';
let testerCookie = '';
let testerCsrf = '';

async function req(pathname, { method = 'GET', body, cookie, csrf, key, setupToken } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (csrf) headers['X-CSRF-Token'] = csrf;
  if (key) headers.Authorization = `Bearer ${key}`;
  if (setupToken) headers['X-Setup-Token'] = setupToken;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + pathname, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const setCookie = res.headers.getSetCookie?.()[0] || '';
  const token = setCookie.split(';')[0]?.split('=')[1] || '';
  let json = null;
  try { json = await res.json(); } catch { /* csv etc. */ }
  return { status: res.status, json, headers: res.headers, newToken: token };
}

before(async () => {
  fs.rmSync(DBDIR, { recursive: true, force: true });
  child = spawn('node', ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATABASE_URL: '',                 // force pglite
      DB_DRIVER: 'pglite',
      DB_PATH: DBDIR,
      PORT: String(PORT),
      SEED_DEV: '0',
      HOST: '127.0.0.1',
      SETUP_TOKEN,
      NODE_ENV: 'test',
      QUIET_ERRORS: '0',
    },
    stdio: ["ignore", fs.openSync("/tmp/lt_int_server.log", "a"), fs.openSync("/tmp/lt_int_server.log", "a")],
  });
  // wait for readiness
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(BASE + '/api/v1/meta');
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not start — see /tmp/lt_int_server.log');
});

after(() => {
  child?.kill();
  setTimeout(() => { try { fs.rmSync(DBDIR, { recursive: true, force: true }); } catch {} }, 400);
});

test('1. security headers are present on every response', async () => {
  const res = await fetch(BASE + '/');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
  assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('referrer-policy') || '', /strict-origin/);
});

test('2. meta reports setup needed + locked state; public endpoints are readable anonymously', async () => {
  const meta = await req('/api/v1/meta');
  assert.equal(meta.status, 200);
  assert.equal(meta.json.data.setupDone, false);
  assert.equal(meta.json.data.setupLocked, false); // SETUP_TOKEN is set in this test env
  const gm = await req('/api/v1/gamemodes');
  assert.equal(gm.status, 200);
  assert.ok(gm.json.data.gamemodes.length >= 12);
  // meta must carry the gamemode registry (tab strip, queue selectors, score
  // sheets all read meta.gamemodes) — regression guard for the 2026-12 fix
  assert.ok(Array.isArray(meta.json.data.gamemodes) && meta.json.data.gamemodes.length >= 12,
    'meta.gamemodes must be present and populated');
  const sword = meta.json.data.gamemodes.find((g) => g.id === 'sword');
  assert.ok(sword && sword.enabled && !sword.hidden && Array.isArray(sword.criteria));
});

test('3. owner setup is token-gated: without the token it is refused', async () => {
  const locked = await req('/api/v1/setup', { method: 'POST', body: {
    username: 'owner1', display: 'Owner', password: 'Owner#Pass1', password2: 'Owner#Pass1',
  } });
  assert.equal(locked.status, 403, 'setup must refuse without X-Setup-Token');
  const badToken = await req('/api/v1/setup', { method: 'POST', body: {
    username: 'owner1', display: 'Owner', password: 'Owner#Pass1', password2: 'Owner#Pass1',
  }, setupToken: 'wrong-token' });
  assert.equal(badToken.status, 403);
});

test('4. owner setup with the token issues a TOTP secret (mandatory 2FA)', async () => {
  const r = await req('/api/v1/setup', { method: 'POST', body: {
    username: 'owner1', display: 'Owner', password: 'Owner#Pass1', password2: 'Owner#Pass1',
  }, setupToken: SETUP_TOKEN });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(r.json.data.totpSecret);
  assert.match(r.json.data.otpauthUrl, /otpauth:\/\/totp/);
  globalThis.__ownerSecret = r.json.data.totpSecret;
  globalThis.__setupToken = r.json.data.setupToken;
});

test('5. login without 2FA is refused for the owner; verify completes setup and signs in', async () => {
  const denied = await req('/api/v1/auth/login', { method: 'POST', body: { username: 'owner1', password: 'Owner#Pass1' } });
  assert.equal(denied.status, 403);
  const { currentCode } = await import('../server/totp.js');
  const v = await req('/api/v1/setup/verify', { method: 'POST', body: { setupToken: globalThis.__setupToken, code: currentCode(globalThis.__ownerSecret) } });
  assert.equal(v.status, 200, JSON.stringify(v.json));
  ownerCookie = `lt_session=${v.newToken}`;
  ownerCsrf = v.json.data.csrf;
  assert.equal(v.json.data.user.username, 'owner1');
});

test('6. wrong TOTP code is rejected; setup cannot run twice; generic error messages only', async () => {
  const bad = await req('/api/v1/setup/verify', { method: 'POST', body: { setupToken: 'stale-token-value-123', code: '000000' } });
  assert.equal(bad.status, 401);
  const again = await req('/api/v1/setup', { method: 'POST', body: {
    username: 'other', password: 'Other#Pass1', password2: 'Other#Pass1',
  }, setupToken: SETUP_TOKEN });
  assert.equal(again.status, 409, 'owner already exists → setup closed');
  const badLogin = await req('/api/v1/auth/login', { method: 'POST', body: { username: 'owner1', password: 'Wrong#Pass1' } });
  assert.equal(badLogin.status, 401);
  assert.equal(badLogin.json.error, 'Invalid credentials');
});

test('7. owner creates a tester with assignments (RBAC bootstrap)', async () => {
  const r = await req('/api/v1/admin/accounts', { method: 'POST', body: {
    username: 'nova', display: 'Nova', password: 'Nova#Pass1', role: 'tester', gamemodes: 'sword,axe', regions: 'EU', maxTier: 'HT1',
  }, cookie: ownerCookie, csrf: ownerCsrf });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const t = await req('/api/v1/auth/login', { method: 'POST', body: { username: 'nova', password: 'Nova#Pass1' } });
  assert.equal(t.status, 200);
  testerCookie = `lt_session=${t.newToken}`;
  testerCsrf = t.json.data.csrf;
  assert.ok(t.json.data.perms.includes('submit_results'));
});

test('8. tester submits an evaluated result (pipeline: suggestion + approval gate)', async () => {
  const o = await req('/api/v1/tester/overview', { cookie: testerCookie });
  assert.equal(o.status, 200);
  assert.ok(o.json.data.assignment.gamemodes.includes('sword'));
  const scores = Object.fromEntries(['aim', 'movement', 'gamesense', 'reaction', 'combo', 'defense', 'offense', 'utility', 'consistency', 'decisions', 'adaptability', 'blocktiming'].map((k) => [k, 8]));
  const r = await req('/api/v1/tester/results', { method: 'POST', body: {
    playerName: 'TestPlayer1', gmId: 'sword', regionId: 'EU', recTier: 'HT2', scores,
    roundsPlayed: 10, roundsWon: 7, roundsLost: 3, publicFeedback: 'Strong fundamentals.', staffNotes: 'internal-only note',
  }, cookie: testerCookie, csrf: testerCsrf });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.data.status, 'pending'); // approval pipeline engaged
  assert.ok(r.json.data.suggestionAvg >= 7.5);
  assert.equal(typeof r.json.data.suggestionAvg, 'number', 'numeric aggregates must not come back as strings');
  globalThis.__resultId = r.json.data.resultId;
});

test('9. deviation rule: recommending far above suggestion requires justification', async () => {
  const scores = Object.fromEntries(['aim', 'movement', 'gamesense', 'reaction', 'combo', 'defense', 'offense', 'utility', 'consistency', 'decisions', 'adaptability'].map((k) => [k, 2]));
  const r = await req('/api/v1/tester/results', { method: 'POST', body: {
    playerName: 'TestPlayer2', gmId: 'axe', regionId: 'EU', recTier: 'HT1', scores,
  }, cookie: testerCookie, csrf: testerCsrf });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /justification/i);
});

test('10. tester cannot approve their own result (RBAC enforced server-side)', async () => {
  const r = await req(`/api/v1/admin/results/${globalThis.__resultId}/approve`, { method: 'POST', body: {}, cookie: testerCookie, csrf: testerCsrf });
  assert.equal(r.status, 403);
});

test('11. CSRF: mutating request without token is rejected', async () => {
  const r = await req('/api/v1/tester/results', { method: 'POST', body: { playerName: 'X', gmId: 'sword', regionId: 'EU', recTier: 'LT3', scores: { aim: 5 } }, cookie: testerCookie });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /CSRF/i);
});

test('12. anonymous users cannot call admin endpoints; invalid API key rejected', async () => {
  const a = await req('/api/v1/admin/overview');
  assert.equal(a.status, 401);
  const b = await req('/api/v1/admin/overview', { key: 'ltk_bogus_key_123' });
  assert.equal(b.status, 401);
});

test('13. admin reviews and publishes; leaderboard reflects the tier + points', async () => {
  const list = await req('/api/v1/admin/results?status=pending', { cookie: ownerCookie });
  assert.equal(list.status, 200);
  const row = list.json.data.rows.find((x) => x.id === globalThis.__resultId);
  assert.ok(row, 'pending result visible in review queue');
  assert.ok(row.staffNotes !== undefined, 'confidential notes gated to view_notes (owner holds all perms)');
  const pub = await req(`/api/v1/admin/results/${globalThis.__resultId}/approve`, { method: 'POST', body: {}, cookie: ownerCookie, csrf: ownerCsrf });
  assert.equal(pub.status, 200, JSON.stringify(pub.json));
  assert.equal(pub.json.data.finalTier, 'HT2');
  // HT2 = 30 points
  const lb = await req('/api/v1/leaderboard?per=50');
  const row2 = lb.json.data.rows.find((x) => x.name === 'TestPlayer1');
  assert.ok(row2, 'player now ranked');
  assert.equal(row2.points, 30, 'points must be a real number, not a numeric string');
  assert.equal(row2.rank, 1);
  const prof = await req('/api/v1/players/TestPlayer1');
  assert.equal(prof.json.data.tiers[0].tier, 'HT2');
  assert.ok(prof.json.data.history.some((h) => h.type === 'promotion'));
});

test('14. audit log recorded the publish with before/after values', async () => {
  const a = await req('/api/v1/admin/audit?action=test.approve', { cookie: ownerCookie });
  assert.equal(a.status, 200);
  const entry = a.json.data.rows.find((x) => x.action === 'test.approve' && x.target.includes(globalThis.__resultId));
  assert.ok(entry, 'publish audit entry exists');
  assert.equal(entry.after_value, 'HT2');
});

test('15. API key with public:read scope works; scopes are enforced', async () => {
  const k = await req('/api/v1/admin/keys', { method: 'POST', body: { name: 'test-widget', scopes: 'public:read' }, cookie: ownerCookie, csrf: ownerCsrf });
  assert.equal(k.status, 200);
  const secret = k.json.data.secret;
  const r = await req('/api/v1/leaderboard?per=1', { key: secret });
  assert.equal(r.status, 200);
  // rate limit headers present
  assert.ok(r.headers.get('x-ratelimit-limit'));
  const revoke = await req(`/api/v1/admin/keys/${k.json.data.id}`, { method: 'DELETE', cookie: ownerCookie, csrf: ownerCsrf });
  assert.equal(revoke.status, 200);
  const denied = await req('/api/v1/leaderboard', { key: secret });
  assert.equal(denied.status, 401);
});

test('16. retest cooldown blocks immediate re-test of the same player+gamemode', async () => {
  const scores = Object.fromEntries(['aim', 'movement', 'gamesense', 'reaction', 'combo', 'defense', 'offense', 'utility', 'consistency', 'decisions', 'adaptability'].map((k) => [k, 5]));
  const r = await req('/api/v1/tester/results', { method: 'POST', body: {
    playerName: 'TestPlayer1', gmId: 'sword', regionId: 'EU', recTier: 'LT2', scores,
  }, cookie: testerCookie, csrf: testerCsrf });
  assert.equal(r.status, 409);
  assert.match(r.json.error, /cooldown|already/i);
});

test('17. session revocation is immediate (logout kills the cookie)', async () => {
  const t = await req('/api/v1/auth/login', { method: 'POST', body: { username: 'nova', password: 'Nova#Pass1' } });
  const cookie2 = `lt_session=${t.newToken}`;
  const me1 = await req('/api/v1/auth/me', { cookie: cookie2 });
  assert.equal(me1.status, 200);
  const out = await req('/api/v1/auth/logout', { method: 'POST', body: {}, cookie: cookie2, csrf: t.json.data.csrf });
  assert.equal(out.status, 200);
  const me2 = await req('/api/v1/auth/me', { cookie: cookie2 });
  assert.equal(me2.status, 401);
});

test('18. login throttling locks the identity after repeated failures', async () => {
  let last;
  for (let i = 0; i < 6; i++) {
    last = await req('/api/v1/auth/login', { method: 'POST', body: { username: 'lockme', password: 'Wrong#Pass9' } });
  }
  assert.equal(last.status, 429);
  assert.match(last.json.error, /Too many failed attempts/i);
});

test('19. CSV export is formula-injection safe and permission-gated', async () => {
  const denied = await req('/api/v1/admin/export/audit.csv');
  assert.equal(denied.status, 401);
  // owner exports
  const res = await fetch(BASE + '/api/v1/admin/export/audit.csv', { headers: { Cookie: ownerCookie } });
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.ok(!/^=|^-|^@/m.test(text.split('\r\n')[1] || ''), 'no formula-leading cells');
});

test('20. transactions are atomic: a failing publish leaves no partial tier', async () => {
  // unknown player id → 404 thrown inside the tx; nothing may leak into player_tiers
  const bad = await req('/api/v1/admin/tiers/override', { method: 'POST', body: {
    playerId: 'p_missing', gmId: 'sword', tierId: 'HT1', reason: 'atomicity probe',
  }, cookie: ownerCookie, csrf: ownerCsrf });
  assert.equal(bad.status, 404);
  const players = await req('/api/v1/admin/players', { cookie: ownerCookie });
  assert.ok(!players.json.data.rows.some((p) => p.name === 'p_missing'), 'no partial rows after rollback');
});
