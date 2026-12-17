/* LalaTiers — authentication service (server-side). */
import crypto from 'node:crypto';
import { get, run, tx, all } from './db.js';
import { config } from './config.js';
import { hashPassword, verifyPassword, checkPasswordStrength } from './passwords.js';
import { generateSecret, verifyTotp, otpauthUrl } from './totp.js';
import { loginLocked, recordLoginFail, clearLoginFails } from './rateLimit.js';
import { createSession } from './sessions.js';
import { audit } from './audit.js';
import { now, uid, randomToken, sha256 } from './util.js';
import { httpError } from './ranking.js';

export async function userByName(username) {
  return get('SELECT * FROM users WHERE LOWER(username) = LOWER(?)', String(username || '').trim());
}

export function safeUser(u) {
  if (!u) return null;
  return {
    id: u.id, username: u.username, display: u.display, status: u.status,
    totpEnabled: !!u.totp_enabled, discordTag: u.discord_tag,
    linkedPlayerId: u.linked_player_id, createdAt: u.created_at, lastLoginAt: u.last_login_at,
    mustChangePassword: !!u.must_change_password,
  };
}

/** Login. Returns {user, session, csrf}. Throws httpError with generic messages. */
export async function login({ username, password, code }, ctx = {}) {
  const identity = `login:${String(username || '').toLowerCase()}`;
  const lockedFor = await loginLocked(identity);
  if (lockedFor > 0) {
    throw httpError(429, `Too many failed attempts — try again in ${lockedFor} second(s)`);
  }
  const u = await userByName(username);
  const okPassword = u && verifyPassword(password, u.password_hash);
  if (!u || !okPassword) {
    await recordLoginFail(identity);
    await audit(null, 'auth.login_failed', `Login attempt: ${String(username).slice(0, 40)}`, { outcome: 'failure', ip: ctx.ip });
    throw httpError(401, 'Invalid credentials'); // generic: never say which part failed
  }
  if (u.status !== 'active') {
    throw httpError(403, 'Account suspended — contact staff');
  }
  const role = await get(`SELECT r.id FROM roles r JOIN user_roles ur ON ur.role_id=r.id WHERE ur.user_id=? ORDER BY r.level DESC LIMIT 1`, u.id);
  const isOwner = role?.id === 'owner';
  const staff2FA = await getSettingBool('security', 'twoFAEnforcedForStaff');
  const twoFARequired = isOwner || (staff2FA && !!u.totp_enabled);
  if (twoFARequired) {
    if (!u.totp_enabled) {
      throw httpError(403, '2FA enrollment required before sign-in — use the owner setup verification or ask an owner to re-issue enrollment');
    }
    if (!code) throw httpError(401, '2FA_REQUIRED');
    if (!verifyTotp(u.totp_secret, code)) {
      await recordLoginFail(identity);
      await audit(u, 'auth.login_failed', 'Invalid 2FA code', { outcome: 'failure', ip: ctx.ip });
      throw httpError(401, 'Invalid credentials');
    }
  }
  await clearLoginFails(identity);
  const session = await createSession(u.id, { device: ctx.userAgent || '', ip: ctx.ip || '' });
  await run('UPDATE users SET last_login_at=? WHERE id=?', now(), u.id);
  await audit(u, 'auth.login', `Session ${session.id.slice(0, 12)}`, { ip: ctx.ip });
  return { user: u, session, csrf: session.csrf };
}

async function getSettingBool(section, key) {
  const s = await get('SELECT value FROM settings WHERE key=?', section);
  if (!s) return false;
  try { return !!JSON.parse(s.value)[key]; } catch { return false; }
}

/** First-run owner setup. Two-step: create + TOTP verify (mandatory enrollment).
    Callers MUST gate this behind the SETUP_TOKEN env var (see api/public.js) —
    without it the platform could be claimed by the first visitor. */
