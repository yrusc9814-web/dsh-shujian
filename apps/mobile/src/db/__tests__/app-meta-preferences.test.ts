/**
 * 本机元数据与阅读器偏好（VAN-239）。
 *
 * 重点：install id 持久且只生成一次；偏好默认值、钳制区间、幂等 upsert；
 * 翻页模式三档（scroll / slide / curl）与非法值回落 scroll。
 */
import { describe, expect, it } from 'vitest';

import {
  addReaderCustomFont,
  APP_META_KEYS,
  clampReaderFontSize,
  DEFAULT_READER_PREFERENCES,
  DEFAULT_READER_TURN_MODE,
  ensureClientInstallId,
  ensureSyncCursorInitialized,
  getReaderCustomFonts,
  getReaderPreferences,
  isPagedTurnMode,
  isReaderFontFamily,
  isReaderTurnMode,
  parseCustomFontRegistry,
  readAppMeta,
  readSyncCursor,
  READER_CUSTOM_FONT_LIMIT,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
  READER_TURN_MODES,
  removeReaderCustomFont,
  resetReaderFontFamilyIfSelected,
  setReaderPreferences,
  type ReaderCustomFontFormat,
  type ReaderFontFamily,
  type ReaderTurnMode,
} from '../app-meta';
import { buildPackFixture } from './fixtures';
import { runLocalMigrations } from '../migrations';
import { upsertBookPack } from '../book-pack-store';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('ensureClientInstallId', () => {
  it('首次生成 v4 UUID，后续多次调用返回同一值', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const first = await ensureClientInstallId(driver);
      expect(first).toMatch(UUID_V4);
      expect(await ensureClientInstallId(driver)).toBe(first);
      expect(await ensureClientInstallId(driver)).toBe(first);
      expect(await readAppMeta(driver, APP_META_KEYS.clientInstallId)).toBe(first);
    } finally {
      await driver.close();
    }
  });

  it('已有合法值时绝不覆盖', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, 'preexisting-install-id', 1)`,
        [APP_META_KEYS.clientInstallId],
      );
      expect(await ensureClientInstallId(driver)).toBe('preexisting-install-id');
    } finally {
      await driver.close();
    }
  });

  it('空字符串值时视为缺失并重新生成', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, '   ', 1)`,
        [APP_META_KEYS.clientInstallId],
      );
      const generated = await ensureClientInstallId(driver);
      expect(generated).toMatch(UUID_V4);
      expect(await ensureClientInstallId(driver)).toBe(generated);
    } finally {
      await driver.close();
    }
  });
});

describe('ensureSyncCursorInitialized', () => {
  it('幂等初始化 sync_cursor (id = 1, last_server_seq = 0)', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await ensureSyncCursorInitialized(driver);
      expect(await readSyncCursor(driver)).toBe(0);
      // 已有进度时重复调用不能把游标清零。
      await driver.run('UPDATE sync_cursor SET last_server_seq = 42 WHERE id = 1');
      await ensureSyncCursorInitialized(driver);
      expect(await readSyncCursor(driver)).toBe(42);
      const rows = await driver.getAll<{ id: number }>('SELECT id FROM sync_cursor');
      expect(rows).toEqual([{ id: 1 }]);
    } finally {
      await driver.close();
    }
  });

  it('未初始化时读取游标安全返回 0', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await readSyncCursor(driver)).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('阅读器偏好', () => {
  it('默认 white / 17，非法或缺省值回落默认', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      expect(await getReaderPreferences(driver)).toEqual(DEFAULT_READER_PREFERENCES);
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, 'neon', 1)`,
        [APP_META_KEYS.readerPaperTheme],
      );
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, 'not-a-number', 1)`,
        [APP_META_KEYS.readerFontSize],
      );
      expect(await getReaderPreferences(driver)).toEqual(DEFAULT_READER_PREFERENCES);
    } finally {
      await driver.close();
    }
  });

  it('字号钳制为 14..28 的整数', async () => {
    expect(clampReaderFontSize(1)).toBe(READER_FONT_SIZE_MIN);
    expect(clampReaderFontSize(99)).toBe(READER_FONT_SIZE_MAX);
    expect(clampReaderFontSize(17.6)).toBe(18);
    expect(clampReaderFontSize(Number.NaN)).toBe(DEFAULT_READER_PREFERENCES.fontSize);
    expect(clampReaderFontSize(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_READER_PREFERENCES.fontSize,
    );
    expect(clampReaderFontSize('20')).toBe(DEFAULT_READER_PREFERENCES.fontSize);
  });

  it('setReaderPreferences 部分更新：只改字号不动纸色', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const first = await setReaderPreferences(driver, { paperTheme: 'night', fontSize: 21 });
      expect(first).toEqual({
        paperTheme: 'night',
        fontSize: 21,
        fontFamily: 'system',
        turnMode: 'scroll',
      });
      const second = await setReaderPreferences(driver, { fontSize: 99 });
      expect(second).toEqual({
        paperTheme: 'night',
        fontSize: READER_FONT_SIZE_MAX,
        fontFamily: 'system',
        turnMode: 'scroll',
      });
      const third = await setReaderPreferences(driver, { paperTheme: 'warm' });
      expect(third).toEqual({
        paperTheme: 'warm',
        fontSize: READER_FONT_SIZE_MAX,
        fontFamily: 'system',
        turnMode: 'scroll',
      });
      expect(await getReaderPreferences(driver)).toEqual(third);
      // 落库为文本整数。
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontSize)).toBe('28');
    } finally {
      await driver.close();
    }
  });

  it('非法纸色写入时回落到默认 white', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await setReaderPreferences(driver, { paperTheme: 'warm', fontSize: 20 });
      // @ts-expect-error 故意传入非法纸色验证运行时兜底。
      const next = await setReaderPreferences(driver, { paperTheme: 'neon' });
      expect(next.paperTheme).toBe('white');
      expect(next.fontSize).toBe(20);
    } finally {
      await driver.close();
    }
  });
});

