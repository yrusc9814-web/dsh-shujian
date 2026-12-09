/**
 * 证据校验与对齐统一出口（VAN-229）。
 *
 * `EvidenceLocator` 的唯一真源是 `../book-pack/schema`（它是 `.glint.json` 契约的一部分），
 * `align.ts` 以 `import type` 复用，运行时零耦合。
 */
export * from './normalize';
export * from './verify';
export * from './align';
export type { EvidenceLocator } from '../book-pack/schema';
