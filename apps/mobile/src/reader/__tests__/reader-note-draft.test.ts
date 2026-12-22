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
  planParagraphNoteSave,
  planParagraphShareToggle,
  reconcileParagraphTargetAfterReload,
  resetNoteDraftForTarget,
  settleNoteDraftAfterSave,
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

describe('T-M5-UX1-FIX-A 写想法 → 切换共享 → 保存：草稿想法绝不丢', () => {
  const NOTE = 'RetestSharedNoteFromTester';

  it('输入想法后切换共享：草稿想法随共享位一起落库（不传 undefined 丢想法）', () => {
    const draft = applyNoteDraftEdit(initialNoteDraftState(''), NOTE);
    const patch = planParagraphShareToggle({ currentlyShared: false, draft });
    expect(patch).toEqual({ sharedToClub: true, note: NOTE });
  });

  it('输入想法后连续切换共享（开 → 关）：两次都携带未保存想法', () => {
    const draft = applyNoteDraftEdit(initialNoteDraftState(''), NOTE);
    const on = planParagraphShareToggle({ currentlyShared: false, draft });
    const off = planParagraphShareToggle({ currentlyShared: true, draft });
    expect(on).toEqual({ sharedToClub: true, note: NOTE });
    expect(off).toEqual({ sharedToClub: false, note: NOTE });
  });

  it('没动过输入框 / 只是空白：切换共享不触碰批注槽位（note 为 undefined）', () => {
    expect(
      planParagraphShareToggle({ currentlyShared: false, draft: initialNoteDraftState('旧想法') }),
    ).toEqual({ sharedToClub: true });
    expect(
      planParagraphShareToggle({
        currentlyShared: false,
        draft: applyNoteDraftEdit(initialNoteDraftState('旧想法'), '   '),
      }),
    ).toEqual({ sharedToClub: true });
  });

  it('保存想法：把输入框想法与当前共享 / 收藏状态合成一次 upsert', () => {
    const draft = applyNoteDraftEdit(initialNoteDraftState(''), NOTE);
    const plan = planParagraphNoteSave({
      highlight: { isFavorite: true, sharedToClub: true },
      note: draft.note,
    });
    expect(plan).toEqual({
      kind: 'upsert',
      patch: { isFavorite: true, sharedToClub: true, note: NOTE },
    });
  });

  it('未划线 + 空想法：只收起面板，不凭空建线', () => {
    expect(planParagraphNoteSave({ highlight: null, note: '   ' })).toEqual({ kind: 'close-empty' });
  });

  it('共享开关触发的重载不覆盖用户手写草稿；保存成功后草稿与落库值对齐', () => {
    const typed = applyNoteDraftEdit(initialNoteDraftState(''), NOTE);
    // 切共享瞬间服务端仍是空想法：已编辑草稿绝不被空值覆盖。
    expect(syncNoteDraftFromUserNote(typed, '')).toBe(typed);
    // 切共享把草稿想法一起落库后，reload 回来的已落库想法同样不覆盖草稿。
    const afterReload = syncNoteDraftFromUserNote(typed, NOTE);
    expect(afterReload.note).toBe(NOTE);
    // 保存成功后回到未编辑态，重开面板直接以已落库想法显示。
    const settled = settleNoteDraftAfterSave(typed, NOTE);
    expect(settled).toEqual({ note: NOTE, edited: false });
    expect(resetNoteDraftForTarget(settled, NOTE)).toEqual({ note: NOTE, edited: false });
  });

  it('保存期间用户又改了输入框：settle 保留新草稿不覆盖', () => {
    const newer = applyNoteDraftEdit(initialNoteDraftState(''), '保存期间又写的新想法');
    expect(settleNoteDraftAfterSave(newer, NOTE)).toBe(newer);
  });
});
