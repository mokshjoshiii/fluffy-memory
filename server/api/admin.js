/* LalaTiers — API v1: admin/owner endpoints. Every mutation is permission-checked
   and audit-logged with before/after values. */
import { Router, ok, fail } from '../http.js';
import { all, get, run, tx, getSetting, setSetting } from '../db.js';
import {
  applyManualTier, restoreTier, retireRanking, publishResult, rejectResult,
  requestChanges, httpError, titleFor, rankIndexMap,
} from '../ranking.js';
import { can, effectivePerms, userRoles, userLevel, topRole, canActOnUser } from '../rbac.js';
import { audit } from '../audit.js';
import { validate, s, int, bool, enumOf } from '../validate.js';
import { setPasswordFor, issueResetToken } from '../auth.js';
import { hashPassword, checkPasswordStrength } from '../passwords.js';
import { now, uid, csvOf, randomToken, sha256, pageParams, queryOf } from '../util.js';

export const adminApi = new Router();

async function requireAdmin(req, perm) {
  const u = req.ctx.user;
  if (!u) throw httpError(401, 'Authentication required');
  if (perm && !(await can(u, perm))) throw httpError(403, `Missing permission: ${perm}`);
  return u;
}

/* ================= overview ================= */
adminApi.get('/api/v1/admin/overview', async (req, res) => {
  const u = await requireAdmin(req, 'view_admin_panel');
  ok(res, {
    players: (await get('SELECT COUNT(*)::int c FROM players')).c,
    results: (await get('SELECT COUNT(*)::int c FROM test_results')).c,
    pendingResults: (await get(`SELECT COUNT(*)::int c FROM test_results WHERE status='pending'`)).c,
    testers: (await get(`SELECT COUNT(*)::int c FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.id='tester'`)).c,
    admins: (await get(`SELECT COUNT(DISTINCT ur.user_id)::int c FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.id IN ('owner','admin')`)).c,
    queueWaiting: (await get(`SELECT COUNT(*)::int c FROM test_requests WHERE status='Waiting'`)).c,
    recentAudit: await all('SELECT at, actor_name, action, target, before_value, after_value, reason, outcome FROM audit_logs ORDER BY at DESC LIMIT 8'),
  });
});

/* ================= players ================= */
adminApi.get('/api/v1/admin/players', async (req, res) => {
  await requireAdmin(req, 'view_admin_panel');
  const { page, per } = pageParams(req, { defPer: 12 });
  const q = queryOf(req).get('q')?.trim().toLowerCase() || '';
  // one bulk rank/points map + one bulk tiers fetch instead of per-player scans
  const rankIdx = await rankIndexMap();
  const players = await all('SELECT id, name, region, verified, suspended_testing, created_at, first_test_at, last_test_at FROM players ORDER BY name');
  const ids = players.map((p) => p.id);
  const tiersMap = new Map();
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    for (const t of await all(`SELECT player_id, gamemode_id, tier_id FROM player_tiers WHERE player_id IN (${ph}) AND retired=0 AND tier_id != 'UNR'`, ...ids)) {
      if (!tiersMap.has(t.player_id)) tiersMap.set(t.player_id, []);
      tiersMap.get(t.player_id).push({ gamemode_id: t.gamemode_id, tier_id: t.tier_id });
    }
  }
  const list = players.map((p) => ({
    ...p, verified: !!p.verified, suspendedTesting: !!p.suspended_testing,
    points: rankIdx.get(p.id)?.pts ?? 0, rank: rankIdx.get(p.id)?.rank ?? null, title: titleFor(rankIdx.get(p.id)?.pts ?? 0).name,
    tiers: tiersMap.get(p.id) || [],
  })).filter((p) => !q || p.name.toLowerCase().includes(q))
    .sort((a, b) => b.points - a.points);
  ok(res, { rows: list.slice((page - 1) * per, page * per) }, { total: list.length, page, per });
});

adminApi.post('/api/v1/admin/players', async (req, res) => {
  const u = await requireAdmin(req, 'create_players');
  const body = validate({
    name: s({ min: 2, max: 16, pattern: /^[A-Za-z0-9_]+$/, patternMsg: 'must be a valid Minecraft username' }),
    region: s({ min: 2, max: 12 }),
    verified: bool({ optional: true, default: false }),
    discordTag: s({ min: 0, max: 40, optional: true }),
  }, req.ctx.body);
  if (!(await get('SELECT 1 FROM regions WHERE id=?', body.region))) throw httpError(400, 'Unknown region');
  if (await get('SELECT 1 FROM players WHERE LOWER(name) = LOWER(?)', body.name)) throw httpError(409, 'A player with that name already exists');
  const id = uid('p');
  await tx(async () => {
    await run(`INSERT INTO players (id,name,region,verified,verified_at,discord_tag,created_by,created_at) VALUES (?,?,?,?,?,?,?,?)`,
      id, body.name, body.region, body.verified ? 1 : 0, body.verified ? now() : null, body.discordTag || null, u.id, now());
    await audit(u, 'player.create', `Player ${body.name}`, { after: body.region, ip: req.ctx.ip });
  });
  ok(res, { id });
});

