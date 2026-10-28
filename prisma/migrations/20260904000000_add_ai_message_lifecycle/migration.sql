ALTER TABLE "ai_messages" ADD COLUMN "stop_reason" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN "error_code" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN "is_partial" BOOLEAN NOT NULL DEFAULT false;
