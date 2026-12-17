/* LalaTiers — ranking engine (server-authoritative).
   Ported from the SQLite build to async Postgres. Sync sorts over per-row DB
   lookups were replaced with single bulk queries + in-memory maps; all mutation
   entry points open their own transactions. */
import { all, get, run, tx, getSetting } from './db.js';
import { TITLES, BASE_CRITERIA, ACTIVE_QUEUE_STATUSES } from './config.js';
import { now, uid } from './util.js';
import { audit } from './audit.js';

/* ---------- tier helpers ---------- */
export async function tierDef(id) { return get('SELECT * FROM tiers WHERE id=?', id); }
export async function tierOrder(id) { return (await tierDef(id))?.sort_order ?? 99; }
export async function pointsOfTier(id) { return (await tierDef(id))?.points ?? 0; }
export async function betterTier(a, b) { return (await tierOrder(a)) <= (await tierOrder(b)) ? a : b; }
export async function rankedTiers() { return all('SELECT * FROM tiers WHERE id != \'UNR\' ORDER BY sort_order'); }

async function scoring() { return getSetting('scoring'); }
async function platform() { return getSetting('platform'); }
async function overallMode() { return (await scoring()).overallMode || 'current'; }

export function titleFor(pts) {
  const p = Math.max(0, Number(pts) || 0);
  return TITLES.find((t) => p >= t.minPoints) ?? TITLES[TITLES.length - 1];
}
export function nextTitleFor(pts) {
  return TITLES.find((t) => t.minPoints > pts) ?? null;
}

/* ---------- points / boards ---------- */
export async function overallPointsFor(playerId, mode) {
  const m = mode || (await overallMode());
  const col = m === 'peak' ? 'peak_tier_id' : 'tier_id';
  const row = await get(`SELECT COALESCE(SUM(t.points),0)::int AS pts FROM player_tiers pt
                   JOIN tiers t ON t.id = pt.${col}
                   WHERE pt.player_id = ? AND pt.retired = 0`, playerId);
  return row?.pts ?? 0;
}

export async function bestTierOf(playerId) {
  const row = await get(`SELECT t.id FROM player_tiers pt JOIN tiers t ON t.id = pt.tier_id
                   WHERE pt.player_id=? AND pt.retired=0 AND pt.tier_id != 'UNR'
                   ORDER BY t.sort_order ASC LIMIT 1`, playerId);
  return row?.id ?? 'UNR';
}

export async function seasonPointsFor(playerId, seasonId) {
  seasonId = seasonId || (await get('SELECT id FROM seasons WHERE is_current=1 LIMIT 1'))?.id;
  const row = await get(`SELECT COALESCE(SUM(t2.points - t1.points),0)::int AS pts FROM tier_history h
                   JOIN tiers t1 ON t1.id = h.from_tier
                   JOIN tiers t2 ON t2.id = h.to_tier
                   WHERE h.player_id=? AND h.season_id=?`, playerId, seasonId);
  return row?.pts ?? 0;
}

/* Inner board: points + best-tier per player. Filters go INSIDE so the outer
   query can rank with a window function (Postgres requires aggregates in
   HAVING, so the SQLite `HAVING pts > 0` alias trick became a subquery). */
function boardSubquery(mode, { region, q } = {}) {
  const col = mode === 'peak' ? 'pt.peak_tier_id' : 'pt.tier_id';
  let sql = `
    SELECT p.id, p.name, p.region, p.verified, p.discord_tag, p.created_at, p.first_test_at, p.last_test_at,
           COALESCE(SUM(CASE WHEN pt.retired = 0 THEN tp.points ELSE 0 END), 0)::int AS pts,
           MIN(CASE WHEN pt.retired = 0 AND pt.tier_id != 'UNR' THEN t.sort_order END)::int AS best_order
    FROM players p
    LEFT JOIN player_tiers pt ON pt.player_id = p.id
    LEFT JOIN tiers t  ON t.id  = pt.tier_id
    LEFT JOIN tiers tp ON tp.id = ${col}`;
  const args = [];
  if (region) { sql += ' WHERE p.region = ?'; args.push(region); }
  if (q) { sql += `${region ? ' AND' : ' WHERE'} (LOWER(p.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.discord_tag,'')) LIKE ? ESCAPE '\\')`; const like = `%${escapeLike(String(q).toLowerCase())}%`; args.push(like, like); }
  sql += ' GROUP BY p.id';
  return { sql, args };
}

