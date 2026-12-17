/* LalaTiers — server-side sessions.
   Session id in the DB is SHA-256 of the cookie token, so a database leak does
   not leak usable credentials. Cookie is HttpOnly + SameSite=Strict (+Secure in
   production). Idle timeout + absolute expiry + instant revocation.
   CSRF tokens are derived per session (HMAC of the session id with the server
   secret) — nothing extra to store. The server secret lives in the settings
   table, so it is shared across all serverless instances. */
import crypto from 'node:crypto';
import { config } from './config.js';
import { get, run, tx } from './db.js';
import { now, randomToken, sha256 } from './util.js';

const COOKIE_NAME = 'lt_session';
let secretCache = null;

async function serverSecret() {
  if (secretCache) return secretCache;
  let row = await get("SELECT value FROM settings WHERE key='secret_key'");
  if (!row) {
    const secret = crypto.randomBytes(32).toString('base64');
    await run("INSERT INTO settings (key,value) VALUES ('secret_key', ?) ON CONFLICT (key) DO NOTHING", JSON.stringify(secret));
    row = await get("SELECT value FROM settings WHERE key='secret_key'");
  }
  secretCache = JSON.parse(row.value);
  return secretCache;
}

async function csrfFor(sessionId) {
  return crypto.createHmac('sha256', await serverSecret()).update(`csrf:${sessionId}`).digest('base64url');
}

export async function createSession(userId, { device = '', ip = '' } = {}) {
  const token = randomToken(32);
  const t = now();
  const id = sha256(token);
  const expiresAt = t + config.sessionTtlHours * 3_600_000;
  await run(`INSERT INTO sessions (id,user_id,created_at,last_seen_at,expires_at,device,ip) VALUES (?,?,?,?,?,?,?)`,
    id, userId, t, t, expiresAt, device.slice(0, 120), ip || '');
  return { token, id, expiresAt, csrf: await csrfFor(id) };
}

export function cookieHeader(token, { maxAgeSec }) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/', 'HttpOnly', 'SameSite=Strict',
    `Max-Age=${Math.floor(maxAgeSec)}`,
  ];
  if (config.cookieSecure) parts.push('Secure');
  return parts.join('; ');
}

export function clearCookieHeader() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${config.cookieSecure ? '; Secure' : ''}`;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** Resolve the current session+user from the request, or null. */
export async function resolveSession(req) {
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token) return null;
  const id = sha256(token);
  const s = await get('SELECT * FROM sessions WHERE id = ?', id);
  if (!s || s.revoked_at || s.expires_at < now()) return null;
  const idleCutoff = now() - config.sessionIdleMinutes * 60_000;
  if (s.last_seen_at < idleCutoff) return null;
  // sliding idle window, throttled to once per minute to avoid write churn
  if (now() - s.last_seen_at > 60_000) {
    await run('UPDATE sessions SET last_seen_at=? WHERE id=?', now(), id);
  }
  const user = await get(`SELECT u.* FROM users u WHERE u.id = ? AND u.status='active'`, s.user_id);
  if (!user) return null;
  return { session: s, user, csrf: await csrfFor(s.id) };
}

export async function destroySession(req) {
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token) return null;
  const id = sha256(token);
  await run('UPDATE sessions SET revoked_at=?, revoked_reason=? WHERE id=? AND revoked_at IS NULL', now(), 'logout', id);
  return id;
}

export async function revokeSessionById(id, reason) {
  await run('UPDATE sessions SET revoked_at=?, revoked_reason=? WHERE id=? AND revoked_at IS NULL', now(), reason || 'revoked', id);
}

export async function revokeAllForUser(userId, exceptSessionId = null) {
  return tx(async () => {
    if (exceptSessionId) {
      return (await run('UPDATE sessions SET revoked_at=?, revoked_reason=? WHERE user_id=? AND id != ? AND revoked_at IS NULL',
        now(), 'revoked by user', userId, exceptSessionId)).changes;
    }
    return (await run('UPDATE sessions SET revoked_at=?, revoked_reason=? WHERE user_id=? AND revoked_at IS NULL',
      now(), 'revoked by user', userId)).changes;
  });
}

/** CSRF verification for state-changing requests. */
export function verifyCsrf(req, ctx, body) {
  const headerToken = req.headers['x-csrf-token'] || body?.csrf_token || '';
  if (!ctx || !ctx.csrf) return false;
  if (typeof headerToken !== 'string' || headerToken.length !== ctx.csrf.length) return false;
  return crypto.timingSafeEqual(Buffer.from(headerToken), Buffer.from(ctx.csrf));
}

/** Origin check: mutating browser requests must come from our own origin or an
    allow-listed CORS origin (API-key clients have no Origin header). */
export function sameOrigin(req) {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (curl, server-to-server) — protected by CSRF token
  try {
    if (new URL(origin).host === host) return true;
    return config.corsOrigins.includes('*') || config.corsOrigins.includes(origin);
  } catch {
    return false;
  }
}
