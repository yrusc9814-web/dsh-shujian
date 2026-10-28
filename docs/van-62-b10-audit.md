# VAN-62 B10 — 全仓残留审计报告

- 仓库：`D:/Vanta-pro/dsh-shujian`
- 分支：`van-62/isolate-shujian`
- HEAD：`f3cbbe24a070264c5feab9321f1a174d4f660162`（batch 9: unify product identity as Shujian and remove dead page state）
- 审计日期：2026-10-09
- 工作区状态：clean（`git status --porcelain` 为空，审计开始与结束均验证）
- 审计模式：只读检索 + 本报告，未修改任何源码/测试/配置，未运行测试套件，未触碰原 `D:/Vanta-pro/工作台`、真实凭据与旧 SQLite。

---

## 1. 审计方法

对以下运行面做全文正则检索（`grep -rniE`，Windows Git Bash）：

- `backend/src`（全部 `.ts`）、`frontend/index.html`、`scripts/`（`.mjs`/`.ts`）、`tests/`（`.ts`/`.mjs`）、`package.json`、`package-lock.json`、`.env`、`.env.example`、`prisma/schema.prisma`、`prisma/migrations/`（29 条迁移 + lock）
- 检索词族：`Water*/WaterRecord/WaterReminder/WaterSettings/WaterDayOverride`、`Task/DailyReview/WeekReview`、`AiProject/AiConversation/AiMessage/AiSoul/AiMessageAttachment`、`water/weather`、`task/todo/daily-plan/weekly/news/tips`、`assistant/Assistant`、`SheepWorkbench/workbench/工作台/sheep_*`、`soul/conversation`、端口 `3000/4174/3310/4274`、已删 direct 依赖名
- 对每处命中回读上下文（`sed -n` / `Read`）判定消费关系：CSS 规则逐一对照 JS/DOM 生成点；测试引用逐一确认是"断言已删不可达"还是"活代码 import"；dist 产物用文件时间戳 + 动态入口 import 图判定新旧。
- Prisma 层：`grep -E "^model"` 枚举模型清单并比对 12 个已删模型名；迁移链目录枚举 + `20261009000000_isolate_shujian/migration.sql` 全文回读。
- 依赖层：`package-lock.json` 用 node 脚本做依赖图反向追溯（谁依赖 ipaddr.js / gaxios / google-auth-library）。

## 2. 分类标准

| 类别 | 定义 | 处置 |
| --- | --- | --- |
| A | 活代码残留：运行面中仍被执行/加载、指向已删业务域的代码、路由、依赖、配置 | 必须逐处报告 |
| B | 历史/注释/档案：注释说明、归档文档、迁移历史建表语句、测试对"已删不可达"的断言、过期构建产物 | 预期允许，归档说明 |
| C | 与书见共享同名：`task`/`weekly`/`news` 等通用词命中但语义属于书见学习域（如导入任务、周趋势统计） | 说明即可 |

---

## 3. 结论（先行）

**运行面无 A 类待删业务残留。** backend/src、frontend、scripts、tests、package.json/lock、prisma schema、迁移链、运行入口均未发现指向已删业务域的活代码。全部命中归入 B/C 两类，逐处清单见第 5～9 节。

另报告两处**边界外可删候选**（不属于 A 类，留给 Main 裁决，本审计未删）：

1. `dist/` 过期构建产物（git 忽略，物理仍在）：含 batch 1-7 清理前的旧编译输出。
2. `frontend/index.html` 小羊助手死 CSS：约 200 行零 DOM 消费者（详见第 7 节）。

---

## 4. 逐域审计

### 4.1 backend/src

已删 Prisma 模型名（Water*/Task/DailyReview/WeekReview/AiProject/AiConversation/AiMessage/AiSoul/AiMessageAttachment）在 `backend/src` 全部 `.ts` 中 **零命中**（`grep -rnE` 无输出）。

`backend/src/modules/users/service.ts` 中的 `tasks/dailyReviews/weekReviews/waterRecords`（:62-65、:5）是**有意保留的响应形状兼容键**：固定 0、不查询已删域模型、不参与 `hasUserData` 判定，注释明确说明（:5）。归 **B**（保留契约，非活残留）。

