/* LalaTiers — API v1: public, read-only endpoints + first-run setup.
   Public endpoints accept anonymous access, a signed-in session, or an API key
   with the matching scope. Confidential fields are never included.

   OWNER-CLAIM SAFETY: POST /api/v1/setup requires the X-Setup-Token header to
   match the SETUP_TOKEN environment variable. If SETUP_TOKEN is not configured,
   setup is LOCKED — the platform can never be claimed publicly. */
import fs from 'node:fs';
import path from 'node:path';
import { Router, ok, fail, limitBucket } from '../http.js';
import { all, get, getSetting, dataVersion, cacheDir } from '../db.js';
import {
  leaderboard, gamemodeBoard, overallPointsFor, overallRankOf, playerTiersOf,
  retiredTiersOf, bestTierOf, titleFor, seasonPointsFor, retestEligibility,
  activeQueueCount, pointsOfTier, rankIndexMap,
} from '../ranking.js';
import { TITLES, QUEUE_STATUSES, config, BASE_CRITERIA } from '../config.js';
import { setupOwner, verifyOwnerSetup, hasOwner, safeUser } from '../auth.js';
import { validate, s, int } from '../validate.js';
import { cookieHeader } from '../sessions.js';
import { createQueueRequest } from './tester.js';
import { now, queryOf, pageParams } from '../util.js';
import crypto from 'node:crypto';

export const publicApi = new Router();

/* ---------- setup (token-gated) ---------- */
function checkSetupToken(req) {
  if (!config.setupToken) {
    throw Object.assign(new Error(
      'Owner setup is LOCKED: the SETUP_TOKEN environment variable is not configured. ' +
      'Add it in Vercel → Settings → Environment Variables, redeploy, and pass it as the X-Setup-Token header.'
    ), { status: 403 });
  }
  const given = String(req.headers['x-setup-token'] || req.ctx?.body?.setupToken || '');
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(config.setupToken));
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!match) throw Object.assign(new Error('Invalid or missing setup token (X-Setup-Token header)'), { status: 403 });
}

publicApi.get('/api/v1/setup/status', async (req, res) => {
  ok(res, { needed: await hasOwner(), locked: !config.setupToken });
});

publicApi.post('/api/v1/setup', async (req, res) => {
  await limitBucket(req, 'setup', 10, 600); // token gate below is the real control
  checkSetupToken(req);
  const body = validate({
    username: s({ min: 3, max: 24, pattern: /^[A-Za-z0-9_-]+$/, patternMsg: 'letters, digits, - and _ only' }),
    display: s({ min: 0, max: 24, optional: true }),
    password: s({ min: 8, max: 128 }),
    password2: s({ min: 8, max: 128 }),
    setupToken: s({ min: 0, max: 128, optional: true }), // token via body (frontend wizard) also accepted
  }, req.ctx.body);
  if (body.password !== body.password2) return fail(res, 400, 'Passwords do not match');
  const out = await setupOwner({ username: body.username, display: body.display, password: body.password }, { ip: req.ctx.ip, userAgent: req.headers['user-agent'] });
  ok(res, { setupToken: out.setupToken, totpSecret: out.totpSecret, otpauthUrl: out.otpauthUrl });
});

publicApi.post('/api/v1/setup/verify', async (req, res) => {
  await limitBucket(req, 'setup', 10, 600);
  const body = validate({ setupToken: s({ min: 8, max: 128 }), code: s({ min: 6, max: 8 }) }, req.ctx.body);
  const result = await verifyOwnerSetup(body, { ip: req.ctx.ip, userAgent: req.headers['user-agent'] });
  res.setHeader('Set-Cookie', cookieHeader(result.session.token, { maxAgeSec: config.sessionTtlHours * 3600 }));
  ok(res, { user: safeUser(result.user), csrf: result.csrf });
});

