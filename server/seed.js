/* LalaTiers — development demo seed.
   Creates clearly-marked demo players/results so the UI has content in dev.
   NEVER runs in production (SEED_DEV=1 required AND NODE_ENV != production). */
import { open, get, all, run, tx } from './db.js';
import { config, GM_DEFS, TIER_META, REGIONS } from './config.js';
import { uid, now, DAY } from './util.js';
import { publishResult } from './ranking.js';
import { hashPassword } from './passwords.js';

let rng = mulberry32(133742);
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const pick = (a) => a[Math.floor(rng() * a.length)];
const ri = (a, b) => a + Math.floor(rng() * (b - a + 1));
const chance = (p) => rng() < p;
const NAME_PRE = ['Vex', 'Kaz', 'Nyx', 'Zeph', 'Kairo', 'Astro', 'Lumi', 'Frost', 'Ember', 'Iron', 'Storm', 'Neo', 'Blitz', 'Volt', 'Onyx', 'Pyro', 'Lunar', 'Echo', 'Grim', 'Rune', 'Sylas', 'Thorn', 'Cobalt', 'Nova', 'Wisp', 'Yuki', 'Kori', 'Halo', 'Flux', 'Umbra'];
const NAME_SUF = ['alith', 'ion', 'ara', 'ex', 'on', 'is', 'us', 'yx', 'ora', 'ax', 'fire', 'frost', 'lock', 'craft'];
const TIER_DIST = [['HT1', .4], ['LT1', .6], ['HT2', 1.5], ['LT2', 3], ['HT3', 10], ['LT3', 18], ['HT4', 22], ['LT4', 20], ['HT5', 16], ['LT5', 9]];
const TIER_HIGH = [['HT3', 10], ['LT3', 10], ['HT4', 8], ['LT2', 5], ['HT5', 6], ['LT4', 5]];
const ORDER = Object.fromEntries(TIER_META.map((t, i) => [t.id, i]));
const POINTS = Object.fromEntries(TIER_META.map((t) => [t.id, t.points]));

export async function seedIfDev() {
  if (config.isProd || !config.seedDev) return;
  await open(); // safe when called before the server opened the DB
  if ((await get('SELECT COUNT(*)::int c FROM players')).c > 0) {
    console.log('[seed] dev seed skipped — players already exist');
    return;
  }
  console.log('[seed] seeding development demo data…');
  await seed();
  console.log('[seed] done — demo players, results and queue populated');
}

