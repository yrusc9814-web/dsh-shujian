# VAN-62 书见核心能力覆盖矩阵与最终回归命令（只读策划 + 补充回归）

范围：仅 `D:/Vanta-pro/dsh-shujian`。本文件记录只读审计结论与新增补充回归（`tests/shujian-core-regression.test.ts`）的真实结果。
真实 AI（出题/评分/灵感/月度分析）仍未验证：全部 AI 调用均由注入 fixture 或显式 fake 替代。

## 1. 最终回归命令（可复用）

| 步骤 | 命令 | 说明 |
|---|---|---|
| 依赖安装 | `npm ci` | 基线 12 vulnerabilities，不执行 audit fix |
| Schema 校验 | `npx prisma validate` | 或 `npm run prisma:validate` |
| Client 生成 | `npx prisma generate` | 或 `npm run prisma:generate` |
| 全新隔离库迁移 | `DATABASE_URL="file:<tmp>/fresh.sqlite" npx prisma migrate deploy` | **必须覆盖 DATABASE_URL**；裸跑 `npm run db:migrate` 会命中 `.env` 的 `file:./workbench.sqlite`（相对 `prisma/` 解析 → 仓库 `prisma/workbench.sqlite`，非全新库） |
| 类型检查 | `npm run typecheck` | tsconfig `include` 仅 `backend/src/**/*.ts`（tests 不参与 tsc） |
| 构建 | `npm run build` | `tsc` → `dist/` |
| 单元/集成 | `npm run test:unit` | `vitest run --no-file-parallelism --maxWorkers=1`；`tests/**/*.test.ts`（`vitest.config.ts:5`）；基线 1300s 量级，耗时由用例内 `execFileSync prisma migrate deploy` 冷启动决定 |
| DB 契约 | `npm run test:db` | 仅 `tests/backend-db.test.ts`（**当前 6 用例**：策划时点为 5，喝水批次新增 `:246` 「removed water API unreachable while booksee routes stay live」后为 6，实测 `test:db exit=0 / 6 passed`） |
| UI 回归 | `npm run test:ui` | `node tests/ui-regression.mjs`；Playwright + 真实 `frontend/index.html` + 路由拦截假后端，零联网，11 尺寸截图 |
| 补充核心回归（新增） | `npx vitest run tests/shujian-core-regression.test.ts --no-file-parallelism --maxWorkers=1` | 本文件新增；真实 SQLite + 注入 AI fixture |
| live 书源（默认跳过） | `npm run test:books:live` | `LIVE_BOOK_PROVIDER_TESTS=1` 才运行（`tests/books-live.test.ts:10-11`），走公网，最终回归保持跳过 |

集成级无独立脚本：集成语义由 `test:unit` 内的真 SQLite + `app.inject` 文件承担（见第 3 节）。

## 2. 环境隔离与安全运行配置

- **不存在 `npm test`**（`package.json` scripts 无该项）；`test:unit` 不触 `%APPDATA%`：`.env:12` 已把 `CREDENTIAL_FILE_PATH` 钉到仓库 `.local-state/ai-config.json`（当前该文件与 `vault-v2/` 均不存在 → 读 ENOENT → null，不产生写入）。
- **唯一会读旧凭据/正式库的入口**（最终回归禁用或最小化）：
  - `scripts/acceptance-env.mjs:153` 只读复制 `%APPDATA%\SheepWorkbench` 凭据到隔离目录（凭据种子，可用 `--no-seed-credentials` 关闭）；`:102` 复制仓库 `prisma/workbench.sqlite` 作隔离副本。
  - `tests/live-api-check.mjs:9` 需 `QW_HOST/QW_KEY/AI_URL/AI_KEY`（不在 npm scripts，不会被回归触发）。
  - `tests/books-live.test.ts` 走公网书源（默认 skip）。
