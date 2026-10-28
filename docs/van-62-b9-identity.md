# VAN-62 batch9 — 产品身份收口（b9-identity）

日期：2026-10-09。仓库 `D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`，基线 HEAD `1abfaa1a39de66b98ac14a63bcc60055ffaee2ff`（开工时 status clean，已核实）。

本批次只做两件事：A. 用户可见身份统一为「书见」；B. 死代码安全删除（零消费者才删）。不做 UI 重构、不动业务规则、不动 localStorage 键名与用户数据、不改 package/manifest/BASELINE/历史 migrations。未提交（待 Main 验收后提交）。

## A. 用户可见身份统一为书见

`frontend/index.html`（7 处，全部为用户可见字符串；`data-page="books"` 等行为标识一律不变）：

| 位置（改前行号） | 改动 |
| --- | --- |
| 1143 侧栏导航 `<span>` | 读书会 → 书见 |
| 1153 移动端 header `#mobilePage` 默认文本 | 读书会 → 书见 |
| 1543 `PAGES` 映射 `books` 值 | 读书会 → 书见（同时完成 B 的死 entry 删除，见下） |
| 1780 `<h1 class="p-title">` | 读书会 → 书见 |
| 1808 `bookTabs` `aria-label` | 读书会功能导航 → 书见功能导航 |
| 1926 「读书会讨论」标题 | 书见讨论 |
| 2480 `#v3TrainBack` `aria-label` | 返回读书会首页 → 返回书见首页 |

已核对不动：欢迎弹窗 4971 处已是「欢迎来到书见」；网络错误提示 1475 处已是「请启动书见服务后重试」；剩余「读书会」字样仅存在于代码注释（非用户可见），按最小改动原则保留。

`tests/ui-regression.mjs`（仅身份字符串同步，未删任何书见能力断言）：

- L113 导航断言 `includes('读书会')` → `includes('书见')`；
- L121/L122 三区缺失报错文案与 `zones.title !== '读书会'` → `'书见'`（该断言同步验证页面 `p-title`，与 index.html 改动成对）；
- L5 头注释同步。
- 文件全程保持 CRLF 行尾（与 HEAD blob 一致，`git ls-files --eol` 为 i/crlf w/crlf）。

## B. 死代码安全删除（逐类 rg 确认零消费者后执行）

### B1. PAGES 死 entry

`const PAGES={daily:'每日计划',todo:'待办事项',weekly:'本周总结',tips:'AI 技巧库',books:'读书会',news:'时事热点',water:'喝水提醒'}` → `const PAGES={books:'书见'}`。

回落逻辑核实（安全）：

- `initHeader()`（4937）：`mobile.textContent=PAGES[page]||PAGES.books` —— 键不存在时回落 books；
- 启动 hash 路由（4968）：`go(hashPage&&PAGES[hashPage]?hashPage:'books')` —— 未知 hash 回落 books；
- `renderPage()`（3580）：`const ap=$('#afPage');if(ap)...` —— `#afPage` 元素已不存在于 DOM（全文件仅此一处 JS 引用，无任何模板生成该 id），判空后整行不执行；
- `page` 初始值即 `'books'`（1253），导航按钮只有 `data-page="books"` 一个。

### B2. DEFAULT_DATA.settings 天气四字段

删除 `weatherCity/weatherText/weatherTemp/weatherUpdated`（原 1242）。全文件与 backend `*.ts` 均无读取方（`rg weatherCity|weatherText|weatherTemp|weatherUpdated` 仅命中定义本身与一条陈旧注释）；原 3854 的 `weatherFieldsDirty` 陈旧注释一并清除。

### B3. 死 CSS（删除前逐类在 index.html 内 rg 确认无 `class="`、`className=`、`classList` 消费者）

已删（含其专属悬空引用）：

| 类组 | 说明 |
| --- | --- |
| `.chk` 五行 + `.task .chk`（media 行内） | 无任何 DOM checkbox 使用 |
| `.tl-item/.tl-time/.tl-dot/.tl-body`（时间轴块） | 零消费者；`.tl-time` 在共享 font-family 组行中的引用同步移除 |
| `.tips/.tip/.tip-head/.tip-t/.tip-d/.tip-p/.tip-acts/.tip-more/.fav`（AI 技巧卡块） | 零消费者（`.fav` 与 `#inspirationFavorite` 无关，后者用 `icon-btn`）；四处 media query 中专属 `.tips/.tip*` 悬空规则同步删除 |
| `.news/.news-i/.news-t/.news-s/.news-m`（热点新闻块） | 零消费者；`.news:hover .t-acts`、共享组行（min-width/color/font-size/background 四条）及 `.news{padding...}` 覆盖行中的 `.news*` 选择器同步移除 |
| Water reminder 全部 CSS（原 645-698、700-744，约 100 行） | `.water*` 类零 DOM/JS 消费者，后端也无 weather/water 消费；`.water-actions #waterQuick250` 等 id 均不存在 |

