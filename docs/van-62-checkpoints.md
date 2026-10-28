# VAN-62 checkpoint 清单

本轮续做起始 HEAD：`0d4ec420760dadbebc9de88961be960ed9df03b2`。目标仓库：`D:/Vanta-pro/dsh-shujian`，分支 `van-62/isolate-shujian`。

| Checkpoint | 范围 | 验收证据 |
|---|---|---|
| `d90262e` | VAN-61 原始副本基线（本轮不改） | BASELINE 与 manifest |
| `f4c8298` | 前端工作台外壳剥离（此前完成，不重做） | 既有前端回归与独立导入证据 |
| `0d4ec42` | 前端问题闭环与完整 unit 复跑 | 1007 passed / 10 skipped，既有报告 |
| `632b0f854ee07a104fc047b9ae26bab2a8c5f66a` | 喝水后端 runtime/tests 注销、真实书见旧库升级契约 | 独立审核 PASS；typecheck/build exit 0，DB 6 passed，最终匹配 unit 15 passed；van-62-b2-water.md |
| `1249dd6c0a78198d6bb48cb6f92531bb1f7fbae9` | 书见核心补充集成回归与隔离门禁 | 独立审核三问题修复后 PASS；核心 10 passed、合跑 21 passed；van-62-core-coverage.md |
| `c1a4654ced32aba6e440cd844bf94359fe11a416` | 天气业务和 Assistant 天气接缝删除 | 独立审核 PASS；3 组 19 文件/403 passed、typecheck/build exit 0、diff-check；van-62-b3-weather.md |
| `fac38b2` | 天气最终补丁检查日志指针 | van-62-b3-weather.md 补 diffcheck.txt |
| `d2808426847eeeb94ecef90f9027452eed23c6fe` | 任务业务删除、最小 users 身份接口保留 | 独立审核 PASS；身份/shared-error 27 passed、书籍/Evidence/导入/DB 20 passed；typecheck/build/diff-check exit 0；van-62-b4-tasks.md |

| `2b31b5e835979fccb2793d788f5068b947f646ce` | Assistant 产品层删除，保留书见共享 AI | 正式审核 PASS；修改 AI 198 passed、相关 319 passed/7 skipped；最后 runtime 7 passed、设置 MJS 136 passed；typecheck/build/diff-check exit 0；van-62-b5-assistant.md |

| `472564bf3bfd301b6721c681f233b62e0b495957` | 当前 Prisma 12 个无关模型删除及第 29 条正向迁移 | source/SQL、数据契约及日志独立审核 PASS；cleanup 3 passed、匹配 51 passed；validate/generate/diff/typecheck/build/diff-check exit 0；33 保留表非空逐列保真；van-62-b6-prisma.md |

| `004099a57ac19b0e64c0c0550df0a9a787f8d757` | 独立运行配置收口：项目根解析、3310/4274、shujian.sqlite、serve-frontend、旧脚本退出 | **主代理验收通过（用户授权，非独立 reviewer 审核）**；11 项修复后命令 exit 0（含 decoy cwd 反例、runtime SoT 43 断言、UI/provider136/key-leak）；van-62-b7-config.md |

依赖、产品身份与最终验收仍待续批完成。此清单只列实际已提交 checkpoint，不代表 VAN-62 已 Done。
