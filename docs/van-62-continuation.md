# VAN-62 续做编排与验收

## 接管事实

- 目标仓库：`D:/Vanta-pro/dsh-shujian`。
- 分支：`van-62/isolate-shujian`。
- 本轮起始 HEAD：`0d4ec420760dadbebc9de88961be960ed9df03b2`。
- 已有 checkpoint：`d90262e`（VAN-61 原始副本）、`f4c8298`（前端剥离）、`0d4ec42`（前端复跑证据）。
- Main 亲自核对了 status、HEAD、暂存/未暂存 diff、喝水引用和 DB 测试。未发现交接外的修改。
- 接管时暂存删除：`backend/src/modules/water/{routes,schedule,schema,service}.ts`；`tests/{visual-water-acceptance.mjs,water-api.test.ts,water-schedule.test.ts}`。
- 接管时未暂存修改：`backend/src/app.ts` 注销喝水；`tests/backend-db.test.ts` 替换喝水 migration 锚点。
- 所有有效断点原样保留；本轮不重做已验收的前端批次。

## 编排约定

采用 `agent-workflow`：Main 负责依赖决策、派发、验收和 checkpoint；general-purpose 负责限定批次施工与测试；Explore 负责只读依赖核对；code-reviewer 负责独立正式审核。系统配置决定代理模型，不自行更换模型。

业务删除严格按依赖串行。可并行的只读依赖核对与书见回归策划已分别派发。一个任务被委派后 Main 不重复施工/全量搜索/回归，仅做验收关键事实核查。

后续边界复核已确认的决策：

- 天气只被 Assistant 产品层消费；先移除天气工具/接缝，并解除 `weatherStore` 兼作聊天工具预算与 Pi/legacy 门控的耦合，保持顺序单独验收。
- 任务删除前把 `/users/identity-probe` 抽到最小 `users` 模块，保留响应语义，以保留的学习/导入/阅读数据计数代替任务/水数据计数。
- AI 删除边界以生产消费者为准：`ai-assistant/pi-adapter/{types,model-backend,reasoning-wire}.ts` 与 `reasoning-knowledge-data.ts` 是书见共享能力。其他聊天 service/runtime/attachments/tools 等不能仅因聊天测试引用就判为共享；混合测试中的通用 provider/profile/frozen runtime/reasoning 契约要通过实际保留的入口继续保护。
- Prisma 删除以已删除产品域无运行引用为前置，新增正向 migration；不把已明确属于聊天产品的数据库模型保留为技术债。

| 任务 | 负责人 | 依赖 | 验收标准 | 状态 |
|---|---|---|---|---|
| 断点接管 | Main | 无 | HEAD/diff/status 与交接一致，保护所有未提交修改 | DONE |
| 后续剥离边界核对 | Explore + code-reviewer 边界复核 | 当前真实代码 | 天气、任务身份、Assistant 共享与产品层、Prisma 的准确边界和证据 | DONE；正式审核 PASS（修订计划），见 van-62-boundary-review.md |
| 书见最终回归策划及聚焦补测 | general-purpose 验证代理 + 独立 code-reviewer + Main | 当前书见实现；最终配置完成后全回归 | 核心能力覆盖矩阵、独立运行方式、live 限制；新增独立核心 regression 文件 | DONE；三项审核修复后 PASS，10 passed/合跑 21 passed；checkpoint `1249dd6`；最终全回归另执行 |
| 喝水后端剥离 | general-purpose 执行代理 + 独立 code-reviewer + Main | 已核实断点 | typecheck/build/DB/相关 unit 通过，真实升级保数据契约，独立审核后 checkpoint | DONE；代码审核 PASS；Main 已核最终 DB 6 passed、unit 15 passed、typecheck/build exit 0 与 diff-check，提交独立 checkpoint |
| 天气剥离 | general-purpose 执行代理 + 独立 code-reviewer + Main | 喝水 checkpoint `632b0f8`、正式边界核对 | 脱钩天气产品能力，共享 AI 不受损，相关验证及审核，checkpoint | DONE；正式审核 PASS，19 文件/403 passed、typecheck/build exit 0；LF 收口后 diff-check 通过 |
| 任务剥离 | general-purpose 执行代理 + 独立 code-reviewer + Main | 天气 checkpoint `c1a4654` | 最小 identity-probe 保留，任务产品业务删除，相关验证及审核，checkpoint | DONE；正式审核 PASS，身份/shared-error 27 passed、书籍/Evidence/导入/DB 20 passed；typecheck/build/diff-check exit 0 |
| Assistant 产品层剥离 | 系统 general-purpose 主执行代理 + 四文件测试执行代理 + 独立 code-reviewer + Main | 任务 checkpoint `d280842`、AI 正式边界及 shared-ai-contracts | 保留书见 AI/shared capability/reasoning/providers/profiles/credentials，相关验证及审核，checkpoint | DONE；正式审核 PASS；AI 198 passed、相关 319 passed/7 skipped；最后 runtime 7 passed、设置 MJS 136 passed；typecheck/build/diff-check exit 0 |
| Prisma/数据库收口 | 系统 general-purpose 执行代理 + 独立 code-reviewer + Main | Assistant checkpoint `2b31b5e` | 当前无关 model 移除，历史迁移不改，新增第 29 条正向迁移；空库、幂等、FK、33 表非空保真，审核及 checkpoint | DONE；source/SQL、测试契约及日志审核 PASS；cleanup 3 passed、匹配 51 passed；validate/generate/diff/typecheck/build/diff-check exit 0 |
| 测试/配置/env/文档/scripts 收口 | 系统 general-purpose 执行代理 + 独立 source 审核 | 数据库 checkpoint `472564b` | root/.env/DB/credentials/import 基准独立；默认3310/4274；旧脚本退出；匹配验证及审核，checkpoint | PARTIAL；执行接口额度耗尽，真实断点保留；7新增/38匹配测试通过，runtime SoT exit1、CLI两项审核修与diff-check未闭环；见 van-62-b7-handoff.md |
| package 依赖清理 | 待派发执行代理 | 消费者已清理 | 只删除无消费者依赖，lock 同步，npm ci/类型/构建，审核及 checkpoint | 待执行 |
| 产品身份统一 | 待派发执行代理 | 配置收口 | 用户可见产品名为书见，默认端口/凭据/data 隔离，审核及 checkpoint | 待执行 |
| 全仓残留审计 | 独立审核代理 | 所有施工 checkpoint | 运行代码、依赖、入口、当前 model 无待删业务残留；历史证据单列 | 待执行 |
| 最终回归与物理独立性 | 验证代理与 Main GUI 验收 | 所有施工 checkpoint | npm ci/Prisma/空库/typecheck/build/unit/DB/integration/UI/独立启动/TXT/EPUB/Evidence，正式审核 | 待执行 |
| 最终 Done Gate | Main | 全部证据及审核结论 | checkpoint 齐全、工作区 clean、核心能力保留、限制如实报告 | 待执行 |

