-- P0-01: 核心任务数据三表（纯新增，不修改任何既有表）
-- 承载前端 dailyPlans(type 无)/weeklySummaries 中的 dailyReview/weekReview
-- bookClub 不进入任何新表（属读书会模块，留在 localStorage）

CREATE TABLE "tasks" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "legacy_id" TEXT,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "priority" TEXT NOT NULL DEFAULT 'mid',
  "category" TEXT NOT NULL DEFAULT '工作',
  "local_date" TEXT,
  "start_time" TEXT,
  "end_time" TEXT,
  "remind" TEXT NOT NULL DEFAULT '',
  "done" BOOLEAN NOT NULL DEFAULT false,
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "tasks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "tasks_user_id_legacy_id_key" ON "tasks"("user_id", "legacy_id");
CREATE INDEX "tasks_user_id_local_date_idx" ON "tasks"("user_id", "local_date");
CREATE INDEX "tasks_user_id_done_idx" ON "tasks"("user_id", "done");

CREATE TABLE "daily_reviews" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "legacy_id" TEXT,
  "local_date" TEXT NOT NULL,
  "how" TEXT NOT NULL DEFAULT '',
  "result" TEXT NOT NULL DEFAULT '',
  "tomorrow" TEXT NOT NULL DEFAULT '',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "daily_reviews_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "daily_reviews_user_id_local_date_key" ON "daily_reviews"("user_id", "local_date");
CREATE UNIQUE INDEX "daily_reviews_user_id_legacy_id_key" ON "daily_reviews"("user_id", "legacy_id");

CREATE TABLE "week_reviews" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "user_id" TEXT NOT NULL,
  "legacy_id" TEXT,
  "week_start" TEXT NOT NULL,
  "a1" TEXT NOT NULL DEFAULT '',
  "a2" TEXT NOT NULL DEFAULT '',
  "a3" TEXT NOT NULL DEFAULT '',
  "a4" TEXT NOT NULL DEFAULT '',
  "b1" TEXT NOT NULL DEFAULT '',
  "b2" TEXT NOT NULL DEFAULT '',
  "b3" TEXT NOT NULL DEFAULT '',
  "b4" TEXT NOT NULL DEFAULT '',
  "ai_summary" TEXT NOT NULL DEFAULT '',
  "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" DATETIME NOT NULL,
  CONSTRAINT "week_reviews_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "week_reviews_user_id_week_start_key" ON "week_reviews"("user_id", "week_start");
CREATE UNIQUE INDEX "week_reviews_user_id_legacy_id_key" ON "week_reviews"("user_id", "legacy_id");
