/**
 * 训练场主视图（VAN-244 / VAN-245 / VAN-246）。
 *
 * 四块真实能力：
 * 1. 知识卡扇形抽卡：真实 SQLite 卡组喂给 `ArcCardDeckFanPicker` 双模卡面；
 *    翻到背面静默推进 `viewed`，点「标记已领悟」推进 `understood`；
 *    卡面自带「练关联题」与「查看原书依据」两个闭环入口。
 * 2. 5 题实战微练：`single_choice` / `true_false` 点选即本地判分并原子落库；
 *    `subjective` 主观简答双轨体验（VAN-245）：草稿多行输入 → AI 简评或
 *    参考要点自评 → 已答回执 + 参考对照，作答动作全部收在卡内，底部只管翻页。
 * 3. 错题复习队列：汇总卡 + 一键「只练到期错题」+ 每行暂停 / 恢复。
 * 4. 情境对练（VAN-246）：3 轮线性对练，选情境 → 逐轮回应对手 →
 *    终局复盘；第 3 轮完成才原子落库，中途切走零落库。输入区收在滚动内容
 *    里（`bottomPanel` 返回 null），键盘高度沿用 `bottomGap` 垫高。
 *
 * 软键盘避让：`keyboardDidShow/Hide` 监听 → `keyboardHeight` → `TableScreen`
 * 的 `bottomGap`（内容区与 bottomPanel 的 paddingBottom 同步垫高，见
 * `ScreenPostures.tsx`），保证 360×800 dp 上输入框与按钮不被输入法遮挡。
 *
 * 视觉红线：零阴影 / 零渐变 / 零模糊；圆角 `overflow: 'hidden'` 容器的
 * `borderWidth` 全程恒定（只切换 `borderColor`）；衬线文本只用 `<SerifText>`
 * 且不传字重；用户自由输入与 AI 点评统一 `<SansText>`（对练对话、输入、
 * AI 点评都可能是生僻字，绝不走衬线子集字体）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { ArrowLeft, BookOpen, X } from 'lucide-react-native';
import { getEmptyStateCopy } from '@glint/core';

import type { GradeSubjectiveFailure } from '../ai';
import {
  ArcCardDeckFanPicker,
  CheckRing,
  Chip,
  FeltBar,
  FreeCard,
  Hairline,
  KeyCapsule,
  QuietCapsule,
  RoundKey,
  TableScreen,
  TextLink,
  WashWell,
  showPillToast,
} from '../components';
import type { ArcCardDeckFanPickerHandle } from '../components';
import { colors, radii, SansText, SerifText } from '../theme';
import type { PracticeController } from './use-practice';
import { PracticeBookPickerDrawer } from './PracticeBookPickerDrawer';
import type {
  PracticeCardItem,
  PracticeMode,
  PracticeQuestionItem,
  PracticeQuestionKey,
  PracticeQuestionType,
  PracticeReviewQueueItem,
  PracticeSessionAnswer,
  PracticeSessionSnapshot,
  PracticeSessionSummary,
  RoleplayScenarioItem,
  RoleplaySessionState,
  RoleplaySummaryItem,
} from './types';
import { summarizePracticeSession } from '../db/practice-store';
import { localDateOf } from '../db/checkin-store';
import { practiceAnswerKey } from './types';
import {
  DRILL_MODE_BANNER,
  ROLEPLAY_DIALOGUE_TITLE,
  ROLEPLAY_HIGHLIGHT_LABEL,
  ROLEPLAY_HISTORY_EMPTY,
  ROLEPLAY_HISTORY_TITLE,
  ROLEPLAY_IMPROVEMENT_LABEL,
  ROLEPLAY_KEY_MISSING_HINT,
  ROLEPLAY_OPEN_SETTINGS_UNAVAILABLE,
  ROLEPLAY_SCENARIO_EMPTY,
  performLeaveDrillForOrdinary,
  practiceModeLabel,
  questionTypeLabel,
  quizEmptyCopy,
  quizEyebrowLabel,
  quizPrimaryLabel,
  quizTypeFilterLabel,
  resolveDeckActions,
  resolveOptionVisual,
  resolveQuizPrimaryAction,
  resolveRoleplayInputState,
  resolveSubjectiveVerdict,
  reviewDrillActionLabel,
  reviewDueActionLabel,
  reviewQueueSummaryLabel,
  reviewScheduleLabel,
  roleplayHistoryMeta,
  roleplayHistoryTitle,
  roleplayInputPlaceholder,
  roleplayRoundLabel,
  roleplayScenarioChipLabel,
  roleplayScenarioSourceLabel,
  roleplayScoreLabel,
  roleplaySpeakerLabel,
  roleplaySubmitLabel,
  roleplaySummaryHeadline,
  rubricLines,
  subjectiveAnswerHeadline,
  subjectiveScoreLabel,
  summaryDetail,
  summaryDrillActionLabel,
  summaryHeadline,
  summaryMistakeLine,
  toKnowledgeDeckCard,
  wrongQuestionKeys,
} from './view-model';

/** 「查看原书依据」落点（与只读查阅层的入参字段完全一致）。 */
export interface PracticeEvidenceTargetLike {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quote: string;
  readonly returnLabel: string;
}

/** 从单书详情页「直接刷题」进入时的请求。 */
export interface PracticeLaunchRequest {
  readonly bookId: string;
  /** 每次点按递增：同一本书重复进入也要重新对齐作用域。 */
  readonly token: number;
}

/** PracticeScreen props。 */
export interface PracticeScreenProps {
  readonly controller: PracticeController;
  readonly onBack: () => void;
  /** 切到书房页（空状态里的次要入口）。 */
  readonly onOpenLibrary: () => void;
  readonly onOpenEvidence: (target: PracticeEvidenceTargetLike) => void;
  /** 单书详情页「直接刷题」的进站请求；null 表示自由进入。 */
  readonly request: PracticeLaunchRequest | null;
  /**
   * 打开设置页（对练 key_missing 引导条里的「去设置」入口）。
   * 未传时点按只弹温和胶囊提示，不导航。
   */
  readonly onOpenSettings?: () => void;
}

/** 知识卡状态中文（动作区回执与无障碍文案共用）。 */
export const PRACTICE_CARD_STATUS_LABEL: Readonly<Record<PracticeCardItem['status'], string>> = {
  unseen: '未读',
  viewed: '已翻看',
  understood: '已领悟',
};

/** 主观题草稿防抖间隔：停手 600ms 后才落库（高频写收敛为低频快照 upsert）。 */
const DRAFT_DEBOUNCE_MS = 600;

/**
 * 情境对练入口开关（VAN-322）：已正式启用顶栏「情境对练」台呢 Chip，
 * roleplay 逻辑 / store / 测试全部保留。
 */
const ROLEPLAY_ENTRY_VISIBLE = true;

/** 小测题型筛选芯片（VAN-323）：null 为全部题型，其后依次单选 / 判断 / 问答。 */
const QUIZ_TYPE_FILTERS: readonly (PracticeQuestionType | null)[] = [
  null,
  'single_choice',
  'true_false',
  'subjective',
];

/**
 * 训练场主视图。
 *
 * 组件自身只管纯 UI 状态（模式、翻面、小结可见性、草稿防抖、键盘高度）；
 * 所有落库与恢复都交给 `usePractice`，绝不在这里写 SQL。
 */