- **最小加固（推荐最终回归前置）**：运行测试前把 `DATABASE_URL`、`CREDENTIAL_FILE_PATH`、`IMPORT_STORAGE_DIR`（以及最终批次若仍保留的 `WEATHER_CONFIG_FILE_PATH`、`AI_ATTACHMENT_STORAGE_DIR`）全部指向新建临时目录。`backend/src/config.ts:1` 是 `import 'dotenv/config'`，已存在的 `process.env` 优先于 `.env`，因此进程级 env 覆盖即可完全隔离。
- 测试自身隔离证据（真临时 SQLite + 临时凭据文件）：
  - `tests/schema-template.ts:273-289` 迁移指纹模板库 + `copyFileSync` 私有副本（learning 家族、profiles scope、pi chain）。
  - `tests/legacy-test-fixture.ts:12-25`、`tests/learning-test-fixture.ts:11-24` 每用例独立 temp SQLite。
  - `tests/error-handler-p2010.test.ts:31-33`、`tests/schema-readiness.test.ts:43-45`、`tests/ai-provider-training-pool-binding.test.ts:40-43` 在任何 backend 模块加载前改写 env 到 tmpdir。
  - `tests/credentials-api.test.ts:41-45` 用 fake `TestProtector`（不触 DPAPI）。
- **迁移计数校准**：`prisma/migrations/` 下 `migration.sql` 为 **28** 个，另有 `migration_lock.toml` 1 个 → 目录内共 **29** 个文件。Main 的 `rg` 29 与「28 个迁移目录」两者都成立，执行时以 `migrate deploy` 输出为准（基线日志 28 migrations found）。

## 3. 覆盖矩阵（既有测试 → 真实程度 → 缺口）

判定：**真 SQLite 集成** = 真实临时 SQLite + `buildApp` + `app.inject`（或真实 `PrismaClient` 业务调用）；**纯 mock/单元** = 无 DB，直接调函数/注入 fake fetch；**live 未验证** = 需外部凭据/公网。

### 3.1 书架 / 导入 / 解析 / 正文 / 管理

| 能力 | 既有测试（file:line） | 真实程度 |
|---|---|---|
| TXT 解析（BOM/书名作者/章节/过短） | `tests/book-import-text.test.ts:7,17,24` | 纯单元（直接 `parseTxt`） |
| EPUB 解析（spine 顺序/不执行脚本/损坏/加密） | `tests/book-import-epub.test.ts:36,47,56` | 纯单元（yazl 现造 zip） |
| 导入 API（TXT/证据/书架/重复/同名不同作者/重试/存储失败/详情越权） | `tests/book-import-api.test.ts:52,69,85,95,110,126,135,150` | 真 SQLite 集成 |
| 书籍发现/来源分级/解析持久化 | `tests/books-api.test.ts:56,70,82` | 真 SQLite + 本地 fake HTTP provider |
| Evidence 构建/哈希/去重/短章/跨书/知识点孤儿 | `tests/evidence-api.test.ts:37,69,86` | 真 SQLite 集成 |
| 引文核验纯函数 | `tests/evidence-verification.test.ts:5-96`、`tests/learning-evidence-verifier.test.ts:47-115` | 纯单元 |
| 真实书源（公网） | `tests/books-live.test.ts:34,52,67` | **live 未验证（默认 3 skipped）** |
| TXT+EPUB 导入、cover、详情、书架 | `tests/shujian-core-regression.test.ts`（新增 T1/T2） | 真 SQLite 集成 |

### 3.2 canonical / Evidence / 定位 / KnowledgePoint

| 能力 | 既有测试 | 真实程度 |
|---|---|---|
| evidence chunk 规划/哈希（canonical 归一） | `backend/src/modules/books/evidence.ts:28-49` 被 `tests/evidence-api.test.ts:51` 真断言 | 真集成 |
| Evidence 定位（locator/章节/来源等级） | `tests/evidence-api.test.ts:53-60`；`tests/book-import-api.test.ts:141-148` | 真集成 |
| KnowledgePoint 绑定与孤儿防护 | `tests/evidence-api.test.ts:79-80` | 真集成 |
| 知识点掌握统计 | `tests/review-learning-api.test.ts:200+`、`tests/mastery.test.ts:85-249` | 真集成 / 真 DB |

