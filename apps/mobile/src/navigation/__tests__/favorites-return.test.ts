/**
 * 金句本返回来源纯函数（高频-12）。
 */
import { describe, expect, it } from 'vitest';

import {
  closeFavoritesState,
  openFavoritesState,
  resolveFavoritesReturnTab,
} from '../favorites-return';

describe('favorites-return', () => {
  it('书院打开 → 关闭后回书院', () => {
    const opened = openFavoritesState('club');
    expect(closeFavoritesState(opened.origin)).toEqual({
      favoritesOpen: false,
      activeTab: 'club',
    });
  });

  it('今日打开 → 关闭后回今日', () => {
    expect(resolveFavoritesReturnTab(openFavoritesState('today').origin)).toBe('today');
  });

  it('来源未知时回今日', () => {
    expect(resolveFavoritesReturnTab(null)).toBe('today');
    expect(closeFavoritesState(null).activeTab).toBe('today');
  });
});