export function PracticeScreen({
  controller,
  onBack,
  onOpenLibrary,
  onOpenEvidence,
  request,
  onOpenSettings,
}: PracticeScreenProps): React.JSX.Element {
  const [mode, setMode] = useState<PracticeMode>('deck');
  const [flipped, setFlipped] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [summaryVisible, setSummaryVisible] = useState(false);
  // 问答模式正在组卷：避免「切过去的一瞬」闪出空状态。
  const [quizPending, setQuizPending] = useState(false);
  // 选书小抽屉（VAN-324）：顶栏右胶囊触发，选中即切书并收起。
  const [bookPickerOpen, setBookPickerOpen] = useState(false);
  // 软键盘高度（Android edge-to-edge 下动态垫高内容与底部面板）。
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const deckRef = useRef<ArcCardDeckFanPickerHandle>(null);
  const lastRequestTokenRef = useRef<number | null>(null);
  /** 最近一次组卷请求令牌：旧请求先回来也绝不提前把 `quizPending` 清掉（防闪空状态）。 */
  const quizPendingTokenRef = useRef(0);
  /**
   * 草稿防抖句柄：答案键 → timer。
   *
   * 同时记下「写入时的会话 id」：若期间用户已开新一轮，旧计时器绝不能把
   * 上一轮的文字写进新会话（`saveDraft` 内部按控制器当前会话落库）。
   */
  const draftTimersRef = useRef<
    Map<string, { readonly timer: ReturnType<typeof setTimeout>; readonly sessionId: string }>
  >(new Map());

  const {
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
    reviewQueue,
    hasAiKey,
    draftTexts,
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
    startDrillSession,
    exitDrillSession,
    isDrill,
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
  } = controller;

  // 作用域切换：卡组复位；review 模式只刷新队列，不重置卡组 / 会话状态。
  useEffect(() => {
    setActiveIndex(0);
    setFlipped(false);
    setSummaryVisible(false);
  }, [scopeBookId]);

  const deckCards = useMemo(
    () =>
      cards.map((card) => {
        const view = toKnowledgeDeckCard(card);
        // 跨书防撞：卡 id 只在书内唯一，扇形组件的 React key 必须带书作用域。
        return { ...view, id: `${card.bookId}::${view.id}` };
      }),
    [cards],
  );
  const activeCard = cards[activeIndex];

  const snapshot = session?.snapshot ?? null;
  const questions = session?.questions ?? [];
  const currentIndex = snapshot?.currentIndex ?? 0;
  const currentQuestion = questions[currentIndex];
  const answerKey =
    currentQuestion === undefined
      ? null
      : practiceAnswerKey(currentQuestion.bookId, currentQuestion.questionId);
  const currentAnswer =
    snapshot !== null && answerKey !== null ? snapshot.answers[answerKey] : undefined;
  const answered = currentAnswer !== undefined;
  const isCompleted = snapshot?.completed === true;
  const showSummary = summaryVisible || isCompleted;
  const isLast = questions.length > 0 && currentIndex >= questions.length - 1;
  const action = resolveQuizPrimaryAction({ answered, isLast, summaryVisible: showSummary });
  const isSubjective = currentQuestion?.type === 'subjective';

  const scopeTitle = useMemo(() => {
    if (scopeBookId === null) {
      return null;
    }
    return scopeBooks.find((book) => book.bookId === scopeBookId)?.title ?? null;
  }, [scopeBookId, scopeBooks]);

  /** 立即冲刷某题挂起的草稿防抖（翻页 / 提交前调用，防丢字）。 */
  const flushDraft = useCallback(
    (key: string | null): void => {
      if (key === null) {
        return;
      }
      const timers = draftTimersRef.current;
      const pending = timers.get(key);
      if (pending === undefined) {
        return;
      }
      clearTimeout(pending.timer);
      timers.delete(key);
      const question = currentQuestion;
      if (question === undefined) {
        return;
      }
      // 已经开新一轮：上一轮的悬挂草稿不再写进新会话。
      if (session !== null && session.snapshot.sessionId !== pending.sessionId) {
        return;
      }
      // M-09：显式带上捕获到的会话 id，控制器再做一次一致性校验。
      void saveDraft({
        sessionId: pending.sessionId,
        bookId: question.bookId,
        questionId: question.questionId,
        text: liveDraftRef.current,
      });
    },
    [currentQuestion, saveDraft, session],
  );

  /** 草稿变更：受控文本即时更新（controller 内合并快照），停手后防抖落库。 */
  const handleDraftChange = useCallback(
    (key: string, text: string) => {
      const timers = draftTimersRef.current;
      const pending = timers.get(key);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        timers.delete(key);
      }
      const question = currentQuestion;
      const sessionId = session?.snapshot.sessionId;
      if (question === undefined || sessionId === undefined) {
        return;
      }
      timers.set(key, {
        sessionId,
        timer: setTimeout(() => {
          timers.delete(key);
          // M-09：把「写入时那一轮的会话 id」传下去，换轮后旧草稿自动作废。
          void saveDraft({
            sessionId,
            bookId: question.bookId,
            questionId: question.questionId,
            text,
          });
        }, DRAFT_DEBOUNCE_MS),
      });
    },
    [currentQuestion, saveDraft, session],
  );

  // 卸载时清掉全部挂起的防抖（草稿已有 600ms 内的最后写入兜底）。
  useEffect(() => {
    const timers = draftTimersRef.current;
    return () => {
      for (const entry of timers.values()) {
        clearTimeout(entry.timer);
      }
      timers.clear();
    };
  }, []);

  /** 追踪一次组卷请求的 `quizPending` 生命周期（只有最新请求结束才清除加载态）。 */
  const trackQuizPending = useCallback((task: Promise<unknown>): void => {
    const token = quizPendingTokenRef.current + 1;
    quizPendingTokenRef.current = token;
    setQuizPending(true);
    const finish = (): void => {
      if (quizPendingTokenRef.current === token) {
        setQuizPending(false);
      }
    };
    void task.then(finish, finish);
  }, []);

  /** 切到问答模式时按作用域起一轮（恢复优先）。 */
  const bootQuiz = useCallback(
    (bookId: string | null, forceNew: boolean): void => {
      trackQuizPending(ensureSession({ bookId, forceNew }));
    },
    [ensureSession, trackQuizPending],
  );

  /**
   * 退出「现在练一遍」：先恢复磁盘上的普通练习快照（UX-02）。
   * 只有确实没有可恢复的普通会话（`empty`）才按调用方意图新开普通练习；
   * 读库失败（`error`）绝不调用 `ensureSession`，只温和提示重试并保持原状。
   */
  const leaveDrillForOrdinary = useCallback(
    async (forceNewWhenMissing: boolean): Promise<void> => {
      await performLeaveDrillForOrdinary({
        forceNewWhenMissing,
        scopeBookId,
        scopeQuestionType,
        exitDrillSession,
        ensureSession,
        showToast: showPillToast,
      });
    },
    [ensureSession, exitDrillSession, scopeBookId, scopeQuestionType],
  );

  /** 切换作用域：问答模式下立即按新作用域重开一轮；review 只刷队列。 */
  const handleSelectScope = useCallback(
    (bookId: string | null) => {
      setScopeBookId(bookId);
      clearGradeFailure();
      if (mode === 'quiz') {
        setSummaryVisible(false);
        // VAN-323：换书保留当前题型筛选（ensureSession 默认沿用当前题型镜像）。
        bootQuiz(bookId, false);
      }
    },
    [bootQuiz, clearGradeFailure, mode, setScopeBookId],
  );

  /**
   * 切换小测题型筛选（VAN-323）：
   * - 与当前相同则 no-op；
   * - 否则重置小结 / 失败态并重新组卷（代数锁由控制器保证，旧在途结果作废）；
   * - 期间 `quizPending` 为 true，不闪空状态。
   */
  const handleSelectQuestionType = useCallback(
    (nextType: PracticeQuestionType | null) => {
      if (nextType === scopeQuestionType) {
        return;
      }
      setSummaryVisible(false);
      clearGradeFailure();
      // 先同步新题型并让旧组卷作废，再由 ensureSession 以代数锁重新组卷。
      setScopeQuestionType(nextType);
      trackQuizPending(
        ensureSession({
          bookId: scopeBookId,
          forceNew: true,
          scopeQuestionType: nextType,
        }),
      );
    },
    [
      clearGradeFailure,
      ensureSession,
      scopeBookId,
      scopeQuestionType,
      setScopeQuestionType,
      trackQuizPending,
    ],
  );

  const handleSelectDeck = useCallback(() => {
    // 从对练切走：立即放弃当前局（abort 在途请求，零落库）。
    if (roleplaySession !== null) {
      cancelRoleplay();
    }
    setMode('deck');
    setSummaryVisible(false);
    clearGradeFailure();
  }, [cancelRoleplay, clearGradeFailure, roleplaySession]);

  const handleSelectQuiz = useCallback(() => {
    // 从对练切走：立即放弃当前局（abort 在途请求，零落库）。
    if (roleplaySession !== null) {
      cancelRoleplay();
    }
    setMode('quiz');
    setSummaryVisible(false);
    clearGradeFailure();
    // 从 drill 返回问答：恢复磁盘普通练习，绝不留在临时练习会话里。
    if (isDrill) {
      trackQuizPending(leaveDrillForOrdinary(false));
      return;
    }
    if (session === null || session.snapshot.completed) {
      bootQuiz(scopeBookId, false);
    }
  }, [
    bootQuiz,
    cancelRoleplay,
    clearGradeFailure,
    isDrill,
    leaveDrillForOrdinary,
    scopeBookId,
    session,
    trackQuizPending,
  ]);

  /** 切到错题复习：只刷新队列，不重置卡组 / 会话状态。 */
  const handleSelectReview = useCallback(() => {
    // 从对练切走：立即放弃当前局（abort 在途请求，零落库）。
    if (roleplaySession !== null) {
      cancelRoleplay();
    }
    setMode('review');
    setSummaryVisible(false);
    clearGradeFailure();
    void refreshReviewQueue();
  }, [cancelRoleplay, clearGradeFailure, refreshReviewQueue, roleplaySession]);

  /** 切到情境对练：清问答失败提示；首次进入且没有情境时加载一次。 */
  const handleSelectRoleplay = useCallback(() => {
    setMode('roleplay');
    setSummaryVisible(false);
    clearGradeFailure();
    if (roleplayScenarios.length === 0) {
      void refreshRoleplay();
    }
  }, [clearGradeFailure, refreshRoleplay, roleplayScenarios.length]);

  // 未完成会话仍在第 N 题时，问答模式的「做完这一轮」不应被重置：
  // 用户切回知识卡再切回来，仍停在原题（会话由 SQLite 恢复兜底）。

  // 单书详情页「直接刷题」：切到该书 + 问答模式，并立即组卷 / 恢复。
  // M-09：这里已经直接 `bootQuiz`，绝不再置「待组卷」标记去触发第二个 effect，
  // 否则同一请求会组两次卷（双组卷竞态：后到的结果可能覆盖先到的会话）。
  useEffect(() => {
    if (request === null || request.token === lastRequestTokenRef.current) {
      return;
    }
    lastRequestTokenRef.current = request.token;
    setScopeBookId(request.bookId);
    // 从对练切走：立即放弃当前局（零落库），再进问答组卷。
    if (roleplaySession !== null) {
      cancelRoleplay();
    }
    setMode('quiz');
    setSummaryVisible(false);
    bootQuiz(request.bookId, false);
  }, [bootQuiz, cancelRoleplay, request, roleplaySession, setScopeBookId]);

  const handleFlipChange = useCallback(
    (next: boolean) => {
      setFlipped(next);
      if (next && activeCard !== undefined) {
        markViewed({ bookId: activeCard.bookId, cardId: activeCard.cardId });
      }
    },
    [activeCard, markViewed],
  );

  const handleCardChange = useCallback((index: number) => {
    setActiveIndex(index);
    setFlipped(false);
  }, []);

  const deckActions = resolveDeckActions({
    flipped,
    status: activeCard?.status ?? 'unseen',
    relatedCount: activeCard?.relatedObjectiveQuestionIds.length ?? 0,
    hasEvidence: activeCard?.evidence !== null && activeCard?.evidence !== undefined,
  });

  const handleMarkUnderstood = useCallback(() => {
    void (async () => {
      if (activeCard === undefined) {
        return;
      }
      const updated = await markUnderstood({
        bookId: activeCard.bookId,
        cardId: activeCard.cardId,
      });
      if (updated) {
        showPillToast({ message: `这张卡已标记领悟：《${activeCard.bookTitle}》`, kind: 'checkin' });
      }
    })();
  }, [activeCard, markUnderstood]);

  /** 知识卡「练关联题」：把关联题排在最前开一轮，并切到问答。 */
  const handlePracticeRelated = useCallback(() => {
    if (activeCard === undefined || activeCard.relatedQuestions.length === 0) {
      return;
    }
    // 从对练切走：立即放弃当前局（零落库），再进问答组卷。
    if (roleplaySession !== null) {
      cancelRoleplay();
    }
    setScopeBookId(activeCard.bookId);
    setMode('quiz');
    setSummaryVisible(false);
    clearGradeFailure();
    // VAN-323：知识卡「练关联题」属于跨入口进入，先把题型筛选复位为全部题型。
    setScopeQuestionType(null);
    trackQuizPending(
      ensureSession({
        bookId: activeCard.bookId,
        seedQuestions: activeCard.relatedQuestions,
        forceNew: true,
        scopeQuestionType: null,
      }),
    );
  }, [
    activeCard,
    cancelRoleplay,
    clearGradeFailure,
    ensureSession,
    roleplaySession,
    setScopeBookId,
    setScopeQuestionType,
    trackQuizPending,
  ]);

  const handleOpenCardEvidence = useCallback(() => {
    if (activeCard === undefined || activeCard.evidence === null) {
      return;
    }
    onOpenEvidence({ ...activeCard.evidence, returnLabel: '返回刚才那张知识卡' });
  }, [activeCard, onOpenEvidence]);

  const handleDeckPrimary = useCallback(() => {
    if (cards.length === 0) {
      return;
    }
    if (!flipped) {
      deckRef.current?.toggleFlip();
      return;
    }
    deckRef.current?.nextCard();
    setFlipped(false);
  }, [cards.length, flipped]);

  /** 选项点选：立刻本地判分（落库成功后才出现正误反馈）。 */
  const handleSelectOption = useCallback(
    (optionIndex: number) => {
      if (currentQuestion === undefined || answered || busy) {
        return;
      }
      if (currentQuestion.type === 'true_false') {
        void submit({ selectedBoolean: optionIndex === 0 });
        return;
      }
      void submit({ selectedOptionIndex: optionIndex });
    },
    [answered, busy, currentQuestion, submit],
  );

  const handleQuizPrimary = useCallback(() => {
    if (action === 'disabled') {
      return;
    }
    if (action === 'next') {
      // 翻页前冲刷挂起的草稿防抖，保证快照完整后再走下一题。
      flushDraft(answerKey);
      // 失败提示属于「上一题」，翻页即清，绝不串到下一道简答题上。
      clearGradeFailure();
      void goNext();
      return;
    }
    if (action === 'finish') {
      flushDraft(answerKey);
      clearGradeFailure();
      void completeSession();
      setSummaryVisible(true);
      return;
    }
    // 「再来一组 5 题」：明确 forceNew，避免恢复刚完成的旧会话。
    clearGradeFailure();
    setSummaryVisible(false);
    // drill 小结点「再来一组」：先退回普通练习；磁盘上有未完成进度时恢复它，
    // 绝不用 drill 流程覆盖普通练习快照（UX-02）。
    if (isDrill) {
      trackQuizPending(leaveDrillForOrdinary(true));
      return;
    }
    void ensureSession({ bookId: scopeBookId, forceNew: true });
  }, [
    action,
    answerKey,
    clearGradeFailure,
    completeSession,
    ensureSession,
    flushDraft,
    goNext,
    isDrill,
    leaveDrillForOrdinary,
    scopeBookId,
    trackQuizPending,
  ]);

  const handleOpenQuestionEvidence = useCallback(() => {
    if (currentQuestion === undefined || currentQuestion.evidence === null) {
      return;
    }
    onOpenEvidence({
      ...currentQuestion.evidence,
      returnLabel: '返回刚才那道练习题',
    });
  }, [currentQuestion, onOpenEvidence]);

  const summary: PracticeSessionSummary | null =
    session === null ? null : summarizePracticeSession(session);

  /**
   * 小结页的错题文案与「现在练一遍」入口（纯函数给出，UI 只负责渲染）。
   *
   * 日期优先用刷新后的复习队列里对应题目的 `nextReviewDate`；取最早的一个
   * （用户只需要知道「最早哪天会被提醒」），拿不到时由纯函数按新错题第 1 阶
   * 间隔从今天推算。
   */
  const summaryMistakeText = useMemo(() => {
    if (summary === null) {
      return '';
    }
    const wrongKeys = session === null ? [] : wrongQuestionKeys(session.snapshot);
    let earliest: string | null = null;
    for (const key of wrongKeys) {
      const item = reviewQueue?.items.find(
        (entry) => entry.bookId === key.bookId && entry.questionId === key.questionId,
      );
      const date = item?.nextReviewDate ?? null;
      if (date !== null && (earliest === null || date < earliest)) {
        earliest = date;
      }
    }
    return summaryMistakeLine({
      wrongCount: summary.wrongCount,
      nextReviewDate: earliest,
      todayLocalDate: localDateOf(),
    });
  }, [reviewQueue, session, summary]);
  const summaryDrillLabel = summary === null ? '' : summaryDrillActionLabel(summary.wrongCount);

  const isDeck = mode === 'deck';
  const isQuiz = mode === 'quiz';
  const isReview = mode === 'review';
  const isRoleplay = mode === 'roleplay';
  // VAN-324：顶栏选书改为固定双胶囊（全部藏书 + 触发/当前藏书），不再渲染 N 本书横向长滑条。
  const scopeRow = (
    <View style={styles.scopeRow}>
      <Chip
        label="全部藏书"
        surface="felt"
        selected={scopeBookId === null}
        onPress={() => {
          setBookPickerOpen(false);
          if (scopeBookId !== null) {
            handleSelectScope(null);
          }
        }}
      />
      <View style={styles.bookPickerSlot}>
        <Chip
          label={scopeBookId === null ? '选择藏书' : (scopeTitle ?? '已选藏书')}
          surface="felt"
          selected={scopeBookId !== null}
          showDropdownIndicator
          singleLine
          style={styles.bookPickerTrigger}
          onPress={() => {
            setBookPickerOpen(true);
          }}
        />
      </View>
    </View>
  );

  const dueCount = reviewQueue?.summary.dueCount ?? 0;
  // 对练局的轮次与复盘视图（saved 非空 = 整场已收尾，标题切到「对练复盘」）。
  const roleplaySavedSummary = roleplaySession?.saved ?? null;
  const roleplayHeaderLabel = roleplaySession === null
    ? '练习 · 情境对练'
    : roleplaySavedSummary !== null
      ? '练习 · 对练复盘'
      : `练习 · 对练 ${roleplayRoundLabel(roleplaySession.round)}`;
  const headerLabel = isDeck
    ? '练习 · 知识卡组'
    : isRoleplay
      ? roleplayHeaderLabel
      : isReview
        ? '练习 · 错题本'
        : showSummary
          ? '练习 · 本轮小结'
          : `练习 · 第 ${Math.min(currentIndex + 1, Math.max(1, questions.length))} 题`;

  /** 返回今日：离开前先放弃在途对练（abort + 失效），绝不后台跑完再写库。 */
  const handleBack = useCallback((): void => {
    if (roleplaySession !== null) {
      cancelRoleplay();
    }
    onBack();
  }, [cancelRoleplay, onBack, roleplaySession]);

  /** 前往书房：离开训练页前放弃在途对练（与返回今日同口径）。 */
  const handleOpenLibrary = useCallback((): void => {
    if (roleplaySession !== null) {
      cancelRoleplay();
    }
    onOpenLibrary();
  }, [cancelRoleplay, onOpenLibrary, roleplaySession]);

  /**
   * 空状态文案：
   * - 小测且已按题型筛选（VAN-323）：走精准分题型文案，绝不误判成「这本书还没绑题包」；
   * - 单书作用域且确实一卡一题都没有 → `@glint/core` 的「这本书还没绑题包」；
   * - 全部藏书（或只是当前模式没内容）→ 页面内更贴合场景的温和文案。
   */
  const quizTypeFiltered = isQuiz && scopeQuestionType !== null;
  const quizTypeEmptyCopy = quizTypeFiltered
    ? quizEmptyCopy({ scopeBookId, scopeQuestionType })
    : null;
  const scopedBookEmpty =
    !quizTypeFiltered &&
    scopeBookId !== null &&
    cards.length === 0 &&
    session === null &&
    !quizPending;
  const emptyState = scopedBookEmpty ? getEmptyStateCopy('book_question_pack.empty') : null;
  // review / roleplay 都有专属面板（ReviewPanel / RoleplayPanel），绝不走通用空状态。
  const showEmpty =
    !isReview &&
    !isRoleplay &&
    ((isDeck && cards.length === 0) || (!isDeck && session === null && !busy && !quizPending));

  /** 一键「只练到期错题」：收起键盘 → 组卷成功后切到问答模式。 */
  const handleStartDueReview = useCallback(() => {
    Keyboard.dismiss();
    // VAN-323：跨入口进入到期错题小测，先把题型筛选复位为全部题型。
    setScopeQuestionType(null);
    void (async () => {
      const next = await startDueReviewSession();
      if (next !== null) {
        setMode('quiz');
        setSummaryVisible(false);
      }
    })();
  }, [setScopeQuestionType, startDueReviewSession]);

  /**
   * 「现在练一遍」：用点名的这几道题开一轮**练习**会话并切到问答模式。
   *
   * 练习模式无副作用：不改复习日期 / 阶段、不写复习排期、不加积分、
   * 不产生云端 `quiz_attempt` 同步事件（见 `practice-store` 的 drill 分支）。
   */
  const handleStartDrill = useCallback(
    (questions: readonly PracticeQuestionKey[]) => {
      Keyboard.dismiss();
      if (questions.length === 0) {
        return;
      }
      // 从对练切走：立即放弃当前局（零落库）。
      if (roleplaySession !== null) {
        cancelRoleplay();
      }
      clearGradeFailure();
      // VAN-323：跨入口进入「现在练一遍」，先把题型筛选复位为全部题型。
      setScopeQuestionType(null);
      trackQuizPending(
        (async () => {
          const next = await startDrillSession(questions);
          if (next !== null) {
            setMode('quiz');
            setSummaryVisible(false);
          }
        })(),
      );
    },
    [
      cancelRoleplay,
      clearGradeFailure,
      roleplaySession,
      setScopeQuestionType,
      startDrillSession,
      trackQuizPending,
    ],
  );

  /** 暂停 / 恢复某行复习：立即落库并给胶囊回执（区分失败与幂等命中）。 */
  const handleToggleReviewControl = useCallback(
    (item: PracticeReviewQueueItem) => {
      const nextAction = item.status === 'paused' ? 'resume' : 'pause';
      void (async () => {
        const outcome = await setReviewControl({
          bookId: item.bookId,
          questionId: item.questionId,
          action: nextAction,
        });
        if (outcome === 'updated') {
          showPillToast({
            message: nextAction === 'pause' ? '已暂停这道题的复习' : '已恢复这道题的复习',
            kind: 'checkin',
          });
        } else if (outcome === 'unchanged') {
          showPillToast({ message: '状态已经是这样了', kind: 'poke' });
        }
        // 'failed'：控制器已给出「这次没能改好复习计划」的提示，不重复打扰。
      })();
    },
    [setReviewControl],
  );

  /**
   * 主观题「对照参考要点自评」的揭示态。
   *
   * 为什么放在父层：卡内有 4 处入口会触发揭示（无 Key 主键 / 直接看要点 /
   * AI 失败降级 / 探测中兜底），若只靠子组件本地 state，点击后不会展开。
   * 值里带会话 id：开新一轮时同题可能再次出现，此时绝不能沿用上一轮的揭示态。
   */
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const revealScope = `${session?.snapshot.sessionId ?? ''}::${answerKey ?? ''}`;

  useEffect(() => {
    setRevealedKey(null);
  }, [revealScope]);

  const handleRevealSelfRate = useCallback((): void => {
    Keyboard.dismiss();
    if (answerKey !== null) {
      setRevealedKey(revealScope);
    }
  }, [answerKey, revealScope]);

  // 软键盘避让：键盘高度垫进 TableScreen 的内容区与底部面板 paddingBottom。
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      setKeyboardHeight(Math.max(0, Math.round(event.endCoordinates.height)));
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setKeyboardHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  /**
   * 当前主观题草稿的本地实时镜像。
   *
   * 为什么还要一份本地文本：快照里的 `draftTexts` 由 600ms 防抖落库后才更新，
   * 若 `TextInput` 直接绑快照值，受控输入框会把用户刚敲的字回滚掉。
   * 因此输入以本地为真，防抖只负责持久化；**仅在该题切换时**用快照值初始化，
   * 落库回包不会覆盖用户继续输入的文本。
   *
   * M-09：比较键带上会话 id —— 新开一轮恰好抽到同一道主观题时，
   * 输入框草稿也必须干净重置，绝不能沿用上一轮残留文字。
   */
  const [liveDraft, setLiveDraft] = useState('');
  const liveDraftKeyRef = useRef<string | null>(null);
  /** 同步镜像：防抖冲刷等同步路径要读到「刚刚敲的字」，不能等 state 提交。 */
  const liveDraftRef = useRef('');

  useEffect(() => {
    if (answerKey === null) {
      liveDraftKeyRef.current = null;
      liveDraftRef.current = '';
      setLiveDraft('');
      return;
    }
    const draftKey = `${session?.snapshot.sessionId ?? ''}::${answerKey}`;
    if (liveDraftKeyRef.current === draftKey) {
      return;
    }
    liveDraftKeyRef.current = draftKey;
    // 新会话的首帧快照里可能还没有该题草稿：此时就该从空串开始。
    const restored = draftTexts[answerKey] ?? '';
    liveDraftRef.current = restored;
    setLiveDraft(restored);
  }, [answerKey, draftTexts, session?.snapshot.sessionId]);

  const bottomPanel = isDeck ? (
    cards.length === 0 ? null : (
      <View style={styles.bottomPanel}>
        {flipped && activeCard !== undefined && activeCard.evidence !== null ? (
          <EvidenceCapsule
            onPress={handleOpenCardEvidence}
            hint={`《${activeCard.bookTitle}》第 ${activeCard.evidence.chapterIndex + 1} 章 · 只读查阅`}
          />
        ) : null}
        {flipped ? (
          <View style={styles.actionRow}>
            <QuietCapsule
              size="small"
              label={deckActions.understoodLabel}
              disabled={!deckActions.canMarkUnderstood}
              accessibilityLabel={
                deckActions.canMarkUnderstood
                  ? `标记已领悟：${activeCard?.title ?? ''}`
                  : `这张卡已领悟：${activeCard?.title ?? ''}`
              }
              onPress={handleMarkUnderstood}
            />
            {deckActions.canPracticeRelated ? (
              <QuietCapsule
                size="small"
                label={`练关联题 ${activeCard?.relatedObjectiveQuestionIds.length ?? 0}`}
                accessibilityLabel="练这张卡关联的客观题"
                onPress={handlePracticeRelated}
              />
            ) : null}
          </View>
        ) : null}
        <KeyCapsule label={deckActions.primaryLabel} onPress={handleDeckPrimary} />
      </View>
    )
  ) : isReview || isRoleplay ? null : showSummary ? null : currentQuestion === undefined ? null : (
    // 主观题未作答时底部只放依据入口（作答动作全部收在卡内，见 SubjectiveQuizCard）；
    // 已作答 / 客观题沿用「下一题 / 小结 / 再来一组」的翻页主键。
    <View style={styles.bottomPanel}>
      {answered && currentQuestion.evidence !== null ? (
        <EvidenceCapsule
          onPress={handleOpenQuestionEvidence}
          hint={`《${currentQuestion.bookTitle}》第 ${currentQuestion.evidence.chapterIndex + 1} 章 · 只读查阅`}
        />
      ) : null}
      {isSubjective && !answered ? null : (
        <KeyCapsule
          label={quizPrimaryLabel(action, currentQuestion.type)}
          disabled={action === 'disabled'}
          onPress={handleQuizPrimary}
        />
      )}
    </View>
  );

  return (
    <View style={styles.root}>
    <TableScreen
      // 键盘弹起时只垫内容区，并临时收起底部面板：
      // TableScreen 会把 bottomGap 同时加到内容区与面板 paddingBottom，
      // 若保留面板会被撑高一个键盘高度、把题卡压成一条缝。
      bottomGap={keyboardHeight > 0 ? keyboardHeight : 0}
      statusBarStyle={null}
      // 对练 / 主观题都有内联输入框：键盘弹起时第一次点按钮必须直接命中按钮，
      // 而不是只把键盘收起来（默认 'never' 会吞掉那一次点击）。
      keyboardShouldPersistTaps="handled"
      // 知识卡组首屏：让滚动内容容器撑满视口，配合 `deckWrap` 垂直居中，消除下方纯绿空洞。
      contentContainerStyle={isDeck ? styles.deckContentContainer : undefined}
      bar={
        <FeltBar
          left={
            <RoundKey
              icon={ArrowLeft}
              surface="felt"
              accessibilityLabel="回到今日"
              onPress={handleBack}
            />
          }
          label={headerLabel}
        />
      }
      bottomPanel={
        keyboardHeight > 0 || bottomPanel === null ? undefined : bottomPanel
      }
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.modeRowContent}
        style={styles.modeRow}
      >
        <Chip
          label={practiceModeLabel('deck', dueCount)}
          surface="felt"
          selected={isDeck}
          onPress={handleSelectDeck}
        />
        <Chip
          label={practiceModeLabel('quiz', dueCount)}
          surface="felt"
          selected={isQuiz}
          onPress={handleSelectQuiz}
        />
        <Chip
          label={practiceModeLabel('review', dueCount)}
          surface="felt"
          selected={isReview}
          onPress={handleSelectReview}
        />
        {ROLEPLAY_ENTRY_VISIBLE ? (
          <Chip
            label={practiceModeLabel('roleplay', dueCount)}
            surface="felt"
            selected={isRoleplay}
            onPress={handleSelectRoleplay}
          />
        ) : null}
      </ScrollView>
      {scopeRow}
      {/* VAN-323：小测按题型筛选行（仅在问答模式显示；位于选书双胶囊正下方）。 */}
      {isQuiz ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chipRowContent}
          style={styles.chipRow}
        >
          {QUIZ_TYPE_FILTERS.map((filter) => (
            <Chip
              key={filter ?? 'all'}
              label={quizTypeFilterLabel(filter)}
              surface="felt"
              selected={scopeQuestionType === filter}
              onPress={() => {
                handleSelectQuestionType(filter);
              }}
            />
          ))}
        </ScrollView>
      ) : null}

      {/* 练习模式的一行说明：让用户清楚这一轮不计分、也不动复习计划。 */}
      {isDrill && !isDeck && !isReview && !isRoleplay ? (
        <View style={styles.drillBannerWrap}>
          <SansText variant="meta" style={styles.drillBanner}>
            {DRILL_MODE_BANNER}
          </SansText>
        </View>
      ) : null}

      {status === 'loading' ? (
        <View style={styles.noticeBlock}>
          <SansText variant="meta" style={styles.noticeText}>
            正在整理知识卡与题目…
          </SansText>
        </View>
      ) : status === 'error' ? (
        <View style={styles.noticeBlock}>
          <SansText variant="meta" style={styles.noticeText}>
            {errorMessage ?? '练习加载失败，稍后再试一次。'}
          </SansText>
        </View>
      ) : isReview ? (
        <ReviewPanel
          reviewQueue={reviewQueue}
          onStartDueReview={handleStartDueReview}
          onStartDrill={handleStartDrill}
          onToggleControl={handleToggleReviewControl}
          onSelectQuiz={handleSelectQuiz}
          onSelectDeck={handleSelectDeck}
        />
      ) : isRoleplay ? (
        <RoleplayPanel
          scenarios={roleplayScenarios}
          summaries={roleplaySummaries}
          session={roleplaySession}
          hasAiKey={hasAiKey}
          onOpenSettings={onOpenSettings}
          onStartScenario={startRoleplay}
          onDraftChange={setRoleplayDraft}
          onSubmitTurn={() => {
            void submitRoleplayTurn();
          }}
          onRetrySave={() => {
            void retryRoleplaySave();
          }}
          onReset={resetRoleplay}
        />
      ) : showEmpty ? (
        <View style={styles.emptyWrap}>
          <FreeCard>
            <SerifText variant="sectionHead" style={styles.emptyTitle}>
              {quizTypeEmptyCopy?.title ??
                emptyState?.title ??
                (scopeBookId !== null
                  ? isDeck
                    ? '这本书还没有知识卡'
                    : '这本书还没有可练的客观题'
                  : isDeck
                    ? '还没有可翻的知识卡'
                    : '还没有可练的客观题')}
            </SerifText>
            <Hairline style={styles.cardDivider} />
            <SansText variant="body" style={styles.emptyBody}>
              {quizTypeEmptyCopy?.message ??
                emptyState?.message ??
                (scopeBookId !== null
                  ? '这本书的书包暂时没有带这类内容。换一本书，或回到全部藏书看看。'
                  : '书房的这些书包暂时没有带知识卡或客观 / 判断题。导入题包后，这里就热闹了。')}
            </SansText>
            <View style={styles.emptyActions}>
              {quizTypeEmptyCopy !== null ? (
                <KeyCapsule
                  size="small"
                  label="切回全部题型"
                  accessibilityLabel="切回全部题型"
                  onPress={() => {
                    handleSelectQuestionType(null);
                  }}
                />
              ) : scopeBookId === null ? null : (
                <KeyCapsule
                  size="small"
                  label="切回全部藏书"
                  accessibilityLabel="切回全部藏书"
                  onPress={() => {
                    handleSelectScope(null);
                  }}
                />
              )}
              <QuietCapsule
                size="small"
                label="回到书房"
                accessibilityLabel="回到书房页"
                onPress={handleOpenLibrary}
              />
              <QuietCapsule
                size="small"
                label="回到今日"
                accessibilityLabel="回到今日页"
                onPress={handleBack}
              />
            </View>
          </FreeCard>
        </View>
      ) : isDeck ? (
        <View style={styles.deckWrap}>
          <ArcCardDeckFanPicker
            key={scopeBookId ?? 'all-books'}
            ref={deckRef}
            cards={deckCards}
            surface="felt"
            onCardChange={handleCardChange}
            onFlipChange={handleFlipChange}
          />
          <View style={styles.deckMeta}>
            <SansText variant="caption" style={styles.deckMetaText}>
              {scopeTitle === null ? '全部藏书' : `《${scopeTitle}》`}
            </SansText>
            <SansText variant="caption" style={styles.deckMetaText}>
              {`共 ${cards.length} 张卡 · 当前第 ${Math.min(activeIndex + 1, cards.length)} 张`}
            </SansText>
          </View>
        </View>
      ) : showSummary && summary !== null ? (
        <View style={styles.summaryWrap}>
          <FreeCard>
            <SerifText variant="name" style={styles.summaryTitle}>
              {summaryHeadline(summary)}
            </SerifText>
            <Hairline style={styles.cardDivider} />
            <SansText variant="body" style={styles.summaryDetail}>
              {summaryDetail(summary)}
            </SansText>
            {/* 练习模式不写错题本：这一行只属于真实练习。 */}
            {!isDrill && summaryMistakeText.length > 0 ? (
              <SansText variant="body" style={styles.summaryMistake}>
                {summaryMistakeText}
              </SansText>
            ) : null}
            <View style={styles.summaryPrimary}>
              <KeyCapsule
                label={quizPrimaryLabel('summary')}
                accessibilityLabel="再来一组 5 题"
                onPress={handleQuizPrimary}
              />
            </View>
            <View style={styles.summarySecondary}>
              {summaryDrillLabel.length > 0 && !isDrill && session !== null ? (
                <QuietCapsule
                  size="small"
                  label={summaryDrillLabel}
                  accessibilityLabel={`${summaryDrillLabel}：这一轮答错的题`}
                  onPress={() => {
                    handleStartDrill(wrongQuestionKeys(session.snapshot));
                  }}
                />
              ) : null}
              <QuietCapsule
                size="small"
                label="回到知识卡组"
                accessibilityLabel="回到知识卡组"
                onPress={handleSelectDeck}
              />
            </View>
          </FreeCard>
        </View>
      ) : currentQuestion === undefined ? (
        <View style={styles.noticeBlock}>
          <SansText variant="meta" style={styles.noticeText}>
            正在组本轮小测…
          </SansText>
        </View>
      ) : currentQuestion.type === 'subjective' ? (
        <SubjectiveQuizCard
          key={answerKey ?? 'subjective'}
          question={currentQuestion}
          index={currentIndex}
          total={questions.length}
          answer={currentAnswer}
          draftText={liveDraft}
          hasAiKey={hasAiKey}
          grading={grading}
          gradeFailure={gradeFailure}
          busy={busy}
          revealed={revealedKey !== null && revealedKey === revealScope}
          onDraftChange={(text) => {
            liveDraftRef.current = text;
            setLiveDraft(text);
            if (answerKey !== null) {
              handleDraftChange(answerKey, text);
            }
          }}
          onGrade={() => {
            // 点提交先收键盘：键盘收起腾出底部面板空间，按钮可达。
            Keyboard.dismiss();
            flushDraft(answerKey);
            void gradeSubjective({ userAnswerText: liveDraftRef.current });
          }}
          onCancelGrade={cancelGrading}
          onRevealSelfRate={handleRevealSelfRate}
          onHideReferences={() => {
            setRevealedKey(null);
          }}
          onSelfRate={(mastered) => {
            Keyboard.dismiss();
            flushDraft(answerKey);
            void selfRateSubjective(mastered, { userAnswerText: liveDraftRef.current });
          }}
        />
      ) : (
        <QuizCard
          question={currentQuestion}
          index={currentIndex}
          total={questions.length}
          answerKey={answerKey}
          snapshot={session?.snapshot ?? null}
          onSelect={handleSelectOption}
          busy={busy}
        />
      )}
    </TableScreen>
      <PracticeBookPickerDrawer
        visible={bookPickerOpen}
        books={scopeBooks}
        selectedBookId={scopeBookId}
        onSelect={(bookId) => {
          setBookPickerOpen(false);
          if (bookId !== scopeBookId) {
            handleSelectScope(bookId);
          }
        }}
        onClose={() => {
          setBookPickerOpen(false);
        }}
      />
    </View>
  );
}