### 3.3 Practice 5/10/15 / Answer / subjectiveGrading / insufficient_evidence

| 能力 | 既有测试 | 真实程度 |
|---|---|---|
| generate-session 5 题、缓存、引文校验 | `tests/daily-practice-api.test.ts:72,96` | 真 SQLite 集成 |
| 单题作答、幂等并发、结果页 | `tests/daily-practice-api.test.ts:108,120,133` | 真集成 |
| 主观题失败重试 | `tests/daily-practice-api.test.ts:145` | 真集成 |
| questionCount **10/15** 端到端 | 既有 0 引用 → `tests/shujian-core-regression.test.ts`（新增 T3） | 新增真集成 |
| `POST /learning/answers` 批量 | 既有 0 引用 → 新增 T4 | 新增真集成 |
| insufficient_evidence | `tests/daily-practice-api.test.ts:133` + 新增 T5 | 真集成 |

### 3.4 wrong / review / reanswer / mastery

| 能力 | 既有测试 | 真实程度 |
|---|---|---|
| 错题入队、知识点为空不入掌握 | `tests/review-learning-api.test.ts:98` | 真集成 |
| 2/4/7/14 间隔与回退 | `tests/review-learning-api.test.ts:148`（纯函数） | 纯单元 |
| 用户隔离、pause/resume、证据失效 | `tests/review-learning-api.test.ts:160` | 真集成 |
| 到期/逾期排序、LearningDay | `tests/review-learning-api.test.ts:184` | 真集成 |
| `POST /reviews/:id/answer` 重答推进 stage | 既有 0 引用 → 新增 T6 | 新增真集成 |
| `GET /reviews/mistakes` | 既有 0 引用 → 新增 T6 | 新增真集成 |
| `POST /reviews/:id/mastery-confirmation` | 既有 0 引用 → 新增 T6 | 新增真集成 |
| 池复习暂停/恢复 | `tests/training-pool-api.test.ts:363,382-383` | 真集成 |

### 3.5 Inspiration favorite / reflection / swap / temp practice

| 能力 | 既有测试 | 真实程度 |
|---|---|---|
| generate/cache/favorite/reflection/today | `tests/daily-inspiration-api.test.ts:47` | 真集成 |
| replace（swap）+ 历史保留 + 无候选 422 | `tests/daily-inspiration-api.test.ts:74` | 真集成 |
| 外文需翻译、无证据 422 | `tests/daily-inspiration-api.test.ts:90` | 真集成 |
| `/inspirations/:id/practice-question` | 既有 0 引用 → 新增 T7 | 新增真集成 |

### 3.6 History / Path / MonthlyReport / Notes / Quotes

| 能力 | 既有测试 | 真实程度 |
|---|---|---|
| History 筛选/隔离 | `tests/review-learning-api.test.ts:160,184` | 真集成 |
| Path 数据与缺章兜底 | `tests/review-learning-api.test.ts:200` | 真集成 |
| MonthlyReport 指标/日历/周趋势 | `tests/monthly-report-api.test.ts:77` | 真集成 |
| 分析过期判定 + 计划确认 | `tests/monthly-report-api.test.ts:98` | 真集成 |
| Legacy 导入（books/notes/quotes）幂等 | `tests/monthly-report-api.test.ts:128` | 真集成 |
| `GET /learning/legacy-reading` 读取 | 既有 0 引用 → 新增 T9 | 新增真集成 |
| History/Path/Report 真实作答聚合 | 新增 T8 | 新增真集成 |

### 3.7 AI profiles / credentials capability / reasoning 与 learning 注入链

