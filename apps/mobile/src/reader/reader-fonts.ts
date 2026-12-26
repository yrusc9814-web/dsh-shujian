import * as Font from 'expo-font';
import type { TextStyle } from 'react-native';

import {
  addReaderCustomFont,
  getReaderCustomFonts,
  removeReaderCustomFont,
  resetReaderFontFamilyIfSelected,
  type ReaderCustomFont,
  type ReaderFontFamily,
} from '../db/app-meta';
import type { SqliteDriver } from '../db/driver';
import { saveReaderPreferences } from '../db/reader-store';
import { readerFontStyle } from '../probe/reader-font';
import {
  deleteCustomReaderFontFile,
  getCustomReaderFontFamily,
  importReaderFont,
  loadCustomReaderFont,
} from './reader-font-import';

export const READER_FONT_OPTIONS = [
  { id: 'system', label: '系统' },
  { id: 'song', label: '宋体' },
  { id: 'kai', label: '楷体' },
  { id: 'fangsong', label: '仿宋' },
] as const;

const LAZY_FONT_FAMILIES = {
  kai: 'GlintReaderKaiRegular',
  fangsong: 'GlintReaderFangSongRegular',
} as const;

type LazyReaderFont = keyof typeof LAZY_FONT_FAMILIES;

export function customReaderFontId(id: string): `custom:${string}` {
  return `custom:${id}`;
}

export function readerBodyFontStyle(id: ReaderFontFamily): TextStyle {
  if (id === 'song') {
    return { ...readerFontStyle('serif'), fontWeight: 'normal', fontStyle: 'normal' };
  }
  const family = id === 'system'
    ? undefined
    : id === 'kai' || id === 'fangsong'
      ? LAZY_FONT_FAMILIES[id]
      : getCustomReaderFontFamily(id.slice('custom:'.length));
  return { fontFamily: family, fontWeight: 'normal', fontStyle: 'normal' };
}

async function loadBundledFont(id: LazyReaderFont): Promise<void> {
  const family = LAZY_FONT_FAMILIES[id];
  if (Font.isLoaded(family)) return;
  // Metro 打包两份本地资源，只有请求对应档位时才解析并注册。
  const asset: number = id === 'kai'
    ? require('../../assets/fonts/GlintReaderKai-Regular.ttf')
    : require('../../assets/fonts/GlintReaderFangSong-Regular.ttf');
  await Font.loadAsync({ [family]: asset });
}

export interface ReaderFontsState {
  readonly selected: ReaderFontFamily;
  readonly pending: ReaderFontFamily | null;
  readonly fonts: readonly ReaderCustomFont[];
  readonly importing: boolean;
  readonly deleting: readonly string[];
}

export const INITIAL_READER_FONTS: ReaderFontsState = {
  selected: 'system',
  pending: null,
  fonts: [],
  importing: false,
  deleting: [],
};

const MISSING_FONT_COPY = '这款字体暂时无法使用，已切回系统字体';

// 原生加载可并行。只有已就绪的请求进入写入队列，避免跨越删除或覆盖更新的选择。
const fontWriteQueues = new WeakMap<SqliteDriver, Promise<unknown>>();

function writeReaderFont<T>(driver: SqliteDriver, work: () => Promise<T>): Promise<T> {
  const queue = fontWriteQueues.get(driver) ?? Promise.resolve();
  const result = queue.then(work);
  fontWriteQueues.set(driver, result.catch(() => undefined));
  return result;
}

