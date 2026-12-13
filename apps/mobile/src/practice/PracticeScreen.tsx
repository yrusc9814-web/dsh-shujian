/**
 * 训练场主视图（VAN-244）。
 *
 * 两块真实能力：
 * 1. 知识卡扇形抽卡：真实 SQLite 卡组喂给 `ArcCardDeckFanPicker` 双模卡面；
 *    翻到背面静默推进 `viewed`，点「标记已领悟」推进 `understood`；
 *    卡面自带「练关联题」与「查看原书依据」两个闭环入口。
 * 2. 5 题实战微练：`single_choice` / `true_false` 点选即本地判分并原子落库；
 *    正误反馈严格遵循 DESIGN.md PO-3（墨绿勾环 + 极浅淡底 / 锈橙描边 + X），
 *    作答后展开解析与原书引文，末题答完展示本轮小结。
 *
 * 视觉红线：零阴影 / 零渐变 / 零模糊；圆角 `overflow: 'hidden'` 容器的
 * `borderWidth` 全程恒定（只切换 `borderColor`）；衬线文本只用 `<SerifText>`
 * 且不传字重。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { ArrowLeft, BookOpen, X } from 'lucide-react-native';
import { getEmptyStateCopy } from '@glint/core';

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
  WashWell,
  showPillToast,
} from '../components';
import type { ArcCardDeckFanPickerHandle } from '../components';
import { colors, radii, SansText, SerifText } from '../theme';
import type { PracticeController } from './use-practice';
import type {
  PracticeCardItem,
  PracticeMode,
  PracticeQuestionItem,
  PracticeSessionSnapshot,
  PracticeSessionSummary,
} from './types';
import { summarizePracticeSession } from '../db/practice-store';
import { practiceAnswerKey } from './types';
import {
  quizEyebrowLabel,
  quizPrimaryLabel,
  resolveDeckActions,
  resolveOptionVisual,
  resolveQuizPrimaryAction,
  summaryDetail,
  summaryHeadline,
  toKnowledgeDeckCard,
} from './view-model';

/** 「查看原书依据」落点（结构与阅读器 `PracticeEvidenceTarget` 一致）。 */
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
}

/** 知识卡状态中文（动作区回执与无障碍文案共用）。 */
export const PRACTICE_CARD_STATUS_LABEL: Readonly<Record<PracticeCardItem['status'], string>> = {
  unseen: '未读',
  viewed: '已翻看',
  understood: '已领悟',
};

/**
 * 训练场主视图。
 *
 * 组件自身只管纯 UI 状态（模式、翻面、小结可见性、编程式定位）；
 * 所有落库与恢复都交给 `usePractice`，绝不在这里写 SQL。
 */
