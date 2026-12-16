-- 0002_sync_club_packs.sql
-- T-M4-B2：同步事件流水、历史补录封印、权威周分冻结、书院动态与共享划线投影。

CREATE TABLE IF NOT EXISTS sync_events (
  server_seq INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id TEXT NOT NULL REFERENCES members(id),
  device_id TEXT NOT NULL,
  client_event_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  local_date TEXT NOT NULL,
  historical INTEGER NOT NULL DEFAULT 0 CHECK (historical IN (0, 1)),
  payload_json TEXT NOT NULL,
  scoring_date TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  UNIQUE (member_id, client_event_id)
);
CREATE INDEX IF NOT EXISTS idx_sync_events_member_seq ON sync_events (member_id, server_seq);
CREATE INDEX IF NOT EXISTS idx_sync_events_member_scoring_date ON sync_events (member_id, scoring_date);

CREATE TABLE IF NOT EXISTS bootstrap_seals (
  member_id TEXT NOT NULL REFERENCES members(id),
  device_id TEXT NOT NULL,
  completed_at_ms INTEGER NOT NULL,
  sealed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (member_id, device_id)
);

CREATE TABLE IF NOT EXISTS frozen_weekly_scores (
  week_start TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  daily_points INTEGER NOT NULL DEFAULT 0,
  sprint_bonus_points INTEGER NOT NULL DEFAULT 0,
  total_points INTEGER NOT NULL DEFAULT 0,
  study_day_count INTEGER NOT NULL DEFAULT 0,
  frozen_at_ms INTEGER NOT NULL,
  PRIMARY KEY (week_start, member_id)
);

CREATE TABLE IF NOT EXISTS club_reading_states (
  member_id TEXT NOT NULL,
  book_key TEXT NOT NULL,
  reset_epoch INTEGER NOT NULL DEFAULT 0,
  chapter_index INTEGER NOT NULL DEFAULT 0,
  paragraph_index INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (member_id, book_key)
);

CREATE TABLE IF NOT EXISTS club_checkins (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  server_seq INTEGER NOT NULL,
  action_id TEXT NOT NULL,
  book_id TEXT,
  title TEXT,
  note TEXT,
  scoring_date TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_club_checkins_created_at ON club_checkins (created_at_ms DESC, server_seq DESC);

CREATE TABLE IF NOT EXISTS club_checkin_likes (
  checkin_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (checkin_id, member_id)
);

CREATE TABLE IF NOT EXISTS club_highlights (
  member_id TEXT NOT NULL,
  highlight_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  pack_id TEXT,
  pack_version INTEGER,
  chapter_index INTEGER NOT NULL,
  paragraph_index INTEGER NOT NULL,
  chapter_content_hash TEXT NOT NULL,
  quote TEXT NOT NULL,
  note TEXT,
  user_note TEXT,
  shared_to_club INTEGER NOT NULL DEFAULT 0 CHECK (shared_to_club IN (0, 1)),
  deleted_at_ms INTEGER,
  server_seq INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (member_id, highlight_id)
);
CREATE INDEX IF NOT EXISTS idx_club_highlights_pack ON club_highlights (pack_id, shared_to_club, deleted_at_ms);

CREATE TABLE IF NOT EXISTS club_pokes (
  id TEXT PRIMARY KEY,
  from_member_id TEXT NOT NULL,
  to_member_id TEXT NOT NULL,
  poke_date TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  read_at_ms INTEGER,
  UNIQUE (from_member_id, to_member_id, poke_date)
);
CREATE INDEX IF NOT EXISTS idx_club_pokes_to_unread ON club_pokes (to_member_id, read_at_ms);