const BOARD_ORDER = 'pts DESC, best_order ASC, (first_test_at IS NULL) DESC, first_test_at ASC, name ASC';

/** Full ranked board: [{id, pts, rank, ...player fields}] ordered by rank. */
export async function rankBoard({ mode, region, q } = {}) {
  const m = mode ?? (await overallMode());
  const { sql, args } = boardSubquery(m, { region, q });
  return all(`
    SELECT sub.*, ROW_NUMBER() OVER (ORDER BY ${BOARD_ORDER})::int AS rank
    FROM (${sql}) sub
    WHERE sub.pts > 0
    ORDER BY ${BOARD_ORDER}`, ...args);
}

export async function escapeLike(s) { return String(s).replace(/[\\%_]/g, (c) => '\\' + c); }

export async function leaderboard(opts = {}) {
  const rows = await rankBoard(opts);
  const tierRows = await all('SELECT id, sort_order FROM tiers');
  const tierByOrderMap = new Map(tierRows.map((t) => [t.sort_order, t.id]));
  const tiersByPlayer = await tiersOfMany(rows.map((r) => r.id), { excludeUnranked: true, excludeRetired: true });
  return rows.map((r) => ({
    id: r.id, name: r.name, region: r.region, verified: !!r.verified, discordTag: r.discord_tag,
    points: r.pts, bestTier: r.best_order != null ? (tierByOrderMap.get(r.best_order) || 'UNR') : 'UNR',
    rank: r.rank,
    tiers: (tiersByPlayer.get(r.id) || []).filter((t) => !t.retired && t.tier_id !== 'UNR'),
  }));
}

async function tierByOrder(order) { return (await get('SELECT id FROM tiers WHERE sort_order=?', order))?.id ?? 'UNR'; }

/** Bulk player_tiers fetch for many players, grouped by player id. */
async function tiersOfMany(playerIds, { excludeUnranked = false, excludeRetired = false } = {}) {
  const map = new Map();
  if (!playerIds.length) return map;
  const ph = playerIds.map(() => '?').join(',');
  const rows = await all(`SELECT * FROM player_tiers WHERE player_id IN (${ph}) ORDER BY updated_at DESC`, ...playerIds);
  for (const t of rows) {
    if (excludeUnranked && t.tier_id === 'UNR') continue;
    if (excludeRetired && t.retired) continue;
    if (!map.has(t.player_id)) map.set(t.player_id, []);
    map.get(t.player_id).push(t);
  }
  return map;
}

export async function gamemodeBoard(gmId) {
  const rows = await all(`SELECT pt.*, p.name, p.region, p.verified, p.created_at, p.first_test_at
                    FROM player_tiers pt JOIN players p ON p.id = pt.player_id
                    WHERE pt.gamemode_id = ? AND pt.retired = 0 AND pt.tier_id != 'UNR'`, gmId);
  // bulk overall points for tie-breaking (one grouped query instead of per-row)
  const ids = [...new Set(rows.map((r) => r.player_id))];
  const ptsById = new Map();
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    for (const r of await all(`SELECT pt.player_id, COALESCE(SUM(t.points),0)::int AS pts FROM player_tiers pt
                               JOIN tiers t ON t.id = pt.tier_id
                               WHERE pt.retired = 0 AND pt.player_id IN (${ph}) GROUP BY pt.player_id`, ...ids)) {
      ptsById.set(r.player_id, r.pts);
    }
  }
  const orderCache = new Map();
  const orderOf = async (id) => {
    if (!orderCache.has(id)) orderCache.set(id, await tierOrder(id));
    return orderCache.get(id);
  };
  const byPlayer = new Map();
  for (const r of rows) {
    const cur = byPlayer.get(r.player_id);
    if (!cur || (await orderOf(r.tier_id)) < (await orderOf(cur.tier_id))) byPlayer.set(r.player_id, r);
  }
  const list = [...byPlayer.values()];
  list.sort((a, b) =>
    orderCache.get(a.tier_id) - orderCache.get(b.tier_id) ||
    (ptsById.get(b.player_id) || 0) - (ptsById.get(a.player_id) || 0) ||
    a.name.localeCompare(b.name));
  return list.map((r, i) => ({
    rank: i + 1, player_id: r.player_id, tier_id: r.tier_id,
    p: { id: r.player_id, name: r.name, region: r.region, verified: r.verified, created_at: r.created_at, first_test_at: r.first_test_at },
  }));
}

