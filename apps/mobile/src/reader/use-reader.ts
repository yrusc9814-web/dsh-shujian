/**
 * 阅读器打开编排（VAN-241）。
 *
 * 责任：
 * - 用 `initMobileLocalDatabase()` 取同一个 SQLite 驱动，`loadReaderSession()` 一次性
 *   读出书籍 / 章节 / 双进度 / 偏好；
 * - 纯题包（无正文章节）不进空阅读器，直接温和提示；
 * - 打开失败收敛为胶囊提示，绝不把异常抛给界面；
 * - 暴露 `session / request / paperThemeKey` 给宿主渲染 `<BookReaderOverlay>`，
 *   并把「退出后刷新书籍统计」交给宿主回调。
 *
 * 不直接渲染 UI，也不持有任何 Modal：阅读器由宿主以 in-tree absoluteFill 挂载。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { showPillToast } from '../components';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import {
  loadReaderSession,
  type ReaderSession,
} from '../db/reader-store';
import type { ReaderOpenRequest } from './reader-state';

/** 阅读器控制器。 */
export interface ReaderController {
  readonly session: ReaderSession | null;
  readonly request: ReaderOpenRequest | null;
  readonly opening: boolean;
  readonly open: (bookId: string, request: ReaderOpenRequest) => Promise<void>;
  readonly close: () => void;
}

/** `useReader` 选项。 */
export interface UseReaderOptions {
  /** 阅读器关闭后回调（宿主刷新书架 + 详情进度）。 */
  readonly onClosed?: (bookId: string) => void;
}

/** 打开一本书的阅读器（含纯题包守卫）。 */
export function useReader(options: UseReaderOptions = {}): ReaderController {
  const mountedRef = useRef(true);
  const [session, setSession] = useState<ReaderSession | null>(null);
  const [request, setRequest] = useState<ReaderOpenRequest | null>(null);
  const [opening, setOpening] = useState(false);
  const onClosedRef = useRef(options.onClosed);
  const sessionRef = useRef<ReaderSession | null>(null);
  /**
   * 打开请求代数（N-06a）。
   *
   * 连续点两本书 / 打开途中立刻关闭时，先发请求的回包可能晚到：只有代数
   * 仍等于自己那一次时才允许写 `session` / `opening`，避免旧书覆盖新书。
   */
  const openSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onClosedRef.current = options.onClosed;
  }, [options.onClosed]);

  const close = useCallback(() => {
    // 关闭同样递增代数：任何在飞 open 的回包都会因代数不符被丢弃。
    openSeqRef.current += 1;
    const current = sessionRef.current;
    sessionRef.current = null;
    setSession(null);
    setRequest(null);
    setOpening(false);
    if (current !== null) {
      onClosedRef.current?.(current.bookId);
    }
  }, []);

  const open = useCallback(async (bookId: string, nextRequest: ReaderOpenRequest) => {
    const seq = ++openSeqRef.current;
    setOpening(true);
    try {
      let driver = getMobileDatabase();
      if (driver === null) {
        const init = await initMobileLocalDatabase();
        if (!mountedRef.current || seq !== openSeqRef.current) {
          return;
        }
        driver = init.ok ? init.driver : null;
      }
      if (!mountedRef.current || seq !== openSeqRef.current) {
        return;
      }
      if (driver === null) {
        showPillToast({ message: '本地书房还没准备好，稍后再试一次', kind: 'poke' });
        return;
      }
      const loaded = await loadReaderSession(driver, bookId);
      if (!mountedRef.current || seq !== openSeqRef.current) {
        return;
      }
      if (loaded === null) {
        showPillToast({ message: '这本书暂时打不开，回到书房再试一次', kind: 'poke' });
        return;
      }
      if (loaded.chapters.length === 0) {
        showPillToast({
          message: '这册目前只有练习题包，可直接开始刷题或导入正文',
          kind: 'poke',
        });
        return;
      }
      sessionRef.current = loaded;
      setSession(loaded);
      setRequest(nextRequest);
    } catch {
      if (mountedRef.current && seq === openSeqRef.current) {
        showPillToast({ message: '这本书暂时打不开，回到书房再试一次', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current && seq === openSeqRef.current) {
        setOpening(false);
      }
    }
  }, []);

  return { session, request, opening, open, close };
}
