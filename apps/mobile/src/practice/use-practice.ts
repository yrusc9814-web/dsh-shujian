/**
 * 训练场控制器（VAN-244）。
 *
 * 职责边界：
 * - 数据：真实 SQLite 知识卡组、有题书目作用域、断点续练会话；
 * - 动作：翻面推进 `viewed`、标记 `understood`、开新一轮 / 恢复、
 *   提交客观题、推进游标、标记完成；
 * - 每次作答落库后回调 `onAttemptSaved`，由宿主刷新 `library.refresh()`，
 *   让单书详情页的「已掌握题」实时同步；
 * - 所有失败都收敛为温和中文提示（`showPillToast`），绝不向 UI 抛栈。
 *
 * 不直接写 SQL：全部走 `src/db/practice-store`，本文件只做状态编排。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { showPillToast } from '../components';
import { localDateOf } from '../db/checkin-store';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import {
  advanceCardProgress,
  advancePracticeSessionCursor,
  listPracticeCards,
  listPracticeScopeBooks,
  loadOrStartPracticeSession,
  submitObjectiveAttempt,
  type PracticeScopeBook,
} from '../db/practice-store';
import type {
  PracticeCardItem,
  PracticeQuestionKey,
  PracticeSession,
  PracticeSubmitResult,
} from './types';

/** 训练场控制器状态。 */
export type PracticeStatus = 'loading' | 'ready' | 'error';

/** 知识卡进度动作的入参（只取定位字段）。 */
export interface PracticeCardRef {
  readonly bookId: string;
  readonly cardId: string;
}

/** 控制器返回值。 */
export interface PracticeController {
  readonly status: PracticeStatus;
  readonly errorMessage: string | null;
  /** 有卡 / 有题的书目（作用域 Chip 行）。 */
  readonly scopeBooks: readonly PracticeScopeBook[];
  /** 当前作用域下的真实知识卡。 */
  readonly cards: readonly PracticeCardItem[];
  /** null = 全部藏书。 */
  readonly scopeBookId: string | null;
  /** 当前微练会话（未开始为 null）。 */
  readonly session: PracticeSession | null;
  /** 正在落库（用于禁用按钮，防连点）。 */
  readonly busy: boolean;
  readonly setScopeBookId: (bookId: string | null) => void;
  /** 恢复 / 新开一轮；返回 null 表示题池为空。 */
  readonly ensureSession: (options?: {
    readonly bookId?: string | null;
    readonly forceNew?: boolean;
    readonly seedQuestions?: readonly PracticeQuestionKey[];
  }) => Promise<PracticeSession | null>;
  /** 翻到背面：静默推进到 viewed（失败只写诊断，不打扰用户）。 */
  readonly markViewed: (card: PracticeCardRef) => void;
  /** 标记已领悟：返回 true 表示本次确实提升。 */
  readonly markUnderstood: (card: PracticeCardRef) => Promise<boolean>;
  /** 提交当前题作答；返回 null 表示失败或会话已失效。 */
  readonly submit: (selection: {
    readonly selectedOptionIndex?: number | null;
    readonly selectedBoolean?: boolean | null;
  }) => Promise<PracticeSubmitResult | null>;
  /** 推进到下一题并持久化游标。 */
  readonly goNext: () => Promise<void>;
  /** 标记本轮完成（第 5 题答完后「查看本轮小结」）。 */
  readonly completeSession: () => Promise<void>;
  /** 重新加载作用域书目与知识卡（进度回写 / 题包变化后）。 */
  readonly refreshCards: () => Promise<void>;
}

/** `usePractice` 选项。 */
export interface UsePracticeOptions {
  /** 每次作答成功落库后回调（宿主用它刷新书架与单书详情）。 */
  readonly onAttemptSaved?: () => void;
  /** 初始作用域：单书详情页「直接刷题」传入该书 id。 */
  readonly initialScopeBookId?: string | null;
}

const EMPTY_BOOKS: readonly PracticeScopeBook[] = [];

