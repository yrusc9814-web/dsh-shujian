/*
  Warnings:

  - Added the required column `book_id` to the `knowledge_points` table without a default value. This is not possible if the table is not empty.

*/
-- DropIndex
DROP INDEX "book_editions_provider_provider_edition_id_idx";

-- DropIndex
DROP INDEX "books_external_provider_external_volume_id_idx";

-- DropIndex
DROP INDEX "books_external_provider_external_work_id_idx";

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_book_evidence_chunks" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source_id" TEXT NOT NULL,
    "chapter_id" TEXT,
    "kind" TEXT NOT NULL,
    "locator" TEXT,
    "content" TEXT,
    "content_hash" TEXT,
    "paragraph_start" INTEGER,
    "paragraph_end" INTEGER,
    "sequence" INTEGER,
    "character_count" INTEGER,
    "provenance" TEXT NOT NULL,
    "allowed_for_learning" BOOLEAN NOT NULL DEFAULT false,
    "fetched_at" DATETIME,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "retired_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "book_evidence_chunks_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "book_sources" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "book_evidence_chunks_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_book_evidence_chunks" ("allowed_for_learning", "chapter_id", "character_count", "content", "content_hash", "created_at", "fetched_at", "id", "is_active", "kind", "locator", "paragraph_end", "paragraph_start", "provenance", "retired_at", "sequence", "source_id", "updated_at") SELECT "allowed_for_learning", "chapter_id", "character_count", "content", "content_hash", "created_at", "fetched_at", "id", "is_active", "kind", "locator", "paragraph_end", "paragraph_start", "provenance", "retired_at", "sequence", "source_id", "updated_at" FROM "book_evidence_chunks";