/**
 * 情境对练面板（VAN-246）。
 *
 * 区块自上而下：情境选择 → 当前情境卡 → 对话流 → 本轮失败卡 →
 * 输入区 / 引导区 → 终局复盘卡 → 往期复盘。
 *
 * 离线规则：往期复盘是已落库数据，必须独立于 `hasAiKey` 渲染；
 * 输入区按 `resolveRoleplayInputState` 四态渲染（key_missing 只给温和
 * 引导条，绝不发请求）。视觉红线：零阴影 / 零渐变 / 零模糊；对话、
 * 输入、AI 点评一律 `<SansText>`（生僻字不落衬线子集）。
 */
function RoleplayPanel({
  scenarios,
  summaries,
  session,
  hasAiKey,
  onOpenSettings,
  onStartScenario,
  onDraftChange,
  onSubmitTurn,
  onRetrySave,
  onReset,
}: {
  readonly scenarios: readonly RoleplayScenarioItem[];
  readonly summaries: readonly RoleplaySummaryItem[];
  readonly session: RoleplaySessionState | null;
  readonly hasAiKey: boolean | null;
  readonly onOpenSettings: (() => void) | undefined;
  readonly onStartScenario: (scenario: RoleplayScenarioItem) => void;
  readonly onDraftChange: (text: string) => void;
  readonly onSubmitTurn: () => void;
  readonly onRetrySave: () => void;
  readonly onReset: () => void;
}): React.JSX.Element {
  const completed = session !== null && (session.terminal !== null || session.saved !== null);
  const inputState = resolveRoleplayInputState({
    hasAiKey,
    completed,
  });
  // 终局复盘数据：优先展示已落库的 saved，落库失败退回内存里的 terminal。
  const review = session?.saved ?? session?.terminal ?? null;
  const scoreLabel = roleplayScoreLabel(review?.score ?? null);
  // 未配置 Key 且尚未开局：进入即给一条温和单行引导，不要求先选情境。
  const showRoleplayKeyMissingGuide = session === null && inputState === 'key_missing';
  // 会话态没带来源标记，从情境列表按作用域键找回（card_fallback 需要标注来路）。
  const currentScenario =
    session === null
      ? null
      : (scenarios.find(
          (scenario) => scenario.bookId === session.bookId && scenario.scenarioId === session.scenarioId,
        ) ?? null);

  /** 提交本轮：先收键盘（键盘收起腾出视野，按钮可达）。 */
  const handleSubmitTurn = useCallback((): void => {
    Keyboard.dismiss();
    onSubmitTurn();
  }, [onSubmitTurn]);

  return (
    <View style={styles.roleplayWrap}>
      {/* 0. 未配置 Key：进入即给一条温和单行引导，不要求先选情境。 */}
      {showRoleplayKeyMissingGuide ? (
        <View style={styles.roleplayEmptyWrap}>
          <FreeCard>
            <View style={styles.roleplayKeyMissingRow}>
              <View style={styles.roleplayKeyMissingText}>
                <SansText variant="meta" style={styles.roleplayKeyMissingHint}>
                  {ROLEPLAY_KEY_MISSING_HINT}
                </SansText>
              </View>
              <QuietCapsule
                size="small"
                label="去设置"
                accessibilityLabel="去设置页填写 AI 密钥"
                onPress={
                  onOpenSettings === undefined
                    ? () => {
                        showPillToast({
                          message: ROLEPLAY_OPEN_SETTINGS_UNAVAILABLE,
                          kind: 'poke',
                        });
                      }
                    : onOpenSettings
                }
              />
            </View>
          </FreeCard>
        </View>
      ) : null}
      {/* 1. 情境选择区：横向滚动 Chip；空范围给温和文案，不渲染死入口。 */}
      {scenarios.length === 0 ? (
        <View style={styles.roleplayEmptyWrap}>
          <FreeCard>
            <SansText variant="body" style={styles.roleplayEmptyBody}>
              {ROLEPLAY_SCENARIO_EMPTY}
            </SansText>
          </FreeCard>
        </View>
      ) : (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.roleplayScenarioRowContent}
          style={styles.roleplayScenarioRow}
        >
          {scenarios.map((scenario) => {
            const selected =
              session?.scenarioId === scenario.scenarioId &&
              session?.bookId === scenario.bookId;
            return (
              <Chip
                key={`${scenario.bookId}\u0000${scenario.scenarioId}`}
                label={roleplayScenarioChipLabel(scenario)}
                surface="paper"
                selected={selected}
                onPress={() => {
                  onStartScenario(scenario);
                }}
              />
            );
          })}
        </ScrollView>
      )}

      {/* 2. 当前情境卡（开局后出现）。 */}
      {session === null ? null : (
        <FreeCard>
          <SansText variant="meta" style={styles.roleplayBookTitle}>
            {`《${session.bookTitle}》`}
          </SansText>
          <SerifText variant="sectionHead" style={styles.roleplayScenarioTitle}>
            {session.scenarioTitle}
          </SerifText>
          {currentScenario === null ? null : (
            <SansText variant="meta" style={styles.roleplayBookTitle}>
              {roleplayScenarioSourceLabel(currentScenario.source)}
            </SansText>
          )}
          <SansText variant="body" style={styles.roleplayContextText}>
            {session.scenarioContext}
          </SansText>
          <WashWell style={styles.roleplayGoalWell}>
            <SansText variant="meta" style={styles.roleplayWellLabel}>
              对练目标
            </SansText>
            <SansText variant="body" style={styles.roleplayWellBody}>
              {session.goal}
            </SansText>
          </WashWell>
          <SansText variant="meta" style={styles.roleplayRoundNote}>
            {roleplayRoundLabel(session.round)}
          </SansText>
        </FreeCard>
      )}

      {/* 3. 对话流卡（开局后出现；逐条 SansText，开场浅底）。 */}
      {session === null || session.messages.length === 0 ? null : (
        <FreeCard>
          <SansText variant="eyebrow" style={styles.cardEyebrow}>
            {ROLEPLAY_DIALOGUE_TITLE}
          </SansText>
          <View style={styles.roleplayMessageList}>
            {session.messages.map((message, index) => {
              const isOpening = index === 0;
              return (
                <View
                  key={`${index}-${message.role}`}
                  style={[
                    styles.roleplayMessage,
                    isOpening ? styles.roleplayMessageOpening : null,
                  ]}
                >
                  <SansText variant="meta" style={styles.roleplaySpeakerLabel}>
                    {roleplaySpeakerLabel({ role: message.role, isOpening })}
                  </SansText>
                  <SansText variant="body" style={styles.roleplayMessageBody}>
                    {message.content}
                  </SansText>
                </View>
              );
            })}
          </View>
        </FreeCard>
      )}

      {/* 4. 本轮失败卡：脱敏 copy + 重试（key_missing 只给引导，不给重试）。 */}
      {session?.failure == null ? null : (
        <FreeCard>
          <WashWell style={styles.roleplayFailureWell}>
            <SansText variant="meta" style={styles.roleplayFailureTitle}>
              {session.failure.copy.title}
            </SansText>
            <SansText variant="body" style={styles.roleplayFailureBody}>
              {session.failure.copy.message}
            </SansText>
            {session.failure.kind === 'key_missing' ? null : session.failure.retryable ? (
              <View style={styles.roleplayFailureActions}>
                <KeyCapsule
                  size="small"
                  label="重试本轮"
                  accessibilityLabel="重试这一轮对练回应"
                  onPress={handleSubmitTurn}
                />
              </View>
            ) : null}
          </WashWell>
        </FreeCard>
      )}

      {/* 5. 输入区 / 引导区（完成态不渲染，改看终局复盘卡）。 */}
      {session === null || completed ? null : inputState === 'ready' ? (
        <FreeCard>
          <TextInput
            value={session.draft}
            onChangeText={onDraftChange}
            editable={!session.pending}
            multiline
            placeholder={roleplayInputPlaceholder(session.round)}
            placeholderTextColor={colors.ink3}
            textAlignVertical="top"
            autoCorrect={false}
            autoCapitalize="none"
            blurOnSubmit={false}
            accessibilityLabel="对练回应输入框"
            style={styles.roleplayInput}
          />
          <View style={styles.roleplayInputActions}>
            <KeyCapsule
              label={roleplaySubmitLabel({ round: session.round, pending: session.pending })}
              disabled={session.pending || session.draft.trim().length === 0}
              accessibilityLabel="提交这一轮对练回应"
              onPress={handleSubmitTurn}
            />
          </View>
        </FreeCard>
      ) : inputState === 'key_missing' ? (
        <View style={styles.roleplayEmptyWrap}>
          <FreeCard>
            <View style={styles.roleplayKeyMissingRow}>
              <View style={styles.roleplayKeyMissingText}>
                <SansText variant="meta" style={styles.roleplayKeyMissingHint}>
                  {ROLEPLAY_KEY_MISSING_HINT}
                </SansText>
              </View>
              <QuietCapsule
                size="small"
                label="去设置"
                accessibilityLabel="去设置页填写 AI 密钥"
                onPress={
                  onOpenSettings === undefined
                    ? () => {
                        showPillToast({
                          message: ROLEPLAY_OPEN_SETTINGS_UNAVAILABLE,
                          kind: 'poke',
                        });
                      }
                    : onOpenSettings
                }
              />
            </View>
          </FreeCard>
        </View>
      ) : (
        <View style={styles.roleplayEmptyWrap}>
          <FreeCard>
            <SansText variant="meta" style={styles.roleplayKeyMissingHint}>
              正在确认 AI 配置…
            </SansText>
          </FreeCard>
        </View>
      )}

      {/* 6. 终局复盘卡（terminal 已拿到或 saved 已落库）。 */}
      {review === null ? null : (
        <FreeCard>
          <SerifText variant="name" style={styles.roleplayReviewTitle}>
            {roleplaySummaryHeadline()}
          </SerifText>
          {scoreLabel.length > 0 ? (
            <SansText style={styles.roleplayScore}>{scoreLabel}</SansText>
          ) : null}
          <SansText variant="meta" style={styles.roleplayWellLabel}>
            {ROLEPLAY_HIGHLIGHT_LABEL}
          </SansText>
          <SansText variant="body" style={styles.roleplayWellBody}>
            {review.highlight}
          </SansText>
          <SansText variant="meta" style={styles.roleplayReviewImprovementLabel}>
            {ROLEPLAY_IMPROVEMENT_LABEL}
          </SansText>
          <SansText variant="body" style={styles.roleplayWellBody}>
            {review.improvement}
          </SansText>
          {session?.saveFailed === true ? (
            <View style={styles.roleplaySaveRetryRow}>
              <SansText variant="meta" style={styles.roleplaySaveRetryNote}>
                复盘暂未写进本机，稍后可以重试保存。
              </SansText>
              <KeyCapsule
                size="small"
                label="重试保存"
                accessibilityLabel="重试保存这场对练的复盘"
                onPress={onRetrySave}
              />
            </View>
          ) : session?.saved != null ? (
            <SansText variant="meta" style={styles.roleplaySaveRetryNote}>
              已存进本机复盘记录。
            </SansText>
          ) : null}
          <View style={styles.roleplayResetRow}>
            <QuietCapsule
              size="small"
              label="再对一次"
              accessibilityLabel="用同一情境重新开始对练"
              onPress={onReset}
            />
          </View>
        </FreeCard>
      )}

      {/* 7. 往期复盘区：离线已落库数据，独立于 hasAiKey 渲染。 */}
      <View style={styles.roleplayHistoryBlock}>
        <SansText variant="eyebrow" style={styles.roleplayHistoryTitle}>
          {ROLEPLAY_HISTORY_TITLE}
        </SansText>
        {summaries.length === 0 ? (
          <View style={styles.roleplayEmptyWrap}>
            <FreeCard>
              <SansText variant="body" style={styles.roleplayEmptyBody}>
                {ROLEPLAY_HISTORY_EMPTY}
              </SansText>
            </FreeCard>
          </View>
        ) : (
          summaries.map((item) => (
            <FreeCard key={item.clientEventId}>
              <SansText variant="body" style={styles.roleplayHistoryItemTitle}>
                {roleplayHistoryTitle(item)}
              </SansText>
              <SansText variant="meta" style={styles.roleplayHistoryItemMeta}>
                {roleplayHistoryMeta(item)}
              </SansText>
              {item.highlight.trim().length > 0 ? (
                <SansText variant="caption" numberOfLines={2} style={styles.roleplayHistoryLine}>
                  {`${ROLEPLAY_HIGHLIGHT_LABEL}：${item.highlight}`}
                </SansText>
              ) : null}
              {item.improvement.trim().length > 0 ? (
                <SansText variant="caption" numberOfLines={2} style={styles.roleplayHistoryLine}>
                  {`${ROLEPLAY_IMPROVEMENT_LABEL}：${item.improvement}`}
                </SansText>
              ) : null}
            </FreeCard>
          ))
        )}
      </View>
    </View>
  );
}

