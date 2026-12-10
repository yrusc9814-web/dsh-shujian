/**
 * 「思源宋体」与「系统无衬线」两种阅读字体档位。
 *
 * DESIGN.md PO-1：衬线角色只允许 Regular 一个字重；运行期字体由构建期裁剪的
 * GB2312 子集（`apps/mobile/assets/fonts/GlintSerifSC-Regular.ttf`，约 3 MB）
 * 提供，注册键统一来自 `theme/tokens`。任何 `fontWeight` 都是违规，为避免业务
 * 代码散落字体名，这里集中转出字体族常量与说明文案。
 */

import { SERIF_FONT_FAMILY } from '../theme/tokens';

/**
 * expo-font 注册键，必须与 `app/_layout.tsx` 里 useFonts 的 key 完全一致。
 *
 * 注意：唯一真源是 `theme/tokens.ts`，这里只做转出，禁止复制字面量。
 */
export { SERIF_FONT_FAMILY };

export type ReaderFontMode = 'serif' | 'sans';

export const READER_FONT_MODES: readonly {
  readonly key: ReaderFontMode;
  readonly label: string;
  readonly caption: string;
}[] = [
  {
    key: 'serif',
    label: '思源宋体',
    caption: '内嵌思源宋体 Regular 子集（约 3 MB，GB2312 全收录）',
  },
  { key: 'sans', label: '系统无衬线', caption: 'Android 默认 sans（零缺字对照）' },
];

/**
 * 返回可直接传给 `<Text style>` 的字体样式。
 * 刻意不返回 fontWeight：衬线必须是 Regular，无衬线也无需加粗。
 *
 * 仅供阅读器正文（2 万字压测区）动态切换使用；UI 标题一律走 `<SerifText>`。
 */
export function readerFontStyle(mode: ReaderFontMode): { fontFamily?: string } {
  return mode === 'serif' ? { fontFamily: SERIF_FONT_FAMILY } : {};
}