adminApi.delete('/api/v1/admin/players/:id', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_users');
  const p = await get('SELECT * FROM players WHERE id=?', params.id);
  if (!p) throw httpError(404, 'Player not found');
  await tx(async () => {
    await run('UPDATE users SET linked_player_id=NULL WHERE linked_player_id=?', p.id); // the Postgres schema has no FK here
    await run('DELETE FROM players WHERE id=?', p.id); // cascades to tiers/history/results/requests
    await run('DELETE FROM rank_movement WHERE player_id=?', p.id);
    await audit(u, 'player.delete', `Player ${p.name}`, { before: `${p.name} (${p.region})`, after: 'deleted', ip: req.ctx.ip });
  });
  ok(res, { ok: true });
});

adminApi.post('/api/v1/admin/players/:id/suspend', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_users');
  const p = await get('SELECT * FROM players WHERE id=?', params.id);
  if (!p) throw httpError(404, 'Player not found');
  const body = validate({ suspended: bool(), reason: s({ min: 0, max: 300, optional: true }) }, req.ctx.body);
  await tx(async () => {
    await run('UPDATE players SET suspended_testing=? WHERE id=?', body.suspended ? 1 : 0, p.id);
    await audit(u, 'player.suspend', `Player ${p.name}`, {
      before: p.suspended_testing ? 'suspended' : 'active',
      after: body.suspended ? 'suspended' : 'active', reason: body.reason, ip: req.ctx.ip,
    });
  });
  ok(res, { ok: true });
});

/* ================= tier management ================= */
adminApi.post('/api/v1/admin/tiers/override', async (req, res) => {
  const u = await requireAdmin(req, 'override_tiers');
  const body = validate({
    playerId: s({ min: 2, max: 64 }),
    gmId: s({ min: 2, max: 40 }),
    tierId: s({ min: 2, max: 4 }),
    reason: s({ min: 3, max: 500 }),
  }, req.ctx.body);
  if (!(await get('SELECT 1 FROM players WHERE id=?', body.playerId))) throw httpError(404, 'Player not found');
  if (!(await get('SELECT 1 FROM gamemodes WHERE id=?', body.gmId))) throw httpError(404, 'Gamemode not found');
  const out = await applyManualTier(body.playerId, body.gmId, body.tierId, u, body.reason, { reqId: null });
  ok(res, out);
});

adminApi.post('/api/v1/admin/tiers/restore', async (req, res) => {
  const u = await requireAdmin(req, 'restore_records');
  const body = validate({
    playerId: s({ min: 2, max: 64 }),
    gmId: s({ min: 2, max: 40 }),
    reason: s({ min: 3, max: 500 }),
  }, req.ctx.body);
  ok(res, await restoreTier(body.playerId, body.gmId, u, body.reason));
});

adminApi.post('/api/v1/admin/tiers/retire', async (req, res) => {
  const u = await requireAdmin(req, 'remove_rankings');
  const body = validate({
    playerId: s({ min: 2, max: 64 }),
    gmId: s({ min: 2, max: 40 }),
    reason: s({ min: 3, max: 500 }),
  }, req.ctx.body);
  ok(res, await retireRanking(body.playerId, body.gmId, u, body.reason));
});

/* ================= result review ================= */
adminApi.get('/api/v1/admin/results', async (req, res) => {
  const u = await requireAdmin(req, 'view_admin_panel');
  const status = queryOf(req).get('status') || 'pending';
  const rows = await all(`SELECT r.*, p.name AS player_name, g.name AS gamemode_name, u.username AS tester_username
                    FROM test_results r
                    LEFT JOIN players p ON p.id = r.player_id
                    LEFT JOIN gamemodes g ON g.id = r.gamemode_id
                    LEFT JOIN users u ON u.id = r.tester_id
                    WHERE r.status = ?
                    ORDER BY r.submitted_at DESC LIMIT 100`, status);
  const canNotes = await can(u, 'view_notes');
  ok(res, {
    rows: await Promise.all(rows.map(async (r) => ({
      id: r.id, player: r.player_name, gamemode: r.gamemode_id, gamemodeName: r.gamemode_name,
      tester: r.tester_username, from: r.prev_tier_id, recommended: r.rec_tier_id, final: r.final_tier_id,
      suggestion: r.suggestion_tier, suggestionAvg: r.suggestion_avg, deviationNote: r.deviation_note,
      rounds: [r.rounds_won, r.rounds_lost], feedback: r.public_feedback,
      staffNotes: canNotes ? (r.staff_notes || '') : undefined,
      status: r.status, submittedAt: r.submitted_at,
      rejectionReason: r.rejection_reason, changeNote: r.change_note,
      scores: await all('SELECT criterion_id, score FROM result_scores WHERE result_id=?', r.id),
    }))),
  });
});

adminApi.post('/api/v1/admin/results/:id/approve', async (req, res, params) => {
  const u = await requireAdmin(req, 'approve_results');
  const body = validate({
    tierOverride: s({ min: 2, max: 4, optional: true }),
    justification: s({ min: 0, max: 500, optional: true }),
  }, req.ctx.body);
  if (body.tierOverride && !(await get('SELECT 1 FROM tiers WHERE id=?', body.tierOverride))) throw httpError(400, 'Unknown override tier');
  const out = await publishResult(params.id, u, { tierOverride: body.tierOverride, justification: body.justification, ip: req.ctx.ip });
  ok(res, out);
});