`backend/src/modules/ai-assistant/` 目录**未整体删除**，而是按 `docs/van-62-b5-assistant.md` 的保留契约仅保留 4 个共享文件：

- `pi-adapter/types.ts` — `WorkbenchAiRuntimeConfig`/`PiCapabilityContext`/`ProfileRuntimeResolver`/`ProfileRuntimeSnapshot`，生产消费者：`learning/routes.ts`、`learning/training-pool/{service,ai-config}.ts`
- `pi-adapter/model-backend.ts` — `ai-profiles/service.ts` 的 side-effect import（catalog 注册生产加载链）
- `pi-adapter/reasoning-wire.ts` — `ai/client.ts:10` 的原生推理协议修正
- `reasoning-knowledge-data.ts` — `ai/model-capabilities.ts:18` 能力查表数据

聊天产品层 17 文件（routes/stream/service/schema/conversation-runtime/context-budget/trace/attachments/reasoning-knowledge、pi-adapter runtime/event-adapter/tool-adapter/index、tools/*）已删；对已删文件的路径引用（`ai-assistant/routes|stream|service|...`）在 backend/src/tests/scripts/frontend 中零命中，仅 `credentials/connection-probe.ts:39` 注释提及"ai-assistant/service 同口径"（B，注释性历史说明）。`WorkbenchAiRuntimeConfig` 等 Workbench 前缀类型名是命名残留（非行为残留），属于保留契约的既有命名，未在本批范围内。

### 4.2 路由面

`backend/src/app.ts` 注册的路由模块：book-import、health、learning、books、credentials、ai-profiles、users。路由前缀枚举：`/books /evidence /health /inspirations /knowledge /learning /ready /reviews /users /v1/ai /v1/credentials`。无 `/water/*`、无 `/v1/weather/*`、无 assistant 聊天路由。`/reviews` 系列是 learning 模块的复习（ReviewItem）端点，与已删 WeekReview/DailyReview 无关（C）。

### 4.3 prisma/schema.prisma

- `^model` 枚举 = **33 个模型**，与预期一致；清单中无任何已删模型。
- 已删模型名/表名在 schema 中零命中（含注释层：无 water/工作台字样）。
- 迁移链 = **29 个目录**（不含 migration_lock.toml），最新 `20261009000000_isolate_shujian` 为纯 DROP 12 表（ai_message_attachments/ai_messages/ai_conversations/ai_projects/ai_souls/water_records/water_reminders/water_settings/water_day_overrides/tasks/daily_reviews/week_reviews），无新表、无列改写。历史迁移（`20260805000000_add_water_reminders`、`20260812000000_add_tasks_and_reviews`、`20260825/0904/0910/0918/0928/0929` 的 ai 系列）中的建表语句按约定 **B 类允许**（迁移链不可改写）。

### 4.4 package.json / package-lock.json

- name = `shujian`；direct deps 9 项（@earendil-works/pi-ai、@fastify/cors、@fastify/multipart、@prisma/client、dotenv、fastify、htmlparser2、yauzl、zod）、devDeps 9 项（@types/node、@types/yauzl、fastify-plugin、playwright、prisma、tsx、typescript、vitest、yazl）。7 项已删 direct 依赖在 root deps/devDeps 中零命中。
- `ipaddr.js` 仅作为 `@fastify/proxy-addr`（fastify 传递依赖）的依赖存在于 lock（:1159），反向追溯确认依赖链 `fastify → @fastify/proxy-addr → ipaddr.js`，已知正确。
- lock 中出现 `gaxios`/`google-auth-library`/`gcp-metadata`：反向追溯为 `@earendil-works/pi-ai → @google/genai → google-auth-library → gcp-metadata/gaxios`，是**保留依赖的 transitive**，非残留。
- scripts 全部指向现存文件：`tsx watch backend/src/server.ts`、`node scripts/serve-frontend.mjs`、`tsc`、`prisma validate/generate/migrate deploy`、`tsx scripts/acceptance-readiness.ts`、vitest 现存测试、`node tests/ui-regression.mjs`。无指向已删文件的 script。

### 4.5 运行入口物理独立性

- `backend/src/config.ts`：默认 `PORT=3310`、`CORS_ORIGIN=http://127.0.0.1:4274`、`DATABASE_URL=file:./shujian.sqlite`、`CREDENTIAL_FILE_PATH=<root>/.local-state/ai-config.json`、import 目录 `<root>/data/imports`。无 3000/4174 默认值；:28/:35 两处提及 3310/4274、`%APPDATA%\SheepWorkbench` 均为**防回归注释**（B）。
- `backend/src/project-root.ts`：向上找 `package.json + prisma/schema.prisma` 定位真实仓库根，不依赖包名、不依赖 cwd，无外项目路径引用。
- `backend/src/db/database-url.ts`：相对 `file:` URL 以仓库根 `prisma/` 为基准解析为绝对路径（Windows `file:C:/...` 语义），任意 cwd 启动不误读外项目。
- `scripts/serve-frontend.mjs`：默认 4274（前端）、API 3310，根目录从文件位置上溯，零第三方依赖。无 3000/4174。
- `.env.example`：`PORT=3310`、`CORS_ORIGIN=http://127.0.0.1:4274`、`DATABASE_URL=file:./shujian.sqlite`，凭据/导入注释明确"不会落到 AppData"。无 SheepWorkbench、无 3000/4174。
- `.env`（本地、不入版本控制）：`DATABASE_URL=file:./shujian.sqlite`、`PORT=3310`、`CORS_ORIGIN=http://127.0.0.1:4274`、`CREDENTIAL_FILE_PATH=D:/Vanta-pro/dsh-shujian/.local-state/ai-config.json`、`IMPORT_STORAGE_DIR=D:/Vanta-pro/dsh-shujian/data/imports` — 全部指向本仓库内路径，无原工作台依赖。

### 4.6 端口 3000 / 4174 命中归类

- `backend/src/config.ts:28`：注释（B）。
- `books/schema.ts:29` `max(3000)`：出版物年份上限（C）。
- `frontend/index.html` :1326/:2211/:2241/:2245/:2248：toast 延时与轮询间隔 `setTimeout(...,3000)`（C）。
- `tests/*.ts` 中 `http://127.0.0.1:4174`：仅作为 **CORS origin 字符串字面量**用于 `@fastify/cors` 断言（不 bind、不监听 4174），如 `ai-provider-profiles.test.ts:145-797`、`ai-provider-catalog.test.ts:266-452`、`ai-connection-test.test.ts:38` 等（C，测试基线字符串；语义为"源前端旧 origin 不得被默认放行"的对照值）。
- `tests/ui-regression.pre-phase3/4/5-*.mjs`：历史快照脚本 route 到 `http://127.0.0.1:3000/**`（B，档案性 pre-phase 快照，非现行 test:ui 入口）。
- 现行 `tests/ui-regression.mjs` 自起 4175 端口做页面服务，与 3000/4174 无关。

### 4.7 tests

tests 中所有 water/weather/task/assistant 命中均为以下三类之一：

- **对"已删不可达"的断言**（预期允许，B）：`backend-db.test.ts:247-279`（15 个 `/water/*` 请求全部断言不可达）；`ui-regression.mjs:153-166`（E 节：断言 daily/todo/weekly/tips/news/water/weather/robot/aiFull/weatherTab/soulTab 等入口全部不存在，任一存在即 fail）；`ai-provider-frontend.test.mjs:924/:947`（S14.7/S15.1：断言 `#robot/#aiFull/#chatInput/#chatBody/#chatSend` 不存在、legacy-migration 端点不被前端调用）；`users-identity-probe.test.ts:103`（DELETED_DOMAIN_KEYS 断言）；`request-json.test.ts:6`（注释）。
- **测试 mock 的假端点**（B）：`ui-regression.mjs:102`、`ai-provider-frontend.test.mjs:128` 的 `/v1/weather/status` mock——页面若残留天气调用会被假端点接住，实际是"如果有人复活天气调用则便于发现"的哨兵；配套 :159-163 的 `water/weather/weatherTab` 探针同属哨兵断言。
- **测试基础设施临时目录命名**（C）：`sheep-workbench-*`、`workbench.sqlite`（tmpdir 内临时库）、`sheep-*-` 前缀——全部在 `tmpdir()` 中，绝不触碰正式库（各文件头注释明确）。
- **保留契约的引用**（C）：`WorkbenchAiRuntimeConfig`/`ProfileRuntimeResolver` 的 import（d-failure-terminals、pi-reasoning-wire、pi-adapter、ai-frozen-reasoning-source、ai-provider-runtime-integration 等）——类型来自保留的 `pi-adapter/types.ts`，是 b5 契约而非残留。

### 4.8 前端 frontend/index.html

#### 4.8.1 死 CSS（可删候选，本审计未删）

小羊助手（Assistant 聊天）身份批次保守保留的 CSS，经逐类 DOM 消费者排查确认**零 DOM 消费者**：

- `.ai-assistant-*` 全家族（:356-374、:630-637、:934-941、:951）：sidebar/section-toggle/project/conversation/empty/main/mask 等。`grep class=`、JS 模板串、`querySelector` 均无命中；仅 :951 字体族选择器组仍引用 `.ai-assistant-conversation/.ai-assistant-empty`（死选择器组员，无副作用）。
- `.af-*`（:375-386、:523、:576、:605-606）：af-head/af-page/af-sp/af-btns/af-body/af-body-in/af-welcome/af-foot/af-foot-in。零 DOM 生成点。
- `.robot*`（:341-344、:522、:556、:573-574、:576、:640、:642）：robot/robot::before/robot-shell/robot-inner/robot-igniting。静态 HTML 与 JS 模板均无 `robot` 节点；`body.ai-open/.sidebar-open/.settings-open/.modal-open .robot` 规则的死因是 `.robot` 本身不存在。
- 助手开屏动画组（:797-806、:984）：`.ai-open-bloom`、`@keyframes aiBloom/aiBloomClose/aiBloomFade`、`.ai-fullscreen`（:353-355、:604、:642、:804、:806、:984）——`ai-open` class 无任何 JS 写入点，`#aiFull` DOM 已删（ui-regression.mjs:162 断言其不存在且通过）。
- `#aiConversationTitle`：仅 :3465 注释提及，DOM/JS 无该元素（B）。
- 合计死规则行（去重）约 **77 行源码行**（含 4 个 keyframes 与多行长规则行，折叠后 CSS 规则数约 200 条，与身份批次"约 200 行"的保守估计一致）。
- **保留项**（有活消费者，勿随删）：`.ai-svc-*`（AI 服务设置双栏，:461-465 起数百条规则 + :1064-1071 静态 DOM + aiSvcEditor 全套 JS）；`.ai-mode/.ai-note/.ai-send` CSS 仍在（:245-260），其中 `.ai-mode/.ai-note` 的 DOM 已随助手剥离无消费者、`.ai-send` 亦无消费者——同属可删候选，但与 .ai-svc 命名前缀相邻，删除时须逐一区分。

`updateAiMode()`（:3215）是有意的空函数收口点：调用点仍在（:3909/:3929/:4353/:4369/:4385/:4818/:4825），注释明确"不再投影到任何已移除的聊天 DOM"（B，活代码但设计如此）。

#### 4.8.2 已清理确认

- `data-page` 仅剩 `books`（:1003）；daily/todo/weekly/tips/news/water 页面标识零残留（ui-regression E 节作断言守护）。
- `/v1/weather`、`/water`、`/ai/soul` 等前端真实调用零残留（仅 ui-regression mock 哨兵与 :3212 注释）。
- PAGES/weather state：batch 9 已删（HEAD 提交信息即 "remove dead page state"），本轮复核无残迹。

#### 4.8.3 Legacy localStorage 键（运行兼容层，B/C）

- `sheep_workbench_data`（:1099 STORAGE_KEY）、`sheep_workbench_identity_v1`（:1210 IDENTITY_KEY）：书见前端**当前生效**的 localStorage 主键。键名保留旧前缀是为不丢弃既有用户本地数据（改名会使用户书架/笔记丢失）。归 C（书见在用的存储键，名字含历史前缀；若未来做迁移属产品决策，非本批残留）。
- `sheep_practice_api_base`（:1865）、`sheep_practice_generating`（:1129）：同上，现用键。
- `sheep_wb_ai_key`（:3355）：`localStorage.removeItem` **迁移清理逻辑**——把旧浏览器存储中的 API Key 迁入安全存储后删除旧键，属一次性迁移代码（B）。
- `sheep_wb_welcomed`（:4831）：欢迎弹窗一次性标记，现用（C）。

#### 4.8.4 前端本地数据结构兼容键（B/C）

- `DB` 初始形状（:1105）与 sanitize 白名单（:3290）保留 `dailyPlans/weeklySummaries/aiTips/newsItems/aiReads/backups` 六个空数组键：目的是**读取既有用户 localStorage 时不丢字段**（sanitize 只归一已知键）。其中 `dailyPlans`→`normalizeTask`（:3291→:3387）仍会在读取时归一旧任务数据。
- 活消费者仅两处，均属书见读书会栏目：`DB.weeklySummaries.find(s=>s.type==='bookClub')`（:1635 读书会讨论卡渲染、:3089-3090 讨论信息保存）。即 `weeklySummaries` 数组当前承载"读书会讨论信息"这一书见栏目数据。
- `dailyPlans/aiTips/newsItems/aiReads/backups` 五键**无任何读写消费点**（仅初始空数组与 sanitize 归一），属"兼容键占位"（B，与 users/service.ts 的兼容键同构；删键会影响 sanitize 对旧数据的字段保留，属 Main 裁决范围）。
- `.task/.task-list/.t-acts/.t-title/.t-body/.t-desc/.t-meta` CSS（:183-194、:521、:584、:597-598、:627）有**活消费者**：书架卡片（:1806、:2833）与 v3 训练卡（:2381/:2441/:2493）复用 `class="task"` 作卡片容器（C，共享同名的书见侧复用，非工作台任务域残留；`.task.done` 规则无消费者但与 :186 同族）。
- 日历/周统计族 CSS `daily-date-bar/daily-date-nav/date-nav-btn/date-cur/daily-status/daily-progress-bar/daily-grid/quick-add/daily-timeline/weekly-stats/side-progress-*/date-bar/daily-count-row/reminder-note/settings-key-state`：多为**死规则或仅局部复用**。活命中仅：`.daily-grid`（:2003 月报布局复用）、`.side-foot img`（:4796 applyStaticImages）。其余在 :573/:576/:622/:627/:640 的规则无 DOM 生成点，可并入死 CSS 候选清单（同属 Main 裁决）。
- `.note` 族（:218-223）有活消费者（读书笔记，:3095 起），不属候选。
- `empty-d`（.empty 内文案）有活消费者（:1460/:1461/:1591 等）。

### 4.9 scripts

- `serve-frontend.mjs`：见 4.5，无残留。
- `acceptance-readiness.ts`：只探测 3310/4274（:143-145、:187），无已删域引用。
- `tests/key-leak-check.mjs`：route 3310 mock，无残留。

### 4.10 dist/（边界外发现，git 忽略产物）

`dist/` 为过期构建产物（`git check-ignore` 确认 IGNORED，`git ls-files dist` 为空）。物理磁盘上并存两代输出：

- **新入口**（2026-10-09 23:29，batch 7+ 产物）：`dist/backend/src/app.js` 只 import 8 个现存模块（ai/ai-profiles/book-import/books/credentials/health/learning/users），无 water/tasks/assistant 路由注册；`dist/backend/src/config.js` 与源码同步（含 VAN-62 收口注释）。
- **旧残留目录**（2026-10-08 14:44 batch 1-7 之前的产物）：`dist/backend/src/modules/{water,tasks}/` 整目录、`dist/backend/src/modules/ai-assistant/` 的清理前 17 文件（routes.js/stream.js/service.js/schema.js/conversation-runtime.js/context-budget.js/trace.js/attachments.js/tools/ 等，`stream.js` 内含旧 4174 CORS 默认）。这些文件**不被新入口 import，不可达**，仅是未清理的编译垃圾。

分类：**B**（过期构建产物，非运行面源码；`npm run build` 全量重建 `tsc` 输出即消）。建议（供 Main 裁决）：执行一次 `rm -rf dist && npm run build` 或直接删除 `dist/`；本审计未动。

---

## 5. 统计

| 域 | A 类 | B 类 | C 类 |
| --- | --- | --- | --- |
| backend/src | 0 | 4（users 兼容键、config 防回归注释、connection-probe 注释、保留 pi-adapter 契约命名） | 1（/reviews learning 域） |
| prisma schema/迁移 | 0 | 8+ 历史迁移建表（water/tasks/ai 系列 + isolate_shujian DROP 本身） | 0 |
| package.json/lock | 0 | 0 | 2（ipaddr.js transitive、google 系 transitive） |
| 运行入口（config/project-root/database-url/serve-frontend/.env.example/.env） | 0 | 2（config.ts 两处防回归注释） | 0 |
| tests | 0 | 多处（water 不可达断言、UI 入口哨兵、weather mock 哨兵、pre-phase 档案快照、workbench.sqlite 临时库） | 多处（sheep-* tmpdir 命名、4174 origin 字面量、Workbench 契约类型 import） |
| frontend/index.html | 0 | 死 CSS 约 77 源码行（.ai-assistant-*/.af-*/.robot*/aiBloom/ai-fullscreen）、5 个无消费 DB 兼容键、sheep_wb_ai_key 迁移代码、#aiConversationTitle 注释、updateAiMode 空实现 | sheep_* 现用存储键、.task 卡片复用、.daily-grid/.side-foot 局部复用 |
| scripts | 0 | 0 | 0 |
| dist/（边界外） | 0 | 旧编译产物目录（water/tasks/清理前 ai-assistant，不可达） | 0 |

**A 类清单：无。**

## 6. 留给 Main 裁决的可删候选（本审计均未删）

1. `dist/` 过期构建产物（含 `dist/backend/src/modules/{water,tasks}/` 与清理前 `ai-assistant/*.js`）：删除或全量重建即可消除；git 忽略，无版本影响。
2. frontend 死 CSS（约 200 条规则 / 约 77 源码行）：`.ai-assistant-*`、`.af-*`、`.robot*`、`.ai-fullscreen`、`.ai-open-bloom` + `aiBloom*` keyframes、`.robot-igniting`；同族可一并评估的还有无消费者的 `.ai-mode/.ai-note/.ai-send`、`.task.done`、以及 :573/:576/:622/:627/:640 中的日历/周统计死规则。删除时须避开有活消费者的 `.ai-svc-*`、`.note`、`.task/.t-*`（书架/训练卡复用）、`.daily-grid`、`.side-foot`。
3. `DB.dailyPlans/aiTips/newsItems/aiReads/backups` 五个无消费兼容键（读取旧 localStorage 时的字段保留语义，删除影响兼容面，属产品/数据决策）。
4. `WorkbenchAiRuntimeConfig` 等 Workbench 前缀类型命名（保留契约既有命名，改名涉及多文件纯机械替换，非本批范围）。

## 7. 审计局限

- 未运行测试套件、未启动服务（任务约束）；"测试断言已删不可达且通过"依据是断言文本方向（存在即 fail），其当前通过性由 batch 1-9 各批验收保障。
- `.env` 值仅做键名/形状核对（含敏感路径已按仓库内路径确认），未读取任何凭据内容。
- `dist/` 判定基于文件时间戳 + `app.js` import 图，未逐文件反编译比对。

## 8. 工具接口错误

无。全部 grep/sed/git/node 检索按预期返回；`grep` 零命中处均已用 `echo EXIT:$?` 或空输出显式确认。