/** Position on the overall board (1-based), or null if unranked. */
export async function overallRankOf(playerId) {
  const rows = await rankBoard();
  const row = rows.find((r) => r.id === playerId);
  return row ? row.rank : null;
}

/** O(1) rank/points lookup for loops over many players. */
export async function rankIndexMap() {
  const rows = await rankBoard();
  const map = new Map();
  for (const r of rows) map.set(r.id, { rank: r.rank, pts: r.pts });
  return map;
}

async function setMovement(playerId, oldPos, newPos) {
  const delta = oldPos > 0 && newPos > 0 ? oldPos - newPos : 0;
  await run(`INSERT INTO rank_movement (player_id, delta, updated_at) VALUES (?,?,?)
       ON CONFLICT(player_id) DO UPDATE SET delta=excluded.delta, updated_at=excluded.updated_at`,
  playerId, delta, now());
  return delta;
}
export async function movementFor(playerId) { return (await get('SELECT delta FROM rank_movement WHERE player_id=?', playerId))?.delta ?? 0; }

export async function playerTiersOf(playerId) {
  return all('SELECT * FROM player_tiers WHERE player_id=? ORDER BY updated_at DESC', playerId);
}
export async function retiredTiersOf(playerId) {
  return all(`SELECT * FROM player_tiers WHERE player_id=? AND retired=1 AND tier_id != 'UNR'`, playerId);
}

/* ---------- suggestion engine (weights + thresholds preserved) ---------- */
export async function criteriaFor(gmId) {
  const extra = await all('SELECT criterion_id AS id, label, weight FROM gamemode_criteria WHERE gamemode_id=?', gmId);
  return [...BASE_CRITERIA, ...extra];
}

export async function suggestedTierFromScores(scores, gmId) {
  const crits = await criteriaFor(gmId);
  const totalWeight = crits.reduce((a, c) => a + (c.weight || 1), 0);
  const avg = crits.reduce((a, c) => a + (scores[c.id] || 0) * (c.weight || 1), 0) / totalWeight;
  const thresholds = (await scoring()).suggestionThresholds || [];
  for (const [min, tier] of thresholds) if (avg >= min) return { tier, avg };
  return { tier: 'UNR', avg };
}

/* ---------- retest eligibility ---------- */
export async function retestEligibility(playerId, gmId) {
  const gm = await get('SELECT retest_cooldown_days FROM gamemodes WHERE id=?', gmId);
  const days = gm?.retest_cooldown_days != null ? gm.retest_cooldown_days : ((await scoring()).defaultRetestCooldownDays ?? 14);
  const last = await get(`SELECT published_at FROM test_results
                    WHERE player_id=? AND gamemode_id=? AND published_at IS NOT NULL
                    ORDER BY published_at DESC LIMIT 1`, playerId, gmId);
  if (!last) return { eligible: true, eligibleAt: 0, days: 0 };
  const eligibleAt = last.published_at + days * 86_400_000;
  return { eligible: now() >= eligibleAt, eligibleAt, days: Math.max(0, Math.ceil((eligibleAt - now()) / 86_400_000)) };
}

/* ---------- notifications ---------- */
export async function notify(userId, type, title, body, link) {
  if (!userId) return;
  await run('INSERT INTO notifications (id,user_id,type,title,body,link,created_at) VALUES (?,?,?,?,?,?,?)',
    uid('n'), userId, type, title, body, link || null, now());
}

/* ---------- core mutations (each opens its own transaction) ---------- */
async function historyType(finalTier, prevTier, prefix = '') {
  if (finalTier === prevTier) return `${prefix}confirmed`;
  if (finalTier === 'UNR') return `${prefix}reset`;
  return (await tierOrder(finalTier)) < (await tierOrder(prevTier)) ? `${prefix}promotion` : `${prefix}demotion`;
}

