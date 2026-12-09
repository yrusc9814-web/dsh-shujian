/**
 * 轻阅读器三档护眼纸色（DESIGN.md PO-2）。
 *
 * 该模式只是阅读器局部状态，绝不进入全局主题；离开阅读器立即回归
 * Baize Folio（台呢 #0E3B2C + 白纸）。夜读墨绿正文使用浅米 #EAE4D7，
 * 与纸底对比度 ≥ 4.5:1，链接类辅助色复用 #A9C4B7。
 */
export type PaperKey = 'white' | 'warm' | 'night';

export interface PaperTheme {
  readonly key: PaperKey;
  /** 中文档位名，直接显示在切换胶囊上。 */
  readonly label: string;
  readonly paper: string;
  readonly ink: string;
  readonly ink2: string;
  readonly hairline: string;
  /** 状态栏/导航栏区域的图标色：浅纸用深色，夜读用浅色。 */
  readonly barStyle: 'dark' | 'light';
}

export const PAPER_THEMES: readonly PaperTheme[] = [
  {
    key: 'white',
    label: '纯白',
    paper: '#FFFFFF',
    ink: '#17171A',
    ink2: '#5E6064',
    hairline: '#E9E7E1',
    barStyle: 'dark',
  },
  {
    key: 'warm',
    label: '暖米',
    paper: '#F5F0E4',
    ink: '#17171A',
    ink2: '#5E6064',
    hairline: '#E4DCCB',
    barStyle: 'dark',
  },
  {
    key: 'night',
    label: '夜读墨绿',
    paper: '#10201A',
    ink: '#EAE4D7',
    ink2: '#A9C4B7',
    hairline: 'rgba(234,228,215,0.18)',
    barStyle: 'light',
  },
];

/** 默认纸色（与 sheet 一致的纯白）。 */
export const DEFAULT_PAPER_KEY: PaperKey = 'white';

export function paperThemeOf(key: PaperKey): PaperTheme {
  for (const theme of PAPER_THEMES) {
    if (theme.key === key) {
      return theme;
    }
  }
  const fallback = PAPER_THEMES[0];
  if (fallback === undefined) {
    throw new Error('PAPER_THEMES 不可为空');
  }
  return fallback;
}

/** 下一档纸色（纯白 → 暖米 → 夜读墨绿 → 纯白），供连测自动循环使用。 */
export function nextPaperKey(current: PaperKey): PaperKey {
  const index = PAPER_THEMES.findIndex((theme) => theme.key === current);
  const next = PAPER_THEMES[(index + 1) % PAPER_THEMES.length];
  return next === undefined ? DEFAULT_PAPER_KEY : next.key;
}
