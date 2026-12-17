/* LalaTiers — API v1: tester workspace + queue actions.
   Restores the full evaluation pipeline (score sheet → suggestion → deviation
   rule → approval) that v3.0.5 bypassed, enforced entirely server-side. */
import { Router, ok, fail } from '../http.js';
import { all, get, run, tx, getSetting } from '../db.js';
import {
  tierDef, tierOrder, suggestedTierFromScores, retestEligibility, publishResult,
  notify, httpError, activeQueueCount, queuePositionOf,
} from '../ranking.js';
import { can, maxTierOrder } from '../rbac.js';
import { audit } from '../audit.js';
import { validate, s, int, scores as scoresV, enumOf } from '../validate.js';
import { now, uid } from '../util.js';

export const testerApi = new Router();

async function requireTester(req) {
  if (!req.ctx.user) throw httpError(401, 'Authentication required');
  if (!(await can(req.ctx.user, 'view_tester_dashboard'))) throw httpError(403, 'Tester permissions required');
  return req.ctx.user;
}

const assignmentOf = (userId) => get('SELECT * FROM tester_assignments WHERE user_id=?', userId);

async function assignmentGms(a) {
  return (await all('SELECT gamemode_id FROM tester_assignments_gamemodes WHERE assignment_id=?', a.id)).map((r) => r.gamemode_id);
}
async function assignmentRegions(a) {
  return (await all('SELECT region_id FROM tester_assignments_regions WHERE assignment_id=?', a.id)).map((r) => r.region_id);
}

const playerByName = (name) => get('SELECT * FROM players WHERE LOWER(name) = LOWER(?)', name);

/* ---------- overview ---------- */
testerApi.get('/api/v1/tester/overview', async (req, res) => {
  const u = await requireTester(req);
  const a = await assignmentOf(u.id);
  const gms = a ? await assignmentGms(a) : [];
  const queue = gms.length ? await all(`SELECT r.*, g.name AS gamemode_name FROM test_requests r
    LEFT JOIN gamemodes g ON g.id = r.gamemode_id
    WHERE r.gamemode_id IN (${gms.map(() => '?').join(',')}) AND r.status != 'Completed' AND r.status != 'Cancelled' AND r.status != 'Expired'
    ORDER BY r.requested_at ASC LIMIT 100`, ...gms) : [];
  const mine = await all(`SELECT r.*, p.name AS player_name, g.name AS gamemode_name FROM test_results r
    LEFT JOIN players p ON p.id = r.player_id
    LEFT JOIN gamemodes g ON g.id = r.gamemode_id
    WHERE r.tester_id=? ORDER BY r.created_at DESC LIMIT 50`, u.id);
  ok(res, {
    assignment: a ? {
      gamemodes: gms, regions: await assignmentRegions(a), maxTier: a.max_tier_id,
      requiresApproval: !!a.requires_approval, canCreatePlayers: !!a.can_create_players,
      canViewNotes: !!a.can_view_notes, maxAssigned: a.max_assigned,
    } : null,
    queue: await Promise.all(queue.map(mapRequest)),
    results: mine.map(mapResult),
    activeAssigned: gms.length ? (await get(`SELECT COUNT(*)::int c FROM test_requests WHERE claimed_by=? AND status IN ('Assigned','Accepted','Scheduled','Testing')`, u.id)).c : 0,
  });
});

async function mapRequest(r) {
  return {
    id: r.id, playerId: r.player_id, player: r.player_name, gamemode: r.gamemode_id,
    gamemodeName: r.gamemode_name, region: r.region, status: r.status,
    requestedAt: r.requested_at, claimedBy: r.claimed_by,
    position: r.status === 'Waiting' ? await queuePositionOf(r.id) : null,
  };
}

function mapResult(r) {
  return {
    id: r.id, player: r.player_name ?? r.player_id, gamemode: r.gamemode_id, gamemodeName: r.gamemode_name,
    from: r.prev_tier_id, recommended: r.rec_tier_id, final: r.final_tier_id,
    suggestion: r.suggestion_tier, suggestionAvg: r.suggestion_avg,
    rounds: [r.rounds_won, r.rounds_lost], feedback: r.public_feedback,
    status: r.status, submittedAt: r.submitted_at, publishedAt: r.published_at,
    rejectionReason: r.rejection_reason, changeNote: r.change_note,
  };
}

