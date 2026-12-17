/* LalaTiers — maintenance gate. Public traffic is refused while maintenance is
   enabled; staff sessions and auth/setup endpoints keep working. */
import { getSetting } from './db.js';
import { resolveSession } from './sessions.js';
import { topRole } from './rbac.js';

const ALLOWED_PREFIXES = ['/api/v1/auth/login', '/api/v1/auth/logout', '/api/v1/auth/me', '/api/v1/setup', '/api/v1/auth/sessions'];

export async function maintenanceGuard(req, pathname) {
  if (!(await getSetting('maintenance'))?.enabled) return true;
  if (ALLOWED_PREFIXES.some((p) => pathname.startsWith(p))) return true;
  const ctx = await resolveSession(req);
  if (ctx && ctx.user && ['owner', 'admin', 'tester'].includes(await topRole(ctx.user))) return true;
  return false;
}
