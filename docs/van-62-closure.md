# VAN-62 最终收口记录

仓库：`D:/Vanta-pro/dsh-shujian`；分支：`van-62/isolate-shujian`。

本轮只处理 Assistant 死 CSS、最终 Gate、GUI 复验、checkpoint 数量与物理独立性报告更正。没有重新剥离已完成模块，没有修改业务规则、AI、配置、依赖、Prisma 或历史 migration，也没有进入 VAN-63。

## Git 计数口径

VAN-62 开始剥离前的 HEAD 是 `d90262e9d5f461b18dcb46bdc3f77929ee2a318a`（`baseline/vivi-workbench-copy`），不是首个剥离提交 `f4c8298`。

基线之后、截至本轮前一个 HEAD `d08679d41e8cbd8f7f47db4ce7f9e0421b9d9166`，真实 Git log 有 13 个 checkpoint：

| SHA | 内容 |
| --- | --- |
| f4c8298 | batch 1：前端外壳剥离为书见入口 |
| 0d4ec42 | batch 1 evidence：首轮 unit collect 失败根因与完整复跑 |
| 632b0f8 | batch 2：移除喝水后端，保护书见数据库升级 |
| 1249dd6 | evidence：保护书见核心集成与测试隔离 |
| c1a4654 | batch 3：移除天气业务，解耦 AI runtime |
| fac38b2 | batch 3 evidence：关联最终 patch 检查 |
| d280842 | batch 4：移除任务，保留书见身份探测 |
| 2b31b5e | batch 5：移除 Assistant 产品，保留书见共享 AI |
| 472564b | batch 6：前向 migration 移除无关数据库域 |
| 004099a | batch 7：隔离配置、端口和启动脚本 |
| 1abfaa1 | batch 8：移除未使用直接依赖，包名改为 shujian |
| f3cbbe2 | batch 9：统一书见产品身份，移除死页面状态 |
| d08679d | final：修复测试 Origin，记录回归证据 |

本轮 CSS 与报告更正作为一个新的收口 checkpoint。最终 HEAD、数量与完整清单由提交后 `git rev-list --count d90262e..HEAD`、`git log --reverse --format="%h %s" d90262e..HEAD` 重新输出；基线不计入 checkpoint。

## CSS 与 UI 边界

仅删除已重新确认在当前静态 DOM、动态模板、className/classList、DOM 工厂与已加载 vendor 中没有消费者的 Assistant 聊天产品层样式，包括悬浮入口、全屏聊天、composer、思考强度、附件、上下文、SSE 消息、思维球、markdown/reasoning、模型选择器与会话归档规则。

`.ai-svc-*`、`.ai-prof-*`、书见 v3、书架、笔记、弹层及其他共享样式保留。`chatIn` 动画和 `.t-acts{opacity:1}` 活覆盖保留。前次扩出的任务、每日计划、日历等清理已恢复到原 HEAD；非 Assistant 死样式不属于本轮清理范围。HTML body 与内联 JS 保持原 HEAD 字节一致。

CSS 独立 code-reviewer 复审 PASS。Chromium CSSOM 对照：样式规则从 1045 降至 718，删除 327 条 Assistant 样式规则；媒体查询包装从 22 降至 15，专属 keyframes 从 8 降至 3。最终 frontend 文件 SHA-256 为 `b03a3bd9fbee5b31f5800515846b1c97a2d0e45effe43b2b011d35a0b8d8b82f`。

最终文件的 `npm run test:ui` exit 0；专项测试确认笔记操作按钮未 hover 时 opacity=1、键盘 Tab 后 focus-visible 与 3px 焦点轮廓可见、chatIn 定义保留、无 AI 凭据空态可见，consoleErrors/pageErrors/requestFailures 全为空。代码审核、CSS 解析、UI 回归及专项验证证据保存于 `.local-state/van-62/closure/`，包含原 HEAD HTML、最终 patch、文件 hash、UI 日志与截图。最终工程 Gate 后还要检查工作区 clean 和已提交文件 hash 一致。

## 最终 Gate 的证据规则

`docs/van-62-final-regression.md` 是旧 HEAD 的历史快照；其中 570 passed / 45 failed / 10 skipped 的结果保留作历史记录，不能作为最终通过证明。5 个测试文件共 88 个用例，之前失败 45 个，修复后的 88/88 也不能代替完整 suite。

本轮最终 checkpoint 提交后，在同一 HEAD、clean 工作区重新执行：

