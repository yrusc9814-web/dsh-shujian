CREATE TABLE "book_imports" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "original_file_name" TEXT NOT NULL,
  "file_type" TEXT NOT NULL,
  "file_size" INTEGER NOT NULL,
  "file_hash" TEXT NOT NULL,
  "normalized_content_hash" TEXT,
  "detected_encoding" TEXT,
  "internal_file_path" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "progress" INTEGER NOT NULL DEFAULT 0,
  "claim_token" TEXT,
  "claimed_at" DATETIME,
  "heartbeat_at" DATETIME,
  "attempt" INTEGER NOT NULL DEFAULT 0,
  "book_id" TEXT,
  "edition_id" TEXT,
  "source_id" TEXT,
  "chapter_count" INTEGER NOT NULL DEFAULT 0,
  "evidence_count" INTEGER NOT NULL DEFAULT 0,
  "character_count" INTEGER NOT NULL DEFAULT 0,
  "warning_json" TEXT NOT NULL DEFAULT '[]',
  "failure_code" TEXT,
  "failure_message" TEXT,
  "cover_path" TEXT,
  "cover_mime" TEXT,
  "duplicate_of_import_id" TEXT,
  "started_at" DATETIME,
  "completed_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "book_imports_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "book_imports_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "book_imports_edition_id_fkey" FOREIGN KEY ("edition_id") REFERENCES "book_editions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "book_imports_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "book_sources" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "book_imports_duplicate_of_import_id_fkey" FOREIGN KEY ("duplicate_of_import_id") REFERENCES "book_imports" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE INDEX "book_imports_user_id_created_at_idx" ON "book_imports"("user_id", "created_at");
CREATE INDEX "book_imports_user_id_status_idx" ON "book_imports"("user_id", "status");
CREATE INDEX "book_imports_user_id_file_hash_idx" ON "book_imports"("user_id", "file_hash");
CREATE INDEX "book_imports_normalized_content_hash_idx" ON "book_imports"("normalized_content_hash");
