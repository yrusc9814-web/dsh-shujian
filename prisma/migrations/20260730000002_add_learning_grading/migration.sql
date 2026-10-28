ALTER TABLE "learning_questions" ADD COLUMN "option_explanations" TEXT NOT NULL DEFAULT '{}';

CREATE TABLE "learning_grading_records" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "question_id" TEXT NOT NULL,
  "answer" TEXT NOT NULL,
  "score" INTEGER,
  "is_correct" BOOLEAN,
  "status" TEXT NOT NULL DEFAULT 'graded',
  "rationale" TEXT NOT NULL DEFAULT '',
  "reference_answer_snapshot" TEXT NOT NULL,
  "rubric_snapshot" TEXT NOT NULL DEFAULT '',
  "evidence_id_snapshot" TEXT NOT NULL,
  "evidence_hash_snapshot" TEXT NOT NULL,
  "prompt_version" TEXT NOT NULL DEFAULT 'objective-v1',
  "model_name" TEXT,
  "graded_at" DATETIME,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "learning_grading_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_grading_records_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "learning_questions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_grading_records_score_range" CHECK ("score" IS NULL OR ("score" >= 0 AND "score" <= 10)),
  CONSTRAINT "learning_grading_records_status_valid" CHECK ("status" IN ('graded', 'insufficient_evidence', 'grading_failed'))
);

CREATE UNIQUE INDEX "learning_grading_records_user_id_question_id_key" ON "learning_grading_records"("user_id", "question_id");
CREATE INDEX "learning_grading_records_user_id_status_graded_at_idx" ON "learning_grading_records"("user_id", "status", "graded_at");
CREATE INDEX "learning_grading_records_question_id_idx" ON "learning_grading_records"("question_id");