/* ---------- queue lifecycle ---------- */
testerApi.post('/api/v1/tester/requests/:id/claim', async (req, res, params) => {
  const u = await requireTester(req);
  if (!(await can(u, 'accept_tests'))) throw httpError(403, 'Missing permission: accept_tests');
  const a = await assignmentOf(u.id);
  const r = await get('SELECT * FROM test_requests WHERE id=?', params.id);
  if (!r) throw httpError(404, 'Request not found');
  if (!a || !(await assignmentGms(a)).includes(r.gamemode_id)) throw httpError(403, 'Gamemode not in your assignments');
  if (!(await assignmentRegions(a)).includes(r.region)) throw httpError(403, 'Region not in your assignments');
  if (r.status !== 'Waiting') throw httpError(409, `Request is ${r.status}, not Waiting`);
  const active = (await get(`SELECT COUNT(*)::int c FROM test_requests WHERE claimed_by=? AND status IN ('Assigned','Accepted','Scheduled','Testing')`, u.id)).c;
  if (a && active >= a.max_assigned) throw httpError(409, `You already hold ${active} active tests (limit ${a.max_assigned})`);
  await tx(async () => {
    await run(`UPDATE test_requests SET status='Assigned', claimed_by=?, claimed_at=? WHERE id=? AND status='Waiting'`, u.id, now(), r.id);
  });
  await audit(u, 'queue.claim', `Request ${r.player_name} / ${r.gamemode_id}`, { ip: req.ctx.ip });
  ok(res, { ok: true });
});

testerApi.post('/api/v1/tester/requests/:id/advance', async (req, res, params) => {
  const u = await requireTester(req);
  const body = validate({
    status: enumOf(['Accepted', 'Scheduled', 'Testing', 'Awaiting Result', 'Expired', 'Cancelled'], {}),
    reason: s({ min: 0, max: 300, optional: true }),
  }, req.ctx.body);
  const r = await get('SELECT * FROM test_requests WHERE id=?', params.id);
  if (!r) throw httpError(404, 'Request not found');
  if (r.claimed_by !== u.id && !(await can(u, 'edit_other_results'))) throw httpError(403, 'Request is claimed by another tester');
  const allowed = { Assigned: ['Accepted', 'Cancelled', 'Expired'], Accepted: ['Scheduled', 'Testing', 'Cancelled', 'Expired'], Scheduled: ['Testing', 'Cancelled', 'Expired'], Testing: ['Awaiting Result', 'Cancelled', 'Expired'] };
  if (!(allowed[r.status] || []).includes(body.status)) {
    throw httpError(409, `Cannot move request from ${r.status} to ${body.status}`);
  }
  await tx(async () => {
    const stamp = body.status === 'Accepted' ? 'accepted_at' : body.status === 'Scheduled' ? 'scheduled_at' : body.status === 'Testing' ? 'testing_at' : body.status === 'Cancelled' ? 'cancelled_at' : null;
    if (stamp) {
      await run(`UPDATE test_requests SET status=?, ${stamp}=?${body.status === 'Cancelled' || body.status === 'Expired' ? ', cancel_reason=?' : ''} WHERE id=?`,
        body.status, now(), ...(body.status === 'Cancelled' || body.status === 'Expired' ? [body.reason ?? (body.status === 'Expired' ? 'Expired by staff' : null)] : []), r.id);
    } else {
      await run('UPDATE test_requests SET status=? WHERE id=?', body.status, r.id);
    }
  });
  await audit(u, `queue.${body.status.toLowerCase()}`, `Request ${r.player_name} / ${r.gamemode_id}`, { after: body.status, reason: body.reason ?? null, ip: req.ctx.ip });
  await notifyByRequest(r, `Test ${body.status.toLowerCase()} — ${r.player_name}`, `Your ${r.gamemode_id} request is now ${body.status}.`, '#/queue');
  ok(res, { ok: true });
});

async function notifyByRequest(r, title, body, link) {
  const lu = await get('SELECT id FROM users WHERE linked_player_id=?', r.player_id);
  if (lu) await notify(lu.id, 'queue', title, body, link);
}

