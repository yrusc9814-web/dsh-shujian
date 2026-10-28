# VAN-62 后续删除边界正式审核

独立 code-reviewer 在当前 `0d4ec42` 代码及喝水施工断点上完成只读审核。结论为 **PASS：针对 Main 采纳的修订边界计划**。这是边界计划审核，不代表尚未施工的代码或回归已经通过。一次网络断开后按 Skill 原条件重试，保留原会话核实结论。

## 串行批次边界

### 天气

可以单独先删，但 `ai-assistant/service.ts` 的工具预算和 chat-completions Pi/legacy 分流当前由 `weatherStore` 同时门控，不能只删注入。该批同改 registry、PreparedMessage/prepareMessage/createMessage、routes/stream 位置参数与调用、app import/option/注册、天气 config；维持非天气 `web_search/fetch_url`、默认 Pi、显式 legacy、Responses 行为。先验证非天气路径再 checkpoint。此批不提前删聊天服务或 models。

### 任务

先将 `/users/identity-probe` 抽到最小 users 模块。前端依赖该只读身份能力，不可直接整删 tasks。响应可保留计数兼容键，但 `hasUserData` 仅统计保留书见数据（学习、导入、书架、练习/训练池、答题、灵感、月报、笔记/摘录等）。不合并、删除或迁移 User。去掉 tasks/daily/week/water 的 `_count.select` 后，才可以在最终 Prisma 批次删关系。

### Assistant 产品层

生产代码已证实需要保留 `ai-assistant` 内的四个共享文件：

| 文件 | 真实保留价值 |
|---|---|
| `pi-adapter/types.ts` | learning/routes、training-pool 的 ProfileRuntimeResolver/Snapshot 类型 |
| `pi-adapter/model-backend.ts` | ai-profiles 静态加载的 Pi catalog 注册副作用；model-capabilities 使用查表；保留模型能力与序列化边界 |
| `pi-adapter/reasoning-wire.ts` | ai/client 的原生推理协议修正 |
| `reasoning-knowledge-data.ts` | model-capabilities 与 model-backend 的能力数据及匹配 |

`ai`、`ai-profiles`、`credentials`、`learning` 完整保留书见所需能力。learning 有独立 AI client，实际不经过 Assistant 会话发送链，不在本阶段统一 AI 架构。

可删除的聊天产品文件：routes、stream、service、schema、conversation-runtime、context-budget、trace、attachments、reasoning-knowledge；pi-adapter runtime/event-adapter/tool-adapter；tools；删除或缩减 index 的失效 re-export。app 的聊天注入/注册、聊天附件配置与 multipart 限额同步清理，书籍导入 multipart 保留。

ai-profiles 的 Conversation 专用 runtime resolver/选择 helper 可以清掉；default runtime、Profile/Vault/catalog/probe、共享 ThinkingLevelSource 保留。不要仅凭聊天测试 import 保留整套聊天后端，也不要按文件名机械删除通用 client 测试。

## 混合测试必须保留的契约

- ai-provider-runtime-integration：保留 Learning/Training Pool、default Profile 唯一来源、在途冻结、无配置拒绝、临时参数不持久化、secret 不泄漏；去掉 Assistant/Weather fixture 和聊天会话/SSE 契约。
- pi-reasoning-chain：GLM/Astra/Step/MiMo/DeepSeek 映射、Profile 作用域、显式/默认来源、非法档位零请求、能力快照冻结，转向 capability/freeze、Profile、ai/client 实际保留入口；聊天 revision/CAS/落库终态随域删除。
- pi-reasoning-wire：保留 wire 映射与 ai/client 实际序列化，去掉 runWorkbenchPiAssistant harness。
- pi-adapter：保留 model-backend/catalog 能力，删 tool/event/runtime 部分与失效 barrel import。
- ai-provider-profile-scope、ai-reasoning-capabilities、ai-reasoning-registry：保留声明/cache/registry/backend；去掉 Conversation 与附件投影，图片声明直接验证共享 capability。
- provider-model-declarations：删附件字节校验组，其余 provider 解析/缓存保留。
- ai-provider-migration：删除要求聊天 models 存在的断言，补最终 schema 无无关 models 验收。
- ai-chat-stream、ai-responses-stream、learning-ai-client 实际测通用 client，必须保留。
- 纯聊天测试、工具与 web-security 随产品删除；通用 client error/timeout 测试保留。共享 fixture 只去掉聊天能力，Vault/Profile helper 保留。

## 最后 Prisma 批次

前三批不提前删 models。最后删除水四模型、Task/DailyReview/WeekReview、AiProject/AiConversation/AiMessage/AiSoul/AiMessageAttachment 及 User 对应关系。保留书见所有 models 和 AiProviderProfile/Model/State。

新增正向 migration，历史 28 条 SQL 与 migration_lock 不改。删除子表先行：

- ai_message_attachments → ai_messages → ai_conversations → ai_projects；ai_souls 独立。
- water_records → water_reminders，water_settings/water_day_overrides；任务与日/周复盘独立。

不删除 users、不删除 provider 三表、不清理磁盘历史附件或迁移旧数据。

## 必要验收

每批 typecheck/build 与匹配 tests，Main diff/关键证据验收、独立 code-reviewer 后 checkpoint。

最终：profiles/catalog/credentials、provider scope、training-pool binding、ai-client-reasoning-outbound、ai-frozen-reasoning-source、通用 stream、learning client，以及书见出题/评分/灵感/Evidence/月报/训练池；identity 空/单/多用户和仅退出产品数据用户；Prisma validate/generate、新空库 deploy、保留书见/provider 数据的升级、重复 deploy、foreign_key_check；删除引用审计。

实际施工与测试结果仍由各批次报告和最终验收提供。本审核未修改代码，未运行测试，未访问源工作台或真实凭据。
