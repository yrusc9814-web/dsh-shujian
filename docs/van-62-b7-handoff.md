# VAN-62 配置批次额度中断交接

状态：**PARTIAL / 未提交**。本文件记录真实断点，不代表验收通过。

目标仓库：`D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`。当前已提交 HEAD：`472564bf3bfd301b6721c681f233b62e0b495957`。前端、喝水、天气、任务、Assistant 和 Prisma 均已完成独立审核与 checkpoint，禁止重新施工或回退。

## 停止原因与编排状态

系统推荐的 general-purpose 执行接口 WorkBuddy 返回额度限制，重置时间由工具报告为 `2026-10-10 14:25:40 UTC+8`。配置执行、身份只读准备及最终验证器准备三个任务均因同一接口额度停止。没有擅自换模型、改系统配置、重试配额或由 Main 代写多文件施工。

此为代理基础设施限制，不是代码层 blocker；源码与测试已有问题独立记录如下。其直接依赖批次暂停。其他只读核验仍按系统可用代理执行。

## 已落盘但未提交

- 新增 `backend/src/project-root.ts`：按模块实际位置上溯 `package.json` + `prisma/schema.prisma`，不依赖 cwd 或 npm name。
- config 显式加载项目根 `.env`，外部 env 优先；默认 backend3310/frontend CORS4274；新 DB `file:./shujian.sqlite`；默认凭据在项目 `.local-state`；导入默认按项目根解析。
- database-url 和 schema-readiness 的默认 schema/migration 路径基准改为项目根。
- readiness CLI 改为项目根及3310/4274，但两项审核修复尚未落实。
- 新增 `scripts/serve-frontend.mjs`，原 acceptance 静态脚本退出；package dev:frontend 接该本地 Node 入口，失效 reasoning frontend script 删除。依赖和 package name 未改。
- frontend 仅 API fallback3000→3310；key-leak mock 同步。产品身份和死 CSS 未处理。
- 删除旧 acceptance env/e2e/mock-upstream、settings 三脚本、live-api-check、重复 tests/serve-frontend。
- `.env.example` 同步；gitignored 本项目 `.env` 的非 secret 端口/DB键已调整，现有有效凭据/导入路径保留，没有复制旧凭据或迁移旧数据。
- 新增 `tests/config-root.test.ts`、`tests/serve-frontend-startup.test.ts`。
- Main 自行维护的 `docs/van-62-checkpoints.md`、`docs/van-62-continuation.md` 修改单独保留。

## 当前真实验证日志

原始证据目录：`.local-state/van-62/b7-config/`。

| 项目 | 当前日志结果 |
|---|---|
| typecheck | `typecheck.log`，exit0 |
| build | `build.log`，exit0 |
| 新增 root/startup tests | `new-tests.log`，2文件/7 passed |
| 相关 unit | `matched-suite.log`，5文件/38 passed |
| UI regression | `ui-regression.log`，exit0 |
| AI provider frontend | `provider-frontend.log`，136 passed/0 failed，exit0 |
| key-leak | `key-leak.log`，exit0 |
| runtime SoT frontend | `runtime-sot.log`，exit1：`function aiStatusText not found in frontend/index.html` |
| readiness 项目根/外 cwd | `readiness-root.log`、`readiness-foreign-cwd.log` 均exit0，但未覆盖下列独立性反例 |
| 新默认库迁移 | `migrate-default.log`，exit0；后续验收继续使用独立新临时库 |

没有完整 full unit、最终 npm ci、最终 UI/真实导入/Evidence、全仓审计或最终物理独立性 PASS。

## 必须完成的审核修复

独立 code-reviewer 已确认以下两项 readiness CLI 问题，当前源码尚未改：

1. `scripts/acceptance-readiness.ts` 的 Prisma `execFileSync` 必须设置 `cwd: repoRoot`，否则子进程仍会基于外 cwd 查找 Prisma配置和 `.env`。
2. DB URL 选择使用与运行时相同的 trim/fallback 规则；将已解析的 `resolvedDatabaseUrl` 显式作为子进程 `DATABASE_URL` 传入。当前 `??` 不处理空/空白，CLI环境也未接局部默认值。

还需修复/承接 `ai-runtime-sot-frontend.test.mjs` 的共享设置契约，不能以删除书见 AI 能力或移除共享断言掩盖失败。

`git diff --check` 尚有 `.env.example`、frontend API fallback 与 package 修改行的 CRLF trailing 告警。只对本批编辑文件做换行/空白收尾，不触保护文件。

独立断点审核已完成，新增测试另有三项明确 P2 问题，当前 7 passed 不能作为这些合同已验证的证据：

- `tests/serve-frontend-startup.test.ts:89-95` 仅检查固定4274响应与HTML，没有确认新 child 成功监听、存活及响应归属。原有同页面服务可导致新 child 绑定失败却假通过；修复时证明响应来自本次进程，明确处理占用，不停原服务。
- 同文件 `spawnLogged` 的 `openSync` 父 FD 未关闭；终止 child 后未等待 exit/close，吞掉终止错误且立即删除目录。修复时关闭父 FD、覆盖 spawn 异常、等待所属 child 退出并报告失败，再删除临时目录。
- `tests/config-root.test.ts:151-160` 的无根夹具放在已有根标记的 decoyDir 下，`clean` 必为 false，`toThrow` 实际不执行。改用独立无根标记夹具；若宿主前提不满足，显式 skip，不能把未执行计为覆盖。

断点审核结论为 PARTIAL / CHANGES_REQUIRED；源码 CLI 两问题、runtime SoT 失败和补丁空白尚未闭环。最终报告须对应修复后的命令版本；此前 green 不自动证明上述问题已修。

## 后续顺序

恢复系统推荐执行代理后，核实真实 status/diff，只续配置剩余修复、匹配验证、报告、独立审核及 checkpoint。之后依次：删除7项无消费者直接 package并改name为shujian；统一产品身份为书见/安全删除死残留；全仓审计；完整工程与核心链路回归；独立启动/真实TXT与EPUB导入/Evidence读取/Main GUI；最终正式审核与clean。

不得 reset/clean/restore/checkout覆盖，不动历史29 migrations、BASELINE或manifest，不迁移旧工作台数据，不复制凭据，不改原工作台，不接DSH或进入VAN-63。

Main 核验：当前 HEAD 未变，32个原保护文件 `changed=[]`。本任务没有向原工作台写入；不要求它的全局状态不变。
