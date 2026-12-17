/* LalaTiers — configuration. Loads `.env` (simple KEY=VALUE parser, no deps).
   Vercel/serverless build: DATABASE_URL (Neon) replaces the SQLite file. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadEnv() {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    if (process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
loadEnv();

const num = (v, d) => (v === undefined || v === '' ? d : Number(v) || d);
const bool = (v, d) => (v === undefined || v === '' ? d : !(String(v) === '0' || String(v).toLowerCase() === 'false'));

const isProd = process.env.NODE_ENV === 'production';

export const config = {
  ROOT,
  isProd,
  // Postgres connection (Neon pooled connection string on Vercel).
  dbUrl: process.env.DATABASE_URL || process.env.POSTGRES_URL || '',
  dbDriver: (process.env.DB_DRIVER || '').toLowerCase(), // 'pg' | 'pglite' | '' (auto)
  dbFile: path.resolve(ROOT, process.env.DB_PATH || './data/pg'), // pglite data dir (local dev/tests)
  // Setup guard: first-run owner creation is LOCKED unless this token is set.
  setupToken: process.env.SETUP_TOKEN || '',
  // CORS allowlist (comma-separated origins, or * to allow all public read access).
  corsOrigins: (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  publicBaseUrl: process.env.PUBLIC_BASE_URL || '',
  cookieSecure: bool(process.env.COOKIE_SECURE, isProd), // HTTPS-only cookies by default in production
  sessionTtlHours: num(process.env.SESSION_TTL_HOURS, 24),
  sessionIdleMinutes: num(process.env.SESSION_IDLE_MINUTES, 120),
  apiRateLimit: num(process.env.API_RATE_LIMIT, 120),
  apiRateWindow: num(process.env.API_RATE_WINDOW, 60),
  loginRateLimit: num(process.env.LOGIN_RATE_LIMIT, 10),
  loginRateWindow: num(process.env.LOGIN_RATE_WINDOW, 300),
  scrypt: { N: num(process.env.SCRYPT_N, 16384), r: num(process.env.SCRYPT_R, 8), p: num(process.env.SCRYPT_P, 1) },
  seedDev: bool(process.env.SEED_DEV, false),
  quietErrors: bool(process.env.QUIET_ERRORS, false),
};

export const TIER_POINTS = Object.freeze({
  HT1: 60, LT1: 45, HT2: 30, LT2: 20, HT3: 10,
  LT3: 6, HT4: 4, LT4: 3, HT5: 2, LT5: 1, UNR: 0,
});

export const TIER_META = Object.freeze([
  { id: 'HT1', label: 'High Tier 1', points: 60, c: '#EAB308', lvl: 1, low: 0 },
  { id: 'LT1', label: 'Low Tier 1', points: 45, c: '#EAB308', lvl: 1, low: 1 },
  { id: 'HT2', label: 'High Tier 2', points: 30, c: '#F97316', lvl: 2, low: 0 },
  { id: 'LT2', label: 'Low Tier 2', points: 20, c: '#F97316', lvl: 2, low: 1 },
  { id: 'HT3', label: 'High Tier 3', points: 10, c: '#EF4444', lvl: 3, low: 0 },
  { id: 'LT3', label: 'Low Tier 3', points: 6, c: '#EF4444', lvl: 3, low: 1 },
  { id: 'HT4', label: 'High Tier 4', points: 4, c: '#A855F7', lvl: 4, low: 0 },
  { id: 'LT4', label: 'Low Tier 4', points: 3, c: '#A855F7', lvl: 4, low: 1 },
  { id: 'HT5', label: 'High Tier 5', points: 2, c: '#3B82F6', lvl: 5, low: 0 },
  { id: 'LT5', label: 'Low Tier 5', points: 1, c: '#3B82F6', lvl: 5, low: 1 },
  { id: 'UNR', label: 'No Rank', points: 0, c: '#71717A', lvl: 0, low: 0 },
]);

export const REGIONS = Object.freeze([
  { id: 'EU', name: 'Europe' }, { id: 'NA', name: 'North America' },
  { id: 'AS', name: 'Asia' }, { id: 'AU', name: 'Oceania' },
  { id: 'SA', name: 'South America' }, { id: 'AF', name: 'Africa' },
]);

export const TITLES = Object.freeze([
  { name: 'Combat Grandmaster', minPoints: 400, cls: 'tb-yellow', iconColor: '#facc15' },
  { name: 'Combat Master', minPoints: 250, cls: 'tb-amber', iconColor: '#fbbf24' },
  { name: 'Combat Ace', minPoints: 100, cls: 'tb-rose', iconColor: '#fb7185' },
  { name: 'Combat Specialist', minPoints: 50, cls: 'tb-purple', iconColor: '#c084fc' },
  { name: 'Combat Cadet', minPoints: 20, cls: 'tb-indigo', iconColor: '#818cf8' },
  { name: 'Combat Novice', minPoints: 10, cls: 'tb-blue', iconColor: '#60a5fa' },
  { name: 'Rookie', minPoints: 0, cls: 'tb-slate', iconColor: '#94a3b8' },
]);

export const GM_DEFS = Object.freeze([
  { id: 'vanilla', name: 'Vanilla', icon: 'vanilla', short: 'Unmodified vanilla combat', desc: 'Pure vanilla combat with zero kit modification — the rawest read on mechanics.', rules: ['Unmodified kits', 'No consumables beyond kit', 'Arena set by tester'], method: 'Neutral vanilla duels; testers score raw mechanics, spacing and adaptability with no kit crutches.', critExtra: [] },
  { id: 'nethpot', name: 'NethPot', icon: 'nethpot', short: 'Netherite potion PvP', desc: 'Classic potion PvP on full netherite kits — potency trading, sprint resets and heal discipline.', rules: ['Netherite + potions kit', 'No Ender pearls in pot modes', 'Splash accuracy counts'], method: 'Players trade splash potions in a closed arena; testers score healing discipline, potency and movement under pressure.', critExtra: [{ id: 'potaccuracy', label: 'Splash accuracy', weight: 1.5 }] },
  { id: 'diapot', name: 'Diamond Pot', icon: 'diapot', short: 'Diamond kit potion PvP', desc: 'Diamond-tier potion duels — the traditional gateway format for newer rankers.', rules: ['Diamond + potions kit', 'No Ender pearls', 'Best-of-X agreed with tester'], method: 'Same scoring as Netherite Pot on diamond kits, with emphasis on fundamentals and consistency.', critExtra: [{ id: 'potaccuracy', label: 'Splash accuracy', weight: 1.5 }] },
  { id: 'uhc', name: 'UHC', icon: 'uhc', short: 'No-regen survival combat', desc: 'Ultra Hardcore combat — no natural regeneration, apple management and clean trades decide fights.', rules: ['No regeneration', 'Gapples per kit rules', 'No head consumption mid-fight'], method: 'UHC fights scored on trade efficiency, health awareness and survival instincts under no-regen pressure.', critExtra: [{ id: 'trade', label: 'Trade efficiency', weight: 1.4 }] },
  { id: 'axe', name: 'Axe', icon: 'axe', short: 'Netherite axe combat', desc: 'Netherite axe combat: hit selection, shield breaking and crit trading in tight quarters.', rules: ['Netherite axe kit', 'Shield allowed unless mode says otherwise', 'No crystal or pearl advantage fights'], method: 'Axe duels on a controlled arena; testers score hit selection, shield-break timing and damage efficiency per round.', critExtra: [{ id: 'hittiming', label: 'Hit timing', weight: 1.5 }] },
  { id: 'mace', name: 'Mace', icon: 'mace', short: 'Wind charge & mace', desc: 'Mace combat — wind charge momentum, fall damage stacking and burst finishing.', rules: ['Mace + wind charges', 'Elytra only if arena allows', 'Height advantage is part of skill'], method: 'Mace duels scored on momentum control, wind-charge combos and heavy-hit landing rate.', critExtra: [{ id: 'momentum', label: 'Momentum control', weight: 1.5 }] },
  { id: 'pot', name: 'Pot', icon: 'pot', short: 'Classic potion PvP', desc: 'The traditional potion mode — potency trading and heal discipline on standard kits.', rules: ['Standard potions kit', 'No Ender pearls', 'Splash accuracy counts'], method: 'Classic potion duels scored on heal discipline, potency and movement under pressure.', critExtra: [{ id: 'potaccuracy', label: 'Splash accuracy', weight: 1.5 }] },
  { id: 'smp', name: 'SMP', icon: 'smp', short: 'Survival multiplayer kit', desc: 'Survival-multiplayer style combat with totems, pearls and free-kit versatility.', rules: ['Totems + pearls allowed', 'Server-approved SMP kit', 'No gear enchant stacking beyond kit'], method: 'Open-kit fights judged on versatility: totem timing, Pearl movement and adaptability across rounds.', critExtra: [{ id: 'pearlplay', label: 'Pearl play', weight: 1.3 }] },
  { id: 'sword', name: 'Sword', icon: 'sword', short: 'Classic sword combat', desc: 'The classic sword duel format — clean combos, strafing and block timing on flat kits.', rules: ['Best-of-X rounds agreed with the tester', 'No external buffs, mods or macros', 'Standard enchanted kit, no totems unless stated'], method: 'Players fight set rounds on a flat arena. Testers evaluate combo accuracy, strafe control and consistency across the series.', critExtra: [{ id: 'blocktiming', label: 'Block timing', weight: 1 }] },
  { id: 'cart', name: 'Cart', icon: 'cart', short: 'Minecart combat', desc: 'Minecart-based combat — track control, cart weaving and burst windows on rails.', rules: ['Rails arena', 'Standard cart kit', 'No cart replacing mid-round'], method: 'Minecart fights judged on track awareness, weave timing and hitting during movement windows.', critExtra: [{ id: 'trackcontrol', label: 'Track control', weight: 1.5 }] },
  { id: 'spearmace', name: 'Spear Mace', icon: 'spearmace', short: 'Spear & mace hybrid', desc: 'Reach-weapon hybrid combat — spacing, poking and disengage discipline.', rules: ['Spear-style reach kit', 'Mace finishers allowed', 'Spacing is scored'], method: 'Hybrid rounds judged on spacing discipline, poke timing and mace finisher control.', critExtra: [{ id: 'spacing', label: 'Spacing discipline', weight: 1.5 }] },
  { id: 'diasmp', name: 'Dia SMP', icon: 'diasmp', short: 'Diamond SMP kit', desc: 'Diamond-tier SMP combat — totems, pearls and versatility on a diamond budget.', rules: ['Totems + pearls allowed', 'Diamond-tier approved kit', 'No enchant stacking beyond kit'], method: 'Diamond-budget open fights judged on versatility and adaptability across rounds.', critExtra: [{ id: 'pearlplay', label: 'Pearl play', weight: 1.3 }] },
  { id: 'manhunt', name: 'Manhunt', icon: 'manhunt', hidden: 1, short: 'Manhunt chases', desc: 'Speedrunner vs hunter chases under tournament rules.', rules: ['Tournament ruleset', 'Hunter compass enabled', 'Best-of-X agreed with tester'], method: 'Chase scenarios scored on pursuit control, resource management and clutch plays.', critExtra: [] },
]);

export const BASE_CRITERIA = Object.freeze([
  { id: 'aim', label: 'Aim', weight: 1.2, desc: 'Crosshair placement and hit rate' },
  { id: 'movement', label: 'Movement', weight: 1.2, desc: 'Strafing, w-tapping, spacing' },
  { id: 'gamesense', label: 'Game sense', weight: 1, desc: 'Round awareness and prediction' },
  { id: 'reaction', label: 'Reaction time', weight: 1, desc: 'Response to sudden pressure' },
  { id: 'combo', label: 'Combo execution', weight: 1.2, desc: 'Holding and extending combos' },
  { id: 'defense', label: 'Defensive abilities', weight: 1, desc: 'Blocking, resetting, escaping' },
  { id: 'offense', label: 'Offensive abilities', weight: 1, desc: 'Pressure creation and opening' },
  { id: 'utility', label: 'Utility usage', weight: 1, desc: 'Projectiles, pearls, consumables' },
  { id: 'consistency', label: 'Consistency', weight: 1.3, desc: 'Performance stability across rounds' },
  { id: 'decisions', label: 'Decision-making', weight: 1.2, desc: 'Choices under pressure' },
  { id: 'adaptability', label: 'Adaptability', weight: 1, desc: 'Reacting to style changes' },
]);

export const PERMS = Object.freeze([
  { id: 'view_admin_panel', label: 'View admin panel', cat: 'Platform' },
  { id: 'view_tester_dashboard', label: 'View tester dashboard', cat: 'Testing' },
  { id: 'view_queue', label: 'View testing queue', cat: 'Testing' },
  { id: 'accept_tests', label: 'Claim & accept test requests', cat: 'Testing' },
  { id: 'create_players', label: 'Create player profiles', cat: 'People' },
  { id: 'submit_results', label: 'Submit test results', cat: 'Testing' },
  { id: 'edit_own_results', label: 'Edit own results', cat: 'Testing' },
  { id: 'edit_other_results', label: 'Edit other testers\u2019 results', cat: 'Testing' },
  { id: 'approve_results', label: 'Approve test results', cat: 'Testing' },
  { id: 'reject_results', label: 'Reject test results', cat: 'Testing' },
  { id: 'publish_results', label: 'Publish results directly', cat: 'Testing' },
  { id: 'override_tiers', label: 'Override tiers', cat: 'Testing' },
  { id: 'remove_rankings', label: 'Remove rankings', cat: 'Testing' },
  { id: 'view_notes', label: 'View confidential notes', cat: 'Testing' },
  { id: 'manage_gamemodes', label: 'Manage gamemodes', cat: 'Content' },
  { id: 'manage_regions', label: 'Manage regions', cat: 'Content' },
  { id: 'manage_seasons', label: 'Manage seasons', cat: 'Content' },
  { id: 'manage_announcements', label: 'Manage announcements', cat: 'Content' },
  { id: 'manage_testers', label: 'Manage tester accounts', cat: 'People' },
  { id: 'manage_users', label: 'Manage users', cat: 'People' },
  { id: 'manage_roles', label: 'Manage roles', cat: 'People' },
  { id: 'manage_permissions', label: 'Manage permissions', cat: 'People' },
  { id: 'manage_api_keys', label: 'Manage API keys', cat: 'Platform' },
  { id: 'manage_settings', label: 'Manage platform settings', cat: 'Platform' },
  { id: 'maintenance_mode', label: 'Manage maintenance mode', cat: 'Platform' },
  { id: 'view_analytics', label: 'View analytics', cat: 'Data' },
  { id: 'view_audit', label: 'View audit logs', cat: 'Data' },
  { id: 'export_data', label: 'Export data', cat: 'Data' },
  { id: 'restore_records', label: 'Restore deleted records', cat: 'Data' },
  { id: 'manage_owner', label: 'Ownership operations', cat: 'Platform' },
]);

export const TST_CORE = Object.freeze(['view_tester_dashboard', 'view_queue', 'accept_tests', 'submit_results']);

export const ROLE_DEFS_LIST = Object.freeze([
  { id: 'owner', name: 'Owner', level: 100, color: '#FFD700' },
  { id: 'admin', name: 'Admin', level: 90, color: '#FFD700' },
  { id: 'tester', name: 'Tester', level: 50, color: '#8B5CF6' },
]);

export const DEFAULT_SETTINGS = Object.freeze({
  platform: { platformName: 'LalaTiers', tagline: 'Prove Your Skill. Earn Your Tier.', serverAddress: '', discordInvite: '' },
  scoring: {
    overallMode: 'current',
    defaultRetestCooldownDays: 14,
    suggestionDeviation: 2,
    requireDeviationExplanation: true,
    suggestionThresholds: [[9, 'HT1'], [8, 'LT1'], [7, 'HT2'], [6, 'LT2'], [5, 'HT3'], [4, 'LT3'], [3, 'HT4'], [2, 'LT4'], [1, 'HT5'], [0, 'LT5']],
    approvalAlwaysForTrial: true,
  },
  queue: { open: true },
  security: { twoFAEnforcedForStaff: false },
  maintenance: { enabled: false },
  flags: { comparison: true, shareCards: true, commandPalette: true, hallOfFame: true },
});

export const QUEUE_STATUSES = Object.freeze(['Waiting', 'Assigned', 'Accepted', 'Scheduled', 'Testing', 'Awaiting Result', 'Awaiting Approval', 'Completed', 'Cancelled', 'Expired']);
export const ACTIVE_QUEUE_STATUSES = Object.freeze(['Waiting', 'Assigned', 'Accepted', 'Scheduled', 'Testing', 'Awaiting Result', 'Awaiting Approval']);
