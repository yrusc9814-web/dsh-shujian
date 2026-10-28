# VAN-62 剥离前依赖审计（执行代理审计事实）

- 项目：`D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`，审计基线 HEAD `d90262e9d5f461b18dcb46bdc3f77929ee2a318a`（= tag `baseline/vivi-workbench-copy` peeled）。
- 审计方法：全量读 `backend/src`（92 文件）、`frontend/index.html`（8578 行）、`tests`（112 文件）、`prisma/schema.prisma`（1228 行，46 模型）、`scripts`、`package.json`、`config`。
- 机器辅助证据（本项目 `.local-state/van-62/`，不入库）：
  - `audit-imports.json`：205 个 TS/MJS 文件的 import 反向依赖图（脚本 `audit-imports.mjs`）。
  - `model-usage.json`：schema 全部模型/枚举在 backend/tests/prisma 中的文本引用（脚本 `audit-models.mjs`）。
  - 基线运行证据：`baseline/npm-ci.log`(exit 0)、`prisma-validate-generate.log`(exit 0)、`migrate-deploy.log`(空库 29 迁移全过 exit 0)、`typecheck.log`(exit 0)、`build.log`(exit 0)、`unit.log`（70 files passed/1 skipped，1062 passed/10 skipped，1314s，exit 0）、`db.log`（5 passed，exit 0）。

## 1. 书见入口向下的真实依赖链（前端）

`frontend/index.html` 单文件；入口 `go(page)`/`renderPage()`（5199/5217）→ `vBooks()`（2737，含 V3 三区 `v3TodayHtml/v3BooksGridHtml/v3GrowthDataHtml` 与经典面板 10 个 tab-pane）→ `practiceRequest()`（3004）→ `awaitIdentityReady()`（1677）→ `/users/identity-probe`（1648）。

书见实际 API 调用（`practiceRequest` 全量提取）：
`/learning/practice-books`、`/learning/home`、`/learning/pools/active`、`/learning/pools/:bookId/regenerate`、`/learning/training-runs*`、`/learning/generate-session`、`/learning/sessions/today|:id|:id/result`、`/learning/answers`、`/learning/grade-subjective`、`/learning/questions/:id/answer`、`/reviews/*`、`/knowledge/mastery`、`/learning/history`、`/learning/path`、`/learning/monthly-report*`、`/inspirations/*`、`/learning/inspirations/*`、`/books/import`、`/books/imports*`、`/books/:id/import-details`、`/evidence/:id`、`/learning/legacy-reading*`。

关键共享层（书见直接依赖，必须保留）：
- 身份层：`ensureIdentityReady/awaitIdentityReady/probeIdentitySplit`（1648-1695）依赖 `/users/identity-probe` → `backend/src/modules/tasks/service.ts:10 probeIdentityUsers`（该函数在 tasks 模块内，但被书见共享；tasks 业务路由删除时必须保留此函数与其路由）。
- `requestJson`（3004 附近）被 `practiceRequest/waterRequest/credentialRequest/weatherRequest/aiAssistantRequest/aiProfileRequest` 共用（`tests/request-json.test.ts` 锁定形状）。
- 弹层/toast/markdown：`openModal/closeModal/confirmDialog/toast`、`renderAiMarkdown` + `frontend/vendor/ai-markdown.js`（marked+DOMPurify 自包含副本，不引用 node_modules）。
- AI 服务设置：`aiSvc*` 编辑器群（7503-8280）、`aiProfileRequest`、`loadAiRuntimeStatus/aiRuntimeReady/aiStatusText`（7556/7079/7081）——书见的每日练习/灵感/月度分析依赖 `hasConfiguredAi()`（4803）判定，删除 Assistant 聊天 UI 时不得删除这些。
- 书见 AI 动作：`generateInspiration/replaceInspiration/inspirationPractice/generateMonthlyReportAnalysis/reviewAction` 等（3058-3155）在无 AI 时提示 `aiRuntimeActionHint()`。

## 2. A —— 书见核心必留

