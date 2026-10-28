-- AI 消息附件（方案 1 收口）
-- - 纯 additive：新增独立表，不改动既有 ai_messages 列语义，不回填任何业务值。
-- - 生命周期 draft → linked：上传时 message_id=NULL（草稿），发送时在同一事务内填入 message_id。
--   已 linked 的附件属于历史消息，不得删除/改写（附件文本是历史 prompt 的一部分，删了不可复现）。
-- - extracted_text 是落库时抽取的文本快照：发送时直接用它拼 prompt，不再二次读盘。
-- - text_truncated 诚实标记超长截断，不静默丢弃。
-- - 不存储/不返回任何 apiUrl / Key / Secret / credentialRef；relative_path 仅在受控存储根内定位。

CREATE TABLE "ai_message_attachments" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "message_id" TEXT,
    "conversation_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "relative_path" TEXT NOT NULL,
    "extracted_text" TEXT,
    "text_truncated" BOOLEAN NOT NULL DEFAULT false,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ai_message_attachments_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "ai_messages" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "ai_message_attachments_message_id_idx" ON "ai_message_attachments"("message_id");
CREATE INDEX "ai_message_attachments_conversation_id_message_id_idx" ON "ai_message_attachments"("conversation_id", "message_id");
CREATE INDEX "ai_message_attachments_user_id_created_at_idx" ON "ai_message_attachments"("user_id", "created_at");