/** 主观题 AI 点评分行渲染：正文行；「亮点：」「待补足：」小字标行。 */
function AiFeedbackLines({ feedback }: { readonly feedback: string }): React.JSX.Element {
  const lines = feedback.split('\n');
  return (
    <View style={styles.aiFeedbackLines}>
      {lines.map((line, lineIndex) => {
        const isLabel = line === '亮点：' || line === '待补足：';
        return (
          <SansText
            key={`${lineIndex}-${line}`}
            variant={isLabel ? 'caption' : 'body'}
            style={isLabel ? styles.aiFeedbackLabel : styles.aiFeedbackLine}
          >
            {line}
          </SansText>
        );
      })}
    </View>
  );
}

/** 主观题参考要点卡：参考答案 + 要点细则 + 原书引文，附「先自己写」退路。 */
function SubjectiveReferenceWell({
  referenceAnswer,
  rubric,
  evidenceQuote,
  onHideReferences,
}: {
  readonly referenceAnswer: string;
  readonly rubric: readonly string[];
  readonly evidenceQuote: string;
  readonly onHideReferences?: () => void;
}): React.JSX.Element {
  const lines = rubricLines(rubric);
  return (
    <WashWell style={styles.subjectiveWell}>
      <SansText variant="meta" style={styles.subjectiveWellLabel}>
        参考答案
      </SansText>
      <SansText variant="body" style={styles.subjectiveWellBody}>
        {referenceAnswer}
      </SansText>
      {lines.length > 0 ? (
        <>
          <SansText variant="meta" style={styles.subjectiveWellLabel}>
            要点细则
          </SansText>
          {lines.map((line) => (
            <SansText key={line} variant="body" style={styles.subjectiveWellBody}>
              {line}
            </SansText>
          ))}
        </>
      ) : null}
      {evidenceQuote.trim().length > 0 ? (
        <>
          <SansText variant="meta" style={styles.subjectiveWellLabel}>
            原书引文
          </SansText>
          <SansText variant="caption" style={styles.subjectiveQuoteText}>
            {evidenceQuote}
          </SansText>
        </>
      ) : null}
      {onHideReferences === undefined ? null : (
        <View style={styles.subjectiveWellFooter}>
          <TextLink
            label="先自己写，不参考"
            accessibilityLabel="收起参考要点，先自己作答"
            onPress={onHideReferences}
          />
        </View>
      )}
    </WashWell>
  );
}

