# VAN-62 批次2（water 运行时/测试剥离）执行记录

- 仓库：`D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`，接手基线 HEAD `0d4ec420760dadbebc9de88961be960ed9df03b2`。
- 本批范围：完整完成喝水（water）runtime/test 剥离；不动 Prisma 当前 model（统一放后续模型批次）；绝不改历史 migration；不动前端；不提交 git。
- 原始日志目录：`.local-state/van-62/b2-water/`（不入库）。本文件记录目标、保留原因、文件清单、真实命令与退出码/计数、残留分类与后续动作。

## 1. 目标与边界

| 项 | 本批处理 |
|---|---|
| water 后端运行时（routes/service/schema/schedule） | 删除（暂存，接手时已由前序执行删除） |
| `app.ts` 的 water import/register | 删除（未暂存，本批接管并保留） |
| water 专属测试 3 个 | 删除（暂存，接手时已由前序执行删除） |
| `tests/backend-db.test.ts` 旧库升级用例 | 本批重写（水领域锚点 → 书见核心域锚点） |
| water 路由注销证明 | 本批新增（原 water 16 个注册点全部 404） |
| `prisma/schema.prisma` 的 4 个 `Water*` model | 本批不动，留给后续模型批次 |
| 历史 migration（含 `20260805000000_add_water_reminders`） | 一律不改（含其中重建 water 表的语句） |
| 前端 `frontend/index.html` | 不动（water CSS/JS 残留属批次1 前端范围） |

## 2. 文件清单（本批实际落盘）

接手状态（未重置、未 restore/checkout、未清理）：

- 暂存删除：`backend/src/modules/water/{routes,schedule,schema,service}.ts`、`tests/{visual-water-acceptance.mjs,water-api.test.ts,water-schedule.test.ts}`（7 文件，-1544 行）。
- 未暂存修改：`backend/src/app.ts`（去 water import + 去 `waterRoutes` 注册，-2 行）。

本批改动：

- `tests/backend-db.test.ts`（唯一本批实质改写的文件）：重写升级契约用例 + 新增注销证明用例 + 可靠清理。
- 该文件统一 LF（见 §6 审核修）。

## 3. 保留 migration/model 的原因

1. **历史 migration 不可变**：Prisma 迁移链以已应用记录为契约，改动已发布迁移会让既有库的 `_prisma_migrations` 校验失败。水领域迁移 `20260805000000_add_water_reminders` 及后续在 `20260820094223` 中重建 `water_*` 表的语句，均为历史事实，保持原样。
2. **本批不动 schema.prisma model**：删除 4 个 `Water*` model 必须与"真实收口迁移（DROP 4 张 water 表）"同批，否则 schema 与迁移立即 drift。按既定批次划分，该动作归后续模型批次。
3. **收口与 tasks 耦合（必须同批）**：`backend/src/modules/tasks/service.ts` 的 `probeIdentityUsers` 仍在 `_count` 中读取 `waterRecords`（第 20、34 行）。真实 DROP water 表后，`/users/identity-probe` 会因缺表抛 P2021 并被 error-handler 归一为 503。该路由是前端 `awaitIdentityReady()` 的前置（`frontend/index.html:1360`），因此**收口迁移必须与 tasks/service.ts 的该字段收口同一批**，否则书见身份层当场不可用。此为本批如实上报的耦合点，不是本批施工内容。

## 4. 历史迁移链的两处既有缺陷（非本次新增，独立记录）

以下缺陷早于本批存在，本批**不修历史迁移、不迁移源旧数据**，仅以只读探针如实记录。探针脚本在 `.local-state/van-62/b2-water/tools/`，日志在同目录。

| 缺陷 | 位置 | 触发条件 | 后果 | 证据 |
|---|---|---|---|---|
| A：重建 `books` 丢弃 `metadata` | `20260823155846_add_training_pool` 的 `new_books` INSERT SELECT 未包含 `metadata` 列 | 旧库若在 `20260804000000`（引入 `metadata`）之后、`20260823155846` 之前写入过 `books.metadata` | 升级后该值被静默重置为 `'{}'` | `defect-probe.log` A 段（`{"source":"probe"...}` → `{}`）、`full-upgrade-probe.log` |
| B：重建 `knowledge_points` 未回填 `book_id` | `20260820094223_phase_b_training_unit_architecture` 的 `new_knowledge_points` 新增 `book_id NOT NULL` 但 INSERT SELECT 未提供 | 旧库若已有 `knowledge_points` 行 | 升级直接失败：`P3018` / `NOT NULL constraint failed: new_knowledge_points.book_id` | `defect-probe.log` B 段 |

