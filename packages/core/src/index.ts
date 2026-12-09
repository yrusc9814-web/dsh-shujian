/**
 * @glint/core — 平台无关的纯 TypeScript 内核。
 *
 * 这里只放 UI 与运行时都不依赖的东西：
 * - `copy`：全链路空状态 / 错误态中文文案总表（VAN-225）
 * - `scoring`：共享积分规则的唯一真源边界（M1-5 承接）
 *
 * 架构红线：apps/mobile 与 apps/cloud 只能从这里引用，不得各自复制。
 */
export * from './copy';
export * from './scoring';
