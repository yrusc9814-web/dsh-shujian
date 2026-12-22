/**
 * 周末限时 10 题冲榜赛全屏答题层（T-M4-B5a / VAN-255）。
 *
 * - 挂载于 `app/index.tsx` 显式 zIndex 46 层，`collapsable={false}`；
 * - 进入即幂等调 `/sprints/:id/start`，续答剩余服务端倒计时（绝不重置计时）；
 * - 倒计时严格以服务端返回的 `(serverNowMs, startedAtMs, deadlineMs)` 差值
 *   结合本机单调流逝时长（`performance.now()`）计算，篡改本机系统日期时间无效；
 * - 10 道冻结客观题，逐题作答、可前后切换；倒计时归零自动交卷；
 * - 交卷后展示成绩、名次与 3D 曜石纪念徽章（入榜且前三名 / 完赛纪念）。
 * - 答题中点返回 / 物理返回：先弹确认层「倒计时不会暂停，确定先离开吗？」，
 *   计时绝不暂停；「先离开」只收起答题层（阻断-1）；
 * - 已答题每次落盘到本机 `app_meta`，重进按 sprintId 恢复（阻断-1 / 任务 9）；
 * - 倒计时展示扣除 30 秒服务端宽限并钳制 05:00（小问题-3）。
 *
 * 工艺红线：零模糊、零渐变、零阴影 / elevation；`<SerifText>` 零 fontWeight；
 * 颜色只取 `../theme`；答题区背景 `colors.baize`，中央白纸卡片。
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  ReactElement,
  Ref,
} from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowLeft, Check, Clock } from 'lucide-react-native';

import {
  Hairline,
  KeyCapsule,
  ObsidianMilestoneBadge3D,
  QuietCapsule,
  RoundKey,
  WashWell,
} from '../components';
import { colors, layout, radii, SansText, SerifText } from '../theme';
import { expoSecureSecretStore } from '../ai';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import type { SqliteDriver } from '../db/driver';
import { describeClubApiError } from './view-model';
import { startClubSprint, submitClubSprint } from '../sync/club-session-service';
import type {
  SprintAnswerInput,
  SprintLeaderboardEntry,
  SprintQuestion,
  SprintSubmissionView,
} from '../sync/club-api-client';
import { SPRINT_BASE_SECONDS, SPRINT_GRACE_SECONDS } from '@glint/core';
import {
  applySprintAnswer,
  buildSprintQuestionOptions,
  computeSprintDisplayRemainingSeconds,
  computeSprintRemainingSeconds,
  countAnsweredQuestions,
  formatSprintCountdown,
  isSprintOptionSelected,
  readMonotonicNowMs,
  resolveSprintExitAction,
  restoreSprintQuizDraft,
  shouldAutoSubmitSprintQuiz,
  shouldShowSprintBadge,
  sprintScoreLabel,
  SPRINT_INELIGIBLE_RESULT_COPY,
  stepSprintIndex,
} from './sprint-view-model';
import type { SprintQuizDraft } from './sprint-view-model';
import {
  clearSprintQuizDraft,
  loadSprintQuizDraft,
  saveSprintQuizDraft,
} from './sprint-progress-store';

/** `SprintQuizOverlay` props。 */
export interface SprintQuizOverlayProps {
  readonly sprintId: string;
  /** 收起答题层（物理返回键 / 关闭圆键）。 */
  readonly onClose: () => void;
  /** 交卷成功 / 查询到已交卷后回调宿主刷新书院页。 */
  readonly onSubmitted?: () => void;
}

/**
 * 宿主命令式句柄（阻断-1 中途离开确认）。
 *
 * `requestClose()` 语义：
 * - `phase === 'quiz'` 且确认层未开 → 打开确认层并返回 `true`（宿主拦截本次返回）；
 * - 确认层已开 → 收起确认层并返回 `true`；
 * - 其余阶段 → 直接调用 `onClose` 并返回 `true`。
 * 恒返回 `true`，宿主的 back-priority 链据此知道返回已被本层消费。
 */
