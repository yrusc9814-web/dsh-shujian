# VAN-62 最终完整回归验收报告（final regression）

> 历史回归快照：本报告记录 `f3cbbe2` 上的结果，不能作为最终 HEAD 的 Done Gate。后续 `d08679d` 修复了 5 个测试文件的旧 Origin；这 5 个文件共 88 个用例通过，其中此前失败的是 45 个，并非 88 个。最终 CSS 收口、checkpoint 计数口径与物理独立性更正见 `van-62-closure.md`；最终 HEAD 上重新执行的 Gate 以 `.local-state/van-62/closure/final-gate/` 的日志、退出码和 HEAD 记录为准。原 :3000/:4174 未被本任务关闭；本报告中的“验收后已停、端口已释放”仅指本仓库自起的 :3310/:4274 进程。

- 仓库：`D:/Vanta-pro/dsh-shujian`
- branch：`van-62/isolate-shujian`；HEAD：`f3cbbe24a070264c5feab9321f1a174d4f660162`
- 执行前 status：clean（仅未跟踪 `docs/van-62-b10-audit.md`，留给 Main）；执行后一致，未提交任何内容
- 全部日志：`.local-state/van-62/final/`（每个命令一个 `.log` + `.exit`，exit 为真实退出码）
- 环境默认配置（batch7 已落盘）：backend 3310、frontend 4274、`DATABASE_URL=file:./shujian.sqlite`、`CREDENTIAL_FILE_PATH`/`IMPORT_STORAGE_DIR` 指向 `.local-state`、`scripts/serve-frontend.mjs`

---

## 命令逐项结果

| # | 命令 | exit | 关键结果 | 日志 |
|---|------|------|----------|------|
| 1 | `npm ci` | 0 | 安装成功（npm 提示有 audit 事项，与验收无关） | `01-npm-ci.log/.exit` |
| 2a | `npx prisma validate` | 0 | schema valid | `02-prisma-validate.log/.exit` |
| 2b | `npx prisma generate` | 0 | client 生成成功 | `02-prisma-generate.log/.exit` |
| 3 | `npx prisma migrate deploy`（新空库） | 0 | **29 条 migration 全部应用**（`Applying migration` 计 29；`_prisma_migrations` 记录 29 条，首 `20260729000000_init_learning_foundation`，末 `20261009000000_isolate_shujian`）；34 张表；12 张已删域表（water/tasks/reviews/ai chat 5 张）**均不存在** | `03-migrate-deploy.log/.exit` |
| 4a | `npm run typecheck` | 0 | tsc --noEmit 无错误 | `04-typecheck.log/.exit` |
| 4b | `npm run build`（先删 dist 全新重建） | 0 | 全新 dist 中「源码无对应 .ts 的 JS 残留」= **0**（`modules/tasks`、`modules/water` 均不存在） | `04-build.log/.exit` |
| 5 | `npm run test:unit`（全量，实跑 570.21s） | **1** | **Test Files 5 failed / 51 passed / 1 skipped (57)；Tests 45 failed / 570 passed / 10 skipped (625)**。失败根因见下节，全部 88 个失败用例属同一环境依赖缺陷 | `05-test-unit.log/.exit`、清洗版 `05-test-unit-clean.log` |
| 6 | `npm run test:db` | 0 | 1 file / 6 tests 全过 | `06-test-db.log/.exit` |
| 7 | `npm run test:ui` | 0 | nav/zones/shelf/import/settings/removed 域检查全过；responsive 11 档截图；`consoleErrors=[]`、`pageErrors=[]`、`requestFailures=[]` | `07-test-ui.log/.exit` |
| 8 | 独立双进程启动 | 0 | backend `node dist/backend/src/server.js` PORT=3310、DATABASE_URL=最终库、凭据/导入目录指向 `.local-state/van-62/final/runtime/`；frontend `node scripts/serve-frontend.mjs` PORT=4274。`GET /health`、`GET /ready` 200，`database.file` 指向本仓库最终库、`pendingMigrations:[]`；frontend 200 且注入 `window.PRACTICE_API_BASE="http://127.0.0.1:3310"` + `__ACCEPTANCE_ENV__`。PID 25452（backend）/1192（frontend）为本验收启动，验收后已停，端口已释放 | `08-backend.log`、`08-frontend.log`、`08-pids.txt`、`08-health-verify.json/.py` |
| 9 | 真实导入链路（HTTP → 自启 backend） | 0 | TXT（2 章中文正文）与自制 EPUB（mimetype/container/OPF/spine 2 xhtml/PNG cover）均：`POST /books/import` → **202** → 轮询 `GET /books/imports/:id` → **completed**，chapterCount=2、evidenceCount=2；`GET /books/:id/evidence` 200 有 items（各 2 条）；`GET /evidence/:id` 200 含 content/book/chapter/locator（TXT locator `text:chapter:2`、EPUB locator `epub:spine:1:OEBPS/ch1.xhtml`）；`GET /learning/practice-books` 200 含两书；EPUB cover 200、`image/png`、PNG magic ✓ | `09-import-pipeline.log/.exit`、`09-import-results.json`、`09b-evidence-practice.log/.exit`、`09-evidence-practice.json`、fixtures 在 `final/fixtures/` |
| 10 | `npm run check:acceptance-readiness -- --db-only`（DATABASE_URL=最终库） | 0 | 结论 **READY**：migrate status 29 migrations up to date；schema-readiness helper ok；目标库与运行时实际库一致 | `10-readiness-dbonly.log/.exit` |
| 11 | `node tests/key-leak-check.mjs` | 0 | **RESULT: no key leakage found**（本次实跑，非引用）；batch7 同脚本 `-final` 日志结论一致 | `11-key-leak-check.log/.exit`；引用 `.local-state/van-62/b7-config/key-leak-final.log/.exit` |
| 12 | `git -c core.whitespace=cr-at-eol diff --check` | 0 | 无输出（无 whitespace 问题） | `12-git-diff-check.log/.exit` |
| 13 | 32 保护文件 SHA-256 对照 `continuation/protected-start.json` | 0 | **missing: NONE；mismatched: NONE — all 32 SHA match** | `13-protected-sha.log/.exit`、脚本 `13-protected-sha.py` |