adminApi.post('/api/v1/admin/results/:id/reject', async (req, res, params) => {
  const u = await requireAdmin(req, 'reject_results');
  const body = validate({ reason: s({ min: 3, max: 500 }) }, req.ctx.body);
  ok(res, await rejectResult(params.id, u, body.reason));
});

adminApi.post('/api/v1/admin/results/:id/changes', async (req, res, params) => {
  const u = await requireAdmin(req, 'approve_results');
  const body = validate({ note: s({ min: 3, max: 500 }) }, req.ctx.body);
  ok(res, await requestChanges(params.id, u, body.note));
});

/* ================= accounts ================= */
adminApi.get('/api/v1/admin/accounts', async (req, res) => {
  const u = await requireAdmin(req, 'view_admin_panel');
  const accounts = await all('SELECT id, username, display, status, totp_enabled, created_at, last_login_at FROM users ORDER BY created_at ASC');
  ok(res, {
    accounts: await Promise.all(accounts.map(async (a) => ({
      ...a, totpEnabled: !!a.totp_enabled,
      roles: (await userRoles(a.id)).map((r) => r.id),
      level: await userLevel(a),
    }))),
    myId: u.id,
  });
});

adminApi.post('/api/v1/admin/accounts', async (req, res) => {
  const u = await requireAdmin(req, 'manage_users');
  const body = validate({
    username: s({ min: 3, max: 24, pattern: /^[A-Za-z0-9_-]+$/, patternMsg: 'letters, digits, - and _ only' }),
    display: s({ min: 0, max: 24, optional: true }),
    password: s({ min: 8, max: 128 }),
    role: enumOf(['admin', 'tester']),
    gamemodes: s({ min: 0, max: 500, optional: true }),
    regions: s({ min: 0, max: 200, optional: true }),
    maxTier: s({ min: 2, max: 4, optional: true }),
  }, req.ctx.body);
  if (body.role === 'admin' && !(await can(u, 'manage_owner')) && (await topRole(u)) !== 'owner') {
    // only owners mint admins unless explicitly permitted
    throw httpError(403, 'Only owners can create admin accounts');
  }
  if (await get('SELECT 1 FROM users WHERE LOWER(username) = LOWER(?)', body.username)) throw httpError(409, 'That ID already exists');
  const pwError = checkPasswordStrength(body.password);
  if (pwError) throw httpError(400, pwError);
  const id = uid('u');
  await tx(async () => {
    await run(`INSERT INTO users (id,username,display,password_hash,status,created_at) VALUES (?,?,?,?,'active',?)`,
      id, body.username, body.display || body.username, hashPassword(body.password), now());
    await run('INSERT INTO user_roles (user_id,role_id) VALUES (?,?) ON CONFLICT (user_id,role_id) DO NOTHING', id, body.role);
    if (body.role === 'tester') {
      const aid = uid('ta');
      await run(`INSERT INTO tester_assignments (id,user_id,max_tier_id,requires_approval,can_edit_published,can_create_players,can_view_notes,max_assigned)
           VALUES (?,?,?,1,0,1,0,5)`, aid, id, body.maxTier || 'LT3');
      for (const g of (body.gamemodes || '').split(',').map((x) => x.trim()).filter(Boolean)) {
        await run('INSERT INTO tester_assignments_gamemodes (assignment_id,gamemode_id) VALUES (?,?) ON CONFLICT (assignment_id,gamemode_id) DO NOTHING', aid, g);
      }
      for (const r of (body.regions || 'EU').split(',').map((x) => x.trim()).filter(Boolean)) {
        await run('INSERT INTO tester_assignments_regions (assignment_id,region_id) VALUES (?,?) ON CONFLICT (assignment_id,region_id) DO NOTHING', aid, r);
      }
    }
    await audit(u, 'user.create', `Account: ${body.username}`, { after: body.role, ip: req.ctx.ip });
  });
  ok(res, { id });
});

adminApi.post('/api/v1/admin/accounts/:id/password', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_users');
  const body = validate({ password: s({ min: 8, max: 128 }), confirm: s({ min: 8, max: 128 }) }, req.ctx.body);
  if (body.password !== body.confirm) throw httpError(400, 'Passwords do not match');
  const target = await get('SELECT * FROM users WHERE id=?', params.id);
  if (!target) throw httpError(404, 'Account not found');
  if (!(await canActOnUser(u, target))) throw httpError(403, 'Escalation guard: this account outranks you');
  ok(res, await setPasswordFor(target, body.password, u, { ip: req.ctx.ip }));
});

adminApi.post('/api/v1/admin/accounts/:id/reset-token', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_users');
  const target = await get('SELECT * FROM users WHERE id=?', params.id);
  if (!target) throw httpError(404, 'Account not found');
  if (!(await canActOnUser(u, target))) throw httpError(403, 'Escalation guard: this account outranks you');
  ok(res, { token: await issueResetToken(target, u, { ip: req.ctx.ip }) });
});