/**
 * 主观简答题卡（双轨体验，作答动作全部收在卡内）：
 * 未作答 → 草稿输入 + AI 简评 / 要点自评；已揭示参考 → 并排自评双键；
 * 请求中 → 安静文案 + 取消；失败 → 脱敏错误卡 + 再试 / 改自评；
 * 已作答 → 回执 + 分数 / 自评基调 + AI 点评 + 参考对照。
 */
function SubjectiveQuizCard({
  question,
  index,
  total,
  answer,
  draftText,
  hasAiKey,
  grading,
  gradeFailure,
  busy,
  revealed,
  onDraftChange,
  onGrade,
  onCancelGrade,
  onRevealSelfRate,
  onHideReferences,
  onSelfRate,
}: {
  readonly question: PracticeQuestionItem;
  readonly index: number;
  readonly total: number;
  readonly answer: PracticeSessionAnswer | undefined;
  readonly draftText: string;
  readonly hasAiKey: boolean | null;
  readonly grading: boolean;
  readonly gradeFailure: GradeSubjectiveFailure | null;
  readonly busy: boolean;
  /** 是否已揭示参考要点（父层持有，点击任一口触发）。 */
  readonly revealed: boolean;
  readonly onDraftChange: (text: string) => void;
  readonly onGrade: () => void;
  readonly onCancelGrade: () => void;
  readonly onRevealSelfRate: () => void;
  readonly onHideReferences: () => void;
  readonly onSelfRate: (mastered: boolean) => void;
}): React.JSX.Element {
  const verdict =
    answer === undefined
      ? null
      : resolveSubjectiveVerdict({
          aiScore: answer.aiScore,
          selfRatedMastered: answer.selfRatedMastered,
          isCorrect: answer.isCorrect,
        });
  const tone = verdict === 'passed' ? 'passed' : 'needs_work';
  // 练习模式（drill）绝不进错题本：这一行提示只属于真实练习。
  const drill = question.source === 'drill';

  if (answer !== undefined) {
    const aiFeedback = answer.aiFeedback;
    const selfMastered = answer.aiScore === null && answer.selfRatedMastered === true;
    const selfNeedsReview = answer.aiScore === null && answer.selfRatedMastered === false;
    return (
      <FreeCard style={styles.quizCard}>
        <SansText variant="eyebrow" style={styles.cardEyebrow}>
          {quizEyebrowLabel({ index, total, question })}
        </SansText>
        <SerifText variant="name" style={styles.questionPrompt}>
          {question.prompt}
        </SerifText>
        <Hairline style={styles.cardDivider} />
        <SansText variant="meta" style={styles.subjectiveReceipt}>
          {subjectiveAnswerHeadline(answer)}
        </SansText>
        {answer.aiScore !== null ? (
          <SansText
            style={[
              styles.subjectiveScore,
              tone === 'passed' ? styles.subjectiveScorePassed : styles.subjectiveScoreNeedsWork,
            ]}
          >
            {subjectiveScoreLabel(answer.aiScore)}
          </SansText>
        ) : selfMastered ? (
          <SansText style={styles.subjectiveSelfPassed}>已掌握</SansText>
        ) : selfNeedsReview ? (
          <SansText style={styles.subjectiveSelfNeedsWork}>需复习</SansText>
        ) : null}
        {aiFeedback !== null && aiFeedback.trim().length > 0 ? (
          <AiFeedbackLines feedback={aiFeedback} />
        ) : null}
        {answer.aiScore !== null && !answer.isCorrect && !drill ? (
          <SansText variant="meta" style={styles.subjectiveMistakeNote}>
            这道题已放进错题本，2 天后见。
          </SansText>
        ) : null}
        {selfNeedsReview && !drill ? (
          <SansText variant="meta" style={styles.subjectiveMistakeNote}>
            已放进错题本，2 天后见。
          </SansText>
        ) : null}
        <SubjectiveReferenceWell
          referenceAnswer={question.referenceAnswer}
          rubric={question.rubric}
          evidenceQuote={question.evidenceQuote}
        />
        {answer.userAnswerText !== null && answer.userAnswerText.trim().length > 0 ? (
          <View style={styles.subjectiveSelfAnswer}>
            <SansText variant="meta" style={styles.subjectiveWellLabel}>
              你的作答
            </SansText>
            <SansText variant="body" style={styles.subjectiveWellBody}>
              {answer.userAnswerText}
            </SansText>
          </View>
        ) : null}
        {question.stale ? (
          <View style={styles.subjectiveStaleRow}>
            <Chip label="题包内容已更新，建议重练一遍" surface="paper" />
          </View>
        ) : null}
      </FreeCard>
    );
  }

  if (grading) {
    return (
      <FreeCard style={styles.quizCard}>
        <SansText variant="eyebrow" style={styles.cardEyebrow}>
          {quizEyebrowLabel({ index, total, question })}
        </SansText>
        <SerifText variant="name" style={styles.questionPrompt}>
          {question.prompt}
        </SerifText>
        <Hairline style={styles.cardDivider} />
        <View style={styles.subjectiveGradingRow}>
          <SansText variant="meta" style={styles.subjectiveGradingText}>
            正在按评分细则简评…
          </SansText>
          <TextLink label="取消" accessibilityLabel="取消 AI 简评" onPress={onCancelGrade} />
        </View>
        <SansText variant="caption" style={styles.subjectiveGradingHint}>
          可以先做别的，结果回来会自动记录。
        </SansText>
      </FreeCard>
    );
  }

  const draftEmpty = draftText.trim().length === 0;

  if (revealed) {
    return (
      <FreeCard style={styles.quizCard}>
        <SansText variant="eyebrow" style={styles.cardEyebrow}>
          {quizEyebrowLabel({ index, total, question })}
        </SansText>
        <SerifText variant="name" style={styles.questionPrompt}>
          {question.prompt}
        </SerifText>
        <Hairline style={styles.cardDivider} />
        {draftEmpty ? null : (
          <View style={styles.subjectiveSelfAnswer}>
            <SansText variant="meta" style={styles.subjectiveWellLabel}>
              你的作答
            </SansText>
            <SansText variant="body" style={styles.subjectiveWellBody}>
              {draftText.trim()}
            </SansText>
          </View>
        )}
        <SubjectiveReferenceWell
          referenceAnswer={question.referenceAnswer}
          rubric={question.rubric}
          evidenceQuote={question.evidenceQuote}
          onHideReferences={onHideReferences}
        />
        {gradeFailure !== null ? (
          <WashWell style={styles.subjectiveErrorWell}>
            <SansText variant="meta" style={styles.subjectiveErrorTitle}>
              {gradeFailure.copy.title}
            </SansText>
            <SansText variant="body" style={styles.subjectiveErrorBody}>
              {gradeFailure.copy.message}
            </SansText>
          </WashWell>
        ) : null}
        <View style={styles.subjectiveSelfRateRow}>
          <KeyCapsule
            label="已掌握"
            disabled={busy || grading || draftEmpty}
            accessibilityLabel="对照参考要点自评为已掌握"
            onPress={() => {
              onSelfRate(true);
            }}
          />
          <Pressable
            disabled={busy || grading || draftEmpty}
            accessibilityRole="button"
            accessibilityLabel="对照参考要点自评为需复习"
            accessibilityState={{ disabled: busy || grading || draftEmpty }}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            onPress={() => {
              onSelfRate(false);
            }}
            style={({ pressed }) => [
              styles.subjectiveNeedsReviewKey,
              busy || grading || draftEmpty ? styles.subjectiveKeyDisabled : null,
              pressed ? styles.subjectiveKeyPressed : null,
            ]}
          >
            <SansText style={styles.subjectiveNeedsReviewLabel}>需复习</SansText>
          </Pressable>
        </View>
        {draftEmpty ? (
          <SansText variant="caption" style={styles.subjectiveGradingHint}>
            先写下你的理解，才能对照要点自评。
          </SansText>
        ) : null}
      </FreeCard>
    );
  }

  return (
    <FreeCard style={styles.quizCard}>
      <SansText variant="eyebrow" style={styles.cardEyebrow}>
        {quizEyebrowLabel({ index, total, question })}
      </SansText>
      <SerifText variant="name" style={styles.questionPrompt}>
        {question.prompt}
      </SerifText>
      <Hairline style={styles.cardDivider} />
      <TextInput
        value={draftText}
        onChangeText={onDraftChange}
        editable={!busy && !grading}
        multiline
        placeholder="写下你的理解，也可直接用键盘语音输入…"
        placeholderTextColor={colors.ink3}
        textAlignVertical="top"
        autoCorrect={false}
        autoCapitalize="none"
        blurOnSubmit={false}
        accessibilityLabel="主观题作答输入框"
        style={styles.subjectiveInput}
      />
      {gradeFailure !== null ? (
        <WashWell style={styles.subjectiveErrorWell}>
          <SansText variant="meta" style={styles.subjectiveErrorTitle}>
            {gradeFailure.copy.title}
          </SansText>
          <SansText variant="body" style={styles.subjectiveErrorBody}>
            {gradeFailure.copy.message}
          </SansText>
          <View style={styles.subjectiveErrorActions}>
            {gradeFailure.retryable ? (
              <KeyCapsule
                size="small"
                label="再试一次"
                disabled={draftEmpty || busy || grading}
                accessibilityLabel="再试一次 AI 简评"
                onPress={onGrade}
              />
            ) : null}
            <QuietCapsule
              size="small"
              label="改用参考要点自评"
              disabled={draftEmpty || busy}
              accessibilityLabel="改用参考要点自评"
              onPress={onRevealSelfRate}
              style={styles.wellCapsule}
            />
          </View>
        </WashWell>
      ) : null}
      {hasAiKey === true ? (
        <View style={styles.subjectiveActions}>
          <KeyCapsule
            label={grading ? '正在简评…' : '提交 AI 简评'}
            disabled={draftEmpty || busy || grading}
            accessibilityLabel="提交 AI 简评"
            onPress={onGrade}
          />
          <View style={styles.subjectiveSecondary}>
            <TextLink
              label="直接看要点自评"
              accessibilityLabel="跳过 AI，直接看参考要点自评"
              onPress={onRevealSelfRate}
            />
          </View>
        </View>
      ) : hasAiKey === false ? (
        <View style={styles.subjectiveActions}>
          <KeyCapsule
            label="对照参考要点自评"
            disabled={draftEmpty || busy}
            accessibilityLabel="对照参考要点自评"
            onPress={onRevealSelfRate}
          />
        </View>
      ) : (
        <View style={styles.subjectiveActions}>
          <SansText variant="meta" style={styles.subjectiveProbing}>
            正在确认 AI 配置…
          </SansText>
          <View style={styles.subjectiveSecondary}>
            <QuietCapsule
              size="small"
              label="对照参考要点自评"
              disabled={draftEmpty || busy}
              accessibilityLabel="对照参考要点自评"
              onPress={onRevealSelfRate}
            />
          </View>
        </View>
      )}
    </FreeCard>
  );
}

