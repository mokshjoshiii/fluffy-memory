/* LalaTiers — audit log. Append-only (DB triggers block UPDATE/DELETE).
   Every sensitive staff action records: actor, action, target, before, after,
   server timestamp, request id, outcome. */
import crypto from 'node:crypto';
import { run } from './db.js';
import { now } from './util.js';

export async function audit(actor, action, target, d = {}) {
  await run(`INSERT INTO audit_logs (id, at, actor_id, actor_name, action, target, target_type,
        before_value, after_value, reason, outcome, request_id, ip)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  `al_${crypto.randomBytes(9).toString('base64url')}`,
  now(),
  actor?.id ?? null,
  actor?.username ?? String(actor?.display ?? 'system'),
  action,
  target ?? '—',
  d.targetType ?? 'record',
  d.before != null ? String(d.before) : null,
  d.after != null ? String(d.after) : null,
  d.reason ?? null,
  d.outcome ?? 'success',
  d.reqId ?? `req_${crypto.randomBytes(6).toString('base64url')}`,
  d.ip ?? null);
}
