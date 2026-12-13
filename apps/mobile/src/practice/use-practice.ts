/**
 * 训练场控制器（VAN-244 / VAN-245）。
 *
 * 职责边界：
 * - 数据：真实 SQLite 知识卡组、有题书目作用域、断点续练会话；
 * - 动作：翻面推进 `viewed`、标记 `understood`、开新一轮 / 恢复、
 *   提交客观题、推进游标、标记完成；
 * - VAN-245：主观简答双轨（AI 简评 / 参考要点自评）、草稿防抖持久化、
 *   错题复习队列加载与暂停 / 恢复、一键「只练到期错题」；
 * - 每次作答落库后回调 `onAttemptSaved`，由宿主刷新 `library.refresh()`，
 *   让单书详情页的「已掌握题」实时同步；
 * - 所有失败都收敛为温和中文提示（`showPillToast`），绝不向 UI 抛栈。
 *
 * 不直接写 SQL：全部走 `src/db/practice-store`，本文件只做状态编排。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { getErrorCopy, resolveHostAiFetch } from '@glint/core';

import {
  expoSecureSecretStore,
  gradeReaderSubjectiveAnswer,
  readAiSettings,
} from '../ai';
import type {
  GradeSubjectiveFailure,
  GradeSubjectiveOutcome,
  SecretKeyValueStore,
} from '../ai';
import { showPillToast } from '../components';
import { localDateOf } from '../db/checkin-store';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import {
  advanceCardProgress,
  advancePracticeSessionCursor,
  listPracticeCards,
  listPracticeScopeBooks,
  listReviewQueue,
  loadOrStartPracticeSession,
  savePracticeDraft,
  setReviewControl as persistReviewControl,
  submitObjectiveAttempt,
  submitSubjectiveAttempt,
  type PracticeScopeBook,
} from '../db/practice-store';
import { practiceAnswerKey } from './types';
import type {
  PracticeCardItem,
  PracticeQuestionKey,
  PracticeReviewQueue,
  PracticeSession,
  PracticeSessionSnapshot,
  PracticeSubmitResult,
} from './types';

/** 训练场控制器状态。 */
export type PracticeStatus = 'loading' | 'ready' | 'error';

/** 复习控制动作的结果（区分「确实变更」「幂等命中」「写库失败」）。 */
export type ReviewControlOutcome = 'updated' | 'unchanged' | 'failed';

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
  /** 错题复习队列（null = 尚未加载）。 */
  readonly reviewQueue: PracticeReviewQueue | null;
  /** 是否已配置 AI Key（null = 尚未探测）。 */
  readonly hasAiKey: boolean | null;
  /** 当前主观题草稿文本（键同 answers）；UI 直接读。 */
  readonly draftTexts: Readonly<Record<string, string>>;
  /** 正在请求 AI 简评。 */
  readonly grading: boolean;
  /** 进行中的 AI 简评失败状态（成功后清空；按题目作用域隔离，避免串题）。 */
  readonly gradeFailure: GradeSubjectiveFailure | null;
  /** 主动清掉上一题的简评失败提示（翻题 / 切换模式时调用，避免跨题残留）。 */
  readonly clearGradeFailure: () => void;
  /** 保存当前主观题草稿（防抖由 UI 层做；空文本清草稿）。 */
  readonly saveDraft: (input: { bookId: string; questionId: string; text: string }) => Promise<void>;
  /** 提交主观题 AI 简评；成功后自动原子落库。返回 null = 失败（已写入 gradeFailure）。 */
  readonly gradeSubjective: (options?: {
    /** UI 输入框的实时文本；缺省回落到快照里的已落库草稿。 */
    readonly userAnswerText?: string;
  }) => Promise<GradeSubjectiveOutcome | null>;
  /** 取消进行中的 AI 简评。 */
  readonly cancelGrading: () => void;
  /** 提交主观题自评（已掌握 / 需复习）。返回 null = 失败。 */
  readonly selfRateSubjective: (
    mastered: boolean,
    options?: { readonly userAnswerText?: string },
  ) => Promise<PracticeSubmitResult | null>;
  /** 重新加载错题复习队列（作用域变化 / 有任何作答后调用）。 */
  readonly refreshReviewQueue: () => Promise<void>;
  /** 暂停 / 恢复某题复习；返回 'updated' 表示确实变更，'unchanged' 幂等命中，'failed' 写库失败。 */
  readonly setReviewControl: (input: {
    readonly bookId: string;
    readonly questionId: string;
    readonly action: 'pause' | 'resume';
  }) => Promise<ReviewControlOutcome>;
  /** 一键开启「只练到期错题」会话；返回 null 表示今天没有到期错题。 */
  readonly startDueReviewSession: () => Promise<PracticeSession | null>;
}