- `npm ci`
- `npm run prisma:validate`
- `npm run prisma:generate`
- `npm run typecheck`
- `npm run build`
- `npm run test:unit`（完整 Vitest include；不按文件过滤）
- `npm run test:db`
- `npm run test:ui`
- `git diff --check`，以及对本轮提交 patch 的 whitespace 检查

命令完整日志、真实 exit code、unit 的 passed/failed/skipped、HEAD、开始/结束工作区状态保存于 `.local-state/van-62/closure/final-gate/`。最终报告直接引用这些新证据。不能以本记录替代测试结果；全部 Gate 通过、独立审核与 GUI 验收完成后才判 VAN-62 PASS。

完整 unit 会验证前端默认端口启动，因此其执行时本任务的 3310/4274 GUI 进程必须已停。此前一次 unit 614 passed / 1 failed / 10 skipped 是本任务 GUI 进程占用 4274 导致；只停止已确认归属本项目的进程后全量复跑，不修改测试来绕过端口断言。

此前已完成的新空库迁移、TXT/EPUB 导入、Evidence 和独立双进程证据继续有效，CSS 修改不影响这些能力。本轮不重写 migration 或重复这些业务验证。

## GUI 复验与物理独立性更正

本轮使用本项目 backend 3310、frontend 4274 实际运行书见，验证品牌、今日训练、我的书架、成长数据、设置弹层、AI 服务 tab、无凭据空态。真实点击打开设置并切换 AI 服务；回归与专项测试检查 console/page errors。

原端口在收口核查时仍运行：

| 端口 | PID | 启动时间（本地） | 证据 |
| --- | --- | --- | --- |
| 3000 | 22628 | 2026-10-10 01:24:05 | 命令行使用原 `D:/Vanta-pro/工作台/node_modules/tsx` 与 backend server |
| 4174 | 23200 | 2026-10-07 14:22:33 | npx serve 的 `frontend --listen tcp://127.0.0.1:4174`；仅凭相对目录命令行不推断其启动 cwd |

本任务没有关闭这两个原端口，也不要求专门关闭原工作台来证明独立性。“验收后已停、端口已释放”只适用于本任务自己启动的 3310/4274 进程，不能解释为关闭了 3000/4174。此前关停原服务后成功的说法无证据支持，不采用。

实际证据：

- 运行配置和前端 API 默认值为 3310/4274；GUI ResourceTiming 本次本地请求仅使用这两个端口，旧 3000/4174 请求为零。这一观察限定于本次已验收 GUI 操作，不声称对全部时间做了网络抓包。
- 本轮 `/health` 返回 `database.file=D:/Vanta-pro/dsh-shujian/prisma/shujian.sqlite`，schema ready、pending migrations 为空。数据库属于 dsh-shujian。
- `.env` 的凭据路径是 `D:/Vanta-pro/dsh-shujian/.local-state/ai-config.json`，当前不存在；导入目录是 `D:/Vanta-pro/dsh-shujian/data/imports`。没有读取源项目凭据、data 或 SQLite。
- project-root、database-url 和 frontend server 从本仓库解析路径；运行入口没有 `D:/Vanta-pro/工作台` 路径、旧 SQLite 或 APPDATA 凭据回落；所核查仓库/前端/data 路径没有 junction。
- 本项目内 `prisma/workbench.sqlite` 是 ignored 旧名库，当前入口不引用；不推断其来源。它不是原仓库 `D:/Vanta-pro/工作台/prisma/workbench.sqlite`。
- 原仓库复制前已 dirty；本轮只读快照也存在并行开发差异。本任务没有对原仓库写入、提交或启动/停止进程，不能把“本任务未修改”写成“原仓库 clean”。快照及最终对照保存在 closure 证据目录。

证据：`process-ports-facts.json`、`gui-processes.json`、`gui-runtime-evidence.json`、原仓库只读 hash/status 快照，以及此前 `.local-state/van-62/final/08-health-verify.json`。

## 范围外未验证项

真实 AI 端到端：未验证，缺少独立 AI 凭据；不属于 VAN-62 blocker。默认完整 unit 的 10 skipped 为 3 个真实书源用例和 7 个真实 AI endpoint 用例，保持原环境门控，不为凑全绿开启或伪造凭据。

本轮不执行 npm audit fix、不修历史 migration、不接 DSH，也不自动进入 VAN-63。
