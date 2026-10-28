# Reasoning 执行侧 Wire 证据（阶段 2b，2026-10-01）

**性质声明**：全部证据 = 真实 SDK request 构造 + 离线 transport 截获（`vi.stubGlobal('fetch', fake)`），**未真实上游验证**（无真实凭据、零真实网络；上游连通性 / 协议接受度未验证）。DB 为临时 SQLite（生产 Prisma schema template 私有副本，用后即删）；Vault 为内存 fake；未触碰正式 DB / 凭据；不保存 headers / key。

## 链路（本批新增 tests/pi-reasoning-chain.test.ts，与 pi-reasoning-wire.test.ts 的 fake-agentFactory 互补）

Provider declaration cache / registry（Capability source）
→ `AiProviderProfileService.resolveConversationRuntimeSnapshot` + runtime initialize/PUT（真实 `backend/src/modules/ai-assistant/service.ts` HTTP 路径）
→ Conversation Runtime 投影 + freeze
→ `prepareMessage` / `runPreparedMessage`
→ `runWorkbenchPiAssistant` **默认真实 pi-agent-core.Agent**（不注入 agentFactory）
→ pi-ai 0.84.4（openai-completions buildParams → onPayload → OpenAI SDK）
→ fake fetch 截获最终序列化 JSON body（记录/断言 body，非 mock options）。

## 逐项结果（31/31 通过）

| # | 用例 | 最终 wire body 证据 |
|---|------|---------------------|
| MAJOR-1 | glm-5.3 / glm-5.3-flash × low/high/max（relay host）；glm-5.3-flash × max（官方 `https://api.z.ai/api/paas/v4`） | `reasoning_effort` = 所选档 且 `thinking.type="enabled"`（三档真实语义差异；zai compat 下 effort 不再丢失） |
| MAJOR-2 | gpt-6-astra 裸声明（supportsReasoning=true, efforts=null）：max / high / 未选 | max→`reasoning_effort:"max"`（无降级）、high→`high`、未选→无 `reasoning_effort`；SDK 侧 `buildPiModelBackend(...,{profileId}).model.thinkingLevelMap` = 完整五档 map（off/minimal=null），`resolveReasoningCapability` supported=[low,medium,high,xhigh,max] —— max 有 SDK 真实依据，非 hook 硬补掩盖 clamp |
| MAJOR-3 | step-5-preview 声明三档：未选 / high / max | 未选→selection `{thinkingLevel:null, source:'unspecified'}`，DB `selected_thinking_level` 保持 null，最终 body 无 `reasoning_effort`（绝不注入 medium）；high→`high`；max→PUT 409 `AI_THINKING_LEVEL_UNSUPPORTED` 且 revision 不变 |
| MAJOR-4 | 同名模型双 Profile（A 声明 low/high/max，B 仅 low） | A+max→wire `max`；B+max→409（按 B 声明拒绝，非 first-wins）；B+low→wire `low`；runtime 能力投影 B=[low]；`resolveReasoningCapability(same-model, A.id)` 与 `B.id` 各自隔离 |
| MAJOR-5 | mimo-v2.6-pro / flash ×3：未选（DB null）/ 显选 low / off | 未选→快照 `low/provider-default`→无 `thinking` 无 `reasoning_effort`（provider 默认省参，DB 保留 null 不固化）；显选 low→`thinking:{"type":"enabled"}`；off→`thinking:{"type":"disabled"}`；两态协议，无 effort 伪装 |
| 范围6 | deepseek-v4.1-flash / deepseek-flash / deepseek-v4-flash：low/high/max/off | native `reasoning_effort` low/high/max/`none`（off 映射 none 为真实显式关闭）逐 alias 保留；target hook 零改写；未主动改 DeepSeek ID |

## 额外关键范围回归：runtime initialize 的 Profile 作用域（本次确认并修复的遗漏）

- 修复前实测（测试先行的失败证据）：default Profile A（同名模型声明 low/high/max）下 `POST /ai/conversations/:id/runtime/initialize` 显式 `thinkingLevel=max` → **409**（`isThinkingSupportedForModel(defaultModel, input.thinkingLevel)` 缺 profile.id → 声明查询 fail-closed）；未选 → 有效档解析成 **off**（`resolveThinkingLevelForModel(defaultModel, requested)` 缺 profile.id），而 PUT 路径（resolver 内带 profile.id）同场景正常。
- 修复：`backend/src/modules/ai-assistant/service.ts:487` 与 `:494` 两处补传 `profile.id`（与 schema.ts 契约「profileId 必须由调用方传入」一致）。
- 修复后：init max → 0→1 成功、DB `selected_thinking_level=max`（explicit）、快照显选档一路冻结到最终 wire `reasoning_effort:"max"`；default=B（仅 low）时 init max → 409（按 B 声明拒绝，不串用 A）；init 未选 → DB null 保持 + 快照 provider-default（effective 档不固化）；PUT explicitProfile 双 Profile 隔离复验通过。
- 既有 source 元数据 / CAS / 无效档 fail-fast 语义未削弱（回归见下）。

## 测试与命令（真实计数）

- `npx vitest run tests/pi-reasoning-chain.test.ts --no-file-parallelism --maxWorkers=1` → **Tests 31 passed (31)**（新增）
- `npx vitest run tests/pi-reasoning-wire.test.ts tests/ai-provider-profile-scope.test.ts tests/ai-provider-runtime-integration.test.ts tests/ai-reasoning-capabilities.test.ts tests/ai-reasoning-registry.test.ts tests/provider-model-declarations.test.ts --no-file-parallelism --maxWorkers=1` → **6 files / Tests 93 passed (93)**
- `npx vitest run tests/pi-adapter.test.ts tests/ai-conversation-runtime.test.ts tests/ai-provider-profiles.test.ts --no-file-parallelism --maxWorkers=1` → **3 files / Tests 122 passed (122)**
- `npx tsc --noEmit` → 0 错误；`git diff --check` → 通过（仅既有 CRLF 警告）

## 修改文件（本单元）

- 新增 `tests/pi-reasoning-chain.test.ts`（完整链路最终 wire 验证，31 用例，独立临时 DB 自清理，不删除已有材料）
- `backend/src/modules/ai-assistant/service.ts:487`、`:494`（initialize 两处能力解析补 `profile.id`，最小修复）

## 边界与剩余不确定性

- **未真实上游验证**：GLM / Astra / Step / MiMo / DeepSeek 的最终请求均止于离线截获，上游是否接受这些参数（尤其 reasoning_effort=max、thinking 两态）未验证。
- OpenAI SDK 走 stub 的 global fetch（pi-ai `createClient` 每次请求新建 client），与显式 `options.fetch` 注入路径等价性由既有 wire 测试交叉覆盖。
- `prepareMessage`→`runPreparedMessage` 是 assistant service 生产共享路径；本批未跑 Fastify SSE 全帧流（既有 runtime-integration 覆盖）。
- Slider 前端（MAJOR-6 / MINOR-1）不在本单元范围。
