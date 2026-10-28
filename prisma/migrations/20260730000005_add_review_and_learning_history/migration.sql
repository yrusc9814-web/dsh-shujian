ALTER TABLE "book_chapters" ADD COLUMN "order_index" INTEGER;
ALTER TABLE "learning_questions" ADD COLUMN "review_item_id" TEXT;
ALTER TABLE "learning_questions" ADD COLUMN "knowledge_point_id" TEXT;
ALTER TABLE "learning_grading_records" ADD COLUMN "dimension_scores" TEXT NOT NULL DEFAULT '{}';

CREATE TABLE "review_items" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "original_question_id" TEXT,
  "original_question_key" TEXT NOT NULL,
  "question_snapshot" TEXT NOT NULL,
  "question_type" TEXT NOT NULL,
  "reference_answer" TEXT NOT NULL,
  "last_answer" TEXT NOT NULL DEFAULT '',
  "last_rationale" TEXT NOT NULL DEFAULT '',
  "session_id" TEXT NOT NULL,
  "book_id" TEXT NOT NULL,
  "chapter_id" TEXT NOT NULL,
  "evidence_id" TEXT NOT NULL,
  "knowledge_point_id" TEXT,
  "evidence_hash" TEXT NOT NULL,
  "evidence_snapshot" TEXT NOT NULL,
  "first_wrong_at" DATETIME NOT NULL,
  "next_review_date" TEXT NOT NULL,
  "stage" INTEGER NOT NULL DEFAULT 0,
  "consecutive_correct" INTEGER NOT NULL DEFAULT 0,
  "review_count" INTEGER NOT NULL DEFAULT 0,
  "last_result" TEXT NOT NULL DEFAULT 'wrong',
  "last_reviewed_at" DATETIME,
  "mastery_confirmation" BOOLEAN NOT NULL DEFAULT false,
  "status" TEXT NOT NULL DEFAULT 'active',
  "pause_reason" TEXT,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "review_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "review_items_original_question_id_fkey" FOREIGN KEY ("original_question_id") REFERENCES "learning_questions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "review_items_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "learning_sessions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "review_items_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "review_items_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "review_items_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "review_items_knowledge_point_id_fkey" FOREIGN KEY ("knowledge_point_id") REFERENCES "knowledge_points" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE TABLE "learning_answer_records" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "question_id" TEXT NOT NULL,
  "session_id" TEXT NOT NULL,
  "review_item_id" TEXT,
  "book_id" TEXT NOT NULL,
  "chapter_id" TEXT NOT NULL,
  "evidence_id" TEXT NOT NULL,
  "evidence_hash" TEXT NOT NULL,
  "local_date" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "question_type" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "answer" TEXT NOT NULL,
  "score" INTEGER,
  "is_correct" BOOLEAN,
  "status" TEXT NOT NULL,
  "is_final" BOOLEAN NOT NULL DEFAULT true,
  "rationale" TEXT NOT NULL DEFAULT '',
  "dimension_scores" TEXT NOT NULL DEFAULT '{}',
  "answered_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_answer_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_answer_records_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "learning_questions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_answer_records_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "learning_sessions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_answer_records_review_item_id_fkey" FOREIGN KEY ("review_item_id") REFERENCES "review_items" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "learning_answer_records_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "learning_answer_records_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "learning_answer_records_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "learning_answer_records_score_range" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 10))
);

CREATE TABLE "knowledge_mastery" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "knowledge_point_id" TEXT NOT NULL,
  "book_id" TEXT NOT NULL,
  "chapter_id" TEXT NOT NULL,
  "evidence_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'unseen',
  "appearance_count" INTEGER NOT NULL DEFAULT 0,
  "correct_count" INTEGER NOT NULL DEFAULT 0,
  "consecutive_correct" INTEGER NOT NULL DEFAULT 0,
  "interval_review_count" INTEGER NOT NULL DEFAULT 0,
  "recent_scores" TEXT NOT NULL DEFAULT '[]',
  "recent_results" TEXT NOT NULL DEFAULT '[]',
  "dimension_scores" TEXT NOT NULL DEFAULT '{}',
  "last_answered_date" TEXT,
  "overdue" BOOLEAN NOT NULL DEFAULT false,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "knowledge_mastery_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "knowledge_mastery_knowledge_point_id_fkey" FOREIGN KEY ("knowledge_point_id") REFERENCES "knowledge_points" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "knowledge_mastery_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "learning_days" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "local_date" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "practice_count" INTEGER NOT NULL DEFAULT 0,
  "answer_count" INTEGER NOT NULL DEFAULT 0,
  "new_answer_count" INTEGER NOT NULL DEFAULT 0,
  "review_answer_count" INTEGER NOT NULL DEFAULT 0,
  "inspiration_count" INTEGER NOT NULL DEFAULT 0,
  "streak_days" INTEGER NOT NULL DEFAULT 0,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_days_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "learning_paths" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "book_id" TEXT NOT NULL,
  "chapter_ids" TEXT NOT NULL DEFAULT '[]',
  "current_chapter_id" TEXT,
  "learned_chapter_ids" TEXT NOT NULL DEFAULT '[]',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "learning_paths_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_paths_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "review_items_user_id_original_question_key_key" ON "review_items"("user_id", "original_question_key");
CREATE INDEX "review_items_original_question_id_idx" ON "review_items"("original_question_id");
CREATE INDEX "review_items_user_id_status_next_review_date_idx" ON "review_items"("user_id", "status", "next_review_date");
CREATE INDEX "review_items_book_id_chapter_id_status_idx" ON "review_items"("book_id", "chapter_id", "status");
CREATE INDEX "review_items_evidence_id_idx" ON "review_items"("evidence_id");
CREATE UNIQUE INDEX "learning_answer_records_user_id_question_id_local_date_key" ON "learning_answer_records"("user_id", "question_id", "local_date");
CREATE INDEX "learning_answer_records_user_id_local_date_source_idx" ON "learning_answer_records"("user_id", "local_date", "source");
CREATE INDEX "learning_answer_records_user_id_book_id_chapter_id_idx" ON "learning_answer_records"("user_id", "book_id", "chapter_id");
CREATE INDEX "learning_answer_records_review_item_id_idx" ON "learning_answer_records"("review_item_id");
CREATE UNIQUE INDEX "knowledge_mastery_user_id_knowledge_point_id_key" ON "knowledge_mastery"("user_id", "knowledge_point_id");
CREATE INDEX "knowledge_mastery_user_id_status_idx" ON "knowledge_mastery"("user_id", "status");
CREATE INDEX "knowledge_mastery_user_id_book_id_chapter_id_idx" ON "knowledge_mastery"("user_id", "book_id", "chapter_id");
CREATE UNIQUE INDEX "learning_days_user_id_local_date_key" ON "learning_days"("user_id", "local_date");
CREATE INDEX "learning_days_user_id_local_date_idx" ON "learning_days"("user_id", "local_date");
CREATE UNIQUE INDEX "learning_paths_user_id_book_id_key" ON "learning_paths"("user_id", "book_id");
CREATE INDEX "learning_paths_user_id_updated_at_idx" ON "learning_paths"("user_id", "updated_at");
CREATE INDEX "learning_questions_review_item_id_idx" ON "learning_questions"("review_item_id");
CREATE INDEX "learning_questions_knowledge_point_id_idx" ON "learning_questions"("knowledge_point_id");
