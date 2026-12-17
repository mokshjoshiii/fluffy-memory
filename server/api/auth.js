/* LalaTiers — API v1: authentication & session endpoints. */
import { Router, ok, fail, limitBucket } from '../http.js';
import { login, safeUser, changeOwnPassword, enrollTotp, verifyTotpEnrollment, disableTotp } from '../auth.js';
import { effectivePerms, userRoles } from '../rbac.js';
import { destroySession, clearCookieHeader, cookieHeader, revokeSessionById, revokeAllForUser } from '../sessions.js';
import { audit } from '../audit.js';
import { validate, s } from '../validate.js';
import { config } from '../config.js';
import { get, all as dbAll, run } from '../db.js';
import { now } from '../util.js';

export const authApi = new Router();

authApi.post('/api/v1/auth/login', async (req, res) => {
  // dedicated login rate limit on top of the global API bucket
  await limitBucket(req, 'login', config.loginRateLimit, config.loginRateWindow);
  const body = validate({
    username: s({ min: 1, max: 40 }),
    password: s({ min: 1, max: 128 }),
    code: s({ min: 0, max: 10, optional: true }),
  }, req.ctx.body);
  const result = await login(body, { ip: req.ctx.ip, userAgent: req.headers['user-agent'] });
  const perms = [...(await effectivePerms(result.user))];
  const roles = (await userRoles(result.user.id)).map((r) => ({ id: r.id, name: r.name, level: r.level }));
  res.setHeader('Set-Cookie', cookieHeader(result.session.token, { maxAgeSec: config.sessionTtlHours * 3600 }));
  await audit(result.user, 'auth.login', 'Signed in', { ip: req.ctx.ip });
  ok(res, { user: safeUser(result.user), roles, perms, csrf: result.csrf });
});

authApi.post('/api/v1/auth/logout', async (req, res) => {
  const id = await destroySession(req);
  if (req.ctx.user && id) await audit(req.ctx.user, 'auth.logout', `Session ${id.slice(0, 12)}`);
  res.setHeader('Set-Cookie', clearCookieHeader());
  ok(res, { ok: true });
});

authApi.get('/api/v1/auth/me', async (req, res) => {
  const u = req.ctx.user;
  if (!u) return fail(res, 401, 'Not signed in');
  ok(res, {
    user: safeUser(u),
    roles: (await userRoles(u.id)).map((r) => ({ id: r.id, name: r.name, level: r.level })),
    perms: [...(await effectivePerms(u))],
    csrf: req.ctx.csrf,
  });
});

authApi.patch('/api/v1/auth/me', async (req, res) => {
  const u = req.ctx.user;
  if (!u) return fail(res, 401, 'Not signed in');
  const body = validate({ display: s({ min: 1, max: 24 }) }, req.ctx.body);
  if (body.display === u.display) return ok(res, { ok: true, unchanged: true });
  await run('UPDATE users SET display=? WHERE id=?', body.display, u.id);
  await audit(u, 'user.update', `Display name: ${u.display}`, { before: u.display, after: body.display });
  ok(res, { ok: true, display: body.display });
});

authApi.post('/api/v1/auth/change-password', async (req, res) => {
  requireUser(req);
  const body = validate({
    current: s({ min: 1, max: 128 }),
    next: s({ min: 8, max: 128 }),
    confirm: s({ min: 8, max: 128, optional: true }),
  }, req.ctx.body);
  await changeOwnPassword(req.ctx.user, { current: body.current, next: body.next, confirm: body.confirm }, { ip: req.ctx.ip });
  ok(res, { ok: true });
});

authApi.get('/api/v1/auth/sessions', async (req, res) => {
  requireUser(req);
  const rows = await allOwnSessions(req.ctx.user.id);
  ok(res, { sessions: rows, currentId: req.ctx.session.id });
});

authApi.post('/api/v1/auth/sessions/revoke', async (req, res) => {
  requireUser(req);
  const body = validate({ sessionId: s({ min: 8, max: 128 }) }, req.ctx.body);
  const target = await get('SELECT * FROM sessions WHERE id=? AND user_id=?', body.sessionId, req.ctx.user.id);
  if (!target) return fail(res, 404, 'Session not found');
  await revokeSessionById(target.id, 'revoked by user');
  await audit(req.ctx.user, 'session.revoke', `Session ${target.id.slice(0, 12)}`, { ip: req.ctx.ip });
  ok(res, { ok: true });
});

authApi.post('/api/v1/auth/sessions/revoke-others', async (req, res) => {
  requireUser(req);
  const n = await revokeAllForUser(req.ctx.user.id, req.ctx.session.id);
  await audit(req.ctx.user, 'session.revoke_all', 'All other sessions', { after: `${n} revoked`, ip: req.ctx.ip });
  ok(res, { revoked: n });
});

authApi.post('/api/v1/auth/totp/enroll', async (req, res) => {
  requireUser(req);
  const out = await enrollTotp(req.ctx.user);
  await audit(req.ctx.user, 'security.totp_enroll_start', '2FA enrollment started', { ip: req.ctx.ip });
  ok(res, out);
});

authApi.post('/api/v1/auth/totp/verify', async (req, res) => {
  requireUser(req);
  const body = validate({ code: s({ min: 6, max: 8 }) }, req.ctx.body);
  await verifyTotpEnrollment(req.ctx.user, body.code);
  ok(res, { ok: true });
});

authApi.post('/api/v1/auth/totp/disable', async (req, res) => {
  requireUser(req);
  const body = validate({ password: s({ min: 1, max: 128 }), code: s({ min: 6, max: 8 }) }, req.ctx.body);
  await disableTotp(req.ctx.user, body);
  ok(res, { ok: true });
});

/* ---------- helpers ---------- */
function requireUser(req) {
  if (!req.ctx.user) throw Object.assign(new Error('Authentication required'), { status: 401 });
}
async function allOwnSessions(userId) {
  return dbAll(`SELECT id, created_at, last_seen_at, expires_at, device, ip FROM sessions
                WHERE user_id=? AND revoked_at IS NULL AND expires_at > ?
                ORDER BY last_seen_at DESC`, userId, now());
}
