/**
 * 阅读器共享状态一致性（T-M5-UX1 / 高频-1、小问题-4）。
 *
 * 根因不是「标签文案写错」：本机的共享位（`highlights.shared_to_club`）与同步归一化
 * 策略是两套口径。纯本地导入书（`books.pack_id IS NULL`）在 `sync-engine` 里会被强制
 * `sharedToClub = false` 再上行，但本地行仍是 1，面板又直接读本地行，于是出现
 * 「面板写着已共享、云端全是 false」。这个文件把「谁能共享」「卡片上写什么」做成
 * 纯函数并钉死，供面板、金句本与同步层复用同一份判断。
 *
 * 纯 node 环境（零 React / 零 SQLite / 零原生 import）。
 */
import { describe, expect, it } from 'vitest';

import {
  SHARE_COPY,
  canShareHighlight,
  favoriteShareLabel,
  resolveShareAvailability,
  shareDisabledHint,
} from '../share-state';

describe('SHARE_COPY：共享文案统一为「共享给书友」，不再出现「亲友圈」', () => {
  it('面板 / 提示 / 批注卡文案都不含「亲友圈」', () => {
    for (const text of Object.values(SHARE_COPY)) {
      expect(text.includes('亲友圈')).toBe(false);
    }
    expect(SHARE_COPY.toggleOff).toBe('共享给书友');
    expect(SHARE_COPY.toggleOn).toBe('已共享给书友');
    expect(SHARE_COPY.toastOn).toBe('已共享给书友');
    expect(SHARE_COPY.toastOff).toBe('已取消共享，只有自己可见');
    expect(SHARE_COPY.tagOn).toBe('已共享给书友');
    expect(SHARE_COPY.favoritePrivate).toBe('仅自己可见');
  });

  it('置灰说明分别说清「没加入书院」和「这本书只在本机」', () => {
    expect(SHARE_COPY.disabledNoClub).toBe('加入书院后才能共享');
    expect(SHARE_COPY.disabledLocalBook).toBe('这本书只在本机，不能共享给书友');
  });
});

describe('resolveShareAvailability：这本书、这次能不能共享', () => {
  it('本机导入书（packId 为 null / 空白）禁止共享，即使已加入书院', () => {
    expect(resolveShareAvailability({ hasClubSession: true, packId: null })).toEqual({
      canShare: false,
      reason: 'local_book',
    });
    expect(
      resolveShareAvailability({ hasClubSession: true, packId: '   ' }).reason,
    ).toBe('local_book');
  });

  it('没有书院会话时禁止共享，即使书包正常', () => {
    expect(resolveShareAvailability({ hasClubSession: false, packId: 'pack-1' })).toEqual({
      canShare: false,
      reason: 'no_club',
    });
  });

  it('没加入书院时优先提示「加入书院后才能共享」，本地书也一样', () => {
    expect(resolveShareAvailability({ hasClubSession: false, packId: null })).toEqual({
      canShare: false,
      reason: 'no_club',
    });
  });

  it('已加入书院 + 云书包：允许共享', () => {
    expect(resolveShareAvailability({ hasClubSession: true, packId: 'pack-1' })).toEqual({
      canShare: true,
      reason: null,
    });
  });

  it('hasClubSession 缺省为 false（宿主不传时按最保守处理）', () => {
    expect(canShareHighlight({ packId: 'pack-1' })).toBe(false);
  });

  it('共享开关的置灰说明与可用性一一对应', () => {
    expect(shareDisabledHint('no_club')).toBe(SHARE_COPY.disabledNoClub);
    expect(shareDisabledHint('local_book')).toBe(SHARE_COPY.disabledLocalBook);
    expect(shareDisabledHint(null)).toBeNull();
  });
});

describe('favoriteShareLabel：金句本卡片的共享状态', () => {
  it('已共享 → 已共享给书友', () => {
    expect(favoriteShareLabel(true)).toBe('已共享给书友');
  });

  it('未共享 → 仅自己可见', () => {
    expect(favoriteShareLabel(false)).toBe('仅自己可见');
  });
});
