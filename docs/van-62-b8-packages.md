# VAN-62 批次 8：依赖清理批次报告

状态：**改动完成、验证全绿、未提交（等 Main 验收后提交）**。

目标仓库：`D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`，起点 HEAD：`004099a57ac19b0e64c0c0550df0a9a787f8d757`（批次 7 配置收口，已由主代理验收提交）。日志目录：`.local-state/van-62/b8-packages/`。

## 开始时仓库状态核查

- `git rev-parse HEAD` = `004099a57ac19b0e64c0c0550df0a9a787f8d757` ✓，分支 `van-62/isolate-shujian` ✓。
- `git status` **非 clean**：`docs/van-62-checkpoints.md` 存在未暂存改动（批次 7 验收 checkpoint 记录，+3/-1 行，主代理侧落盘）。本批未触碰该文件，原样保留，不影响 package.json/lock。

## 本批改动（实际改动文件仅 2 个）

### 1. 删除 7 项 direct 依赖

`npm uninstall @earendil-works/pi-agent-core dompurify iconv-lite ipaddr.js marked saxes undici`（一次执行，自动同步 lock），package.json dependencies 从 16 项减至 9 项。保留：`@earendil-works/pi-ai`、`@fastify/cors`、`@fastify/multipart`、`@prisma/client`、`dotenv`、`fastify`、`htmlparser2`、`yauzl`、`zod`；devDependencies 9 项全部未动（`@types/node`、`@types/yauzl`、`fastify-plugin`、`playwright`、`prisma`、`tsx`、`typescript`、`vitest`、`yazl`）。

### 2. package name：sheep-workbench → shujian

共 3 处，均为手工同步：`package.json` 顶层 `name`、`package-lock.json` 顶层 `name`、`package-lock.json` `packages[""].name`。其余 package.json 字段（scripts、engines 等）未动——批次 7 已删 `test:reasoning:frontend` 并改 `dev:frontend`，本批未覆盖。

### 3. package-lock.json 差异（共 138 行：+2/-136）

- 2 个 name 字段改写。
- 删除 12 个 package 条目：7 项 direct（`@earendil-works/pi-agent-core`、`dompurify`、`iconv-lite`、`ipaddr.js`（direct 声明）、`marked`、`saxes`、`undici`）+ 5 个随之孤立的 transitive（`diff`、`ignore`、`yaml`、`safer-buffer`、`xmlchars`、`@types/trusted-types`）。
- 行尾说明：lock 在 HEAD 即为 100% CRLF 存储（4314/4314 行，baseline `d90262e` 提交，`core.autocrlf=false`、无 `.gitattributes`）；npm 重写为 LF 后已手工还原为 CRLF，使 diff 仅含真实内容变化（否则整个文件 8494 行机械 diff）。

### 4. transitive 保留情况（如实记录）

- **pi-agent-core 无任何 transitive 保留**：lock 中 `@earendil-works/pi-ai` 的 dependencies 为 `@anthropic-ai/sdk`、`@aws-sdk/client-bedrock-runtime`、`@earendil-works/pi-telemetry`、`@google/genai`、`@smithy/node-http-handler`、`http-proxy-agent`、`https-proxy-agent`、`openai`、`partial-json`、`typebox`——不含 pi-agent-core。pi-agent-core 本体及其依赖链（diff/ignore/yaml 等）已随 uninstall 从 lock 与 node_modules 完全消失。`node_modules/@earendil-works/` 现仅剩 `pi-ai`、`pi-telemetry`。
- **ipaddr.js 作为 transitive 保留**：`node_modules/ipaddr.js@2.5.0` 仍在 lock/node_modules，唯一 dependent 为 `@fastify/proxy-addr`（fastify 服务端取客户端 IP 的链路），属预期保留，未手删。
- `dompurify`、`iconv-lite`、`marked`、`saxes`、`undici` 在 node_modules 与 lock 中均已不存在。

## 命令结果（真实 exit，日志在 `.local-state/van-62/b8-packages/`）

