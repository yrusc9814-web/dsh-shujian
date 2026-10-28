# VAN-62 批次 3：天气剥离（b3-weather）

状态：施工完成，本地验证全绿，未提交（等 Main 审核与 checkpoint）。

## 基准与范围

- 基准 HEAD：`632b0f8`（水剥离 checkpoint）；施工时 HEAD 已前进到 `1249dd6`（Main 核心补测 checkpoint，`--only` 提交，不影响本批文件）。
- 方案依据：`docs/van-62-boundary-review.md`（正式审核 PASS 的天气单独串行方案）+ Main 正式 review 的最小改动与 hard constraints。
- 未触碰：原项目 `D:/Vanta-pro/工作台`、BASELINE、manifests、prisma migration、Prisma models、前端。

## 源码改动（backend/src）

删除 4 文件：
- `modules/weather/routes.ts`、`modules/weather/service.ts`、`modules/weather/store.ts`（整目录消失）
- `modules/ai-assistant/tools/weather.ts`

修改 7 文件：
- `app.ts`：删 weather import、`BuildAppOptions.weatherStore`、`WeatherStore` 实例、`weatherRoutes` 注册；`aiAssistantRoutes` 实参去掉 weatherStore。
- `config.ts`：删 `weatherConfigFilePath`。
- `tools/registry.ts`：去 `WeatherToolDeps`/`createWeatherTool`；默认注册表 = `[web_search?, fetch_url]`，web_search 仍 splice 到首位，**相对顺序保持 `[web_search, fetch_url]`**。
- `ai-assistant/service.ts`：
  - 删 `WeatherStore` import、`PreparedMessage.weatherStore`、`runToolAssistantPath`/`runPiAssistantPath` 的 weatherStore 形参；registry 改 `createDefaultToolRegistry({})`。
  - `prepareMessage`/`prepareMessageUnlocked`/`createMessage` 的 `weatherStore` 位置参数整体移除（`runtimeResolver` 前移，全部调用点同步）。
  - 工具预算（原 :941）：由「chat-completions + weatherStore」改为**显式协议判断** `config.protocol === 'chat-completions'`。
  - **执行门控（原 :1031）：改按显式实际协议分流** —— chat-completions 默认 Pi、`AI_AGENT_RUNTIME=legacy` 显式回退 runToolLoop；responses 保持原单次 aiCaller。不再依赖天气注入。
  - **审核修复（code-reviewer 初审）**：`runToolAssistantPath` 补 `onTrace` 形参并逐轮 forward 给每轮 aiCaller；`runPreparedMessage` 传 `prepared.trace.record`。修复前新门控会让原「无 weatherStore 单次 caller」测试进入 legacy 循环后丢失 provider trace。
- `ai-assistant/routes.ts`：`aiAssistantRoutes` 签名去 `weatherStore`；`createMessage`/`streamMessageResponse` 调用同步。
- `ai-assistant/stream.ts`：`streamMessageResponse` 签名去 `weatherStore`；注释去 Weather 字样。
- `pi-adapter/tool-adapter.ts`：仅注释示例（QWeather → 泛化「上游服务自身 15s 超时」），无行为改动。

验收事实：`rg "weather|Weather" backend/src -g "*.ts"` → **0 命中**（exit 1）。

## 测试改动（tests，15 文件）

（`ai-assistant-pi.test.ts`、`pi-adapter.test.ts` 未修改：其中的 `'weather'` 仅为合成工具名字符串，无模块依赖。）

