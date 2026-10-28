# P0-03 测试隔离基线（2026-08-15 第二轮）

> 用途：仅用于证明「P0-03 测试开始前 == P0-03 测试结束后」。
> 本基线不要求恢复到旧历史值 `581632 B / 2026-08-11 22:06:01`（该值已被本轮测试之外的并行 dev backend 改写，不再作为零写入判据）。

## 建立时间
- 记录时刻：2026-08-15 会话执行阶段 2
- 复测方式：间隔 8 秒两次采样，size / LastWriteTime 均一致（文件稳定）
- 写库进程状态：全量进程扫描，无任何项目相关后端进程（唯一 node/bun 为无关的 opencodex CLI）；无 dev 端口监听

## 正式库主文件

路径：`prisma/workbench.sqlite`

| 指标 | 值 |
|---|---|
| size | 1765376 B |
| LastWriteTime | 2026-08-15 15:01:16 |
| SHA256 | CD6F6D9AC50E3F23A678B12EAFFA25784C1D11842E61E6B63D0D3ED5AF0FD4D2 |

## SQLite sidecar

`prisma/workbench.sqlite-wal`：不存在
`prisma/workbench.sqlite-shm`：不存在

（sidecar 若在测试过程中出现，必须停止并排查；测试结束后逐项复核本表）

## 测试约束
- 所有 P0-03 单元测试与真实浏览器 E2E 显式使用临时 SQLite（`os.tmpdir()`），禁止任何测试连接正式 `prisma/workbench.sqlite`。
- 测试期间不恢复、不删除、不回滚、不 VACUUM 正式库。

## 验收判据
- 测试结束后重新计算：size / LastWriteTime / SHA256 必须与本文件完全一致（含 sidecar 状态）。
- 一致 → P0-03 测试对正式 SQLite 零写入。
- 不一致 → 停止并定位实际写入进程，不继续冻结。

## 测试执行记录（2026-08-15）
- `npm run test:unit` 第 1 次：19 文件通过 / 177 tests 通过，0 failed（books-live 3 个按预期跳过）
- `npm run test:unit` 第 2 次：19 文件通过 / 177 tests 通过，0 failed（books-live 3 个按预期跳过）
- `npm run typecheck`：exit 0
- `npm run build`：exit 0
- `git diff --check`：exit 0
- 覆盖门禁：water-api 时间敏感 flake（withFixedClock）、business-key updated read-back（tasks-cutover 门禁3）、requestJson DELETE 回归（request-json 门禁4）

## 测试后重算比对（阶段 5）
| 指标 | 隔离基线 | 测试后重算 | 一致 |
|---|---|---|---|
| size | 1765376 B | 1765376 B | ✅ |
| LastWriteTime | 2026-08-15 15:01:16 | 2026-08-15 15:01:16 | ✅ |
| SHA256 | CD6F6D9AC50E3F23A678B12EAFFA25784C1D11842E61E6B63D0D3ED5AF0FD4D2 | CD6F6D9AC50E3F23A678B12EAFFA25784C1D11842E61E6B63D0D3ED5AF0FD4D2 | ✅ |
| workbench.sqlite-wal | 不存在 | 不存在 | ✅ |
| workbench.sqlite-shm | 不存在 | 不存在 | ✅ |

**结论：P0-03 测试对正式 SQLite 零写入判定通过。**

## 进程与端口收尾核验
- 测试后进程复查：仅剩无关的 opencodex CLI（node 13268 / bun 14676，22:34:35 启动），无项目后端进程残留
- 4174 端口：未监听（阶段 0/5 两次确认，无冲突）
- 3000 端口：未监听
- 测试完成后未自动重启任何 dev backend（按要求先汇报）
- git stash list：空（无遗留）