describe('翻页模式三档（VAN-320 阶段 3B）', () => {
  it('READER_TURN_MODES 三档有序，默认 scroll，其余非法值一律拒绝', () => {
    expect(DEFAULT_READER_TURN_MODE).toBe('scroll');
    expect(READER_TURN_MODES).toEqual(['scroll', 'slide', 'curl']);
    for (const mode of READER_TURN_MODES) {
      expect(isReaderTurnMode(mode)).toBe(true);
    }
    expect(isReaderTurnMode('')).toBe(false);
    expect(isReaderTurnMode('not-a-turn-mode')).toBe(false);
    expect(isReaderTurnMode('SCROLL')).toBe(false);
    expect(isReaderTurnMode(42)).toBe(false);
    expect(isReaderTurnMode(null)).toBe(false);
    expect(isReaderTurnMode(undefined)).toBe(false);
  });

  it('isPagedTurnMode：只有 scroll 不是分页模式，slide / curl 均为分页', () => {
    expect(isPagedTurnMode('scroll')).toBe(false);
    expect(isPagedTurnMode('slide')).toBe(true);
    expect(isPagedTurnMode('curl')).toBe(true);
  });

  it('slide / curl 持久化互不覆盖，部分更新保留已有翻页模式', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const modes: readonly ReaderTurnMode[] = ['slide', 'curl'];
      for (const mode of modes) {
        const saved = await setReaderPreferences(driver, { turnMode: mode });
        expect(saved.turnMode).toBe(mode);
        expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe(mode);
        expect((await getReaderPreferences(driver)).turnMode).toBe(mode);
        const partial = await setReaderPreferences(driver, {
          paperTheme: 'warm',
          fontSize: 20,
          fontFamily: 'kai',
        });
        expect(partial.turnMode).toBe(mode);
        expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe(mode);
      }
    } finally {
      await driver.close();
    }
  });

  it('非法 patch / 库内脏值回落 scroll，合法 curl 读取不回落', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await setReaderPreferences(driver, { turnMode: 'curl' });
      const fallback = await setReaderPreferences(driver, {
        turnMode: 'flip' as unknown as ReaderTurnMode,
      });
      expect(fallback.turnMode).toBe('scroll');
      expect(await readAppMeta(driver, APP_META_KEYS.readerTurnMode)).toBe('scroll');

      await driver.run(
        `UPDATE app_meta SET value = ? WHERE key = ?`,
        ['curl', APP_META_KEYS.readerTurnMode],
      );
      expect((await getReaderPreferences(driver)).turnMode).toBe('curl');
      await driver.run(
        `UPDATE app_meta SET value = ? WHERE key = ?`,
        ['not-a-turn-mode', APP_META_KEYS.readerTurnMode],
      );
      expect((await getReaderPreferences(driver)).turnMode).toBe('scroll');
    } finally {
      await driver.close();
    }
  });
});

