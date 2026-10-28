# BASELINE — DSH-书见 源码基线

本仓库是 **DSH-书见** 项目的独立源码基线，从既有工作台项目 `vivi-workbench` 的**当前真实工作树**复制而来。

本阶段（VAN-61）只做「复制 + 验证 + 建立原始基线」，**不含任何剥离、重构或改名**。

---

## 1. 源仓库

| 项 | 值 |
|---|---|
| 源路径 | `D:\Vanta-pro\工作台` |
| 源 remote | `https://github.com/yrusc9814-web/vivi-workbench.git` |
| 源分支 | `main` |
| 基础 HEAD | `4578ef92445e5b51caa94592545adef386687440` |
| HEAD 提交日期 | 2026-09-27 14:35:10 +0800 |
| HEAD 提交说明 | `feat: finalize AI assistant UX and performance improvements` |
| freeze_timestamp | `2026-10-08T06:30:16Z`（2026-10-08 14:30:16 +0800） |

### 源工作树状态（冻结时点）

源工作树**不是** HEAD 的纯净状态，而是当前真实开发版本：

- tracked 未提交修改：**28** 个文件
- 未追踪条目（展开为文件）：**1343**
- 已暂存：0
- tracked 删除：0

**这决定了本基线的性质**：仅复制 HEAD 会得到无法运行的残缺代码。HEAD 版本对新增模块（`attachments.ts`、`reasoning-wire.ts`、`model-admission.ts`、`ai/providers/` 等）的引用数为 0，而工作树版本已实际引用它们。

因此本仓库内容是：

> **HEAD + 当前有效工作树修改 + 有效新增源码**

而不是「HEAD 的旧版本」。

### tracked 修改清单（28）

```
backend/src/app.ts
backend/src/config.ts
backend/src/modules/ai-assistant/conversation-runtime.ts
backend/src/modules/ai-assistant/pi-adapter/model-backend.ts
backend/src/modules/ai-assistant/pi-adapter/runtime.ts
backend/src/modules/ai-assistant/pi-adapter/types.ts
backend/src/modules/ai-assistant/routes.ts
backend/src/modules/ai-assistant/schema.ts
backend/src/modules/ai-assistant/service.ts
backend/src/modules/ai-assistant/tools/registry.ts
backend/src/modules/ai-assistant/tools/types.ts
backend/src/modules/ai-profiles/schema.ts
backend/src/modules/ai-profiles/service.ts
backend/src/modules/ai/client.ts
backend/src/modules/ai/model-capabilities.ts
frontend/index.html
package-lock.json
package.json
prisma/schema.prisma
tests/ai-conversation-runtime.test.ts
tests/ai-provider-profiles.test.ts
tests/ai-provider-runtime-integration.test.ts
tests/ai-reasoning-frontend.test.mjs
tests/ai-ring-model-save.test.mjs
tests/ai-ring-popover.test.mjs
tests/ai-runtime-picker-frontend.test.mjs
tests/ai-tools.test.ts
tests/pi-adapter.test.ts
```

---

## 2. 快照内容

| 项 | 值 |
|---|---|
| 纳入文件总数 | **328** |
| 其中 tracked | 280 |
| 其中 untracked / 隐藏正式内容 | 48 |
| 总大小 | 9,442,809 bytes（约 9.01 MiB） |
| 逐文件清单 | `manifest-include.txt`（相对路径 / 大小 / SHA-256） |
| 排除清单 | `manifest-exclude.txt` |

### 纳入的未追踪有效内容（48）

- **8 项新增后端源码**（当前工作树代码已直接引用）：
  `ai-assistant/attachments.ts`、`ai-assistant/pi-adapter/reasoning-wire.ts`、
  `ai-assistant/reasoning-knowledge.ts`、`ai-assistant/reasoning-knowledge-data.ts`、
  `ai-assistant/tools/web.ts`、`ai/model-admission.ts`、
  `ai/providers/model-declarations.ts`、`ai/providers/provider-declaration-cache.ts`
- **3 个正式 Prisma migration**：
  `20260928120000_add_ai_thinking_level`、
  `20260929120000_add_ai_message_attachments`、
  `20260930120000_add_provider_model_capability`
- **20 个正式测试**（`tests/*.test.ts` / `*.test.mjs`）
- **2 个正式验收脚本**：`ai-attachments-acceptance.mjs`、`ai-image-attachments-acceptance.mjs`
- **8 份正式 docs 证据文档**（attachment / reasoning / provider capability evidence）
- **7 项被源仓库 `.gitignore` 隐藏的正式内容**（见下节，必须纳入才能构建）

### ⚠ 源仓库 `.gitignore` 缺陷：隐藏的正式源码（重要发现）

源仓库 `.gitignore` 使用了**未锚定**的模式，导致部分**真实源码**在源仓库中
**同时不出现在 `git ls-files` 与 `git status`**——即既不是 tracked 也不是 untracked。
任何仅基于 Git 状态列举文件的复制流程都会静默漏掉它们。