export async function seed() {
  const T = now();
  /* demo staff accounts — dev only, must_change_password forces a reset on first login */
  let adminId = uid('u');
  const testerId = uid('u');
  await tx(async () => {
    if (!(await get(`SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE r.id='owner'`))) {
      await run(`INSERT INTO users (id,username,display,password_hash,status,must_change_password,created_at) VALUES (?,?,?,?,'active',1,?)`,
        adminId, 'owner', 'Demo Owner', hashPassword('Owner#Demo1234'), T);
      await run('INSERT INTO user_roles (user_id,role_id) VALUES (?,?) ON CONFLICT (user_id,role_id) DO NOTHING', adminId, 'owner');
    } else {
      adminId = (await get(`SELECT u.id FROM users u JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE r.id='owner'`)).id;
    }
    await run(`INSERT INTO users (id,username,display,password_hash,status,must_change_password,created_at) VALUES (?,?,?,?,'active',1,?)`,
      testerId, 'tester', 'Demo Tester', hashPassword('Tester#Demo1234'), T);
    await run('INSERT INTO user_roles (user_id,role_id) VALUES (?,?) ON CONFLICT (user_id,role_id) DO NOTHING', testerId, 'tester');
    await run(`INSERT INTO users (id,username,display,password_hash,status,must_change_password,created_at) VALUES (?,?,?,?,'active',1,?)`,
      uid('u'), 'admin', 'Demo Admin', hashPassword('Admin#Demo1234'), T);
    await run('INSERT INTO user_roles (user_id,role_id) VALUES (?,?) ON CONFLICT (user_id,role_id) DO NOTHING', (await get("SELECT id FROM users WHERE LOWER(username)=LOWER(?)", 'admin')).id, 'admin');
    const aid = uid('ta');
    await run(`INSERT INTO tester_assignments (id,user_id,max_tier_id,requires_approval,can_edit_published,can_create_players,can_view_notes,max_assigned)
         VALUES (?,?,?,1,0,1,1,5)`, aid, testerId, 'HT1');
    for (const g of GM_DEFS.filter((g) => !g.hidden).map((g) => g.id)) {
      await run('INSERT INTO tester_assignments_gamemodes (assignment_id,gamemode_id) VALUES (?,?) ON CONFLICT (assignment_id,gamemode_id) DO NOTHING', aid, g);
    }
    for (const r of REGIONS) {
      await run('INSERT INTO tester_assignments_regions (assignment_id,region_id) VALUES (?,?) ON CONFLICT (assignment_id,region_id) DO NOTHING', aid, r.id);
    }
  });
  const testerPool = [{ id: testerId, username: 'tester' }];
  const names = genNames(48);
  const gmIds = GM_DEFS.filter((g) => !g.hidden).map((g) => g.id);
  const regionPairs = REGIONS.map((r) => [r.id, r.id === 'EU' ? 10 : r.id === 'NA' ? 10 : r.id === 'AS' ? 7 : r.id === 'AU' ? 3 : r.id === 'SA' ? 3 : 2]);
  const wpick = (pairs) => { const tot = pairs.reduce((a, p) => a + p[1], 0); let r = rng() * tot; for (const [v, w] of pairs) { r -= w; if (r <= 0) return v; } return pairs[pairs.length - 1][0]; };

  await tx(async () => {
    for (let i = 0; i < names.length; i++) {
      const nm = names[i];
      const id = `p${i + 1}`;
      await run(`INSERT INTO players (id,name,region,verified,created_at) VALUES (?,?,?,?,?)`,
        id, nm, wpick(regionPairs), chance(.72) ? 1 : 0, T - ri(30, 420) * DAY);
      const top3 = i < 3;
      const k = top3 ? ri(6, 8) : wpick([[1, 2], [2, 3], [3, 4], [4, 4], [5, 3], [6, 2], [7, 1]]);
      const modes = [...gmIds].sort(() => rng() - .5).slice(0, k);
      for (const gm of modes) {
        const tier = top3 ? wpick(TIER_HIGH) : wpick(TIER_DIST);
        const tester = testerPool.length ? pick(testerPool) : null;
        const startIdx = Math.min(ORDER[tier] + ri(2, 4), ORDER.LT1);
        let cur = TIER_META[startIdx].id;
        const steps = ri(2, 4);
        let d = (T - ri(30, 420) * DAY) + ri(2, 20) * DAY;
        let firstAt = null;
        for (let s = 0; s < steps; s++) {
          let nxt;
          if (s === steps - 1) nxt = tier;
          else {
            const remaining = (ORDER[tier] - startIdx) * (s + 1) / steps;
            nxt = TIER_META[Math.max(0, Math.min(9, Math.round(startIdx - remaining + (chance(.18) ? 1 : 0))))].id;
            if (ORDER[nxt] >= ORDER[cur] && chance(.7)) nxt = TIER_META[Math.max(0, ORDER[cur] - 1)].id;
          }
          if (nxt === cur) continue;
          const evDate = Math.min(d, T - ri(2, 72) * 3600e3);
          firstAt = firstAt ?? evDate;
          await run(`INSERT INTO tier_history (id,player_id,gamemode_id,from_tier,to_tier,changed_at,type,season_id,actor_username,points_after)
               VALUES (?,?,?,?,?,?,?,?,?,?)`,
          uid('th'), id, gm, cur, nxt, evDate, ORDER[nxt] < ORDER[cur] ? 'promotion' : 'demotion',
          's1', tester?.username ?? 'demo', 0);
          cur = nxt;
          d += ri(18, 70) * DAY;
        }
        if (firstAt) await run('UPDATE players SET first_test_at=?, last_test_at=? WHERE id=?', firstAt, d - ri(18, 70) * DAY, id);
        await run(`INSERT INTO player_tiers (id,player_id,gamemode_id,tier_id,peak_tier_id,prev_tier_id,retired,tester_username,season_id,source,updated_at)
             VALUES (?,?,?,?,?,'LT5','0',?,?,'import',?)`,
        `pt_${id}_${gm}`, id, gm, tier, tier, tester?.username ?? 'demo', 's1', T - ri(1, 30) * DAY);
      }
    }
    // retired legends
    for (const p of names.slice(3, 8)) {
      const pid = `p${names.indexOf(p) + 1}`;
      const pts = await all(`SELECT * FROM player_tiers WHERE player_id=?`, pid);
      if (pts.length > 1) {
        const r = pick(pts);
        await run('UPDATE player_tiers SET retired=1, retired_at=? WHERE id=?', T - ri(20, 80) * DAY, r.id);
        await run(`INSERT INTO tier_history (id,player_id,gamemode_id,from_tier,to_tier,changed_at,type,season_id,actor_username)
             VALUES (?,?,?,?,?,?,?,?,?)`, uid('th'), pid, r.gamemode_id, r.tier_id, r.tier_id, r.retired_at ?? T, 'retired', 's1', 'staff');
      }
    }
    // live queue
    const unranked = genNames(6);
    for (let i = 0; i < unranked.length; i++) {
      await run(`INSERT INTO players (id,name,region,verified,created_at) VALUES (?,?,?,0,?)`, `np${i + 1}`, unranked[i], pick(REGIONS).id, T - ri(1, 14) * DAY);
    }
    const reqs = [
      ['rq1', 'np1', 'sword', 'EU', 'Waiting', 3], ['rq2', 'np2', 'diasmp', 'NA', 'Waiting', 7],
      ['rq3', 'p12', 'axe', 'EU', 'Waiting', 11], ['rq4', 'np3', 'pot', 'EU', 'Assigned', 9],
      ['rq5', 'np4', 'uhc', 'NA', 'Accepted', 26], ['rq6', 'np5', 'mace', 'AS', 'Testing', 30],
    ];
    for (const [id, pid, gm, region, status, hours] of reqs) {
      await run(`INSERT INTO test_requests (id,player_id,player_name,gamemode_id,region,status,requested_at) VALUES (?,?,?,?,?,?,?)`,
        id, pid, (await get('SELECT name FROM players WHERE id=?', pid)).name, gm, region, status, T - hours * 3600e3);
    }
    // one published result through the real engine for the Latest feed
    const t = testerPool[0];
    if (t) {
      const player = await get('SELECT * FROM players WHERE id=?', 'np6');
      const gmRow = await get('SELECT * FROM gamemodes WHERE id=?', 'sword');
      const resId = uid('tr');
      await run(`INSERT INTO test_results (id,player_id,gamemode_id,tester_id,prev_tier_id,rec_tier_id,suggestion_tier,suggestion_avg,
            rounds_played,rounds_won,rounds_lost,evidence,public_feedback,staff_notes,status,submitted_at,created_at)
           VALUES (?,?,?,?,'LT3','LT3','LT3',7.2,8,6,2,'','Clean strafes and disciplined potions.','—','pending',?,?)`,
      resId, player.id, gmRow.id, t.id, now() - 3 * 3600e3, now() - 3 * 3600e3);
      try {
        await publishResult(resId, { id: t.id, username: t.username }, { justification: 'Dev seed — pipeline smoke test' });
      } catch (e) { /* publish may be blocked by ceilings in edge cases; harmless for seed */ }
    }
    // demo announcements
    await run(`INSERT INTO announcements (id,title,body,audience,pinned,author_id,created_at) VALUES (?,?,?,?,'1',?,?)`,
      uid('an'), 'Welcome to LalaTiers',
      'Season 1 is live. Request a test from the queue and a certified tester will take it from there.', 'public', adminId, T - 6 * DAY);
    await run(`INSERT INTO announcements (id,title,body,audience,pinned,author_id,created_at) VALUES (?,?,?,?,'0',?,?)`,
      uid('an'), 'Queue turnaround improvements', 'Two new testers were onboarded for Dia SMP — expect faster turnaround this week.', 'public', adminId, T - 2 * DAY);
  });
}

function genNames(n) {
  const used = new Set(), out = [];
  let guard = 0;
  while (out.length < n && guard++ < 4000) {
    let nm = pick(NAME_PRE);
    if (chance(.55)) nm += pick(NAME_SUF);
    if (chance(.25)) nm += ri(2, 99);
    nm = nm.slice(0, 16).replace(/[^A-Za-z0-9_]/g, '_');
    if (!used.has(nm)) { used.add(nm); out.push(nm); }
  }
  return out;
}
