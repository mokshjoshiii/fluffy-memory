/* LalaTiers — persistent rate limiting (fixed window) and login throttling.
   Counters live in Postgres so they are shared by every serverless instance.
   A single atomic upsert … RETURNING keeps this to one round-trip. */
import { get, run, tx } from './db.js';
import { now } from './util.js';

/** Fixed-window limiter. Returns {allowed, remaining, retryAfter, limit}. */
export async function rateLimit(key, limit, windowSec) {
  const t = now();
  const windowStart = Math.floor(t / (windowSec * 1000)) * windowSec * 1000;
  const row = await run(`INSERT INTO rate_limits (key, window_start, count) VALUES (?,?,1)
                         ON CONFLICT (key, window_start) DO UPDATE SET count = rate_limits.count + 1
                         RETURNING count`, key, windowStart);
  const count = row.rows[0]?.count ?? 1;
  const retryAfter = Math.ceil((windowStart + windowSec * 1000 - t) / 1000) + 1;
  return {
    allowed: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfter,
    limit,
  };
}

export function rateHeaders(rl) {
  return {
    'X-RateLimit-Limit': String(rl.limit),
    'X-RateLimit-Remaining': String(rl.remaining),
    ...(rl.allowed ? {} : { 'Retry-After': String(rl.retryAfter) }),
  };
}

/** Opportunistic cleanup — called with low probability per request instead of a
    timer (serverless instances have no long-running process). */
export async function maybeCleanupRateLimits() {
  if (Math.random() >= 0.01) return;
  try {
    await run('DELETE FROM rate_limits WHERE window_start < ?', now() - 3600_000);
    await run('DELETE FROM sessions WHERE expires_at < ?', now() - 7 * 86_400_000);
  } catch { /* never break a request for cleanup */ }
}

/**
 * Login throttle: per-identity (username + IP) failure counting with lockout.
 * Uses exponential backoff: 5 fails → 1 min, doubling up to 30 min.
 */
export async function loginLocked(identity) {
  const row = await get('SELECT fail_count, locked_until FROM login_throttle WHERE identity=?', identity);
  if (row && row.locked_until && row.locked_until > now()) {
    return Math.ceil((row.locked_until - now()) / 1000);
  }
  return 0;
}

export async function recordLoginFail(identity) {
  return tx(async () => {
    const row = await get('SELECT fail_count FROM login_throttle WHERE identity=?', identity);
    const fails = (row ? row.fail_count : 0) + 1;
    const lockSec = fails >= 5 ? Math.min(1800, 60 * 2 ** (fails - 5)) : 0;
    await run(`INSERT INTO login_throttle (identity,fail_count,locked_until,last_fail_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(identity) DO UPDATE SET fail_count=excluded.fail_count, locked_until=excluded.locked_until, last_fail_at=excluded.last_fail_at`,
    identity, fails, lockSec ? now() + lockSec * 1000 : null, now());
    return { fails, lockSec };
  });
}

export async function clearLoginFails(identity) {
  await run('DELETE FROM login_throttle WHERE identity=?', identity);
}
