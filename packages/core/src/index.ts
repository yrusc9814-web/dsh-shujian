/**
 * @glint/core — 平台无关的纯 TypeScript 内核。
 *
 * 这里只放 UI 与运行时都不依赖的东西：
 * - `copy`：全链路空状态 / 错误态中文文案总表（VAN-225）
 * - `scoring`：共享积分规则的唯一真源边界（M1-5 承接）
 * - `book-pack`：`.glint.json` V1.0 Schema、全章 / 题目哈希与三态升级器（VAN-226）
 * - `evidence`：归一化原文证据校验与本地书一次性对齐器（VAN-229）
 * - `parser`：安全流式 EPUB 解析与多编码中文 TXT 解析切章器（VAN-227 / VAN-228）
 *
 * 架构红线：apps/mobile 与 apps/cloud 只能从这里引用，不得各自复制。
 * 平台红线：本包不得出现 `node:crypto` / `node:fs` / `Buffer` 等 Node 专属运行时 API。
 */
export * from './copy';
export * from './scoring';
export * from './book-pack';
export * from './evidence';
export * from './parser';