/** 单题题卡：题干 + 选项 + 作答后解析 / 引文。 */
function QuizCard({
  question,
  index,
  total,
  answerKey,
  snapshot,
  onSelect,
  busy,
}: {
  readonly question: PracticeQuestionItem;
  readonly index: number;
  readonly total: number;
  readonly answerKey: string | null;
  readonly snapshot: PracticeSessionSnapshot | null;
  readonly onSelect: (optionIndex: number) => void;
  readonly busy: boolean;
}): React.JSX.Element {
  const answer =
    snapshot !== null && answerKey !== null ? snapshot.answers[answerKey] : undefined;
  const answered = answer !== undefined;
  const selectedOptionIndex =
    answer === undefined
      ? null
      : question.type === 'true_false'
        ? answer.selectedBoolean === null
          ? null
          : answer.selectedBoolean
            ? 0
            : 1
        : answer.selectedOptionIndex;
  const correctOptionIndex = question.correctOptionIndex;

  return (
    <FreeCard style={styles.quizCard}>
      <SansText variant="eyebrow" style={styles.cardEyebrow}>
        {quizEyebrowLabel({ index, total, question })}
      </SansText>
      <SerifText variant="name" style={styles.questionPrompt}>
        {question.prompt}
      </SerifText>
      <Hairline style={styles.cardDivider} />
      <View style={styles.optionList}>
        {question.options.map((option, optionIndex) => {
          const visual = resolveOptionVisual({
            optionIndex,
            correctOptionIndex,
            answered,
            selectedOptionIndex,
          });
          return (
            <Pressable
              key={`${question.questionId}-${optionIndex}`}
              disabled={answered || busy}
              accessibilityRole="button"
              accessibilityLabel={option}
              accessibilityState={{
                disabled: answered || busy,
                selected: selectedOptionIndex === optionIndex,
              }}
              onPress={() => {
                onSelect(optionIndex);
              }}
              style={[
                styles.option,
                visual.tinted ? styles.optionTinted : null,
                visual.tone === 'wrong' ? styles.optionWrongEdge : null,
              ]}
            >
              <CheckRing
                checked={visual.showCheckRing}
                accessibilityLabel={visual.showCheckRing ? '正确选项' : '待选'}
              />
              <SansText
                style={[
                  styles.optionLabel,
                  visual.tone === 'correct' ? styles.optionLabelCorrect : null,
                  visual.tone === 'wrong' ? styles.optionLabelWrong : null,
                ]}
              >
                {option}
              </SansText>
              {visual.showXGlyph ? (
                <X size={18} strokeWidth={1.8} color={colors.warning} />
              ) : null}
            </Pressable>
          );
        })}
      </View>
      {answered && answer !== undefined ? (
        <View style={styles.feedbackBlock}>
          <SansText
            variant="meta"
            style={[styles.feedback, answer.isCorrect ? styles.feedbackCorrect : styles.feedbackWrong]}
          >
            {answer.isCorrect ? '答对了。看清这道题的依据，再走下一题。' : '你选的不对，绿色圈出的是正确答案'}
          </SansText>
          {!answer.isCorrect ? (
            <SansText variant="meta" style={styles.feedbackMistakeNote}>
              {question.source === 'drill' ? '练习模式不会记进错题本' : '已记进错题本'}
            </SansText>
          ) : null}
          <WashWell style={styles.explainWell}>
            <View style={styles.explainLayout}>
              <View
                style={[
                  styles.explainBar,
                  { backgroundColor: answer.isCorrect ? colors.done : colors.warning },
                ]}
              />
              <View style={styles.explainContent}>
                <SansText variant="meta" style={styles.explainLabel}>
                  解析
                </SansText>
                <SansText variant="body" style={styles.explainBody}>
                  {question.explanation}
                </SansText>
                {question.evidenceQuote.trim().length > 0 ? (
                  <SansText variant="caption" style={styles.quoteText}>
                    {`原书引文：${question.evidenceQuote}`}
                  </SansText>
                ) : null}
              </View>
            </View>
          </WashWell>
        </View>
      ) : null}
    </FreeCard>
  );
}

