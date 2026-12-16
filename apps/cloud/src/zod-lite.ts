/**
 * Worker 构建专用 zod 瘦身门面（仅被 wrangler alias 使用）。
 *
 * zod v4 的根入口 `external.js` 带 `export * as core` / `export * as locales`
 * 两个命名空间桶导出，esbuild 无法摇掉 64 个 locale（约 600KB），导致 Worker
 * 打包体积暴涨。这里直接具名导入 @glint/core 实际用到的 schema 构造器，
 * 跳过桶导出与 `compile` / `from-json-schema` 等未使用模块。
 *
 * 约束：
 * - 只允许新增本文件 + wrangler.toml 的 alias/minify 配置；
 * - 使用到的构造器必须与 `packages/core/src` 中的 `z.*` 运行时用法一一对应
 *   （`z.infer` / `z.output` / `z.ZodType` 是纯类型用法，不需要运行时属性）；
 * - 不引入 `zod/locales`：schemas.js 自身只注册 en 默认 locale。
 */

import {
  array,
  boolean,
  _default as zDefault,
  discriminatedUnion,
  enum as zEnum,
  literal,
  nullable,
  number,
  optional,
  strictObject,
  string,
  union,
} from '../../../packages/core/node_modules/zod/v4/classic/schemas.js';

export const z = {
  string,
  number,
  boolean,
  strictObject,
  literal,
  enum: zEnum,
  discriminatedUnion,
  array,
  union,
  optional,
  nullable,
  default: zDefault,
};

export default z;
