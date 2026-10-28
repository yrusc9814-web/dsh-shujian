# VAN-62 批次 6：Prisma 最终收口（b6-prisma）

状态：施工完成，本地验证全绿，未提交（等 Main 审核与 checkpoint）。

## 基准与范围

- 基准 HEAD：`2b31b5e835979fccb2793d788f5068b947f646ce`（batch 5 Assistant 剥离 checkpoint），分支 `van-62/isolate-shujian`，接管时 status clean。
- 方案依据：已核准的只读数据库设计（正式边界 PASS；schema/SQL 终态经独立 code-reviewer 审核 PASS：33 models / 12 only-DROP / 10 user relations / FK-safe / 32 unchanged 受保护）。
- 未触碰：历史 migration（前 28 个目录、migration_lock.toml 原样）、BASELINE/manifest、backend-db 契约锚点（`20260824101000`）、frontend/package/config、Main 的 checkpoint/continuation 文档。
- 不迁移旧数据、不从原项目复制库/凭据、不 dbpush、不 reset/clean/restore/checkout、不提交。

## 源码改动

### prisma/schema.prisma（33 models）

删除 12 个 model：

| 域 | models | 对应表 |
|---|---|---|
| 喝水 | WaterSettings / WaterDayOverride / WaterReminder / WaterRecord | water_settings / water_day_overrides / water_reminders / water_records |
| 任务与复盘 | Task / DailyReview / WeekReview | tasks / daily_reviews / week_reviews |
| Assistant 聊天 | AiProject / AiConversation / AiMessage / AiSoul / AiMessageAttachment | ai_projects / ai_conversations / ai_messages / ai_souls / ai_message_attachments |

`User` 上同步删除 10 条关系字段（waterSettings/waterDayOverrides/waterReminders/waterRecords、tasks/dailyReviews/weekReviews、aiProjects/aiConversations/aiSoul）；保留 22 条关系（含 LearningProfile/LearningPreferences），其他字段不变。

保留 33 models：书见全部链（Book/Edition/Source/Chapter/Evidence/KP/Session/Question/Grading/AnswerRecord/Review/Mastery/Day/Path/Inspiration/Report/Legacy/Pool/Run/PoolGrading/PoolAnswer/Import）+ User/Profile/Preferences + AiProviderProfile/AiProviderModel/AiProviderState。

### prisma/migrations/20261009000000_isolate_shujian/migration.sql（新增，唯一新迁移）

仅 12 条 `DROP TABLE`，child-first（SQLite foreign_keys=ON 下可直接执行）：

```
ai_message_attachments → ai_messages → ai_conversations → ai_projects → ai_souls
water_records → water_reminders → water_settings → water_day_overrides
tasks → daily_reviews → week_reviews
```

无数据搬迁、无列改写、无其他语句。`prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma` exit 0 "No difference detected"：迁移链与 schema 完全一致，纯 DROP。

## 测试改动

### 新增 tests/prisma-final-cleanup.test.ts（3 用例，全部真实 migration）

1. **fresh 全量 deploy**：29 个真实 migration deploy 后，表集合（sqlite_master 排除 sqlite 内部表与 `_prisma_migrations`）恰等于 hardcode 的 33 保留白名单，且与 `Prisma.dmmf.datamodel.models`（dbName）双向相等；12 张已剥离表缺席；`PRAGMA foreign_key_check` 为空；`_prisma_migrations` 已应用集合 == 迁移目录（dynamic）。
2. **重复 deploy 幂等**：同库二次 `migrate deploy` exit 0，`_prisma_migrations` 行集合不变、无重复名、计数 == 迁移目录数（dynamic，不硬编码）。
3. **前 28 旧库 → 真实第 29 升级**：
   - 旧库 = 复制真实前 28 个 migration（排除 20261009000000）+ migration_lock.toml 到临时目录后 deploy；
   - 33 张保留表全部真实非空种子（每表 >0 行）：metadata/KP/Evidence/Practice/Answer/Grading/Review/Mastery/Inspiration/History/Path/Report/Notes/Quotes/Pool/Run/PoolGrading/PoolAnswer/Import + AI profile/models/default pointer（device.defaultProfileId=seed profile，credentialRef='vault://b6-profile'）；
   - 12 张待删表 raw 假数据（列名对齐历史真实 DDL）：seed 先 parent 再 child（water_reminders→water_records；ai_projects→ai_conversations→ai_messages→ai_message_attachments），DROP 则先 child 再 parent；
   - before 全列 `SELECT * ORDER BY 1` 快照（每表断言恰好 1 行；BigInt 归一化）；
   - 复制**仓库真实** 20261009000000 目录后重新 deploy（不以临时 DDL 模拟等价）；
   - after：33 表逐列投影 before 列集合后完全相等（列集合本身也相等）；12 表真实 DROP；FK check 为空；device pointer/credentialRef/models 不变；书见全链（书-版本-来源-章节-Evidence-知识点-会话-问题-作答-评分-复习-掌握-日-路径-灵感-月报-旧笔记/摘录-导入-训练池-运行-池判分-池作答）逐条复读。

