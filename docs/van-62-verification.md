# VAN-62 验证记录（执行代理）

- 项目：`D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`
- 基线：HEAD `d90262e9d5f461b18dcb46bdc3f77929ee2a318a`（= tag `baseline/vivi-workbench-copy` peeled，annotated object `ebbd10765ed4d32485e4da0e55cda2e566f08d74`）
- 原始日志目录（不入库）：`.local-state/van-62/`、`.local-state/van-62/b1/`、`.local-state/van-62/baseline/`
- 说明：本文件记录执行代理的实施与匹配验证事实；正式需求验收与代码审核由主代理另派 code-reviewer 执行，本记录不代表审核通过。

## 0. 基线实跑（剥离前，本轮真实结果）

| 步骤 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 依赖安装 | `npm ci` | 0 | 12 vulnerabilities（未执行 audit fix，按范围禁止） |
| schema 校验 | `npx prisma validate` | 0 | valid |
| client 生成 | `npx prisma generate` | 0 | ok |
| 空库迁移 | `npx prisma migrate deploy`（独立空库） | 0 | 29 migrations 全部应用 |
| 类型检查 | `npm run typecheck` | 0 | ok |
| 构建 | `npm run build` | 0 | ok |
| 单元测试 | `npm run test:unit` | 0 | 70 files passed / 1 skipped（71），1062 passed / 10 skipped（1072），1313.99s |
| DB 测试 | `npm run test:db` | 0 | 1 file passed，5 passed |

日志：`.local-state/van-62/baseline/{npm-ci,prisma-validate-generate,migrate-deploy,typecheck,build,unit,db}.log`

## 1. 批次 1：前端外壳剥离（commit `f4c8298`）

### 1.1 实施范围

- 导航收敛为单一「读书会」入口；默认页与 `activePage` 改为 `books`；顶栏移除天气 pill。
- 移除工作台七栏目页面及其数据层：每日计划 / 待办 / 本周总结 / AI 技巧库 / 时事热点 / 喝水提醒，以及任务迁移与 cutover 前端机制、天气 UI、备份与 demo 数据。
- 移除工作台 AI Assistant 产品聊天层：悬浮按钮、全屏面板、会话/项目列表、附件、思维球、SSE 前端模块（`frontend/ai-stream.js`）、Context Ring、推理弹层、模型选择器、归档会话；**保留** AI 服务设置（`aiSvc*`）、Runtime SoT 判定（`aiRuntimeReady`/`hasConfiguredAi`）、身份层、弹层/toast/markdown 与单文件架构。
- 设置面板收敛为「昵称 / AI 服务」；Soul / 天气设置 / 归档会话 / 数据恢复 tab 移除。
- 删除助手专属前端资源与历史快照：`ai-stream.js`、`ai-stream.selftest.mjs`、`vendor/thinking-orb-ui.js`、`vendor/thinking-orbs-engine.js`、`index.pre-phase3/4/5-*.html`、`frontend/legacy/小羊咩咩工作台-claude.html`、`assets/images/{news,ai}.webp`。
- 前端身份文案统一为「书见」（title/品牌/导航/提示）；身份默认名改为「读书人」。

### 1.2 测试变更清单

| 文件 | 处置 | 依据 |
|---|---|---|
| `tests/request-json.test.ts` | 改写：保留共享 `requestJson` 行为契约（无 body DELETE、JSON body 正确头），移除 Task/Water 专属断言 | 专属域随批次 2/3 删除；共享 helper 是书见全部请求家族的底座 |
| `tests/ui-regression.mjs` | 重写为书见 UI 回归：单导航/三区/书架/导入弹层/设置两分类/移除项不可达/持久化与转义/11 尺寸无横向溢出 | 原七栏目回归目标已不存在 |
| `tests/recovery-entry.test.ts` | 删除 | 断言工作台任务恢复入口（`P0-RECOVERY-ENTRY`），该 UI 已移除 |
| `tests/tasks-cutover.test.ts` | 删除 | 断言任务 cutover 状态机（P0-03），该机制已移除 |
| `tests/tasks-legacy-frontend.test.ts` | 删除 | 断言工作台任务前端 legacy 行为，已移除 |
| `tests/cutover-frontend-helpers.ts` | 删除 | 仅被上述两测试引用 |
| `tests/legacy-frontend-helpers.ts` | 删除 | 仅被 recovery-entry / tasks-legacy-frontend / ai-ring-popover 注释引用 |
| `tests/.frontend-check.js` | 删除 | 无任何消费者的历史产物 |

