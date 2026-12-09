/**
 * 「思源宋体」与「系统无衬线」两种阅读字体档位。
 *
 * DESIGN.md PO-1：衬线角色只允许 Regular 一个字重；`fontFamily` 一旦
 * 指向 NotoSerifSC_400Regular，任何 `fontWeight` 都是违规。为避免业务
 * 代码散落字体名，这里集中导出字体族常量与说明文案。
 */

/** expo-font 注册键，必须与 _layout.tsx 里 useFonts 的 key 完全一致。 */
export const SERIF_FONT_FAMILY = 'NotoSerifSC_400Regular';

export type ReaderFontMode = 'serif' | 'sans';

export const READER_FONT_MODES: readonly {
  readonly key: ReaderFontMode;
  readonly label: string;
  readonly caption: string;
}[] = [
  { key: 'serif', label: '思源宋体', caption: '内嵌 NotoSerifSC Regular（14.1 MB）' },
  { key: 'sans', label: '系统无衬线', caption: 'Android 默认 sans（零缺字对照）' },
];

/**
 * 返回可直接传给 `<Text style>` 的字体样式。
 * 刻意不返回 fontWeight：衬线必须是 Regular，无衬线也无需加粗。
 */
export function readerFontStyle(mode: ReaderFontMode): { fontFamily?: string } {
  return mode === 'serif' ? { fontFamily: SERIF_FONT_FAMILY } : {};
}
