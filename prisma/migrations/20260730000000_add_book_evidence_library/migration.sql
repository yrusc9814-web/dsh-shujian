ALTER TABLE "book_evidence_chunks" ADD COLUMN "content" TEXT;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "paragraph_start" INTEGER;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "paragraph_end" INTEGER;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "sequence" INTEGER;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "character_count" INTEGER;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "fetched_at" DATETIME;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "is_active" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "retired_at" DATETIME;
ALTER TABLE "book_evidence_chunks" ADD COLUMN "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE "knowledge_points" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "evidence_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "content" TEXT NOT NULL,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "knowledge_points_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "book_evidence_chunks_source_id_content_hash_idx" ON "book_evidence_chunks"("source_id", "content_hash");
CREATE INDEX "book_evidence_chunks_source_id_is_active_idx" ON "book_evidence_chunks"("source_id", "is_active");
CREATE INDEX "book_evidence_chunks_chapter_id_is_active_sequence_idx" ON "book_evidence_chunks"("chapter_id", "is_active", "sequence");
CREATE INDEX "knowledge_points_evidence_id_idx" ON "knowledge_points"("evidence_id");