async function upsertPlayerTier({ playerId, gmId, finalTier, testerUsername, source }) {
  const pt = await get('SELECT * FROM player_tiers WHERE player_id=? AND gamemode_id=?', playerId, gmId);
  const t = now();
  const season = (await get('SELECT id FROM seasons WHERE is_current=1 LIMIT 1'))?.id ?? null;
  if (pt) {
    if (pt.tier_id === finalTier && source !== 'manual') {
      // refresh metadata only
      await run(`UPDATE player_tiers SET prev_tier_id=tier_id, updated_at=?, tester_username=?, season_id=? WHERE id=?`,
        t, testerUsername, season, pt.id);
      return { pt: await get('SELECT * FROM player_tiers WHERE id=?', pt.id), created: false, prev: pt.tier_id };
    }
    const prev = pt.tier_id;
    const peak = await betterTier(pt.peak_tier_id, finalTier);
    await run(`UPDATE player_tiers SET prev_tier_id=tier_id, tier_id=?, peak_tier_id=?, updated_at=?, tester_username=?, season_id=?, source=? WHERE id=?`,
      finalTier, peak, t, testerUsername, season, source, pt.id);
    return { pt: await get('SELECT * FROM player_tiers WHERE id=?', pt.id), created: false, prev };
  }
  const id = uid('pt');
  await run(`INSERT INTO player_tiers (id,player_id,gamemode_id,tier_id,peak_tier_id,prev_tier_id,retired,tester_username,season_id,source,updated_at)
       VALUES (?,?,?,?,?,?,'0',?,?,?,?)`,
  id, playerId, gmId, finalTier, finalTier, 'UNR', testerUsername, season, source, t);
  return { pt: await get('SELECT * FROM player_tiers WHERE id=?', id), created: true, prev: 'UNR' };
}

async function insertHistory({ playerId, gmId, fromTier, toTier, type, actorUsername, resultId }) {
  const season = (await get('SELECT id FROM seasons WHERE is_current=1 LIMIT 1'))?.id ?? null;
  const id = uid('th');
  const pointsAfter = await overallPointsFor(playerId);
  await run(`INSERT INTO tier_history (id,player_id,gamemode_id,from_tier,to_tier,changed_at,type,season_id,actor_username,test_result_id,points_after)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  id, playerId, gmId, fromTier, toTier, now(), type, season, actorUsername, resultId ?? null, pointsAfter);
  return get('SELECT * FROM tier_history WHERE id=?', id);
}

async function recomputeAchievements(playerId) {
  const p = await get('SELECT * FROM players WHERE id=?', playerId);
  if (!p) return;
  const hist = await all('SELECT * FROM tier_history WHERE player_id=? ORDER BY changed_at ASC', playerId);
  const tiers = await playerTiersOf(playerId);
  const got = new Map();
  const add = (id, at) => { if (!got.has(id)) got.set(id, at ?? null); };
  if (hist.length) add('first', hist[0].changed_at);
  const promo = hist.find((h) => h.type === 'promotion' || h.type === 'manual_promotion');
  if (promo) add('riser', promo.changed_at);
  if (tiers.some((x) => !x.retired && (x.peak_tier_id === 'HT1' || x.tier_id === 'HT1'))) {
    add('ht1', [...hist].reverse().find((h) => h.to_tier === 'HT1')?.changed_at ?? null);
  }
  if (tiers.filter((x) => !x.retired && x.tier_id !== 'UNR').length >= 5) add('multi', null);
  if (hist.length >= 8) add('grinder', null);
  if (hist.some((h) => /demotion/.test(h.type)) && hist.some((h) => /promotion/.test(h.type))) add('comeback', null);
  if (p.first_test_at && now() - p.first_test_at > 180 * 86_400_000) add('veteran', p.first_test_at);
  await run('DELETE FROM achievements WHERE player_id=?', playerId);
  for (const [id, at] of got) {
    await run('INSERT INTO achievements (player_id,achievement_id,earned_at) VALUES (?,?,?)', playerId, id, at);
  }
}

/** Publish an approved/pending result. Optionally overriding the tier. */
export async function publishResult(resultId, actor, opts = {}) {
  return tx(async () => {
    const res = await get('SELECT * FROM test_results WHERE id=?', resultId);
    if (!res) throw httpError(404, 'Result not found');
    if (res.status === 'approved') throw httpError(409, 'Result already published');
    const finalTier = opts.tierOverride || res.rec_tier_id;
    if (!(await tierDef(finalTier))) throw httpError(400, 'Unknown tier');
    const p = await get('SELECT * FROM players WHERE id=?', res.player_id);
    if (!p) throw httpError(404, 'Player missing');
    if (finalTier === 'UNR' && !(await get('SELECT 1 FROM player_tiers WHERE player_id=? AND gamemode_id=?', res.player_id, res.gamemode_id))) {
      throw httpError(400, 'Cannot unrank a player with no ranking');
    }
    const gm = await get('SELECT name FROM gamemodes WHERE id=?', res.gamemode_id);
    const oldPos = await overallRankOf(res.player_id);
    const { prev } = await upsertPlayerTier({
      playerId: res.player_id, gmId: res.gamemode_id, finalTier,
      testerUsername: (await get('SELECT username FROM users WHERE id=?', res.tester_id))?.username ?? 'tester',
      source: 'test',
    });
    if (!p.first_test_at) await run('UPDATE players SET first_test_at=? WHERE id=?', now(), p.id);
    await run('UPDATE players SET last_test_at=? WHERE id=?', now(), p.id);
    const type = await historyType(finalTier, res.prev_tier_id || prev || 'UNR');
    const h = await insertHistory({ playerId: res.player_id, gmId: res.gamemode_id, fromTier: res.prev_tier_id || prev || 'UNR', toTier: finalTier, type, actorUsername: actor.username, resultId: res.id });
    const newPos = await overallRankOf(res.player_id);
    await setMovement(res.player_id, oldPos, newPos);
    await run(`UPDATE test_results SET status='approved', reviewed_by=?, reviewed_at=?, published_at=?, final_tier_id=?, override_tier_id=? WHERE id=?`,
      actor.id, now(), now(), finalTier, opts.tierOverride ?? null, res.id);
    if (res.request_id) {
      await run(`UPDATE test_requests SET status='Completed', completed_at=? WHERE id=?`, now(), res.request_id);
    }
    await recomputeAchievements(res.player_id);
    const lu = await get('SELECT id FROM users WHERE linked_player_id=?', res.player_id);
    if (lu) {
      await notify(lu.id, type === 'promotion' ? 'promotion' : 'results',
        type === 'promotion' ? 'Tier promotion' : type === 'demotion' ? 'Tier demotion' : 'Ranking updated',
        `${p.name} is now ${finalTier} in ${gm?.name ?? res.gamemode_id}.`, `#/player/${res.player_id}`);
    }
    await notify(res.tester_id, 'results', 'Result published',
      `Your ${gm?.name ?? res.gamemode_id} result for ${p.name} (${finalTier}) went live.`, '#/tester');
    await audit(actor, 'test.approve', `Result ${res.id} — ${p.name} / ${gm?.name ?? res.gamemode_id}`, {
      before: res.prev_tier_id || prev, after: finalTier, reason: opts.justification, reqId: opts.reqId,
    });
    return { ok: true, historyId: h.id, oldPos, newPos, finalTier };
  });
}