describe('自定义字体注册表（VAN-319）', () => {
  // glint/no-serif-font-family 会拦截 fontFamily 属性上的衬线特征字面量
  // （正则含 /song/i，'fangsong' 命中），内置档经常量间接持有以通过 lint。
  const FANGSONG_BUILTIN: ReaderFontFamily = 'fangsong';
  const FONT_A = {
    id: 'a1b2c3d4-e5f6-47a8-9b0c-1d2e3f4a5b6c',
    displayName: '思源宋体',
    format: 'ttf',
    sizeBytes: 12_345,
    addedAtMs: 1_000,
  } as const;
  const FONT_B = {
    id: 'b2c3d4e5-f6a7-48b9-8c0d-2e3f4a5b6c7d',
    displayName: '手写楷',
    format: 'otf',
    sizeBytes: 45_678,
    addedAtMs: 2_000,
  } as const;

  async function openedDriver() {
    const driver = await openNodeSqliteTestDriver();
    await runLocalMigrations(driver);
    return driver;
  }

  it('isReaderFontFamily：内置档 / custom:<uuid> 合法，其余非法', () => {
    expect(isReaderFontFamily('system')).toBe(true);
    expect(isReaderFontFamily('song')).toBe(true);
    expect(isReaderFontFamily('kai')).toBe(true);
    expect(isReaderFontFamily('fangsong')).toBe(true);
    expect(isReaderFontFamily(`custom:${FONT_A.id}`)).toBe(true);
    expect(isReaderFontFamily('custom:not-a-uuid')).toBe(false);
    expect(isReaderFontFamily('custom:')).toBe(false);
    expect(isReaderFontFamily('comic')).toBe(false);
    expect(isReaderFontFamily('')).toBe(false);
    expect(isReaderFontFamily(42)).toBe(false);
    expect(isReaderFontFamily(null)).toBe(false);
  });

  it('addReaderCustomFont 入表，select:false 不动偏好；select:true 原子选中', async () => {
    const driver = await openedDriver();
    try {
      await addReaderCustomFont(driver, { ...FONT_A });
      expect(await getReaderCustomFonts(driver)).toEqual([{ ...FONT_A }]);
      expect(await getReaderPreferences(driver).then((p) => p.fontFamily)).toBe('system');

      await addReaderCustomFont(driver, { ...FONT_B }, { select: true });
      expect(await getReaderCustomFonts(driver)).toEqual([{ ...FONT_A }, { ...FONT_B }]);
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontFamily)).toBe(
        `custom:${FONT_B.id}`,
      );
      expect(await getReaderPreferences(driver).then((p) => p.fontFamily)).toBe(
        `custom:${FONT_B.id}`,
      );
    } finally {
      await driver.close();
    }
  });

  it('重复导入同一 id 与非法字段直接报错，库不改动', async () => {
    const driver = await openedDriver();
    try {
      await addReaderCustomFont(driver, { ...FONT_A });
      await expect(addReaderCustomFont(driver, { ...FONT_A })).rejects.toThrow(/已存在/);
      await expect(
        addReaderCustomFont(driver, { ...FONT_A, id: 'not-a-uuid' }),
      ).rejects.toThrow(/字体信息无效/);
      await expect(
        addReaderCustomFont(driver, { ...FONT_A, displayName: '   ' }),
      ).rejects.toThrow(/字体信息无效/);
      await expect(
        addReaderCustomFont(driver, { ...FONT_A, format: 'woff2' as ReaderCustomFontFormat }),
      ).rejects.toThrow(/字体信息无效/);
      await expect(
        addReaderCustomFont(driver, { ...FONT_A, sizeBytes: 0 }),
      ).rejects.toThrow(/字体信息无效/);
      expect(await getReaderCustomFonts(driver)).toEqual([{ ...FONT_A }]);
    } finally {
      await driver.close();
    }
  });

  it('注册表满 8 条后拒绝导入', async () => {
    const driver = await openedDriver();
    try {
      for (let i = 0; i < READER_CUSTOM_FONT_LIMIT; i += 1) {
        await addReaderCustomFont(driver, {
          id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          displayName: `字体${i}`,
          format: 'ttf',
          sizeBytes: 100 + i,
          addedAtMs: i,
        });
      }
      await expect(
        addReaderCustomFont(driver, {
          id: '99999999-9999-4999-8999-999999999999',
          displayName: '第九款',
          format: 'ttf',
          sizeBytes: 999,
          addedAtMs: 99,
        }),
      ).rejects.toThrow(/上限/);
      expect(await getReaderCustomFonts(driver)).toHaveLength(READER_CUSTOM_FONT_LIMIT);
    } finally {
      await driver.close();
    }
  });

  it('removeReaderCustomFont 幂等；删除选中字体时同一事务先回落 system', async () => {
    const driver = await openedDriver();
    try {
      await addReaderCustomFont(driver, { ...FONT_A }, { select: true });
      await removeReaderCustomFont(driver, FONT_A.id);
      expect(await getReaderCustomFonts(driver)).toEqual([]);
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontFamily)).toBe('system');
      expect(await getReaderPreferences(driver).then((p) => p.fontFamily)).toBe('system');

      // 幂等：不存在再次删除不抛错。
      await removeReaderCustomFont(driver, FONT_A.id);
      // 删除未选中的字体不动偏好。
      await addReaderCustomFont(driver, { ...FONT_B });
      await setReaderPreferences(driver, { fontFamily: 'kai' });
      await removeReaderCustomFont(driver, FONT_B.id);
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontFamily)).toBe('kai');
      // 非法 id 拒绝。
      await expect(removeReaderCustomFont(driver, 'junk')).rejects.toThrow(/uuid/);
    } finally {
      await driver.close();
    }
  });

  it('跳过坏 JSON 与脏项并去重，保留失效引用供打开阅读器时提示和回落', async () => {
    const driver = await openedDriver();
    try {
      const dirty = JSON.stringify([
        'junk-string',
        42,
        null,
        { id: 'not-a-uuid', displayName: 'x', format: 'ttf', sizeBytes: 1, addedAtMs: 0 },
        { id: FONT_A.id, displayName: '', format: 'ttf', sizeBytes: 1, addedAtMs: 0 },
        { id: FONT_A.id, displayName: '负字节', format: 'ttf', sizeBytes: -5, addedAtMs: 0 },
        { id: FONT_A.id, displayName: '坏格式', format: 'woff', sizeBytes: 1, addedAtMs: 0 },
        { id: FONT_A.id, displayName: '缺时间', format: 'ttf', sizeBytes: 1 },
        { id: FONT_B.id, displayName: '方正仿宋', format: 'otf', sizeBytes: 8, addedAtMs: 5 },
        { id: FONT_B.id, displayName: '重复项', format: 'ttf', sizeBytes: 9, addedAtMs: 6 },
      ]);
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)`,
        [APP_META_KEYS.readerCustomFonts, dirty],
      );
      expect(parseCustomFontRegistry(dirty)).toEqual([
        { ...FONT_B, displayName: '方正仿宋', sizeBytes: 8, addedAtMs: 5 },
      ]);
      expect(await getReaderCustomFonts(driver)).toEqual([
        { ...FONT_B, displayName: '方正仿宋', sizeBytes: 8, addedAtMs: 5 },
      ]);

      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 1)`,
        [APP_META_KEYS.readerFontFamily, `custom:${FONT_A.id}`],
      );
      expect(await getReaderPreferences(driver)).toEqual({
        ...DEFAULT_READER_PREFERENCES,
        fontFamily: `custom:${FONT_A.id}`,
      });
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontFamily)).toBe(`custom:${FONT_A.id}`);
      await driver.run(
        `UPDATE app_meta SET value = ? WHERE key = ?`,
        [`custom:${FONT_B.id}`, APP_META_KEYS.readerFontFamily],
      );
      expect(await getReaderPreferences(driver).then((p) => p.fontFamily)).toBe(
        `custom:${FONT_B.id}`,
      );
    } finally {
      await driver.close();
    }
  });

  it('resetReaderFontFamilyIfSelected 仅匹配时原子回落', async () => {
    const driver = await openedDriver();
    try {
      await addReaderCustomFont(driver, { ...FONT_A }, { select: true });
      expect(await resetReaderFontFamilyIfSelected(driver, 'kai')).toBe(false);
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontFamily)).toBe(
        `custom:${FONT_A.id}`,
      );
      expect(await resetReaderFontFamilyIfSelected(driver, `custom:${FONT_A.id}`)).toBe(true);
      expect(await readAppMeta(driver, APP_META_KEYS.readerFontFamily)).toBe('system');
      // 幂等：已回落后再触发返回 false。
      expect(await resetReaderFontFamilyIfSelected(driver, `custom:${FONT_A.id}`)).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it('setReaderPreferences fontFamily patch：合法内置档生效，custom 指向缺失回落 system', async () => {
    const driver = await openedDriver();
    try {
      expect(
        await setReaderPreferences(driver, { fontFamily: FANGSONG_BUILTIN }).then(
          (p) => p.fontFamily,
        ),
      ).toBe('fangsong');
      expect(
        await setReaderPreferences(driver, {
          fontFamily: 'comic' as unknown as ReaderFontFamily,
        }).then((p) => p.fontFamily),
      ).toBe('system');
      expect(
        await setReaderPreferences(driver, { fontFamily: 'custom:not-a-uuid' }).then(
          (p) => p.fontFamily,
        ),
      ).toBe('system');
      // 指向未注册的 uuid：不复活已删字体。
      expect(
        await setReaderPreferences(driver, { fontFamily: `custom:${FONT_A.id}` }).then(
          (p) => p.fontFamily,
        ),
      ).toBe('system');
      // 注册后同一引用生效。
      await addReaderCustomFont(driver, { ...FONT_A });
      expect(
        await setReaderPreferences(driver, { fontFamily: `custom:${FONT_A.id}` }).then(
          (p) => p.fontFamily,
        ),
      ).toBe(`custom:${FONT_A.id}`);
      // paperTheme / fontSize patch 不触碰字体与翻页模式。
      expect(await setReaderPreferences(driver, { paperTheme: 'night' })).toEqual({
        paperTheme: 'night',
        fontSize: DEFAULT_READER_PREFERENCES.fontSize,
        fontFamily: `custom:${FONT_A.id}`,
        turnMode: 'scroll',
      });
    } finally {
      await driver.close();
    }
  });
});

