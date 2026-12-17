/* LalaTiers — role-based access control (server-side only).
   Effective permissions = role permissions + per-user plus overrides − minus
   overrides, mirroring the original platform's model. */
import { all, get } from './db.js';

export async function effectivePerms(user) {
  if (!user) return new Set();
  const set = new Set();
  for (const r of await all(`SELECT rp.permission_id FROM role_permissions rp
                       JOIN user_roles ur ON ur.role_id = rp.role_id WHERE ur.user_id = ?`, user.id)) {
    set.add(r.permission_id);
  }
  for (const o of await all("SELECT permission_id, mode FROM user_permission_overrides WHERE user_id = ?", user.id)) {
    if (o.mode === 'plus') set.add(o.permission_id); else set.delete(o.permission_id);
  }
  return set;
}

export async function can(user, perm) { return user ? (await effectivePerms(user)).has(perm) : false; }

export async function userRoles(userId) {
  return all(`SELECT r.* FROM roles r JOIN user_roles ur ON ur.role_id = r.id
              WHERE ur.user_id = ? ORDER BY r.level DESC`, userId);
}

export async function userLevel(user) {
  const roles = await userRoles(user.id);
  return roles.length ? Math.max(0, ...roles.map((r) => r.level)) : 0;
}

export async function topRole(user) {
  const roles = await userRoles(user.id);
  return roles.length ? roles[0].id : 'tester';
}

/** Privilege-escalation guard: actor must strictly outrank target (or be self). */
export async function canActOnUser(actor, target) {
  if (!actor || !target) return false;
  if (actor.id === target.id) return true;
  const la = await userLevel(actor), lt = await userLevel(target);
  return la > lt;
}

/** Tester assignment helpers (same semantics as the original platform). */
export async function assignmentOf(user) {
  return user ? get('SELECT * FROM tester_assignments WHERE user_id = ?', user.id) : null;
}
export async function canTestGm(user, gmId) {
  const a = await assignmentOf(user);
  if (!a) return false;
  return !!(await get('SELECT 1 FROM tester_assignments_gamemodes WHERE assignment_id=? AND gamemode_id=?', a.id, gmId));
}
export async function canTestRegion(user, regionId) {
  const a = await assignmentOf(user);
  if (!a) return false;
  return !!(await get('SELECT 1 FROM tester_assignments_regions WHERE assignment_id=? AND region_id=?', a.id, regionId));
}
export async function maxTierOrder(user) {
  const a = await assignmentOf(user);
  return a ? (await get('SELECT sort_order FROM tiers WHERE id=?', a.max_tier_id))?.sort_order ?? -1 : -1;
}
