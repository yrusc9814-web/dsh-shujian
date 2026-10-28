# VAN-62 批次 5：Assistant 产品层剥离报告

批次基线：任务剥离 checkpoint `d280842`（branch `van-62/isolate-shujian`）。本批完成 Assistant 聊天产品层的源码、配置与混合测试剥离，保留书见共享 AI 能力。正式边界依据 `docs/van-62-boundary-review.md` 与 `docs/van-62-shared-ai-contracts.md`。

## 保留契约（生产消费者为准）

| 保留物 | 真实消费者 |
|---|---|
| `ai-assistant/pi-adapter/types.ts` | learning/routes、training-pool 的 `ProfileRuntimeResolver`/`ProfileRuntimeSnapshot`；model-backend 的 `WorkbenchAiRuntimeConfig`/`PiCapabilityContext`/`PiAdapterUnsupportedProtocolError`；其余纯聊天类型（AssistantImageAttachment/History*/PiToolError/WorkbenchAssistantEvent/PiRunResult/TOOL_ABORTED_CODE）已删除 |
| `ai-assistant/pi-adapter/model-backend.ts` | ai-profiles/service 的 side-effect import（catalog 注册仍是生产加载链）；model-capabilities 的目录/能力查表缝；共享 model 能力与序列化边界（SDK clamp/wire 由 pi-adapter/reasoning-wire 测试承接）。learning 有独立 learning-ai-client，不经过 Pi runtime，本文件不是 learning 的运行依赖 |
| `ai-assistant/pi-adapter/reasoning-wire.ts` | ai/client 的原生推理协议修正 |
| `ai-assistant/reasoning-knowledge-data.ts` | model-capabilities / model-backend 能力数据 |
| `ai-profiles/schema.ts` | 保留 `ThinkingLevelSource`、`RuntimeSnapshot`、catalog/legacy/probe schema 与档位 helper；删除 Conversation 专项类型（ConversationSelection/ConversationRuntimeSnapshot/RuntimeProfileState/ConversationModelSource/thinkingLevelSourceOf） |
| `ai-profiles/service.ts` | 保留 Profile/Vault/catalog/probe/testGeneration/default 解析；删除 `resolveConversationRuntimeSnapshot`/`getRuntimeProfileState`/`assertCatalogSelectionApplicable`/`probeManualModelSelection`/`resolveThinkingLevelsForModel`，import 改为 model-backend side-effect（catalog 注册仍加载） |

## 去域改动