/* ---------- meta ---------- */
publicApi.get('/api/v1/meta', async (req, res) => {
  const tiers = await all('SELECT id,label,points,color,lvl,low,sort_order FROM tiers ORDER BY sort_order');
  const regions = await all('SELECT id,name FROM regions ORDER BY id');
  const season = (await get('SELECT id,name FROM seasons WHERE is_current=1 LIMIT 1')) ?? null;
  // gamemodes + their extra scoring criteria — the frontend builds the tab
  // strip, queue selectors and score sheets from S.meta.gamemodes
  const gms = await all('SELECT id,name,icon,short,description,enabled,hidden,sort_order,retest_cooldown_days FROM gamemodes ORDER BY sort_order');
  const critByGm = {};
  for (const c of await all('SELECT gamemode_id, criterion_id, label, weight FROM gamemode_criteria')) {
    (critByGm[c.gamemode_id] ||= []).push({ id: c.criterion_id, label: c.label, weight: c.weight });
  }
  const gamemodes = gms.map((g) => ({
    id: g.id, name: g.name, icon: g.icon, short: g.short, desc: g.description,
    enabled: !!g.enabled, hidden: !!g.hidden, sort_order: g.sort_order,
    retestCooldownDays: g.retest_cooldown_days ?? null,
    criteria: critByGm[g.id] || [],
  }));
  ok(res, {
    platform: await getSetting('platform'),
    flags: await getSetting('flags'),
    queue: await getSetting('queue'),
    maintenance: await getSetting('maintenance'),
    scoring: {
      overallMode: (await getSetting('scoring')).overallMode,
      defaultRetestCooldownDays: (await getSetting('scoring')).defaultRetestCooldownDays,
      suggestionThresholds: (await getSetting('scoring')).suggestionThresholds,
      suggestionDeviation: (await getSetting('scoring')).suggestionDeviation,
    },
    baseCriteria: BASE_CRITERIA,
    gamemodes,
    tiers, regions, titles: TITLES, queueStatuses: QUEUE_STATUSES,
    season,
    setupDone: await hasOwner(),
    setupLocked: !config.setupToken,
    version: await dataVersion(),
  });
});

/* ---------- gamemodes ---------- */
publicApi.get('/api/v1/gamemodes', async (req, res) => {
  const gms = await all('SELECT id,name,icon,short,description,rules,method,sort_order,retest_cooldown_days FROM gamemodes WHERE enabled=1 AND hidden=0 ORDER BY sort_order');
  ok(res, {
    gamemodes: await Promise.all(gms.map(async (g) => ({
      ...g, rules: JSON.parse(g.rules),
      ranked: (await gamemodeBoard(g.id)).length,
      retestCooldownDays: g.retest_cooldown_days ?? (await getSetting('scoring')).defaultRetestCooldownDays,
      waiting: (await all(`SELECT COUNT(*)::int c FROM test_requests WHERE gamemode_id=? AND status='Waiting'`, g.id))[0].c,
      active: await activeQueueCount(g.id),
    }))),
  });
});

publicApi.get('/api/v1/gamemodes/:id', async (req, res, params) => {
  const gm = await get('SELECT * FROM gamemodes WHERE id=? AND enabled=1', params.id);
  if (!gm) return fail(res, 404, 'Gamemode not found');
  ok(res, {
    gamemode: { ...gm, rules: JSON.parse(gm.rules) },
    criteria: await all('SELECT criterion_id,label,weight FROM gamemode_criteria WHERE gamemode_id=?', gm.id),
  });
});

publicApi.get('/api/v1/gamemodes/:id/board', async (req, res, params) => {
  const { page, per } = pageParams(req, { defPer: 25 });
  const board = await gamemodeBoard(params.id);
  const rankIdx = await rankIndexMap();
  const start = (page - 1) * per;
  const rows = await Promise.all(board.slice(start, start + per).map(async (r) => ({
    rank: r.rank, name: r.p.name, region: r.p.region, verified: !!r.p.verified,
    tier: r.tier_id, points: await pointsOfTier(r.tier_id),
    overallPoints: rankIdx.get(r.player_id)?.pts ?? 0, playerId: r.player_id,
  })));
  ok(res, { rows }, { total: board.length, page, per });
});

/* ---------- leaderboard / search / profiles ---------- */
publicApi.get('/api/v1/leaderboard', async (req, res) => {
  const { page, per, q } = pageParams(req, { defPer: 20 });
  const mode = q.get('mode') === 'peak' ? 'peak' : 'current';
  const region = q.get('region') || '';
  const search = q.get('q') || '';
  const board = await leaderboard({ mode, region, q: search });
  const start = (page - 1) * per;
  ok(res, {
    rows: board.slice(start, start + per).map((r) => ({
      rank: r.rank, name: r.name, region: r.region, verified: r.verified,
      points: r.points, bestTier: r.bestTier, tiers: r.tiers.map((t) => ({ gamemode: t.gamemode_id, tier: t.tier_id })),
    })),
  }, { total: board.length, page, per, mode });
});

