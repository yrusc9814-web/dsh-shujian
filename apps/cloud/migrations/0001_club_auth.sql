-- 0001_club_auth.sql
-- Glint 私有书院鉴权：单行书院元信息、成员、会话、邀请码、换机转移码与全局防穷举计数。
-- 安全铁律：库内只保存 SHA-256 hex 摘要，绝不保存任何明文 Token 或明文 8 位码。

CREATE TABLE IF NOT EXISTS club_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  club_initialized INTEGER NOT NULL DEFAULT 0 CHECK (club_initialized IN (0, 1)),
  club_name TEXT,
  redeem_locked_until_ms INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER,
  updated_at_ms INTEGER
);

INSERT OR IGNORE INTO club_meta (id) VALUES (1);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
  avatar_hue INTEGER NOT NULL DEFAULT 200,
  status TEXT NOT NULL CHECK (status IN ('active', 'removed')),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  removed_at_ms INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id),
  token_hash TEXT NOT NULL UNIQUE,
  device_label TEXT,
  created_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS invite_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  created_by_member_id TEXT NOT NULL REFERENCES members(id),
  note TEXT,
  expires_at_ms INTEGER NOT NULL,
  used_by_member_id TEXT,
  used_at_ms INTEGER,
  revoked_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS transfer_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  target_member_id TEXT NOT NULL REFERENCES members(id),
  issued_by_type TEXT NOT NULL CHECK (issued_by_type IN ('self', 'admin', 'cli')),
  issued_by_member_id TEXT,
  expires_at_ms INTEGER NOT NULL,
  used_at_ms INTEGER,
  revoked_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limit_failures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  failed_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_member_id ON sessions (member_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at_ms ON sessions (expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_invite_codes_expires_at_ms ON invite_codes (expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_invite_codes_created_by_member_id ON invite_codes (created_by_member_id);
CREATE INDEX IF NOT EXISTS idx_transfer_codes_target_member_id ON transfer_codes (target_member_id);
CREATE INDEX IF NOT EXISTS idx_transfer_codes_expires_at_ms ON transfer_codes (expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_rate_limit_failures_failed_at_ms ON rate_limit_failures (failed_at_ms);