| 被隐藏内容 | 隐藏规则 | 后果 |
|---|---|---|
| `backend/src/modules/books/`（6 个 .ts） | 未锚定 `books/` | **漏掉则 typecheck 直接失败**：`app.ts`、`book-import/{epub,service,text}.ts` 都 import 它 |
| `tests/credentials-vault-v2.test.ts` | 未锚定 `*credentials*` | 正式测试缺失（vitest include 会匹配到） |
| `work/.../credential-persistence-results.json` | 未锚定 `*credential*` | closeout4 验收证据缺失 |

本基线已把这 8 项全部纳入，并在新仓库 `.gitignore` 中**改为锚定写法**
（`/books/`、末尾白名单），从根上消除同类问题。这是唯一一处对源 `.gitignore` 的实质修改，
且**只发生在新仓库**；源仓库零改动。

### 不包含（明确排除）

- ❌ 旧数据库与备份（`prisma/workbench.sqlite`、`*.sqlite*`、`*.db`）
- ❌ 用户数据（`books/`、`books0--副本/`、`work/books-import-staging-*/`、`data/imports/`、`data/ai-attachments/`）
- ❌ 敏感文件（`.env`、`ai-config.json`、凭据材料、疑似含令牌的 `.tmp-*`）
- ❌ 运行态文件（`backups/`、`data/`、`test-results/`、`.finch/`、`node_modules/`、`dist/`、全部 `.tmp-*`）
- ❌ 项目历史考古资料（根目录 27 份历史报告、14 个一次性审计脚本、PNG 设计图、`prisma/books.prisma.part`）

详见 `manifest-exclude.txt`。

---

## 3. 复制完整性证据

### 双向哈希校验（按磁盘原始字节）

源仓库 `core.autocrlf=true`，因此哈希**按磁盘原始字节**计算，不经过 Git 规范化。

| 校验 | 方法 | 结果 |
|---|---|---|
| A（复制前源端） | 对全部 328 个纳入文件计算 SHA-256 | 基准 |
| B（复制后源端重算） | 复制完成后重算源端 SHA-256 | **0 处漂移** |
| C（新仓库端） | 对新仓库同路径文件计算 SHA-256 | **328/328 与 A 完全一致** |

结论：**复制期间源工作树未发生变化，快照可信；复制为逐字节精确复制。**

### 复制方式

按「明确纳入清单」逐文件 `copyFileSync` 复制，**不做**目录整体 copy。
未经过任何编码转换、换行转换或文本处理。

### 完整性交叉审计

除逐文件哈希外，另做了**与 Git 无关**的磁盘全量枚举审计：
遍历 `backend/ frontend/ scripts/ prisma/migrations/ tests/ docs/ work/` 下所有真实文件，
与纳入清单求差集。结果：差集仅剩 41 个文件，全部是**人工裁决明确排除**的
E 类一次性脚本（`tests/phase-b-*`、`tests/analyze-*`、`work/tmp-*` 等），
**无任何遗漏**。该审计正是发现上述 `.gitignore` 隐藏源码的手段。

### 纳入文件可提交性

对全部 328 个纳入文件执行 `git check-ignore`：**0 个被忽略**。
（源仓库中 `backend/src/modules/books/` 等 8 项会被忽略，新仓库已修正。）

---

## 4. 环境

| 项 | 值 |
|---|---|
| Node | v24.15.0（package.json 要求 `>=20.18.1`） |
| npm | 11.12.1 |
| 平台 | win32 10.0.26200 x64 |

---

## 5. 数据隔离声明

本仓库**不迁移任何旧工作台数据**：

- 未复制 `prisma/workbench.sqlite`
- 未导入旧学习记录 / 旧 Books / 旧附件
- 验证使用**全新空测试数据库**，由本仓库自己的 migration 建立
- 数据库路径属于本仓库，不指向 `D:\Vanta-pro\工作台`

新建数据库实测：28 个 migration 全部成功，45 张业务表全部为空
（唯一一行 `ai_provider_state` 是 migration 自带的设备单例，非迁移数据）。

`.env` 中显式覆盖了凭据路径（`CREDENTIAL_FILE_PATH` 等）指向本仓库 `.local-state/`，
避免默认路径读取源工作台的 AI 配置。

---

## 6. 验证结果（VAN-61 实测）