export function createReaderFontsController({
  driver,
  initialFamily,
  onChange,
  notify,
}: {
  readonly driver: SqliteDriver;
  readonly initialFamily: ReaderFontFamily;
  readonly onChange: (state: ReaderFontsState) => void;
  readonly notify: (message: string) => void;
}) {
  let state = { ...INITIAL_READER_FONTS };
  let active = true;
  let request = 0;
  let durableFamily = initialFamily;

  function update(patch: Partial<ReaderFontsState>): void {
    if (!active) return;
    state = { ...state, ...patch };
    onChange(state);
  }

  function isCurrent(token: number): boolean {
    return active && token === request;
  }

  async function acceptWrite(token: number, family: ReaderFontFamily): Promise<void> {
    if (isCurrent(token)) {
      durableFamily = family;
      update({ selected: family });
    } else if (active && family !== durableFamily) {
      // 请求可能在提交进行中被替换。队列内恢复已确认的档位，再处理下一个写入。
      try {
        await saveReaderPreferences(driver, { fontFamily: durableFamily });
      } catch {
        if (active) notify('字体偏好暂时无法保存，稍后再试一次');
      }
    }
  }

  const fontsReady = writeReaderFont(driver, () => getReaderCustomFonts(driver)).then((fonts) => {
    update({ fonts });
    return true;
  }, () => false);

  async function select(id: ReaderFontFamily, opening = false): Promise<void> {
    if (!active) return;
    const isCustom = id.startsWith('custom:');
    const customId = isCustom ? id.slice('custom:'.length) : null;
    if (customId !== null && state.deleting.includes(customId)) return;

    const token = ++request;
    update({ pending: id });
    try {
      try {
        if (customId !== null) {
          if (!(await fontsReady)) throw new Error('字体清单暂时无法读取');
          if (!isCurrent(token)) return;
          const font = state.fonts.find((item) => item.id === customId);
          if (font === undefined) throw new Error('找不到字体');
          await loadCustomReaderFont(font);
        } else if (id === 'kai' || id === 'fangsong') {
          await loadBundledFont(id);
        }
      } catch {
        if (!isCurrent(token)) return;
        if (isCustom || opening) {
          await writeReaderFont(driver, async () => {
            if (!isCurrent(token)) return;
            if (opening) {
              if (!(await resetReaderFontFamilyIfSelected(driver, id))) return;
            } else {
              await saveReaderPreferences(driver, { fontFamily: 'system' });
            }
            await acceptWrite(token, 'system');
            if (isCurrent(token)) notify(MISSING_FONT_COPY);
          });
        } else {
          notify('这款字体暂时无法加载，稍后再试一次');
        }
        return;
      }
      if (!isCurrent(token)) return;
      if (opening) {
        update({ selected: id });
        return;
      }
      await writeReaderFont(driver, async () => {
        if (!isCurrent(token)) return;
        const saved = await saveReaderPreferences(driver, { fontFamily: id });
        await acceptWrite(token, saved.fontFamily);
        if (saved.fontFamily !== id && isCurrent(token)) notify(MISSING_FONT_COPY);
      });
    } catch {
      if (isCurrent(token)) notify('字体偏好暂时无法保存，稍后再试一次');
    } finally {
      if (isCurrent(token)) update({ pending: null });
    }
  }

  async function importFont(): Promise<void> {
    if (!active || state.importing) return;
    const requestAtStart = request;
    update({ importing: true });
    try {
      await importReaderFont({
        getFonts: () => getReaderCustomFonts(driver),
        commit: (font) => writeReaderFont(driver, async () => {
          await fontsReady;
          if (!active) throw new Error('阅读器已关闭');
          const shouldSelect = isCurrent(requestAtStart);
          await addReaderCustomFont(driver, font, { select: shouldSelect });
          if (shouldSelect) {
            let token = requestAtStart;
            if (isCurrent(token)) {
              token = ++request;
              update({ pending: null });
            }
            await acceptWrite(token, customReaderFontId(font.id));
          }
          update({ fonts: [...state.fonts, font] });
        }),
      });
    } catch (error) {
      if (active) notify(error instanceof Error ? error.message : '字体暂时无法导入，稍后再试一次');
    } finally {
      update({ importing: false });
    }
  }

  async function deleteFont(font: ReaderCustomFont): Promise<void> {
    if (!active || state.deleting.includes(font.id)) return;
    const id = customReaderFontId(font.id);
    if (state.pending === id) {
      request += 1;
      update({ pending: null });
    }
    update({ deleting: [...state.deleting, font.id] });
    try {
      await writeReaderFont(driver, async () => {
        await removeReaderCustomFont(driver, font.id);
        if (durableFamily === id) durableFamily = 'system';
        update({
          selected: state.selected === id ? 'system' : state.selected,
          fonts: state.fonts.filter((item) => item.id !== font.id),
        });
      });
      try {
        await deleteCustomReaderFontFile(font);
      } catch {
        if (active) notify('字体已移出列表，本地文件暂时无法清理');
      }
    } catch {
      if (active) notify('这款字体暂时无法删除，稍后再试一次');
    } finally {
      update({ deleting: state.deleting.filter((id) => id !== font.id) });
    }
  }

  if (initialFamily !== 'system') void select(initialFamily, true);
  return {
    select,
    importFont,
    deleteFont,
    dispose() {
      active = false;
      request += 1;
    },
  };
}