/** 错题复习面板：汇总卡 + 到期专练 + 每行「现在练一遍」/ 暂停 / 恢复。 */
function ReviewPanel({
  reviewQueue,
  onStartDueReview,
  onStartDrill,
  onToggleControl,
  onSelectQuiz,
  onSelectDeck,
}: {
  readonly reviewQueue: PracticeController['reviewQueue'];
  readonly onStartDueReview: () => void;
  readonly onStartDrill: (questions: readonly PracticeQuestionKey[]) => void;
  readonly onToggleControl: (item: PracticeReviewQueueItem) => void;
  readonly onSelectQuiz: () => void;
  readonly onSelectDeck: () => void;
}): React.JSX.Element {
  const items = reviewQueue?.items ?? [];
  if (reviewQueue === null || items.length === 0) {
    return (
      <View style={styles.reviewWrap}>
        <FreeCard>
          <SerifText variant="sectionHead" style={styles.emptyTitle}>
            目前还没有需要复习的错题
          </SerifText>
          <SansText variant="body" style={styles.emptyBody}>
            答错或自评需复习的题会按 2 / 4 / 7 / 14 天排期出现在这里。
          </SansText>
          <View style={styles.reviewEmptyActions}>
            <QuietCapsule
              size="small"
              label="去小测"
              accessibilityLabel="切到小测"
              onPress={onSelectQuiz}
            />
            <QuietCapsule
              size="small"
              label="回到知识卡组"
              accessibilityLabel="回到知识卡组"
              onPress={onSelectDeck}
            />
          </View>
        </FreeCard>
      </View>
    );
  }
  const summary = reviewQueue.summary;
  const headline = reviewQueueSummaryLabel(summary);
  const dueActionLabel = reviewDueActionLabel(summary.dueCount);
  const drillLabels = reviewDrillActionLabel({
    itemCount: items.length,
    dueCount: summary.dueCount,
  });
  // 批量入口只针对「当前全部可见错题」：状态为 mastered 的题不在可见列表里
  // （`includeMastered` 缺省为 false），因此这里就是用户眼前这些卡片。
  const allVisibleKeys: readonly PracticeQuestionKey[] = items.map((item) => ({
    bookId: item.bookId,
    questionId: item.questionId,
  }));
  return (
    <View style={styles.reviewWrap}>
      <FreeCard>
        <SerifText variant="sectionHead" style={styles.emptyTitle}>
          {headline.length > 0 ? headline : '复习计划已经清空'}
        </SerifText>
        {dueActionLabel.length > 0 ? (
          <View style={styles.reviewPrimary}>
            <KeyCapsule
              label={dueActionLabel}
              accessibilityLabel={dueActionLabel}
              onPress={onStartDueReview}
            />
          </View>
        ) : (
          <SansText variant="meta" style={styles.reviewIdleNote}>
            今天没有到期的错题，按排期继续就好。想练的话，下面每道题都能「现在练一遍」。
          </SansText>
        )}
        {drillLabels.batch.length > 0 ? (
          <View style={styles.reviewSecondary}>
            <QuietCapsule
              size="small"
              label={drillLabels.batch}
              accessibilityLabel={`${drillLabels.batch}：当前列表里的全部错题`}
              onPress={() => {
                onStartDrill(allVisibleKeys);
              }}
            />
          </View>
        ) : null}
        <SansText variant="meta" style={styles.reviewDrillNote}>
          {DRILL_MODE_BANNER}
        </SansText>
      </FreeCard>
      {items.map((item) => (
        <FreeCard key={`${item.bookId}::${item.questionId}`} style={styles.reviewItemCard}>
          <SansText variant="eyebrow" style={styles.cardEyebrow}>
            {`《${item.bookTitle}》· ${questionTypeLabel(item.questionType)}`}
          </SansText>
          <SansText variant="body" numberOfLines={2} style={styles.reviewPrompt}>
            {item.prompt}
          </SansText>
          <SansText
            variant="meta"
            style={[
              styles.reviewSchedule,
              item.status === 'paused'
                ? styles.reviewSchedulePaused
                : item.isDue
                  ? styles.reviewScheduleDue
                  : null,
            ]}
          >
            {reviewScheduleLabel(item)}
          </SansText>
          {item.stale ? (
            <View style={styles.reviewStaleRow}>
              <Chip label="题包内容已更新，建议重练一遍" surface="paper" />
            </View>
          ) : null}
          <View style={styles.reviewControlRow}>
            {drillLabels.single.length > 0 ? (
              <KeyCapsule
                size="small"
                label={drillLabels.single}
                accessibilityLabel={`${drillLabels.single}：《${item.bookTitle}》${item.prompt}`}
                onPress={() => {
                  onStartDrill([{ bookId: item.bookId, questionId: item.questionId }]);
                }}
              />
            ) : null}
            {item.status === 'paused' ? (
              <QuietCapsule
                size="small"
                label="恢复复习"
                accessibilityLabel={`恢复复习：《${item.bookTitle}》${item.prompt}`}
                onPress={() => {
                  onToggleControl(item);
                }}
              />
            ) : (
              <QuietCapsule
                size="small"
                label="暂停复习"
                accessibilityLabel={`暂停复习：《${item.bookTitle}》${item.prompt}`}
                onPress={() => {
                  onToggleControl(item);
                }}
              />
            )}
          </View>
        </FreeCard>
      ))}
    </View>
  );
}

