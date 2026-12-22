/**
 * 粘贴长文草稿会话（T-M5-UX1-FIX-A-round2 第 7 项）。
 *
 * 根因：抽屉组件常驻挂载，关闭抽屉时没有清空粘贴表单内存态、也没把正在编辑的
 * 内容立刻落草稿；同一次使用中再打开沿用旧 state（看起来「内容还在」），并没有
 * 走 `enterPasteForm` 读草稿，所以 `pasteRestored` 仍是 false，不显示
 * 「已恢复上次没保存的内容」；冷启动后 state 为空，才会走草稿恢复并显示提示。
 *
 * 修复：关闭 / 返回列表 / 切到打卡前立刻 flush 草稿；关闭后复位内存字段并记录
 * 「下次打开回到粘贴表单」；再打开时统一从草稿恢复并显示提示。
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import type { SqliteDriver } from '../../db/driver';
import {
  planPasteFormOpen,
  readPasteDraft,
  shouldFlushPasteDraftOnClose,
  writePasteDraft,
} from '../paste-draft';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('paste 草稿会话恢复', () => {
  let driver: SqliteDriver;

  beforeEach(async () => {
    driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
  });

  afterEach(async () => {
    await driver.close();
  });

  it('同一次使用中关闭再打开：草稿在就恢复字段并提示「已恢复」', async () => {
    // 关闭时立刻 flush（不依赖 450ms 防抖）后的状态。
    await writePasteDraft({ title: 'DraftProbeA', body: 'DraftBodyLine1' }, driver, 100);
    const draft = await readPasteDraft(driver);
    expect(draft).not.toBeNull();
    expect(planPasteFormOpen(draft)).toEqual({
      title: 'DraftProbeA',
      body: 'DraftBodyLine1',
      restored: true,
    });
  });

  it('没有草稿时打开表单：清空字段、不显示已恢复提示（不沿用内存残留）', () => {
    expect(planPasteFormOpen(null)).toEqual({ title: '', body: '', restored: false });
  });

  it('只有本次打开 / 编辑过粘贴表单，关闭时才写草稿（避免误清冷启动旧草稿）', () => {
    expect(shouldFlushPasteDraftOnClose({ formTouched: true })).toBe(true);
    expect(shouldFlushPasteDraftOnClose({ formTouched: false })).toBe(false);
  });
});

describe('MultiDetentSpringSheet 草稿会话接线', () => {
  const source = readSource('../../components/motion/MultiDetentSpringSheet.tsx');

  it('保存成功清草稿，并继续渲染「已恢复上次没保存的内容」提示', () => {
    expect(source).toContain('已恢复上次没保存的内容');
    expect(source).toContain('enqueuePasteDraftClear()');
    expect(source).toContain('resolveDraftDriver()');
  });

  it('关闭前立刻 flush 草稿，关闭完成后复位内存字段并记录下次回到粘贴表单', () => {
    expect(source).toContain('shouldFlushPasteDraftOnClose');
    expect(source).toContain('flushPasteDraftNow()');
    expect(source).toMatch(/if \(index < 0\) \{\s*resetPasteFormAfterClose\(\);/);
    expect(source).toContain('pasteReopenPendingRef.current = pasteOpenRef.current;');
    expect(source).toContain("applyPasteFields('', '');");
    expect(source).toContain('pasteTouchedRef.current = false;');
  });

  it('再次打开走草稿恢复：planPasteFormOpen → 字段 + restored 提示', () => {
    expect(source).toContain('const plan = planPasteFormOpen(draft);');
    expect(source).toContain('applyPasteFields(plan.title, plan.body);');
    expect(source).toContain('setPasteRestored(plan.restored);');
    expect(source).toMatch(
      /if \(pasteReopenPendingRef\.current\) \{[\s\S]*?enterPasteForm\(\);/,
    );
  });

  it('先等队列中的草稿写入完成，再读草稿（关闭后立刻重开也能读到）', () => {
    expect(source).toContain('void draftWriteChainRef.current');
    expect(source).toContain('draftWriteChainRef.current = next.catch(() => undefined);');
    expect(source).toContain('planPasteFormOpen');
  });

  it('返回导入列表 / 切到打卡前也 flush，提交成功清掉待恢复标记', () => {
    expect(source).toContain('handleBackToImportList');
    expect(source).toContain('pasteReopenPendingRef.current = false;');
    expect(source).toContain('setPasteOpenState(false);');
  });
});