/* ---------- result submission (the full pipeline) ---------- */
testerApi.post('/api/v1/tester/results', async (req, res) => {
  const u = await requireTester(req);
  if (!(await can(u, 'submit_results'))) throw httpError(403, 'Missing permission: submit_results');
  const a = await assignmentOf(u.id);
  if (!a) throw httpError(403, 'No tester assignment — ask an admin to assign you gamemodes');
  const body = validate({
    playerName: s({ min: 2, max: 16, pattern: /^[A-Za-z0-9_]+$/, patternMsg: 'must be a valid Minecraft username' }),
    gmId: s({ min: 2, max: 40 }),
    regionId: s({ min: 2, max: 12 }),
    recTier: s({ min: 2, max: 4 }),
    scores: scoresV(),
    roundsPlayed: int({ min: 0, max: 100, optional: true, default: 0 }),
    roundsWon: int({ min: 0, max: 100, optional: true, default: 0 }),
    roundsLost: int({ min: 0, max: 100, optional: true, default: 0 }),
    evidence: s({ min: 0, max: 500, optional: true }),
    publicFeedback: s({ min: 0, max: 1000, optional: true }),
    staffNotes: s({ min: 0, max: 1000, optional: true }),
    deviationNote: s({ min: 0, max: 1000, optional: true }),
    requestId: s({ min: 1, max: 64, optional: true }),
  }, req.ctx.body);
  if (!(await get('SELECT 1 FROM regions WHERE id=?', body.regionId))) throw httpError(400, 'Unknown region');
  if (body.roundsWon + body.roundsLost > body.roundsPlayed) {
    throw httpError(400, 'Rounds won + lost cannot exceed rounds played');
  }
  const out = await submitResult(u, body, { ip: req.ctx.ip });
  ok(res, out, undefined, undefined);
});

