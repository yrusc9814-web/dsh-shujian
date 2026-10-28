-- CreateTable
CREATE TABLE "book_training_pools" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "book_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "target_count" INTEGER NOT NULL DEFAULT 30,
    "ready_count" INTEGER NOT NULL DEFAULT 0,
    "claim_token" TEXT,
    "claimed_at" DATETIME,
    "heartbeat_at" DATETIME,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "started_at" DATETIME,
    "completed_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "book_training_pools_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "book_training_pools_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "pool_questions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "pool_id" TEXT NOT NULL,
    "book_id" TEXT NOT NULL,
    "chapter_id" TEXT,
    "evidence_id" TEXT,
    "evidence_hash" TEXT,
    "source_grade" TEXT,
    "knowledge_point_id" TEXT,
    "is_review" BOOLEAN NOT NULL DEFAULT false,
    "sequence" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "scenario" TEXT,
    "prompt" TEXT NOT NULL,
    "options" TEXT NOT NULL DEFAULT '[]',
    "option_explanations" TEXT NOT NULL DEFAULT '{}',
    "reference_answer" TEXT NOT NULL,
    "explanation" TEXT NOT NULL,
    "common_mistake" TEXT,
    "scoring_rule" TEXT NOT NULL,
    "difficulty" TEXT NOT NULL,
    "source_chunk_ids" TEXT,
    "source_quotes" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "pool_questions_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "book_training_pools" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "pool_questions_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "pool_questions_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "pool_questions_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "pool_questions_knowledge_point_id_fkey" FOREIGN KEY ("knowledge_point_id") REFERENCES "knowledge_points" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "training_runs" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "book_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "cursor" INTEGER NOT NULL DEFAULT 0,
    "question_ids_json" TEXT NOT NULL DEFAULT '[]',
    "skipped_question_ids_json" TEXT NOT NULL DEFAULT '[]',
    "started_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "training_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "training_runs_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "book_training_pools" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "training_runs_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "pool_grading_records" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "pool_question_id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "answer" TEXT NOT NULL,
    "score" INTEGER,
    "is_correct" BOOLEAN,
    "status" TEXT NOT NULL DEFAULT 'graded',
    "rationale" TEXT NOT NULL DEFAULT '',
    "dimension_scores" TEXT NOT NULL DEFAULT '{}',
    "reference_answer_snapshot" TEXT NOT NULL,
    "rubric_snapshot" TEXT NOT NULL DEFAULT '',
    "evidence_id_snapshot" TEXT NOT NULL,
    "evidence_hash_snapshot" TEXT NOT NULL,
    "prompt_version" TEXT NOT NULL DEFAULT 'objective-v1',
    "model_name" TEXT,
    "graded_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "pool_grading_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "pool_grading_records_pool_question_id_fkey" FOREIGN KEY ("pool_question_id") REFERENCES "pool_questions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "pool_grading_records_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "book_training_pools" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "pool_answer_records" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "pool_question_id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "review_item_id" TEXT,
    "book_id" TEXT NOT NULL,
    "chapter_id" TEXT,
    "evidence_id" TEXT,
    "evidence_hash" TEXT,
    "knowledge_point_id" TEXT,
    "local_date" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "question_type" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'pool',
    "answer" TEXT NOT NULL,
    "score" INTEGER,
    "is_correct" BOOLEAN,
    "status" TEXT NOT NULL,
    "is_final" BOOLEAN NOT NULL DEFAULT true,
    "rationale" TEXT NOT NULL DEFAULT '',
    "dimension_scores" TEXT NOT NULL DEFAULT '{}',
    "answered_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "pool_answer_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "pool_answer_records_pool_question_id_fkey" FOREIGN KEY ("pool_question_id") REFERENCES "pool_questions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "pool_answer_records_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "book_training_pools" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "pool_answer_records_review_item_id_fkey" FOREIGN KEY ("review_item_id") REFERENCES "review_items" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "pool_answer_records_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "pool_answer_records_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "pool_answer_records_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_books" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT,
    "title" TEXT NOT NULL,
    "normalized_title" TEXT NOT NULL,
    "authors" TEXT NOT NULL DEFAULT '[]',
    "language" TEXT NOT NULL DEFAULT 'zh-CN',
    "external_provider" TEXT,
    "external_work_id" TEXT,
    "external_volume_id" TEXT,
    "metadata" TEXT NOT NULL DEFAULT '{}',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "books_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_books" ("authors", "created_at", "external_provider", "external_volume_id", "external_work_id", "id", "language", "normalized_title", "title", "updated_at", "user_id") SELECT "authors", "created_at", "external_provider", "external_volume_id", "external_work_id", "id", "language", "normalized_title", "title", "updated_at", "user_id" FROM "books";