| 能力 | 既有测试 | 真实程度 |
|---|---|---|
| Profile CRUD/readiness/default 指针/并发 | `tests/ai-provider-profiles.test.ts:197-1190` | 真 SQLite + 真 Vault（fake protector） |
| legacy `/v1/credentials` 适配器全链路 | `tests/ai-provider-legacy-integration.test.ts:113-405` | 真 SQLite + 真 store |
| legacy 升级迁移 | `tests/ai-provider-legacy-migration.test.ts`、`tests/ai-provider-migration.test.ts` | 真 SQLite + 临时迁移副本 |
| capability 作用域（profileId+modelId） | `tests/ai-provider-profile-scope.test.ts:83,125`、`tests/ai-reasoning-capabilities.test.ts:53-247` | 真 SQLite / 纯单元混合 |
| reasoning 注册表与档位收敛 | `tests/ai-reasoning-registry.test.ts:34-177`、`tests/ai-frozen-reasoning-source.test.ts:8-17` | 纯单元 |
| wire 协议修正 | `tests/pi-reasoning-wire.test.ts:94-344` | 纯单元（真实 SDK body） |
| 出站序列化 | `tests/ai-client-reasoning-outbound.test.ts:22-59` | 纯单元（fake fetch） |
| learning runtime 注入链（defaultProfileId 唯一来源） | `tests/ai-provider-runtime-integration.test.ts:355,384,402` | 真 SQLite + 注入 resolver |
| 训练池绑定契约 | `tests/ai-provider-training-pool-binding.test.ts` | 真 SQLite + 临时 env |
| 凭据 API/删除/DPAPI 失败路径 | `tests/credentials-api.test.ts`、`tests/credentials-vault-v2.test.ts` | 真文件 + fake protector |
| 凭据→learning 全链路真实 AI | 无 | **live 未验证（缺独立凭据）** |

## 4. 保留测试清单（供最终执行）

**保留（书见域 + 共享能力）**：`book-import-text`、`book-import-epub`、`book-import-api`、`books-api`、`evidence-api`、`evidence-verification`、`learning-evidence-verifier`、`daily-practice-api`、`review-learning-api`、`daily-inspiration-api`、`monthly-report-api`、`mastery`、`phase-b-integration`、`training-pool-api`、`training-pool-acceptance`、`training-pool-backfill`、`training-unit-extractor`、`question-quality`、`scenario-question-generator`、`schema-readiness`、`schema-template`、`backend-schema`、`backend-db`、`error-handler-p2010`、`request-json`、`ai-provider-profiles`、`ai-provider-catalog`、`ai-provider-profile-scope`、`ai-provider-migration`、`ai-provider-legacy-migration`、`ai-provider-legacy-integration`、`ai-provider-delete-learning-race`、`ai-provider-runtime-integration`、`ai-provider-training-pool-binding`、`ai-reasoning-capabilities`、`ai-reasoning-registry`、`ai-frozen-reasoning-source`、`ai-retired-model-runtime`、`provider-model-declarations`、`pi-reasoning-wire`、`ai-client-reasoning-outbound`、`credentials-api`、`credentials-vault-v2`、`learning-ai-client`、`ai-client`、**`ai-chat-stream`、`ai-responses-stream`（实测通用 client，非聊天产品专属，按 `docs/van-62-boundary-review.md:41` 保留）**、`books-live`（skip）、`shujian-core-regression`（新增）；`ui-regression.mjs`。

**纯聊天实现将删、其专属测试随之删**：`ai-assistant-api`、`ai-assistant-pi`、`ai-assistant-pi-total-timeout`、`ai-assistant-stream`、`ai-assistant-total-timeout`、`ai-error-envelope`、`ai-failed-retry-same-conversation`、`ai-conversation-runtime`、`ai-tools`、`d-failure-terminals`、`pi-adapter-rejected-prompt`（依赖 runtime/index 聊天执行链）、`web-security`（web 工具）、`ai-attachments`；以及 `.mjs` 助手/设置系列（`ai-*-frontend`、`ai-context-statusline`、`ai-ring-*`、`ai-sidebar-sections`、`settings-*`、`key-leak-check`、`live-api-check` 需重审）。