export async function setupOwner({ username, display, password }, ctx = {}) {
  return tx(async () => {
    if (await hasOwner()) throw httpError(409, 'An owner account already exists');
    const pwError = checkPasswordStrength(password);
    if (pwError) throw httpError(400, pwError);
    if (await userByName(username)) throw httpError(409, 'That ID is already taken');
    const id = uid('u');
    await run(`INSERT INTO users (id,username,display,password_hash,status,created_at) VALUES (?,?,?,?,'active',?)`,
      id, username, display || username, hashPassword(password), now());
    await run('INSERT INTO user_roles (user_id,role_id) VALUES (?,?) ON CONFLICT (user_id,role_id) DO NOTHING', id, 'owner');
    const secret = generateSecret();
    await run('UPDATE users SET totp_secret=?, totp_enabled=0 WHERE id=?', secret, id);
    const setupToken = randomToken(24);
    await run(`INSERT INTO settings (key,value) VALUES (?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    `setup_token:${id}`, JSON.stringify({ tokenHash: sha256(setupToken), expiresAt: now() + 15 * 60_000 }));
    await audit({ id, username }, 'system.setup', 'Platform initialized — owner created (pending 2FA verification)', { ip: ctx.ip });
    return { userId: id, setupToken, totpSecret: secret, otpauthUrl: otpauthUrl({ username, secret, issuer: 'LalaTiers' }) };
  });
}

export async function hasOwner() {
  return !!(await get(`SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id WHERE r.id='owner' LIMIT 1`));
}

/** Complete setup: verify the TOTP code from the just-issued secret, then sign in. */
export async function verifyOwnerSetup({ setupToken, code }, ctx = {}) {
  return tx(async () => {
    for (const row of await allSetupTokens()) {
      if (row.expiresAt < now()) continue;
      if (timingSafeEq(row.tokenHash, sha256(String(setupToken || '')))) {
        const u = await get('SELECT * FROM users WHERE id=?', row.userId);
        if (!u) throw httpError(404, 'Setup session not found');
        if (!verifyTotp(u.totp_secret, code)) throw httpError(401, 'Invalid verification code — check your authenticator app');
        await run('UPDATE users SET totp_enabled=1 WHERE id=?', u.id);
        await run('DELETE FROM settings WHERE key=?', `setup_token:${row.userId}`);
        const session = await createSession(u.id, { device: ctx.userAgent || '', ip: ctx.ip || '' });
        await run('UPDATE users SET last_login_at=? WHERE id=?', now(), u.id);
        await audit(u, 'auth.login', 'Owner setup completed — 2FA enrolled', { ip: ctx.ip });
        return { user: u, session, csrf: session.csrf };
      }
    }
    throw httpError(401, 'Invalid or expired setup token');
  });
}

async function allSetupTokens() {
  const rows = await all(`SELECT key, value FROM settings WHERE key LIKE 'setup\_token:%'`);
  return rows.map((r) => ({ userId: r.key.slice('setup_token:'.length), ...JSON.parse(r.value) }));
}
function timingSafeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Self password change (requires current password). */
export async function changeOwnPassword(user, { current, next, confirm }, ctx = {}) {
  if (!verifyPassword(current, user.password_hash)) throw httpError(401, 'Current password is incorrect');
  if (confirm != null && confirm !== next) throw httpError(400, 'Passwords do not match');
  const err = checkPasswordStrength(next);
  if (err) throw httpError(400, err);
  return tx(async () => {
    await run('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?', hashPassword(next), user.id);
    await audit(user, 'auth.password_change', `Account: ${user.username}`, { after: 'password updated', ip: ctx.ip });
    return { ok: true };
  });
}

/** Admin-set password for another account (requires elevated perm; sessions revoked). */
export async function setPasswordFor(target, next, actor, ctx = {}) {
  const err = checkPasswordStrength(next);
  if (err) throw httpError(400, err);
  return tx(async () => {
    await run('UPDATE users SET password_hash=?, must_change_password=1 WHERE id=?', hashPassword(next), target.id);
    await run('UPDATE sessions SET revoked_at=?, revoked_reason=? WHERE user_id=? AND revoked_at IS NULL', now(), 'password reset by staff', target.id);
    await audit(actor, 'auth.password_set', `Account: ${target.username}`, { after: 'password set by staff; sessions revoked', ip: ctx.ip });
    return { ok: true };
  });
}

/** Admin-issued one-time password reset token (no email service in scope). */
export async function issueResetToken(target, actor, ctx = {}) {
  const token = randomToken(24);
  await run(`INSERT INTO password_resets (token_hash,user_id,created_by,created_at,expires_at) VALUES (?,?,?,?,?)`,
    sha256(token), target.id, actor.id, now(), now() + 30 * 60_000);
  await audit(actor, 'auth.reset_issued', `Account: ${target.username}`, { after: 'one-time reset token issued', ip: ctx.ip });
  return token;
}

export async function consumeResetToken({ token, password }, ctx = {}) {
  const row = await get('SELECT * FROM password_resets WHERE token_hash=?', sha256(String(token || '')));
  if (!row || row.used_at || row.expires_at < now()) throw httpError(401, 'Invalid or expired reset token');
  const err = checkPasswordStrength(password);
  if (err) throw httpError(400, err);
  return tx(async () => {
    await run('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?', hashPassword(password), row.user_id);
    await run('UPDATE password_resets SET used_at=? WHERE token_hash=?', now(), row.token_hash);
    await run('UPDATE sessions SET revoked_at=?, revoked_reason=? WHERE user_id=? AND revoked_at IS NULL', now(), 'password reset', row.user_id);
    const u = await get('SELECT * FROM users WHERE id=?', row.user_id);
    await audit(u, 'auth.reset_used', `Account: ${u.username}`, { after: 'password set via reset token', ip: ctx.ip });
    return { ok: true };
  });
}

/* ---------- TOTP enrollment ---------- */
export async function enrollTotp(user) {
  if (user.totp_enabled) throw httpError(409, '2FA is already enabled');
  const secret = user.totp_secret || generateSecret();
  await run('UPDATE users SET totp_secret=? WHERE id=?', secret, user.id);
  return { secret, otpauthUrl: otpauthUrl({ username: user.username, secret, issuer: 'LalaTiers' }) };
}

export async function verifyTotpEnrollment(user, code) {
  if (!user.totp_secret) throw httpError(400, 'No enrollment in progress');
  if (!verifyTotp(user.totp_secret, code)) throw httpError(401, 'Invalid verification code');
  await run('UPDATE users SET totp_enabled=1 WHERE id=?', user.id);
  await audit(user, 'security.totp_enabled', `Account: ${user.username}`);
  return { ok: true };
}

export async function disableTotp(user, { password, code }) {
  if (!verifyPassword(password, user.password_hash)) throw httpError(401, 'Invalid credentials');
  if (await topRoleIsOwner(user)) throw httpError(403, 'Owner accounts cannot disable 2FA');
  if (!verifyTotp(user.totp_secret, code)) throw httpError(401, 'Invalid verification code');
  await run('UPDATE users SET totp_enabled=0, totp_secret=NULL WHERE id=?', user.id);
  await audit(user, 'security.totp_disabled', `Account: ${user.username}`);
  return { ok: true };
}

async function topRoleIsOwner(user) {
  const r = await get(`SELECT r.id FROM roles r JOIN user_roles ur ON ur.role_id=r.id WHERE ur.user_id=? ORDER BY r.level DESC LIMIT 1`, user.id);
  return r?.id === 'owner';
}