| 验证项 | 命令 | 结果 |
|---|---|---|
| 依赖安装 | `npm ci` | ✅ 258 packages，lockfile 未改动 |
| Prisma 校验 | `npx prisma validate` | ✅ schema valid |
| 数据库迁移 | `npm run db:migrate` | ✅ 28 migrations applied，全新空库 |
| 类型检查 | `npm run typecheck` | ✅ exit 0 |
| 构建 | `npm run build` | ✅ exit 0，产出 `dist/backend/src/server.js` |
| 单元测试 | `npm run test:unit` | ✅ **1062 passed / 10 skipped / 0 failed** |
| 数据库测试 | `npm run test:db` | ✅ 5 passed |
| 后端启动 | `PORT=3310` | ✅ health ok，DB 指向本仓库 |
| 前端启动 | `PORT=4274 API_PORT=3310 node scripts/acceptance-serve-frontend.mjs` | ✅ HTTP 200 |
| 读书会入口 | Playwright 真实浏览器 | ✅ 入口存在、可点击、页面渲染、0 页面错误 |
| TXT 导入 | `POST /books/import` | ✅ completed，6 章 / 5 证据块 |
| 证据构建 | `GET /books/:id/evidence` | ✅ 5 条证据可读 |
| 书架可见 | `GET /learning/practice-books` | ✅ 测试书出现在书架 |
| AI 端到端 | — | ⚠ **未验证：缺少独立安全凭据**（见第 7 节） |

测试说明：`tests/books-live.test.ts`（3 项）需 `LIVE_BOOK_PROVIDER_TESTS=1`，按项目设计跳过。

---

## 7. 当前已知问题（源自源项目，本阶段只记录不修复）

1. **基线不可从 SHA 重现**：源工作树长期不干净且复制期间仍可能被外部进程写入；本基线以 `freeze_timestamp` + 双向哈希作为可信锚点，而非以某个 Git SHA 重现。
2. **源仓库 `.tmp-*` 未被 `.gitignore` 覆盖**：源仓库中 `.tmp-*`、疑似含令牌的临时文件不在忽略范围内，若在源仓库执行 `git add -A` 会被暂存。**本仓库已在 `.gitignore` 中封堵**（`.tmp-*`、`backups/`、`data/`、`test-results/` 等）。
3. **源仓库 `.gitignore` 未锚定模式隐藏真实源码（本阶段最重要发现）**：未锚定的 `books/` 与 `*credentials*` 使 `backend/src/modules/books/`（6 个 .ts）、`tests/credentials-vault-v2.test.ts`、closeout4 凭据证据共 8 项**既不在 `git ls-files` 也不在 `git status`**。仅靠 Git 状态枚举的复制会静默漏掉，导致副本 typecheck 直接失败。本仓库已纳入全部 8 项并改为锚定写法。**建议源仓库后续自行修正该规则**（本阶段按纪律未改源仓库）。
4. **`package-lock.json` 部分新条目使用 npmmirror 镜像**：源项目 lockfile 中部分条目指向 npmmirror。本阶段按原样保留，不做重新生成；`npm ci` 实测可正常安装。
5. **`.env` 未 tracked**：源仓库 `.env` 仅含 `DATABASE_URL`，未纳入版本控制；本仓库提供 `.env.example`，需本地自行创建 `.env`（本仓库已创建本地 `.env`，含隔离路径覆盖，未入库）。
6. **前端为单文件架构**：`frontend/index.html` 含大量内联 JS，属当前正式结构，本阶段不拆分。
7. **源仓库存在重复测试文件**：根目录 `learning-evidence-verifier.test.ts` 与正式 `tests/` 版本重复，已按裁决排除。
8. **测试需独占数据库**：`tests/tasks-cutover.test.ts` 含「正式库 mtime 零写入」护栏；若同时运行开发服务器会因真实写入而失败。这是测试设计使然，非缺陷——验证时必须先停服务再跑测试。

---

## 8. 当前未验证项

- **AI 链路端到端**：本仓库**未复制**源工作台的 AI 凭据。缺少独立安全凭据时，AI 相关端到端验证标记为「未验证：缺少独立安全凭据」。`tests/ai-image-attachments-acceptance.mjs` 在无凭据时会明确跳过，不会伪报成功。
- **AI 附件验收脚本的部分断言**：`tests/ai-attachments-acceptance.mjs` 实测 13 passed / 13 failed，全部 13 项失败均为 `CONVERSATION_RUNTIME_NOT_CONFIGURED`（会话未配置 AI 服务），根因同样是「未复制凭据」。该脚本其余断言（上传、类型白名单、空文件、草稿删除、图片 extracted_text 为 null 等）全部通过。补齐独立凭据后可复跑确认。
- 其余验证项结论见 VAN-61 最终执行报告。

---

## 9. 阶段边界

本仓库当前是**完整工作台源码副本**，仍包含读书会（书见）以外的其他模块。

> **VAN-62 才做剥离**：删除工作台其他模块、只保留书见模块。VAN-61 期间不提前执行任何剥离、改名或重构。

---

## 10. 证据文件

| 文件 | 内容 |
|---|---|
| `BASELINE.md` | 本文件 |
| `manifest-include.txt` | 320 个纳入文件：相对路径 / 字节大小 / SHA-256 |
| `manifest-exclude.txt` | 排除模式、分组统计、人工裁决明细、敏感文件处理 |