adminApi.post('/api/v1/admin/accounts/:id/suspend', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_users');
  const target = await get('SELECT * FROM users WHERE id=?', params.id);
  if (!target) throw httpError(404, 'Account not found');
  const body = validate({ suspended: bool(), reason: s({ min: 0, max: 300, optional: true }) }, req.ctx.body);
  if (target.id === u.id) throw httpError(409, 'You cannot suspend your own account while signed in');
  const targetRoles = await userRoles(target.id);
  if (body.suspended && targetRoles.some((r) => r.id === 'owner')) throw httpError(403, 'Owner accounts cannot be suspended');
  if (body.suspended && targetRoles.some((r) => r.id === 'admin')) {
    const activeAdmins = (await all(`SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
                              WHERE r.id='admin' AND u.status='active' AND u.id != ?`, target.id)).length;
    const owners = (await get(`SELECT COUNT(*)::int c FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.id='owner'`)).c;
    if (!activeAdmins && !owners) throw httpError(409, 'Cannot suspend the last active admin account');
  }
  await tx(async () => {
    await run('UPDATE users SET status=?, suspend_reason=? WHERE id=?', body.suspended ? 'suspended' : 'active', body.reason ?? null, target.id);
    if (body.suspended) {
      await run('UPDATE sessions SET revoked_at=?, revoked_reason=? WHERE user_id=? AND revoked_at IS NULL', now(), 'account suspended', target.id);
    }
    await audit(u, body.suspended ? 'user.suspend' : 'user.reactivate', `Account: ${target.username}`, {
      before: target.status, after: body.suspended ? 'suspended' : 'active', reason: body.reason, ip: req.ctx.ip,
    });
  });
  ok(res, { ok: true });
});

adminApi.delete('/api/v1/admin/accounts/:id', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_users');
  const target = await get('SELECT * FROM users WHERE id=?', params.id);
  if (!target) throw httpError(404, 'Account not found');
  if (target.id === u.id) throw httpError(409, 'You cannot delete your own account while signed in');
  const targetRoles = await userRoles(target.id);
  if (targetRoles.some((r) => r.id === 'owner')) throw httpError(403, 'Owner accounts cannot be deleted');
  if (targetRoles.some((r) => r.id === 'admin')) {
    const others = (await all(`SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id
                        WHERE r.id='admin' AND u.status='active' AND u.id != ?`, target.id)).length;
    const owners = (await get(`SELECT COUNT(*)::int c FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.id='owner'`)).c;
    if (!others && !owners) throw httpError(409, 'Cannot remove the last active admin account');
  }
  await tx(async () => {
    await run('DELETE FROM users WHERE id=?', target.id);
    await audit(u, 'user.delete', `Account: ${target.username}`, { ip: req.ctx.ip });
  });
  ok(res, { ok: true });
});

/* ================= tester assignments ================= */
adminApi.post('/api/v1/admin/accounts/:id/assignments', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_testers');
  const target = await get('SELECT * FROM users WHERE id=?', params.id);
  if (!target) throw httpError(404, 'Account not found');
  if (!(await userRoles(target.id)).some((r) => r.id === 'tester')) throw httpError(409, 'Account is not a tester');
  const body = validate({
    gamemodes: s({ min: 0, max: 500 }),
    regions: s({ min: 0, max: 200 }),
    maxTier: s({ min: 2, max: 4 }),
    requiresApproval: bool({ optional: true, default: true }),
    canEditPublished: bool({ optional: true, default: false }),
    canCreatePlayers: bool({ optional: true, default: true }),
    canViewNotes: bool({ optional: true, default: false }),
    maxAssigned: int({ min: 1, max: 50, optional: true, default: 5 }),
  }, req.ctx.body);
  const gms = body.gamemodes.split(',').map((x) => x.trim()).filter(Boolean);
  const regions = body.regions.split(',').map((x) => x.trim()).filter(Boolean);
  for (const g of gms) if (!(await get('SELECT 1 FROM gamemodes WHERE id=?', g))) throw httpError(400, `Unknown gamemode: ${g}`);
  for (const r of regions) if (!(await get('SELECT 1 FROM regions WHERE id=?', r))) throw httpError(400, `Unknown region: ${r}`);
  if (!(await get('SELECT 1 FROM tiers WHERE id=?', body.maxTier))) throw httpError(400, 'Unknown tier');
  await tx(async () => {
    const existing = await get('SELECT id FROM tester_assignments WHERE user_id=?', target.id);
    const aid = existing?.id ?? uid('ta');
    if (!existing) await run('INSERT INTO tester_assignments (id,user_id,max_tier_id) VALUES (?,?,?)', aid, target.id, body.maxTier);
    await run(`UPDATE tester_assignments SET max_tier_id=?, requires_approval=?, can_edit_published=?, can_create_players=?, can_view_notes=?, max_assigned=? WHERE id=?`,
      body.maxTier, body.requiresApproval ? 1 : 0, body.canEditPublished ? 1 : 0, body.canCreatePlayers ? 1 : 0, body.canViewNotes ? 1 : 0, body.maxAssigned, aid);
    await run('DELETE FROM tester_assignments_gamemodes WHERE assignment_id=?', aid);
    await run('DELETE FROM tester_assignments_regions WHERE assignment_id=?', aid);
    for (const g of gms) await run('INSERT INTO tester_assignments_gamemodes (assignment_id,gamemode_id) VALUES (?,?) ON CONFLICT (assignment_id,gamemode_id) DO NOTHING', aid, g);
    for (const r of regions) await run('INSERT INTO tester_assignments_regions (assignment_id,region_id) VALUES (?,?) ON CONFLICT (assignment_id,region_id) DO NOTHING', aid, r);
    await audit(u, 'tester.assignments', `Tester: ${target.username}`, {
      after: JSON.stringify({ gamemodes: gms, regions, maxTier: body.maxTier, requiresApproval: body.requiresApproval }),
      ip: req.ctx.ip,
    });
  });
  ok(res, { ok: true });
});

