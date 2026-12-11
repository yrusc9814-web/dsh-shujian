/**
 * 主题公开入口（VAN-234）。
 *
 * 业务代码统一 `import { SerifText, SansText, colors, typography } from '../src/theme'`（或等价的
 * 相对路径）；衬线粗体 / 斜体在类型层已被禁掉，任何 `fontWeight` / `fontStyle` / `fontFamily`
 * 写法都会在 `tsc` 阶段失败。
 *
 * 架构红线：本入口**不导出** `SERIF_FONT_FAMILY`。底层注册键只允许 `theme/tokens.ts`、
 * `theme/Typography.tsx`、`theme/__typetests__/**`、`app/_layout.tsx`、`src/probe/reader-font.ts` 引用，
 * 业务代码必须走 `<SerifText>`。这里全部使用显式具名 re-export，避免 `export *` 把内部常量泄漏出去。
 */

export {
  colors,
  readerPaperThemes,
  radii,
  resolveCoverRadius,
  spacing,
  SPACING_STEPS,
  layout,
  typography,
  resolveResponsiveTypography,
  resolveShelfLayout,
  insetCoverShadow,
} from './tokens';

export type {
  ReaderPaperKey,
  ReaderPaperTheme,
  TypeTier,
  TypeStep,
  ResponsiveTypography,
  ShelfLayout,
} from './tokens';

export { SerifText, SansText } from './Typography';

export type {
  SerifTextProps,
  SerifTextStyle,
  SerifVariant,
  SansTextProps,
  SansVariant,
} from './Typography';
