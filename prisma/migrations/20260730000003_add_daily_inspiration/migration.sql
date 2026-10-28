CREATE TABLE "daily_inspiration_days" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "local_date" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "current_revision" INTEGER NOT NULL DEFAULT 0,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "daily_inspiration_days_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "daily_inspirations" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "day_id" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "user_id" TEXT NOT NULL,
  "book_id" TEXT NOT NULL,
  "edition_id" TEXT NOT NULL,
  "chapter_id" TEXT NOT NULL,
  "evidence_id" TEXT NOT NULL,
  "evidence_hash" TEXT NOT NULL,
  "source_language" TEXT NOT NULL,
  "original_text" TEXT NOT NULL,
  "translation" TEXT,
  "insight" TEXT NOT NULL,
  "model_name" TEXT,
  "favorite" BOOLEAN NOT NULL DEFAULT false,
  "reflection" TEXT NOT NULL DEFAULT '',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "daily_inspirations_day_id_fkey" FOREIGN KEY ("day_id") REFERENCES "daily_inspiration_days" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "daily_inspirations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "daily_inspirations_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "daily_inspirations_edition_id_fkey" FOREIGN KEY ("edition_id") REFERENCES "book_editions" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "daily_inspirations_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "daily_inspirations_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "daily_inspiration_days_user_id_local_date_key" ON "daily_inspiration_days"("user_id", "local_date");
CREATE INDEX "daily_inspiration_days_user_id_local_date_idx" ON "daily_inspiration_days"("user_id", "local_date");
CREATE UNIQUE INDEX "daily_inspirations_day_id_revision_key" ON "daily_inspirations"("day_id", "revision");
CREATE UNIQUE INDEX "daily_inspirations_id_user_id_key" ON "daily_inspirations"("id", "user_id");
CREATE INDEX "daily_inspirations_user_id_created_at_idx" ON "daily_inspirations"("user_id", "created_at");
CREATE INDEX "daily_inspirations_evidence_id_idx" ON "daily_inspirations"("evidence_id");