/* ================= audit log ================= */
adminApi.get('/api/v1/admin/audit', async (req, res) => {
  await requireAdmin(req, 'view_audit');
  const qp = queryOf(req);
  const q = String(qp.get('q') || '').trim().toLowerCase();
  const action = String(qp.get('action') || '').trim();
  const { page, per } = pageParams(req, { defPer: 30, maxPer: 100 });
  let sql = 'SELECT at, actor_id, actor_name, action, target, target_type, before_value, after_value, reason, outcome, request_id FROM audit_logs';
  const where = [], args = [];
  if (action) { where.push('action LIKE ?'); args.push(`${action}%`); }
  if (q) { where.push("(LOWER(actor_name) LIKE ? OR LOWER(target) LIKE ? OR LOWER(action) LIKE ?)"); const like = `%${q}%`; args.push(like, like, like); }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  const total = (await get(`SELECT COUNT(*)::int c FROM (${sql}) AS sub`, ...args)).c;
  sql += ' ORDER BY at DESC LIMIT ? OFFSET ?';
  args.push(per, (page - 1) * per);
  ok(res, { rows: await all(sql, ...args) }, { total, page, per });
});

/* ================= announcements ================= */
adminApi.get('/api/v1/admin/announcements', async (req, res) => {
  await requireAdmin(req, 'view_admin_panel');
  ok(res, {
    rows: (await all(`SELECT a.id, a.title, a.body, a.audience, a.pinned, a.created_at, u.display AS author
               FROM announcements a LEFT JOIN users u ON u.id=a.author_id
               ORDER BY a.pinned DESC, a.created_at DESC LIMIT 100`)).map((r) => ({ ...r, pinned: !!r.pinned })),
  });
});

adminApi.post('/api/v1/admin/announcements', async (req, res) => {
  const u = await requireAdmin(req, 'manage_announcements');
  const body = validate({
    title: s({ min: 3, max: 120 }),
    body: s({ min: 3, max: 4000 }),
    audience: enumOf(['public', 'staff']),
    pinned: bool({ optional: true, default: false }),
  }, req.ctx.body);
  const id = uid('an');
  await tx(async () => {
    await run('INSERT INTO announcements (id,title,body,audience,pinned,author_id,created_at) VALUES (?,?,?,?,?,?,?)',
      id, body.title, body.body, body.audience, body.pinned ? 1 : 0, u.id, now());
    await audit(u, 'announcement.create', `Announcement: ${body.title}`, { ip: req.ctx.ip });
  });
  ok(res, { id });
});

adminApi.patch('/api/v1/admin/announcements/:id', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_announcements');
  const a = await get('SELECT * FROM announcements WHERE id=?', params.id);
  if (!a) throw httpError(404, 'Announcement not found');
  const body = validate({
    title: s({ min: 3, max: 120, optional: true }),
    body: s({ min: 3, max: 4000, optional: true }),
    audience: enumOf(['public', 'staff'], { optional: true }),
    pinned: bool({ optional: true }),
  }, req.ctx.body);
  await tx(async () => {
    await run('UPDATE announcements SET title=?, body=?, audience=?, pinned=?, updated_at=? WHERE id=?',
      body.title ?? a.title, body.body ?? a.body, body.audience ?? a.audience,
      body.pinned != null ? (body.pinned ? 1 : 0) : a.pinned, now(), a.id);
    await audit(u, 'announcement.update', `Announcement: ${body.title ?? a.title}`, { before: a.title, ip: req.ctx.ip });
  });
  ok(res, { ok: true });
});

adminApi.delete('/api/v1/admin/announcements/:id', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_announcements');
  const a = await get('SELECT * FROM announcements WHERE id=?', params.id);
  if (!a) throw httpError(404, 'Announcement not found');
  await tx(async () => {
    await run('DELETE FROM announcements WHERE id=?', a.id);
    await audit(u, 'announcement.delete', `Announcement: ${a.title}`, { ip: req.ctx.ip });
  });
  ok(res, { ok: true });
});

