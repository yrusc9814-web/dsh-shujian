/**
 * 积分领域对外的唯一真源边界（VAN-230 / VAN-233）。
 *
 * 本 barrel 汇总：日历工具（`calendar`）、规则常量（`rules`）、日常积分（`daily`）、
 * 冲榜赛（`sprint`），并重新导出 SRS 的 `reviewIntervalForStage`，让下游只依赖
 * `@glint/core` 即可完成复习间隔 / 计分判定。平台约束：本文件只做 re-export，
 * 不含可执行逻辑，也不引入任何 Node / 浏览器专有 API。
 */
export * from './calendar';
export * from './rules';
export * from './daily';
export * from './sprint';
export { reviewIntervalForStage } from '../srs/replay';