- `app.ts`：注销 `aiAssistantRoutes` 与 `aiCaller`/`aiArchiveRunner` options；multipart 限额恢复为仅书籍导入（files/fileSize 不再取附件配置）。
- `config.ts`：删除 `aiAttachmentStorageDir`/`aiAttachmentMaxBytes`/`aiAttachmentMaxPerMessage`。
- 已删聊天源（17 文件 staged 删除）：routes/stream/service/schema/conversation-runtime/context-budget/trace/attachments/reasoning-knowledge、pi-adapter runtime/event-adapter/tool-adapter/index、tools/*。
- 纯聊天 TS 测试 12 个删除：ai-assistant-api/-pi/-pi-total-timeout/-stream/-total-timeout、ai-attachments、ai-conversation-runtime、ai-failed-retry-same-conversation、ai-error-envelope、ai-tools、pi-adapter-rejected-prompt、web-security。
- 纯聊天 MJS 18 个删除：ai-ask-vs-pagination、ai-attachments-acceptance、ai-composer-frontend、ai-context-statusline、ai-conversation-ui-isolation、ai-image-attachments-acceptance、ai-manage-services-navigation、ai-multi-conversation-stream、ai-multiline-input-frontend、ai-reasoning-frontend、ai-refresh-list-ownership、ai-ring-model-save、ai-ring-popover、ai-round2-ui、ai-runtime-picker-frontend、ai-sidebar-sections、ai-slider-lifecycle、d3c-history-restore。
- 保留的通用 client 测试不变：ai-chat-stream、ai-responses-stream、learning-ai-client（均只测 ai/client）。

## 混合测试承接

- `ai-runtime-fixture.ts`：去掉 `activateConversationRuntime`，保留 fake Vault 与 `installDefaultProfile`。
- `ai-provider-profiles.test.ts`：删 conversation/assertCatalog 断言，probe 改真实 `testGeneration`。
- `ai-provider-migration.test.ts`：删聊天 models 必存在 DMMF 断言（最终 schema 无无关 models 验收留 Prisma 批次）。
- `ai-retired-model-runtime.test.ts`：去 conversation view，保留 callAi 准入。
- `provider-model-declarations.test.ts`：删附件字节组；补 `resolveReasoningCapability('step-5-preview','profile-a')` 用仅 low 的 Provider 子集与 registry 三档区分（真判别力），`providerReasoningLevelsMap('step-gui','profile-a')`，afterEach 清 cache + restore lookup。
- `ai-reasoning-capabilities.test.ts`：去 conversation projection/消息 snapshot 组，图片能力改 `modelSupportsImageInputFromProvider` 直接 wrapper。
- `ai-reasoning-registry.test.ts`：去两个 conversation view 组，共享 resolver 断言保留。
- `ai-provider-runtime-integration.test.ts`：完整重写（7 tests）。保留真实 learning/pool default 唯一来源、临时参数不落库、无配置拒绝、secret 不漏；新增真实 HTTP 消费者冻结（挂起 analyzer → 切 default/updateProfile/换 Key → 旧请求按旧快照完成、下一请求新配置）与真实 pool 双 barrier（挂起 generateStructured → 切 default → 旧 job failed settle → 下一真实 pool task 捕获新 default B）。清理：poolSettled 结算 promise 在 `enqueue` 返回后**立刻** track（先于任何 await/断言），afterEach 先 release gate → await allSettled(pendingWork) → app.close → restore → disconnect → rm；池轮询超期不静默返回，直接抛「cleanup/barrier 失败」明确错误，不掩盖在途 job。
- `ai-provider-profile-scope.test.ts`：去 conversation/attach，改 DB refresh → 实际能力 freeze（声明收缩不改写在途快照）→ backend scope，保留 cross-profile/no-profile false。
- `ai-provider-frontend.test.mjs`：裁到设置域（保双栏/保存编排/深验证/isDefault/危险操作/reload 恢复/泄漏扫描），去 chip/助手面板/popover/S16 聊天门禁与聊天 mock；修 3 处 review 项（SECOND_KEY 传参、S15 PUT 与 S16 DELETE 相对基线 +1）。S15 PUT 基线在点击**之前**记录，waitFor 同时校验「相对基线 +1 / 后端指针 p-live / 前端 hasConfiguredAi()=true」三条件且返回布尔显式断言。
- `key-leak-check.mjs`：去天气域与聊天 mock，保留 AI Key 泄漏扫描（实跑待 UI 轮）。
- 四文件组（pi-reasoning-chain / pi-reasoning-wire / pi-adapter / d-failure-terminals）由独立代理完成：chain 33 tests、wire 38、piadapter 19、dfailure 5，均实跑通过（见下）。
- 未改：`settings-acceptance.mjs`/`settings-close-behavior.mjs`/`settings-ui-refactor-acceptance.mjs`/`live-api-check.mjs`/`ui-regression.mjs` 的天气/已删域残留属最终配置代理的 acceptance 收口（已在 `docs/van-62-dependency-audit.md` 登记“需重审”），本批不动。

## 实际命令与结果（log 在 `.local-state/van-62/b5-assistant/`）

| 命令 | 结果 | 证据 |
|---|---|---|
| `npx tsc --noEmit` | exit 0 | exits.json / typecheck.log |
| `npm run build`（tsc） | exit 0 | exits.json / build.log |
| `npx vitest run` 12 个 modified AI suites | 12 files / 198 passed / exit 0 | ai-modified-suites.log |
| `npx vitest run tests/ai-provider-runtime-integration.test.ts`（last2fix 后复跑） | 1 file / 7 passed / exit 0 | runtime-integration-final.log |
| `npx vitest run` related（books/import/learning/core/identity/credentials/DB/schema/evidence/monthly/inspiration/training-pool 等） | 29 files / 319 passed / 7 skipped / exit 0 | related-suites.log |
| `node tests/ai-provider-frontend.test.mjs`（last2fix 后复跑） | 136 passed / 0 failed / exit 0 | ai-provider-frontend-final.log |
| `git diff --check HEAD` | 无空白错误（本批编辑文件统一 LF + trim） | — |

exit 汇总另存 `final-exits.json`。

## 限制

- 未跑 full unit（属最终回归）；本批为 modified AI + 书见相关匹配 suite 单轮实跑。
- `key-leak-check.mjs` 已裁剪但未在本批实跑（UI 类，留给最终验收统一执行）。
- 真实 AI 未配置：所有 suite 使用 fake Vault / 临时 SQLite / 离线 fetch，未触正式 DB/凭据/上游。
- d-failure 组的 runtime/service 聊天终态测试随产品删除，现覆盖面为 provider wire fatal（4xx/5xx/网络拒绝/缺终态/正常对照）。