/* ================= gamemodes ================= */
adminApi.patch('/api/v1/admin/gamemodes/:id', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_gamemodes');
  const gm = await get('SELECT * FROM gamemodes WHERE id=?', params.id);
  if (!gm) throw httpError(404, 'Gamemode not found');
  const body = validate({
    name: s({ min: 2, max: 40, optional: true }),
    description: s({ min: 0, max: 500, optional: true }),
    method: s({ min: 0, max: 500, optional: true }),
    rules: s({ min: 0, max: 2000, optional: true }),
    enabled: bool({ optional: true }),
    hidden: bool({ optional: true }),
    retestCooldownDays: int({ min: 0, max: 365, optional: true }),
    criteria: s({ min: 0, max: 1000, optional: true }), // "label|weight" per line
  }, req.ctx.body);
  await tx(async () => {
    await run(`UPDATE gamemodes SET name=?, description=?, method=?, rules=?, enabled=?, hidden=?, retest_cooldown_days=? WHERE id=?`,
      body.name ?? gm.name, body.description ?? gm.description, body.method ?? gm.method,
      body.rules != null ? JSON.stringify(body.rules.split('\n').map((x) => x.trim()).filter(Boolean)) : gm.rules,
      body.enabled != null ? (body.enabled ? 1 : 0) : gm.enabled,
      body.hidden != null ? (body.hidden ? 1 : 0) : gm.hidden,
      body.retestCooldownDays != null ? body.retestCooldownDays : gm.retest_cooldown_days,
      gm.id);
    if (body.criteria != null) {
      await run('DELETE FROM gamemode_criteria WHERE gamemode_id=?', gm.id);
      for (const line of body.criteria.split('\n').map((x) => x.trim()).filter(Boolean)) {
        const [label, weight] = line.split('|');
        const id = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 32);
        if (!id) continue;
        await run('INSERT INTO gamemode_criteria (gamemode_id,criterion_id,label,weight) VALUES (?,?,?,?) ON CONFLICT (gamemode_id,criterion_id) DO NOTHING', gm.id, id, label.trim(), parseFloat(weight) || 1);
      }
    }
    await audit(u, 'gamemode.update', `Gamemode: ${body.name ?? gm.name}`, {
      before: JSON.stringify({ enabled: !!gm.enabled, cooldown: gm.retest_cooldown_days }),
      after: JSON.stringify({ enabled: body.enabled ?? !!gm.enabled, cooldown: body.retestCooldownDays ?? gm.retest_cooldown_days }),
      ip: req.ctx.ip,
    });
  });
  ok(res, { ok: true });
});

/* ================= settings ================= */
adminApi.get('/api/v1/admin/settings', async (req, res) => {
  await requireAdmin(req, 'manage_settings');
  ok(res, {
    platform: await getSetting('platform'),
    scoring: await getSetting('scoring'),
    queue: await getSetting('queue'),
    security: await getSetting('security'),
    maintenance: await getSetting('maintenance'),
    flags: await getSetting('flags'),
    tiers: await all('SELECT id,label,points FROM tiers ORDER BY sort_order'),
    regions: await all('SELECT id,name FROM regions ORDER BY id'),
    seasons: await all('SELECT id,name,start_at,end_at,is_current FROM seasons ORDER BY start_at'),
  });
});

adminApi.patch('/api/v1/admin/settings', async (req, res) => {
  const u = await requireAdmin(req, 'manage_settings');
  const body = validate({
    platform: s({ min: 0, max: 2000, optional: true }),   // JSON-encoded patch objects
    scoring: s({ min: 0, max: 2000, optional: true }),
    queue: s({ min: 0, max: 200, optional: true }),
    security: s({ min: 0, max: 200, optional: true }),
    maintenance: s({ min: 0, max: 200, optional: true }),
    flags: s({ min: 0, max: 500, optional: true }),
    tierPoints: s({ min: 0, max: 500, optional: true }),   // JSON {HT1:60,...}
    newRegion: s({ min: 0, max: 80, optional: true }),     // JSON {id,name}
    newSeason: s({ min: 0, max: 300, optional: true }),    // JSON {name,start,end}
  }, req.ctx.body);
  return tx(async () => {
    const applyJson = async (key, raw, guard) => {
      if (raw == null) return;
      let patch;
      try { patch = JSON.parse(raw); } catch { throw httpError(400, `${key}: invalid JSON`); }
      if (typeof patch !== 'object' || Array.isArray(patch)) throw httpError(400, `${key}: must be an object`);
      const current = await getSetting(key);
      const merged = { ...current, ...patch };
      await guard?.(merged);
      await setSetting(key, merged);
      await audit(u, 'settings.update', key, { before: JSON.stringify(current), after: JSON.stringify(merged), ip: req.ctx.ip });
    };
    await applyJson('platform', body.platform);
    await applyJson('scoring', body.scoring, async (m) => {
      if (!['current', 'peak'].includes(m.overallMode)) throw httpError(400, 'scoring.overallMode must be current or peak');
      if (!(m.defaultRetestCooldownDays >= 0 && m.defaultRetestCooldownDays <= 365)) throw httpError(400, 'scoring.defaultRetestCooldownDays out of range');
    });
    await applyJson('queue', body.queue, async (m) => { if (typeof m.open !== 'boolean') throw httpError(400, 'queue.open must be boolean'); });
    await applyJson('security', body.security);
    await applyJson('flags', body.flags);
    if (body.maintenance != null) {
      // dedicated permission + confirm handled client-side; value enforced here
      if (!(await can(u, 'maintenance_mode'))) throw httpError(403, 'Missing permission: maintenance_mode');
      let patch;
      try { patch = JSON.parse(body.maintenance); } catch { throw httpError(400, 'maintenance: invalid JSON'); }
      if (typeof patch.enabled !== 'boolean') throw httpError(400, 'maintenance.enabled must be boolean');
      await setSetting('maintenance', { enabled: patch.enabled });
      await audit(u, 'settings.maintenance', 'Maintenance mode', { after: String(patch.enabled), ip: req.ctx.ip });
    }
    if (body.tierPoints != null) {
      let patch;
      try { patch = JSON.parse(body.tierPoints); } catch { throw httpError(400, 'tierPoints: invalid JSON'); }
      for (const [id, pts] of Object.entries(patch)) {
        const t = await get('SELECT * FROM tiers WHERE id=?', id);
        if (!t) throw httpError(400, `Unknown tier ${id}`);
        if (!Number.isInteger(pts) || pts < 0 || pts > 1000) throw httpError(400, `Invalid points for ${id}`);
        await run('UPDATE tiers SET points=? WHERE id=?', pts, id);
      }
      await audit(u, 'settings.update', 'Tier point values', { after: JSON.stringify(patch), ip: req.ctx.ip });
    }
    if (body.newRegion != null) {
      let r;
      try { r = JSON.parse(body.newRegion); } catch { throw httpError(400, 'newRegion: invalid JSON'); }
      if (!/^[A-Z0-9]{2,6}$/.test(String(r.id))) throw httpError(400, 'Region id must be 2-6 uppercase letters/digits');
      if (await get('SELECT 1 FROM regions WHERE id=?', r.id)) throw httpError(409, 'Region ID exists');
      await run('INSERT INTO regions (id,name) VALUES (?,?)', r.id, String(r.name || r.id).slice(0, 40));
      await audit(u, 'settings.regions', `Region ${r.id} added`, { ip: req.ctx.ip });
    }
    if (body.newSeason != null) {
      let sn;
      try { sn = JSON.parse(body.newSeason); } catch { throw httpError(400, 'newSeason: invalid JSON'); }
      const start = Date.parse(sn.start), end = Date.parse(sn.end);
      if (!(start < end)) throw httpError(400, 'Season end must be after start');
      const id = 's' + ((await get('SELECT COUNT(*)::int c FROM seasons')).c + 1);
      await run('INSERT INTO seasons (id,name,start_at,end_at,is_current) VALUES (?,?,?,?,0)', id, String(sn.name).slice(0, 60), start, end);
      await audit(u, 'settings.seasons', `Season ${sn.name} created`, { ip: req.ctx.ip });
    }
    ok(res, { ok: true });
  });
});