publicApi.get('/api/v1/search', async (req, res) => {
  await limitBucket(req, 'search', 60, 60);
  const q = String(queryOf(req).get('q') || '').trim();
  if (!q) return ok(res, { results: [] });
  if (q.length > 40) return fail(res, 400, 'Query too long');
  const like = `%${q.toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c)}%`;
  const rows = await all(`SELECT p.id, p.name, p.region, p.verified, p.discord_tag FROM players p
                    WHERE LOWER(p.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.discord_tag,'')) LIKE ? ESCAPE '\\'
                    ORDER BY CASE WHEN LOWER(p.name) = ? THEN 0 ELSE 1 END, p.name LIMIT 12`,
  like, like, q.toLowerCase());
  const rankIdx = await rankIndexMap();
  const results = rows.map((p) => ({
    id: p.id, name: p.name, region: p.region, verified: !!p.verified,
    discordTag: p.discord_tag, points: rankIdx.get(p.id)?.pts ?? 0, rank: rankIdx.get(p.id)?.rank ?? null,
  }));
  ok(res, { results });
});

publicApi.get('/api/v1/players/:name', async (req, res, params) => {
  const p = await get('SELECT * FROM players WHERE LOWER(name) = LOWER(?)', params.name);
  if (!p) return fail(res, 404, 'Player not found');
  const pts = await overallPointsFor(p.id);
  const history = await all(`SELECT h.*, gm.name AS gamemode_name FROM tier_history h
                       LEFT JOIN gamemodes gm ON gm.id = h.gamemode_id
                       WHERE h.player_id=? ORDER BY h.changed_at DESC LIMIT 100`, p.id);
  const results = await all(`SELECT r.id, r.gamemode_id, r.prev_tier_id, r.rec_tier_id, r.final_tier_id, r.override_tier_id,
                              r.rounds_won, r.rounds_lost, r.public_feedback, r.published_at, u.username AS tester_username, g.name AS gamemode_name
                       FROM test_results r
                       LEFT JOIN users u ON u.id = r.tester_id
                       LEFT JOIN gamemodes g ON g.id = r.gamemode_id
                       WHERE r.player_id=? AND r.status='approved'
                       ORDER BY r.published_at DESC LIMIT 50`, p.id);
  const achievements = await all('SELECT achievement_id, earned_at FROM achievements WHERE player_id=?', p.id);
  ok(res, {
    player: {
      id: p.id, name: p.name, region: p.region, verified: !!p.verified,
      discordTag: p.discord_tag, createdAt: p.created_at, firstTestAt: p.first_test_at, lastTestAt: p.last_test_at,
      suspendedTesting: !!p.suspended_testing,
    },
    points: { current: pts, peak: await overallPointsFor(p.id, 'peak'), season: await seasonPointsFor(p.id), rank: await overallRankOf(p.id), title: titleFor(pts) },
    tiers: (await playerTiersOf(p.id)).filter((t) => !t.retired).map((t) => ({
      gamemode: t.gamemode_id, tier: t.tier_id, peak: t.peak_tier_id, updatedAt: t.updated_at,
    })),
    retired: (await retiredTiersOf(p.id)).map((t) => ({ gamemode: t.gamemode_id, tier: t.tier_id })),
    history: history.map((h) => ({
      gamemode: h.gamemode_id, gamemodeName: h.gamemode_name, from: h.from_tier, to: h.to_tier,
      type: h.type, at: h.changed_at, actor: h.actor_username, pointsAfter: h.points_after,
    })),
    results: results.map((r) => ({
      gamemode: r.gamemode_id, gamemodeName: r.gamemode_name, from: r.prev_tier_id,
      to: r.final_tier_id || r.rec_tier_id, overridden: !!r.override_tier_id,
      rounds: [r.rounds_won, r.rounds_lost], tester: r.tester_username, feedback: r.public_feedback, at: r.published_at,
    })),
    achievements: achievements.map((a) => ({ id: a.achievement_id, at: a.earned_at })),
    bestTier: await bestTierOf(p.id),
  });
});

publicApi.get('/api/v1/players', async (req, res) => {
  const { page, per } = pageParams(req);
  const board = await leaderboard({});
  const start = (page - 1) * per;
  ok(res, {
    rows: board.slice(start, start + per).map((r) => ({
      uuid: null, name: r.name, region: r.region, points: r.points, rank: r.rank, verified: r.verified,
    })),
  }, { total: board.length, page, per, note: 'uuid is populated only once the Minecraft integration is connected' });
});

