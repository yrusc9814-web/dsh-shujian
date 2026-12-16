/**
 * 周末限时 10 题冲榜赛全屏答题层（T-M4-B5a / VAN-255）。
 *
 * - 挂载于 `app/index.tsx` 显式 zIndex 46 层，`collapsable={false}`；
 * - 进入即幂等调 `/sprints/:id/start`，续答剩余服务端倒计时（绝不重置计时）；
 * - 倒计时严格以服务端返回的 `(serverNowMs, startedAtMs, deadlineMs)` 差值
 *   结合本机单调流逝时长（`performance.now()`）计算，篡改本机系统日期时间无效；
 * - 10 道冻结客观题，逐题作答、可前后切换；倒计时归零自动交卷；
 * - 交卷后展示成绩、名次与 3D 曜石纪念徽章（入榜且前三名 / 完赛纪念）。
 *
 * 工艺红线：零模糊、零渐变、零阴影 / elevation；`<SerifText>` 零 fontWeight；
 * 颜色只取 `../theme`；答题区背景 `colors.baize`，中央白纸卡片。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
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
import {
  buildSprintQuestionOptions,
  computeSprintRemainingSeconds,
  countAnsweredQuestions,
  formatSprintCountdown,
  isSprintOptionSelected,
  readMonotonicNowMs,
  shouldShowSprintBadge,
  sprintScoreLabel,
} from './sprint-view-model';

/** `SprintQuizOverlay` props。 */
export interface SprintQuizOverlayProps {
  readonly sprintId: string;
  /** 收起答题层（物理返回键 / 关闭圆键）。 */
  readonly onClose: () => void;
  /** 交卷成功 / 查询到已交卷后回调宿主刷新书院页。 */
  readonly onSubmitted?: () => void;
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

export function SprintQuizOverlay({
  sprintId,
  onClose,
  onSubmitted,
}: SprintQuizOverlayProps): ReactElement {
  const insets = useSafeAreaInsets();
  const [phase, setPhase] = useState<QuizPhase>('loading');
  const [errorText, setErrorText] = useState<string>('');
  const [title, setTitle] = useState<string>('周末限时冲榜赛');
  const [bookTitle, setBookTitle] = useState<string>('');
  const [questions, setQuestions] = useState<readonly SprintQuestion[]>([]);
  const [index, setIndex] = useState(0);
  const [answers, setAnswers] = useState<ReadonlyMap<string, AnswerDraft>>(new Map());
  const [remainingSec, setRemainingSec] = useState(0);
  const [submission, setSubmission] = useState<SprintSubmissionView | null>(null);
  const [leaderboard, setLeaderboard] = useState<readonly SprintLeaderboardEntry[]>([]);

  const deadlineRef = useRef<number>(0);
  const serverNowRef = useRef<number>(0);
  const fetchMonotonicRef = useRef<number | null>(null);
  const questionsRef = useRef<readonly SprintQuestion[]>([]);
  const answersRef = useRef<ReadonlyMap<string, AnswerDraft>>(new Map());
  const submittedRef = useRef(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const driverRef = useRef<SqliteDriver | null>(null);

  questionsRef.current = questions;
  answersRef.current = answers;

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
      setSubmission(result.data.submission);
      setLeaderboard(result.data.leaderboard);
      setPhase('result');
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
        setSubmission(data.submission ?? null);
        setPhase('result');
        onSubmitted?.();
        return;
      }
      setQuestions(data.questions);
      questionsRef.current = data.questions;
      setAnswers(new Map());
      answersRef.current = new Map();
      setIndex(0);
      deadlineRef.current = data.deadlineMs;
      serverNowRef.current = data.serverNowMs;
      fetchMonotonicRef.current = monotonicNowMs();
      setRemainingSec(
        computeSprintRemainingSeconds(data.deadlineMs, data.serverNowMs, 0),
      );
      submittedRef.current = false;
      submittingRef.current = false;
      setPhase('quiz');
    } catch {
      if (mountedRef.current) {
        setErrorText('开启冲榜赛没有成功，请稍后再试。');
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

  // 倒计时心跳：基于服务端基准 + 本机单调流逝；归零自动交卷。
  useEffect(() => {
    if (phase !== 'quiz') {
      return undefined;
    }
    const tick = (): void => {
      if (!mountedRef.current) {
        return;
      }
      const next = computeSprintRemainingSeconds(
        deadlineRef.current,
        serverNowRef.current,
        elapsedMonotonicMs(),
      );
      setRemainingSec(next);
      if (next <= 0) {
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

  /** 选择某个选项（单选 / 判断共用）。 */
  const handleChoose = useCallback(
    (question: SprintQuestion, option: { readonly selectedOptionIndex?: number; readonly selectedBoolean?: boolean }): void => {
      if (phase !== 'quiz') {
        return;
      }
      setAnswers((previous) => {
        const next = new Map(previous);
        if (question.type === 'single_choice') {
          next.set(question.id, { selectedOptionIndex: option.selectedOptionIndex });
        } else {
          next.set(question.id, { selectedBoolean: option.selectedBoolean });
        }
        answersRef.current = next;
        return next;
      });
    },
    [phase],
  );

  /** 下一题 / 最后一题直接交卷。 */
  const handleNext = useCallback((): void => {
    if (index >= questions.length - 1) {
      void doSubmit();
      return;
    }
    setIndex((previous) => Math.min(questions.length - 1, previous + 1));
  }, [doSubmit, index, questions.length]);

  const handlePrev = useCallback((): void => {
    setIndex((previous) => Math.max(0, previous - 1));
  }, []);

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
        <RoundKey icon={ArrowLeft} accessibilityLabel="收起冲榜赛" onPress={onClose} />
        <View style={styles.topBarBody}>
          <SerifText variant="name" numberOfLines={1} style={styles.topBarTitle}>
            {title}
          </SerifText>
          {bookTitle.length > 0 ? (
            <SansText variant="caption" numberOfLines={1} style={styles.topBarSubtitle}>
              {`《${bookTitle}》 · 10 题限时冲榜`}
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
          <SansText style={styles.centerText}>正在进入冲榜赛，请稍候…</SansText>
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
                冲榜成绩独立计分，不影响今日日常打卡与刷题积分；超时交卷仅作练习不入榜。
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
                    ? '周末冲榜 · 第一名'
                    : submission.rank === 2
                      ? '周末冲榜 · 第二名'
                      : submission.rank === 3
                        ? '周末冲榜 · 第三名'
                        : '周末冲榜 · 入榜纪念'
                }
                subtitle={`答对 ${submission.correctCount} 题 · 用时 ${submission.effectiveElapsedSec} 秒`}
              />
            </View>
          ) : null}
          <View style={styles.resultCard}>
            <SansText style={styles.resultEyebrow}>本次冲榜成绩</SansText>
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
                : '超过截止时间，本次仅作练习不入榜'}
            </SansText>
          </View>
          {leaderboard.length > 0 ? (
            <View style={styles.resultCard}>
              <SansText style={styles.resultEyebrow}>本期冲榜小榜单</SansText>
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
    </View>
  );
}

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