/* ================= API keys ================= */
adminApi.get('/api/v1/admin/keys', async (req, res) => {
  await requireAdmin(req, 'manage_api_keys');
  ok(res, {
    keys: await all('SELECT id,name,prefix,scopes,status,created_at,last_used_at,rotated_at,note FROM api_keys ORDER BY created_at DESC'),
  });
});

adminApi.post('/api/v1/admin/keys', async (req, res) => {
  const u = await requireAdmin(req, 'manage_api_keys');
  const body = validate({
    name: s({ min: 3, max: 60 }),
    scopes: s({ min: 3, max: 200 }),
    note: s({ min: 0, max: 300, optional: true }),
  }, req.ctx.body);
  const scopes = body.scopes.split(',').map((x) => x.trim()).filter(Boolean);
  const allowed = ['public:read', 'queue:read'];
  if (!scopes.length || scopes.some((x) => !allowed.includes(x))) {
    throw httpError(400, `Scopes must be a comma-separated subset of: ${allowed.join(', ')} (queue:write and events:write are reserved for the future Minecraft integration)`);
  }
  const secret = `ltk_${randomToken(24)}`;
  const id = uid('k');
  await tx(async () => {
    await run(`INSERT INTO api_keys (id,name,token_hash,prefix,scopes,status,created_by,created_at,note) VALUES (?,?,?,?,?,'active',?,?,?)`,
      id, body.name, sha256(secret), secret.slice(0, 12), JSON.stringify(scopes), u.id, now(), body.note ?? null);
    await audit(u, 'apikey.create', `API key: ${body.name}`, { after: scopes.join(','), ip: req.ctx.ip });
  });
  ok(res, { id, secret }); // full secret shown exactly once
});

adminApi.delete('/api/v1/admin/keys/:id', async (req, res, params) => {
  const u = await requireAdmin(req, 'manage_api_keys');
  const key = await get('SELECT * FROM api_keys WHERE id=?', params.id);
  if (!key) throw httpError(404, 'Key not found');
  await tx(async () => {
    await run("UPDATE api_keys SET status='revoked', rotated_at=? WHERE id=?", now(), key.id);
    await audit(u, 'apikey.revoke', `API key: ${key.name}`, { ip: req.ctx.ip });
  });
  ok(res, { ok: true });
});

/* ================= data operations ================= */
adminApi.post('/api/v1/admin/demo/wipe', async (req, res) => {
  const u = await requireAdmin(req, 'manage_owner');
  const body = validate({ confirm: s({ min: 1, max: 20 }) }, req.ctx.body);
  if (body.confirm !== 'REMOVE') throw httpError(400, 'Type REMOVE to confirm');
  const n = (await get('SELECT COUNT(*)::int c FROM players')).c;
  await tx(async () => {
    await run('UPDATE users SET linked_player_id=NULL WHERE linked_player_id IS NOT NULL');
    await run('DELETE FROM players'); // cascades
    await run('DELETE FROM rank_movement');
    await audit(u, 'data.demo_remove', `Removed ${n} players — leaderboard & panels cleared`, { before: String(n), after: '0', ip: req.ctx.ip });
  });
  ok(res, { removed: n });
});