/** 训练场控制器。 */
export function usePractice(options: UsePracticeOptions = {}): PracticeController {
  const mountedRef = useRef(true);
  const driverRef = useRef<SqliteDriver | null>(null);
  const cardsTokenRef = useRef(0);
  const onAttemptSavedRef = useRef(options.onAttemptSaved);
  // 静默回写用的作用域镜像：避免 stale closure 把卡组刷回旧作用域。
  const scopeBookIdRef = useRef<string | null>(options.initialScopeBookId ?? null);
  const [status, setStatus] = useState<PracticeStatus>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [scopeBooks, setScopeBooks] = useState<readonly PracticeScopeBook[]>(EMPTY_BOOKS);
  const [cards, setCards] = useState<readonly PracticeCardItem[]>([]);
  const [scopeBookId, setScopeBookIdState] = useState<string | null>(
    options.initialScopeBookId ?? null,
  );
  const [session, setSession] = useState<PracticeSession | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onAttemptSavedRef.current = options.onAttemptSaved;
  }, [options.onAttemptSaved]);

  const resolveDriver = useCallback(async (): Promise<SqliteDriver | null> => {
    const existing = driverRef.current ?? getMobileDatabase();
    if (existing !== null) {
      driverRef.current = existing;
      return existing;
    }
    const init = await initMobileLocalDatabase();
    if (!init.ok) {
      return null;
    }
    driverRef.current = init.driver;
    return init.driver;
  }, []);

  /** 加载作用域书目 + 当前作用域的卡组。 */
  const loadCards = useCallback(
    async (bookId: string | null): Promise<void> => {
      const token = cardsTokenRef.current + 1;
      cardsTokenRef.current = token;
      const driver = await resolveDriver();
      if (!mountedRef.current || token !== cardsTokenRef.current) {
        return;
      }
      if (driver === null) {
        setStatus('error');
        setErrorMessage('本地书房还没有准备好，稍后再试一次。');
        return;
      }
      try {
        const [books, list] = await Promise.all([
          listPracticeScopeBooks(driver),
          listPracticeCards(driver, { bookId }),
        ]);
        if (!mountedRef.current || token !== cardsTokenRef.current) {
          return;
        }
        setScopeBooks(books);
        setCards(list);
        setStatus('ready');
        setErrorMessage(null);
      } catch {
        if (!mountedRef.current || token !== cardsTokenRef.current) {
          return;
        }
        setStatus('error');
        setErrorMessage('训练场加载失败，稍后再试一次。');
      }
    },
    [resolveDriver],
  );

  const refreshCards = useCallback(async (): Promise<void> => {
    await loadCards(scopeBookId);
  }, [loadCards, scopeBookId]);

  // 首次挂载：加载书目与卡组，并恢复既有未完成会话（若有）。
  useEffect(() => {
    void (async () => {
      await loadCards(scopeBookId);
      if (!mountedRef.current) {
        return;
      }
      const driver = driverRef.current;
      if (driver === null) {
        return;
      }
      try {
        const restored = await loadOrStartPracticeSession(driver, {
          scopeBookId,
          localDate: localDateOf(),
        });
        if (mountedRef.current && restored !== null) {
          setSession(restored);
        }
      } catch {
        // 会话恢复失败不影响卡组浏览：进入问答模式时会再尝试一次。
      }
    })();
    // 只在首帧执行；作用域变化由 setScopeBookId 主动触发。
  }, []);

  const setScopeBookId = useCallback(
    (bookId: string | null) => {
      const next = bookId !== null && bookId.trim().length > 0 ? bookId.trim() : null;
      setScopeBookIdState(next);
      setSession(null);
      void loadCards(next);
    },
    [loadCards],
  );

  const ensureSession = useCallback(
    async (request: {
      readonly bookId?: string | null;
      readonly forceNew?: boolean;
      readonly seedQuestions?: readonly PracticeQuestionKey[];
    } = {}): Promise<PracticeSession | null> => {
      const driver = await resolveDriver();
      if (!mountedRef.current) {
        return null;
      }
      if (driver === null) {
        showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
        return null;
      }
      const targetScope =
        request.bookId === undefined
          ? scopeBookId
          : request.bookId !== null && request.bookId.trim().length > 0
            ? request.bookId.trim()
            : null;
      const seedQuestions = request.seedQuestions ?? [];
      try {
        setBusy(true);
        const next = await loadOrStartPracticeSession(driver, {
          scopeBookId: targetScope,
          localDate: localDateOf(),
          forceNew: request.forceNew === true,
          ...(seedQuestions.length > 0 ? { seedQuestions } : {}),
        });
        if (!mountedRef.current) {
          return null;
        }
        if (next === null) {
          setSession(null);
          return null;
        }
        setSession(next);
        if (targetScope !== scopeBookId) {
          setScopeBookIdState(targetScope);
        }
        return next;
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '组卷失败，稍后再试一次。', kind: 'poke' });
        }
        return null;
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [resolveDriver, scopeBookId],
  );

  const markViewed = useCallback(
    (card: PracticeCardRef): void => {
      void (async () => {
        const driver = await resolveDriver();
        if (driver === null) {
          return;
        }
        try {
          await advanceCardProgress(driver, {
            bookId: card.bookId,
            cardId: card.cardId,
            status: 'viewed',
            localDate: localDateOf(),
          });
          await loadCards(scopeBookIdRef.current);
        } catch {
          // 静默：翻看进度失败不该打断阅读体验。
        }
      })();
    },
    [loadCards, resolveDriver],
  );

  // 静默回写用的作用域镜像：避免 stale closure 把卡组刷回旧作用域。
  useEffect(() => {
    scopeBookIdRef.current = scopeBookId;
  }, [scopeBookId]);

  const markUnderstood = useCallback(
    async (card: PracticeCardRef): Promise<boolean> => {
      const driver = await resolveDriver();
      if (driver === null) {
        showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
        return false;
      }
      try {
        const result = await advanceCardProgress(driver, {
          bookId: card.bookId,
          cardId: card.cardId,
          status: 'understood',
          localDate: localDateOf(),
        });
        if (result.updated) {
          await loadCards(scopeBookIdRef.current);
        }
        return result.updated;
      } catch {
        showPillToast({ message: '这一张卡的进度没能记下，稍后再试一次。', kind: 'poke' });
        return false;
      }
    },
    [loadCards, resolveDriver],
  );

  const submit = useCallback(
    async (selection: {
      readonly selectedOptionIndex?: number | null;
      readonly selectedBoolean?: boolean | null;
    }): Promise<PracticeSubmitResult | null> => {
      const current = session;
      const question = current?.questions[current.snapshot.currentIndex];
      if (current === null || question === undefined) {
        return null;
      }
      const driver = await resolveDriver();
      if (driver === null) {
        showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
        return null;
      }
      try {
        setBusy(true);
        const result = await submitObjectiveAttempt(driver, {
          sessionId: current.snapshot.sessionId,
          bookId: question.bookId,
          questionId: question.questionId,
          selectedOptionIndex: selection.selectedOptionIndex ?? null,
          selectedBoolean: selection.selectedBoolean ?? null,
          localDate: localDateOf(),
        });
        if (mountedRef.current) {
          setSession({
            snapshot: result.snapshot,
            questions: current.questions,
            resumed: false,
          });
        }
        if (!result.alreadyAnswered) {
          onAttemptSavedRef.current?.();
        }
        return result;
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '这道题没能记下，稍后再试一次。', kind: 'poke' });
        }
        return null;
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [resolveDriver, session],
  );

  const goNext = useCallback(async (): Promise<void> => {
    const current = session;
    if (current === null) {
      return;
    }
    const driver = await resolveDriver();
    if (driver === null) {
      return;
    }
    try {
      const nextSnapshot = await advancePracticeSessionCursor(driver, {
        sessionId: current.snapshot.sessionId,
        nextIndex: current.snapshot.currentIndex + 1,
      });
      if (mountedRef.current) {
        setSession({ snapshot: nextSnapshot, questions: current.questions, resumed: false });
      }
    } catch {
      // 游标推进失败不阻塞作答：下一次作答仍会覆盖写快照。
    }
  }, [resolveDriver, session]);

  const completeSession = useCallback(async (): Promise<void> => {
    const current = session;
    if (current === null) {
      return;
    }
    const driver = await resolveDriver();
    if (driver === null) {
      return;
    }
    try {
      const nextSnapshot = await advancePracticeSessionCursor(driver, {
        sessionId: current.snapshot.sessionId,
        nextIndex: current.snapshot.currentIndex,
        completed: true,
      });
      if (mountedRef.current) {
        setSession({ snapshot: nextSnapshot, questions: current.questions, resumed: false });
      }
    } catch {
      // 同上：完成标记失败不影响已落库的作答。
    }
  }, [resolveDriver, session]);

  return {
    status,
    errorMessage,
    scopeBooks,
    cards,
    scopeBookId,
    session,
    busy,
    setScopeBookId,
    ensureSession,
    markViewed,
    markUnderstood,
    submit,
    goNext,
    completeSession,
    refreshCards,
  };
}