隔离：全部 tmpdir 临时 SQLite + 临时 migrations 副本，DATABASE_URL 逐次显式覆盖；afterEach 先 `$disconnect` 全部 client 再删目录（Windows EPERM 防护）。

### 修改 tests/ai-provider-migration.test.ts（+17 行，13 tests）

新增 `DMMF 最终无 unrelated models` 用例：12 个被删 model 名全部不得出现在 `Prisma.dmmf.datamodel.models`（scope guard，防回归），AiProviderProfile/AiProviderModel/AiProviderState 必须保留。原 12 个用例与 shared assertions 原样保留（batch 5 已删的 chat 组 guard 不恢复）。

## 验证（全部 exit 0；详情见 .local-state/van-62/b6-prisma/exits.json）

| 命令 | 结果 |
|---|---|
| `npx prisma validate` | exit 0 |
| `npx prisma generate` | exit 0（首轮 EPERM，见下） |
| `npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url <tmp>` | exit 0，No difference detected |
| `npx tsc --noEmit` | exit 0 |
| `npx tsc`（build） | exit 0 |
| `git diff --check` | exit 0 |
| `npx vitest run tests/prisma-final-cleanup.test.ts` | 1 file / 3 passed |
| `npx vitest run tests/ai-provider-migration.test.ts` | 1 file / 13 passed |
| `npx vitest run tests/ai-provider-migration.test.ts -t "DMMF"` | 1 passed / 12 skipped |
| 匹配单轮 suite（cleanup+backend-db+AIprofile-migration+identity+shujian-core+schema-readiness） | 6 files / 51 passed |

日志（均在 `.local-state/van-62/b6-prisma/`）：
- `validate.log`、`generate.log`、`migrate-diff.log`、`typecheck.log`、`build.log`、`diffcheck.txt`
- `final-cleanup-1.log`（3 passed）、`ai-provider-migration.log`（13 passed）、`ai-provider-dmmf-guard.log`（1 passed/12 skipped）、`matched-suite.log`（6 files/51 passed）
- `exits.json` — 各命令真实 exit code 与 counts 汇总

## 环境事实（首轮 generate EPERM 与处置）

`prisma generate` 首轮 exit 1：`EPERM: rename 'node_modules\.prisma\client\query_engine-windows.dll.node.tmp*' -> 'query_engine-windows.dll.node'`。定位（tasklist //M + PowerShell Modules）：两个 2026-10-08 遗留的本仓库 `tsx watch backend/src/server.ts` dev server（PID 22128/18052 两棵进程树，含 6420/11380）持有本仓库 engine DLL 句柄；原工作台（`D:/Vanta-pro/工作台`）的进程持有的是它自己的 DLL，未动。仅 kill 本仓库这两棵进程树后 generate exit 0。JS client 侧 DMMF 在失败轮前已更新（index.js 无任何被删 model、含 AiProvider*），最终产物一致。

## 兼容与边界说明

- 历史早期 migration 缺陷（KP 回填 book_id、metadata 丢失等）不在本批 touch；`tests/backend-db.test.ts` 旧锚点契约（`20260824101000`）一字未改，升级用例继续通过。
- `backend/src/modules/users/service.ts` 的兼容键（tasks/dailyReviews/weekReviews/waterRecords 固定 0）不读已删模型，删模型后无需改动（batch 4 设计使然），identity 套件 4 passed。
- 未提交（等 Main 审核后 checkpoint）。