export interface SprintQuizOverlayHandle {
  requestClose: () => boolean;
}

type QuizPhase = 'loading' | 'quiz' | 'submitting' | 'result' | 'error';

interface AnswerDraft {
  readonly selectedOptionIndex?: number;
  readonly selectedBoolean?: boolean;
}

/** 单调时钟（毫秒）：只用于计算本机流逝时长，不采信系统日期时间；不可用返回 null。 */
function monotonicNowMs(): number | null {
  return readMonotonicNowMs();
}

/** 取驱动：优先单例，否则触发一次初始化。 */
async function resolveDriver(): Promise<SqliteDriver | null> {
  const existing = getMobileDatabase();
  if (existing !== null) {
    return existing;
  }
  const init = await initMobileLocalDatabase();
  return init.ok ? init.driver : null;
}

export function SprintQuizOverlayInner({
  sprintId,
  onClose,
  onSubmitted,
  forwardedRef,
}: SprintQuizOverlayProps & {
  readonly forwardedRef?: Ref<SprintQuizOverlayHandle>;
}): ReactElement {
  const insets = useSafeAreaInsets();
  const [phase, setPhase] = useState<QuizPhase>('loading');
  const [errorText, setErrorText] = useState<string>('');
  const [title, setTitle] = useState<string>('周末答题赛');
  const [bookTitle, setBookTitle] = useState<string>('');
  const [questions, setQuestions] = useState<readonly SprintQuestion[]>([]);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<ReadonlyMap<string, AnswerDraft>>(new Map());
  const [remainingSec, setRemainingSec] = useState(0);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [restoredDraft, setRestoredDraft] = useState(false);
  const [submission, setSubmission] = useState<SprintSubmissionView | null>(null);
  const [leaderboard, setLeaderboard] = useState<readonly SprintLeaderboardEntry[]>([]);

  const deadlineRef = useRef<number>(0);
  const serverNowRef = useRef<number>(0);
  const fetchMonotonicRef = useRef<number | null>(null);
  const questionsRef = useRef<readonly SprintQuestion[]>([]);
  const answersRef = useRef<ReadonlyMap<string, AnswerDraft>>(new Map());
  const indexRef = useRef(0);
  const phaseRef = useRef<QuizPhase>('loading');
  const confirmOpenRef = useRef(false);
  const submittedRef = useRef(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const driverRef = useRef<SqliteDriver | null>(null);

  questionsRef.current = questions;
  answersRef.current = answers;
  indexRef.current = index;
  phaseRef.current = phase;
  confirmOpenRef.current = confirmOpen;

  /** 本机单调流逝毫秒；缺少单调时钟时保持 0（不采信系统日期时间，由服务端截止兜底）。 */
  const elapsedMonotonicMs = useCallback((): number => {
    const nowMonotonic = monotonicNowMs();
    const anchor = fetchMonotonicRef.current;
    if (nowMonotonic === null || anchor === null) {
      return 0;
    }
    return Math.max(0, nowMonotonic - anchor);
  }, []);

  /** 交卷：调用 `/submit`，成功进入结果态（幂等，重复调用只交一次）。 */
  const doSubmit = useCallback(async (): Promise<void> => {
    if (submittingRef.current || submittedRef.current) {
      return;
    }
    const driver = driverRef.current;
    if (driver === null) {
      return;
    }
    submittingRef.current = true;
    if (mountedRef.current) {
      setPhase('submitting');
    }
    try {
      const list: SprintAnswerInput[] = [];
      const draft = answersRef.current;
      for (const question of questionsRef.current) {
        const picked = draft.get(question.id);
        if (picked === undefined) {
          continue;
        }
        if (question.type === 'single_choice') {
          if (picked.selectedOptionIndex !== undefined) {
            list.push({ questionId: question.id, selectedOptionIndex: picked.selectedOptionIndex });
          }
        } else if (picked.selectedBoolean !== undefined) {
          list.push({ questionId: question.id, selectedBoolean: picked.selectedBoolean });
        }
      }
      const elapsedBefore = computeSprintRemainingSeconds(
        deadlineRef.current,
        serverNowRef.current,
        elapsedMonotonicMs(),
      );
      const result = await submitClubSprint(
        driver,
        expoSecureSecretStore,
        sprintId,
        {
          answers: list,
          clientElapsedSeconds: Math.max(0, Math.min(330, 330 - elapsedBefore)),
        },
      );
      if (!mountedRef.current) {
        return;
      }
      if (!result.ok) {
        submittingRef.current = false;
        setErrorText(describeClubApiError(result, Date.now()));
        setPhase('error');
        return;
      }
      submittedRef.current = true;
      // 交卷成功：草稿使命结束，清空（写空串），下次进入读到空串当无草稿。
      const submitDriver = driverRef.current;
      if (submitDriver !== null) {
        void clearSprintQuizDraft(submitDriver);
      }
      setSubmission(result.data.submission);
      setLeaderboard(result.data.leaderboard);
      setPhase('result');
      setConfirmOpen(false);
      onSubmitted?.();
    } catch {
      if (mountedRef.current) {
        submittingRef.current = false;
        setErrorText('交卷没有成功，请稍后再试。');
        setPhase('error');
      }
    }
  }, [elapsedMonotonicMs, onSubmitted, sprintId]);

  /** 首次进入：幂等调 `/start` 获取服务端权威计时与脱敏 10 题。 */
  const beginStart = useCallback(async (): Promise<void> => {
    if (mountedRef.current) {
      setPhase('loading');
      setErrorText('');
    }
    const driver = await resolveDriver();
    if (!mountedRef.current) {
      return;
    }
    if (driver === null) {
      setErrorText('本地书房还没准备好，稍后再试一次。');
      setPhase('error');
      return;
    }
    driverRef.current = driver;
    try {
      const result = await startClubSprint(driver, expoSecureSecretStore, sprintId);
      if (!mountedRef.current) {
        return;
      }
      if (!result.ok) {
        setErrorText(describeClubApiError(result, Date.now()));
        setPhase('error');
        return;
      }
      const data = result.data;
      setTitle(data.sprint.title);
      setBookTitle(data.sprint.bookTitle);
      if (data.alreadySubmitted || data.submission !== null) {
        submittedRef.current = true;
        // 已交卷：草稿立即清空（一人一场，再进只读成绩）。
        void clearSprintQuizDraft(driver);
        setSubmission(data.submission ?? null);
        setPhase('result');
        onSubmitted?.();
        return;
      }
      setQuestions(data.questions);
      questionsRef.current = data.questions;
      // 恢复本机草稿：仅当 sprintId 一致且 questionId 在当前题目里才回填
      // answers 与 index；失败 / 不符一律从零开始，绝不打断答题。
      let restoredIndex = 0;
      let restoredAnswers: ReadonlyMap<string, AnswerDraft> = new Map();
      try {
        const draft = restoreSprintQuizDraft(await loadSprintQuizDraft(driver), {
          sprintId,
          questions: data.questions,
        });
        if (draft !== null) {
          restoredIndex = draft.index;
          restoredAnswers = new Map(
            draft.answers.map((entry) => [
              entry.questionId,
              {
                selectedOptionIndex: entry.selectedOptionIndex,
                selectedBoolean: entry.selectedBoolean,
              } as AnswerDraft,
            ]),
          );
          setRestoredDraft(true);
        } else {
          setRestoredDraft(false);
        }
      } catch {
        setRestoredDraft(false);
      }
      setAnswers(restoredAnswers);
      answersRef.current = restoredAnswers;
      setIndex(restoredIndex);
      deadlineRef.current = data.deadlineMs;
      serverNowRef.current = data.serverNowMs;
      fetchMonotonicRef.current = monotonicNowMs();
      setRemainingSec(
        computeSprintDisplayRemainingSeconds(
          data.deadlineMs,
          data.serverNowMs,
          0,
          SPRINT_GRACE_SECONDS,
          SPRINT_BASE_SECONDS,
        ),
      );
      submittedRef.current = false;
      submittingRef.current = false;
      setConfirmOpen(false);
      setPhase('quiz');
    } catch {
      if (mountedRef.current) {
        setErrorText('开启答题赛没有成功，请稍后再试。');
        setPhase('error');
      }
    }
  }, [onSubmitted, sprintId]);

  useEffect(() => {
    mountedRef.current = true;
    void beginStart();
    return () => {
      mountedRef.current = false;
    };
  }, [beginStart]);

  // 倒计时心跳：基于服务端基准 + 本机单调流逝。
  // 展示值扣除 30 秒宽限并钳制到 05:00（computeSprintDisplayRemainingSeconds）。
  // 问题 8：显示走到 00:00 时立即自动交卷——此时仍在服务端截止时间（含 30 秒宽限）
  // 之内，交卷照常计成绩并马上进入成绩页，不再多等整个宽限期。
  useEffect(() => {
    if (phase !== 'quiz') {
      return undefined;
    }
    const tick = (): void => {
      if (!mountedRef.current) {
        return;
      }
      const elapsed = elapsedMonotonicMs();
      setRemainingSec(
        computeSprintDisplayRemainingSeconds(
          deadlineRef.current,
          serverNowRef.current,
          elapsed,
          SPRINT_GRACE_SECONDS,
          SPRINT_BASE_SECONDS,
        ),
      );
      if (shouldAutoSubmitSprintQuiz(deadlineRef.current, serverNowRef.current, elapsed)) {
        void doSubmit();
      }
    };
    tick();
    const timer = setInterval(tick, 250);
    return () => {
      clearInterval(timer);
    };
  }, [doSubmit, elapsedMonotonicMs, phase]);

  const currentQuestion = questions[index] ?? null;
  const answeredCount = countAnsweredQuestions(answers);

  /**
   * 把指定 answers + index 异步落盘（静默失败，绝不打断答题）。
   *
   * 必须由调用方传入「本次操作算好的下一帧」：React 的 `setState` 更新函数
   * 可能延后到渲染阶段才执行，若在这里读 `answersRef.current` / `indexRef.current`
   * 会拿到上一帧，导致最后一题选择或切题位置丢失。
   */
  const persistDraft = useCallback(
    (
      nextAnswers: ReadonlyMap<string, AnswerDraft> = answersRef.current,
      nextIndex: number = indexRef.current,
    ): void => {
      const driver = driverRef.current;
      if (driver === null) {
        return;
      }
      const draft: SprintQuizDraft = {
        sprintId,
        answers: Array.from(nextAnswers.entries()).map(([questionId, picked]) => ({
          questionId,
          selectedOptionIndex: picked.selectedOptionIndex,
          selectedBoolean: picked.selectedBoolean,
        })),
        index: nextIndex,
        updatedAtMs: Date.now(),
      };
      void saveSprintQuizDraft(driver, draft);
    },
    [sprintId],
  );

  /** 选择某个选项（单选 / 判断共用）：同步算好下一帧再落盘。 */
  const handleChoose = useCallback(
    (question: SprintQuestion, option: { readonly selectedOptionIndex?: number; readonly selectedBoolean?: boolean }): void => {
      if (phase !== 'quiz') {
        return;
      }
      const next = applySprintAnswer(answersRef.current, question, option);
      answersRef.current = next;
      setAnswers(next);
      persistDraft(next, indexRef.current);
    },
    [phase, persistDraft],
  );

  /** 下一题 / 最后一题直接交卷。 */
  const handleNext = useCallback((): void => {
    if (index >= questions.length - 1) {
      void doSubmit();
      return;
    }
    const nextIndex = stepSprintIndex(index, 1, questions.length);
    indexRef.current = nextIndex;
    setIndex(nextIndex);
    persistDraft(answersRef.current, nextIndex);
  }, [doSubmit, index, persistDraft, questions.length]);

  const handlePrev = useCallback((): void => {
    const nextIndex = stepSprintIndex(index, -1, questions.length);
    indexRef.current = nextIndex;
    setIndex(nextIndex);
    persistDraft(answersRef.current, nextIndex);
  }, [index, persistDraft]);

  /** 左上返回键：答题中先弹确认，其余阶段直接关闭。 */
  const handleTopBarBack = useCallback((): void => {
    const action = resolveSprintExitAction({
      quizActive: phase === 'quiz',
      confirmOpen: confirmOpenRef.current,
    });
    if (action === 'show_confirm') {
      setConfirmOpen(true);
      return;
    }
    if (action === 'dismiss_confirm') {
      setConfirmOpen(false);
      return;
    }
    onClose();
  }, [confirmOpenRef, onClose, phase]);

  // 宿主命令式句柄：物理返回（back-priority 链）与左上返回键共用同一决策。
  useImperativeHandle(
    forwardedRef,
    () => ({
      requestClose: (): boolean => {
        const action = resolveSprintExitAction({
          quizActive: phaseRef.current === 'quiz',
          confirmOpen: confirmOpenRef.current,
        });
        if (action === 'show_confirm') {
          setConfirmOpen(true);
          return true;
        }
        if (action === 'dismiss_confirm') {
          setConfirmOpen(false);
          return true;
        }
        onClose();
        return true;
      },
    }),
    [onClose, phaseRef],
  );

  const isLast = index >= questions.length - 1;

  const badgeVisible = useMemo(
    () => (phase === 'result' ? shouldShowSprintBadge(submission, 'submitted') : false),
    [phase, submission],
  );

  const myEntry = useMemo(
    () =>
      submission === null
        ? null
        : leaderboard.find((entry) => entry.rank === submission.rank) ?? null,
    [leaderboard, submission],
  );

  const containerStyle = {
    paddingTop: insets.top + 8,
    paddingBottom: Math.max(insets.bottom, 12) + 8,
  };

  return (
    <View collapsable={false} style={[styles.root, containerStyle]}>
      <View style={styles.topBar}>
        <RoundKey
          icon={ArrowLeft}
          accessibilityLabel={phase === 'quiz' ? '收起答题赛（会先确认）' : '收起答题赛'}
          onPress={handleTopBarBack}
        />
        <View style={styles.topBarBody}>
          <SerifText variant="name" numberOfLines={1} style={styles.topBarTitle}>
            {title}
          </SerifText>
          {bookTitle.length > 0 ? (
            <SansText variant="caption" numberOfLines={1} style={styles.topBarSubtitle}>
              {`《${bookTitle}》 · 10 题限时答题`}
            </SansText>
          ) : null}
        </View>
        {phase === 'quiz' ? (
          <View style={styles.timerChip}>
            <Clock size={15} strokeWidth={2} color={colors.onBaize} />
            <SansText style={styles.timerText}>{formatSprintCountdown(remainingSec)}</SansText>
          </View>
        ) : null}
      </View>

      {phase === 'loading' ? (
        <View style={styles.centerBox}>
          <SansText style={styles.centerText}>正在进入答题赛，请稍候…</SansText>
        </View>
      ) : null}

      {phase === 'error' ? (
        <View style={styles.centerBox}>
          <SansText style={styles.errorText}>{errorText}</SansText>
          <View style={styles.centerActions}>
            <KeyCapsule label="重试" onPress={() => { void beginStart(); }} />
            <QuietCapsule label="返回书院" surface="felt" onPress={onClose} />
          </View>
        </View>
      ) : null}

      {phase === 'quiz' && currentQuestion !== null ? (
        <View style={styles.quizBody}>
          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.quizScroll}
          >
            <View style={styles.progressRow}>
              <SansText style={styles.progressText}>
                {`第 ${index + 1} / ${questions.length} 题`}
              </SansText>
              <SansText style={styles.progressText}>{`已答 ${answeredCount} 题`}</SansText>
            </View>
            {restoredDraft ? (
              <SansText style={styles.restoredNote} accessibilityLabel="已恢复上次的作答">
                已恢复上次的作答
              </SansText>
            ) : null}
            <View style={styles.questionCard}>
              <SansText style={styles.questionType}>
                {currentQuestion.type === 'single_choice' ? '单选题' : '判断题'}
              </SansText>
              <SerifText variant="sectionHead" style={styles.questionPrompt}>
                {currentQuestion.prompt}
              </SerifText>
              <Hairline style={styles.questionDivider} />
              <View style={styles.optionList}>
                {buildSprintQuestionOptions(currentQuestion).map((option) => {
                  const selected = isSprintOptionSelected(answers.get(currentQuestion.id), option);
                  return (
                    <Pressable
                      key={option.key}
                      onPress={() => {
                        handleChoose(currentQuestion, option);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`选项 ${option.label}`}
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.optionRow,
                        selected ? styles.optionRowSelected : null,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <View style={[styles.optionDot, selected ? styles.optionDotSelected : null]}>
                        {selected ? <Check size={14} strokeWidth={2.4} color={colors.sheet} /> : null}
                      </View>
                      <SansText style={styles.optionLabel}>{option.label}</SansText>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            <WashWell style={styles.tipWell}>
              <SansText style={styles.tipText}>
                答题赛成绩独立计分，不影响今日日常打卡与刷题积分；超时交卷仅作练习不入榜。
              </SansText>
            </WashWell>
          </ScrollView>
          <View style={styles.actionRow}>
            <QuietCapsule
              label="上一题"
              surface="felt"
              onPress={handlePrev}
              disabled={index === 0}
              style={styles.actionButton}
            />
            <KeyCapsule
              label={isLast ? '交卷看成绩' : '下一题'}
              onPress={handleNext}
              style={styles.actionButton}
            />
          </View>
        </View>
      ) : null}

      {phase === 'submitting' ? (
        <View style={styles.centerBox}>
          <SansText style={styles.centerText}>正在交卷判分…</SansText>
        </View>
      ) : null}

      {phase === 'result' && submission !== null ? (
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.resultScroll}
        >
          {badgeVisible ? (
            <View style={styles.badgeBlock}>
              <ObsidianMilestoneBadge3D
                size={120}
                surface="paper"
                active
                title={
                  submission.rank === 1
                    ? '周末答题赛 · 第一名'
                    : submission.rank === 2
                      ? '周末答题赛 · 第二名'
                      : submission.rank === 3
                        ? '周末答题赛 · 第三名'
                        : '周末答题赛 · 入榜纪念'
                }
                subtitle={`答对 ${submission.correctCount} 题 · 用时 ${submission.effectiveElapsedSec} 秒`}
                titleColor={colors.onBaize}
                subtitleColor={colors.onBaize2}
              />
            </View>
          ) : null}
          <View style={styles.resultCard}>
            <SansText style={styles.resultEyebrow}>本次答题赛成绩</SansText>
            <SerifText variant="factFigure" style={styles.resultScore}>
              {`${sprintScoreLabel(submission.score)} 分`}
            </SerifText>
            <SansText style={styles.resultMeta}>
              {`答对 ${submission.correctCount} / 10 题 · 用时 ${submission.effectiveElapsedSec} 秒`}
            </SansText>
            <SansText style={styles.resultMeta}>
              {submission.eligibleForLeaderboard
                ? submission.rank !== null
                  ? `当前排名第 ${submission.rank} 名 · 名次奖 +${submission.bonusPoints} 分`
                  : '已入榜，等待本周结算名次奖'
                : SPRINT_INELIGIBLE_RESULT_COPY}
            </SansText>
          </View>
          {leaderboard.length > 0 ? (
            <View style={styles.resultCard}>
              <SansText style={styles.resultEyebrow}>本期答题赛小榜单</SansText>
              {leaderboard.slice(0, 5).map((entry) => (
                <View key={entry.memberId} style={styles.resultRow}>
                  <SerifText variant="name" style={styles.resultRank}>
                    {`${entry.rank}`}
                  </SerifText>
                  <SansText style={styles.resultName} numberOfLines={1}>
                    {entry.displayName}
                  </SansText>
                  <SansText style={styles.resultPoints}>
                    {`${entry.score} 分`}
                  </SansText>
                </View>
              ))}
              {myEntry !== null ? null : null}
            </View>
          ) : null}
          <KeyCapsule label="返回书院" onPress={onClose} />
        </ScrollView>
      ) : null}

      {phase === 'result' && submission === null ? (
        <View style={styles.centerBox}>
          <SansText style={styles.centerText}>本期已交卷，成绩已记录。</SansText>
          <KeyCapsule label="返回书院" onPress={onClose} />
        </View>
      ) : null}

      {/* 中途离开确认层（阻断-1）：absoluteFill 遮罩 + 纸卡，颜色只取 theme；
          放在答题层内部，zIndex 只需高于内容。计时绝不暂停。 */}
      {confirmOpen ? (
        <View
          collapsable={false}
          accessibilityViewIsModal
          style={styles.confirmMask}
        >
          <View
            collapsable={false}
            accessibilityRole="alert"
            accessibilityLabel="倒计时不会暂停，确定先离开吗？"
            style={styles.confirmCard}
          >
            <SansText style={styles.confirmEyebrow}>先离开确认</SansText>
            <SerifText variant="sectionHead" style={styles.confirmTitle}>
              倒计时不会暂停，确定先离开吗？
            </SerifText>
            <SansText style={styles.confirmBody}>
              离开后答题继续计时，回来接着答已答的题都还在；时间用完会自动按当前作答交卷。
            </SansText>
            <View style={styles.confirmActions}>
              <KeyCapsule
                label="继续答题"
                accessibilityLabel="继续答题"
                onPress={() => {
                  setConfirmOpen(false);
                }}
                style={styles.confirmButton}
              />
              <QuietCapsule
                label="先离开"
                surface="felt"
                accessibilityLabel="先离开"
                onPress={onClose}
                style={styles.confirmButton}
              />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

/**
 * forwardRef 出口：宿主 `useRef<SprintQuizOverlayHandle>` 接 `requestClose`。
 */
export const SprintQuizOverlay = forwardRef<SprintQuizOverlayHandle, SprintQuizOverlayProps>(
  function SprintQuizOverlayWithRef(props, ref): ReactElement {
    return <SprintQuizOverlayInner {...props} forwardedRef={ref} />;
  },
);
SprintQuizOverlay.displayName = 'SprintQuizOverlay';

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.baize,
    paddingHorizontal: 16,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
  },
  topBarBody: {
    flex: 1,
  },
  topBarTitle: {
    color: colors.onBaize,
  },
  topBarSubtitle: {
    color: colors.onBaize2,
    marginTop: 2,
  },
  timerChip: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
    height: layout.smallCapsuleHeight,
    paddingHorizontal: 12,
    borderRadius: radii.full,
    backgroundColor: colors.baizeChip,
  },
  timerText: {
    fontSize: 14,
    lineHeight: 18,
    fontWeight: '600',
    color: colors.onBaize,
  },
  centerBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    rowGap: 16,
    paddingHorizontal: 12,
  },
  centerText: {
    fontSize: 15,
    lineHeight: 22,
    color: colors.onBaize,
    textAlign: 'center',
  },
  errorText: {
    fontSize: 14,
    lineHeight: 22,
    color: colors.onBaize2,
    textAlign: 'center',
  },
  centerActions: {
    flexDirection: 'row',
    columnGap: 12,
    alignSelf: 'stretch',
  },
  quizBody: {
    flex: 1,
    marginTop: 14,
  },
  quizScroll: {
    paddingBottom: 16,
  },
  progressRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  restoredNote: {
    fontSize: 12,
    lineHeight: 16,
    color: colors.onBaize3,
    marginBottom: 8,
  },
  confirmMask: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 10,
    backgroundColor: colors.baizeDeep,
    opacity: 0.92,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  confirmCard: {
    width: '100%',
    backgroundColor: colors.sheet,
    borderRadius: radii.card,
    paddingHorizontal: 20,
    paddingVertical: 20,
    rowGap: 10,
  },
  confirmEyebrow: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '600',
    color: colors.ink3,
    letterSpacing: 0.6,
  },
  confirmTitle: {
    color: colors.ink,
  },
  confirmBody: {
    fontSize: 13.5,
    lineHeight: 20,
    color: colors.ink2,
  },
  confirmActions: {
    flexDirection: 'row',
    columnGap: 12,
    marginTop: 6,
  },
  confirmButton: {
    flex: 1,
  },
  progressText: {
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: '600',
    color: colors.onBaize2,
  },
  questionCard: {
    backgroundColor: colors.sheet,
    borderRadius: radii.card,
    paddingHorizontal: 20,
    paddingVertical: 20,
  },
  questionType: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '600',
    color: colors.ink3,
    letterSpacing: 0.6,
  },
  questionPrompt: {
    marginTop: 10,
    color: colors.ink,
  },
  questionDivider: {
    marginVertical: 16,
  },
  optionList: {
    rowGap: 10,
  },
  optionRow: {
    minHeight: layout.minTouchTarget,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: radii.well,
    backgroundColor: colors.wash,
  },
  optionRowSelected: {
    backgroundColor: colors.correctOptionTint,
  },
  optionDot: {
    width: 22,
    height: 22,
    borderRadius: radii.full,
    borderWidth: 1.5,
    borderColor: colors.ink3,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionDotSelected: {
    backgroundColor: colors.done,
    borderColor: colors.done,
  },
  optionLabel: {
    flex: 1,
    fontSize: 15,
    lineHeight: 22,
    color: colors.ink,
  },
  tipWell: {
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  tipText: {
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.ink2,
  },
  actionRow: {
    flexDirection: 'row',
    columnGap: 12,
    paddingTop: 10,
  },
  actionButton: {
    flex: 1,
  },
  resultScroll: {
    paddingTop: 14,
    paddingBottom: 16,
    rowGap: 14,
  },
  badgeBlock: {
    alignItems: 'center',
    paddingVertical: 4,
  },
  resultCard: {
    backgroundColor: colors.sheet,
    borderRadius: radii.card,
    paddingHorizontal: 20,
    paddingVertical: 18,
    rowGap: 6,
  },
  resultEyebrow: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '600',
    color: colors.ink3,
    letterSpacing: 0.6,
  },
  resultScore: {
    color: colors.ink,
  },
  resultMeta: {
    fontSize: 13.5,
    lineHeight: 20,
    color: colors.ink2,
  },
  resultRow: {
    minHeight: 40,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
  },
  resultRank: {
    width: 24,
    color: colors.ink,
  },
  resultName: {
    flex: 1,
    fontSize: 14,
    lineHeight: 20,
    color: colors.ink,
  },
  resultPoints: {
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: '600',
    color: colors.ink2,
  },
  pressed: {
    opacity: 0.75,
  },
});
