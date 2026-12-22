/**
 * 金句本共享状态文案（T-M5-UX1 / 小问题-4）。
 *
 * `favoriteShareLabel` 是纯函数：卡片上「仅自己可见 / 已共享给书友」必须与阅读器面板
 * 使用同一份说法，且永远不出现「亲友圈」。纯 node 环境，不连库。
 */
import { describe, expect, it } from 'vitest';

import { SHARE_COPY } from '../../reader/share-state';
import { favoriteShareLabel } from '../view-model';

describe('favoriteShareLabel', () => {
  it('已共享 → 已共享给书友', () => {
    expect(favoriteShareLabel(true)).toBe('已共享给书友');
  });

  it('未共享 → 仅自己可见', () => {
    expect(favoriteShareLabel(false)).toBe('仅自己可见');
  });

  it('与阅读器面板共用同一份文案', () => {
    expect(favoriteShareLabel(true)).toBe(SHARE_COPY.tagOn);
    expect(favoriteShareLabel(false)).toBe(SHARE_COPY.favoritePrivate);
  });

  it('两种状态文案互不相同，且都不含「亲友圈」', () => {
    const on = favoriteShareLabel(true);
    const off = favoriteShareLabel(false);
    expect(on).not.toBe(off);
    expect(on.includes('亲友圈')).toBe(false);
    expect(off.includes('亲友圈')).toBe(false);
  });
});
