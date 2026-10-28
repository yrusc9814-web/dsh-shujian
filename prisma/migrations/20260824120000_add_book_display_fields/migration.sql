ALTER TABLE "books" ADD COLUMN "display_title" TEXT;
ALTER TABLE "books" ADD COLUMN "category_id" TEXT NOT NULL DEFAULT 'other';