### 2.1 前端（index.html 内）
| 项 | 位置证据 | 说明 |
|---|---|---|
| 读书会页面 V3 三区 | 2737 `vBooks`，2768/2769/2778 区1-3，3182 `v3TodayHtml`，3247 `v3BooksGridHtml`，3269 `v3GrowthDataHtml` | 今日训练/我的书架/成长数据 |
| 沉浸式训练 | 3454-3890 `v3Training*`、`v3TrainSubmitAnswer`、`startV3Training` | 5/10/15 题、答题/反馈/跳过/总结 |
| 书架与导入 | 3327 `v3OpenImportModal`，2573-2723 `localImportPanel*`/`uploadLocalFiles`/`startImportPolling`/`retryLocalImport`/`showImportedBookDetails` | TXT/EPUB multipart、队列、重试、详情 |
| 经典面板 tabs | 2784-2944（practice/inspiration/reviews/mastery/history/path/report/legacy/notes/quotes/discuss/shelf/mybooks/import 各 pane） | 保留（现状 UI，含 notes/quotes/legacy-reading） |
| Evidence 查看 | 4105 `showPracticeEvidence` → `/evidence/:id`；3559 `v3TrainEvidenceHtml` | 出题依据弹层 |
| 练习/灵感/复习/掌握/历史/报告 | 2900-3200 各 render/load 函数 | 保护清单全覆盖 |
| 身份层 | 1636-1695 | 所有书见请求前置 |
| AI 服务设置 | 7503-8280 | 保留（见 1 节） |
| 共享 UI | 弹层/toast/markdown/`requestJson`/`esc`/`uid` | 保留 |

### 2.2 后端
| 模块 | 文件 | 消费者证据 |
|---|---|---|
| books | `modules/books/{routes,service,schema,evidence,provider,verification}.ts` | app.ts:123；book-import/service 引用 evidence/text；tests/books-api、book-import-*、evidence-api |
| book-import | `modules/book-import/{routes,service,schema,storage,text,epub,errors}.ts` | app.ts:124；tests/book-import-{api,epub,text}；`practiceUser` 复用 learning/service |
| learning | `modules/learning/**`（23 文件，含 training-pool） | app.ts:122；tests 17 个 learning 家族文件；书见全部 API |
| credentials | `modules/credentials/**`（6 文件） | app.ts:119；learning/ai-client、ai-profiles、assistant 与书见 AI 出题共享；tests 大量 |
| ai | `modules/ai/{client,model-admission,model-capabilities}.ts`、`providers/*` | learning 出题所需 Provider 能力/reasoning；`ai-profiles/service.ts:4` 引用 model-backend |
| ai-profiles | `modules/ai-profiles/**` | app.ts:120；书见 `hasConfiguredAi` 的 Runtime SoT；tests/ai-provider-profiles 等 |
| health | `modules/health/routes.ts` | `/health`、`/ready`（含 schema-readiness） |
| db/plugins/config | `db/*`、`plugins/*`、`config.ts`、`server.ts` | 基础设施 |

### 2.3 书见保留的 AI 反向引用（ai-assistant 内必留文件）
| 文件 | 反向引用证据（保留消费者） |
|---|---|
| `ai-assistant/pi-adapter/types.ts` | `learning/routes.ts:13`、`learning/training-pool/ai-config.ts:2`、`training-pool/service.ts:4`（`ProfileRuntimeResolver` 类型） |
| `ai-assistant/pi-adapter/model-backend.ts` | `ai-profiles/service.ts:4`（`lookupModelReasoningCapability`）；tests/ai-reasoning-capabilities、pi-reasoning-chain、ai-provider-profile-scope |
| `ai-assistant/pi-adapter/reasoning-wire.ts` | `ai/client.ts:10`（`applyNativeReasoningWireFix`）；tests/pi-reasoning-wire、ai-frozen-reasoning-source |
| `ai-assistant/reasoning-knowledge-data.ts` | `ai/model-capabilities.ts:18`（`lookupThinkingLevelMap`） |
| `ai-assistant/conversation-runtime.ts` | tests/ai-reasoning-registry、ai-reasoning-capabilities、ai-provider-profile-scope（reasoning 投影合同，保留能力证据） |
| `ai-assistant/attachments.ts` | tests/ai-reasoning-capabilities（`modelSupportsImageInput`，图片能力证据） |
| `ai-assistant/service.ts` | tests/pi-reasoning-chain（`prepareMessage/runPreparedMessage`）、ai-provider-*（runtime 冻结链）；含 conversation CRUD/soal/projects（产品层，待批次2/3 收口） |
| `ai-assistant/pi-adapter/{runtime,event-adapter,tool-adapter}.ts` | tests/pi-reasoning-wire、pi-reasoning-chain（reasoning 执行链）；runtime 依赖 `tools/types.ts` |
| `ai-assistant/tools/types.ts` | 被 pi-adapter/runtime、tool-adapter 引用（保留执行链的类型契约） |

