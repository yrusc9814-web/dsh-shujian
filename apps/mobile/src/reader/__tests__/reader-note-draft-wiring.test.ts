/**
 * 段落面板「未保存想法」归属接线断言（T-M5-UX1-FIX-A / R5 想法在切共享后丢失）。
 *
 * 根因：未保存的想法只活在 `ParagraphActionsPanel` 的局部 state 里；切换共享会触发
 * 「写库 → 重载本章批注 → 刷新 paragraphTarget → 面板按 key 重建」，面板一建就按
 * 已落库空值把输入框清空；随后的保存又把空串当「清空想法」落库（payload userNote: null）。
 *
 * 修复口径（只读源码，不加载 React / RN）：
 * - 想法草稿归 `BookReaderOverlay` 持有（面板重建 / 目标刷新都不丢）；
 * - 切换共享与保存想法都经 `reader-note-draft` 的纯函数合成 upsert，把未保存想法与共享位一起落库。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('段落面板想法草稿归属（切共享不丢未保存想法）', () => {
  const panels = readSource('../reader-panels.tsx');
  const overlay = readSource('../BookReaderOverlay.tsx');

  it('输入框草稿不再存放在面板局部 state（面板重建即清空）', () => {
    expect(panels).not.toContain('useState<NoteDraftState>');
    expect(panels).not.toContain('initialNoteDraftState(userNote)');
    expect(panels).not.toContain('resetNoteDraftForTarget(');
    expect(panels).not.toContain('syncNoteDraftFromUserNote(');
    expect(panels).toContain('noteDraft');
    expect(panels).toContain('onChangeNote');
  });

  it('宿主（BookReaderOverlay）持有想法草稿并按段落同步', () => {
    expect(overlay).toContain('useState<NoteDraftState>');
    expect(overlay).toContain('resetNoteDraftForTarget(');
    expect(overlay).toContain('syncNoteDraftFromUserNote(');
    expect(overlay).toContain('applyNoteDraftEdit(');
    expect(overlay).toContain('noteDraft={noteDraft}');
    expect(overlay).toContain('onChangeNote={handleNoteChange}');
  });

  it('切换共享与保存想法都经纯函数把未保存想法与共享位一起落库', () => {
    expect(overlay).toContain('planParagraphShareToggle(');
    expect(overlay).toContain('planParagraphNoteSave(');
    expect(overlay).toContain('settleNoteDraftAfterSave(');
  });
});
