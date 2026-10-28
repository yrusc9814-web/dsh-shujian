-- 推理强度（Phase 1）：Conversation 当前档位 + Message 档位快照
-- - 纯 additive：两列 nullable；不回填任何业务值
--   （旧 Conversation 保持 selected_thinking_level=NULL；旧 Message snapshot 保持 NULL）
-- - 档位只允许来自模型显式 thinkingLevelMap 的可支持档位（off|minimal|low|medium|high|xhigh|max）；
--   NULL 语义 = 未记录/未初始化，发送时按模型能力解析（无可靠多档声明 → off，fail-closed）
-- - Message 列只允许终态 Assistant Message 一次性写入；禁止写入 api_url / api_key / credential_ref

ALTER TABLE "ai_conversations" ADD COLUMN "selected_thinking_level" TEXT;
ALTER TABLE "ai_messages" ADD COLUMN "runtime_thinking_level" TEXT;