export function PracticeScreen({
  controller,
  onBack,
  onOpenLibrary,
  onOpenEvidence,
  request,
}: PracticeScreenProps): React.JSX.Element {
  const [mode, setMode] = useState<PracticeMode>('deck');
  const [flipped, setFlipped] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [summaryVisible, setSummaryVisible] = useState(false);
  // 问答模式正在组卷：避免「切过去的一瞬」闪出空状态。
  const [quizPending, setQuizPending] = useState(false);
  const deckRef = useRef<ArcCardDeckFanPickerHandle>(null);
  const lastRequestTokenRef = useRef<number | null>(null);
  const wantQuizRef = useRef(false);

  const {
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
  } = controller;

  // 作用域切换：卡组重挂载、翻面与居中卡复位。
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

  const scopeTitle = useMemo(() => {
    if (scopeBookId === null) {
      return null;
    }
    return scopeBooks.find((book) => book.bookId === scopeBookId)?.title ?? null;
  }, [scopeBookId, scopeBooks]);

  /** 切到问答模式时按作用域起一轮（恢复优先）。 */
  const bootQuiz = useCallback(
    (bookId: string | null, forceNew: boolean): void => {
      setQuizPending(true);
      void ensureSession({ bookId, forceNew }).finally(() => {
        setQuizPending(false);
      });
    },
    [ensureSession],
  );

  /** 切换作用域：问答模式下立即按新作用域重开一轮，卡组模式下只需复位卡面。 */
  const handleSelectScope = useCallback(
    (bookId: string | null) => {
      setScopeBookId(bookId);
      if (mode === 'quiz') {
        setSummaryVisible(false);
        bootQuiz(bookId, false);
      }
    },
    [bootQuiz, mode, setScopeBookId],
  );

  const handleSelectDeck = useCallback(() => {
    setMode('deck');
    setSummaryVisible(false);
  }, []);

  const handleSelectQuiz = useCallback(() => {
    setMode('quiz');
    setSummaryVisible(false);
    if (session === null || session.snapshot.completed) {
      bootQuiz(scopeBookId, false);
    }
  }, [bootQuiz, scopeBookId, session]);

  // 未完成会话仍在第 N 题时，问答模式的「做完这一轮」不应被重置：
  // 用户切回知识卡再切回来，仍停在原题（会话由 SQLite 恢复兜底）。

  // 单书详情页「直接刷题」：切到该书 + 问答模式，并立即组卷 / 恢复。
  useEffect(() => {
    if (request === null || request.token === lastRequestTokenRef.current) {
      return;
    }
    lastRequestTokenRef.current = request.token;
    wantQuizRef.current = true;
    setScopeBookId(request.bookId);
    setMode('quiz');
    setSummaryVisible(false);
    bootQuiz(request.bookId, false);
  }, [bootQuiz, request, setScopeBookId]);

  // 从知识卡「练关联题」进入的问答也走同一套启动路径。
  useEffect(() => {
    if (wantQuizRef.current && mode === 'quiz' && session === null) {
      wantQuizRef.current = false;
      bootQuiz(scopeBookId, false);
    }
  }, [bootQuiz, mode, scopeBookId, session]);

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
    setScopeBookId(activeCard.bookId);
    setMode('quiz');
    setSummaryVisible(false);
    setQuizPending(true);
    void ensureSession({
      bookId: activeCard.bookId,
      seedQuestions: activeCard.relatedQuestions,
      forceNew: true,
    }).finally(() => {
      setQuizPending(false);
    });
  }, [activeCard, ensureSession, setScopeBookId]);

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
      void goNext();
      return;
    }
    if (action === 'finish') {
      void completeSession();
      setSummaryVisible(true);
      return;
    }
    // 「再来一组 5 题」：明确 forceNew，避免恢复刚完成的旧会话。
    void ensureSession({ bookId: scopeBookId, forceNew: true });
    setSummaryVisible(false);
  }, [action, completeSession, ensureSession, goNext, scopeBookId]);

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

  const isDeck = mode === 'deck';
  const scopeChips = (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={styles.chipRowContent}
      style={styles.chipRow}
    >
      <Chip
        label="全部藏书"
        surface="felt"
        selected={scopeBookId === null}
        onPress={() => {
          handleSelectScope(null);
        }}
      />
      {scopeBooks.map((book) => (
        <Chip
          key={book.bookId}
          label={book.title}
          surface="felt"
          selected={scopeBookId === book.bookId}
          onPress={() => {
            handleSelectScope(book.bookId);
          }}
        />
      ))}
    </ScrollView>
  );

  const headerLabel = isDeck
    ? '训练 · 知识卡组'
    : showSummary
      ? '训练 · 本轮小结'
      : `训练 · 第 ${Math.min(currentIndex + 1, Math.max(1, questions.length))} 题`;

  /**
   * 空状态文案：
   * - 单书作用域且确实一卡一题都没有 → `@glint/core` 的「这本书还没绑题包」；
   * - 全部藏书（或只是当前模式没内容）→ 页面内更贴合场景的温和文案。
   */
  const scopedBookEmpty =
    scopeBookId !== null &&
    cards.length === 0 &&
    session === null &&
    !quizPending;
  const emptyState = scopedBookEmpty ? getEmptyStateCopy('book_question_pack.empty') : null;
  const showEmpty =
    (isDeck && cards.length === 0) ||
    (!isDeck && session === null && !busy && !quizPending);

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
  ) : showSummary ? null : currentQuestion === undefined ? null : (
    <View style={styles.bottomPanel}>
      {answered && currentQuestion.evidence !== null ? (
        <EvidenceCapsule
          onPress={handleOpenQuestionEvidence}
          hint={`《${currentQuestion.bookTitle}》第 ${currentQuestion.evidence.chapterIndex + 1} 章 · 只读查阅`}
        />
      ) : null}
      <KeyCapsule
        label={quizPrimaryLabel(action)}
        disabled={action === 'disabled'}
        onPress={handleQuizPrimary}
      />
    </View>
  );

  return (
    <TableScreen
      bottomGap={0}
      statusBarStyle={null}
      bar={
        <FeltBar
          left={
            <RoundKey
              icon={ArrowLeft}
              surface="felt"
              accessibilityLabel="回到今日"
              onPress={onBack}
            />
          }
          label={headerLabel}
        />
      }
      bottomPanel={bottomPanel === null ? undefined : bottomPanel}
    >
      <View style={styles.modeRow}>
        <Chip label="知识卡组" surface="felt" selected={isDeck} onPress={handleSelectDeck} />
        <Chip label="随堂问答" surface="felt" selected={!isDeck} onPress={handleSelectQuiz} />
      </View>
      {scopeChips}

      {status === 'loading' ? (
        <View style={styles.noticeBlock}>
          <SansText variant="meta" style={styles.noticeText}>
            正在整理知识卡与题目…
          </SansText>
        </View>
      ) : status === 'error' ? (
        <View style={styles.noticeBlock}>
          <SansText variant="meta" style={styles.noticeText}>
            {errorMessage ?? '训练场加载失败，稍后再试一次。'}
          </SansText>
        </View>
      ) : showEmpty ? (
        <View style={styles.emptyWrap}>
          <FreeCard>
            <SansText variant="eyebrow" style={styles.cardEyebrow}>
              {isDeck ? 'KNOWLEDGE DECK' : 'QUICK PRACTICE'}
            </SansText>
            <SerifText variant="sectionHead" style={styles.emptyTitle}>
              {emptyState?.title ??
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
              {emptyState?.message ??
                (scopeBookId !== null
                  ? '这本书的书包暂时没有带这类内容。换一本书，或回到全部藏书看看。'
                  : '书房的这些书包暂时没有带知识卡或客观 / 判断题。导入题包后，这里就热闹了。')}
            </SansText>
            <View style={styles.emptyActions}>
              {scopeBookId === null ? null : (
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
                onPress={onOpenLibrary}
              />
              <QuietCapsule
                size="small"
                label="回到今日"
                accessibilityLabel="回到今日页"
                onPress={onBack}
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
            <SansText variant="eyebrow" style={styles.cardEyebrow}>
              PRACTICE COMPLETE
            </SansText>
            <SerifText variant="name" style={styles.summaryTitle}>
              {summaryHeadline(summary)}
            </SerifText>
            <Hairline style={styles.cardDivider} />
            <SansText variant="body" style={styles.summaryDetail}>
              {summaryDetail(summary)}
            </SansText>
            <View style={styles.summaryPrimary}>
              <KeyCapsule
                label={quizPrimaryLabel('summary')}
                accessibilityLabel="再来一组 5 题"
                onPress={handleQuizPrimary}
              />
            </View>
            <View style={styles.summarySecondary}>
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
            正在组本轮微练…
          </SansText>
        </View>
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
            {answer.isCorrect ? '答对了。看清这道题的依据，再走下一题。' : '再想想：锈橙只描边这一项，正确项已用墨绿勾环标出。'}
          </SansText>
          <WashWell style={styles.explainWell}>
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
          </WashWell>
        </View>
      ) : null}
    </FreeCard>
  );
}

/** 「查看原书依据」紧凑胶囊：实心墨色 + 白字，48dp 热区。 */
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
        <BookOpen size={15} strokeWidth={1.9} color={colors.onBaize} />
        <SansText style={styles.evidenceKeyLabel}>查看原书依据</SansText>
      </Pressable>
      <SansText variant="meta" numberOfLines={1} style={styles.evidenceHint}>
        {hint}
      </SansText>
    </View>
  );
}

const styles = StyleSheet.create({
  modeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    paddingHorizontal: 16,
    marginBottom: 6,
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
    paddingTop: 2,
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
  explainWell: {
    marginTop: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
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
  summarySecondary: {
    marginTop: 12,
    flexDirection: 'row',
  },
  summaryPrimary: {
    marginTop: 16,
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
    backgroundColor: colors.ink,
  },
  evidenceKeyPressed: {
    opacity: 0.76,
  },
  evidenceKeyLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
    color: colors.onBaize,
  },
  evidenceHint: {
    flex: 1,
    color: colors.ink3,
  },
});