/** `usePractice` 选项。 */
export interface UsePracticeOptions {
  /** 每次作答成功落库后回调（宿主用它刷新书架与单书详情）。 */
  readonly onAttemptSaved?: () => void;
  /** 初始作用域：单书详情页「直接刷题」传入该书 id。 */
  readonly initialScopeBookId?: string | null;
}

const EMPTY_BOOKS: readonly PracticeScopeBook[] = [];
const EMPTY_DRAFTS: Readonly<Record<string, string>> = {};

/** 训练场控制器。 */
export function usePractice(options: UsePracticeOptions = {}): PracticeController {
  const mountedRef = useRef(true);
  const driverRef = useRef<SqliteDriver | null>(null);
  const cardsTokenRef = useRef(0);
  const reviewTokenRef = useRef(0);
  const onAttemptSavedRef = useRef(options.onAttemptSaved);
  // 静默回写用的作用域镜像：避免 stale closure 把卡组刷回旧作用域。
  const scopeBookIdRef = useRef<string | null>(options.initialScopeBookId ?? null);
  // 会话镜像：让防抖草稿 / AI 简评在异步间隙也能读到最新会话，不依赖渲染时机。
  const sessionRef = useRef<PracticeSession | null>(null);
  const secretStoreRef = useRef<SecretKeyValueStore>(expoSecureSecretStore);
  const gradeAbortRef = useRef<AbortController | null>(null);
  /**
   * 当前 AI 简评请求的归属键：`sessionId\u0000bookId\u0000questionId`。
   *
   * 为什么需要它：请求是异步的，期间用户可能翻页 / 切书 / 开新一轮。
   * 只有归属键仍等于「当前停在的题」时，才允许把 `grading` / `gradeFailure`
   * 写回界面；否则旧请求的早晚到响应会污染新题（例如 B 题继承 A 的失败卡）。
   */
  const gradeOwnerRef = useRef<string | null>(null);
  const [status, setStatus] = useState<PracticeStatus>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [scopeBooks, setScopeBooks] = useState<readonly PracticeScopeBook[]>(EMPTY_BOOKS);
  const [cards, setCards] = useState<readonly PracticeCardItem[]>([]);
  const [scopeBookId, setScopeBookIdState] = useState<string | null>(
    options.initialScopeBookId ?? null,
  );
  const [session, setSessionState] = useState<PracticeSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewQueue, setReviewQueue] = useState<PracticeReviewQueue | null>(null);
  const [hasAiKey, setHasAiKey] = useState<boolean | null>(null);
  const [grading, setGrading] = useState(false);
  const [gradeFailure, setGradeFailure] = useState<GradeSubjectiveFailure | null>(null);

  /** 当前停留题的归属键（用于判断异步回包是否仍属于这题）。 */
  const currentOwnerKey = useCallback((): string | null => {
    const current = sessionRef.current;
    const question = current?.questions[current.snapshot.currentIndex];
    if (current === null || question === undefined) {
      return null;
    }
    return `${current.snapshot.sessionId}\u0000${question.bookId}\u0000${question.questionId}`;
  }, []);

  /** 会话更新的唯一入口：同步镜像 + setState，保证异步动作总能读到最新值。 */
  const applySession = useCallback((next: PracticeSession | null): void => {
    sessionRef.current = next;
    setSessionState(next);
    // 停靠题变了（翻页 / 换书 / 新开一轮）：旧题若还在等 AI，界面上的加载态
    // 与失败卡都属于旧题，必须立刻收掉，绝不能留在新题上。
    const question = next?.questions[next.snapshot.currentIndex];
    const owner =
      next === null || question === undefined
        ? null
        : `${next.snapshot.sessionId}\u0000${question.bookId}\u0000${question.questionId}`;
    if (gradeOwnerRef.current !== null && gradeOwnerRef.current !== owner) {
      setGrading(false);
      setGradeFailure(null);
    }
  }, []);

  /**
   * 用一次落库回包的快照合并会话（异步动作专用）。
   *
   * 为什么不能直接 `applySession`：AI 简评要等网络往返，期间用户可能已翻页 /
   * 切换作用域 / 开了新一轮；若把旧快照整份盖回去，游标会被拽回原题。
   * 因此只接受「同一会话、且回包更新」的快照，否则丢弃。
   */
  const mergeSnapshot = useCallback(
    (nextSnapshot: PracticeSessionSnapshot): void => {
      const latest = sessionRef.current;
      if (latest === null || latest.snapshot.sessionId !== nextSnapshot.sessionId) {
        return;
      }
      if (nextSnapshot.updatedAtMs < latest.snapshot.updatedAtMs) {
        return;
      }
      applySession({ ...latest, snapshot: nextSnapshot });
    },
    [applySession],
  );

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

  /** 按作用域加载错题复习队列；失败保留上一次队列（或 null），不阻塞卡组。 */
  const loadReviewQueue = useCallback(
    async (scope: string | null): Promise<void> => {
      const driver = await resolveDriver();
      if (!mountedRef.current || driver === null) {
        return;
      }
      const token = reviewTokenRef.current + 1;
      reviewTokenRef.current = token;
      try {
        const queue = await listReviewQueue(driver, {
          asOfLocalDate: localDateOf(),
          scopeBookId: scope,
        });
        if (!mountedRef.current || token !== reviewTokenRef.current) {
          return;
        }
        setReviewQueue(queue);
      } catch {
        // 复习队列加载失败不阻塞卡组：保留上一次队列（或 null）。
      }
    },
    [resolveDriver],
  );

  const refreshReviewQueue = useCallback((): Promise<void> => {
    return loadReviewQueue(scopeBookIdRef.current);
  }, [loadReviewQueue]);

  const refreshCards = useCallback(async (): Promise<void> => {
    await loadCards(scopeBookId);
  }, [loadCards, scopeBookId]);

  // 首次挂载：加载书目与卡组、错题复习队列，并恢复既有未完成会话（若有）。
  useEffect(() => {
    void (async () => {
      await loadCards(scopeBookId);
      void loadReviewQueue(scopeBookIdRef.current);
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
          applySession(restored);
        }
      } catch {
        // 会话恢复失败不影响卡组浏览：进入问答模式时会再尝试一次。
      }
    })();
    // 只在首帧执行；作用域变化由 setScopeBookId 主动触发。
  }, []);

  // 首次挂载探测 AI Key 配置；失败一律按未配置（false），绝不向 UI 抛栈。
  useEffect(() => {
    void (async () => {
      try {
        const driver = await resolveDriver();
        if (!mountedRef.current) {
          return;
        }
        if (driver === null) {
          setHasAiKey(false);
          return;
        }
        const settings = await readAiSettings(driver, secretStoreRef.current);
        if (mountedRef.current) {
          setHasAiKey(settings.hasApiKey);
        }
      } catch {
        if (mountedRef.current) {
          setHasAiKey(false);
        }
      }
    })();
  }, []);

  const setScopeBookId = useCallback(
    (bookId: string | null) => {
      const next = bookId !== null && bookId.trim().length > 0 ? bookId.trim() : null;
      setScopeBookIdState(next);
      applySession(null);
      void loadCards(next);
      void loadReviewQueue(next);
    },
    [applySession, loadCards, loadReviewQueue],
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
          applySession(null);
          return null;
        }
        applySession(next);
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
    [applySession, resolveDriver, scopeBookId],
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
          applySession({
            snapshot: result.snapshot,
            questions: current.questions,
            resumed: false,
          });
        }
        if (!result.alreadyAnswered) {
          onAttemptSavedRef.current?.();
          // 客观题答错也会进错题复习：刷新队列让「错题复习」角标保持新鲜。
          void refreshReviewQueue();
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
    [applySession, refreshReviewQueue, resolveDriver, session],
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
        applySession({ snapshot: nextSnapshot, questions: current.questions, resumed: false });
      }
    } catch {
      // 游标推进失败不阻塞作答：下一次作答仍会覆盖写快照。
    }
  }, [applySession, resolveDriver, session]);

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
        applySession({ snapshot: nextSnapshot, questions: current.questions, resumed: false });
      }
    } catch {
      // 同上：完成标记失败不影响已落库的作答。
    }
  }, [applySession, resolveDriver, session]);

  /** 保存主观题草稿（空文本清草稿）；成功后静默合并快照，不触发 onAttemptSaved。 */
  const saveDraft = useCallback(
    async (input: { bookId: string; questionId: string; text: string }): Promise<void> => {
      const current = sessionRef.current;
      if (current === null) {
        return;
      }
      const driver = await resolveDriver();
      if (driver === null) {
        return;
      }
      try {
        const next = await savePracticeDraft(driver, {
          sessionId: current.snapshot.sessionId,
          bookId: input.bookId,
          questionId: input.questionId,
          text: input.text,
        });
        if (!mountedRef.current) {
          return;
        }
        mergeSnapshot(next);
      } catch {
        // 草稿保存失败不打扰用户：下一次输入仍会尝试。
      }
    },
    [mergeSnapshot, resolveDriver],
  );

  /**
   * 取当前主观题的作答文本。
   *
   * 优先用 UI 传入的实时输入（防抖尚未落库时快照里还是旧文本），缺省才回落到
   * 快照 `draftTexts`。注意 `userAnswerText: ''` 是**显式空作答**（用户刚清空），
   * 绝不能当成「未传值」去回读旧草稿——否则会把用户刚删掉的答案再次提交。
   */
  const resolveLiveAnswer = useCallback(
    (input: { readonly userAnswerText?: string } | undefined, answerKey: string): string => {
      const live = input?.userAnswerText;
      if (typeof live === 'string') {
        return live.trim();
      }
      const snapshot = sessionRef.current?.snapshot;
      return (snapshot?.draftTexts?.[answerKey] ?? '').trim();
    },
    [],
  );

  /** 提交主观题 AI 简评：成功自动原子落库，失败写入结构化 gradeFailure。 */
  const gradeSubjective = useCallback(
    async (options?: {
      readonly userAnswerText?: string;
    }): Promise<GradeSubjectiveOutcome | null> => {
    const current = sessionRef.current;
    const question = current?.questions[current.snapshot.currentIndex];
    if (current === null || question === undefined || question.type !== 'subjective') {
      return null;
    }
    const answerKey = practiceAnswerKey(question.bookId, question.questionId);
    if (current.snapshot.answers[answerKey] !== undefined) {
      return null; // 幂等：已判分的题不再发起请求。
    }
    const userAnswer = resolveLiveAnswer(options, answerKey);
    if (userAnswer.length === 0) {
      showPillToast({ message: '先写下你的理解，再提交简评。', kind: 'poke' });
      return null;
    }
    const driver = await resolveDriver();
    if (driver === null) {
      showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
      return null;
    }
    const owner = `${current.snapshot.sessionId}\u0000${question.bookId}\u0000${question.questionId}`;
    gradeOwnerRef.current = owner;
    /** 只有仍停在同一题（同会话同书同题）时才允许改界面状态。 */
    const stillOwner = (): boolean =>
      mountedRef.current && currentOwnerKey() === owner;
    setGrading(true);
    const abort = new AbortController();
    gradeAbortRef.current = abort;
    let outcome: GradeSubjectiveOutcome;
    try {
      outcome = await gradeReaderSubjectiveAnswer({
        driver,
        secretStore: secretStoreRef.current,
        questionPrompt: question.prompt,
        referenceAnswer: question.referenceAnswer,
        rubric: question.rubric,
        evidenceQuote: question.evidenceQuote,
        userAnswer,
        fetch: resolveHostAiFetch() ?? (async () => {
          throw new Error('fetch unavailable');
        }),
        signal: abort.signal,
      });
    } catch {
      // abort（用户主动取消）静默返回；其余异常收敛为脱敏 ai.network。
      if (!abort.signal.aborted && stillOwner()) {
        setGradeFailure({
          ok: false,
          kind: 'error',
          errorCode: 'ai.network',
          copy: getErrorCopy('ai.network'),
          retryable: true,
        });
        showPillToast({ message: '这次简评没能完成，稍后再试一次。', kind: 'poke' });
      }
      return null;
    } finally {
      // 只有回包仍属于当前题时才收起加载态；否则保留新题自己的状态。
      if (stillOwner()) {
        setGrading(false);
      }
      if (gradeAbortRef.current === abort) {
        gradeAbortRef.current = null;
      }
      if (gradeOwnerRef.current === owner) {
        gradeOwnerRef.current = null;
      }
    }
    if (!mountedRef.current) {
      return outcome;
    }
    if (!outcome.ok) {
      // 缺 Key 是全局事实，无论用户翻到哪题都成立。
      if (outcome.kind === 'key_missing') {
        setHasAiKey(false);
      }
      // 失败卡只写回原题：切题后旧失败绝不能盖到新题上。
      if (stillOwner()) {
        setGradeFailure(outcome);
      }
      return outcome;
    }
    if (stillOwner()) {
      setGradeFailure(null);
    }
    try {
      const result = await submitSubjectiveAttempt(driver, {
        sessionId: current.snapshot.sessionId,
        bookId: question.bookId,
        questionId: question.questionId,
        userAnswerText: userAnswer,
        localDate: localDateOf(),
        grade: {
          mode: 'ai',
          aiScore: outcome.score,
          feedback: outcome.feedback,
          strengths: outcome.strengths,
          gaps: outcome.gaps,
        },
      });
      if (mountedRef.current) {
        mergeSnapshot(result.snapshot);
      }
      void refreshReviewQueue();
      onAttemptSavedRef.current?.();
      return outcome;
    } catch {
      // AI 结果已拿到但落库失败：不写 gradeFailure（那代表 AI 失败），只温和提示。
      if (mountedRef.current) {
        showPillToast({ message: '简评结果没能记下，稍后再试一次。', kind: 'poke' });
      }
      return null;
    }
  }, [currentOwnerKey, mergeSnapshot, refreshReviewQueue, resolveDriver, resolveLiveAnswer]);

  const cancelGrading = useCallback((): void => {
    gradeAbortRef.current?.abort();
  }, []);

  /** 清掉上一题的简评失败提示（翻题 / 换模式时调用）。 */
  const clearGradeFailure = useCallback((): void => {
    setGradeFailure(null);
  }, []);

  /** 提交主观题自评（已掌握 / 需复习）；失败温和提示并返回 null。 */
  const selfRateSubjective = useCallback(
    async (
      mastered: boolean,
      options?: { readonly userAnswerText?: string },
    ): Promise<PracticeSubmitResult | null> => {
      const current = sessionRef.current;
      const question = current?.questions[current.snapshot.currentIndex];
      if (current === null || question === undefined || question.type !== 'subjective') {
        return null;
      }
      const answerKey = practiceAnswerKey(question.bookId, question.questionId);
      if (current.snapshot.answers[answerKey] !== undefined) {
        return null; // 幂等：已作答的题不再提交。
      }
      const userAnswer = resolveLiveAnswer(options, answerKey);
      if (userAnswer.length === 0) {
        showPillToast({ message: '先写下你的理解，再自评。', kind: 'poke' });
        return null;
      }
      const driver = await resolveDriver();
      if (driver === null) {
        showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
        return null;
      }
      try {
        const result = await submitSubjectiveAttempt(driver, {
          sessionId: current.snapshot.sessionId,
          bookId: question.bookId,
          questionId: question.questionId,
          userAnswerText: userAnswer,
          localDate: localDateOf(),
          grade: { mode: 'self', selfRatedMastered: mastered },
        });
        if (mountedRef.current) {
          mergeSnapshot(result.snapshot);
          setGradeFailure(null);
        }
        void refreshReviewQueue();
        onAttemptSavedRef.current?.();
        return result;
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '这道题没能记下，稍后再试一次。', kind: 'poke' });
        }
        return null;
      }
    },
    [mergeSnapshot, refreshReviewQueue, resolveDriver, resolveLiveAnswer],
  );

  /** 暂停 / 恢复某题的复习计划；成功后刷新队列，异常温和提示。 */
  const setReviewControl = useCallback(
    async (input: {
      readonly bookId: string;
      readonly questionId: string;
      readonly action: 'pause' | 'resume';
    }): Promise<ReviewControlOutcome> => {
      const driver = await resolveDriver();
      if (driver === null) {
        showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
        return 'failed';
      }
      try {
        const result = await persistReviewControl(driver, {
          bookId: input.bookId,
          questionId: input.questionId,
          action: input.action,
          localDate: localDateOf(),
        });
        if (result.updated) {
          void refreshReviewQueue();
          return 'updated';
        }
        return 'unchanged';
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '这次没能改好复习计划，稍后再试一次。', kind: 'poke' });
        }
        return 'failed';
      }
    },
    [refreshReviewQueue, resolveDriver],
  );

  /** 一键开启「只练到期错题」会话；今天没有到期错题时温和提示并返回 null。 */
  const startDueReviewSession = useCallback(async (): Promise<PracticeSession | null> => {
    const driver = await resolveDriver();
    if (driver === null) {
      showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
      return null;
    }
    try {
      const next = await loadOrStartPracticeSession(driver, {
        scopeBookId: scopeBookIdRef.current,
        localDate: localDateOf(),
        forceNew: true,
        dueOnly: true,
      });
      if (!mountedRef.current) {
        return null;
      }
      if (next === null) {
        showPillToast({ message: '今天没有到期的错题，休息一下也很好。', kind: 'poke' });
        return null;
      }
      applySession(next);
      return next;
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '组卷失败，稍后再试一次。', kind: 'poke' });
      }
      return null;
    }
  }, [applySession, resolveDriver]);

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
    reviewQueue,
    hasAiKey,
    draftTexts: session?.snapshot.draftTexts ?? EMPTY_DRAFTS,
    grading,
    gradeFailure,
    clearGradeFailure,
    saveDraft,
    gradeSubjective,
    cancelGrading,
    selfRateSubjective,
    refreshReviewQueue,
    setReviewControl,
    startDueReviewSession,
  };
}