保留（与移交清单不同、以真实消费者为准，均有活跃 DOM 使用）：

- `.daily-grid`（月度报告 2142 处在用）、`.task/.t-acts/.t-body/.t-title/.t-desc/.t-meta`（笔记操作区、V3 训练卡 2520/2580/2632、我的书架 2972 在用）、`.chips/.chip`（错题筛选 2079 在用）、`.wlist/.wrow`（书籍详情弹窗 1730/1733 在用）、`.ctx-menu/.ctx-it`（JS `className='ctx-menu glass'` 动态创建，1521 在用）、`.msg-row*`、`@keyframes msgIn`（共享）。

### B4. 不确定保留项（保守处理，未删）

- 小羊助手 `.ai-assistant-*`、`.robot*`、`.af-*`、`.ai-fullscreen`、`.ai-composer/.ai-think*/.ai-attach*/.ai-ctx`、`.re-effort*`、`.ai-open-bloom/.robot-igniting` 及 SSE 思维球一组（约 200 行）：对应 JS 在 batch5 已剥离（`tests/ai-runtime-sot-frontend.test.mjs` 显式断言 `aiAssistant*` 函数不存在），但该组 CSS 与移交说明中「aiRuntimeReady/hasConfiguredAi 共享层」紧邻、且部分类名出现在共享 media/reduced-motion 行内；按「不确定就保留」原则整组未动，留待后续批次单独核。
- `.weekly-stats`：基础规则不存在，仅残留在三条 media query 共享行内；按「media queries 共享 selector 不删」保留。
- `.task-list/.date-bar/.daily-count-row/.quick-add*` 等残留在共享 media 行内的类名：同行含活跃规则，只做选择器级清理太碎、收益低，保留。

## 绝对保护项核对

- localStorage 键 `sheep_workbench_data/sheep_workbench_identity_v1/sheep_practice_api_base/sheep_practice_generating/sheep_wb_welcomed/sheep_wb_ai_key`：未触碰（本批次无任何 JS 改动涉及存储层）。
- `requestJson/practiceRequest/credentialRequest/aiRuntimeReady/hasConfiguredAi` 共享层：未触碰（`tests/ai-runtime-sot-frontend.test.mjs` 的函数提取锚点、`tests/request-json.test.ts` 锚点均原样通过）。
- settings/books/legacy/quotes 共享 DOM id：未改。
- docs/work/.workbench-assets/BASELINE/manifest/29 migrations/package.json：未改。改动仅 `frontend/index.html`、`tests/ui-regression.mjs` 两个文件。

## 验证结果（每命令一次，日志在 `.local-state/van-62/b9-identity/`）

| 命令 | exit | 日志 |
| --- | --- | --- |
| `npm run typecheck` | 0 | log-typecheck.txt |
| `npm run build` | 0 | log-build.txt |
| `node tests/ui-regression.mjs` | 0（CRLF 修复后复跑一次仍 0） | log-ui-regression.txt / log-ui-regression-final.txt |
| `node tests/ai-provider-frontend.test.mjs` | 0（136 项通过） | log-ai-provider-frontend.txt |
| `node tests/key-leak-check.mjs` | 0（no key leakage） | log-key-leak-check.txt |
| `npx vitest run tests/request-json.test.ts tests/shujian-core-regression.test.ts --no-file-parallelism --maxWorkers=1` | 0（13 tests passed） | log-vitest.txt |
| `git diff --check` | 见下方说明 | log-git-diff-check-strict.txt / log-git-diff-check.txt |

### git diff --check 说明（如实报告）

- 默认规则下 exit 2，报 `tests/ui-regression.mjs` 4 行 trailing whitespace。经最小复现仓核实：本机 Git for Windows 2.53.0.windows.3 的 `trailing-space` 规则会把「+ 行」行尾的 CR 记为 trailing whitespace（对纯 CRLF 内容、内容未变的行同样触发），并非本批次引入了空格；被改 4 行的 CR 与 HEAD blob、全文件 237 行 CRLF 完全一致（逐字节比对通过）。
- `git -c core.whitespace=cr-at-eol diff --check` exit 0（cr-at-eol 规则显式把行尾 CR 视为合法），输出为空。`frontend/index.html` 在默认规则下亦 exit 0。
- 结论：无真实空白错误；如需严格绿，可在提交时携带 `core.whitespace=cr-at-eol` 或由 Main 侧确认。

## 未完成项

- 无阻塞项。B4「不确定保留」的 AI 助手 CSS 组为有意保留，建议作为 batch10 候选。