DROP TABLE "book_evidence_chunks";
ALTER TABLE "new_book_evidence_chunks" RENAME TO "book_evidence_chunks";
CREATE INDEX "book_evidence_chunks_source_id_content_hash_idx" ON "book_evidence_chunks"("source_id", "content_hash");
CREATE INDEX "book_evidence_chunks_source_id_is_active_idx" ON "book_evidence_chunks"("source_id", "is_active");
CREATE INDEX "book_evidence_chunks_chapter_id_is_active_sequence_idx" ON "book_evidence_chunks"("chapter_id", "is_active", "sequence");
CREATE TABLE "new_knowledge_mastery" (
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
    "mastery_score" INTEGER NOT NULL DEFAULT 0,
    "recent_scores" TEXT NOT NULL DEFAULT '[]',
    "recent_results" TEXT NOT NULL DEFAULT '[]',
    "dimension_scores" TEXT NOT NULL DEFAULT '{}',
    "last_answered_date" TEXT,
    "last_practiced_at" DATETIME,
    "next_review_at" DATETIME,
    "overdue" BOOLEAN NOT NULL DEFAULT false,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "knowledge_mastery_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "knowledge_mastery_knowledge_point_id_fkey" FOREIGN KEY ("knowledge_point_id") REFERENCES "knowledge_points" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "knowledge_mastery_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_knowledge_mastery" ("appearance_count", "book_id", "chapter_id", "consecutive_correct", "correct_count", "dimension_scores", "evidence_id", "id", "interval_review_count", "knowledge_point_id", "last_answered_date", "overdue", "recent_results", "recent_scores", "status", "updated_at", "user_id") SELECT "appearance_count", "book_id", "chapter_id", "consecutive_correct", "correct_count", "dimension_scores", "evidence_id", "id", "interval_review_count", "knowledge_point_id", "last_answered_date", "overdue", "recent_results", "recent_scores", "status", "updated_at", "user_id" FROM "knowledge_mastery";
DROP TABLE "knowledge_mastery";
ALTER TABLE "new_knowledge_mastery" RENAME TO "knowledge_mastery";
CREATE INDEX "knowledge_mastery_user_id_status_idx" ON "knowledge_mastery"("user_id", "status");
CREATE INDEX "knowledge_mastery_user_id_book_id_chapter_id_idx" ON "knowledge_mastery"("user_id", "book_id", "chapter_id");
CREATE INDEX "knowledge_mastery_next_review_at_idx" ON "knowledge_mastery"("next_review_at");
CREATE UNIQUE INDEX "knowledge_mastery_user_id_knowledge_point_id_key" ON "knowledge_mastery"("user_id", "knowledge_point_id");
CREATE TABLE "new_knowledge_points" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "book_id" TEXT NOT NULL,
    "evidence_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "principle" TEXT,
    "trigger" TEXT,
    "signals" TEXT,
    "wrongPatterns" TEXT,
    "recommendedAction" TEXT,
    "reasoning" TEXT,
    "boundaries" TEXT,
    "difficulty" INTEGER NOT NULL DEFAULT 1,
    "source_chapter_ids" TEXT,
    "source_chunk_ids" TEXT,
    "source_quotes" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "knowledge_points_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "knowledge_points_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_knowledge_points" ("content", "created_at", "evidence_id", "id", "title", "updated_at") SELECT "content", "created_at", "evidence_id", "id", "title", "updated_at" FROM "knowledge_points";
DROP TABLE "knowledge_points";
ALTER TABLE "new_knowledge_points" RENAME TO "knowledge_points";
CREATE INDEX "knowledge_points_book_id_idx" ON "knowledge_points"("book_id");
CREATE INDEX "knowledge_points_evidence_id_idx" ON "knowledge_points"("evidence_id");
CREATE TABLE "new_learning_days" (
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
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "learning_days_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_learning_days" ("answer_count", "created_at", "id", "inspiration_count", "local_date", "new_answer_count", "practice_count", "review_answer_count", "streak_days", "timezone", "updated_at", "user_id") SELECT "answer_count", "created_at", "id", "inspiration_count", "local_date", "new_answer_count", "practice_count", "review_answer_count", "streak_days", "timezone", "updated_at", "user_id" FROM "learning_days";
DROP TABLE "learning_days";
ALTER TABLE "new_learning_days" RENAME TO "learning_days";
CREATE INDEX "learning_days_user_id_local_date_idx" ON "learning_days"("user_id", "local_date");
CREATE UNIQUE INDEX "learning_days_user_id_local_date_key" ON "learning_days"("user_id", "local_date");
CREATE TABLE "new_learning_paths" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "book_id" TEXT NOT NULL,
    "chapter_ids" TEXT NOT NULL DEFAULT '[]',
    "current_chapter_id" TEXT,
    "learned_chapter_ids" TEXT NOT NULL DEFAULT '[]',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "learning_paths_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "learning_paths_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
INSERT INTO "new_learning_paths" ("book_id", "chapter_ids", "created_at", "current_chapter_id", "id", "learned_chapter_ids", "updated_at", "user_id") SELECT "book_id", "chapter_ids", "created_at", "current_chapter_id", "id", "learned_chapter_ids", "updated_at", "user_id" FROM "learning_paths";
DROP TABLE "learning_paths";
ALTER TABLE "new_learning_paths" RENAME TO "learning_paths";
CREATE INDEX "learning_paths_user_id_updated_at_idx" ON "learning_paths"("user_id", "updated_at");
CREATE UNIQUE INDEX "learning_paths_user_id_book_id_key" ON "learning_paths"("user_id", "book_id");
CREATE TABLE "new_learning_questions" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "session_id" TEXT NOT NULL,
    "book_id" TEXT NOT NULL,
    "chapter_id" TEXT NOT NULL,
    "evidence_id" TEXT NOT NULL,
    "evidence_hash" TEXT NOT NULL,
    "source_grade" TEXT NOT NULL,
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
    "is_review" BOOLEAN NOT NULL DEFAULT false,
    "review_item_id" TEXT,
    "knowledge_point_id" TEXT,
    "source_chunk_ids" TEXT,
    "source_quotes" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "learning_questions_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "learning_sessions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "learning_questions_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "learning_questions_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "learning_questions_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "learning_questions_knowledge_point_id_fkey" FOREIGN KEY ("knowledge_point_id") REFERENCES "knowledge_points" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "learning_questions_review_item_id_fkey" FOREIGN KEY ("review_item_id") REFERENCES "review_items" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_learning_questions" ("book_id", "category", "chapter_id", "created_at", "difficulty", "evidence_hash", "evidence_id", "explanation", "id", "is_review", "knowledge_point_id", "option_explanations", "options", "prompt", "reference_answer", "review_item_id", "scoring_rule", "sequence", "session_id", "source_grade", "type", "updated_at") SELECT "book_id", "category", "chapter_id", "created_at", "difficulty", "evidence_hash", "evidence_id", "explanation", "id", "is_review", "knowledge_point_id", "option_explanations", "options", "prompt", "reference_answer", "review_item_id", "scoring_rule", "sequence", "session_id", "source_grade", "type", "updated_at" FROM "learning_questions";
DROP TABLE "learning_questions";
ALTER TABLE "new_learning_questions" RENAME TO "learning_questions";
CREATE INDEX "learning_questions_book_id_chapter_id_idx" ON "learning_questions"("book_id", "chapter_id");
CREATE INDEX "learning_questions_evidence_id_idx" ON "learning_questions"("evidence_id");
CREATE INDEX "learning_questions_review_item_id_idx" ON "learning_questions"("review_item_id");
CREATE INDEX "learning_questions_knowledge_point_id_idx" ON "learning_questions"("knowledge_point_id");
CREATE UNIQUE INDEX "learning_questions_session_id_sequence_key" ON "learning_questions"("session_id", "sequence");
CREATE TABLE "new_legacy_books" (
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
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "legacy_books_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_legacy_books" ("author", "id", "imported_at", "legacy_id", "plan_end", "rating", "read_pages", "start_date", "status", "title", "total_pages", "updated_at", "user_id") SELECT "author", "id", "imported_at", "legacy_id", "plan_end", "rating", "read_pages", "start_date", "status", "title", "total_pages", "updated_at", "user_id" FROM "legacy_books";
DROP TABLE "legacy_books";
ALTER TABLE "new_legacy_books" RENAME TO "legacy_books";
CREATE INDEX "legacy_books_user_id_status_idx" ON "legacy_books"("user_id", "status");
CREATE UNIQUE INDEX "legacy_books_user_id_legacy_id_key" ON "legacy_books"("user_id", "legacy_id");
CREATE TABLE "new_legacy_quotes" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "legacy_id" TEXT NOT NULL,
    "legacy_book_id" TEXT,
    "text" TEXT NOT NULL,
    "chapter" TEXT NOT NULL DEFAULT '',
    "page" TEXT NOT NULL DEFAULT '',
    "feeling" TEXT NOT NULL DEFAULT '',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "legacy_quotes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "legacy_quotes_legacy_book_id_fkey" FOREIGN KEY ("legacy_book_id") REFERENCES "legacy_books" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_legacy_quotes" ("chapter", "created_at", "feeling", "id", "legacy_book_id", "legacy_id", "page", "text", "updated_at", "user_id") SELECT "chapter", "created_at", "feeling", "id", "legacy_book_id", "legacy_id", "page", "text", "updated_at", "user_id" FROM "legacy_quotes";
DROP TABLE "legacy_quotes";
ALTER TABLE "new_legacy_quotes" RENAME TO "legacy_quotes";
CREATE INDEX "legacy_quotes_user_id_legacy_book_id_idx" ON "legacy_quotes"("user_id", "legacy_book_id");
CREATE UNIQUE INDEX "legacy_quotes_user_id_legacy_id_key" ON "legacy_quotes"("user_id", "legacy_id");
CREATE TABLE "new_legacy_reading_notes" (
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
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "legacy_reading_notes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "legacy_reading_notes_legacy_book_id_fkey" FOREIGN KEY ("legacy_book_id") REFERENCES "legacy_books" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_legacy_reading_notes" ("chapter", "content", "created_at", "id", "legacy_book_id", "legacy_id", "tags", "thought", "title", "updated_at", "user_id") SELECT "chapter", "content", "created_at", "id", "legacy_book_id", "legacy_id", "tags", "thought", "title", "updated_at", "user_id" FROM "legacy_reading_notes";
DROP TABLE "legacy_reading_notes";
ALTER TABLE "new_legacy_reading_notes" RENAME TO "legacy_reading_notes";
CREATE INDEX "legacy_reading_notes_user_id_legacy_book_id_idx" ON "legacy_reading_notes"("user_id", "legacy_book_id");
CREATE UNIQUE INDEX "legacy_reading_notes_user_id_legacy_id_key" ON "legacy_reading_notes"("user_id", "legacy_id");
CREATE TABLE "new_monthly_reports" (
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
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "monthly_reports_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_monthly_reports" ("analysis_json", "analysis_status", "created_at", "generated_at", "id", "month", "plan_confirmed_at", "plan_draft_json", "source_signature", "updated_at", "user_id") SELECT "analysis_json", "analysis_status", "created_at", "generated_at", "id", "month", "plan_confirmed_at", "plan_draft_json", "source_signature", "updated_at", "user_id" FROM "monthly_reports";
DROP TABLE "monthly_reports";
ALTER TABLE "new_monthly_reports" RENAME TO "monthly_reports";
CREATE INDEX "monthly_reports_user_id_month_idx" ON "monthly_reports"("user_id", "month");
CREATE UNIQUE INDEX "monthly_reports_user_id_month_key" ON "monthly_reports"("user_id", "month");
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
    CONSTRAINT "review_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "review_items_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "learning_sessions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "review_items_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "review_items_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "review_items_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "review_items_knowledge_point_id_fkey" FOREIGN KEY ("knowledge_point_id") REFERENCES "knowledge_points" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "review_items_original_question_id_fkey" FOREIGN KEY ("original_question_id") REFERENCES "learning_questions" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_review_items" ("book_id", "chapter_id", "consecutive_correct", "created_at", "evidence_hash", "evidence_id", "evidence_snapshot", "first_wrong_at", "id", "knowledge_point_id", "last_answer", "last_rationale", "last_result", "last_reviewed_at", "mastery_confirmation", "next_review_date", "original_question_id", "original_question_key", "pause_reason", "question_snapshot", "question_type", "reference_answer", "review_count", "session_id", "stage", "status", "updated_at", "user_id") SELECT "book_id", "chapter_id", "consecutive_correct", "created_at", "evidence_hash", "evidence_id", "evidence_snapshot", "first_wrong_at", "id", "knowledge_point_id", "last_answer", "last_rationale", "last_result", "last_reviewed_at", "mastery_confirmation", "next_review_date", "original_question_id", "original_question_key", "pause_reason", "question_snapshot", "question_type", "reference_answer", "review_count", "session_id", "stage", "status", "updated_at", "user_id" FROM "review_items";
DROP TABLE "review_items";
ALTER TABLE "new_review_items" RENAME TO "review_items";
CREATE INDEX "review_items_original_question_id_idx" ON "review_items"("original_question_id");
CREATE INDEX "review_items_user_id_status_next_review_date_idx" ON "review_items"("user_id", "status", "next_review_date");
CREATE INDEX "review_items_book_id_chapter_id_status_idx" ON "review_items"("book_id", "chapter_id", "status");
CREATE INDEX "review_items_evidence_id_idx" ON "review_items"("evidence_id");
CREATE UNIQUE INDEX "review_items_user_id_original_question_key_key" ON "review_items"("user_id", "original_question_key");
CREATE TABLE "new_water_day_overrides" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "local_date" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "reminder_enabled" BOOLEAN,
    "count_in_target" BOOLEAN,
    "morning_start" TEXT,
    "morning_end" TEXT,
    "afternoon_start" TEXT,
    "afternoon_end" TEXT,
    "note" TEXT NOT NULL DEFAULT '',
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "water_day_overrides_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_water_day_overrides" ("afternoon_end", "afternoon_start", "count_in_target", "created_at", "id", "local_date", "morning_end", "morning_start", "note", "reminder_enabled", "type", "updated_at", "user_id") SELECT "afternoon_end", "afternoon_start", "count_in_target", "created_at", "id", "local_date", "morning_end", "morning_start", "note", "reminder_enabled", "type", "updated_at", "user_id" FROM "water_day_overrides";
DROP TABLE "water_day_overrides";
ALTER TABLE "new_water_day_overrides" RENAME TO "water_day_overrides";
CREATE INDEX "water_day_overrides_user_id_local_date_idx" ON "water_day_overrides"("user_id", "local_date");
CREATE UNIQUE INDEX "water_day_overrides_user_id_local_date_key" ON "water_day_overrides"("user_id", "local_date");
CREATE TABLE "new_water_records" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "local_date" TEXT NOT NULL,
    "amount_ml" INTEGER NOT NULL,
    "recorded_at" DATETIME NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "reminder_id" TEXT,
    "note" TEXT NOT NULL DEFAULT '',
    "client_action_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "water_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "water_records_reminder_id_fkey" FOREIGN KEY ("reminder_id") REFERENCES "water_reminders" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_water_records" ("amount_ml", "client_action_id", "created_at", "id", "local_date", "note", "recorded_at", "reminder_id", "source", "updated_at", "user_id") SELECT "amount_ml", "client_action_id", "created_at", "id", "local_date", "note", "recorded_at", "reminder_id", "source", "updated_at", "user_id" FROM "water_records";
DROP TABLE "water_records";
ALTER TABLE "new_water_records" RENAME TO "water_records";
CREATE UNIQUE INDEX "water_records_reminder_id_key" ON "water_records"("reminder_id");
CREATE INDEX "water_records_user_id_local_date_recorded_at_idx" ON "water_records"("user_id", "local_date", "recorded_at");
CREATE UNIQUE INDEX "water_records_user_id_client_action_id_key" ON "water_records"("user_id", "client_action_id");
CREATE TABLE "new_water_reminders" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "local_date" TEXT NOT NULL,
    "slot_key" TEXT NOT NULL,
    "original_scheduled_at" DATETIME NOT NULL,
    "current_scheduled_at" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "snooze_count" INTEGER NOT NULL DEFAULT 0,
    "notified_at" DATETIME,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "water_reminders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_water_reminders" ("created_at", "current_scheduled_at", "id", "local_date", "notified_at", "original_scheduled_at", "slot_key", "snooze_count", "status", "updated_at", "user_id") SELECT "created_at", "current_scheduled_at", "id", "local_date", "notified_at", "original_scheduled_at", "slot_key", "snooze_count", "status", "updated_at", "user_id" FROM "water_reminders";
DROP TABLE "water_reminders";
ALTER TABLE "new_water_reminders" RENAME TO "water_reminders";
CREATE INDEX "water_reminders_user_id_local_date_status_idx" ON "water_reminders"("user_id", "local_date", "status");
CREATE INDEX "water_reminders_status_current_scheduled_at_idx" ON "water_reminders"("status", "current_scheduled_at");
CREATE UNIQUE INDEX "water_reminders_user_id_local_date_slot_key_key" ON "water_reminders"("user_id", "local_date", "slot_key");
CREATE TABLE "new_water_settings" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "user_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    "work_days" TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
    "morning_start" TEXT NOT NULL DEFAULT '09:00',
    "morning_end" TEXT NOT NULL DEFAULT '12:15',
    "afternoon_start" TEXT NOT NULL DEFAULT '14:00',
    "afternoon_end" TEXT NOT NULL DEFAULT '18:15',
    "first_reminder_delay_minutes" INTEGER NOT NULL DEFAULT 30,
    "interval_minutes" INTEGER NOT NULL DEFAULT 90,
    "default_amount_ml" INTEGER NOT NULL DEFAULT 250,
    "daily_goal_ml" INTEGER NOT NULL DEFAULT 1250,
    "count_paused_day_in_target" BOOLEAN NOT NULL DEFAULT true,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "water_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_water_settings" ("afternoon_end", "afternoon_start", "count_paused_day_in_target", "created_at", "daily_goal_ml", "default_amount_ml", "enabled", "first_reminder_delay_minutes", "id", "interval_minutes", "morning_end", "morning_start", "timezone", "updated_at", "user_id", "work_days") SELECT "afternoon_end", "afternoon_start", "count_paused_day_in_target", "created_at", "daily_goal_ml", "default_amount_ml", "enabled", "first_reminder_delay_minutes", "id", "interval_minutes", "morning_end", "morning_start", "timezone", "updated_at", "user_id", "work_days" FROM "water_settings";
DROP TABLE "water_settings";
ALTER TABLE "new_water_settings" RENAME TO "water_settings";
CREATE UNIQUE INDEX "water_settings_user_id_key" ON "water_settings"("user_id");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
