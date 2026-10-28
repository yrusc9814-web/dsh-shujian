CREATE TABLE "water_settings" (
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
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "water_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "water_settings_work_days_valid" CHECK (json_valid("work_days")),
  CONSTRAINT "water_settings_delay_valid" CHECK ("first_reminder_delay_minutes" >= 0 AND "first_reminder_delay_minutes" <= 1440),
  CONSTRAINT "water_settings_interval_valid" CHECK ("interval_minutes" > 0 AND "interval_minutes" <= 1440),
  CONSTRAINT "water_settings_amount_valid" CHECK ("default_amount_ml" > 0 AND "default_amount_ml" <= 5000),
  CONSTRAINT "water_settings_goal_valid" CHECK ("daily_goal_ml" > 0 AND "daily_goal_ml" <= 50000)
);

CREATE UNIQUE INDEX "water_settings_user_id_key" ON "water_settings"("user_id");

CREATE TABLE "water_day_overrides" (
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
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "water_day_overrides_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "water_day_overrides_type_valid" CHECK ("type" IN ('leave', 'holiday', 'rest', 'overtime', 'pause'))
);

CREATE UNIQUE INDEX "water_day_overrides_user_id_local_date_key" ON "water_day_overrides"("user_id", "local_date");
CREATE INDEX "water_day_overrides_user_id_local_date_idx" ON "water_day_overrides"("user_id", "local_date");

CREATE TABLE "water_reminders" (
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
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "water_reminders_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "water_reminders_status_valid" CHECK ("status" IN ('pending', 'completed', 'snoozed', 'skipped', 'missed', 'paused', 'cancelled')),
  CONSTRAINT "water_reminders_snooze_valid" CHECK ("snooze_count" >= 0)
);

CREATE UNIQUE INDEX "water_reminders_user_id_local_date_slot_key_key" ON "water_reminders"("user_id", "local_date", "slot_key");
CREATE INDEX "water_reminders_user_id_local_date_status_idx" ON "water_reminders"("user_id", "local_date", "status");
CREATE INDEX "water_reminders_status_current_scheduled_at_idx" ON "water_reminders"("status", "current_scheduled_at");

CREATE TABLE "water_records" (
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
  "updated_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "water_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "water_records_reminder_id_fkey" FOREIGN KEY ("reminder_id") REFERENCES "water_reminders" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "water_records_amount_valid" CHECK ("amount_ml" > 0 AND "amount_ml" <= 5000),
  CONSTRAINT "water_records_source_valid" CHECK ("source" IN ('reminder', 'manual', 'backfill'))
);

CREATE UNIQUE INDEX "water_records_reminder_id_key" ON "water_records"("reminder_id");
CREATE UNIQUE INDEX "water_records_user_id_client_action_id_key" ON "water_records"("user_id", "client_action_id");
CREATE INDEX "water_records_user_id_local_date_recorded_at_idx" ON "water_records"("user_id", "local_date", "recorded_at");