---

## 唯一失败项：test:unit 45 failed —— 根因已实锤（环境依赖型测试缺陷，非业务回归）

**现象**：5 个测试文件共 45 个用例失败，全部同一模式：`expected 403 to be 200`（credentials/ai-profiles 的 Origin 校验拒绝）。

- 失败文件与分布：
  - `tests/credentials-api.test.ts`（16 failed / 28）
  - `tests/ai-provider-legacy-integration.test.ts`（15 / 15）
  - `tests/ai-provider-legacy-migration.test.ts`（8 / 9）
  - `tests/ai-connection-test.test.ts`（3 / 31）
  - `tests/ai-provider-delete-learning-race.test.ts`（3 / 5）

**根因**：这 5 个文件把请求 Origin 硬编码为旧工作台端口 `http://127.0.0.1:4174`（合计 15 处硬编码），但依赖 `backend/src/config.ts` 的 dotenv 加载读 `.env`，本仓库 `.env` 已按 batch7 收口为 `CORS_ORIGIN=http://127.0.0.1:4274`，`buildApp()` 默认 CORS allowlist 变成 4274 → 测试硬编码 4174 的请求被 `allowedOrigin` 正确 403。**backend 行为完全正确**（CORS 收口正是本批次改动目标），是测试对本地 `.env` 的隐式环境依赖缺陷。

**实锤验证**（非推断）：以 `CORS_ORIGIN=http://127.0.0.1:4174 npx vitest run <同5文件>` 复跑：
- `credentials-api.test.ts`：**28/28 全过**（`05a-credentials-api-with-4174.log/.exit`，exit 0）
- 其余 4 文件：**60/60 全过**（`05b-rest-with-4174.log/.exit`，exit 0）

即全部 88 个失败用例（45 failed 计数含部分 describe 级联）在该 env 下全绿，无一业务断言失败。

**历史对照**：batch7 之前 baseline 全量 unit（`b1/unit-f4c8298-final.log`）1007 passed 全绿（当时默认 CORS=4174 与测试硬编码一致）；batch7 收口 4274 后未见重新跑过这 5 个文件的全量记录（batch7 只有 4 文件 matched-suite）。

**定性建议（留给 Main）**：真实工程问题，属「测试未随端口收口更新」。修法二选一（未动代码）：(a) 测试文件用 `buildApp({ corsOrigins: [ORIGIN] })` 显式注入（与 `tests/credentials-api.test.ts` 内部「uses configured origins」用例自身做法一致）；(b) 在 vitest 配置中固定 `CORS_ORIGIN`。本次验收按约束不修绿，原样报告。

---

## 未验证项（如实记录，不伪报）

- **AI 生成类未验证：缺少独立 AI 凭据**（真实 AI 未配置）。`books-live` 3 skip、`TEST_AI_ENDPOINT` 相关 skip 属预期；导入链路中「训练池 AI 简介/题目生成」在无 AI 配置下走 failed 兜底路径（设计行为，有单测覆盖 mock 路径），本验收未在真实 AI 上验证。
- `npm run test:books:live` 未跑（需要 `LIVE_BOOK_PROVIDER_TESTS=1` 与外部 provider，超出本次范围）。

## 过程说明（透明记录）

- 步骤 3 首次 `DATABASE_URL="file:./.local-state/..."` 被 Prisma CLI 按 schema 目录（`prisma/`）解析，库落在了 `prisma/.local-state/...`；改用绝对 `file:D:/...` URL 后删除误落文件，从真空库重跑，29 条全部应用。该误落目录已清除，git 树保持 clean。
- 步骤 4 首次 `npm run build` 暴露 tsc 增量输出不清理的旧残留（24 个 JS 文件，源码侧已删：modules/tasks、modules/water、ai-assistant 已裁撤子模块；审计确认运行时不可达，本复核 dist 内无任何活代码 import 它们）。为满足「重建后 dist 无残留」，删除 dist 后全新重建，残留清零。**注意**：`tsc` build 不含 clean 步骤，跨批次删除模块后需手动清 dist（工程改进建议，留给 Main）。
- 步骤 8 首次后台启动因日志重定向路径创建时序失败了一对进程，立即重试成功；占住 3310/4274 的 PID（25452/1192）经命令行核验即本验收启动的 `dist/backend/src/server.js` 与 `scripts/serve-frontend.mjs`，未触碰任何原工作台进程（原 3000/4174 未查未停）。
- 全程未执行 reset/clean/restore/checkout；未提交；未触碰 `prisma/workbench.sqlite`、原工作台、BASELINE/manifest/历史 migrations、业务源码与测试断言。

## 结论

除 test:unit 的 45 个环境依赖型失败（根因实锤、非业务回归、修法已给）与 AI 生成类未验证外，VAN-62 最终回归全部通过；数据库收口（29 migrations）、构建产物纯净性、独立双进程运行、真实 TXT/EPUB 导入-证据-训练书链路、就绪检查、密钥泄漏检查、保护文件完整性全部实测通过。是否以现状验收/由 Main 修复后重跑 unit，交 Main 决定。
