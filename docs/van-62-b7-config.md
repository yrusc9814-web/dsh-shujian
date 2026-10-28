# VAN-62 批次 7：配置收口批次报告（接力完成版）

状态：**源码修复完成、验证全绿、未提交（等 Main 审核后提交）**。

目标仓库：`D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`，HEAD 未变：`472564bf3bfd301b6721c681f233b62e0b495957`。本文件是批次 7 的最终汇总；额度中断断点记录见 `docs/van-62-b7-handoff.md`（原样保留未改）。

## 执行背景

前一代执行代理因接口额度中断，源码主体（project-root helper、config 3310/4274/shujian.sqlite、db/schema-readiness/readiness CLI 根基准、serve-frontend.mjs、脚本删除、.env.example、frontend API fallback 3310、新增 config-root/serve-frontend-startup 测试）已落盘但留有 5 项审核修复。本执行代理按 handoff 清单逐项收口，未重做已 checkpoint 批次、未回滚任何落盘修改、未提交。

## 本批接力完成的修复

1. `scripts/acceptance-readiness.ts`（两项独立 code-reviewer 确认项）：
   - Gate `execFileSync` 增加 `cwd: repoRoot`——Prisma CLI 子进程不再从外 cwd 读取配置/.env。
   - DB URL 选择改为与运行时 `config.ts` 相同的 `value?.trim() || fallback` 语义（空串/纯空白回落默认库）；子进程 env 显式传入 `DATABASE_URL=resolvedDatabaseUrl`（与 helper 同一已解析绝对 URL），CLI 与交叉验证必查同一库。
2. `tests/ai-runtime-sot-frontend.test.mjs` 失败修复（exit=1 → exit=0）：
   - 核实 `aiStatusText`/`aiModeOnline`/`aiModeFallback`/`aiRingModelName`/`aiAssistant*`/`aiRuntimeKnown` 已随批次 5（commit `2b31b5e`，删除 Assistant 聊天产品层）从 `frontend/index.html` 移除；书见 AI 设置能力完整保留。
   - 提取目标改为当前真实存在的共享 SoT 入口：`aiProfileById`、`aiProfileReady`、`aiRuntimeDefaultProfile`、`aiRuntimeReady`、`aiCurrentRuntimeModel`、`aiRuntimeActionHint`、`hasConfiguredAi`（index.html 4141-4168 块）。
   - 等价保留全部 fail-closed 断言（legacy hasKey 污染、指针未确认、ghost 指针、draft/停用/无 Key 三破坏形态、取消默认后失效、模型名只来自 Runtime SoT）；新增反向断言：8 个聊天投影函数不得再作为可用性依据出现。未改 frontend/index.html。
3. 新增测试三项 P2（独立 code-reviewer 确认项）：
   - `serve-frontend-startup.test.ts` 默认 4274 用例：先探活 4274（被占用即如实 fail 并提示端口冲突，不静默连接既有服务）；响应归属证明 = child 日志文件中的监听行 `static server http://127.0.0.1:4274` + 断言本次 child 存活。
   - 同文件 `spawnLogged`：`finally closeSync(fd)` 关父进程侧 FD、spawn 异常如实上抛；`stopChild` 改为等待 exit/close（15s 超时）并返回终止结果，三个用例与 afterAll 全部接入，终止失败如实报告后再删目录。
   - `config-root.test.ts` fail-fast 用例：无根夹具改为独立 `mkdtempSync('van62-config-rootless-')`，并显式验证其祖先链无 `package.json+prisma`；宿主前提不满足时 `console.warn` 显式 skip 并注明不计为覆盖（本次实跑前提满足、断言真实执行）。
4. 空白收尾：`.env.example`、`package.json`、`frontend/index.html` 三个本批编辑文件统一为 LF（内容逐字节等价、仅去 `\r`；三文件在 HEAD 即为 CRLF 存储，此转换必然扩大机械 diff 行数，内容未变）。`git diff --check` exit 0。未触任何保护文件。

## 修复后实跑证据（全部为修复后版本，日志在 `.local-state/van-62/b7-config/`，`-final` 后缀）

