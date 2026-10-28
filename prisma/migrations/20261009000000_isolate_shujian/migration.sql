-- VAN-62 数据库收口：删除已剥离产品域的全部 12 张表（纯 DROP，无数据搬迁、无列改写）。
-- 删除域：喝水（water_settings/water_day_overrides/water_reminders/water_records）、
--         任务与日/周复盘（tasks/daily_reviews/week_reviews）、
--         Assistant 聊天（ai_projects/ai_conversations/ai_messages/ai_souls/ai_message_attachments）。
-- 保留：书见全部学习/AI 共享表，以及 ai_provider_profiles/ai_provider_models/ai_provider_state。
-- DROP 顺序按外键依赖 child-first，保证 SQLite 在 foreign_keys=ON 下同样可执行：
--   ai_message_attachments -> ai_messages -> ai_conversations -> ai_projects -> ai_souls
--   water_records -> water_reminders -> water_settings / water_day_overrides
--   tasks / daily_reviews / week_reviews
-- 历史 migration 不动；本文件之后不再有新的表结构变化。

DROP TABLE "ai_message_attachments";
DROP TABLE "ai_messages";
DROP TABLE "ai_conversations";
DROP TABLE "ai_projects";
DROP TABLE "ai_souls";
DROP TABLE "water_records";
DROP TABLE "water_reminders";
DROP TABLE "water_settings";
DROP TABLE "water_day_overrides";
DROP TABLE "tasks";
DROP TABLE "daily_reviews";
DROP TABLE "week_reviews";
