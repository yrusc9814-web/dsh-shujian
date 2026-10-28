ALTER TABLE "books" ADD COLUMN "external_provider" TEXT;
ALTER TABLE "books" ADD COLUMN "external_work_id" TEXT;
ALTER TABLE "books" ADD COLUMN "external_volume_id" TEXT;
CREATE INDEX "books_external_provider_external_work_id_idx" ON "books"("external_provider", "external_work_id");
CREATE INDEX "books_external_provider_external_volume_id_idx" ON "books"("external_provider", "external_volume_id");

ALTER TABLE "book_editions" ADD COLUMN "provider" TEXT;
ALTER TABLE "book_editions" ADD COLUMN "provider_edition_id" TEXT;
CREATE INDEX "book_editions_provider_provider_edition_id_idx" ON "book_editions"("provider", "provider_edition_id");

ALTER TABLE "book_sources" ADD COLUMN "retrieval_status" TEXT NOT NULL DEFAULT 'not_attempted';
ALTER TABLE "book_sources" ADD COLUMN "fetched_at" DATETIME;
ALTER TABLE "book_sources" ADD COLUMN "content_hash" TEXT;
