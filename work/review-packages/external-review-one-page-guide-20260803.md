# 小羊咩咩个人工作台：外部审核一页式指引

## 1. 项目目的

这是一个本地优先的个人工作台，包含两部分：

- 浏览器侧工作台：每日计划、待办、本周总结、AI 技巧、旧阅读记录、热点、浏览器内部备份与导出。
- 本机后端读书会链路：本地 TXT/EPUB 导入、书籍/章节/证据、每日练习、主观评分、错题复习、每日灵感、月报。

本项目当前审核重点不是“新功能设计”，而是：

- 数据边界是否清晰；
- 前后端持久化是否各归其位；
- 备份、导出、清空、重置语义是否准确；
- 正文证据、练习、评分、灵感、月报链路是否基于本地正式数据；
- API Key 是否与浏览器业务数据隔离。

## 2. 你需要先知道的边界

### 浏览器数据

保存在前端 localStorage 主键 `sheep_workbench_data` 中。

包含：
- 每日计划 / 待办 / 本周总结
- AI 技巧库
- 浏览器旧阅读记录 / 笔记 / 金句
- 时事热点与本地解读
- 浏览器内部备份

不包含：
- 正式 SQLite 读书会数据
- 导入原始 TXT/EPUB 文件
- API Key

### API Key 与 AI 配置

- API Key 不应进入浏览器业务 JSON、浏览器备份或导出文件。
- 后端正式 AI 配置由本机 JSON 文件保存，状态接口只应暴露 `hasKey` 和脱敏尾部，不返回完整密钥。

### 正式读书会数据

由后端 SQLite 保存，包含：
- 导入书籍、版本、章节、正文 evidence
- Knowledge Point
- 每日练习与答题
- 主观评分记录
- 错题复习
- 每日灵感
- 学习历史与月报

### 原始导入附件

TXT/EPUB 原始文件及其副本不在浏览器数据里，位于独立导入目录，由后端存储层管理。

## 3. 建议审核顺序

### A. 先看前端边界与文案

重点文件：
- `frontend/index.html`
- `tests/ui-regression.mjs`

重点确认：
- 设置页关于“备份 / 导出 / 清空 / 重置”的说明与真实行为一致。
- “读书会”页中旧阅读记录与正式学习链路没有混淆。
- API Key 的隔离文案和交互与实际一致。
- 浏览器数据损坏时不会静默污染原数据。

### B. 再看后端数据落点与契约

重点文件：
- `backend/src/config.ts`
- `backend/src/modules/credentials/store.ts`
- `backend/src/modules/credentials/routes.ts`
- `backend/src/modules/book-import/storage.ts`
- `backend/src/modules/book-import/service.ts`
- `backend/src/modules/learning/routes.ts`
- `backend/src/modules/learning/service.ts`
- `prisma/schema.prisma`

重点确认：
- `credentialFilePath`、`databaseUrl`、`importStorageDir` 三类数据路径互不混淆。
- API Key 状态脱敏、空 Key 保留旧值、原子写入是否成立。
- 导入目录是否做了路径约束、生成安全文件名、防覆盖处理。
- 练习 / 评分 / 灵感 / 月报是否都严格绑定已入库正文证据。

### C. 最后对照回归与验收证据

重点文件：
- `tests/backend-db.test.ts`
- `tests/book-import-api.test.ts`
- `tests/daily-practice-api.test.ts`
- `tests/monthly-report-api.test.ts`
- `tests/book-import-epub.test.ts`
- `work/final-acceptance/closeout4-20260803-204800/final-report.md`
- `work/final-acceptance/closeout4-20260803-220900/runtime-summary.md`

重点确认：
- 浏览器重启、静态服务重启、后端重启后的数据保留是否已有证据。
- TXT 导入到 evidence、练习、评分、错题、灵感、月报链路是否有隔离验收结果。
- 哪些项目已经通过，哪些仍明确写成“未执行 / 未完成”，没有伪造通过。

## 4. 前端页面重点

前端主文件为 `frontend/index.html`。建议重点看：

- 设置页：备份、备份管理、导出、清空当前栏目、重置浏览器工作台数据、AI 配置说明。
- 读书会页：
  - 导入与书籍列表
  - 每日练习
  - 每日灵感
  - 错题复习
  - 掌握情况
  - 月报
- 浏览器旧阅读记录模块：确认它只是旧模块，不等同于正式学习链路。

## 5. 本次审核最值得回答的 8 个问题

1. 浏览器数据、API Key、SQLite、原始导入附件的边界是否清晰且一致？
2. 设置页文案与真实数据影响范围是否一致？
3. API Key 是否确实不会进入浏览器备份与导出文件？
4. 本地 TXT/EPUB 导入后的正式数据是否只落在后端 SQLite 与导入目录？
5. 练习、主观评分、错题、灵感、月报是否都绑定正式正文证据？
6. 浏览器重置或清空是否不会误删正式 SQLite 数据？
7. 后端凭据与导入存储是否具备基本本地安全约束？
8. 当前验收报告有没有把未执行项目误写成通过？

## 6. 当前已知约束

以下内容在当前项目中应被视为约束，而不是缺陷遗漏被掩盖：

- 不使用真实 Provider、真实 API Key、真实外部书源。
- 不把未实现功能伪造成已实现。
- 若某链路尚无正式 HTTP 能力，应在报告中明确写明，而不是以 fixture 代替生产能力。

## 7. 审核交付建议

请审核人最终输出三部分：

- **确认通过项**：哪些边界、路径和页面行为已经成立。
- **真实问题**：有证据支持的错误、风险或文案/行为不一致。
- **未覆盖项**：当前证据不足、仍需补验但不能直接判错的项目。

如果审核人只做 UI/交互审核，可优先审 `frontend/index.html` 与 `tests/ui-regression.mjs`；如果做完整项目审核，请结合后端模块、Prisma schema 和 `work/final-acceptance` 证据目录一起审阅。