**`pi-adapter` 为拆分项而非整删**（`docs/van-62-boundary-review.md:37`）：保留 `model-backend.ts`（Pi catalog 注册副作用 + 模型能力/序列化边界）与 `types.ts`/`reasoning-wire.ts`/`reasoning-knowledge-data.ts`（见 `:17-24`）；删 `runtime.ts`/`event-adapter.ts`/`tool-adapter.ts` 与 `index.ts` 失效 re-export。`tests/pi-adapter.test.ts` 的 `model-backend` describe（`:68`）随保留部分重写，`tool-adapter`/`event-adapter`/`runtime`（`:223/:330/:369`）随聊天链删除。

**混合测试中的共享契约需另拆保留**（当前文件同时依赖聊天实现与保留链）：
- `ai-provider-runtime-integration.test.ts`：`:355` Learning 与 `:402` Training Pool 段依赖 `learningRoutes`/注入 resolver，属保留契约；`:149/:254/:331` 段依赖 `aiAssistantRoutes`/`ai-assistant/service`，随聊天删除。
- `pi-reasoning-chain.test.ts`：reasoning 冻结快照/能力准入段（`:194-769`）属保留链；`:194` 起同时 import `aiAssistantRoutes`，需拆。
- `ai-reasoning-capabilities.test.ts`/`ai-provider-profile-scope.test.ts`：`:53-247`/`:83-125` 依赖 `conversation-runtime` + `attachments.modelSupportsImageInput`，随聊天实现删除；注册表/档位纯函数段保留（`boundary-review:38`）。
- `pi-reasoning-wire.test.ts`：保留 wire 映射与 `ai/client` 实际序列化，去掉 `runWorkbenchPiAssistant` harness（`:12`，`boundary-review:36`）。
- `provider-model-declarations.test.ts`：删附件字节校验组，其余 provider 解析/缓存保留（`boundary-review:39`）。
- `ai-provider-migration.test.ts`：删除要求聊天 models 存在的断言，补最终 schema 无无关 models 验收（`boundary-review:40`）。
- `ai-provider-profiles.test.ts`、`ai-provider-legacy-*.test.ts`、`ai-connection-test.test.ts`、`credentials-*`：不依赖聊天实现，整体保留。

## 5. 新增补充回归真实结果

命令：`npx vitest run tests/shujian-core-regression.test.ts --no-file-parallelism --maxWorkers=1`
结果：**Test Files 1 passed (1)；Tests 10 passed (10)；EXIT=0；修订后连跑两次均绿**（最终两次 Duration 7.68s → 5.78s；
日志：`.local-state/van-62/core-regression/{new-suite,new-suite-run2,new-suite-final,new-suite-final2,new-suite-isolation,new-suite-isolation2,new-suite-isolation3}.log`）
交叉验证：与 `evidence-api`、`book-import-api` 同进程连跑 **3 files / 21 tests passed，EXIT=0**，日志无 unhandled/ECONNREFUSED（`combined-check3.log`）。

