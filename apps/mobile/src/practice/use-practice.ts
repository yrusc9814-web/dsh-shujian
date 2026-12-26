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
import type { RoleplayMessage } from '@glint/core';

import {
  expoSecureSecretStore,
  gradeReaderSubjectiveAnswer,
  readPublicAiSettings,
  runReaderRoleplayTurn,
} from '../ai';
import type {
  GradeSubjectiveFailure,
  GradeSubjectiveOutcome,
  RoleplayTurnOutcome,
  SecretKeyValueStore,
} from '../ai';
import { showPillToast } from '../components';
import { localDateOf } from '../db/checkin-store';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import {
  advanceCardProgress,
  advancePracticeSessionCursor,
  isPracticeSessionInvalidatedError,
  listPracticeCards,
  listPracticeScopeBooks,
  listReviewQueue,
  loadOrStartPracticeSession,
  restorePracticeSession,
  savePracticeDraft,
  setReviewControl as persistReviewControl,
  submitObjectiveAttempt,
  submitSubjectiveAttempt,
  type PracticeScopeBook,
} from '../db/practice-store';
import {
  completeRoleplaySession,
  listRoleplayScenarios,
  listRoleplaySummaries,
} from '../db/roleplay-store';
import { practiceAnswerKey, isDrillSnapshot, roleplayAttemptKey, roleplayScenarioKey, ROLEPLAY_TOTAL_ROUNDS } from './types';
import {
  resolvePracticeRevalidation,
  resolveRoleplayTurnEffect,
  shouldSkipSessionRevalidation,
} from './view-model';
import type {
  ExitDrillSessionOutcome,
  PracticeCardItem,
  PracticeQuestionKey,
  PracticeQuestionType,
  PracticeReviewQueue,
  PracticeSession,
  PracticeSessionSnapshot,
  PracticeSubmitResult,
  RoleplayScenarioItem,
  RoleplaySessionState,
  RoleplaySummaryItem,
  RoleplayTerminalReview,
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
  /** 小测题型筛选（VAN-323）：null = 全部题型。 */
  readonly scopeQuestionType: PracticeQuestionType | null;
  /** 当前微练会话（未开始为 null）。 */
  readonly session: PracticeSession | null;
  /** 正在落库（用于禁用按钮，防连点）。 */
  readonly busy: boolean;
  readonly setScopeBookId: (bookId: string | null) => void;
  /**
   * 切换小测题型筛选：同步更新状态与镜像，并递增会话代数让在途组卷作废。
   * 本方法不自动组卷，由调用方随后调用 `ensureSession`（可显式传题型）。
   */
  readonly setScopeQuestionType: (type: PracticeQuestionType | null) => void;
  /** 恢复 / 新开一轮；返回 null 表示题池为空。 */
  readonly ensureSession: (options?: {
    readonly bookId?: string | null;
    readonly forceNew?: boolean;
    readonly seedQuestions?: readonly PracticeQuestionKey[];
    readonly scopeQuestionType?: PracticeQuestionType | null;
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
  /** 设置页保存/清除密钥后调用：立即重读安全存储，无需重启。 */
  readonly refreshAiKeyState: () => Promise<boolean | null>;
  /** 当前主观题草稿文本（键同 answers）；UI 直接读。 */
  readonly draftTexts: Readonly<Record<string, string>>;
  /** 正在请求 AI 简评。 */
  readonly grading: boolean;
  /** 进行中的 AI 简评失败状态（成功后清空；按题目作用域隔离，避免串题）。 */
  readonly gradeFailure: GradeSubjectiveFailure | null;
  /** 主动清掉上一题的简评失败提示（翻题 / 切换模式时调用，避免跨题残留）。 */
  readonly clearGradeFailure: () => void;
  /** 保存当前主观题草稿（防抖由 UI 层做；空文本清草稿）。 */
  readonly saveDraft: (input: {
    /** 写入时那一轮的会话 id（M-09：与当前会话不一致会被直接丢弃）。 */
    readonly sessionId?: string;
    readonly bookId: string;
    readonly questionId: string;
    readonly text: string;
  }) => Promise<void>;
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
  /**
   * 校验当前未完成会话是否仍有效（M3.5-C / R-M06）。
   *
   * 书库内容变更（题包升级删题 / 改题）后由宿主调用：无会话时零副作用；
   * 有会话但已失效时清空并自动重抽，有效时只合并同一会话的新快照。
   */
  readonly revalidateActiveSession: () => Promise<void>;
  /** 暂停 / 恢复某题复习；返回 'updated' 表示确实变更，'unchanged' 幂等命中，'failed' 写库失败。 */
  readonly setReviewControl: (input: {
    readonly bookId: string;
    readonly questionId: string;
    readonly action: 'pause' | 'resume';
  }) => Promise<ReviewControlOutcome>;
  /** 一键开启「只练到期错题」会话；返回 null 表示今天没有到期错题。 */
  readonly startDueReviewSession: () => Promise<PracticeSession | null>;
  /**
   * 开启「现在练一遍」练习会话（无副作用）。
   *
   * 只练传入的这几道题（来源全为 `drill`）：作答只更新会话快照与本地判分，
   * **不写 `quiz_attempts`、不入队 `quiz_attempt`、不改复习排期、不加积分**。
   * 返回 null 表示点名的题都已不可练（已归档 / 题包失配）。
   */
  readonly startDrillSession: (
    questions: readonly PracticeQuestionKey[],
  ) => Promise<PracticeSession | null>;
  /**
   * 退出当前「现在练一遍」会话并恢复磁盘上的普通练习快照（UX-02）。
   *
   * 只做被动恢复：绝不新建 / 覆盖普通快照；返回明确判别结果：
   * - `restored`：恢复磁盘普通练习快照（含原 `currentIndex`）；
   * - `empty`：读库成功但没有可恢复快照（调用方才可新开普通练习）；
   * - `error`：读库失败 / 本地库未就绪（保持原状，绝不冒充无快照）；
   * - `cancelled`：当前不是练习会话，或期间被切走 / 卸载。
   */
  readonly exitDrillSession: () => Promise<ExitDrillSessionOutcome>;
  /** 当前会话是否为「现在练一遍」练习模式（UI 据此显示练习模式说明）。 */
  readonly isDrill: boolean;
  /** 当前作用域下的对练情境（内置剧本 + 知识卡兜底，VAN-246）。 */
  readonly roleplayScenarios: readonly RoleplayScenarioItem[];
  /** 本地已完成的终局复盘卡（按时间倒序，离线可读）。 */
  readonly roleplaySummaries: readonly RoleplaySummaryItem[];
  /** 当前内存态对练（null = 未开局）；**绝不持久化半截草稿**。 */
  readonly roleplaySession: RoleplaySessionState | null;
  /** 选中一个情境并开新局（会 abort 在途请求并递增会话代数）。 */
  readonly startRoleplay: (scenario: RoleplayScenarioItem) => void;
  /** 更新本轮输入草稿（失败重试时原样保留）。 */
  readonly setRoleplayDraft: (text: string) => void;
  /** 提交本轮；第 3 轮成功后会立即原子落库。 */
  readonly submitRoleplayTurn: () => Promise<void>;
  /** 第 3 轮已拿到复盘但落库失败时，只重试保存（不重跑 AI）。 */
  readonly retryRoleplaySave: () => Promise<void>;
  /** 重新开局（保留同一情境，清空对话与复盘）。 */
  readonly resetRoleplay: () => void;
  /** 放弃当前对练（切走模式 / 切书时调用，零落库）。 */
  readonly cancelRoleplay: () => void;
  /** 重新加载情境与历史复盘卡。 */
  readonly refreshRoleplay: () => Promise<void>;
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

/** 小测题型筛选归一化：只接受三种合法枚举，其余一律回到 null（全部题型）。 */
function normalizeQuestionType(value: PracticeQuestionType | null | undefined): PracticeQuestionType | null {
  return value === 'single_choice' || value === 'true_false' || value === 'subjective'
    ? value
    : null;
}

/** 训练场控制器。 */
export function usePractice(options: UsePracticeOptions = {}): PracticeController {
  const mountedRef = useRef(true);
  const driverRef = useRef<SqliteDriver | null>(null);
  const cardsTokenRef = useRef(0);
  const reviewTokenRef = useRef(0);
  const onAttemptSavedRef = useRef(options.onAttemptSaved);
  // 静默回写用的作用域镜像：避免 stale closure 把卡组刷回旧作用域。
  const scopeBookIdRef = useRef<string | null>(options.initialScopeBookId ?? null);
  // 小测题型筛选镜像（VAN-323）：与 `scopeBookIdRef` 同口径，初始为 null（全部题型）。
  const scopeQuestionTypeRef = useRef<PracticeQuestionType | null>(null);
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
  const [scopeQuestionType, setScopeQuestionTypeState] = useState<PracticeQuestionType | null>(
    null,
  );
  const [session, setSessionState] = useState<PracticeSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [reviewQueue, setReviewQueue] = useState<PracticeReviewQueue | null>(null);
  const [hasAiKey, setHasAiKey] = useState<boolean | null>(null);
  const [grading, setGrading] = useState(false);
  const [gradeFailure, setGradeFailure] = useState<GradeSubjectiveFailure | null>(null);
  const [roleplayScenarios, setRoleplayScenarios] = useState<readonly RoleplayScenarioItem[]>([]);
  const [roleplaySummaries, setRoleplaySummaries] = useState<readonly RoleplaySummaryItem[]>([]);
  const [roleplaySession, setRoleplaySessionState] = useState<RoleplaySessionState | null>(null);
  /**
   * 对练会话代数与在途请求隔离（VAN-246 防串场铁律）。
   *
   * `generation` 每次切情境 / 重新开局 / 切换作用域 / 离开模式都递增；
   * 请求只在「代数未变且仍停在同一情境」时才允许写回状态，
   * 迟到的回包既不会串入新情境，也绝不会触发 `completeRoleplaySession`。
   */
  const roleplayGenerationRef = useRef(0);
  const roleplayAbortRef = useRef<AbortController | null>(null);
  const roleplaySessionRef = useRef<RoleplaySessionState | null>(null);
  const roleplayTokenRef = useRef(0);
  /**
   * 已发起过落库的「对练尝试键」集合（内存态去重）。
   *
   * 为什么不能只靠 `saved`：落库是异步的，用户可能在等待期间点「再对一次」，
   * 那会清空 `saved` 并换出新尝试键；若没有这层集合，「同一场 3 轮」就可能
   * 写两次 `roleplay_summaries` 与两条同步事件。失败时会删除该键，允许真正重试。
   */
  const roleplaySavedAttemptsRef = useRef<Set<string>>(new Set());
  /**
   * 提交权锁：`submitRoleplayTurn` 在**首次 await 之前**同步占用。
   *
   * 为什么必须同步占用：`resolveDriver()` 是异步的，若等它返回后才设 `pending`，
   * 用户连点两次就能发出同一轮的两个请求；切情境恰好发生在该挂起点时，
   * 旧提交还能用新代数恢复旧快照并通过归属检查，造成串场。
   */
  const roleplaySubmitInFlightRef = useRef(false);
  /**
   * 保存权锁：同一场对练的终局落库最多一个在途事务。
   *
   * 与 `roleplaySavedAttemptsRef`（跨尝试去重）互补：后者防「同一场写两次」，
   * 前者防「同一场并发写两次」。
   */
  const roleplaySaveInFlightRef = useRef<string | null>(null);
  /**
   * 会话代数（M-09）：`setScopeBookId` / `ensureSession` / `startDueReviewSession`
   * 入口先递增，`await` 返回后若代数已变（用户切书 / 又开了一轮）就直接丢弃结果，
   * 绝不把旧作用域的组卷结果写进新界面，也绝不让它去改 `busy`。
   */
  const sessionGenerationRef = useRef(0);
  /**
   * 组卷 / 提交 `busy` 的归属代数（M3.5-D / C-M04）。
   *
   * 旧请求被抢占后，其 `await` 回来时 `gen !== sessionGenerationRef.current`，
   * 原来的 `setBusy(false)` 会因代际不符被跳过，导致 `busy` 永久为 `true` 锁死题目选项。
   * 统一用 ownerId 归属：抢占方递增代数时立即释放旧 busy；旧请求 finally 里的
   * `releaseBusy(oldOwner)` 因归属不符不会误清新 owner 的 busy。
   */
  const busyGenRef = useRef<number | null>(null);
  const acquireBusy = useCallback((ownerId: number): void => {
    busyGenRef.current = ownerId;
    setBusy(true);
  }, []);
  const releaseBusy = useCallback((ownerId: number): void => {
    if (busyGenRef.current !== ownerId) {
      return;
    }
    busyGenRef.current = null;
    if (mountedRef.current) {
      setBusy(false);
    }
  }, []);
  const releaseStaleBusy = useCallback((nextOwner: number): void => {
    if (busyGenRef.current !== null && busyGenRef.current !== nextOwner) {
      busyGenRef.current = null;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, []);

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
   *
   * M-09：优先按单调 `revision` 拒绝陈旧回包（同一毫秒的乱序回包也能被挡住），
   * 同 revision 时再按 `updatedAtMs` 兜底。
   */
  const mergeSnapshot = useCallback(
    (nextSnapshot: PracticeSessionSnapshot): void => {
      const latest = sessionRef.current;
      if (latest === null || latest.snapshot.sessionId !== nextSnapshot.sessionId) {
        return;
      }
      const nextRevision = nextSnapshot.revision ?? 0;
      const latestRevision = latest.snapshot.revision ?? 0;
      if (nextRevision < latestRevision) {
        return;
      }
      if (nextRevision === latestRevision && nextSnapshot.updatedAtMs < latest.snapshot.updatedAtMs) {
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
      // 卸载即中止在途对练请求：绝不留在后台跑完再回写 / 落库。
      roleplayGenerationRef.current += 1;
      const abort = roleplayAbortRef.current;
      roleplayAbortRef.current = null;
      abort?.abort();
      // N-06b：在飞的主观题 AI 简评同样必须中止，避免卸载后回写 / 白耗流量。
      gradeAbortRef.current?.abort();
      gradeAbortRef.current = null;
      gradeOwnerRef.current = null;
      busyGenRef.current = null;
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
        setErrorMessage('练习加载失败，稍后再试一次。');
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

  /**
   * 按作用域加载对练情境与历史复盘卡。
   *
   * 两个查询互不阻塞：情境读失败仍能看历史复盘卡；反之亦然。
   * 失败一律静默（保留上一次结果），绝不阻塞知识卡组 / 微练 / 复习。
   */
  const loadRoleplay = useCallback(
    async (scope: string | null): Promise<void> => {
      const driver = await resolveDriver();
      if (!mountedRef.current || driver === null) {
        return;
      }
      const token = roleplayTokenRef.current + 1;
      roleplayTokenRef.current = token;
      const [scenarios, summaries] = await Promise.all([
        listRoleplayScenarios(driver, { scopeBookId: scope }).catch(() => null),
        listRoleplaySummaries(driver, { scopeBookId: scope }).catch(() => null),
      ]);
      if (!mountedRef.current || token !== roleplayTokenRef.current) {
        return;
      }
      if (scenarios !== null) {
        setRoleplayScenarios(scenarios);
      }
      if (summaries !== null) {
        setRoleplaySummaries(summaries);
      }
    },
    [resolveDriver],
  );

  const refreshRoleplay = useCallback((): Promise<void> => {
    return loadRoleplay(scopeBookIdRef.current);
  }, [loadRoleplay]);

  /** 对练会话更新的唯一入口：同步镜像 + setState。 */
  const applyRoleplaySession = useCallback((next: RoleplaySessionState | null): void => {
    roleplaySessionRef.current = next;
    setRoleplaySessionState(next);
  }, []);

  /** 清空对练列表（切书瞬间先清，避免旧书情境在新作用域下仍可点）。 */
  const clearRoleplayLists = useCallback((): void => {
    roleplayTokenRef.current += 1;
    setRoleplayScenarios([]);
    setRoleplaySummaries([]);
  }, []);

  /**
   * 中断在途对练请求并让所有迟到回包失效。
   *
   * `generation` 必须**先**递增再 abort：即使 abort 触发的 reject 微任务先跑，
   * 它读到的代数也已经不是自己的那一代，绝不会写回状态。
   */
  const invalidateRoleplay = useCallback((): void => {
    roleplayGenerationRef.current += 1;
    const abort = roleplayAbortRef.current;
    roleplayAbortRef.current = null;
    abort?.abort();
  }, []);

  // 首次挂载：加载书目与卡组、错题复习队列；会话恢复严格区分「被动 / 主动」。
  //
  // M-08：从底栏直接进训练页（`initialScopeBookId == null`）只能**被动恢复**
  // `restorePracticeSession` —— 绝不调用组卷入口，否则会把单书未完成会话
  // 覆盖成「全部藏书新卷」。
  //
  // M-09：单书详情页「直接刷题」（`initialScopeBookId` 非空）时，`PracticeScreen`
  // 的 request effect 已经直接 `bootQuiz` → `ensureSession` 负责组卷 / 恢复；
  // 这里再组一次就是双组卷竞态（后到的回包可能覆盖先到的会话），因此挂载路径
  // 对主动进入只加载目录，绝不重复组卷。
  useEffect(() => {
    void (async () => {
      // M3.5-D / C-M04：必须在 `await loadCards` 之前立即采集挂载代数。
      // 否则卡组加载期间用户手点书目 Chip 递增代数后，迟到的被动恢复会覆盖新选的书。
      const mountGen = sessionGenerationRef.current;
      await loadCards(scopeBookId);
      void loadReviewQueue(scopeBookIdRef.current);
      void loadRoleplay(scopeBookIdRef.current);
      if (!mountedRef.current) {
        return;
      }
      const driver = driverRef.current;
      if (driver === null) {
        return;
      }
      // 主动进入（单书「直接刷题」）：组卷由 request effect 唯一负责。
      if (options.initialScopeBookId != null) {
        return;
      }
      try {
        const restored = await restorePracticeSession(driver, {
          shouldCommit: () => mountedRef.current && mountGen === sessionGenerationRef.current,
        });
        if (
          !mountedRef.current ||
          mountGen !== sessionGenerationRef.current ||
          restored === null
        ) {
          return;
        }
        applySession(restored);
        // VAN-323：恢复成功后同步对齐题型筛选（即使 scopeBookId 没变也要对齐）。
        const restoredQuestionType = restored.snapshot.scopeQuestionType ?? null;
        scopeQuestionTypeRef.current = restoredQuestionType;
        setScopeQuestionTypeState(restoredQuestionType);
        // 快照自带的作用域与当前（默认全部藏书）不一致时，界面必须对齐到快照，
        // 并按该书作用域重新加载卡组 / 复习队列 / 对练。
        const restoredScope = restored.snapshot.scopeBookId;
        const scopeChanged = restoredScope !== scopeBookIdRef.current;
        scopeBookIdRef.current = restoredScope;
        setScopeBookIdState(restoredScope);
        if (scopeChanged) {
          void loadCards(restoredScope);
          void loadReviewQueue(restoredScope);
          void loadRoleplay(restoredScope);
        }
      } catch {
        // 会话恢复失败不影响卡组浏览：进入问答模式时会再尝试一次。
      }
    })();
    // 只在首帧执行；作用域变化由 setScopeBookId 主动触发。
  }, []);

  // AI Key 探测（挂载初始探测 + 设置页保存/清除后实时刷新共用）。
  // 失败一律按未配置（false），绝不向 UI 抛栈。
  const refreshAiKeyState = useCallback(async (): Promise<boolean | null> => {
    try {
      const driver = await resolveDriver();
      if (!mountedRef.current) {
        return null;
      }
      if (driver === null) {
        setHasAiKey(false);
        return false;
      }
      const settings = await readPublicAiSettings(driver, secretStoreRef.current);
      if (mountedRef.current) {
        setHasAiKey(settings.hasApiKey);
      }
      return settings.hasApiKey;
    } catch {
      if (mountedRef.current) {
        setHasAiKey(false);
      }
      return false;
    }
  }, [resolveDriver]);

  // 首次挂载探测 AI Key 配置；失败一律按未配置（false），绝不向 UI 抛栈。
  useEffect(() => {
    void refreshAiKeyState();
  }, [refreshAiKeyState]);

  const setScopeBookId = useCallback(
    (bookId: string | null) => {
      // 切书即让所有在途组卷结果失效（代数递增），并立即释放被作废请求的 busy 锁。
      sessionGenerationRef.current += 1;
      releaseStaleBusy(sessionGenerationRef.current);
      const next = bookId !== null && bookId.trim().length > 0 ? bookId.trim() : null;
      // M3.5-C / R-M05：同步更新作用域镜像，后续任何组卷 / 落库都以新书为准，
      // 绝不把旧书的组卷结果写进「已切走」的界面或数据库。
      scopeBookIdRef.current = next;
      // 切书即放弃当前对练：abort 在途请求 + 失效迟到回包，零落库。
      invalidateRoleplay();
      applyRoleplaySession(null);
      // 旧书的情境 / 复盘必须立刻清空：否则新作用域下仍能点到旧书情境，
      // 开局时代数与情境键都会「恰好」通过校验，形成串场。
      clearRoleplayLists();
      setScopeBookIdState(next);
      applySession(null);
      void loadCards(next);
      void loadReviewQueue(next);
      void loadRoleplay(next);
      // VAN-323：换书保留当前题型筛选，绝不重置（新快照 / 组卷由调用方带当前题型发起）。
    },
    [
      applyRoleplaySession,
      applySession,
      clearRoleplayLists,
      invalidateRoleplay,
      loadCards,
      loadReviewQueue,
      loadRoleplay,
      releaseStaleBusy,
    ],
  );

  /**
   * 切换小测题型筛选（VAN-323）：同步更新状态 + 镜像，并递增会话代数，
   * 让在途组卷结果作废；绝不在此自动组卷（由调用方 `ensureSession` 发起）。
   */
  const setScopeQuestionType = useCallback(
    (type: PracticeQuestionType | null): void => {
      const normalized = normalizeQuestionType(type);
      sessionGenerationRef.current += 1;
      releaseStaleBusy(sessionGenerationRef.current);
      scopeQuestionTypeRef.current = normalized;
      setScopeQuestionTypeState(normalized);
    },
    [releaseStaleBusy],
  );

  const ensureSession = useCallback(
    async (request: {
      readonly bookId?: string | null;
      readonly forceNew?: boolean;
      readonly seedQuestions?: readonly PracticeQuestionKey[];
      readonly scopeQuestionType?: PracticeQuestionType | null;
    } = {}): Promise<PracticeSession | null> => {
      const gen = ++sessionGenerationRef.current;
      // M3.5-D / C-M04：抢占旧组卷时立即释放旧 busy，避免旧请求 finally 因代数不符跳过清理而永久锁死。
      releaseStaleBusy(gen);
      // VAN-323：显式传入题型时先对齐状态 / 镜像；省略时沿用当前题型镜像。
      const targetQuestionType =
        request.scopeQuestionType === undefined
          ? scopeQuestionTypeRef.current
          : normalizeQuestionType(request.scopeQuestionType);
      if (request.scopeQuestionType !== undefined) {
        scopeQuestionTypeRef.current = targetQuestionType;
        setScopeQuestionTypeState(targetQuestionType);
      }
      const driver = await resolveDriver();
      if (!mountedRef.current || gen !== sessionGenerationRef.current) {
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
        acquireBusy(gen);
        const next = await loadOrStartPracticeSession(driver, {
          scopeBookId: targetScope,
          scopeQuestionType: targetQuestionType,
          localDate: localDateOf(),
          forceNew: request.forceNew === true,
          ...(seedQuestions.length > 0 ? { seedQuestions } : {}),
          // M3.5-C / R-B04：代数已变（用户切书 / 又组了一次）时绝不落盘污染活跃会话。
          shouldCommit: () => mountedRef.current && gen === sessionGenerationRef.current,
        });
        // 代数不一致（用户已切书 / 又点了一次组卷）：丢弃结果，绝不覆盖新状态。
        if (!mountedRef.current || gen !== sessionGenerationRef.current) {
          return null;
        }
        if (next === null) {
          applySession(null);
          return null;
        }
        applySession(next);
        // VAN-323：成功后以快照实际题型为准对齐状态 / 镜像。
        const nextQuestionType = next.snapshot.scopeQuestionType ?? null;
        scopeQuestionTypeRef.current = nextQuestionType;
        setScopeQuestionTypeState(nextQuestionType);
        if (targetScope !== scopeBookId) {
          // 组卷会隐式切换作用域：与显式切书一致，先失效并清空对练列表，
          // 绝不让旧书情境在新作用域下继续可点。
          invalidateRoleplay();
          applyRoleplaySession(null);
          clearRoleplayLists();
          setScopeBookIdState(targetScope);
          void loadRoleplay(targetScope);
        }
        return next;
      } catch {
        if (mountedRef.current && gen === sessionGenerationRef.current) {
          showPillToast({ message: '组卷失败，稍后再试一次。', kind: 'poke' });
        }
        return null;
      } finally {
        // M3.5-D / C-M04：按归属代数释放 busy，绝不误清新 owner 的锁，也绝不遗留永久 busy。
        releaseBusy(gen);
      }
    },
    [
      acquireBusy,
      applyRoleplaySession,
      applySession,
      clearRoleplayLists,
      invalidateRoleplay,
      loadRoleplay,
      releaseBusy,
      releaseStaleBusy,
      resolveDriver,
      scopeBookId,
    ],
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

  /**
   * 题包中途热升级导致旧会话失效（M-10 / M3.5-C：结构化错误优先）。
   *
   * 落库层抛出的是 `PracticeSessionInvalidatedError`（题目被删 / 归档 / 对齐失效 /
   * 内容签名不一致）：这类失败绝不能当成普通写库失败静默吞掉 ——
   * 用户面前的题已经和快照不是同一道题了。
   */
  const isStaleSessionError = useCallback((error: unknown): boolean => {
    return (
      isPracticeSessionInvalidatedError(error) ||
      (error instanceof Error && error.message.includes('在练习途中更新了'))
    );
  }, []);

  /**
   * 从失效会话中恢复（M-10 / R-M06）。
   *
   * 丢弃当前会话、温和提示，并按当前作用域**强制新开**一组（绝不试图恢复
   * 已经失效的死题）；组卷失败则保持空会话，用户可手动再点「开始微练」。
   */
  const recoverFromStaleSession = useCallback(async (): Promise<void> => {
    // 练习模式（drill）绝不能被「自动重抽」变成普通练习：那样作答就会写库、
    // 改排期、加积分。练习会话失效时只清空并温和提示，由用户自己决定要不要再练。
    if (isDrillSnapshot(sessionRef.current?.snapshot ?? null)) {
      showPillToast({ message: '这道题刚刚更新了，这次练习先到这里。', kind: 'poke' });
      applySession(null);
      return;
    }
    showPillToast({
      message: '题包刚刚更新，已为你刷新本组练习',
      kind: 'poke',
    });
    applySession(null);
    const next = await ensureSession({
      bookId: scopeBookIdRef.current,
      forceNew: true,
      // VAN-323：自动重抽沿用当前题型筛选。
      scopeQuestionType: scopeQuestionTypeRef.current,
    });
    if (!mountedRef.current || next === null) {
      return;
    }
    void loadCards(scopeBookIdRef.current);
    void refreshReviewQueue();
  }, [applySession, ensureSession, loadCards, refreshReviewQueue]);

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
          // M-15：领悟卡数变化会直接改今日页「累计领悟卡数」，宿主必须立即刷新。
          onAttemptSavedRef.current?.();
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
      const drill = isDrillSnapshot(current.snapshot);
      const driver = await resolveDriver();
      if (driver === null) {
        showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
        return null;
      }
      // M3.5-D / C-M04：提交也纳入 busy 归属管理（代数取值，不与组卷互相误清）。
      const owner = sessionGenerationRef.current;
      try {
        acquireBusy(owner);
        const result = await submitObjectiveAttempt(driver, {
          sessionId: current.snapshot.sessionId,
          bookId: question.bookId,
          questionId: question.questionId,
          selectedOptionIndex: selection.selectedOptionIndex ?? null,
          selectedBoolean: selection.selectedBoolean ?? null,
          localDate: localDateOf(),
        });
        if (mountedRef.current) {
          // M3.5-C / R-M05：统一走 `mergeSnapshot` —— 切书后 `sessionRef` 已清空，
          // 迟到的旧会话快照绝不能被 `applySession` 强行盖回来。
          mergeSnapshot(result.snapshot);
        }
        // 练习模式没有任何落库副作用：绝不通知宿主重算（积分 / 书架 / 今日页都不该动）。
        if (!result.alreadyAnswered && !drill) {
          onAttemptSavedRef.current?.();
          // 客观题答错也会进错题复习：刷新队列让「错题复习」角标保持新鲜。
          void refreshReviewQueue();
        }
        return result;
      } catch (error) {
        if (mountedRef.current) {
          // M-10：题包中途热升级导致旧会话失效时，给出温和提示并刷新当前会话。
          if (isStaleSessionError(error)) {
            await recoverFromStaleSession();
          } else {
            showPillToast({ message: '这道题没能记下，稍后再试一次。', kind: 'poke' });
          }
        }
        return null;
      } finally {
        releaseBusy(owner);
      }
    },
    [acquireBusy, mergeSnapshot, recoverFromStaleSession, refreshReviewQueue, releaseBusy, resolveDriver, session],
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
      // M3.5-C / R-M05：切书后 `sessionRef` 已清空 / 换会话，旧会话游标绝不盖回。
      if (mountedRef.current) {
        mergeSnapshot(nextSnapshot);
      }
    } catch {
      // 游标推进失败不阻塞作答：下一次作答仍会覆盖写快照。
    }
  }, [mergeSnapshot, resolveDriver, session]);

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
      // 同上：只接受仍属于当前会话、且更新版本的回包。
      if (mountedRef.current) {
        mergeSnapshot(nextSnapshot);
      }
    } catch {
      // 同上：完成标记失败不影响已落库的作答。
    }
  }, [mergeSnapshot, resolveDriver, session]);

  /**
   * 保存主观题草稿（空文本清草稿）；成功后静默合并快照，不触发 onAttemptSaved。
   *
   * M-09：调用方必须带上「写入时那一轮的 sessionId」。若它与控制器当前会话
   * 不一致，说明期间已开新一轮 —— 直接丢弃，绝不把上一轮的文字写进新会话。
   */
  const saveDraft = useCallback(
    async (input: {
      readonly sessionId?: string;
      readonly bookId: string;
      readonly questionId: string;
      readonly text: string;
    }): Promise<void> => {
      const current = sessionRef.current;
      if (current === null) {
        return;
      }
      const targetSessionId = input.sessionId ?? current.snapshot.sessionId;
      if (targetSessionId !== current.snapshot.sessionId) {
        return;
      }
      const driver = await resolveDriver();
      if (driver === null) {
        return;
      }
      try {
        const next = await savePracticeDraft(driver, {
          sessionId: targetSessionId,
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
      // 练习模式没有任何落库副作用：绝不通知宿主重算，也不刷新复习队列。
      if (!isDrillSnapshot(current.snapshot)) {
        void refreshReviewQueue();
        onAttemptSavedRef.current?.();
      }
      return outcome;
    } catch (error) {
      // AI 结果已拿到但落库失败：不写 gradeFailure（那代表 AI 失败），只温和提示。
      if (mountedRef.current) {
        if (isStaleSessionError(error)) {
          await recoverFromStaleSession();
        } else {
          showPillToast({ message: '简评结果没能记下，稍后再试一次。', kind: 'poke' });
        }
      }
      return null;
    }
  }, [
    currentOwnerKey,
    isStaleSessionError,
    mergeSnapshot,
    recoverFromStaleSession,
    refreshReviewQueue,
    resolveDriver,
    resolveLiveAnswer,
  ]);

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
        // 练习模式没有任何落库副作用：绝不通知宿主重算，也不刷新复习队列。
        if (!isDrillSnapshot(current.snapshot)) {
          void refreshReviewQueue();
          onAttemptSavedRef.current?.();
        }
        return result;
      } catch (error) {
        if (mountedRef.current) {
          if (isStaleSessionError(error)) {
            await recoverFromStaleSession();
          } else {
            showPillToast({ message: '这道题没能记下，稍后再试一次。', kind: 'poke' });
          }
        }
        return null;
      }
    },
    [
      isStaleSessionError,
      mergeSnapshot,
      recoverFromStaleSession,
      refreshReviewQueue,
      resolveDriver,
      resolveLiveAnswer,
    ],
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
          // M-15：暂停 / 恢复会改「到期复习数」，宿主必须立即重算今日页。
          onAttemptSavedRef.current?.();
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

  /**
   * 校验当前未完成会话（M3.5-C / R-M06 / M3.5-D / C-M01, C-M02）。
   *
   * 书库内容变更（题包升级删题 / 改题 / 归档）后由宿主 `refreshCatalog` 调用：
   * - 当前无会话或**本轮已完成**：零副作用（答完 5 题停在小结页时绝不能被重开新卷）；
   * - 会话已失效（`restorePracticeSession` 返回 null）：温和提示后自动重抽；
   * - 会话仍有效：同步刷新快照与 `questions` 展示视图（题包只润色了解析 / 引文时
   *   当前题目视图也要即时拿到新文案）。
   */
  const revalidateActiveSession = useCallback(async (): Promise<void> => {
    const current = sessionRef.current;
    // M3.5-D / C-M01：已完成会话绝不能被目录刷新当成失效会话重开。
    if (shouldSkipSessionRevalidation(current) || current === null) {
      return;
    }
    // 练习模式（drill）是只属于本轮的临时会话：目录刷新绝不校验、绝不重抽、绝不提示。
    // （`restorePracticeSession` 按设计不恢复练习会话，这里必须提前短路，
    //   否则一次书库刷新就会把用户正在练的题判成「失效」并清空。）
    if (isDrillSnapshot(current.snapshot)) {
      return;
    }
    const driver = await resolveDriver();
    if (!mountedRef.current || driver === null) {
      return;
    }
    try {
      const restored = await restorePracticeSession(driver);
      if (!mountedRef.current) {
        return;
      }
      // M3.5-D / C-M01, C-M02：纯函数决策 —— 期间已完成 / 切走 → 丢弃；
      // 失效 → 重抽；仍有效 → 同步刷新快照与 `questions` 展示视图。
      const decision = resolvePracticeRevalidation({
        expectedSessionId: current.snapshot.sessionId,
        latest: sessionRef.current,
        restored,
      });
      if (decision.kind === 'discard') {
        return;
      }
      if (decision.kind === 'recover') {
        await recoverFromStaleSession();
        return;
      }
      applySession(decision.session);
    } catch {
      // 校验失败保持现状：下一次提交仍会走同一套失效识别。
    }
  }, [applySession, recoverFromStaleSession, resolveDriver]);

  /** 一键开启「只练到期错题」会话；今天没有到期错题时温和提示并返回 null。 */
  const startDueReviewSession = useCallback(async (): Promise<PracticeSession | null> => {
    const gen = ++sessionGenerationRef.current;
    // M3.5-D / C-M04：抢占旧组卷时立即释放旧 busy。
    releaseStaleBusy(gen);
    // VAN-323：进入到期错题小测前自动复位题型筛选为 null（全部题型）。
    scopeQuestionTypeRef.current = null;
    setScopeQuestionTypeState(null);
    const driver = await resolveDriver();
    if (!mountedRef.current || gen !== sessionGenerationRef.current) {
      return null;
    }
    if (driver === null) {
      showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
      return null;
    }
    try {
      acquireBusy(gen);
      const next = await loadOrStartPracticeSession(driver, {
        scopeBookId: scopeBookIdRef.current,
        localDate: localDateOf(),
        forceNew: true,
        dueOnly: true,
        scopeQuestionType: null,
        // M3.5-C / R-B04：组卷期间切书 → 不落盘，界面也绝不用旧作用域结果。
        shouldCommit: () => mountedRef.current && gen === sessionGenerationRef.current,
      });
      if (!mountedRef.current || gen !== sessionGenerationRef.current) {
        return null;
      }
      if (next === null) {
        showPillToast({ message: '今天没有到期的错题，休息一下也很好。', kind: 'poke' });
        return null;
      }
      applySession(next);
      return next;
    } catch {
      if (mountedRef.current && gen === sessionGenerationRef.current) {
        showPillToast({ message: '组卷失败，稍后再试一次。', kind: 'poke' });
      }
      return null;
    } finally {
      releaseBusy(gen);
    }
  }, [acquireBusy, applySession, releaseBusy, releaseStaleBusy, resolveDriver]);

  /**
   * 开启「现在练一遍」练习会话（无副作用）。
   *
   * 只练点名的这几道题（来源全为 `drill`）：作答只更新会话快照与本地判分，
   * **不写 `quiz_attempts`、不入队 `quiz_attempt`、不改复习排期、不加积分**。
   * 作用域固定传 `null`：练习只认点名的那几道题，绝不因为当前书目 Chip
   * 恰好不包含某道题就把它悄悄丢掉。
   */
  const startDrillSession = useCallback(
    async (questions: readonly PracticeQuestionKey[]): Promise<PracticeSession | null> => {
      if (questions.length === 0) {
        showPillToast({ message: '这里没有可以练的题。', kind: 'poke' });
        return null;
      }
      const gen = ++sessionGenerationRef.current;
      releaseStaleBusy(gen);
      // VAN-323：进入「现在练一遍」小测前自动复位题型筛选为 null（全部题型）。
      scopeQuestionTypeRef.current = null;
      setScopeQuestionTypeState(null);
      const driver = await resolveDriver();
      if (!mountedRef.current || gen !== sessionGenerationRef.current) {
        return null;
      }
      if (driver === null) {
        showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
        return null;
      }
      try {
        acquireBusy(gen);
        const next = await loadOrStartPracticeSession(driver, {
          scopeBookId: null,
          localDate: localDateOf(),
          forceNew: true,
          drill: true,
          seedQuestions: questions,
          scopeQuestionType: null,
          shouldCommit: () => mountedRef.current && gen === sessionGenerationRef.current,
        });
        if (!mountedRef.current || gen !== sessionGenerationRef.current) {
          return null;
        }
        if (next === null) {
          showPillToast({ message: '这道题已经不能练了，稍后再试一次。', kind: 'poke' });
          return null;
        }
        applySession(next);
        return next;
      } catch {
        if (mountedRef.current && gen === sessionGenerationRef.current) {
          showPillToast({ message: '组卷失败，稍后再试一次。', kind: 'poke' });
        }
        return null;
      } finally {
        releaseBusy(gen);
      }
    },
    [acquireBusy, applySession, releaseBusy, releaseStaleBusy, resolveDriver],
  );

  /**
   * 退出「现在练一遍」并被动恢复磁盘上的普通练习（UX-02）。
   *
   * drill 只驻内存，正常返回后这里调用 `restorePracticeSession` 读回真实练习
   * 快照（含原题序与当前题号），绝不新建、绝不覆盖。
   * 返回值必须区分「无快照」「读库失败」「被切走」：读库失败绝不能当成空快照，
   * 否则调用方会误开新一轮普通练习并覆盖磁盘既有进度。
   */
  const exitDrillSession = useCallback(async (): Promise<ExitDrillSessionOutcome> => {
    const current = sessionRef.current;
    if (current === null || !isDrillSnapshot(current.snapshot)) {
      return { status: 'cancelled' };
    }
    const gen = ++sessionGenerationRef.current;
    releaseStaleBusy(gen);
    const driver = await resolveDriver();
    if (!mountedRef.current || gen !== sessionGenerationRef.current) {
      return { status: 'cancelled' };
    }
    if (driver === null) {
      return { status: 'error' };
    }
    try {
      const restored = await restorePracticeSession(driver, {
        shouldCommit: () => mountedRef.current && gen === sessionGenerationRef.current,
      });
      if (!mountedRef.current || gen !== sessionGenerationRef.current) {
        return { status: 'cancelled' };
      }
      if (restored === null) {
        applySession(null);
        return { status: 'empty' };
      }
      applySession(restored);
      // VAN-323：退出练习恢复普通快照后同步对齐题型筛选。
      const restoredQuestionType = restored.snapshot.scopeQuestionType ?? null;
      scopeQuestionTypeRef.current = restoredQuestionType;
      setScopeQuestionTypeState(restoredQuestionType);
      // 普通快照可能属于另一本书：与首次进入训练页的被动恢复保持同一口径。
      const restoredScope = restored.snapshot.scopeBookId;
      if (restoredScope !== scopeBookIdRef.current) {
        scopeBookIdRef.current = restoredScope;
        setScopeBookIdState(restoredScope);
        void loadCards(restoredScope);
        void loadReviewQueue(restoredScope);
        void loadRoleplay(restoredScope);
      }
      return { status: 'restored', session: restored };
    } catch {
      // 读库失败：保持当前会话与磁盘快照原样，交给调用方温和提示重试。
      return { status: 'error' };
    }
  }, [
    applySession,
    loadCards,
    loadReviewQueue,
    loadRoleplay,
    releaseStaleBusy,
    resolveDriver,
  ]);

  /**
   * 选中一个情境开新局（VAN-246）。
   *
   * 铁律：开局只写内存态，**绝不落库**；切情境先失效在途请求，
   * 迟到的第 2 / 3 轮回包绝不可能串进新情境。
   */
  const startRoleplay = useCallback(
    (scenario: RoleplayScenarioItem): void => {
      // 作用域守卫：只允许开当前所选书目的情境，旧列表残留绝不串场。
      const scope = scopeBookIdRef.current;
      if (scope !== null && scenario.bookId !== scope) {
        showPillToast({ message: '这本书的情境已经换了，请重新选择。', kind: 'poke' });
        return;
      }
      // 开场白是开局的前提：空字符串绝不进入内存态（否则首条 history 非法）。
      if (scenario.opponentOpening.trim().length === 0) {
        return;
      }
      invalidateRoleplay();
      applyRoleplaySession({
        bookId: scenario.bookId,
        bookTitle: scenario.bookTitle,
        scenarioId: scenario.scenarioId,
        scenarioTitle: scenario.title,
        scenarioContext: scenario.context,
        goal: scenario.goal,
        rubric: scenario.rubric,
        messages: [{ role: 'opponent', content: scenario.opponentOpening }],
        round: 1,
        draft: '',
        pending: false,
        failure: null,
        terminal: null,
        saved: null,
        saveFailed: false,
        startedAtMs: Date.now(),
      });
    },
    [applyRoleplaySession, invalidateRoleplay],
  );

  /** 本轮输入的本地草稿：只进内存，失败时原样保留供重试。 */
  const setRoleplayDraft = useCallback(
    (text: string): void => {
      const current = roleplaySessionRef.current;
      if (current === null || current.pending || current.saved !== null) {
        return;
      }
      applyRoleplaySession({ ...current, draft: text, failure: null });
    },
    [applyRoleplaySession],
  );

  /** 重新开局：保留同一情境，清空对话与复盘（同样 `generation + 1`）。 */
  const resetRoleplay = useCallback((): void => {
    const current = roleplaySessionRef.current;
    if (current === null) {
      return;
    }
    // 开场白永远来自首条对手消息（`startRoleplay` 已保证非空）；
    // 万一脏数据为空则直接放弃，绝不构造出空消息的新局。
    const opening = current.messages[0];
    if (opening === undefined || opening.role !== 'opponent' || opening.content.trim().length === 0) {
      return;
    }
    invalidateRoleplay();
    applyRoleplaySession({
      bookId: current.bookId,
      bookTitle: current.bookTitle,
      scenarioId: current.scenarioId,
      scenarioTitle: current.scenarioTitle,
      scenarioContext: current.scenarioContext,
      goal: current.goal,
      rubric: current.rubric,
      messages: [{ role: 'opponent', content: opening.content }],
      round: 1,
      draft: '',
      pending: false,
      failure: null,
      terminal: null,
      saved: null,
      saveFailed: false,
      startedAtMs: Date.now(),
    });
  }, [applyRoleplaySession, invalidateRoleplay]);

  /** 放弃当前对练（切模式 / 切书 / 返回）：abort + 失效，零新增行。 */
  const cancelRoleplay = useCallback((): void => {
    invalidateRoleplay();
    applyRoleplaySession(null);
  }, [applyRoleplaySession, invalidateRoleplay]);

  /** 第 3 轮终局原子落库（AI 已拿到复盘时才会调用）。 */
  const persistRoleplayTerminal = useCallback(
    async (
      driver: SqliteDriver,
      session: RoleplaySessionState,
      terminal: RoleplayTerminalReview,
      generation: number,
    ): Promise<void> => {
      const attemptKey = roleplayAttemptKey(session);
      // 同一场对练最多落库一次：「再对一次」/ 重复点「重试保存」都不会二次入队。
      if (roleplaySavedAttemptsRef.current.has(attemptKey)) {
        return;
      }
      // 同一场对练最多一个在途事务：连点「重试保存」在第一个 await 前就被挡掉。
      if (roleplaySaveInFlightRef.current === attemptKey) {
        return;
      }
      roleplaySavedAttemptsRef.current.add(attemptKey);
      roleplaySaveInFlightRef.current = attemptKey;

      /** 复盘是否仍属于界面上当前这场对练（决定是否回写 UI）。 */
      const stillSameAttempt = (): boolean => {
        const latest = roleplaySessionRef.current;
        return (
          mountedRef.current &&
          roleplayGenerationRef.current === generation &&
          latest !== null &&
          roleplayAttemptKey(latest) === attemptKey
        );
      };

      let saved: RoleplaySummaryItem | null = null;
      try {
        saved = await completeRoleplaySession(driver, {
          bookId: session.bookId,
          scenarioId: session.scenarioId,
          turns: ROLEPLAY_TOTAL_ROUNDS,
          score: terminal.score,
          highlight: terminal.highlight,
          improvement: terminal.improvement,
          transcript: terminal.transcript,
          localDate: localDateOf(),
        });
      } catch {
        // 保存失败：撤销去重标记，允许用户「重试保存」真正重试一次。
        roleplaySavedAttemptsRef.current.delete(attemptKey);
        if (stillSameAttempt() && roleplaySessionRef.current !== null) {
          const latest = roleplaySessionRef.current;
          applyRoleplaySession({ ...latest, saveFailed: true, pending: false });
          showPillToast({ message: '复盘没能记下，稍后再试一次。', kind: 'poke' });
        }
        return;
      } finally {
        if (roleplaySaveInFlightRef.current === attemptKey) {
          roleplaySaveInFlightRef.current = null;
        }
      }

      // 数据已合法落库：无论界面是否还停在这场，宿主与历史复盘都必须刷新。
      // 这两步放在 try 之外，避免它们自己抛错时把已提交的记录误标成「保存失败」。
      onAttemptSavedRef.current?.();
      void loadRoleplay(scopeBookIdRef.current);

      const latest = roleplaySessionRef.current;
      if (saved === null || !stillSameAttempt() || latest === null) {
        return;
      }
      applyRoleplaySession({ ...latest, saved, saveFailed: false, pending: false });
    },
    [applyRoleplaySession, loadRoleplay],
  );

  /**
   * 提交本轮发言。
   *
   * 归属隔离：每次请求绑定「代数 + 情境键」；只有仍属于同一场对练时才写回，
   * 且**只有第 3 轮的复盘才会进入 `completeRoleplaySession`**。
   */
  const submitRoleplayTurn = useCallback(async (): Promise<void> => {
      // 同步占位：连点 / 并发调用在第一个 await 之前就被挡掉。
      if (roleplaySubmitInFlightRef.current) {
        return;
      }
      const current = roleplaySessionRef.current;
      if (current === null || current.pending || current.saved !== null) {
        return;
      }
      const userMessage = current.draft.trim();
      if (userMessage.length === 0) {
        showPillToast({ message: '先写下这一轮的回应，再发送。', kind: 'poke' });
        return;
      }
      const generation = roleplayGenerationRef.current;
      const scenarioKey = roleplayScenarioKey(current.bookId, current.scenarioId);
      /** 回包是否仍属于本次请求（代数 + 情境键 + 挂载状态）。 */
      const stillOwner = (): boolean =>
        mountedRef.current &&
        roleplayGenerationRef.current === generation &&
        roleplaySessionRef.current !== null &&
        roleplayScenarioKey(
          roleplaySessionRef.current.bookId,
          roleplaySessionRef.current.scenarioId,
        ) === scenarioKey;
      roleplaySubmitInFlightRef.current = true;
      try {
        const driver = await resolveDriver();
        if (!stillOwner()) {
          return;
        }
        if (driver === null) {
          showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
          return;
        }
        const abort = new AbortController();
        roleplayAbortRef.current = abort;
        applyRoleplaySession({ ...current, pending: true, failure: null });

        let outcome: RoleplayTurnOutcome;
        try {
          outcome = await runReaderRoleplayTurn({
            driver,
            secretStore: secretStoreRef.current,
            bookTitle: current.bookTitle,
            scenarioTitle: current.scenarioTitle,
            scenarioContext: current.scenarioContext,
            goal: current.goal,
            rubric: current.rubric,
            history: current.messages,
            userMessage,
            round: current.round,
            fetch: resolveHostAiFetch() ?? (async () => {
              throw new Error('fetch unavailable');
            }),
            signal: abort.signal,
          });
        } catch {
          if (stillOwner()) {
            applyRoleplaySession({
              ...current,
              pending: false,
              failure: {
                kind: 'error',
                errorCode: 'ai.network',
                copy: getErrorCopy('ai.network'),
                retryable: true,
              },
            });
          }
          return;
        } finally {
          if (roleplayAbortRef.current === abort) {
            roleplayAbortRef.current = null;
          }
        }

        if (!stillOwner()) {
          return;
        }
        if (!outcome.ok) {
          if (outcome.kind === 'key_missing') {
            // 缺 Key 是全局事实：只走入口的温和引导条，绝不写失败卡造成双份提示。
            setHasAiKey(false);
            applyRoleplaySession({ ...current, pending: false, failure: null });
            return;
          }
          applyRoleplaySession({
            ...current,
            pending: false,
            failure: {
              kind: outcome.kind,
              errorCode: outcome.errorCode,
              copy: outcome.copy,
              retryable: outcome.retryable,
            },
          });
          return;
        }

        // 该做什么由纯函数决定：只有第 3 轮终局才会返回 `persist_terminal`。
        const effect = resolveRoleplayTurnEffect({
          requestedRound: current.round,
          outcomeCompleted: outcome.completed,
          stillOwner: stillOwner(),
          attemptAlreadySaved: roleplaySavedAttemptsRef.current.has(
            roleplayAttemptKey(current),
          ),
        });
        if (effect.kind === 'ignore') {
          return;
        }

        const userEntry: RoleplayMessage = { role: 'user', content: userMessage };
        if (effect.kind === 'append_ongoing') {
          if (outcome.completed) {
            return;
          }
          applyRoleplaySession({
            ...current,
            messages: [
              ...current.messages,
              userEntry,
              { role: 'opponent', content: outcome.opponentReply },
            ],
            round: effect.nextRound,
            draft: '',
            pending: false,
            failure: null,
          });
          return;
        }

        if (!outcome.completed) {
          return;
        }
        // 第 3 轮：先把完整 6 条往返收敛成终局复盘，再立即原子落库。
        const transcript: readonly RoleplayMessage[] = [...current.messages, userEntry];
        const terminal: RoleplayTerminalReview = {
          score: outcome.score,
          highlight: outcome.highlight,
          improvement: outcome.improvement,
          transcript,
        };
        const completedSession: RoleplaySessionState = {
          ...current,
          messages: transcript,
          draft: '',
          pending: false,
          failure: null,
          terminal,
        };
        applyRoleplaySession(completedSession);
        await persistRoleplayTerminal(driver, completedSession, terminal, generation);
      } finally {
        roleplaySubmitInFlightRef.current = false;
      }
    }, [applyRoleplaySession, persistRoleplayTerminal, resolveDriver]);

  /**
   * 只重试第 3 轮复盘的保存（AI 结果已在内存里，绝不重跑请求、绝不重复入队）。
   */
  const retryRoleplaySave = useCallback(async (): Promise<void> => {
    const current = roleplaySessionRef.current;
    if (current === null || current.terminal === null || current.saved !== null) {
      return;
    }
    const driver = await resolveDriver();
    if (driver === null) {
      showPillToast({ message: '本地书房还没有准备好，稍后再试一次。', kind: 'poke' });
      return;
    }
    await persistRoleplayTerminal(
      driver,
      current,
      current.terminal,
      roleplayGenerationRef.current,
    );
  }, [persistRoleplayTerminal, resolveDriver]);

  return {
    status,
    errorMessage,
    scopeBooks,
    cards,
    scopeBookId,
    scopeQuestionType,
    session,
    busy,
    setScopeBookId,
    setScopeQuestionType,
    ensureSession,
    markViewed,
    markUnderstood,
    submit,
    goNext,
    completeSession,
    refreshCards,
    reviewQueue,
    hasAiKey,
    refreshAiKeyState,
    draftTexts: session?.snapshot.draftTexts ?? EMPTY_DRAFTS,
    grading,
    gradeFailure,
    clearGradeFailure,
    saveDraft,
    gradeSubjective,
    cancelGrading,
    selfRateSubjective,
    refreshReviewQueue,
    revalidateActiveSession,
    setReviewControl,
    startDueReviewSession,
    startDrillSession,
    exitDrillSession,
    isDrill: isDrillSnapshot(session?.snapshot ?? null),
    roleplayScenarios,
    roleplaySummaries,
    roleplaySession,
    startRoleplay,
    setRoleplayDraft,
    submitRoleplayTurn,
    retryRoleplaySave,
    resetRoleplay,
    cancelRoleplay,
    refreshRoleplay,
  };
}
