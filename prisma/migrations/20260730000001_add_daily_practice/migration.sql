CREATE TABLE "learning_sessions" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "book_id" TEXT NOT NULL,
  "local_date" TEXT NOT NULL,
  "timezone" TEXT NOT NULL,
  "topic" TEXT NOT NULL,
  "source_grades" TEXT NOT NULL DEFAULT '[]',
  "covered_chapter_ids" TEXT NOT NULL DEFAULT '[]',
  "question_count" INTEGER NOT NULL,
  "new_question_count" INTEGER NOT NULL DEFAULT 0,
  "review_question_count" INTEGER NOT NULL DEFAULT 0,
  "estimated_minutes" INTEGER NOT NULL DEFAULT 0,
  "status" TEXT NOT NULL DEFAULT 'ready',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "learning_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_sessions_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "learning_questions" (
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
  "prompt" TEXT NOT NULL,
  "options" TEXT NOT NULL DEFAULT '[]',
  "reference_answer" TEXT NOT NULL,
  "explanation" TEXT NOT NULL,
  "scoring_rule" TEXT NOT NULL,
  "difficulty" TEXT NOT NULL,
  "is_review" BOOLEAN NOT NULL DEFAULT false,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "learning_questions_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "learning_sessions" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "learning_questions_book_id_fkey" FOREIGN KEY ("book_id") REFERENCES "books" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "learning_questions_chapter_id_fkey" FOREIGN KEY ("chapter_id") REFERENCES "book_chapters" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "learning_questions_evidence_id_fkey" FOREIGN KEY ("evidence_id") REFERENCES "book_evidence_chunks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "objective_answer_attempts" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "question_id" TEXT NOT NULL,
  "answer" TEXT NOT NULL,
  "is_correct" BOOLEAN NOT NULL,
  "answered_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "objective_answer_attempts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "objective_answer_attempts_question_id_fkey" FOREIGN KEY ("question_id") REFERENCES "learning_questions" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "learning_sessions_user_id_book_id_local_date_question_count_key" ON "learning_sessions"("user_id", "book_id", "local_date", "question_count");
CREATE INDEX "learning_sessions_user_id_local_date_idx" ON "learning_sessions"("user_id", "local_date");
CREATE INDEX "learning_sessions_book_id_local_date_idx" ON "learning_sessions"("book_id", "local_date");
CREATE UNIQUE INDEX "learning_questions_session_id_sequence_key" ON "learning_questions"("session_id", "sequence");
CREATE INDEX "learning_questions_book_id_chapter_id_idx" ON "learning_questions"("book_id", "chapter_id");
CREATE INDEX "learning_questions_evidence_id_idx" ON "learning_questions"("evidence_id");
CREATE UNIQUE INDEX "objective_answer_attempts_user_id_question_id_key" ON "objective_answer_attempts"("user_id", "question_id");
CREATE INDEX "objective_answer_attempts_user_id_is_correct_answered_at_idx" ON "objective_answer_attempts"("user_id", "is_correct", "answered_at");