export async function rejectResult(resultId, actor, reason) {
  return tx(async () => {
    const res = await get('SELECT * FROM test_results WHERE id=?', resultId);
    if (!res || res.status === 'approved') throw httpError(409, 'Result cannot be rejected');
    await run(`UPDATE test_results SET status='rejected', rejection_reason=?, reviewed_by=?, reviewed_at=? WHERE id=?`,
      reason || '—', actor.id, now(), resultId);
    const p = await get('SELECT name FROM players WHERE id=?', res.player_id);
    await notify(res.tester_id, 'results', 'Result rejected',
      `Your result for ${p?.name ?? 'player'} was rejected: ${reason}`, '#/tester');
    await audit(actor, 'test.reject', `Result ${resultId} — ${p?.name ?? ''}`, { after: 'rejected', reason });
    return { ok: true };
  });
}

export async function requestChanges(resultId, actor, note) {
  return tx(async () => {
    const res = await get('SELECT * FROM test_results WHERE id=?', resultId);
    if (!res) throw httpError(404, 'Result not found');
    if (res.status === 'approved') throw httpError(409, 'Result already published');
    await run(`UPDATE test_results SET status='changes_requested', change_note=?, reviewed_by=?, reviewed_at=? WHERE id=?`,
      note || '—', actor.id, now(), resultId);
    const p = await get('SELECT name FROM players WHERE id=?', res.player_id);
    await notify(res.tester_id, 'results', 'Changes requested',
      `Reviewer on ${p?.name ?? 'player'}'s result: ${note}`, '#/tester');
    await audit(actor, 'test.request_changes', `Result ${resultId}`, { after: 'changes_requested', reason: note });
    return { ok: true };
  });
}