影响范围与未验证区间：

- 缺陷 A 影响 **`>= 20260804000000` 且 `< 20260823155846`** 的旧库（即曾在该窗口写入书级 metadata 的库）。
- 缺陷 B 影响**任何在 `20260820094223` 之前已有 `knowledge_points` 行的旧库**（该迁移会直接失败，无法升级）。
- 因此本批的升级契约锚点**刻意取在两处缺陷之后**（`20260824101000`），只覆盖该锚点之后可达的升级路径；锚点之前的路径存在上述既有缺陷，未验证，且不在本批授权范围内修复。详见 §5。
- 早期锚点（`20260804000000`）路径的实际升级保真范围已由 `full-upgrade-probe.log` 实测：`users/profile/preferences`、`books/editions/sources/chapters/evidence`、`sessions/questions/attempts/grading/answer_records`、`learning_days/paths`、`legacy_*`、`monthly_reports`、`daily_inspirations`、`book_imports` 逐行逐列一致；例外即缺陷 A 的 `books.metadata`。

## 5. 旧库升级契约（`tests/backend-db.test.ts` 重写）

锚点：`20260824101000_align_training_active_unique_scope` —— 真实旧前缀（该点已应用 20 个迁移），其后仍有 8 个迁移待部署（全仓共 28 个迁移目录；其中 `20260824120000_add_book_display_fields` 与 AI 共享 profile 迁移是主要验证对象）。

契约内容（不弱化、不排除既有字段）：

1. **真实书见关系种子**：`users` + `learning_profiles` + `learning_preferences`、`books`（非空 `metadata`）+ `book_editions`/`book_sources`/`book_chapters`/`book_evidence_chunks`、真实 `knowledge_points`、`learning_sessions`/`learning_questions`/`objective_answer_attempts`/`learning_grading_records`/`learning_answer_records`、`review_items`、`knowledge_mastery`、`learning_days`/`learning_paths`、`book_training_pools`/`pool_questions`、`legacy_books`/`legacy_reading_notes`/`legacy_quotes`、`monthly_reports`、`daily_inspiration_days`/`daily_inspirations`、`book_imports`。
   - `books` 用 raw INSERT：当前 Prisma Client 会带出锚点之后才新增的 `category_id`/`display_title` 列（`anchor-0824-probe.log` 实测报错），这是"按旧表结构写入"的必需手段。
   - 每张受检表断言恰有 1 行：空表上的"保真"是假通过。
2. **before 全列快照**：`SELECT * FROM "<table>" ORDER BY 1` 覆盖 27 张表（`ORDER BY 1` 对无 `id` 列的 `learning_profiles`/`learning_preferences` 同样有效），BigInt 统一转字符串后比对。
3. **升级后逐表逐列保真**：按 before 的列集合投影 after 行后 `toEqual`，**不排除任何既有列**（含 `books.metadata`、`knowledge_points.book_id`）。
4. **后续迁移确实生效**：`books.category_id` 默认 `other`、`display_title` 为 `null`、`metadata` 原值保留；AI 共享 `ai_provider_{profiles,models,state}` 三表建立；该迁移自带的幂等 `device` 状态行就位且可正常写入。
5. **关系未变**：书-版本-来源-章节-Evidence-知识点-问答-作答-复习-掌握-训练池-笔记 逐条复读（含 `learning_question.knowledgePointId`、`knowledgeMastery.knowledgePointId`、`reviewItem.originalQuestionId`、池-题关系、`bookImport.bookId`）。
6. **锚点状态证明**：升级前 `books` 无 `category_id`/`display_title`、`ai_provider_*` 表不存在（仅 `book_training_pools` 存在）。

## 6. 注销证明（同文件新增用例）

`keeps the removed water API unreachable while booksee routes stay live`：

- 用真实 `buildApp` + 真实迁移库，对**原 water 全部 16 个路由注册点**逐一 `inject` 断言 404（`/water/settings`、`/water/today{,/materialize,/pause,/resume}`、`/water/records{,/:id}`、`/water/reminders/:id/{complete,snooze,skip}`、`/water/day-overrides{,/:date}`、`/water/monthly-report`）。
- 同时证明书见保留面存活：`/health` 200 且 `database.schema.status === 'ok'`、`/users/identity-probe` 200 且返回 `localUsers`、`/books/:id/evidence` 200。
- 隔离：`CredentialStore` 与 `WeatherStore` 注入临时路径（`db.root` 下），`importStorageDir` 注入临时目录，不读 `%APPDATA%` 凭据。

