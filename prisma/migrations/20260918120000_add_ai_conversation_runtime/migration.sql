-- Phase B-2: Conversation 级运行选择 + Message 不可变运行快照
-- - 纯 additive：新增列全部 nullable / NOT NULL DEFAULT 0；不回填任何业务值
--   （旧 Conversation 保持 runtime_revision=0 = legacy-uninitialized；旧 Message snapshot 保持 NULL）
-- - 不新增 Profile/Model FK：Profile 物理删除后保留 dangling selection 标识（由 service 投影解释），
--   不以 RESTRICT 阻塞删除、不以 CASCADE 误删会话
-- - runtime_revision 是初始化状态与并发版本的唯一事实源（不使用初始化时间戳第二状态源）
-- - Message snapshot 四列只允许终态 Assistant Message 一次性写入，创建后不可修改；
--   禁止写入 api_url / api_key / credential_ref / Authorization

ALTER TABLE "ai_conversations" ADD COLUMN "selected_profile_id" TEXT;
ALTER TABLE "ai_conversations" ADD COLUMN "selected_model_id" TEXT;
ALTER TABLE "ai_conversations" ADD COLUMN "selected_model_source" TEXT;
ALTER TABLE "ai_conversations" ADD COLUMN "runtime_revision" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "ai_messages" ADD COLUMN "runtime_profile_id" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN "runtime_profile_name_snapshot" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN "runtime_model_id" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN "runtime_api_type" TEXT;