| 命令 | 结果 | 日志 |
|---|---|---|
| `npm uninstall`（7 项一次删） | exit 0，removed 12 packages，audited 247 | `npm-uninstall.log` |
| `npm ci` 第 1 次 | **exit 127**（环境性失败，见下） | `npm-ci-first-attempt-failed.log`（失败尾部摘要，原始日志被重试覆盖） |
| `npm ci` 重试 | exit 0，added 246 packages，audited 247（lock 一致性通过；lock 文件未被 ci 改写） | `npm-ci.log` |
| `npx prisma generate`（ci 清空 node_modules 后补生成 client，非本批依赖改动） | exit 0 | `prisma-generate.log` |
| `npm run typecheck` | exit 0 | `typecheck.log` |
| `npm run build` | exit 0 | `build.log` |
| `npx vitest run tests/book-import-text.test.ts tests/book-import-epub.test.ts tests/book-import-api.test.ts tests/evidence-api.test.ts tests/books-api.test.ts tests/pi-reasoning-wire.test.ts tests/ai-provider-profiles.test.ts --no-file-parallelism --maxWorkers=1` | **7 文件 / 100 测试全部通过**，exit 0，单轮，130.65s | `vitest-targeted.log` |
| `git diff --check` | **exit 2**，2 条 trailing whitespace 告警（见下，属仓库既有 CRLF 状态，非本批引入） | `diff-check.log` |

exit 汇总：`final-exits.json`；diff 汇总：`git-diff-stat.txt`、`lock-diff.txt`。最终工作区 diff：3 文件（含主代理的 checkpoints 记录）`6 insertions(+), 145 deletions(-)`；本批实际仅 `package.json`（9 行）与 `package-lock.json`（138 行）。

## npm ci 第 1 次失败与处置（如实记录）

失败原因：`node_modules/.prisma/client/query_engine-windows.dll.node` 被进程占用（OS 拒绝写入），exit 127。占用者核实为**上一批遗留的 dsh-shujian dev server 进程树**（cmd 25440 → `tsx watch backend/src/server.ts` 24348 → server 23640，CIM 枚举确认命令行归属 dsh-shujian）。处置：`taskkill /PID 25440 /T /F` 仅终止该树 4 个 PID，`D:/Vanta-pro/工作台`、workbuddy、dimcode 等无关 node 进程全部未触碰。随后重跑 npm ci exit 0。注意第 1 次 ci 已部分删除 node_modules（246 包 → 42 顶层条目），重跑是必要收尾；`prisma generate` 为 ci 清空后的标准重建，与依赖删除无关。

## git diff --check 的 2 条告警说明

告警位于 `package-lock.json:2` 与 `:7`（两条 name 行）：该 lock 在 HEAD blob 即为 100% CRLF（`git show HEAD:package-lock.json` 4314/4314 行含 `\r`），文件自 baseline 提交以来如此（`core.autocrlf=false`、无 `.gitattributes`、无 text/eol 属性）。在 CRLF blob 中任何被修改的行都会带 `\r` 尾，故报 trailing whitespace——属仓库既有存储状态的固有现象，非本批引入的格式问题。为保持最小 diff 未将 lock 转 LF（转 LF 反而制造 8494 行机械 diff 并改变文件存储形态，留给 Main 裁量）。

## 边界执行情况

- 未 reset/clean/restore/checkout，未提交，起点 HEAD 未变。
- 未触 BASELINE、manifest、29 个历史 migrations、Prisma schema；未 upgrade 任何依赖版本（pi-ai 0.84.4 等 spec 原样）；未跑 `npm audit fix`（uninstall/ci 输出中的 11 项 vulnerabilities 提示原样存在，如实报告，不处理）。
- 未重做批次 2-7 已 checkpoint 工作；未触 scripts 区（批次 7 成果原样保留）。
- 未触 `D:/Vanta-pro/工作台` 与真实凭据；`docs/van-62-checkpoints.md` 的未暂存改动原样保留（主代理侧内容）。
- 未跑 full unit 回归（按任务边界，最终回归另批）。

## 限制与未完成项

1. **未提交**：等 Main 验收后由 Main 提交。
2. **`git diff --check` exit 2**：如上所述为 lock CRLF 既有状态所致的 2 条告警，非可修代码问题（修法=转 LF 全文件机械 diff 或加 .gitattributes，两者均超本批边界，交 Main 决策）。
3. **未完成**：产品身份批次与最终 full unit 回归（另批）；本批 7 个定向套件绿仅证明受影响面，不代表全仓回归通过。
4. **npm audit 11 项漏洞提示**（1 moderate / 8 high / 2 critical，来自 uninstall/ci 输出）：按边界未做 audit fix，留待后续批次评估。