/* ---------- latest results ---------- */
publicApi.get('/api/v1/results', async (req, res) => {
  const { page, per } = pageParams(req);
  const total = (await get(`SELECT COUNT(*)::int c FROM test_results WHERE status='approved'`)).c;
  const rows = await all(`SELECT r.id, r.player_id, r.gamemode_id, r.prev_tier_id, r.rec_tier_id, r.final_tier_id, r.published_at,
                           p.name AS player_name, p.region, p.discord_tag, g.name AS gamemode_name, u.username AS tester_username
                    FROM test_results r
                    JOIN players p ON p.id = r.player_id
                    LEFT JOIN gamemodes g ON g.id = r.gamemode_id
                    LEFT JOIN users u ON u.id = r.tester_id
                    WHERE r.status='approved'
                    ORDER BY r.published_at DESC LIMIT ? OFFSET ?`, per, (page - 1) * per);
  ok(res, {
    rows: rows.map((r) => ({
      id: r.id, playerId: r.player_id, player: r.player_name, region: r.region, discordTag: r.discord_tag,
      gamemode: r.gamemode_id, gamemodeName: r.gamemode_name, tester: r.tester_username,
      from: r.prev_tier_id, to: r.final_tier_id || r.rec_tier_id, at: r.published_at,
    })),
  }, { total, page, per });
});

/* ---------- announcements ---------- */
publicApi.get('/api/v1/announcements', async (req, res) => {
  const rows = await all(`SELECT a.id, a.title, a.body, a.pinned, a.created_at, u.display AS author, r.name AS author_role
                    FROM announcements a
                    LEFT JOIN users u ON u.id = a.author_id
                    LEFT JOIN user_roles ur ON ur.user_id = a.author_id
                    LEFT JOIN roles r ON r.id = ur.role_id AND r.level = (
                      SELECT MAX(r2.level) FROM user_roles ur2 JOIN roles r2 ON r2.id = ur2.role_id WHERE ur2.user_id = a.author_id)
                    WHERE a.audience='public'
                    ORDER BY a.pinned DESC, a.created_at DESC LIMIT 50`);
  ok(res, { rows: rows.map((r) => ({ ...r, pinned: !!r.pinned })) });
});

/* ---------- queue (public view) ---------- */
publicApi.get('/api/v1/queue', async (req, res) => {
  const open = (await getSetting('queue')).open;
  const gms = await all(`SELECT id, name, icon FROM gamemodes WHERE enabled=1 AND hidden=0 ORDER BY sort_order`);
  const waiting = await all(`SELECT r.id, r.player_name, r.gamemode_id, r.region, r.status, r.requested_at
                       FROM test_requests r WHERE r.status IN ('Waiting','Assigned','Accepted','Testing')
                       ORDER BY r.requested_at ASC LIMIT 100`);
  ok(res, {
    open,
    perGamemode: await Promise.all(gms.map(async (g) => ({
      id: g.id, name: g.name,
      waiting: (await all(`SELECT COUNT(*)::int c FROM test_requests WHERE gamemode_id=? AND status='Waiting'`, g.id))[0].c,
      active: await activeQueueCount(g.id),
    }))),
    waitingList: waiting.map((r) => ({ id: r.id, player: r.player_name, gamemode: r.gamemode_id, region: r.region, status: r.status, requestedAt: r.requested_at })),
  });
});

/* ---------- player-initiated queue actions (public, rate-limited, validated) ---------- */
publicApi.post('/api/v1/queue/request', async (req, res) => {
  await limitBucket(req, 'queue-join', 5, 600);
  return createQueueRequest(req, res, null);
});