## 7. 审核修（独立 review 反馈闭环）

1. **周期恢复定时器清理（真实缺陷，仅改测试 fixture）**：`bookImportRoutes` 无条件调用 `service.startPeriodicRecovery()`（`routes.ts:15`），后者注册 30s `setInterval` 并**立即发起 fire-and-forget 的恢复查询**（`service.ts:133-139`），`app.close()` 不会停止它。本用例不测导入 worker，故注入真实 `BookImportService`（临时 storage）并 `vi.spyOn(importService, 'startPeriodicRecovery').mockImplementation(() => undefined)`，再经 `buildApp.importService` 注入。未改共享业务 source 的恢复机制。
   - 修复有效性由探针证明（`timer-fix-probe.log`，观察 `recoverStaleTasks` 实际使用的 `bookImport.updateMany`/`findMany`）：不 mock 时窗口内 2 次恢复查询，mock 后 0 次。
2. **越界用例移除**：曾按 Main 一次口头指示追加"临时库内 DROP water 表"的模拟收口用例，经澄清该动作属后续数据库批次后**已完全删除**（当前文件中无该用例、无 `waterSettings` 调用）。
3. **换行统一**：本编辑文件统一 LF（`git diff --check` 由 386 处 trailing whitespace 告警降至干净）。未改其他 baseline 文件。
4. **注释简化**：去除过程性解说，保留"旧 schema 为何需 raw insert"、"Windows 锁需先 disconnect 再删目录"、"比较旧列集合"等不可从代码显式看出的约束；历史缺陷与迁移范围收敛到本文件。
5. **post 表断言收敛**：升级后只检测共享 `ai_provider_{profiles,models,state}`，不再要求 `ai_message_attachments` 存在（该表属后续将删范围）。

## 8. 命令、退出码与计数（原始日志名）

| 日志 | 命令 | 退出码 | 计数 |
|---|---|---|---|
| `00-baseline-typecheck.log` | `npm run typecheck` | 0 | 接手时基线 |
| `01-baseline-testdb.log` | `npm run test:db` | 0 | 接手时基线 |
| `02-typecheck.log` | `npm run typecheck` | 0 | 重写后 |
| **`03-testdb.log`** | `npm run test:db` | **1** | **首次失败：5 passed / 1 failed** |
| `04-testdb.log` | `npm run test:db` | 0 | 修复后 6 passed |
| `05-build.log` | `npm run build` | 0 | — |
| `06-mutation-control.log` | 变异对照（见 §9） | 1（预期失败） | 5 passed / 1 failed |
| `07-typecheck.log` | `npm run typecheck` | 0 | 追加用例后 |
| `08-unit-request-json-books-evidence.log` | `npx vitest run tests/request-json.test.ts tests/books-api.test.ts tests/evidence-api.test.ts` | 0 | 3 files / 9 tests passed |
| `09-typecheck-final.log` | `npm run typecheck` | 0 | 审核修后 |
| `10-build-final.log` | `npm run build` | 0 | 审核修后 |
| `11-testdb-final.log` | `npm run test:db` | 0 | 6 passed（28.00s） |
| `12-unit-final.log` | `npx vitest run tests/{request-json,books-api,evidence-api,books-live}.test.ts` | 0 | 3 passed / 1 skipped（books-live 需 live 凭据）；9 passed / 3 skipped |
| `13-unit-app-boot.log` | `npx vitest run tests/{schema-readiness,daily-practice-api}.test.ts` | 0 | 2 files / 21 tests passed |
| `14-unit-learning.log` | `npx vitest run tests/{evidence-verification,daily-inspiration-api,review-learning-api,mastery}.test.ts` | 0 | 4 files / 30 tests passed |
| `15-residual-search.log` | water 残留搜索（见 §10） | — | 见 §10 |
| `16-typecheck-timerfix.log` | `npm run typecheck` | 0 | 定时器修复后 |
| `17-testdb-timerfix.log` | `npm run test:db` | 0 | **最终绿：6 passed（26.39s）** |
| `18-build-timerfix.log` | `npm run build` | 0 | 定时器修复后 |
| `19-unit-timerfix.log` | `npx vitest run tests/{request-json,books-api,evidence-api,schema-readiness}.test.ts` | 0 | 4 files / 24 tests passed |
| `21-unit-scope-final.log` | `npx vitest run tests/{daily-practice-api,books-api,evidence-api,request-json}.test.ts` | 0 | 4 files / 15 tests passed |

