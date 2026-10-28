CREATE TABLE "monthly_reports" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "month" TEXT NOT NULL,
  "source_signature" TEXT NOT NULL,
  "analysis_status" TEXT NOT NULL DEFAULT 'not_generated',
  "analysis_json" TEXT,
  "generated_at" DATETIME,
  "plan_draft_json" TEXT,
  "plan_confirmed_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "monthly_reports_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "legacy_books" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "legacy_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "author" TEXT NOT NULL DEFAULT '',
  "total_pages" INTEGER NOT NULL DEFAULT 0,
  "read_pages" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'unknown',
  "start_date" TEXT,
  "plan_end" TEXT,
  "rating" INTEGER NOT NULL DEFAULT 0,
  "imported_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "legacy_books_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "legacy_reading_notes" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "legacy_id" TEXT NOT NULL,
  "legacy_book_id" TEXT,
  "title" TEXT NOT NULL,
  "chapter" TEXT NOT NULL DEFAULT '',
  "content" TEXT NOT NULL,
  "thought" TEXT NOT NULL DEFAULT '',
  "tags" TEXT NOT NULL DEFAULT '[]',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "legacy_reading_notes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "legacy_reading_notes_legacy_book_id_fkey" FOREIGN KEY ("legacy_book_id") REFERENCES "legacy_books" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "legacy_quotes" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "legacy_id" TEXT NOT NULL,
  "legacy_book_id" TEXT,
  "text" TEXT NOT NULL,
  "chapter" TEXT NOT NULL DEFAULT '',
  "page" TEXT NOT NULL DEFAULT '',
  "feeling" TEXT NOT NULL DEFAULT '',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "legacy_quotes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "legacy_quotes_legacy_book_id_fkey" FOREIGN KEY ("legacy_book_id") REFERENCES "legacy_books" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "monthly_reports_user_id_month_key" ON "monthly_reports"("user_id", "month");
CREATE INDEX "monthly_reports_user_id_month_idx" ON "monthly_reports"("user_id", "month");
CREATE UNIQUE INDEX "legacy_books_user_id_legacy_id_key" ON "legacy_books"("user_id", "legacy_id");
CREATE INDEX "legacy_books_user_id_status_idx" ON "legacy_books"("user_id", "status");
CREATE UNIQUE INDEX "legacy_reading_notes_user_id_legacy_id_key" ON "legacy_reading_notes"("user_id", "legacy_id");
CREATE INDEX "legacy_reading_notes_user_id_legacy_book_id_idx" ON "legacy_reading_notes"("user_id", "legacy_book_id");
CREATE UNIQUE INDEX "legacy_quotes_user_id_legacy_id_key" ON "legacy_quotes"("user_id", "legacy_id");
CREATE INDEX "legacy_quotes_user_id_legacy_book_id_idx" ON "legacy_quotes"("user_id", "legacy_book_id");
