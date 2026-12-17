-- LalaTiers platform — initial schema (PostgreSQL / Neon).
-- Timestamps are epoch milliseconds (BIGINT), preserved 1:1 from the SQLite build.
-- Case-insensitive uniqueness is implemented with LOWER() unique indexes.

CREATE TABLE IF NOT EXISTS platform_state (
  id      INTEGER PRIMARY KEY,
  version BIGINT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS roles (
  id        TEXT PRIMARY KEY,
  name      TEXT    NOT NULL,
  level     INTEGER NOT NULL,
  color     TEXT    NOT NULL,
  is_system INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS permissions (
  id       TEXT PRIMARY KEY,
  label    TEXT NOT NULL,
  category TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id       TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS regions (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tiers (
  id         TEXT PRIMARY KEY,
  label      TEXT    NOT NULL,
  points     INTEGER NOT NULL,
  color      TEXT    NOT NULL,
  lvl        INTEGER NOT NULL,
  low        INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id                TEXT PRIMARY KEY,
  username          TEXT    NOT NULL,
  display           TEXT    NOT NULL,
  password_hash     TEXT    NOT NULL,
  status            TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  suspend_reason    TEXT,
  totp_secret       TEXT,
  totp_enabled      INTEGER NOT NULL DEFAULT 0,
  discord_tag       TEXT,
  email             TEXT,
  linked_player_id  TEXT,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  prefs             TEXT    NOT NULL DEFAULT '{}',
  created_at        BIGINT NOT NULL,
  last_login_at     BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_ci ON users(LOWER(username));
CREATE INDEX IF NOT EXISTS idx_users_display ON users(display);

CREATE TABLE IF NOT EXISTS user_roles (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE IF NOT EXISTS user_permission_overrides (
  user_id       TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission_id TEXT    NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  mode          TEXT    NOT NULL CHECK (mode IN ('plus','minus')),
  granted_by    TEXT    NOT NULL REFERENCES users(id),
  created_at    BIGINT NOT NULL,
  PRIMARY KEY (user_id, permission_id)
);

CREATE TABLE IF NOT EXISTS players (
  id               TEXT PRIMARY KEY,
  name             TEXT    NOT NULL,
  region           TEXT    NOT NULL REFERENCES regions(id),
  verified         INTEGER NOT NULL DEFAULT 0,
  verified_at      BIGINT,
  discord_tag      TEXT,
  suspended_testing INTEGER NOT NULL DEFAULT 0,
  created_by       TEXT,
  created_at       BIGINT NOT NULL,
  first_test_at    BIGINT,
  last_test_at     BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_players_name_ci ON players(LOWER(name));

CREATE TABLE IF NOT EXISTS gamemodes (
  id                   TEXT    PRIMARY KEY,
  name                 TEXT    NOT NULL UNIQUE,
  icon                 TEXT    NOT NULL,
  short                TEXT    NOT NULL DEFAULT '',
  description          TEXT    NOT NULL DEFAULT '',
  rules                TEXT    NOT NULL DEFAULT '[]',
  method               TEXT    NOT NULL DEFAULT '',
  enabled              INTEGER NOT NULL DEFAULT 1,
  hidden               INTEGER NOT NULL DEFAULT 0,
  sort_order           INTEGER NOT NULL,
  retest_cooldown_days INTEGER
);

CREATE TABLE IF NOT EXISTS gamemode_criteria (
  gamemode_id  TEXT NOT NULL REFERENCES gamemodes(id) ON DELETE CASCADE,
  criterion_id TEXT NOT NULL,
  label        TEXT NOT NULL,
  weight       DOUBLE PRECISION NOT NULL DEFAULT 1,
  PRIMARY KEY (gamemode_id, criterion_id)
);

CREATE TABLE IF NOT EXISTS seasons (
  id         TEXT PRIMARY KEY,
  name       TEXT    NOT NULL,
  start_at   BIGINT NOT NULL,
  end_at     BIGINT NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS player_tiers (
  id            TEXT PRIMARY KEY,
  player_id     TEXT    NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  gamemode_id   TEXT    NOT NULL REFERENCES gamemodes(id) ON DELETE CASCADE,
  tier_id       TEXT    NOT NULL REFERENCES tiers(id),
  peak_tier_id  TEXT    NOT NULL REFERENCES tiers(id),
  prev_tier_id  TEXT    NOT NULL REFERENCES tiers(id),
  retired       INTEGER NOT NULL DEFAULT 0,
  retired_at    BIGINT,
  tester_username TEXT,
  season_id     TEXT REFERENCES seasons(id),
  source        TEXT    NOT NULL DEFAULT 'test' CHECK (source IN ('test','manual','import')),
  updated_at    BIGINT NOT NULL,
  UNIQUE (player_id, gamemode_id)
);
CREATE INDEX IF NOT EXISTS idx_pt_board ON player_tiers(gamemode_id, retired, tier_id);

CREATE TABLE IF NOT EXISTS tier_history (
  id             TEXT PRIMARY KEY,
  player_id      TEXT    NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  gamemode_id    TEXT    NOT NULL REFERENCES gamemodes(id) ON DELETE CASCADE,
  from_tier      TEXT    NOT NULL REFERENCES tiers(id),
  to_tier        TEXT    NOT NULL REFERENCES tiers(id),
  changed_at     BIGINT NOT NULL,
  type           TEXT    NOT NULL,
  season_id      TEXT REFERENCES seasons(id),
  actor_username TEXT    NOT NULL,
  test_result_id TEXT,
  points_after   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_th_player ON tier_history(player_id, changed_at DESC);
CREATE INDEX IF NOT EXISTS idx_th_season ON tier_history(season_id, player_id);

CREATE TABLE IF NOT EXISTS test_requests (
  id            TEXT PRIMARY KEY,
  player_id     TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  player_name   TEXT NOT NULL,
  gamemode_id   TEXT NOT NULL REFERENCES gamemodes(id) ON DELETE CASCADE,
  region        TEXT NOT NULL REFERENCES regions(id),
  status        TEXT NOT NULL CHECK (status IN ('Waiting','Assigned','Accepted','Scheduled','Testing','Awaiting Result','Awaiting Approval','Completed','Cancelled','Expired')),
  requested_at  BIGINT NOT NULL,
  claimed_by    TEXT REFERENCES users(id) ON DELETE SET NULL,
  claimed_at    BIGINT,
  accepted_at   BIGINT,
  scheduled_at  BIGINT,
  testing_at    BIGINT,
  completed_at  BIGINT,
  cancelled_at  BIGINT,
  cancel_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_tr_board ON test_requests(gamemode_id, status, requested_at);
CREATE INDEX IF NOT EXISTS idx_tr_player ON test_requests(player_id, requested_at DESC);

CREATE TABLE IF NOT EXISTS test_results (
  id              TEXT PRIMARY KEY,
  player_id       TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  gamemode_id     TEXT NOT NULL REFERENCES gamemodes(id) ON DELETE CASCADE,
  tester_id       TEXT NOT NULL REFERENCES users(id),
  prev_tier_id    TEXT NOT NULL REFERENCES tiers(id),
  rec_tier_id     TEXT NOT NULL REFERENCES tiers(id),
  final_tier_id   TEXT REFERENCES tiers(id),
  override_tier_id TEXT REFERENCES tiers(id),
  suggestion_tier TEXT,
  suggestion_avg  DOUBLE PRECISION,
  deviation_note  TEXT,
  rounds_played   INTEGER NOT NULL DEFAULT 0,
  rounds_won      INTEGER NOT NULL DEFAULT 0,
  rounds_lost     INTEGER NOT NULL DEFAULT 0,
  evidence        TEXT,
  public_feedback TEXT    NOT NULL DEFAULT '',
  staff_notes     TEXT    NOT NULL DEFAULT '',
  status          TEXT    NOT NULL CHECK (status IN ('draft','pending','changes_requested','approved','rejected')),
  rejection_reason TEXT,
  change_note     TEXT,
  submitted_at    BIGINT,
  reviewed_by     TEXT REFERENCES users(id),
  reviewed_at     BIGINT,
  published_at    BIGINT,
  request_id      TEXT REFERENCES test_requests(id) ON DELETE SET NULL,
  created_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_res_player ON test_results(player_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_res_status ON test_results(status, submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_res_tester ON test_results(tester_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS result_scores (
  result_id    TEXT    NOT NULL REFERENCES test_results(id) ON DELETE CASCADE,
  criterion_id TEXT    NOT NULL,
  score        INTEGER NOT NULL CHECK (score BETWEEN 1 AND 10),
  PRIMARY KEY (result_id, criterion_id)
);

CREATE TABLE IF NOT EXISTS announcements (
  id         TEXT PRIMARY KEY,
  title      TEXT    NOT NULL,
  body       TEXT    NOT NULL,
  audience   TEXT    NOT NULL CHECK (audience IN ('public','staff')),
  pinned     INTEGER NOT NULL DEFAULT 0,
  author_id  TEXT    NOT NULL REFERENCES users(id),
  created_at BIGINT NOT NULL,
  updated_at BIGINT
);

CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT    NOT NULL,
  title      TEXT    NOT NULL,
  body       TEXT    NOT NULL,
  link       TEXT,
  read       INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id           TEXT PRIMARY KEY,
  at           BIGINT NOT NULL,
  actor_id     TEXT,
  actor_name   TEXT    NOT NULL,
  action       TEXT    NOT NULL,
  target       TEXT    NOT NULL,
  target_type  TEXT    NOT NULL DEFAULT 'record',
  before_value TEXT,
  after_value  TEXT,
  reason       TEXT,
  outcome      TEXT    NOT NULL DEFAULT 'success',
  request_id   TEXT    NOT NULL,
  ip           TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_logs(at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_logs(actor_id, at DESC);
-- append-only: block UPDATE and DELETE at the database level
CREATE OR REPLACE FUNCTION audit_no_write() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS audit_no_update ON audit_logs;
CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_no_write();
DROP TRIGGER IF EXISTS audit_no_delete ON audit_logs;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_no_write();

CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  user_id        TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at     BIGINT NOT NULL,
  last_seen_at   BIGINT NOT NULL,
  expires_at     BIGINT NOT NULL,
  revoked_at     BIGINT,
  revoked_reason TEXT,
  device         TEXT,
  ip             TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, expires_at);

CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  prefix       TEXT NOT NULL,
  scopes       TEXT NOT NULL DEFAULT '[]',
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  created_by   TEXT NOT NULL REFERENCES users(id),
  created_at   BIGINT NOT NULL,
  last_used_at BIGINT,
  rotated_at   BIGINT,
  note         TEXT
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key          TEXT    NOT NULL,
  window_start BIGINT NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

CREATE TABLE IF NOT EXISTS login_throttle (
  identity     TEXT PRIMARY KEY,
  fail_count   INTEGER NOT NULL DEFAULT 0,
  locked_until BIGINT,
  last_fail_at BIGINT
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS achievements (
  player_id      TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  achievement_id TEXT NOT NULL,
  earned_at      BIGINT,
  PRIMARY KEY (player_id, achievement_id)
);

CREATE TABLE IF NOT EXISTS tester_assignments (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT    NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  max_tier_id        TEXT    NOT NULL REFERENCES tiers(id),
  requires_approval  INTEGER NOT NULL DEFAULT 1,
  can_edit_published INTEGER NOT NULL DEFAULT 0,
  can_create_players INTEGER NOT NULL DEFAULT 1,
  can_view_notes     INTEGER NOT NULL DEFAULT 0,
  max_assigned       INTEGER NOT NULL DEFAULT 5
);

CREATE TABLE IF NOT EXISTS tester_assignments_gamemodes (
  assignment_id TEXT NOT NULL REFERENCES tester_assignments(id) ON DELETE CASCADE,
  gamemode_id   TEXT NOT NULL REFERENCES gamemodes(id) ON DELETE CASCADE,
  PRIMARY KEY (assignment_id, gamemode_id)
);

CREATE TABLE IF NOT EXISTS tester_assignments_regions (
  assignment_id TEXT NOT NULL REFERENCES tester_assignments(id) ON DELETE CASCADE,
  region_id     TEXT NOT NULL REFERENCES regions(id),
  PRIMARY KEY (assignment_id, region_id)
);

CREATE TABLE IF NOT EXISTS player_link_codes (
  code       TEXT PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by TEXT    NOT NULL REFERENCES users(id),
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at    BIGINT
);

CREATE TABLE IF NOT EXISTS rank_movement (
  player_id  TEXT PRIMARY KEY REFERENCES players(id) ON DELETE CASCADE,
  delta      INTEGER NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL
);