## 3. B —— 共享暂留

- 前端：`requestJson`、`practiceRequest`、`credentialRequest`、`aiProfileRequest`、`openModal/closeModal/confirmDialog/toast`、`renderAiMarkdown` + `vendor/ai-markdown.js`、`frontend/assets/images/{avatar,books,checklist}.webp`、`assets/girl-avatar.svg`、`ASSETS` 机制。
- 后端：`db/{prisma,database-url,schema-readiness}.ts`、`plugins/{error-handler,request-id}.ts`、`config.ts`（批次5 收口默认路径/端口）、`fastify.d.ts`、multipart/CORS 注册（app.ts:114-115，books 导入与 AI 附件共用）。
- Prisma：`User`、`LearningProfile`、`LearningPreferences`、`Book*`、`KnowledgePoint`、`LearningSession/Question/GradingRecord/AnswerRecord`、`ReviewItem`、`KnowledgeMastery`、`LearningDay/Path`、`DailyInspiration*`、`MonthlyReport`、`Legacy*`、`BookTrainingPool/PoolQuestion/TrainingRun/Pool*`、`AiProviderProfile/Model/State`、`AiConversation/AiMessage/AiMessageAttachment`（保留测试与保留 service 反向引用）、全部 migration 历史。
- 依赖包保留：fastify 全家、@prisma/client+prisma、zod、yauzl、htmlparser2、@earendil-works/pi-ai+pi-agent-core（保留执行链）、dotenv、playwright（测试）、yazl（epub 测试）、tsx/typescript/vitest、fastify-plugin、@types/*。

## 4. C —— 已证实其他业务专属、可删（含证据与消费者）

### C1 前端非书见页面（批次1）
| 项 | 证据（位置） | 消费者检查 |
|---|---|---|
| 导航 6 项 daily/todo/weekly/tips/news/water | index.html:1141-1168 nav-item；2117 `PAGES` | 仅工作台页面 |
| `vDaily/vTodo/vWeekly/vTips/vNews/vWater` 及其辅助 | 2248/2323/2498/4152 起/2981 等；`vWeekly` 依赖 tasks/周复盘 | 书见 `vBooks` 不调用 |
| 任务数据层 | `taskFromApi/scheduleTaskBoot/runTaskReviewCutover/loadTaskDomainFromBackend`（1705-1965） | 书见不读 dailyPlans；identity 层独立 |
| 提醒 | `setupReminders/checkReminders/reminderDue`（5251-5260） | 仅任务提醒 |
| 天气 UI | 顶栏 pill（1192-1196）、设置 tab（1319-1328）、`weatherRequest/loadWeatherStatus/fetchWeatherWithLocation/renderWeatherDisplay`（4798/7252-7300） | 书见不调用 |
| 备份/浏览器数据管理 | `openBackupMgrLegacy/openBackupMgr/importFlow/validateImportedBackup/fileInput`（4686-4790、8283、1375） | 书见不依赖 |
| demo 数据 | `initDemo/clearDemoData`（2019/2059，唯一调用 4951 首启动） | 书见空态由 DB 驱动 |
| Assistant 聊天层 UI | robot（1206）、aiFull overlay（1210-1272）、Soul tab（1309-1314）、归档会话 tab（1336-1342）、设置内 assistant 函数群（4780-7100、8440-8520） | 保留 `aiSvc*` 设置与 `updateAiMode`（对 null 元素安全） |
| assistant SSE/思维球模块 | `frontend/ai-stream.js`（唯一消费者 index.html:4848）、`ai-stream.selftest.mjs`、`vendor/thinking-orb-ui.js`、`vendor/thinking-orbs-engine.js` | 删除前端 assistant 层后无消费者 |
| 无关资源 | `frontend/assets/images/{news,ai}.webp`（news 仅 news 页、ai 仅 assistant welcome 7090）、`frontend/index.pre-phase*.html`（3 个历史快照）、`frontend/legacy/小羊咩咩工作台-claude.html` | 无运行时消费者（docs/01 明确 legacy 不参与运行） |

### C2 后端业务域（批次2）
| 项 | 证据 | 消费者（全部为删除域自身/待删测试） |
|---|---|---|
| weather 模块 3 文件 | app.ts:20,21,110,121 注册 | ai-assistant/{routes,service,stream,tools/weather}（同批删）+ tests/ai-tools、ai-assistant-*、d-failure-terminals、pi-reasoning-chain（assistant 测试，随批删除）；书见零引用 |
| water 模块 4 文件 | app.ts:22,125 | tests/water-api、water-schedule、visual-water-acceptance、request-json(Water 断言)、backend-db(水迁移用例)、ui-regression(water 页面) |
| tasks 业务（routes 除 identity-probe） | app.ts:23,126；routes 51 `/users/identity-probe` 必须保留 | tests/tasks-api、tasks-cutover、tasks-legacy-import、tasks-legacy-frontend；前端任务页（C1 删除） |
| assistant 产品路由层 | `ai-assistant/routes.ts`（app.ts:27,127）、`stream.ts`、`tools/{registry,router,web,weather}.ts`、`context-budget.ts`、`trace.ts`、`reasoning-knowledge.ts`（注册层，全仓无消费者）、`pi-adapter/index.ts`（仅测试聚合导入） | 删除后 service.ts 的 conversation CRUD 失去路由消费者（保留为技术债，见第 6 节） |
| assistant 前端专属测试与脚本 | 见第 5 节清单 | — |

### C3 Prisma 模型（批次3，待批次2 完成后）
| 模型 | 证据 | 删除前置 |
|---|---|---|
| `WaterSettings/WaterDayOverride/WaterReminder/WaterRecord` | `water/service.ts` 全量使用（已删域）；`tasks/service.ts probeIdentityUsers` `_count.waterRecords` 需同步收口 | 批次2 删 water |
| `Task/DailyReview/WeekReview` | `tasks/service.ts`；`identity-probe _count` 需收口；`learning/{question-generator,training-unit-generator}.ts` 中的 "Task" 命中为注释 `# Task`（非模型引用） | 批次2 删 tasks |
| `AiProject/AiSoul` | 仅 `ai-assistant/service.ts` projects/soul CRUD（路由已删、无保留测试消费者）；`User.aiProjects/aiSoul` 关系同步删 | 批次2 删 assistant 路由后确认无保留测试引用 |

保留（不可删）：`AiConversation/AiMessage/AiMessageAttachment`（保留 service 与 pi-reasoning-chain/ai-provider-* 测试反向引用）、全部书见/共享模型、全部 migration 历史。

### C4 测试/脚本/资源（批次4）
- 删除域专属测试：`water-api`、`water-schedule`、`visual-water-acceptance`、`tasks-api`、`tasks-cutover`、`tasks-legacy-import`、`tasks-legacy-frontend`、assistant 产品层测试（`ai-assistant-*`、`ai-ask-vs-pagination`、`ai-attachments*`、`ai-chat-stream`、`ai-composer-frontend`、`ai-context-statusline`、`ai-conversation-ui-isolation`、`ai-error-envelope`、`ai-failed-retry-same-conversation`、`ai-image-attachments-acceptance`、`ai-manage-services-navigation`、`ai-multi-conversation-stream`、`ai-multiline-input-frontend`、`ai-refresh-list-ownership`、`ai-ring-*`、`ai-round2-ui`、`ai-runtime-picker-frontend`、`ai-runtime-sot-frontend`、`ai-sidebar-sections`、`ai-slider-lifecycle`、`ai-tools`、`d-failure-terminals`、`d3c-history-restore`、`pi-adapter*`、`ai-reasoning-frontend`、`web-security`(web 工具)、`key-leak-check`/`live-api-check`/`settings-*` 需重审）、`ui-regression.pre-phase*`（3 个快照）、`tests/.frontend-check.js`（无消费者）。
- 改写（拆专属断言，不删共享）：`backend-db.test.ts` 第4用例（水迁移锚点 → 换学习/书籍迁移锚点，保留"旧库升级保数据"断言）、`request-json.test.ts`（拆 Water 断言，保留 shared helper 断言）、`ui-regression.mjs`（改书见 UI 回归：单 books 导航 + V3 三区 + 导入流程）。
- 脚本：`scripts/acceptance-*.mjs` 5 个（面向 assistant/设置验收；`acceptance-readiness.ts` 保留——`/ready` 基础设施）。
- 依赖包候选删除（批次4 核对后）：`dompurify`、`marked`（仅 vendor 内联副本，无源码引用）、`iconv-lite`、`saxes`（全仓零引用）、`ipaddr.js`、`undici`（仅 tools/web，随删）。
- `frontend/ai-stream.js`、`frontend/ai-stream.selftest.mjs`、`vendor/thinking-orb*`（随 C1）。
- `package.json` scripts：`test:reasoning:frontend`（原 assistant UI 专属）删除；`test:ui` 改为书见 UI 回归。

## 5. D —— 不确定，保留（禁止删除）

- `ai-assistant/service.ts` 的 conversation CRUD/soul/projects 函数与 `AiConversation/AiMessage/AiMessageAttachment` 模型：被保留测试（pi-reasoning-chain、ai-provider-*）间接依赖同一文件/模型；批次2 只删路由层，文件内产品函数留作技术债，待独立审核确认后再定。
- `pi-adapter/{runtime,event-adapter,tool-adapter}.ts` 与 `tools/types.ts`：reasoning 执行链测试依赖；保留（技术名称合理）。
- `ai/client.ts`、`ai/model-admission.ts`、`providers/*`：ai/ 目录整体按方案保留；`ai/client.ts` 无书见消费者但被保留测试引用。
- `scripts/acceptance-env.mjs` 等：读取 `%APPDATA%/SheepWorkbench` 凭据副本（只读、隔离）；批次4 决定删除或保留（不得读取源凭据）。
- `.workbench-assets/`（10 文件，VAN-61 基线证据，manifest-include 记录）：保留。
- `docs/*` 交接文档、`work/*`（41 文件 VAN-61 证据）：保留。
- `tests/books-live.test.ts`：需 live 凭据，保留脚本但本轮标记"未验证"。

## 6. 批次划分与验证方案（匹配既定施工顺序）

| 批次 | 范围 | 验证 |
|---|---|---|
| 1 | C1 前端外壳 + assistant 聊天 UI/模块 + 无关资源；保持书见 UI 与单文件架构 | 提取 `<script>` 做 JS 语法校验；`npm run typecheck`；改写后 `test:ui`（书见导航/三区/导入）；独立启动前后端 + TXT 导入冒烟；checkpoint |
| 2 | C2 后端：weather/water/tasks 业务 + assistant 产品路由层；identity-probe 保留 | `npm run typecheck`+`build`+`test:unit`（删除/改写对应测试）+ 书见 API 冒烟；checkpoint |
| 3 | C3 Prisma：仅删已删域模型与关系；空库 `migrate deploy` | 空库迁移 + `test:db`（改写后）+ 书见 DB/API 链路；checkpoint |
| 4 | C4 测试/脚本/依赖清理；`npm ci` + 全量 `typecheck/build/test:unit/test:db/test:ui` | 全绿或如实报告失败；checkpoint |
| 5 | 产品身份统一（title/README/默认路径/端口） | 默认启动不依赖 AppData/3000/4174；checkpoint |
| 6 | 全仓残留审计 + TXT/EPUB/Evidence 实测 + `docs/van-62-verification.md` | 见验收标准 |

## 7. 未验证与限制（如实声明）

- 真实 AI E2E（出题/评分/灵感）未验证：缺独立 AI 凭据，未读源项目凭据；以现有 mock/injection 测试覆盖。
- `tests/books-live.test.ts`（3 live 用例）未运行：需 live 凭据。
- 浏览器验收：本代理执行环境可运行 playwright（本机已有 chromium），将按项目脚本做 UI 验证；主代理保留最终 GUI 抽验。
- 源项目并发活动差异（`.tmp-van82-*` 5 个未跟踪脚本）由主代理记录，本代理未读取、未触碰。
