-- 0003_sprints.sql
-- T-M4-B5a（VAN-255）：周末限时 10 题冲榜赛。
-- - sprint_events：冻结 10 道客观题快照 + 归属上海自然周（award_week_start）
-- - sprint_submissions：独立计分，绝不写入 sync_events，彻底隔离日常分

CREATE TABLE IF NOT EXISTS sprint_events (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  pack_version INTEGER NOT NULL,
  book_title TEXT NOT NULL,
  window_start_ms INTEGER NOT NULL,
  window_end_ms INTEGER NOT NULL,
  award_week_start TEXT NOT NULL,
  questions_snapshot_json TEXT NOT NULL,
  settled_at_ms INTEGER,
  created_by_member_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sprint_events_award_week ON sprint_events (award_week_start);
CREATE INDEX IF NOT EXISTS idx_sprint_events_window_end ON sprint_events (window_end_ms DESC);

CREATE TABLE IF NOT EXISTS sprint_submissions (
  sprint_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  deadline_ms INTEGER NOT NULL,
  submitted_at_ms INTEGER,
  answers_json TEXT,
  correct_count INTEGER,
  effective_elapsed_sec INTEGER,
  score INTEGER,
  eligible_for_leaderboard INTEGER,
  rank INTEGER,
  bonus_points INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (sprint_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_sprint_submissions_sprint ON sprint_submissions (sprint_id, submitted_at_ms);
