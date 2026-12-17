-- 0004_d1_book_packs.sql
-- T-M4-B5b：纯 D1 分块书包存储（免 R2，保持既有 HTTP 契约 100% 兼容）。
-- - d1_book_pack_objects：每个对象一行元数据（大小 / etag / customMetadata / 更新时间）
-- - d1_book_pack_chunks：对象按 256KB 分块存 BLOB，避免单条 SQL 参数体积过大

CREATE TABLE IF NOT EXISTS d1_book_pack_objects (
  object_key TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  http_etag TEXT NOT NULL,
  custom_metadata_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS d1_book_pack_chunks (
  object_key TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (object_key, chunk_index)
);