/* ---------- OpenAPI 3.1 spec (live) ---------- */
publicApi.get('/api/v1/openapi.json', async (req, res) => {
  const paths = {};
  const spec = [
    ['/api/v1/players', 'get', 'List ranked players (paginated)'],
    ['/api/v1/players/{name}', 'get', 'Full public profile by player name'],
    ['/api/v1/leaderboard', 'get', 'Overall leaderboard (paginated, filters)'],
    ['/api/v1/rankings', 'get', 'Overall leaderboard (alias)'],
    ['/api/v1/search', 'get', 'Player search (partial, case-insensitive)'],
    ['/api/v1/gamemodes', 'get', 'Enabled gamemodes'],
    ['/api/v1/gamemodes/{id}', 'get', 'Gamemode detail with criteria'],
    ['/api/v1/gamemodes/{id}/board', 'get', 'Per-gamemode rankings'],
    ['/api/v1/results', 'get', 'Recently published results'],
    ['/api/v1/queue', 'get', 'Public queue state'],
    ['/api/v1/meta', 'get', 'Platform metadata'],
  ];
  for (const [p, m, d] of spec) {
    paths[p] = { ...(paths[p] || {}), [m]: { summary: d, responses: { 200: { description: 'OK' }, 401: { description: 'Missing/invalid key' }, 403: { description: 'Insufficient scope' }, 429: { description: 'Rate limited' } } } };
  }
  const base = config.publicBaseUrl || `https://${req.headers.host || 'your-app.vercel.app'}`;
  sendOpenApi(res, {
    openapi: '3.1.0',
    info: { title: 'LalaTiers API', version: '1.0.0', description: 'Competitive Minecraft PvP ranking API. Public endpoints expose approved public data only.' },
    servers: [{ url: base }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths,
  });
});
function sendOpenApi(res, spec) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
  res.end(JSON.stringify(spec, null, 2));
}

/* ---------- avatar proxy with cache + procedural fallback ---------- */
publicApi.get('/api/v1/avatar/:name', async (req, res, params) => {
  await limitBucket(req, 'avatar', 120, 60);
  const name = params.name;
  if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) return fail(res, 400, 'Invalid username');
  // cache under the OS temp dir — serverless filesystems only allow /tmp writes
  const cachePath = path.join(cacheDir('avatar'), `${name.toLowerCase()}.png`);
  if (fs.existsSync(cachePath) && now() - fs.statSync(cachePath).mtimeMs < 86_400_000) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
    return res.end(fs.readFileSync(cachePath));
  }
  try {
    const ctrl = AbortSignal.timeout(2500);
    const r = await fetch(`https://mc-heads.net/avatar/${encodeURIComponent(name)}/64`, { signal: ctrl });
    if (r.ok) {
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 0 && buf.length < 1_000_000) {
        fs.writeFileSync(cachePath, buf);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
        return res.end(buf);
      }
    }
  } catch { /* offline or upstream failure → fallback below */ }
  const svg = proceduralHead(name);
  res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
  res.end(svg);
});

/* Procedural pixel-head SVG fallback (port of the original headURI). */
const SKINS = ['#E8B18C', '#C68863', '#8D5A3B', '#F3C9A5', '#6E452B', '#D99B72', '#B4714E'];
const HAIRS = ['#2E1E10', '#4A2F17', '#151515', '#6B4423', '#9C6B30', '#C9A227', '#3A3A3A', '#5E2C1A', '#7B3F00', '#20201E'];
const SHIRTS = ['#8B5CF6', '#38BDF8', '#22C55E', '#EF4444', '#F59E0B', '#E879F9', '#0EA5E9', '#14B8A6', '#F43F5E', '#A3E635'];
const EYES = ['#3B6FE0', '#2E7D32', '#6D4C41', '#512DA8', '#37474F'];
function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function proceduralHead(name) {
  const r = mulberry32(hashStr(String(name)));
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const c = { skin: pick(SKINS), hair: pick(HAIRS), shirt: pick(SHIRTS), eyes: pick(EYES), hairStyle: Math.floor(r() * 4) };
  let cells = '';
  const rect = (x, y, w, h, f) => { cells += `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${f}"/>`; };
  rect(0, 0, 8, 8, c.skin); rect(7, 1, 1, 6, '#00000022');
  if (c.hairStyle === 0) { rect(0, 0, 8, 2, c.hair); rect(0, 2, 1, 2, c.hair); rect(7, 2, 1, 2, c.hair); }
  else if (c.hairStyle === 1) { rect(0, 0, 8, 3, c.hair); rect(1, 3, 6, .6, c.hair); }
  else if (c.hairStyle === 2) { rect(0, 0, 8, 2, c.hair); rect(0, 2, 1, 4, c.hair); rect(7, 2, 1, 4, c.hair); }
  else { rect(0, 0, 8, 1.4, c.hair); rect(2, 1.4, 4, .7, c.hair); rect(0, 1.4, 1, 3, c.hair); rect(7, 1.4, 1, 3, c.hair); }
  rect(2, 4, 1.6, 1.2, '#fff'); rect(4.4, 4, 1.6, 1.2, '#fff');
  rect(2.5, 4.2, .9, .9, c.eyes); rect(4.9, 4.2, .9, .9, c.eyes);
  rect(3, 6.2, 2, .7, '#00000055');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 8 8" shape-rendering="crispEdges">${cells}</svg>`;
}
