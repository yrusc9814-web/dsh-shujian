/**
 * M3.5-C 阅读器段落面板回归测试（纯函数，零原生依赖）：
 *
 * - R-M03：刚进章节手快点段落时，旧想法异步到货要自动补填输入框（绝不误清空），
 *   但用户一旦亲手改过输入框就不再覆盖；换章 / 换段时重置。
 * - R-B03：本章划线重新加载后回填段落目标，只从 `anchored`（精确挂载）匹配 ——
 *   脱落进历史批注 `summary` 的旧划线绝不挂回当前正文段落。
 */
import { describe, expect, it } from 'vitest';

import {
  applyNoteDraftEdit,
  initialNoteDraftState,
  reconcileParagraphTargetAfterReload,
  resetNoteDraftForTarget,
  syncNoteDraftFromUserNote,
} from '../reader-note-draft';

describe('R-M03 段落面板想法输入框同步状态机', () => {
  it('首屏空想法打开 → 旧想法异步到货自动补填（绝不按空串误清空）', () => {
    const opened = initialNoteDraftState('');
    expect(opened).toEqual({ note: '', edited: false });
    const synced = syncNoteDraftFromUserNote(opened, '原来写过的想法。');
    expect(synced).toEqual({ note: '原来写过的想法。', edited: false });
  });

  it('用户一旦亲手编辑，异步回填绝不覆盖他的输入', () => {
    const opened = initialNoteDraftState('');
    const edited = applyNoteDraftEdit(opened, '我正在写的新想法');
    expect(edited).toEqual({ note: '我正在写的新想法', edited: true });
    const lateSync = syncNoteDraftFromUserNote(edited, '原来写过的想法。');
    expect(lateSync).toBe(edited);
    expect(lateSync.note).toBe('我正在写的新想法');
  });

  it('内容未变化时返回同一引用（避免多余 setState）', () => {
    const opened = initialNoteDraftState('同一段文字');
    expect(syncNoteDraftFromUserNote(opened, '同一段文字')).toBe(opened);
  });

  it('换章 / 换段重置编辑标记并加载新目标的想法', () => {
    const edited = applyNoteDraftEdit(initialNoteDraftState(''), '上一段的输入');
    const reset = resetNoteDraftForTarget(edited, '新段落的旧想法');
    expect(reset).toEqual({ note: '新段落的旧想法', edited: false });
    // 重置后又可以接收异步到货。
    expect(syncNoteDraftFromUserNote(reset, '异步补上的想法')).toEqual({
      note: '异步补上的想法',
      edited: false,
    });
  });
});

describe('R-B03 段落目标回填：只认 anchored（精确挂载）', () => {
  type Highlight = {
    readonly id: string;
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
  };
  type Target = {
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
    readonly quote: string;
    readonly highlight: Highlight | null;
  };

  const target: Target = {
    chapterIndex: 2,
    paragraphIndex: 1,
    quote: '当前正文段落。',
    highlight: null,
  };

  it('同段存在脱落进 summary 的历史批注时绝不挂回当前段落', () => {
    const detachedOld: Highlight = { id: 'old-detached', chapterIndex: 2, paragraphIndex: 1 };
    const reconciled = reconcileParagraphTargetAfterReload(target, {
      anchored: [],
      // 即使 summary 里恰好有同段旧行，也绝不能回填到当前正文段落。
      summary: [detachedOld],
    } as unknown as { readonly anchored: readonly Highlight[] });
    expect(reconciled.highlight).toBeNull();
  });

  it('精确挂载的同段划线正常回填；已有划线按 id 精确跟随', () => {
    const anchoredAtParagraph: Highlight = {
      id: 'hl-anchored',
      chapterIndex: 2,
      paragraphIndex: 1,
    };
    const reconciled = reconcileParagraphTargetAfterReload(target, {
      anchored: [anchoredAtParagraph],
    });
    expect(reconciled.highlight).toEqual(anchoredAtParagraph);

    const withExisting: Target = { ...target, highlight: { id: 'hl-owned', chapterIndex: 1, paragraphIndex: 0 } };
    const sameId: Highlight = { id: 'hl-owned', chapterIndex: 2, paragraphIndex: 1 };
    const reconciledById = reconcileParagraphTargetAfterReload(withExisting, {
      anchored: [sameId],
    });
    expect(reconciledById.highlight).toEqual(sameId);
  });

  it('新段无挂载划线时，旧目标上的划线被清空（不残留旧段引用）', () => {
    const stale: Target = {
      ...target,
      highlight: { id: 'hl-detached-now', chapterIndex: 2, paragraphIndex: 1 },
    };
    const reconciled = reconcileParagraphTargetAfterReload(stale, { anchored: [] });
    expect(reconciled.highlight).toBeNull();
    expect(reconciled.paragraphIndex).toBe(1);
    expect(reconciled.quote).toBe('当前正文段落。');
  });
});
