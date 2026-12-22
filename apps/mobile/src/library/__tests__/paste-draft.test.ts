/**
 * 粘贴长文草稿：app_meta roundtrip / 坏 JSON / 空内容 / 清除。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { APP_META_KEYS, readAppMeta } from '../../db/app-meta';
import type { SqliteDriver } from '../../db/driver';
import { runLocalMigrations } from '../../db/migrations';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import {
  clearPasteDraft,
  hasDraftContent,
  parsePasteDraft,
  PASTE_DRAFT_DEBOUNCE_MS,
  readPasteDraft,
  shouldShowRestoredHint,
  writePasteDraft,
} from '../paste-draft';

describe('paste-draft', () => {
  let driver: SqliteDriver;

  beforeEach(async () => {
    driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
  });

  afterEach(async () => {
    await driver.close();
  });

  it('写入后能读回标题与正文', async () => {
    await writePasteDraft({ title: '山间来信', body: '第一段\n\n第二段' }, driver, 1234);
    expect(await readPasteDraft(driver)).toEqual({
      title: '山间来信',
      body: '第一段\n\n第二段',
      updatedAtMs: 1234,
    });
  });

  it('没有草稿 / 数据库未就绪时返回 null', async () => {
    expect(await readPasteDraft(driver)).toBeNull();
    expect(await readPasteDraft(null)).toBeNull();
  });

  it('坏 JSON → null', async () => {
    await driver.run('INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)', [
      APP_META_KEYS.pastedArticleDraft,
      '{not json',
    ]);
    expect(await readPasteDraft(driver)).toBeNull();
  });

  it('空内容 → null，且写入空内容等价于清除', async () => {
    expect(parsePasteDraft(JSON.stringify({ title: '  ', body: '\n' }))).toBeNull();
    expect(hasDraftContent({ title: '', body: '' })).toBe(false);
    await writePasteDraft({ title: 'x', body: 'y' }, driver);
    await writePasteDraft({ title: ' ', body: '' }, driver);
    expect(await readPasteDraft(driver)).toBeNull();
  });

  it('clear 删除草稿键', async () => {
    await writePasteDraft({ title: 'x', body: 'y' }, driver);
    await clearPasteDraft(driver);
    expect(await readAppMeta(driver, APP_META_KEYS.pastedArticleDraft)).toBeNull();
  });

  it('只有恢复出非空内容时才提示已恢复', () => {
    expect(shouldShowRestoredHint(null)).toBe(false);
    expect(shouldShowRestoredHint(parsePasteDraft('{"title":"a","body":""}'))).toBe(true);
  });

  it('防抖间隔落在 400~500ms', () => {
    expect(PASTE_DRAFT_DEBOUNCE_MS).toBeGreaterThanOrEqual(400);
    expect(PASTE_DRAFT_DEBOUNCE_MS).toBeLessThanOrEqual(500);
  });

  it('驱动为 null 时写入与清除都静默完成', async () => {
    await expect(writePasteDraft({ title: 'a', body: 'b' }, null)).resolves.toBeUndefined();
    await expect(clearPasteDraft(null)).resolves.toBeUndefined();
  });
});