| 命令 | 结果 | 日志 |
|---|---|---|
| `npm run typecheck` | exit 0 | `typecheck-final.log` |
| `npm run build` | exit 0 | `build-final.log` |
| `npx vitest run tests/config-root.test.ts tests/serve-frontend-startup.test.ts --no-file-parallelism --maxWorkers=1` | 2 文件 / 7 测试通过，exit 0 | `new-tests-final.log` |
| `node tests/ai-runtime-sot-frontend.test.mjs` | 43 项断言通过 / 0 失败，exit 0 | `runtime-sot-final.log` |
| `npx vitest run tests/schema-readiness.test.ts tests/shujian-core-regression.test.ts tests/users-identity-probe.test.ts tests/backend-db.test.ts --no-file-parallelism --maxWorkers=1` | 4 文件 / 35 测试通过，exit 0 | `matched-suite-final.log` |
| `node tests/ui-regression.mjs` | exit 0；11/11 视口、console/page error 0、request failure 0 | `ui-regression-final.log` |
| `node tests/key-leak-check.mjs` | exit 0；未发现 Key 泄漏 | `key-leak-final.log` |
| `node tests/ai-provider-frontend.test.mjs`（index.html 曾统一 LF，重跑） | 136 通过 / 0 失败，exit 0 | `provider-frontend-final.log` |
| `scripts/acceptance-readiness.ts --db-only`，外 cwd（`%TEMP%/van62-b7-readiness`）+ 独立临时库 `isolated.sqlite`（先 `prisma migrate deploy` 29 迁移） | exit 0；READY；Gate 输出 `Datasource "db": SQLite database "isolated.sqlite" at "file:C:/Users/VIVI/AppData/Local/Temp/..."`，目标库与运行时实际库一致 | `readiness-dbonly-final.log` |
| 同上，再进一层 decoy 子目录（含 `.env: DATABASE_URL=file:./decoy-leak.sqlite`） | exit 0；READY；诱导 .env 未被读取、`decoy-leak.sqlite` 未被创建（cwd 独立性反例通过） | `readiness-foreign-cwd-final.log` |
| `git diff --check` | exit 0，无告警 | — |

exit 汇总：`final-exits.json`（11 项，全部 exit 0）。

中断前版本的 `new-tests.log`（7 passed）、`matched-suite.log`（38 passed）、`provider-frontend.log`（136）、`ui-regression.log`、`key-leak.log`、`typecheck.log`、`build.log` 属额度中断前代码状态，仅作过程记录，不作为本批最终证据；最终证据一律以上表 `-final` 日志为准（matched-suite 本批为指定的 4 个 suite=35 tests，与中断前 5 文件 38 tests 的口径不同，均如实记录）。

## readiness 修复的针对性证明

- `cwd: repoRoot`：外 cwd + decoy 场景中 Prisma Gate 仍输出 `Prisma schema loaded from prisma\schema.prisma`（仓库根语义）、目标库为显式 DATABASE_URL 指向的临时库；decoy 目录内 `.env` 与 `decoy-leak.sqlite` 全程未被触碰。
- 显式 `DATABASE_URL=resolvedDatabaseUrl`：Gate 行显示 CLI 数据源即临时库绝对 URL，与 helper `PRAGMA database_list` 上报文件一致（split-brain 防线 ✓）。
- trim/空白回落语义与运行时 `config.ts` 第 12/32 行一致。

## 边界执行情况

- 未 reset/clean/restore/checkout，未提交；HEAD 未变。
- 未动 Prisma schema/migrations（29 个）、BASELINE、manifest、`docs/van-62-b7-handoff.md`。
- 未改 package 依赖与 name；未做产品身份/死 CSS（后批）；未迁移旧工作台数据；未触原工作台与真实凭据。
- readiness 全程使用 `%TEMP%/van62-b7-readiness/isolated.sqlite` 独立临时库，只读命令，未 migrate。

## 限制与未完成项（按任务边界）

- 未跑 full unit 全仓回归（属最终回归批次）。
- 产品身份统一与死 CSS 清理、7 项无消费者直接依赖删除与 package name 改名（后批）。
- 真实导入 / Evidence / 最终全仓审计与最终物理独立性 PASS（后批）。
