CREATE TABLE "books" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT,
  "title" TEXT NOT NULL,
  "normalized_title" TEXT NOT NULL,
  "authors" TEXT NOT NULL DEFAULT '[]',
  "language" TEXT NOT NULL DEFAULT 'zh-CN',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "books_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "books_user_id_normalized_title_key" ON "books"("user_id", "normalized_title");
CREATE INDEX "books_normalized_title_idx" ON "books"("normalized_title");

CREATE TABLE "book_editions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "book_id" TEXT NOT NULL,
  "isbn" TEXT,
  "language" TEXT NOT NULL DEFAULT 'zh-CN',
  "publisher" TEXT,
  "publication_year" INTEGER,
  "format" TEXT,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "book_editions_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "book_editions_book_id_isbn_language_publisher_key" ON "book_editions"("book_id", "isbn", "language", "publisher");

CREATE TABLE "book_sources" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "edition_id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "license_status" TEXT NOT NULL,
  "access_status" TEXT NOT NULL,
  "grade" TEXT NOT NULL DEFAULT 'C',
  "checked_at" DATETIME,
  "cannot_learn_reason" TEXT,
  "metadata" TEXT NOT NULL DEFAULT '{}',
  CONSTRAINT "book_sources_edition_id_fkey" FOREIGN KEY ("edition_id") REFERENCES "book_editions" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "book_sources_edition_id_url_key" ON "book_sources"("edition_id", "url");

CREATE TABLE "book_chapters" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "edition_id" TEXT NOT NULL,
  "number" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "locator" TEXT,
  "availability" TEXT NOT NULL DEFAULT 'unknown',
  CONSTRAINT "book_chapters_edition_id_fkey" FOREIGN KEY ("edition_id") REFERENCES "book_editions" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "book_chapters_edition_id_number_key" ON "book_chapters"("edition_id", "number");

CREATE TABLE "book_evidence_chunks" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "source_id" TEXT NOT NULL,
  "chapter_id" TEXT,
  "kind" TEXT NOT NULL,
  "locator" TEXT,
  "content_hash" TEXT,
  "provenance" TEXT NOT NULL,
  "allowed_for_learning" BOOLEAN NOT NULL DEFAULT false,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "book_evidence_chunks_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "book_sources" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "book_evidence_chunks_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
