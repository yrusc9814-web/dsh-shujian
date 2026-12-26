import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addReaderCustomFont,
  APP_META_KEYS,
  getReaderCustomFonts,
  getReaderPreferences,
  setReaderPreferences,
  writeAppMeta,
  type ReaderCustomFont,
} from '../../db/app-meta';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import { runLocalMigrations } from '../../db/migrations';
import { ReaderBodyText } from '../ReaderBodyText';
import { createReaderFontsController, INITIAL_READER_FONTS, READER_FONT_OPTIONS, readerBodyFontStyle } from '../reader-fonts';

const files = vi.hoisted(() => ({
  load: vi.fn<(font: ReaderCustomFont) => Promise<void>>(),
  remove: vi.fn<(font: ReaderCustomFont) => Promise<void>>(),
  pick: vi.fn<(options: { commit: (font: ReaderCustomFont) => Promise<void> }) => Promise<ReaderCustomFont | null>>(),
}));

vi.mock('expo-font', () => ({ isLoaded: vi.fn(() => false), loadAsync: vi.fn() }));
vi.mock('react-native', () => ({ Text: 'Text' }));
vi.mock('../reader-font-import', async (original) => ({
  ...await original<typeof import('../reader-font-import')>(),
  loadCustomReaderFont: files.load,
  deleteCustomReaderFontFile: files.remove,
  importReaderFont: files.pick,
}));

const first: ReaderCustomFont = {
  id: 'c303d550-953a-42bc-9813-eb4b8048a339',
  displayName: '示例字体',
  format: 'ttf',
  sizeBytes: 100,
  addedAtMs: 1,
};
const second: ReaderCustomFont = { ...first, id: '81f60cea-2132-49bb-999e-904da9eecdf1' };
const firstId = `custom:${first.id}` as const;
const secondId = `custom:${second.id}` as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

let driver: Awaited<ReturnType<typeof openNodeSqliteTestDriver>>;
let dispose: (() => void) | undefined;

beforeEach(async () => {
  vi.resetAllMocks();
  files.load.mockResolvedValue(undefined);
  files.remove.mockResolvedValue(undefined);
  driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
});

afterEach(async () => {
  dispose?.();
  dispose = undefined;
  await driver.close();
});

function openFonts(initialFamily: Parameters<typeof createReaderFontsController>[0]['initialFamily'] = 'system') {
  let state = INITIAL_READER_FONTS;
  const notify = vi.fn();
  const controller = createReaderFontsController({
    driver,
    initialFamily,
    notify,
    onChange: (next) => { state = next; },
  });
  dispose = controller.dispose;
  return { ...controller, state: () => state, notify };
}

describe('正文字体映射与样式锁', () => {
  it('四个偏好档位映射为不同原生 family，宋体沿用已有注册名', () => {
    expect(READER_FONT_OPTIONS.map(({ id }) => readerBodyFontStyle(id).fontFamily)).toEqual([
      undefined, 'GlintSerifSC_400Regular', 'GlintReaderKaiRegular', 'GlintReaderFangSongRegular',
    ]);
  });

  it('覆盖正文传入的字重、斜体、family，保留字号', () => {
    const element = ReaderBodyText({
      family: firstId,
      style: [{ fontWeight: 'bold', fontStyle: 'italic', fontFamily: 'other', fontSize: 19 }],
      maxFontSizeMultiplier: 0,
    });
    expect(Object.assign({}, ...element.props.style.flat())).toEqual({
      fontFamily: 'GlintReaderCustom_c303d550953a42bc9813eb4b8048a339',
      fontWeight: 'normal',
      fontStyle: 'normal',
      fontSize: 19,
    });
    expect(element.props.maxFontSizeMultiplier).toBe(0);
  });
});

