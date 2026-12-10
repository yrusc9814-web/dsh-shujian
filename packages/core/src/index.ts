/**
 * @glint/core — 平台无关的纯 TypeScript 内核。
 *
 * 这里只放 UI 与运行时都不依赖的东西：
 * - `copy`：全链路空状态 / 错误态中文文案总表（VAN-225）
 * - `scoring`：两端唯一共享的低通胀积分 / 冲榜计分真源（VAN-230）
 * - `srs`：确定性 SRS 复习重放引擎（VAN-230）
 * - `sync`：同步事件信封 / 11 类事件 Schema 与 SQLite 增量迁移规范（VAN-233）
 * - `book-pack`：`.glint.json` V1.0 Schema、全章 / 题目哈希与三态升级器（VAN-226）
 * - `evidence`：归一化原文证据校验与本地书一次性对齐器（VAN-229）
 * - `parser`：安全流式 EPUB 解析与多编码中文 TXT 解析切章器（VAN-227 / VAN-228）
 * - `poster`：`Baize Folio` 确定性海报书封 SVG 纯函数生成器（VAN-231）
 * - `ai`：可选轻量 AI HTTP 客户端，3 厂商适配 + 3 个按需轻场景（VAN-232）
 *
 * 架构红线：apps/mobile 与 apps/cloud 只能从这里引用，不得各自复制。
 * 平台红线：本包不得出现 `node:crypto` / `node:fs` / `Buffer` 等 Node 专属运行时 API。
 *
 * 导出冲突说明：`reviewIntervalForStage` 的实现住在 `srs/replay`，由 `scoring`
 * barrel 重新导出（供 `scripts/check-arch.mjs` 的守卫符号名解析）。两处 `export *`
 * 指向同一个声明，TypeScript 视为同一符号，不产生歧义。
 */
export * from './copy';
export * from './scoring';
export * from './srs';
export * from './sync';
export * from './book-pack';
export * from './evidence';
export * from './parser';
export * from './poster';
export * from './ai';