adminApi.post('/api/v1/admin/content/clear', async (req, res) => {
  const u = await requireAdmin(req, 'manage_owner');
  const body = validate({ confirm: s({ min: 1, max: 20 }) }, req.ctx.body);
  if (body.confirm !== 'CLEAR') throw httpError(400, 'Type CLEAR to confirm');
  await tx(async () => {
    await run('DELETE FROM announcements');
    await run('DELETE FROM notifications');
    await audit(u, 'data.demo_remove', 'Cleared announcements & notifications', { ip: req.ctx.ip });
  });
  ok(res, { ok: true });
});

/* ================= CSV exports (formula-injection safe) ================= */
adminApi.get('/api/v1/admin/export/:what.csv', async (req, res, params) => {
  const u = await requireAdmin(req, 'export_data');
  const what = params.what;
  let rows;
  if (what === 'players') {
    const rankIdx = await rankIndexMap();
    rows = [['rank', 'name', 'region', 'verified', 'points', 'title', 'tiers']];
    const players = await all('SELECT id, name, region, verified FROM players');
    const ids = players.map((p) => p.id);
    const tierRows = ids.length ? await all(`SELECT player_id, gamemode_id || ':' || tier_id AS t FROM player_tiers WHERE player_id IN (${ids.map(() => '?').join(',')}) AND retired=0 AND tier_id != 'UNR'`, ...ids) : [];
    const tiersOf = new Map();
    for (const t of tierRows) {
      if (!tiersOf.has(t.player_id)) tiersOf.set(t.player_id, []);
      tiersOf.get(t.player_id).push(t.t);
    }
    for (const p of players) {
      const pts = rankIdx.get(p.id)?.pts ?? 0;
      rows.push([rankIdx.get(p.id)?.rank ?? '', p.name, p.region, p.verified ? 'yes' : 'no', pts, titleFor(pts).name,
        (tiersOf.get(p.id) || []).join(' ')]);
    }
  } else if (what === 'audit') {
    rows = [['time', 'actor', 'action', 'target', 'before', 'after', 'reason', 'outcome']];
    for (const a of await all('SELECT * FROM audit_logs ORDER BY at DESC LIMIT 5000')) {
      rows.push([new Date(a.at).toISOString(), a.actor_name, a.action, a.target, a.before_value ?? '', a.after_value ?? '', a.reason ?? '', a.outcome]);
    }
  } else if (what === 'results') {
    rows = [['id', 'published', 'player', 'gamemode', 'tester', 'from', 'to', 'final', 'status']];
    for (const r of await all(`SELECT r.*, p.name AS player_name, g.name AS gamemode_name, u.username AS tester_name FROM test_results r
                         LEFT JOIN players p ON p.id=r.player_id LEFT JOIN gamemodes g ON g.id=r.gamemode_id LEFT JOIN users u ON u.id=r.tester_id
                         ORDER BY COALESCE(r.published_at, r.submitted_at, r.created_at) DESC LIMIT 5000`)) {
      rows.push([r.id, r.published_at ? new Date(r.published_at).toISOString() : '', r.player_name, r.gamemode_name, r.tester_name, r.prev_tier_id, r.rec_tier_id, r.final_tier_id ?? '', r.status]);
    }
  } else if (what === 'queue') {
    rows = [['id', 'player', 'gamemode', 'region', 'status', 'requested_at', 'claimed_by']];
    for (const r of await all(`SELECT r.*, p.name AS player_name, g.name AS gamemode_name FROM test_requests r
                         LEFT JOIN players p ON p.id=r.player_id LEFT JOIN gamemodes g ON g.id=r.gamemode_id ORDER BY r.requested_at DESC LIMIT 5000`)) {
      rows.push([r.id, r.player_name, r.gamemode_name, r.region, r.status, new Date(r.requested_at).toISOString(), r.claimed_by ?? '']);
    }
  } else if (what === 'staff') {
    await requireAdmin(req, 'view_audit');
    rows = [['username', 'display', 'roles', 'status', '2fa', 'gamemodes', 'regions', 'max_tier']];
    for (const a of await all('SELECT id, username, display, status, totp_enabled FROM users')) {
      const ta = await get('SELECT * FROM tester_assignments WHERE user_id=?', a.id);
      rows.push([a.username, a.display, (await userRoles(a.id)).map((r) => r.id).join(','), a.status, a.totp_enabled ? 'yes' : 'no',
        ta ? (await all('SELECT gamemode_id FROM tester_assignments_gamemodes WHERE assignment_id=?', ta.id)).map((x) => x.gamemode_id).join(',') : '',
        ta ? (await all('SELECT region_id FROM tester_assignments_regions WHERE assignment_id=?', ta.id)).map((x) => x.region_id).join(',') : '',
        ta?.max_tier_id ?? '']);
    }
  } else {
    throw httpError(404, 'Unknown export');
  }
  await audit(u, 'data.export', `CSV export: ${what}`, { ip: req.ctx.ip });
  const stamp = new Date().toISOString().slice(0, 10);
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="lalatiers-${what}-${stamp}.csv"`,
    'Cache-Control': 'no-store',
  });
  res.end(csvOf(rows));
});