DROP TABLE "books";
ALTER TABLE "new_books" RENAME TO "books";
CREATE INDEX "books_normalized_title_idx" ON "books"("normalized_title");
CREATE UNIQUE INDEX "books_user_id_normalized_title_key" ON "books"("user_id", "normalized_title");
CREATE TABLE "new_review_items" (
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
    "updated_at" DATETIME NOT NULL,
    "pool_question_id" TEXT,
    "pool_id" TEXT,
    CONSTRAINT "review_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "review_items_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "learning_sessions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "review_items_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "review_items_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "review_items_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "review_items_knowledge_point_id_fkey" FOREIGN KEY ("knowledge_point_id") REFERENCES "knowledge_points" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "review_items_original_question_id_fkey" FOREIGN KEY ("original_question_id") REFERENCES "learning_questions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "review_items_pool_question_id_fkey" FOREIGN KEY ("pool_question_id") REFERENCES "pool_questions" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "review_items_pool_id_fkey" FOREIGN KEY ("pool_id") REFERENCES "book_training_pools" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_review_items" ("book_id", "chapter_id", "consecutive_correct", "created_at", "evidence_hash", "evidence_id", "evidence_snapshot", "first_wrong_at", "id", "knowledge_point_id", "last_answer", "last_rationale", "last_result", "last_reviewed_at", "mastery_confirmation", "next_review_date", "original_question_id", "original_question_key", "pause_reason", "question_snapshot", "question_type", "reference_answer", "review_count", "session_id", "stage", "status", "updated_at", "user_id") SELECT "book_id", "chapter_id", "consecutive_correct", "created_at", "evidence_hash", "evidence_id", "evidence_snapshot", "first_wrong_at", "id", "knowledge_point_id", "last_answer", "last_rationale", "last_result", "last_reviewed_at", "mastery_confirmation", "next_review_date", "original_question_id", "original_question_key", "pause_reason", "question_snapshot", "question_type", "reference_answer", "review_count", "session_id", "stage", "status", "updated_at", "user_id" FROM "review_items";
DROP TABLE "review_items";
ALTER TABLE "new_review_items" RENAME TO "review_items";
CREATE INDEX "review_items_original_question_id_idx" ON "review_items"("original_question_id");
CREATE INDEX "review_items_user_id_status_next_review_date_idx" ON "review_items"("user_id", "status", "next_review_date");
CREATE INDEX "review_items_book_id_chapter_id_status_idx" ON "review_items"("book_id", "chapter_id", "status");
CREATE INDEX "review_items_evidence_id_idx" ON "review_items"("evidence_id");
CREATE UNIQUE INDEX "review_items_user_id_original_question_key_key" ON "review_items"("user_id", "original_question_key");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "book_training_pools_user_id_status_idx" ON "book_training_pools"("user_id", "status");

-- CreateIndex
CREATE INDEX "book_training_pools_user_id_book_id_idx" ON "book_training_pools"("user_id", "book_id");

-- CreateIndex
CREATE INDEX "book_training_pools_book_id_idx" ON "book_training_pools"("book_id");

-- CreateIndex
CREATE INDEX "pool_questions_book_id_idx" ON "pool_questions"("book_id");

-- CreateIndex
CREATE INDEX "pool_questions_evidence_id_idx" ON "pool_questions"("evidence_id");

-- CreateIndex
CREATE INDEX "pool_questions_knowledge_point_id_idx" ON "pool_questions"("knowledge_point_id");

-- CreateIndex
CREATE UNIQUE INDEX "pool_questions_pool_id_sequence_key" ON "pool_questions"("pool_id", "sequence");

-- CreateIndex
CREATE INDEX "training_runs_user_id_status_idx" ON "training_runs"("user_id", "status");

-- CreateIndex
CREATE INDEX "training_runs_user_id_book_id_status_idx" ON "training_runs"("user_id", "book_id", "status");

-- CreateIndex
CREATE INDEX "training_runs_pool_id_idx" ON "training_runs"("pool_id");

-- CreateIndex
CREATE INDEX "pool_grading_records_user_id_status_graded_at_idx" ON "pool_grading_records"("user_id", "status", "graded_at");

-- CreateIndex
CREATE INDEX "pool_grading_records_pool_question_id_idx" ON "pool_grading_records"("pool_question_id");

-- CreateIndex
CREATE UNIQUE INDEX "pool_grading_records_user_id_pool_question_id_key" ON "pool_grading_records"("user_id", "pool_question_id");

-- CreateIndex
CREATE INDEX "pool_answer_records_user_id_local_date_source_idx" ON "pool_answer_records"("user_id", "local_date", "source");

-- CreateIndex
CREATE INDEX "pool_answer_records_user_id_book_id_idx" ON "pool_answer_records"("user_id", "book_id");

-- CreateIndex
CREATE INDEX "pool_answer_records_pool_question_id_idx" ON "pool_answer_records"("pool_question_id");

-- CreateIndex
CREATE INDEX "pool_answer_records_review_item_id_idx" ON "pool_answer_records"("review_item_id");