## 全程边界

- 本轮所有写入、命令 cwd 和测试数据均限定目标仓库与本任务新建临时目录；禁止向 `D:/Vanta-pro/工作台` 写入。
- 不要求原工作台全局状态固定；其他代理或用户的并发改动不影响本任务施工。验收陈述仅为本任务没有向原项目写入。
- 不读取原 SQLite、data、backups、AI 凭据；独立测试使用新建 SQLite 与 fixture。真实 AI 未配置时保留能力，记录“未验证：缺少独立 AI 凭据”。
- `BASELINE.md`、VAN-61 manifest 与历史迁移不可改写；历史原路径记录可以保留，运行入口必须独立。
- 不重写书见规则、AI 架构或前端架构；不迁移旧数据、不接入 DSH、不进入 VAN-63。

## 验收环境预检

- Main 已确认仓库、`.git`、`node_modules`、`backend`、`frontend`、`prisma`、`scripts`、`tests` 均为目标项目实体目录，没有指回源项目的 reparse point。
- 本轮已为 `BASELINE.md`、两个 manifest、现有 migration 文件保存 SHA-256，证据：`.local-state/van-62/continuation/protected-start.json`（32 文件）。最终检查历史文件保持相同字节。
- 浏览器官方 runtime 已实际可用；最终 GUI 按 browser-use/web-gui-tester 的黑盒点击与可视证据要求执行。当前 IAB runtime 不支持文件选择上传，这个工具限制单列；真实文件导入由独立 backend 集成验证证明，不伪报 GUI 上传。

## 旧库升级契约的版本范围

喝水批次执行代理的独立临时库探针发现两处基线既有缺陷，Main 已查看 `.local-state/van-62/b2-water/defect-probe.log` 核实：

- `20260823155846_add_training_pool` 重建 books 的回填不带 metadata，早期旧库的非空书籍 metadata 会变成 `{}`。
- `20260820094223_phase_b_training_unit_architecture` 对早期已有 Knowledge Point 的库回填缺少 book_id，升级报 P3018 / NOT NULL。

历史 migration 不改写；本次不导入源数据，也不把损坏结果当成正确断言。Main 指定升级回归覆盖：初始化到 `20260824101000_align_training_active_unique_scope`，在该真实旧 schema 上种非空 metadata、Knowledge Point、Evidence、学习记录等数据；升级到当前完整迁移链，比较旧字段和关系原样保留，并验证后续书籍显示字段和 AI 共享 profile 迁移生效。最终数据库收口还需覆盖从收口前当前完整链升级到新增剥离迁移的保真契约。

两处更早版本缺陷单列为已知基线问题，不在本次范围顺手修复，不可声称这些历史版本升级已经通过。

## 调用与证据校准

- Explore 首次只返回继续查的描述，Main 判 INCOMPLETE 并在原会话接力一次；已给完整依赖结论并完成正式边界审核。
- 边界审核 code-reviewer 和配置准备 general-purpose 各发生一次网络连接中断；原会话、原条件各重试一次，均已产出有效结论。没有切换模型、回滚或清理断点。
- Main 初次将 `rg --files` 的 migration_lock 计入 migration 数；已用 Python 实际枚举校准：**28 个 migration.sql + migration_lock.toml**。保护校验总数 32 包含 BASELINE、两个 manifest、28 SQL 与 lock。
- 核心回归代理新增独立 `shujian-core-regression.test.ts`，首轮 fixture 证据排序假设失败已修；后续两次 10 passed。Main 要求收尾修订注释、临时环境清理、共享 client 测试保留清单；最终审核与全回归尚未完成。

## 接口更新后的编排恢复

Assistant 批次原执行代理及四测试代理遭遇请求失败；一次原条件重试和新启动仍命中已移除的旧模型标识。用户更新接口后明确要求继续使用系统推荐代理，不自行选模型。随后系统配置的两个 general-purpose 已成功启动接管真实 diff，code-reviewer 也成功启动独立源码审核。

Main 曾临时剪裁部分 Profile 方法与混合测试，用户指出这不符合本任务的委派要求，Main 已停止源码修改并如实交接这些未提交内容。接力代理核验并只完成剩余工作，不回滚断点、不重复前端或已验收批次。后续 Main 只负责需求、分工、证据验收、文档和 checkpoint。

## 验收状态

当前为施工中，尚未达到 Done Gate。各批次详细证据另见对应批次报告；本文件由 Main 在实际验收后更新。