### 1.3 批次 1 验证

| 项目 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 类型检查 | `npm run typecheck` | 0 | ok |
| 构建 | `npm run build` | 0 | ok |
| 内联 JS 语法 | `new Function(script)` | — | SYNTAX OK |
| 悬空标识符 | TS 检查内联 script | — | TS2304/2552 = 0（基线原有 2 处 `list` 引用在删除域内，已随删除消失） |
| 单元测试（复跑） | `npm run test:unit` | 0 | 67 files passed / 1 skipped（68），1007 passed / 10 skipped（1017），1300.78s |
| UI 回归（重写） | `node tests/ui-regression.mjs` | 0 | 导航/三区/书架/导入/设置/移除项/持久化/11 尺寸全通过 |

独立启动与真实链路（本项目独立数据环境，未触碰源项目）：
- backend `PORT=3311`、frontend `PORT=4374 API_PORT=3311`；`/health` 与 `/ready` 均 200，`database.file` 指向本项目 `.local-state/van-62/b1/smoke.sqlite`。
- TXT multipart 导入实测：`POST /books/import` → `completed`，1 章 / 2 条 evidence / 2780 字符，书籍 `书见验证样书`。
- Evidence 链路：`GET /books/:id/evidence` 2 条；`GET /evidence/:id` 返回 book/chapter/locator/paragraphStart-End/content；`GET /learning/practice-books` 返回该书（1 个可覆盖章节、C 级证据）。
- 浏览器 UI 端到端：导入面板内上传 TXT → 队列显示「已完成 · 100%」→ 书架分类可见该书；无 AI 凭据时点击「准备」如实提示「尚未配置 AI。请先在设置中配置模型并保存」（不伪报成功）。

日志：`.local-state/van-62/b1/{ui-regression.log,unit-f4c8298-final.log,verify-tasks-legacy.log,backend.log,frontend.log,ui-smoke.png,ui-imported.png,ui-shelf-other.png}`

### 1.4 首轮 unit 失败与闭环（时序性文件缺失，非契约删除）

- 首轮 `npm run test:unit`（日志 `b1/unit-after-1.log`）报 1 个 suite collect 失败：
  `tests/tasks-legacy-import.test.ts` → `Cannot find module './legacy-test-fixture.js'`。
- 根因（已核实）：执行代理在启动首轮 unit **之前**用 `git rm` 暂存删除了 `tests/legacy-test-fixture.ts`（原计划随任务前端测试一并删除），首轮 unit 在 collect 阶段读到文件缺失。随后确认 `tasks-legacy-import`（tasks 后端域，属批次 2）依赖该 fixture，遂以 `git checkout HEAD -- tests/legacy-test-fixture.ts` 恢复；该删除**未进入**任何 commit。
- 核实证据：
  - `git show f4c8298 --name-status -- tests/` 不含 `legacy-test-fixture.ts`；
  - `git ls-files tests/legacy-test-fixture.ts` 已跟踪，工作树 clean，磁盘文件存在（1510 bytes）；
  - 单独运行 `npx vitest run tests/tasks-legacy-import.test.ts` → exit 0，25 passed（`b1/verify-tasks-legacy.log`）；
  - 全 tests 目录 import 扫描无该模块缺失（仅 2 处基线既有类型引用悬空：`ai-client.test.ts → modules/settings/schema.js`、`schema-template.test.ts → ./tests/schema-template.ts`，二者在基线即存在且不参与运行路径）。
- 闭环：在 `f4c8298` committed tree（工作树 clean）上完整复跑 `npm run test:unit` → **exit 0**，67 files passed / 1 skipped，1007 passed / 10 skipped（`b1/unit-f4c8298-final.log`）。
- 结论：无共享实现误删，无需代码修复；失败为测试运行窗口内的文件缺失所致，且该删除未进入提交树。

## 2. 待办与限制（截至批次 1）

- 真实 AI E2E（出题/评分/灵感/月度分析）未验证：缺独立 AI 凭据，未读取源项目凭据；以现有 mock/injection 测试与本地 fixture 覆盖。
- `tests/books-live.test.ts`（live 凭据）未运行。
- 源项目 `D:/Vanta-pro/工作台` 本轮零写入；源工作树存在并发活动差异（由主代理核验记录，本代理未读取、未触碰）。
- 批次 2/3 的高风险删除（weather 模块、assistant 产品路由层、AiProject/AiSoul 与模型收敛）等待主代理删除前依赖边界复核结果后执行。