export async function submitResult(u, body, ctx) {
  const a = await assignmentOf(u.id);
  const gms = a ? await assignmentGms(a) : [];
  const regions = a ? await assignmentRegions(a) : [];
  const gm = await get('SELECT * FROM gamemodes WHERE id=? AND enabled=1', body.gmId);
  if (!gm) throw httpError(404, 'Gamemode not found or disabled');
  if (!gms.includes(gm.id)) throw httpError(403, `You are not certified for ${gm.name}`);
  if (!regions.includes(body.regionId)) throw httpError(403, `Region ${body.regionId} not in your assignments`);
  const t = await tierDef(body.recTier);
  if (!t || t.id === 'UNR') throw httpError(400, 'Select the rank earned');
  if (!(await can(u, 'override_tiers')) && (await tierOrder(body.recTier)) < (await maxTierOrder(u))) {
    throw httpError(403, `Rank ${body.recTier} exceeds your ceiling (${a.max_tier_id}) — submit for approval at your ceiling`);
  }

  let player = await playerByName(body.playerName);
  if (!player) {
    if (!a.can_create_players) throw httpError(404, 'Unknown player — ask an admin to create the profile first');
    player = await createPlayer(body.playerName, body.regionId, u);
  }
  if (player.suspended_testing) throw httpError(403, 'This player\u2019s testing access is suspended');

  // duplicate submission prevention
  const dupPending = await get(`SELECT id FROM test_results WHERE player_id=? AND gamemode_id=? AND status IN ('pending','changes_requested','draft')`, player.id, gm.id);
  if (dupPending) throw httpError(409, 'A result for this player and gamemode is already awaiting review');
  const activeReq = await get(`SELECT id,status FROM test_requests WHERE player_id=? AND gamemode_id=? AND status IN ('Waiting','Assigned','Accepted','Scheduled','Testing','Awaiting Approval')`, player.id, gm.id);
  if (activeReq && activeReq.status !== 'Awaiting Approval') throw httpError(409, `This player already has an active ${gm.name} request (${activeReq.status})`);

  const retest = await retestEligibility(player.id, gm.id);
  if (!retest.eligible) {
    throw httpError(409, `Retest cooldown active for ${gm.name} — eligible in ${retest.days} day(s)`);
  }

  // authoritative previous tier
  const currentPt = await get('SELECT tier_id FROM player_tiers WHERE player_id=? AND gamemode_id=?', player.id, gm.id);
  const prevTier = currentPt?.tier_id ?? 'UNR';
  if (body.recTier === prevTier) throw httpError(409, `Player already holds ${prevTier} in ${gm.name} — identical rank requires no test`);

  // suggestion engine + deviation rule
  const suggestion = await suggestedTierFromScores(body.scores, gm.id);
  const scoring = await getSetting('scoring');
  const deviation = Math.abs((await tierOrder(body.recTier)) - (await tierOrder(suggestion.tier)));
  let deviationNote = body.deviationNote ?? null;
  if (deviation >= (scoring.suggestionDeviation ?? 2) && (scoring.requireDeviationExplanation ?? true) && !deviationNote) {
    throw httpError(400, `Recommendation deviates ${deviation} tier(s) from the suggested ${suggestion.tier} — a written justification is required`);
  }

  const reqRow = body.requestId ? await get('SELECT * FROM test_requests WHERE id=?', body.requestId) : null;
  if (body.requestId && !reqRow) throw httpError(404, 'Linked request not found');

  const approvalGate = a.requires_approval || !(await can(u, 'publish_results'));

  return tx(async () => {
    const id = uid('tr');
    await run(`INSERT INTO test_results (id,player_id,gamemode_id,tester_id,prev_tier_id,rec_tier_id,suggestion_tier,suggestion_avg,deviation_note,
          rounds_played,rounds_won,rounds_lost,evidence,public_feedback,staff_notes,status,submitted_at,request_id,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, player.id, gm.id, u.id, prevTier, body.recTier, suggestion.tier, suggestion.avg, deviationNote,
    body.roundsPlayed, body.roundsWon, body.roundsLost, body.evidence ?? '', body.publicFeedback ?? '',
    a.can_view_notes ? (body.staffNotes ?? '') : '', approvalGate ? 'pending' : 'draft', now(), reqRow?.id ?? null, now());
    if (reqRow) await run(`UPDATE test_requests SET status='Awaiting Approval' WHERE id=?`, reqRow.id);
    await audit(u, 'test.submit', `${player.name} / ${gm.name} → ${body.recTier}`, {
      after: body.recTier, reason: deviationNote, ip: ctx?.ip,
    });
    await notify(u.id, 'results', 'Result submitted',
      approvalGate ? `Your ${gm.name} result for ${player.name} is awaiting approval.` : `Your ${gm.name} result for ${player.name} is saved as draft.`,
      '#/tester');
    // notify reviewers
    for (const reviewer of await all(`SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE r.id IN ('owner','admin') AND u.status='active'`)) {
      await notify(reviewer.id, 'approval', 'Result awaiting approval',
        `${u.display} submitted ${player.name} → ${body.recTier} (${gm.name}).`, '#/admin');
    }
    return { ok: true, resultId: id, status: approvalGate ? 'pending' : 'draft', suggestion: suggestion.tier, suggestionAvg: Math.round(suggestion.avg * 100) / 100, prevTier };
  });
}

export async function createPlayer(name, region, actor) {
  return tx(async () => {
    const id = uid('p');
    await run(`INSERT INTO players (id,name,region,verified,created_by,created_at) VALUES (?,?,?,0,?,?)`,
      id, name, region, actor?.id ?? 'system', now());
    await audit(actor ?? { username: 'system' }, 'player.create', `Player ${name} (created by tester submission)`, { ip: actor?.ip });
    return get('SELECT * FROM players WHERE id=?', id);
  });
}

/* ---------- edit own result (draft/pending/changes_requested) ---------- */
testerApi.patch('/api/v1/tester/results/:id', async (req, res, params) => {
  const u = await requireTester(req);
  const r = await get('SELECT * FROM test_results WHERE id=?', params.id);
  if (!r) throw httpError(404, 'Result not found');
  if (r.tester_id !== u.id && !(await can(u, 'edit_other_results'))) throw httpError(403, 'Not your result');
  if (r.status === 'approved') throw httpError(409, 'Published results are immutable — use an admin override');
  if (r.status === 'rejected') throw httpError(409, 'Rejected results cannot be edited');
  const body = validate({
    recTier: s({ min: 2, max: 4, optional: true }),
    scores: scoresV({ optional: true }),
    roundsPlayed: int({ min: 0, max: 100, optional: true }),
    roundsWon: int({ min: 0, max: 100, optional: true }),
    roundsLost: int({ min: 0, max: 100, optional: true }),
    evidence: s({ min: 0, max: 500, optional: true }),
    publicFeedback: s({ min: 0, max: 1000, optional: true }),
    staffNotes: s({ min: 0, max: 1000, optional: true }),
    deviationNote: s({ min: 0, max: 1000, optional: true }),
  }, req.ctx.body);
  if (body.roundsWon != null && body.roundsLost != null && r.rounds_played != null && body.roundsWon + body.roundsLost > (body.roundsPlayed ?? r.rounds_played)) {
    throw httpError(400, 'Rounds won + lost cannot exceed rounds played');
  }
  return tx(async () => {
    const next = {
      rec_tier_id: body.recTier ?? r.rec_tier_id,
      rounds_played: body.roundsPlayed ?? r.rounds_played,
      rounds_won: body.roundsWon ?? r.rounds_won,
      rounds_lost: body.roundsLost ?? r.rounds_lost,
      evidence: body.evidence ?? r.evidence,
      public_feedback: body.publicFeedback ?? r.public_feedback,
      staff_notes: r.staff_notes,
      deviation_note: body.deviationNote ?? r.deviation_note,
    };
    if (body.recTier && (await tierOrder(body.recTier)) < (await maxTierOrder(u))) {
      throw httpError(403, `Rank ${body.recTier} exceeds your ceiling`);
    }
    if (body.recTier && body.recTier === r.prev_tier_id) throw httpError(409, 'Player already holds that rank');
    const existingScores = await all('SELECT criterion_id, score FROM result_scores WHERE result_id=?', r.id);
    const suggestion = await suggestedTierFromScores(body.scores ?? Object.fromEntries(existingScores.map((x) => [x.criterion_id, x.score])), r.gamemode_id);
    const scoring = await getSetting('scoring');
    const deviation = Math.abs((await tierOrder(next.rec_tier_id)) - (await tierOrder(suggestion.tier)));
    if (deviation >= (scoring.suggestionDeviation ?? 2) && (scoring.requireDeviationExplanation ?? true) && !next.deviation_note) {
      throw httpError(400, `Recommendation deviates ${deviation} tier(s) from the suggested ${suggestion.tier} — justification required`);
    }
    await run(`UPDATE test_results SET rec_tier_id=?, rounds_played=?, rounds_won=?, rounds_lost=?, evidence=?, public_feedback=?,
         staff_notes=?, deviation_note=?, suggestion_tier=?, suggestion_avg=?, status='pending', submitted_at=? WHERE id=?`,
    next.rec_tier_id, next.rounds_played, next.rounds_won, next.rounds_lost, next.evidence, next.public_feedback,
    ((await a_canViewNotes(u)) ? (body.staffNotes ?? r.staff_notes) : r.staff_notes),
    next.deviation_note, suggestion.tier, suggestion.avg, now(), r.id);
    if (body.scores) {
      await run('DELETE FROM result_scores WHERE result_id=?', r.id);
      for (const [k, v] of Object.entries(body.scores)) {
        await run('INSERT INTO result_scores (result_id,criterion_id,score) VALUES (?,?,?)', r.id, k, v);
      }
    }
    await audit(u, 'test.update', `Result ${r.id} updated`, { after: next.rec_tier_id, ip: req.ctx.ip });
    ok(res, { ok: true });
  });
});
async function a_canViewNotes(u) {
  const a = await assignmentOf(u.id);
  return !!a?.can_view_notes || (await can(u, 'view_notes'));
}

/* ---------- own result detail (with score sheet) ---------- */
testerApi.get('/api/v1/tester/results/:id', async (req, res, params) => {
  const u = await requireTester(req);
  const r = await get('SELECT * FROM test_results WHERE id=?', params.id);
  if (!r) throw httpError(404, 'Result not found');
  if (r.tester_id !== u.id && !(await can(u, 'edit_other_results')) && !(await can(u, 'approve_results'))) {
    throw httpError(403, 'Not your result');
  }
  const scoreRows = await all('SELECT criterion_id, score FROM result_scores WHERE result_id=?', r.id);
  ok(res, {
    result: {
      ...mapResult({ ...r, player_name: (await get('SELECT name FROM players WHERE id=?', r.player_id))?.name, gamemode_name: (await get('SELECT name FROM gamemodes WHERE id=?', r.gamemode_id))?.name }),
      evidence: r.evidence,
      staffNotes: (await a_canViewNotes(u)) ? r.staff_notes : undefined,
      criteria: scoreRows.map((x) => ({ id: x.criterion_id, score: x.score })),
    },
  });
});

/* ---------- player dashboard (any signed-in account) ---------- */
testerApi.get('/api/v1/dashboard', async (req, res) => {
  const u = requireUser(req);
  const p = u.linked_player_id ? await get('SELECT * FROM players WHERE id=?', u.linked_player_id) : null;
  const mine = p ? await all(`SELECT r.*, g.name AS gamemode_name FROM test_requests r
    LEFT JOIN gamemodes g ON g.id = r.gamemode_id WHERE r.player_id=? ORDER BY r.requested_at DESC LIMIT 50`, p.id) : [];
  const notifications = await all('SELECT id,type,title,body,link,read,created_at FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 50', u.id);
  ok(res, {
    player: p ? { id: p.id, name: p.name, region: p.region, verified: !!p.verified } : null,
    requests: await Promise.all(mine.map(mapRequest)),
    notifications,
    unread: notifications.filter((n) => !n.read).length,
  });
});

testerApi.post('/api/v1/dashboard/notifications/read-all', async (req, res) => {
  const u = requireUser(req);
  await run('UPDATE notifications SET read=1 WHERE user_id=?', u.id);
  ok(res, { ok: true });
});

function requireUser(req) {
  if (!req.ctx.user) throw httpError(401, 'Authentication required');
  return req.ctx.user;
}

/* ---------- public queue request (shared with public.js) ---------- */
export async function createQueueRequest(req, res, user) {
  const body = validate({
    name: s({ min: 2, max: 16, pattern: /^[A-Za-z0-9_]{2,16}$/, patternMsg: 'must be a valid Minecraft username' }),
    gmId: s({ min: 2, max: 40 }),
    regionId: s({ min: 2, max: 12 }),
  }, req.ctx.body);
  if (!(await get('SELECT 1 FROM regions WHERE id=?', body.regionId))) throw httpError(400, 'Unknown region');
  const queueSetting = await getSetting('queue');
  if (!queueSetting.open) throw httpError(403, 'The queue is currently closed by staff');
  const gm = await get('SELECT * FROM gamemodes WHERE id=? AND enabled=1 AND hidden=0', body.gmId);
  if (!gm) throw httpError(404, 'Gamemode not found or disabled');
  let player = await playerByName(body.name);
  if (!player) {
    player = await createPlayer(body.name, body.regionId, user);
  }
  if (player.suspended_testing) throw httpError(403, 'Testing access is suspended for this account — contact staff');
  const dup = await get(`SELECT id, status FROM test_requests WHERE player_id=? AND gamemode_id=? AND status IN ('Waiting','Assigned','Accepted','Scheduled','Testing','Awaiting Result','Awaiting Approval')`, player.id, gm.id);
  if (dup) throw httpError(409, `You already have an active ${gm.name} request (${dup.status})`);
  const retest = await retestEligibility(player.id, gm.id);
  if (!retest.eligible) throw httpError(409, `Retest cooldown active for ${gm.name} — eligible in ${retest.days} day(s) (${new Date(retest.eligibleAt).toDateString()})`);
  const id = uid('rq');
  return tx(async () => {
    await run(`INSERT INTO test_requests (id,player_id,player_name,gamemode_id,region,status,requested_at) VALUES (?,?,?,?,?,'Waiting',?)`,
      id, player.id, player.name, gm.id, body.regionId, now());
    await audit(user ?? { username: body.name }, 'queue.join', `Request ${player.name} / ${gm.name} (${body.regionId})`, { ip: req.ctx.ip });
    const lu = await get('SELECT id FROM users WHERE linked_player_id=?', player.id);
    if (lu) await notify(lu.id, 'queue', 'Test request submitted', `Your ${gm.name} request is in the queue.`, '#/queue');
    const position = await queuePositionOf(id);
    return { ok: true, requestId: id, position, gamemode: gm.name };
  });
}
