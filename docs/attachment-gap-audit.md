# 附件链路现状（2026-09-29 审计）

## 结论：目前完全没有附件/多模态链路，需按最小范围补齐

### 逐层证据

| 层 | 现状 | 文件 |
|---|---|---|
| 请求 schema | `content: z.string().max(12000)`，**纯字符串**，无附件字段 | `backend/src/modules/ai-assistant/schema.ts:37` |
| 消息存储 | `AiMessage.content String`，无 attachment 列/表 | `prisma/schema.prisma:1093-1118` |
| 路由 | `/messages`、`/messages/stream` 都是 JSON body，无 multipart 上传端点 | `backend/src/modules/ai-assistant/routes.ts:134-143` |
| multipart | `@fastify/multipart` **已注册**（供书籍导入用），可直接复用，无需新依赖 | `backend/src/app.ts:109` |
| 业务消息类型 | `AssistantMessage = { role; content: string }`，纯文本 | `backend/src/modules/ai-assistant/service.ts:37` |
| 历史折叠 | `foldAssistantMessages` 把历史折叠成**单个字符串**（"用户：…\n助手：…"） | `service.ts:226-228` |
| Pi 输入 | `agent.prompt(foldAssistantHistory(input.history))`，**只接受一个字符串** | `pi-adapter/runtime.ts:295` |
| Pi model 能力 | `input: ['text']`，**单模态** | `pi-adapter/model-backend.ts:229` |

### 因此"真实发送附件"需要的最小补齐

1. **上传端点**：新增 multipart 上传，落盘到受控目录（复用 `IMPORT_STORAGE_DIR` 同族配置，
   不新建文件系统抽象）；只接受白名单 MIME，限制大小。
2. **消息 schema**：`content` 之后追加可选 `attachments`（结构化、有上限、严格校验）。
3. **存储**：新增 `AiMessageAttachment` 表（或 message 上的 JSON 列）。选**独立表**：
   便于按 MIME 判定与后续清理，且不改动既有 `content` 语义。
4. **上行组装**：把图片附件转成 OpenAI 兼容的多模态 content parts（`image_url`），
   文本/其他格式按"提取文本"或以文件名+说明进入。
5. **能力门控**：模型是否支持图片输入必须**有真实依据**（本目录无声明即不支持），
   不支持时**明确提示并阻止发送**，绝不伪报成功。
6. **前端**：统一 `＋` 选择器、缩略图/文件名、移除、随消息提交。

### 已知硬约束（不能绕过）
- 当前在用的 `deepseek-v4-flash` 等反代模型，目录里 **没有任何 vision/image 能力声明**。
- Pi model `input: ['text']` 是静态声明，改成 `['text','image']` 需要**证据**支撑，
  否则就是把不支持的能力伪装成支持。
- 结论：**需要先确认哪些模型真的接受图片输入**，再决定门控白名单。

---

## 实现落点（2026-09-29 已实现，供追溯）

| 关注点 | 落点 |
|---|---|
| MIME 白名单 / 文本抽取 / 图片门控 / prompt 合并 / 受控存储 | `backend/src/modules/ai-assistant/attachments.ts` |
| 上传（草稿）/ 删除（仅草稿）/ 发送前校验与图片 422 拦截 | `service.ts`：`uploadAttachment` / `deleteDraftAttachment` / `loadDraftAttachmentsForSend` |
| 路由 | `POST /ai/conversations/:id/attachments`、`DELETE /ai/conversations/:id/attachments/:attachmentId`（复用已注册的 `@fastify/multipart`，无新依赖） |
| 发送合同 | `messageCreateSchema.attachmentIds`（uuid 数组，最多 8；**不接收**客户端自述 MIME/大小/路径） |
| 存储 | `AiMessageAttachment`（表 `ai_message_attachments`），迁移 `20260929120000_add_ai_message_attachments` |
| 发送时并入 prompt | `service.ts` 的 `promptContentFor`：历史轮次与当前轮次**同口径**拼接，附件文本经 `mergeAttachmentText` 进 prompt |
| 验证 | `tests/ai-attachments.test.ts`（22 项纯函数单测）+ `tests/ai-attachments-acceptance.mjs`（24 项真实 HTTP 端到端，自清理） |

### 两个刻意的设计决定（避免「看似合理但错误」的做法）

1. **附件文本不写进 `message.content`**：`content` 保持用户原文（气泡只显示原文 + 附件只读芯片），
   附件文本在**组装 prompt 时**才并入。否则聊天气泡会整篇打印文件内容。
   代价：历史消息的附件文本依赖附件行仍存在 —— 已发送附件**禁止删除**，故仍可复现。
2. **不支持的类型在「上传阶段」就拒绝**，而不是「先收下、发送时再报错」：
   类型**只看扩展名白名单**，客户端声明的 MIME 不作数（可伪造）；`accept` 属性只是便利过滤，
   不是安全边界。

### 已知缺口（本轮**未**修，需你决定是否跟进）

1. **会话/附件行删除后，磁盘文件不会自动清理**。
   现状：`deleteConversation` 只做软删（`deletedAt`）；`AiMessageAttachment` 行仅随会话**物理**删除
   才级联，而 `data/ai-attachments/<userId>/<conversationId>/*` 下的文件**没有任何清理路径**。
   影响：长期使用会累积孤儿文件（每个附件 ≤10 MiB）。
   最小补法：在会话物理删除/清理任务里按 `userId/conversationId` 删目录，
   或加一个「孤儿目录回收」维护任务（扫 DB 未引用的目录）。
   本轮未做：这属于会**删除用户数据**的动作，不适合在 UI 改版这一轮里顺手做掉。
2. **仅 UTF-8 文本可抽取**：非 UTF-8（如 GBK）在**上传时**明确拒绝（`ATTACHMENT_UNDECODABLE`），
   而不是猜编码后塞乱码进 prompt。若要支持 GBK，需先明确「以哪个编码为准」
   （项目已依赖 `iconv-lite`，可复用）。
3. **`ai_message_attachments` 缺少指向 `users` 的外键（当前为潜在缺口，非活跃缺陷）**。
   现状：该表有 `user_id` 列但**没有** FK 约束（只有 `message_id → ai_messages` 的级联 FK）。
   影响面：仅当存在「物理删除用户」的路径时才会留下悬空行。已核对：当前 backend **没有任何**
   `user.delete` 调用（产品只做会话软删 `deletedAt`），因此实际不可达 —— 属**潜在**问题，
   不是当前故障。补法：加 `user_id → users(id) ON DELETE CASCADE`（与 `ai_messages` 的
   `user_id` FK 保持一致）。本轮未加：迁移一旦加 FK，若历史数据里已有悬空 `user_id` 会**迁移失败**，
   需要先确认存量数据干净 —— 这属于会影响既有数据的动作，交给你决定。
4. **图片上行仍全部拦截**：白名单 `IMAGE_CAPABLE_MODEL_PATTERNS` 为空且**刻意为空**
   （无证据不登记）。将来接入确实支持图片的 provider 时，把该模型登记进去即可放开，
   **无需改动**上传/存储/发送链路。