/** 「查看原书依据」紧凑胶囊：暖米底墨字，48dp 热区。 */
function EvidenceCapsule({
  onPress,
  hint,
}: {
  readonly onPress: () => void;
  readonly hint: string;
}): React.JSX.Element {
  return (
    <View style={styles.evidenceRow}>
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel="查看原书依据"
        style={({ pressed }) => [styles.evidenceKey, pressed ? styles.evidenceKeyPressed : null]}
      >
        <BookOpen size={15} strokeWidth={1.9} color={colors.ink} />
        <SansText style={styles.evidenceKeyLabel}>查看原书依据</SansText>
      </Pressable>
      <SansText variant="meta" numberOfLines={1} style={styles.evidenceHint}>
        {hint}
      </SansText>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  // 模式栏：4 枚 Chip 横向可滚（内容 padding 与间距放进 contentContainerStyle）。
  modeRow: {
    marginBottom: 6,
  },
  modeRowContent: {
    paddingHorizontal: 16,
    columnGap: 8,
    alignItems: 'center',
  },
  // 选书双胶囊行：左「全部藏书」+ 右触发/当前藏书，与模式栏左内边距对齐。
  scopeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    columnGap: 8,
    marginBottom: 4,
  },
  // 右胶囊占满剩余宽度但不允许撑破 360dp 窄屏：外层裁宽，内层单行尾部省略。
  bookPickerSlot: {
    flex: 1,
    minWidth: 0,
    alignItems: 'flex-start',
  },
  bookPickerTrigger: {
    maxWidth: '100%',
  },
  chipRow: {
    marginBottom: 4,
  },
  chipRowContent: {
    paddingHorizontal: 16,
    columnGap: 8,
    alignItems: 'center',
  },
  noticeBlock: {
    paddingHorizontal: 20,
    paddingVertical: 16,
  },
  noticeText: {
    color: colors.onBaize2,
  },
  emptyWrap: {
    paddingTop: 8,
  },
  emptyTitle: {
    marginTop: 8,
    color: colors.ink,
  },
  emptyBody: {
    marginTop: 10,
    color: colors.ink2,
  },
  emptyActions: {
    marginTop: 16,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  deckWrap: {
    flex: 1,
    justifyContent: 'center',
    paddingVertical: 12,
  },
  deckContentContainer: {
    flexGrow: 1,
  },
  deckMeta: {
    marginTop: 4,
    alignItems: 'center',
    rowGap: 2,
    paddingHorizontal: 20,
  },
  deckMetaText: {
    color: colors.onBaize3,
  },
  quizCard: {
    marginTop: 6,
  },
  cardEyebrow: {
    color: colors.ink3,
  },
  questionPrompt: {
    marginTop: 8,
    marginBottom: 14,
    color: colors.ink,
  },
  cardDivider: {
    marginHorizontal: -20,
  },
  optionList: {
    paddingTop: 8,
    rowGap: 8,
  },
  // 边框宽度恒定 1.5：只切换颜色，绝不跨渲染增删 borderWidth。
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: radii.well,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  optionTinted: {
    backgroundColor: colors.correctOptionTint,
  },
  optionWrongEdge: {
    borderColor: colors.warning,
  },
  optionLabel: {
    flex: 1,
    fontSize: 14,
    lineHeight: 20,
    color: colors.ink2,
  },
  optionLabelCorrect: {
    color: colors.ink,
  },
  optionLabelWrong: {
    color: colors.warning,
  },
  feedbackBlock: {
    marginTop: 14,
  },
  feedback: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: '500',
  },
  feedbackCorrect: {
    color: colors.done,
  },
  feedbackWrong: {
    color: colors.warning,
  },
  feedbackMistakeNote: {
    marginTop: 4,
    color: colors.ink2,
  },
  explainWell: {
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  explainLayout: {
    flexDirection: 'row',
    columnGap: 10,
  },
  explainBar: {
    width: 2,
    borderRadius: 1,
    alignSelf: 'stretch',
  },
  explainContent: {
    flex: 1,
    rowGap: 6,
  },
  explainLabel: {
    color: colors.ink3,
  },
  explainBody: {
    color: colors.ink2,
  },
  quoteText: {
    color: colors.ink3,
  },
  summaryWrap: {
    paddingTop: 6,
  },
  summaryTitle: {
    marginTop: 8,
    color: colors.ink,
  },
  summaryDetail: {
    marginTop: 12,
    color: colors.ink2,
  },
  summaryMistake: {
    marginTop: 8,
    color: colors.ink,
  },
  drillBannerWrap: {
    paddingHorizontal: 20,
    paddingBottom: 6,
  },
  drillBanner: {
    color: colors.ink2,
  },
  summarySecondary: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  summaryPrimary: {
    marginTop: 16,
  },
  // ---- 主观简答（VAN-245）----
  subjectiveInput: {
    minHeight: 108,
    backgroundColor: colors.wash,
    borderRadius: radii.input,
    padding: 12,
    fontSize: 14,
    lineHeight: 21,
    color: colors.ink,
  },
  subjectiveActions: {
    marginTop: 14,
    rowGap: 8,
  },
  subjectiveSecondary: {
    alignItems: 'center',
    paddingVertical: 6,
  },
  subjectiveProbing: {
    color: colors.ink3,
  },
  subjectiveSelfRateRow: {
    marginTop: 14,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  subjectiveNeedsReviewKey: {
    minHeight: 48,
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    backgroundColor: colors.wash,
    paddingHorizontal: 20,
  },
  subjectiveKeyPressed: {
    opacity: 0.85,
  },
  subjectiveKeyDisabled: {
    opacity: 0.5,
  },
  subjectiveNeedsReviewLabel: {
    fontSize: 15,
    lineHeight: 19,
    fontWeight: '600',
    color: colors.warning,
  },
  subjectiveWell: {
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    rowGap: 6,
  },
  subjectiveWellLabel: {
    color: colors.ink3,
  },
  subjectiveWellBody: {
    color: colors.ink2,
  },
  subjectiveQuoteText: {
    color: colors.ink3,
  },
  subjectiveWellFooter: {
    marginTop: 4,
    alignItems: 'flex-start',
  },
  subjectiveErrorWell: {
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    rowGap: 6,
  },
  subjectiveErrorTitle: {
    color: colors.warning,
    fontWeight: '600',
  },
  subjectiveErrorBody: {
    color: colors.ink2,
  },
  subjectiveErrorActions: {
    marginTop: 8,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
  },
  wellCapsule: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  subjectiveGradingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 14,
  },
  subjectiveGradingText: {
    color: colors.ink2,
  },
  subjectiveGradingHint: {
    marginTop: 8,
    color: colors.ink3,
  },
  subjectiveReceipt: {
    marginTop: 2,
    color: colors.ink2,
  },
  subjectiveScore: {
    marginTop: 6,
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '600',
  },
  subjectiveScorePassed: {
    color: colors.done,
  },
  subjectiveScoreNeedsWork: {
    color: colors.warning,
  },
  subjectiveSelfPassed: {
    marginTop: 6,
    fontSize: 19,
    lineHeight: 24,
    fontWeight: '600',
    color: colors.done,
  },
  subjectiveSelfNeedsWork: {
    marginTop: 6,
    fontSize: 19,
    lineHeight: 24,
    fontWeight: '600',
    color: colors.warning,
  },
  aiFeedbackLines: {
    marginTop: 10,
    rowGap: 4,
  },
  aiFeedbackLabel: {
    color: colors.ink3,
  },
  aiFeedbackLine: {
    color: colors.ink2,
  },
  subjectiveMistakeNote: {
    marginTop: 10,
    color: colors.ink3,
  },
  subjectiveSelfAnswer: {
    marginTop: 14,
    rowGap: 6,
  },
  subjectiveStaleRow: {
    marginTop: 12,
    flexDirection: 'row',
  },
  // ---- 错题复习（VAN-245）----
  reviewWrap: {
    paddingTop: 8,
    rowGap: 10,
  },
  reviewPrimary: {
    marginTop: 16,
  },
  reviewSecondary: {
    marginTop: 10,
    flexDirection: 'row',
  },
  reviewDrillNote: {
    marginTop: 10,
    color: colors.ink3,
  },
  reviewIdleNote: {
    marginTop: 10,
    color: colors.ink3,
  },
  reviewEmptyActions: {
    marginTop: 16,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  reviewItemCard: {
    marginTop: 0,
  },
  reviewPrompt: {
    marginTop: 6,
    color: colors.ink,
  },
  reviewSchedule: {
    marginTop: 8,
  },
  reviewSchedulePaused: {
    color: colors.ink3,
  },
  reviewScheduleDue: {
    color: colors.warning,
  },
  reviewStaleRow: {
    marginTop: 10,
    flexDirection: 'row',
  },
  reviewControlRow: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
  },
  // ---- 情境对练（VAN-246）----
  roleplayWrap: {
    paddingTop: 2,
    rowGap: 8,
  },
  roleplayScenarioRow: {
    flexGrow: 0,
  },
  roleplayScenarioRowContent: {
    paddingHorizontal: 16,
    columnGap: 8,
    alignItems: 'center',
  },
  roleplayEmptyWrap: {
    paddingHorizontal: 0,
  },
  roleplayEmptyBody: {
    color: colors.ink2,
  },
  roleplayBookTitle: {
    marginTop: 6,
    color: colors.ink3,
  },
  roleplayScenarioTitle: {
    marginTop: 2,
    color: colors.ink,
  },
  roleplayContextText: {
    marginTop: 10,
    color: colors.ink2,
  },
  roleplayGoalWell: {
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
    rowGap: 6,
  },
  roleplayWellLabel: {
    color: colors.ink3,
  },
  roleplayWellBody: {
    color: colors.ink2,
  },
  roleplayRoundNote: {
    marginTop: 10,
    color: colors.ink3,
  },
  roleplayMessageList: {
    marginTop: 10,
    rowGap: 10,
  },
  // 边框宽度恒定 1.5（透明为常态色），开场行只切底色，绝不跨渲染增删 borderWidth。
  roleplayMessage: {
    borderRadius: radii.well,
    borderWidth: 1.5,
    borderColor: 'transparent',
    paddingHorizontal: 12,
    paddingVertical: 10,
    rowGap: 4,
  },
  roleplayMessageOpening: {
    backgroundColor: colors.wash,
  },
  roleplaySpeakerLabel: {
    color: colors.ink3,
  },
  roleplayMessageBody: {
    color: colors.ink,
  },
  roleplayFailureWell: {
    marginTop: 0,
    paddingHorizontal: 14,
    paddingVertical: 12,
    rowGap: 6,
  },
  roleplayFailureTitle: {
    color: colors.warning,
    fontWeight: '600',
  },
  roleplayFailureBody: {
    color: colors.ink2,
  },
  roleplayFailureActions: {
    marginTop: 8,
    flexDirection: 'row',
  },
  roleplayInput: {
    minHeight: 88,
    backgroundColor: colors.wash,
    borderRadius: radii.input,
    padding: 12,
    fontSize: 14,
    lineHeight: 21,
    color: colors.ink,
  },
  roleplayInputActions: {
    marginTop: 12,
  },
  roleplayKeyMissingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
  },
  roleplayKeyMissingText: {
    flex: 1,
    rowGap: 2,
  },
  roleplayKeyMissingHint: {
    color: colors.ink3,
  },
  roleplayReviewTitle: {
    marginTop: 8,
    color: colors.ink,
  },
  roleplayScore: {
    marginTop: 6,
    fontSize: 28,
    lineHeight: 34,
    fontWeight: '600',
    color: colors.done,
  },
  roleplayReviewImprovementLabel: {
    marginTop: 10,
    color: colors.ink3,
  },
  roleplaySaveRetryRow: {
    marginTop: 12,
    rowGap: 8,
  },
  roleplaySaveRetryNote: {
    color: colors.ink3,
  },
  roleplayResetRow: {
    marginTop: 14,
    flexDirection: 'row',
  },
  roleplayHistoryBlock: {
    rowGap: 8,
    paddingBottom: 8,
  },
  roleplayHistoryTitle: {
    color: colors.onBaize2,
  },
  roleplayHistoryItemTitle: {
    color: colors.ink,
  },
  roleplayHistoryItemMeta: {
    marginTop: 4,
    color: colors.ink3,
  },
  roleplayHistoryLine: {
    marginTop: 6,
    color: colors.ink2,
  },
  bottomPanel: {
    rowGap: 8,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
  },
  evidenceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  evidenceKey: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
    paddingHorizontal: 16,
    borderRadius: radii.full,
    backgroundColor: colors.wash,
  },
  evidenceKeyPressed: {
    opacity: 0.76,
  },
  evidenceKeyLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
    color: colors.ink,
  },
  evidenceHint: {
    flex: 1,
    color: colors.ink3,
  },
});