最终绿以 `17-testdb-timerfix.log` 为准（6 passed / exit 0）；`11-testdb-final.log` 为审核修前一次同样 6 passed 的记录。

### 首次失败与修复（如实记录）

`03-testdb.log`（exit 1，5 passed / 1 failed）：升级用例在 `after.aiProviderState.create()` 处报 `Unique constraint failed on the fields: (id)`。根因是**用例自身的断言错误**：`20260910000000_add_ai_provider_profiles` 迁移末尾自带幂等 `device` 状态行（`INSERT ... WHERE NOT EXISTS`），因此该行在升级后已存在，不能再次 `create`。改为先断言 `defaultProfileId` 初始为 `null`，再 `update` 写入并复读（`04-testdb.log` 起全绿）。这不是产品缺陷。

## 9. 变异对照（证明断言真的会咬）

`06-mutation-control.log`：临时把快照比对后追加一条错误期望（`books.metadata` 应为 `{"mutated":true}`），该用例立即失败（`AssertionError: expected '{"source":"anchor","tags":["旧标签"]}' to be '{"mutated":true}'`）。证明快照断言不是空转。该临时文件已删除（`tests/` 下无残留）。

## 10. 残留分类与后续动作

搜索命令与结果见 `15-residual-search.log`（排除 `node_modules`/`dist`/`.local-state`/`frontend/index.html`/`prisma/migrations/**`/`docs/**`/`manifest-*`/`*.md`）。

| 残留 | 位置 | 分类 | 后续动作 |
|---|---|---|---|
| 4 个 `Water*` model + `User` 上 4 条关系 | `prisma/schema.prisma:34-37,728-809` | 本批有意保留 | 模型批次：与真实收口迁移同批删除 |
| `probeIdentityUsers` 的 `_count.waterRecords` | `backend/src/modules/tasks/service.ts:20,34` | **必须与收口迁移同批** | 见 §3 第 3 条；否则 `/users/identity-probe` 503 |
| 水领域历史 migration（含重建 water 表语句） | `prisma/migrations/20260805000000_*`、`20260820094223_*` | 历史不可变 | 不处理 |
| `frontend/index.html` water CSS/JS | 含 "water" 的 96 行中，95 行为纯 CSS（`.water-*` 样式块，位于 `<style>` 段）；**JS/HTML 级仅 1 处**：第 1543 行 `PAGES` 映射里的 `water:'喝水提醒'`（死映射——`renderPage()` 恒渲染 `vBooks()`，`go()` 实际只进 books） | 批次1 前端范围 | 前端批次处理；本批不动前端 |
| `tests/ui-regression.mjs:159` 的 `water` 页面可达性断言 | 同上 | 批次1 前端范围 | 该断言已按"入口不可达"方向编写，无需本批改动 |
| `tests/request-json.test.ts:6` 注释提及 Task/Water | 注释文本 | 无害 | 可选清理 |
| 陈旧编译产物 `dist/backend/src/modules/water/*.js` | `dist/`（**gitignored、不入库**） | 低风险 | `tsc` 不清理已删源的旧产物；`dist/backend/src/app.js` 对 water 引用为 0，故不可达。可在任一次干净构建（先清 `dist/`）中消除 |

未纳入本批（明确越界，已移除）：临时库内模拟收口迁移的用例。

## 11. 本批未验证 / 限制（如实声明）

- **锚点之前的升级路径未验证**，且存在 §4 的两处既有缺陷（其中缺陷 B 会让该类旧库直接升级失败）。本批不修历史迁移、不迁移源旧数据。
- `tests/books-live.test.ts` 3 个用例跳过（需 live 凭据；不读源凭据）。
- 未运行完整 `npm run test:unit`（约 22 分钟，按批次要求不重复）；本批按真实影响选取 learning/books/evidence/request-json/schema-readiness/daily-practice 等套件。
- 未做浏览器 GUI 验证（本批不改前端）。
- 未提交 git（按授权由 Main 审核后提交）。
