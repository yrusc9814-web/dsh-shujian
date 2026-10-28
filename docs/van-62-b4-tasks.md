# VAN-62 批次 4：任务剥离（b4-tasks）

状态：施工完成，本地验证全绿，未提交（等 Main 审核与 checkpoint）。

## 基准与范围

- 基准 HEAD：`c1a4654`（天气剥离 checkpoint）；施工时 HEAD 已前进到 `fac38b2`（Main 的 weather 报告 diffcheck 证据行，仅文档），tasks 剥离按 c1a4654 有效继续。
- 方案依据：`docs/van-62-boundary-review.md`（正式审核 PASS：tasks 整域除 `/users/identity-probe` 应删除）+ Main 授权口径。
- 未触碰：原项目 `D:/Vanta-pro/工作台`、BASELINE、manifests、Prisma model/migration、frontend、`tests/backend-db.test.ts`、其他 docs。

## 源码改动（backend/src）

新增 2 文件（最小 users 模块）：
- `modules/users/service.ts` — `probeIdentityUsers`（只读；不创建/修改/删除 User）。响应 shape 与原 tasks 版逐字一致：`{ localUsers: [{ externalKey, displayName, createdAt, hasUserData, counts }], split }`。
  - `hasUserData` 只统计**书见保留数据** 20 类：books、learningSessions、answerAttempts、gradingRecords、reviewItems、answerRecords、masteryRecords、learningDays、learningPaths、inspirationDays、inspirations、monthlyReports、legacyBooks、legacyNotes、legacyQuotes、bookImports、bookTrainingPools、trainingRuns、poolGradingRecords、poolAnswerRecords。
  - 已删除产品域兼容键 `tasks`/`dailyReviews`/`weekReviews`/`waterRecords` 固定返回 0，保持 counts 对象形状，**不参与** hasUserData 判定，也不查询已删域模型（Prisma 收口批次删模型后本实现无需改动）。
  - 刻意不计 learningProfile/learningPreferences：`practiceUser`/`upsertLearningConfig` 在任意读写时自动建行，计入会让「空历史」假阳性。也不计 aiProjects/aiConversations/aiSoul（Assistant 产品域，且 GET /ai/soul 即 upsert 建行）。
- `modules/users/routes.ts` — `GET /users/identity-probe` → 200（前端身份层 `probeIdentitySplit`/`ensureLocalIdentity` 依赖路径与 shape，均保持）。

修改 2 文件：
- `app.ts`：`taskRoutes` import/注册替换为 `userRoutes`（`./modules/users/routes.js`）。
- `plugins/error-handler.ts`：仅删除失效的 `tasks/service.ts legacy-import` raw SQL 注释句；不新增任何注释（raw SQL 数量枚举整句移除，P2010 不映射的行为与其余注释不变）。该文件原为 CRLF，本次统一为 LF（仅换行符，无内容改动）。

删除 3 文件：`modules/tasks/{routes,service,schema}.ts`（整目录消失）。

## 测试改动（tests）

删除 3 文件（删除前逐一确认无剩余引用）：
- `tasks-api.test.ts`、`tasks-legacy-import.test.ts`（tasks 后端域测试）
- `legacy-test-fixture.ts`（唯一引用方为 tasks-legacy-import；已 grep 全仓确认）

修改 1 文件：
- `error-handler-p2010.test.ts`：case C 的 P2021 锚点由 `POST /tasks/legacy-import` 迁到**真实保留**书见端点 `POST /learning/legacy-reading/import`（空库上 `practiceUser → user.upsert` 先抛 P2021，走同一共享 error-handler → 503 DB_NEEDS_MIGRATION，契约不变）；同步头部注释；顺带删除已不存在的 `WEATHER_CONFIG_FILE_PATH` 残留描述。

新增 1 文件：
- `users-identity-probe.test.ts`（4 用例，schema-template 副本 + 生产组合 buildApp 注入）：
  1. 空历史：`{ localUsers: [], split: false }`，探测零写入（user.count=0）。
  2. **profile-only 持久负例**：仅有 practiceUser 自动生成的 profile/preferences 行 → `hasUserData=false`，兼容键恒 0（不依赖 Task/DailyReview/WeekReview 模型，Prisma 收口删模型后仍成立）。
  3. 单用户书见数据：legacy 阅读（books/notes/quotes）+ Book + BookImport + LearningDay 计数命中，`hasUserData=true`，兼容键恒 0。
  4. 多用户 `split=true`，`archived:user:*` 前缀不计入（不合并/迁移 User）。
- 隔离：env（DATABASE_URL/CREDENTIAL_FILE_PATH/IMPORT_STORAGE_DIR/CORS_ORIGIN/LOG_LEVEL）在任何 backend 动态 import 之前钉住 tmpdir，afterAll 恢复原值 + 断开 globalPrisma + 删 envRoot（对齐已审核的 core regression 模式）；BookImportService 用真实实例 + `startPeriodicRecovery` spy noop（无定时器轮询临时库）。

## 验证（全部 exit 0；命令退出码另存 exit-summary.json）

| 命令 | 结果 |
|---|---|
| `npx tsc --noEmit` | exit 0 |
| `npx tsc`（build） | exit 0 |
| `git diff --check` | exit 0（LF 统一后无 whitespace 报错） |
| identity + shared-error 最终单轮：`users-identity-probe` + `error-handler-p2010` + `schema-readiness` | 3 files / 27 passed |
| books/evidence/backend-db：`books-api` + `evidence-api` + `book-import-api` + `backend-db` | 4 files / 20 passed |

日志（均在 `.local-state/van-62/b4-tasks/` 下）：
- `typecheck.log`、`build.log`、`diffcheck.txt` — 三条基础验证
- `identity.log` — 修正前首轮 identity（1 file / 4 passed）
- `shared-error.log` — 修正前首轮 shared error（2 files / 23 passed）
- `final-identity-shared-error.log` — **修正后最终单轮**（3 files / 27 passed）
- `books-evidence-backenddb.log` — 4 files / 20 passed
- `exit-summary.json` — 各命令真实 exit code 与 counts 汇总

## 兼容与边界说明

- 前端零改动：`frontend/index.html` 只读 `localUsers[].externalKey/hasUserData`，`split` 自行按 `users.length>1` 重算，不读 counts/displayName/createdAt；路径与 200 语义保持。
- 唯一有意行为变化：库内仅存在「只有已删除域数据（task/water/日周复盘）」的历史用户时，旧逻辑 `hasUserData=true` 自动沿用，新逻辑判为 `IDENTITY_EMPTY_HISTORY` 阻塞（前端原样生效，不改）。这是正式边界决策的意图，属用户可见变化。
- `.mjs` UI 测试对 `/users/identity-probe` 均为本地 stub，不受实现变化影响；`scripts/acceptance-env.mjs` 仅注释提及该端点。
- `manifest-include.txt` 的 tasks 文件哈希属 baseline 记录，禁改，留最终残留审计批次。
- 完整 unit suite 留最终统一执行（本批只跑上述匹配 scope）。
- 未提交（等 Main 审核后 checkpoint）。