- 纯天气用例删除：`ai-tools.test.ts` 中 weather tool unit 组、T4/T5/T6、weather e2e 用例；`ai-assistant-pi.test.ts` / `ai-assistant-stream.test.ts` / `pi-adapter.test.ts` 中以 `'weather'` 为**合成工具名字符串**的事件映射用例保留（无模块依赖，属通用 Pi/SSE 工具事件契约）。
- 通用轮数 / results 协议用例保留并改用非天气 fixture：`ai-tools.test.ts` 的 round-cap、round-limit fallback、T1/T2/T3/T3b 全部改 `web_search`（TAVILY stub）/`fetch_url`；新增注册表顺序断言 `[web_search, fetch_url]`。
- fixture / 调用点清理：`ai-assistant-stream`、`ai-provider-runtime-integration`、`pi-reasoning-chain`、`ai-assistant-pi-total-timeout`、`d-failure-terminals`、`ai-failed-retry-same-conversation`、`pi-adapter-rejected-prompt`、`backend-db`、`ai-conversation-runtime`、`ai-assistant-api`、`ai-error-envelope` 去 WeatherStore 构造/注入/实参。
- env 清理：`error-handler-p2010`、`schema-readiness`、`ai-provider-training-pool-binding` 删 `WEATHER_CONFIG_FILE_PATH`（config 键已不存在）。
- **执行契约显式化**（不破坏自定义 aiCaller 注入契约）：
  - 注入自定义 aiCaller 的测试路径显式固定 `AI_AGENT_RUNTIME=legacy`（`ai-tools`、`ai-assistant-api`、`ai-conversation-runtime`、`ai-provider-runtime-integration` 的三个 caller 用例），配套 `vi.unstubAllEnvs()` 清理。
  - 默认生产 Pi 路径由 `AI_AGENT_RUNTIME=pi` 的 Pi factory 用例显式覆盖（`ai-assistant-pi`、`ai-assistant-stream`、`pi-total-timeout`、`pi-reasoning-chain`）。
  - responses 单次路径独立覆盖（`ai-assistant-api` responses 用例、`ai-error-envelope` trace 单次用例改 responses 协议、`ai-tools` bypass 用例）。
  - `ai-error-envelope` 新增 legacy onTrace 接线断言（审核要求）：自定义 caller 在 legacy 循环中收到 `request.onTrace` 且 provider 层 metadata 真实 record、不含内容/secret。

## 验证（全部 exit 0）

| 命令 | 结果 |
|---|---|
| `npx tsc --noEmit` | exit 0 |
| `npx tsc`（build） | exit 0 |
| suite 1: ai-tools + pi-reasoning-chain + ai-provider-runtime-integration | 3 files / 87 passed |
| suite 2: ai-assistant-stream/api/pi/pi-total-timeout/total-timeout + failed-retry + d-failure-terminals + conversation-runtime + error-envelope | 9 files / 157 passed |
| suite 3: pi-adapter + pi-adapter-rejected-prompt + web-security + backend-db + schema-readiness + error-handler-p2010 + training-pool-binding | 7 files / 159 passed |
| `rg "weather\|Weather" backend/src` | 0 命中 |
| `rg --files dist \| rg -i weather` | 0 命中（定向清理本批删除源对应产物后重建） |

日志（实际文件名，均在 `.local-state/van-62/b3-weather/` 下）：
- `status.txt` — 施工时 HEAD 与 git status 快照
- `rg-backend-weather.txt` — `rg "weather|Weather" backend/src` 零命中证据
- `dist-weather-check.txt` — dist 天气产物清理后零命中证据
- `typecheck.log` — `npx tsc --noEmit` exit 0
- `build.log` — `npx tsc` exit 0
- `diffcheck.txt` — `git diff --check` exit 0（LF 统一后）
- `suite-1-ai-tools-pi-reasoning-provider-integration.log` — 3 files / 87 passed
- `suite-2-assistant-family.log` — 9 files / 157 passed
- `suite-3-registry-db-schema-security.log` — 7 files / 159 passed

换行说明：本批编辑的 `app.ts`、`routes.ts`、`service.ts`、`stream.ts`、`ai-provider-runtime-integration.test.ts` 原为 CRLF，已统一为 LF（仅换行符，无内容改动），`git diff --check` 干净（exit 0）。

构建产物处理：`tsc` 增量构建不会删除已删源对应的旧 dist 文件，故先 `rm` 本批 4 个已删源对应的 dist 产物（`dist/backend/src/modules/weather/*.js`、`dist/backend/src/modules/ai-assistant/tools/weather.js`）再重建；未碰其它 dist 内容。

## 未做（按边界与后续批次）

- Prisma model / migration：本批不动（无 weather model；migration 留数据库收口批次）。
- 前端重做：不做。发现无消费者天气死 state：`frontend/index.html:1242`（`weatherCity/weatherText/weatherTemp/weatherUpdated`）与 `:3854` 注释；全文无 `/v1/weather` 请求与 weather 面板/按钮消费点 → 留前端批次清理。
- 不相关 .mjs（`key-leak-check.mjs`、`ui-regression.mjs`、`ai-*-frontend.test.mjs` 等）仍 mock `/v1/weather/*`、查 `#weatherPill`/`[data-set-tab="weather"]`：属前端外壳与回归脚本批次，本批不改。
- 未提交（等 Main 审核后 checkpoint）。