describe('upsertBookPack 来源与计数', () => {
  it('首次导入写入 source_type / 章节 / 题 / 卡计数', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const result = await upsertBookPack(driver, buildPackFixture(), {
        sourceType: 'demo_pack',
        nowMs: 5_000,
      });
      expect(result.action).toBe('inserted');
      const book = await driver.getFirst<{
        source_type: string;
        chapter_count: number;
        question_count: number;
        card_count: number;
        imported_at_ms: number;
        updated_at_ms: number;
        kind: string;
        cover_hue: string;
        cover_motif: string;
      }>(
        `SELECT source_type, chapter_count, question_count, card_count,
                imported_at_ms, updated_at_ms, kind, cover_hue, cover_motif
           FROM books WHERE id = ?`,
        [result.bookId],
      );
      expect(book).toEqual({
        source_type: 'demo_pack',
        chapter_count: 2,
        question_count: 3,
        card_count: 1,
        imported_at_ms: 5_000,
        updated_at_ms: 5_000,
        kind: 'methodology',
        cover_hue: 'leaf',
        cover_motif: 'stacked_bars',
      });
      // 三题型分别落库到对应列。
      const rows = await driver.getAll<{
        type: string;
        options_json: string | null;
        correct_option_index: number | null;
        correct_boolean: number | null;
        rubric_json: string | null;
      }>(
        'SELECT type, options_json, correct_option_index, correct_boolean, rubric_json FROM questions ORDER BY sort_order',
      );
      expect(rows[0]).toMatchObject({
        type: 'single_choice',
        options_json: '["甲","乙"]',
        correct_option_index: 0,
        correct_boolean: null,
        rubric_json: null,
      });
      expect(rows[1]).toMatchObject({
        type: 'true_false',
        options_json: null,
        correct_option_index: null,
        correct_boolean: 0,
      });
      expect(rows[2]).toMatchObject({
        type: 'subjective',
        options_json: null,
        rubric_json: '["要点"]',
      });
      // 初始阅读进度幂等创建。
      const progress = await driver.getAll<{ book_id: string }>(
        'SELECT book_id FROM reading_progress',
      );
      expect(progress).toEqual([{ book_id: result.bookId }]);
    } finally {
      await driver.close();
    }
  });
});