describe('正文字体加载、并发与持久化', () => {
  it('打开时加载已选自定义字体，成功前保留系统字体', async () => {
    const load = deferred();
    files.load.mockReturnValueOnce(load.promise);
    await addReaderCustomFont(driver, first, { select: true });
    const fonts = openFonts(firstId);
    await vi.waitFor(() => expect(files.load).toHaveBeenCalledWith(first));
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: firstId });
    load.resolve();
    await vi.waitFor(() => expect(fonts.state()).toMatchObject({ selected: firstId, pending: null }));
    expect((await getReaderPreferences(driver)).fontFamily).toBe(firstId);
  });

  it('打开时遇到遗失文件，仅提示一次并持久化系统字体', async () => {
    files.load.mockRejectedValueOnce(new Error('文件不存在'));
    await addReaderCustomFont(driver, first, { select: true });
    const fonts = openFonts(firstId);
    await vi.waitFor(() => expect(fonts.notify).toHaveBeenCalledTimes(1));
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    fonts.dispose();
    const reopened = openFonts((await getReaderPreferences(driver)).fontFamily);
    expect(reopened.notify).not.toHaveBeenCalled();
  });

  it('打开时修复指向已遗失注册项的偏好并提示', async () => {
    await writeAppMeta(driver, APP_META_KEYS.readerFontFamily, firstId);
    await writeAppMeta(driver, APP_META_KEYS.readerCustomFonts, '{坏 JSON');
    const fonts = openFonts((await getReaderPreferences(driver)).fontFamily);
    await vi.waitFor(() => expect(fonts.notify).toHaveBeenCalledTimes(1));
    expect(fonts.state()).toMatchObject({ selected: 'system', pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(files.load).not.toHaveBeenCalled();
  });

  it('切换到损坏的自定义字体会从原字体切回系统并落盘', async () => {
    files.load.mockRejectedValueOnce(new Error('原生无法加载'));
    await setReaderPreferences(driver, { fontFamily: READER_FONT_OPTIONS[1].id });
    await addReaderCustomFont(driver, first);
    const fonts = openFonts('song');
    await fonts.select(firstId);
    expect(fonts.state().selected).toBe('system');
    expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
    expect(fonts.notify).toHaveBeenCalledTimes(1);
  });

  it.each(['success', 'failure'])('快切时忽略较早请求迟到的 %s', async (outcome) => {
    const load = deferred();
    files.load.mockImplementationOnce(async () => {
      await load.promise;
      if (outcome === 'failure') throw new Error('字体加载失败');
    });
    await addReaderCustomFont(driver, first);
    await addReaderCustomFont(driver, second);
    const fonts = openFonts();
    const earlier = fonts.select(firstId);
    await vi.waitFor(() => expect(files.load).toHaveBeenCalledTimes(1));
    expect(fonts.state().selected).toBe('system');
    await fonts.select(secondId);
    load.resolve();
    await earlier;
    expect(fonts.state()).toMatchObject({ selected: secondId, pending: null });
    expect((await getReaderPreferences(driver)).fontFamily).toBe(secondId);
    expect(fonts.notify).not.toHaveBeenCalled();
  });

  it('新请求中断落盘中的旧请求时，失败的新加载保留原档位', async () => {
    const writing = deferred();
    const releaseWrite = deferred();
    const withTransaction = driver.withTransaction.bind(driver);
    const originalFont = READER_FONT_OPTIONS[1].id;
    await setReaderPreferences(driver, { fontFamily: originalFont });
    await addReaderCustomFont(driver, first);
    const fonts = openFonts(originalFont);
    const transaction = vi.spyOn(driver, 'withTransaction').mockImplementationOnce(async (work) => {
      writing.resolve();
      await releaseWrite.promise;
      return withTransaction(work);
    });
    try {
      const earlier = fonts.select(firstId);
      await writing.promise;
      // require 在 Node 中不能加载 TTF；验证新选择的原生加载失败分支。
      const latest = fonts.select('kai');
      await latest;
      releaseWrite.resolve();
      await earlier;
      expect(fonts.state()).toMatchObject({ selected: originalFont, pending: null });
      expect((await getReaderPreferences(driver)).fontFamily).toBe(originalFont);
    } finally {
      releaseWrite.resolve();
      transaction.mockRestore();
    }
  });

  it('删除加载中的字体，原生迟到后不可复活已删字体', async () => {
    const load = deferred();
    files.load.mockReturnValueOnce(load.promise);
    await addReaderCustomFont(driver, first);
    await setReaderPreferences(driver, { fontFamily: READER_FONT_OPTIONS[1].id });
    const fonts = openFonts('song');
    const choosing = fonts.select(firstId);
    await vi.waitFor(() => expect(files.load).toHaveBeenCalledWith(first));
    await fonts.deleteFont(first);
    load.resolve();
    await choosing;
    expect(fonts.state()).toMatchObject({ selected: 'song', pending: null, fonts: [] });
    expect(await getReaderCustomFonts(driver)).toEqual([]);
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');
  });

  it('删除当前字体时，先落盘系统档与注册表，再删文件', async () => {
    await addReaderCustomFont(driver, first, { select: true });
    const fonts = openFonts(firstId);
    await vi.waitFor(() => expect(fonts.state().selected).toBe(firstId));
    files.remove.mockImplementationOnce(async () => {
      expect((await getReaderPreferences(driver)).fontFamily).toBe('system');
      expect(await getReaderCustomFonts(driver)).toEqual([]);
      expect(fonts.state().selected).toBe('system');
    });
    await fonts.deleteFont(first);
    expect(files.remove).toHaveBeenCalledWith(first);
    expect(fonts.notify).not.toHaveBeenCalled();
  });

  it('导入期间手动选择的档位优先，验证过的导入仍加入清单', async () => {
    const load = deferred();
    files.pick.mockImplementationOnce(async ({ commit }) => {
      await load.promise;
      await commit(first);
      return first;
    });
    const fonts = openFonts();
    const importing = fonts.importFont();
    await fonts.select('song');
    load.resolve();
    await importing;
    expect(fonts.state()).toMatchObject({ selected: 'song', fonts: [first], importing: false });
    expect((await getReaderPreferences(driver)).fontFamily).toBe('song');
    expect(await getReaderCustomFonts(driver)).toEqual([first]);
  });
});