收尾修订（仅新文件）：
- **早期隔离 claim 无效并已修复（reviewer 发现）**：初版把 env 覆盖写在模块顶层，但静态 `import { BookImportService } from '.../book-import/service.js'` / `createImportStorage` 会在顶层赋值前先求值 `config.ts`（含其 `dotenv`），config 常量被冻结为 `.env`/默认值 —— 即「env 先于 backend 模块」的顺序声明不成立。现改为：模块顶层只保留 env 赋值与纯 node 依赖（`fs`/`os`/`path`/`crypto`/`@prisma/client`/`vitest`/`yazl`/`schema-template`），**零 backend 静态 import**；`app.js`、`config.js`、`db/prisma.js`、`book-import/{service,storage}.js`、`db/{schema-readiness,database-url}.js` 全部在 env 就位后的 `beforeAll` 内动态 import，`NoPeriodicRecoveryImportService` 子类也在动态 import 之后构造。
- **隔离门禁断言（fail-fast，非声明）**：`beforeAll` 内断言 `config.databaseUrl === file:<envRoot>/env.sqlite`、`config.credentialFilePath === resolve(envRoot/ai-config.json)`、`config.importStorageDir === resolve(envRoot/imports)`、`config.logLevel === 'warn'`；再把已迁移模板复制到 `envDatabase` 后取 `globalPrisma`，用 `getDatabaseFilePath`（PRAGMA database_list）+ `sqlitePathsEqual` 断言其实际打开的就是 envRoot 库。
- **门禁判别力实测**（同一 `tsx` 探针，两次只差 env）：不覆盖 env 时 `config` = `{db:"file:./workbench.sqlite", cred:"D:\\Vanta-pro\\dsh-shujian\\.local-state\\ai-config.json", log:"info"}`（即缺陷会静默跑在非隔离路径）；覆盖后 = `{db:"file:/tmp/gate-probe/g.sqlite", cred:"…Temp\\gate-probe\\ai.json", imp:"…Temp\\gate-probe\\imports", log:"warn"}`。探针产物已清理，未改 `backend/config.ts`。
- **P2 断言补强**：灵感 practice 现断言 `evidence.id/hash` 与本条 `inspiration.evidence.id/hash` **完全相等**（不再只证明落在 seed 两候选中）—— 与 `backend/src/modules/learning/service.ts:375-384` 的 `currentInspirationEvidence` 合同一致（绑定本灵感自身证据，不二次选取），业务无需改动；Notes/Quotes 增加 payload 主体全文断言（note `content:'旧笔记内容'`、quote `text:'旧金句'`）。
- 导入周期恢复：`bookImportRoutes` 注册时 `service.startPeriodicRecovery()` 会启动 interval + 立即 recover，且不随 `app.close` 停止（测试 tmp DB 删除后仍会发起查询）。fixture 注入 `NoPeriodicRecoveryImportService`（`extends BookImportService`，仅覆写 `startPeriodicRecovery()` 为 noop），真实 storage/`createTask`/`processTask` 全链路不变；未改业务源码。
- `afterAll`：断开 `globalPrisma`、恢复 5 个 env 原值、清理 `envRoot`（实测运行后 `/tmp/shujian-core-env-*` 无残留）；移除未使用的 `execFileSync`；env 覆盖收敛为 `DATABASE_URL`/`CREDENTIAL_FILE_PATH`/`IMPORT_STORAGE_DIR`/`CORS_ORIGIN`（独立 4274）/`LOG_LEVEL`。

首轮曾 1 例失败（我的 fixture 假设证据排序与 seed 顺序一致），已改为按题目实际绑定证据断言；未改动任何业务规则或既有测试。
新文件仅使用临时 SQLite / 临时凭据文件 / 临时导入目录：`.local-state/ai-config.json` 仍不存在，仓库 `data/imports` 无本次写入，`prisma/workbench.sqlite` mtime 未变。
注：收尾期间恰逢天气批次跨文件施工的编译窗口（删除 `ai-assistant/tools/weather.ts` 与更新 `registry.ts`/`app.ts`/`config.ts` 等引用之间），该次运行失败为窗口所致而非本文件缺陷；窗口闭合后 app.js 可正常加载，未由本文件触发任何源码回滚。

未覆盖/仍未验证：真实 AI 出题与评分（无独立凭据）、公网书源 live、GUI 端到端文件上传（浏览器 runtime 限制，导入链路由后端集成与 UI 假后端回归共同证明）。