export async function applyManualTier(playerId, gmId, tierId, actor, reason, opts = {}) {
  return tx(async () => {
    const p = await get('SELECT * FROM players WHERE id=?', playerId);
    if (!p) throw httpError(404, 'Player not found');
    if (!(await tierDef(tierId))) throw httpError(400, 'Unknown tier');
    const gm = await get('SELECT name FROM gamemodes WHERE id=?', gmId);
    const existing = await get('SELECT * FROM player_tiers WHERE player_id=? AND gamemode_id=?', playerId, gmId);
    if (existing && existing.tier_id === tierId) throw httpError(409, 'Player already holds this tier');
    const oldPos = await overallRankOf(playerId);
    const { prev } = await upsertPlayerTier({ playerId, gmId, finalTier: tierId, testerUsername: actor.username, source: 'manual' });
    await run('UPDATE players SET last_test_at=? WHERE id=?', now(), playerId);
    const type = await historyType(tierId, prev, 'manual_');
    await insertHistory({ playerId, gmId, fromTier: prev, toTier: tierId, type, actorUsername: actor.username });
    const newPos = await overallRankOf(playerId);
    await setMovement(playerId, oldPos, newPos);
    await recomputeAchievements(playerId);
    await audit(actor, tierId === 'UNR' ? 'tier.remove' : 'tier.override', `${p.name} / ${gm?.name ?? gmId}`, {
      before: prev, after: tierId, reason, reqId: opts.reqId,
    });
    const lu = await get('SELECT id FROM users WHERE linked_player_id=?', playerId);
    if (lu) await notify(lu.id, 'promotion', 'Ranking updated by staff',
      `${p.name} is now ${tierId} in ${gm?.name ?? gmId}. Reason: ${reason}`, `#/player/${playerId}`);
    return { ok: true };
  });
}

export async function restoreTier(playerId, gmId, actor, reason) {
  const last = await get(`SELECT * FROM tier_history WHERE player_id=? AND gamemode_id=? AND to_tier != 'UNR'
                    ORDER BY changed_at DESC LIMIT 1`, playerId, gmId);
  if (!last) throw httpError(404, 'No previous ranking found to restore');
  return applyManualTier(playerId, gmId, last.to_tier, actor, `restore: ${reason || '—'} (restored ${last.to_tier})`);
}

export async function retireRanking(playerId, gmId, actor, reason) {
  return tx(async () => {
    const pt = await get('SELECT * FROM player_tiers WHERE player_id=? AND gamemode_id=?', playerId, gmId);
    if (!pt || pt.retired) throw httpError(404, 'Ranking not found or already retired');
    await run('UPDATE player_tiers SET retired=1, retired_at=? WHERE id=?', now(), pt.id);
    const season = (await get('SELECT id FROM seasons WHERE is_current=1 LIMIT 1'))?.id ?? null;
    await run(`INSERT INTO tier_history (id,player_id,gamemode_id,from_tier,to_tier,changed_at,type,season_id,actor_username,points_after)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
    uid('th'), playerId, gmId, pt.tier_id, pt.tier_id, now(), 'retired', season, actor.username, await overallPointsFor(playerId));
    await recomputeAchievements(playerId);
    const p = await get('SELECT name FROM players WHERE id=?', playerId);
    await audit(actor, 'tier.retire', `${p?.name ?? playerId} / ${gmId}`, { after: 'retired', reason });
    return { ok: true };
  });
}

/* ---------- queue helpers ---------- */
export async function activeQueueCount(gmId) {
  const placeholders = ACTIVE_QUEUE_STATUSES.map(() => '?').join(',');
  return (await get(`SELECT COUNT(*)::int AS c FROM test_requests WHERE gamemode_id=? AND status IN (${placeholders})`, gmId, ...ACTIVE_QUEUE_STATUSES)).c;
}
export async function queuePositionOf(requestId) {
  const r = await get('SELECT * FROM test_requests WHERE id=?', requestId);
  if (!r || r.status !== 'Waiting') return null;
  const idx = (await all(`SELECT id FROM test_requests WHERE gamemode_id=? AND status='Waiting' ORDER BY requested_at ASC`, r.gamemode_id))
    .findIndex((x) => x.id === requestId);
  return idx < 0 ? null : idx + 1;
}

/* ---------- typed http error ---------- */
export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
