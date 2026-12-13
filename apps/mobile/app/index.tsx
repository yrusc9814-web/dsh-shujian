/**
 * Baize Folio 5-Tab 设计系统展台（VAN-235）。
 *
 * 五个真实中文夹具页，全部由原语拼装：
 * - 今日：SplitScreen（台呢标题 + 三列数字 + 白纸书架与待办）；
 * - 书房：SheetLedScreen（SheetBar + 4 列书架 + 单书详情双操作）；
 * - 训练：TableScreen（FeltBar + 知识卡正误反馈 + 唯一底部实心键）；
 * - 书院：SplitScreen 与 FullBaizeScreen 可切，含展台开关与 M0-4 探针收纳。
 *
 * 本页同时保留 M0-4 冷启动 / SQLite 自检读数与三个专项探针入口；
 * 绝不改动探针页本身。整页只从 theme 与 components 两个公开入口取件。
 */
import { Link } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  BackHandler,
  InteractionManager,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  Activity,
  ArrowLeft,
  Bell,
  BookOpen,
  Clock,
  Compass,
  Feather,
  HandHeart,
  NotebookPen,
  Sparkles,
  Users,
  X,
} from 'lucide-react-native';
import type { PosterHue } from '@glint/core';
import Animated, {
  runOnJS,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { lockBootTiming, type BootTiming } from '../src/probe/boot-timing';
import { runSqliteWalProbe, type SqliteProbeResult } from '../src/probe/sqlite';
import { round1 } from '../src/probe/stats';
import { pickImportFile } from '../src/library/file-picker';
import { useLibrary } from '../src/library/use-library';
import { BookReaderOverlay } from '../src/reader/BookReaderOverlay';
import type { BookReaderOverlayHandle } from '../src/reader/BookReaderOverlay';
import { useReader } from '../src/reader/use-reader';
import { resolveReaderMode } from '../src/reader/reader-state';
import {
  PRACTICE_BOOK_ID,
  PRACTICE_BOOK_TITLE,
  PRACTICE_EVIDENCE_TARGETS,
  type PracticeEvidenceTarget,
} from '../src/reader/practice-evidence';
import { useBackPriority } from '../src/navigation/back-priority';
import {
  toBookDetailItem,
  toShelfMorphBook,
  toVinylShelfBook,
  withBookDetail,
} from '../src/library/view-model';
import { getErrorCopy } from '@glint/core';
import type { LibraryBookSummary } from '../src/db/library-store';
import {
  BaizeTabBar,
  BookDetailContent,
  CheckRing,
  Chip,
  DateTile,
  DynamicPillToast,
  FeltBar,
  FeltTitleBlock,
  FigureTrio,
  FreeCard,
  FullBaizeScreen,
  GridToListLayoutMorph,
  GlyphTile,
  Hairline,
  ImportProgressCard,
  InsetCover,
  KeyCapsule,
  MultiDetentSpringSheet,
  Portrait,
  ReducedMotionOverrideProvider,
  RoundKey,
  SectionHead,
  SharedElementCardExpand,
  SheetBar,
  SheetLedScreen,
  ShelfItem,
  SplitScreen,
  StateRow,
  TableScreen,
  TextLink,
  WashWell,
  CalendarWeekMonthMorph,
  ArcCardDeckFanPicker,
  Vinyl3dPerspectiveShelf,
  AnimatedLeaderboardScoreText,
  HeartParticleSprayBurst,
  MotionBlurRollingCounter,
  ObsidianMilestoneBadge3D,
  preloadSkiaSerifTypeface,
  showPillToast,
} from '../src/components';
import type {
  ArcCardDeckFanPickerHandle,
  BaizeTabSlotKey,
  BookDetailItem,
  MultiDetentSpringSheetHandle,
  SheetImportJob,
  SheetImportKind,
  VinylShelfBook,
} from '../src/components';
import {
  colors,
  radii,
  readerPaperThemes,
  resolveResponsiveTypography,
  resolveShelfLayout,
  SansText,
  SerifText,
} from '../src/theme';
import type { ReaderPaperKey } from '../src/theme';

/** FolioSheet 的 feed 内边距：书架负边距由它反推屏幕级边距。 */
const SHEET_FEED_PADDING = 20;

/** 模拟经典三键导航时的底部安全区高度（dp）。 */
const THREE_KEY_NAV_INSET = 48;

/** 今日待办夹具：done 决定勾环初始状态。 */
interface TodoFixture {
  readonly id: string;
  readonly title: string;
  readonly meta: string;
  readonly done: boolean;
}

const TODOS: readonly TodoFixture[] = [
  { id: 'todo-1', title: '读《边城》第三章', meta: '今日 · 二十页', done: true },
  { id: 'todo-2', title: '记下三句喜欢的句子', meta: '今日 · 随手记', done: false },
  { id: 'todo-3', title: '给书友回一条短评', meta: '今晚 · 书院', done: true },
];

/** 亲友夹具：名字首字即头像上的衬线字。 */
const FRIENDS: readonly { readonly name: string; readonly meta: string; readonly hue: PosterHue }[] = [
  { name: '王岚', meta: '本周 3 条', hue: 'orange' },
  { name: '李满', meta: '本周 5 条', hue: 'cobalt' },
  { name: '陈禾', meta: '本周 2 条', hue: 'plum' },
  { name: '周宁', meta: '本周 1 条', hue: 'leaf' },
];

/** 本周共读积分榜的一行：首行为「我」，其余为亲友。 */
interface LeaderboardRow {
  readonly name: string;
  readonly meta: string;
  readonly score: number;
  readonly hue: PosterHue;
}

/** 六位亲友的积分榜夹具：分值可现场加分，首位的「我」单独用滚轮总分。 */
const LEADERBOARD_ROWS: readonly LeaderboardRow[] = [
  { name: '我', meta: '本周共读 4 次', score: 128, hue: 'yellow' },
  { name: '李满', meta: '本周共读 5 次', score: 121, hue: 'cobalt' },
  { name: '王岚', meta: '本周共读 3 次', score: 116, hue: 'orange' },
  { name: '陈禾', meta: '本周共读 3 次', score: 108, hue: 'plum' },
  { name: '周宁', meta: '本周共读 2 次', score: 97, hue: 'leaf' },
  { name: '许知', meta: '本周共读 2 次', score: 91, hue: 'rose' },
  { name: '沈岸', meta: '本周共读 1 次', score: 84, hue: 'mint' },
];

/** 训练题库：answer 为正确项下标。 */
interface QuestionFixture {
  readonly prompt: string;
  readonly hint: string;
  readonly options: readonly string[];
  readonly answer: number;
}

const QUESTIONS: readonly QuestionFixture[] = [
  {
    prompt: '翻开一本新书，预读阶段最该先做什么？',
    hint: '想想三分钟能完成什么，又要留下什么。',
    options: ['从第一页开始逐字读', '先用三分钟预读并写下三个问题', '先背下全书目录'],
    answer: 1,
  },
  {
    prompt: '一张卡片应该同时承担几个想法？',
    hint: '卡片越小，日后组合的可能性越大。',
    options: ['一个', '三个', '越多越好'],
    answer: 0,
  },
];

/** 探针入口：保留 M0-4 的三个专项页。 */
interface ProbeEntry {
  readonly href: '/reader-probe' | '/safe-area-probe' | '/sheet-probe';
  readonly title: string;
  readonly caption: string;
  readonly eyebrow: string;
}

const PROBE_ENTRIES: readonly ProbeEntry[] = [
  {
    href: '/reader-probe',
    title: '阅读负载与墨滴',
    caption: '2 万字中文 · 思源宋体 · Skia 快照连测',
    eyebrow: 'READER',
  },
  {
    href: '/safe-area-probe',
    title: '全面屏安全区',
    caption: 'targetSdk 36 · edge-to-edge 四向 insets',
    eyebrow: 'SAFE AREA',
  },
  {
    href: '/sheet-probe',
    title: '多档抽屉',
    caption: 'BottomSheet v5 · 键盘避让 · 返回键',
    eyebrow: 'BOTTOM SHEET',
  },
];

/** 4 列书架：按窗口宽解析列宽，用负边距把屏幕级边距对齐到 sheet 内。 */
function ShelfGrid({
  books,
  onSelect,
}: {
  readonly books: readonly BookDetailItem[];
  readonly onSelect: (book: BookDetailItem) => void;
}): React.JSX.Element {
  const { width } = useWindowDimensions();
  const shelf = resolveShelfLayout(width);
  const rows = useMemo(() => {
    const chunks: BookDetailItem[][] = [];
    for (let index = 0; index < books.length; index += shelf.columns) {
      chunks.push(books.slice(index, index + shelf.columns));
    }
    return chunks;
  }, [books, shelf.columns]);

  return (
    <View style={{ marginHorizontal: shelf.edgeInset - SHEET_FEED_PADDING }}>
      {rows.map((row, rowIndex) => (
        <View
          key={`shelf-row-${rowIndex}`}
          style={{
            flexDirection: 'row',
            columnGap: shelf.columnGap,
            marginBottom: rowIndex === rows.length - 1 ? 0 : 18,
          }}
        >
          {row.map((book) => (
            <ShelfItem
              key={book.bookId}
              bookId={book.bookId}
              title={book.title}
              coverWidth={shelf.coverWidth}
              progress={book.progress}
              caption={book.caption}
              hue={book.hue}
              motif={book.motif}
              onPress={() => {
                onSelect(book);
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

/** 今日书见灵感卡夹具：常态紧凑卡，展开后是完整金句与原文感悟。 */
const DAILY_INSIGHT = {
  quote: '我生怕自己并非明珠，故不敢刻苦琢磨。',
  bookTitle: '山月记',
  bookId: 'shan-yue-ji',
  insightBody:
    '读到这一句时，正逢夜里收灯。写书的人怕自己不是明珠，于是连打磨也不敢——这份迟疑，我竟也熟悉。',
} as const;

/** 亲友头像行：44dp 圆形海报色头像 + 衬线名字 + 无衬线副行。 */
function FriendRow(): React.JSX.Element {
  return (
    <View style={styles.friendRow}>
      {FRIENDS.map((friend) => (
        <View key={friend.name} style={styles.friendCell}>
          <Portrait name={friend.name} hue={friend.hue} />
          <SerifText variant="shelfTitle" numberOfLines={1} style={styles.friendName}>
            {friend.name}
          </SerifText>
          <SansText variant="caption" numberOfLines={1} style={styles.friendMeta}>
            {friend.meta}
          </SansText>
        </View>
      ))}
    </View>
  );
}

/** 今日页：台呢标题 + 三列数字 + 每日书见卡 + 白纸书架与可勾选待办。 */
function TodayTab({
  books,
  onOpenBook,
}: {
  readonly books: readonly BookDetailItem[];
  readonly onOpenBook: (book: BookDetailItem) => void;
}): React.JSX.Element {
  const [doneIds, setDoneIds] = useState<readonly string[]>(() =>
    TODOS.filter((todo) => todo.done).map((todo) => todo.id),
  );

  const toggleTodo = useCallback((id: string) => {
    setDoneIds((previous) =>
      previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id],
    );
  }, []);

  /** 勾选待办：联动顶部灵动胶囊提示。 */
  const handleToggleTodo = useCallback(
    (todo: TodoFixture) => {
      const wasDone = doneIds.includes(todo.id);
      toggleTodo(todo.id);
      showPillToast({
        message: wasDone ? `已取消：${todo.title}` : `待办已完成：${todo.title}`,
        kind: 'checkin',
        points: wasDone ? undefined : '+1',
      });
    },
    [doneIds, toggleTodo],
  );

  /** 收藏金句：灵动胶囊确认，卡片自行收起。 */
  const handleFavoriteInsight = useCallback((quote: string) => {
    showPillToast({
      message: `已收藏这句灵感：${quote}`,
      kind: 'score',
      points: '+5',
    });
  }, []);

  // 每日书见的红心收藏：与灵感卡的收藏回执共用同一条灵动胶囊。
  const [insightLiked, setInsightLiked] = useState(false);

  /** 红心收藏切换：激活时弹出胶囊并迸发 600ms 橙黄粒子，取消时只回调胶囊。 */
  const handleToggleInsightLike = useCallback(
    (nextActive: boolean) => {
      setInsightLiked(nextActive);
      showPillToast({
        message: nextActive
          ? `已把「${DAILY_INSIGHT.quote}」收进喜欢的句子`
          : '已从喜欢的句子里移出这一句',
        kind: 'score',
        points: nextActive ? '+5' : undefined,
      });
    },
    [],
  );

  return (
    <SplitScreen
      bottomGap={0}
      contentPadding="feed"
      statusBarStyle={null}
      title={
        <FeltTitleBlock
          title="今日"
          subtitle="十二月十一日 · 周五 · 第二册在读"
          trailing={<Chip label="本周" surface="felt" selected />}
        />
      }
      figures={
        <FigureTrio
          items={[
            { value: '12', unit: '天', label: '连续打卡' },
            { value: '86', unit: '页', label: '今日阅读' },
            { value: '4', unit: '册', label: '本月读完' },
          ]}
        />
      }
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollBody}>
        <SharedElementCardExpand
          quote={DAILY_INSIGHT.quote}
          bookTitle={DAILY_INSIGHT.bookTitle}
          bookId={DAILY_INSIGHT.bookId}
          insightBody={DAILY_INSIGHT.insightBody}
          onFavorite={handleFavoriteInsight}
          trailingAction={
            <HeartParticleSprayBurst
              active={insightLiked}
              label={insightLiked ? '取消喜欢这句' : '喜欢这句'}
              onToggle={handleToggleInsightLike}
            />
          }
        />
        <Hairline style={styles.sectionDivider} />
        <SectionHead title="书架" count={`${books.length} 册`} />
        <View style={styles.sectionGap}>
          {books.length === 0 ? (
            <SansText variant="meta" style={styles.shelfEmpty}>
              书架还空着。导入第一本书后，这里会同步显示。
            </SansText>
          ) : (
            <ShelfGrid books={books} onSelect={onOpenBook} />
          )}
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead title="今日待办" count={`${doneIds.length} / ${TODOS.length}`} />
        <View style={styles.rowGroup}>
          {TODOS.map((todo) => {
            const done = doneIds.includes(todo.id);
            return (
              <StateRow
                key={todo.id}
                title={todo.title}
                meta={todo.meta}
                done={done}
                leadingWidth={28}
                leading={
                  <CheckRing
                    checked={done}
                    accessibilityLabel={`${done ? '取消完成' : '标记完成'}：${todo.title}`}
                    onPress={() => {
                      handleToggleTodo(todo);
                    }}
                  />
                }
              />
            );
          })}
        </View>
      </ScrollView>
    </SplitScreen>
  );
}

/** 书房页：真实藏书 3D 透视书架 + 海报架/详单形变 + 非阻塞导入进度卡。 */
function LibraryTab({
  books,
  onOpenBook,
  importJob,
  onCancelImport,
}: {
  readonly books: readonly LibraryBookSummary[];
  readonly onOpenBook: (bookId: string) => void;
  readonly importJob: SheetImportJob | null;
  readonly onCancelImport: () => void;
}): React.JSX.Element {
  const [focusedId, setFocusedId] = useState<string>(() => books[0]?.id ?? '');
  const focusedBook = books.find((b) => b.id === focusedId) ?? books[0];

  // 藏书动态增删时把焦点钳制回真实存在的书，避免 3D 书架越界。
  useEffect(() => {
    if (books.length === 0) {
      setFocusedId('');
      return;
    }
    if (!books.some((book) => book.id === focusedId)) {
      setFocusedId(books[0]?.id ?? '');
    }
  }, [books, focusedId]);

  const vinylBooks = useMemo(() => books.map(toVinylShelfBook), [books]);
  const morphBooks = useMemo(() => books.map(toShelfMorphBook), [books]);

  /** 3D 书架焦点跨册：只记录当前居中书目，供 SheetBar 的详情入口使用。 */
  const handleVinylFocus = useCallback((book: VinylShelfBook) => {
    setFocusedId(book.bookId);
  }, []);

  /** 3D 书架点按：直接按 bookId 打开详情覆盖层。 */
  const handleVinylSelect = useCallback(
    (book: VinylShelfBook) => {
      onOpenBook(book.bookId);
    },
    [onOpenBook],
  );

  /** SheetBar 圆键：打开当前居中书目的详情覆盖层。 */
  const handleOpenFocused = useCallback(() => {
    if (focusedBook !== undefined) {
      onOpenBook(focusedBook.id);
    }
  }, [focusedBook, onOpenBook]);

  /** 详单架点选：把 bookId 交给统一打开回调。 */
  const handleSelectMorphBook = useCallback(
    (bookId: string) => {
      onOpenBook(bookId);
    },
    [onOpenBook],
  );

  return (
    <SheetLedScreen
      bottomGap={0}
      contentPadding="feed"
      statusBarStyle={null}
      sheetBar={
        <SheetBar
          title="书房"
          trailing={
            <RoundKey
              icon={Compass}
              accessibilityLabel="查看当前书目详情"
              onPress={handleOpenFocused}
            />
          }
        />
      }
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollBody}>
        {/* 导入 / 题包对齐期间：书房顶部常驻紧凑进度卡，可自由滚动、可一键取消。 */}
        {importJob === null ? null : (
          <View style={styles.importBanner}>
            <ImportProgressCard job={importJob} onCancel={onCancelImport} />
          </View>
        )}
        <SectionHead title="最近在读" count={`${books.length} 册`} />
        <View style={styles.shelfSectionGap}>
          {books.length === 0 ? (
            <SansText variant="meta" style={styles.shelfEmpty}>
              书架还空着。点底栏中间的「+」，导入一本电子书或粘贴一段长文。
            </SansText>
          ) : (
            <Vinyl3dPerspectiveShelf
              books={vinylBooks}
              initialIndex={0}
              onFocusChange={handleVinylFocus}
              onSelectBook={handleVinylSelect}
            />
          )}
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead title="全部藏书" count={`${books.length} 册`} />
        <View style={styles.sectionGap}>
          {books.length === 0 ? (
            <SansText variant="meta" style={styles.shelfEmpty}>
              导入后会在这里按海报架或详单两种方式排开。
            </SansText>
          ) : (
            <GridToListLayoutMorph
              books={morphBooks}
              onSelectBook={handleSelectMorphBook}
            />
          )}
        </View>
      </ScrollView>
    </SheetLedScreen>
  );
}

/** 训练页的两种模式：扇形知识卡组 / 随堂问答。 */
type PracticeMode = 'deck' | 'quiz';

/**
 * 训练页：FeltBar + 顶部双模 Chip + （扇形知识卡组 | PO-3 正误反馈题卡）+ 底部唯一实心键。
 *
 * 知识卡组是默认模式：底部主按钮联动「翻看解析 / 下一张卡」；
 * 切到随堂问答后完整保留原有 QUESTIONS 题卡与「下一题」。
 * 作答后与知识卡翻面后都提供「查看原书依据」：进入只读查阅模式，
 * 退出后 100% 回到训练页原题，阅读进度零改动。
 */
function PracticeTab({
  onBack,
  onOpenEvidence,
  hasEvidenceBook,
}: {
  readonly onBack: () => void;
  readonly onOpenEvidence: (target: PracticeEvidenceTarget) => void;
  /** 内置示范书是否已在本地书房（缺书时不显示入口，避免点了打不开）。 */
  readonly hasEvidenceBook: boolean;
}): React.JSX.Element {
  const [mode, setMode] = useState<PracticeMode>('deck');
  const [deckFlipped, setDeckFlipped] = useState(false);
  const deckRef = useRef<ArcCardDeckFanPickerHandle>(null);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [hintVisible, setHintVisible] = useState(false);

  const question = QUESTIONS[questionIndex % QUESTIONS.length] ?? QUESTIONS[0];
  const evidenceTarget =
    PRACTICE_EVIDENCE_TARGETS[questionIndex % PRACTICE_EVIDENCE_TARGETS.length];
  const answered = selectedIndex !== null;
  const isCorrect = answered && selectedIndex === question?.answer;

  const handleNextQuestion = useCallback(() => {
    setQuestionIndex((previous) => (previous + 1) % QUESTIONS.length);
    setSelectedIndex(null);
    setHintVisible(false);
  }, []);

  /** 主按钮：知识卡组先翻解析、翻面后再下一张；问答模式照旧下一题。 */
  const handlePrimaryAction = useCallback(() => {
    if (mode === 'deck') {
      if (deckFlipped) {
        deckRef.current?.nextCard();
        setDeckFlipped(false);
        return;
      }
      deckRef.current?.toggleFlip();
      return;
    }
    handleNextQuestion();
  }, [deckFlipped, handleNextQuestion, mode]);

  const handleDeckFlipChange = useCallback((next: boolean) => {
    setDeckFlipped(next);
  }, []);

  const handleSelectDeck = useCallback(() => {
    setMode('deck');
  }, []);
  const handleSelectQuiz = useCallback(() => {
    setMode('quiz');
  }, []);

  const isDeck = mode === 'deck';
  const primaryLabel = isDeck
    ? deckFlipped
      ? '下一张卡'
      : '翻看解析'
    : '下一题';

  /** 「查看原书依据」：把当前题 / 当前知识卡对应的真实段落交给宿主打开查阅层。 */
  const handleOpenEvidence = useCallback(() => {
    onOpenEvidence({
      bookId: PRACTICE_BOOK_ID,
      bookTitle: PRACTICE_BOOK_TITLE,
      chapterIndex: evidenceTarget?.chapterIndex ?? 0,
      paragraphIndex: evidenceTarget?.paragraphIndex ?? 0,
      quote: evidenceTarget?.quote ?? '',
      returnLabel: evidenceTarget?.returnLabel ?? '返回训练页',
    });
  }, [evidenceTarget, onOpenEvidence]);

  const showEvidenceEntry = (isDeck ? deckFlipped : answered) && hasEvidenceBook;

  if (question === undefined) {
    return <View style={styles.blank} />;
  }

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
          label={
            isDeck
              ? '训练 · 知识卡组'
              : `训练 · 第 ${(questionIndex % QUESTIONS.length) + 1} 题`
          }
          right={
            isDeck ? undefined : (
              <RoundKey
                icon={Sparkles}
                surface="felt"
                accessibilityLabel="显示提示"
                onPress={() => {
                  setHintVisible((previous) => !previous);
                }}
              />
            )
          }
        />
      }
      bottomPanel={
        <View style={styles.practiceBottom}>
          {showEvidenceEntry && evidenceTarget !== undefined ? (
            <View style={styles.evidenceRow}>
              <Pressable
                onPress={handleOpenEvidence}
                accessibilityRole="button"
                accessibilityLabel="查看原书依据"
                style={({ pressed }) => [
                  styles.evidenceKey,
                  pressed ? styles.evidenceKeyPressed : null,
                ]}
              >
                <BookOpen size={15} strokeWidth={1.9} color={colors.onBaize} />
                <SansText style={styles.evidenceKeyLabel}>查看原书依据</SansText>
              </Pressable>
              <SansText variant="meta" style={styles.evidenceHint} numberOfLines={1}>
                {`《${evidenceTarget.bookTitle}》第 ${evidenceTarget.chapterIndex + 1} 章 · 只读查阅`}
              </SansText>
            </View>
          ) : null}
          <KeyCapsule label={primaryLabel} onPress={handlePrimaryAction} />
        </View>
      }
    >
      <View style={styles.modeRow}>
        <Chip label="知识卡组" surface="felt" selected={isDeck} onPress={handleSelectDeck} />
        <Chip
          label="随堂问答"
          surface="felt"
          selected={!isDeck}
          onPress={handleSelectQuiz}
        />
      </View>

      {isDeck ? (
        <ArcCardDeckFanPicker
          ref={deckRef}
          surface="felt"
          onFlipChange={handleDeckFlipChange}
        />
      ) : (
        <FreeCard>
          <SansText variant="eyebrow" style={styles.cardEyebrow}>
            KNOWLEDGE CARD
          </SansText>
          <SerifText style={styles.cardPrompt}>{question.prompt}</SerifText>
          <Hairline style={styles.cardDivider} />
          <View style={styles.optionList}>
            {question.options.map((option, index) => {
              const chosen = selectedIndex === index;
              const correctOption = answered && index === question.answer;
              const wrongOption = chosen && index !== question.answer;
              return (
                <Pressable
                  key={`${question.prompt}-${index}`}
                  disabled={answered}
                  accessibilityRole="button"
                  accessibilityLabel={option}
                  accessibilityState={{ disabled: answered, selected: chosen }}
                  onPress={() => {
                    setSelectedIndex(index);
                  }}
                  style={[
                    styles.option,
                    correctOption ? styles.optionCorrect : null,
                    wrongOption ? styles.optionWrong : null,
                  ]}
                >
                  {correctOption ? (
                    <CheckRing checked accessibilityLabel="选对" />
                  ) : (
                    <CheckRing checked={false} accessibilityLabel="待选" />
                  )}
                  <SansText
                    style={[
                      styles.optionLabel,
                      correctOption ? styles.optionLabelCorrect : null,
                      wrongOption ? styles.optionLabelWrong : null,
                    ]}
                  >
                    {option}
                  </SansText>
                  {wrongOption ? <X size={18} strokeWidth={1.8} color={colors.warning} /> : null}
                </Pressable>
              );
            })}
          </View>
          {hintVisible ? (
            <WashWell style={styles.hintWell}>
              <SansText variant="meta" style={styles.hintText}>
                提示：{question.hint}
              </SansText>
            </WashWell>
          ) : null}
          {answered ? (
            <SansText
              variant="meta"
              style={[styles.feedback, isCorrect ? styles.feedbackCorrect : styles.feedbackWrong]}
            >
              {isCorrect
                ? '答对了。选对只做淡底与勾环，不做大面积填色。'
                : '再想想：锈橙只做描边与这一行文字。'}
            </SansText>
          ) : null}
          {answered && evidenceTarget !== undefined ? (
            <SansText variant="meta" style={styles.evidenceInCardHint}>
              {`可点下方「查看原书依据」，回看《${evidenceTarget.bookTitle}》第 ${evidenceTarget.chapterIndex + 1} 章原文。`}
            </SansText>
          ) : null}
        </FreeCard>
      )}
    </TableScreen>
  );
}

/** 本周共读积分榜的一行：头像 + 衬线名字 + 副行 + 零 Skia 行内分数 + 点赞。 */
function LeaderboardRowItem({
  row,
  liked,
  onLike,
}: {
  readonly row: LeaderboardRow;
  readonly liked: boolean;
  readonly onLike: (nextActive: boolean) => void;
}): React.JSX.Element {
  return (
    <View style={styles.leaderboardRow}>
      <Portrait name={row.name} hue={row.hue} size={34} />
      <View style={styles.leaderboardBody}>
        <SerifText variant="name" numberOfLines={1} style={styles.leaderboardName}>
          {row.name}
        </SerifText>
        <SansText variant="caption" numberOfLines={1} style={styles.leaderboardMeta}>
          {row.meta}
        </SansText>
      </View>
      {/* 铁律：列表行分数是纯 RN 文本，这一行没有任何 Skia 画布 */}
      <AnimatedLeaderboardScoreText value={row.score} />
      <HeartParticleSprayBurst
        active={liked}
        label={liked ? `收回给${row.name}的点赞` : `给${row.name}点一颗心`}
        onToggle={onLike}
      />
    </View>
  );
}

/**
 * 积分榜面板：顶部一行大号滚轮总分（唯一 Canvas）+ 加分小键，
 * 下方六行亲友榜每行用零 Skia 的行内数字；不再包 FreeCard，直接贴在纸面上。
 */
function LeaderboardPanel({
  rows,
  likedNames,
  onAddScore,
  onLike,
  active,
}: {
  readonly rows: readonly LeaderboardRow[];
  readonly likedNames: readonly string[];
  readonly onAddScore: () => void;
  readonly onLike: (name: string, nextActive: boolean) => void;
  readonly active: boolean;
}): React.JSX.Element {
  const me = rows[0];
  return (
    <View>
      <View style={styles.summaryRow}>
        <View style={styles.summaryLeft}>
          <SansText variant="caption" style={styles.summaryCaption}>我的本周总分</SansText>
          <MotionBlurRollingCounter
            value={me?.score ?? 0}
            unitLabel="分"
            fontSize={28}
            active={active}
          />
        </View>
        <KeyCapsule
          size="small"
          label="+5 分"
          onPress={onAddScore}
          accessibilityLabel="记一次共读加五分"
        />
      </View>
      <Hairline style={styles.summaryDivider} />
      <View style={styles.leaderboardList}>
        {rows.slice(1).map((row, index) => (
          <View key={row.name}>
            {index === 0 ? null : <Hairline />}
            <LeaderboardRowItem
              row={row}
              liked={likedNames.includes(row.name)}
              onLike={(nextActive) => {
                onLike(row.name, nextActive);
              }}
            />
          </View>
        ))}
      </View>
    </View>
  );
}

/** 里程碑面板：一枚深森绿烫金折面徽章（唯一 Canvas），无外卡无附注。 */
function MilestonePanel({ active }: { readonly active: boolean }): React.JSX.Element {
  return (
    <View style={styles.milestonePanel}>
      <ObsidianMilestoneBadge3D size={116} surface="paper" active={active} />
    </View>
  );
}

/** 探针入口行：整行可点，右侧只放 eyebrow 文案，不放箭头。 */
function ProbeLinks(): React.JSX.Element {
  return (
    <View>
      {PROBE_ENTRIES.map((entry) => (
        <Link key={entry.href} href={entry.href} asChild>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`打开${entry.title}`}
            style={({ pressed }) => [styles.probeRow, pressed ? styles.pressed : null]}
          >
            <View style={styles.probeBody}>
              <SerifText variant="name" numberOfLines={1} style={styles.probeTitle}>
                {entry.title}
              </SerifText>
              <SansText variant="meta" numberOfLines={1} style={styles.probeCaption}>
                {entry.caption}
              </SansText>
            </View>
            <SansText variant="eyebrow" style={styles.probeEyebrow}>
              {entry.eyebrow}
            </SansText>
          </Pressable>
        </Link>
      ))}
    </View>
  );
}

/** 书院常态：SplitScreen + 亲友 + 共读打卡日历 + 调试与探针折叠收纳。 */
function ClubTab({
  active,
  clubUnread,
  onToggleUnread,
  threeKeyNav,
  onToggleThreeKey,
  onOpenWelcome,
  forceReducedMotion,
  onToggleReducedMotion,
  onPoke,
  bottomInset,
  bootValue,
  sqliteValue,
}: {
  readonly active: boolean;
  readonly clubUnread: boolean;
  readonly onToggleUnread: () => void;
  readonly threeKeyNav: boolean;
  readonly onToggleThreeKey: () => void;
  readonly onOpenWelcome: () => void;
  readonly forceReducedMotion: boolean;
  readonly onToggleReducedMotion: () => void;
  readonly onPoke: () => void;
  readonly bottomInset: number;
  readonly bootValue: string;
  readonly sqliteValue: string;
}): React.JSX.Element {
  /** 点按日期打卡：联动灵动胶囊，已打卡取消也不扣分。 */
  const handleToggleDay = useCallback((day: number, checked: boolean) => {
    showPillToast({
      message: checked ? `已记下十二月${day}日的共读打卡` : `已取消十二月${day}日的打卡`,
      kind: 'checkin',
      points: checked ? '+5' : undefined,
    });
  }, []);

  // 积分榜：首位是「我」，其余是亲友夹具，分值可现场加分。
  const [myScore, setMyScore] = useState(128);
  // 展台调试与探针默认折叠：书院首屏只留共读内容，调试行按需展开。
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [friendScores] = useState<readonly number[]>(() =>
    LEADERBOARD_ROWS.slice(1).map((row) => row.score),
  );
  const [likedNames, setLikedNames] = useState<readonly string[]>([]);

  // 六行亲友榜：首行「我」用滚动总分，其余行用零 Skia 的行内数字。
  const leaderboard = useMemo<readonly LeaderboardRow[]>(
    () =>
      LEADERBOARD_ROWS.map((row, index) =>
        index === 0 ? { ...row, score: myScore } : { ...row, score: friendScores[index - 1] ?? row.score },
      ),
    [friendScores, myScore],
  );

  /** 现场加一次共读分：顶部总分滚轮滚动并带纵向动态模糊。 */
  const handleAddScore = useCallback(() => {
    setMyScore((previous) => previous + 5);
    showPillToast({ message: '已记下一次共读，本周总分加五分', kind: 'score', points: '+5' });
  }, []);

  /** 亲友互相点赞：迸发 600ms 橙黄粒子并给出胶囊回执。 */
  const handleLike = useCallback((name: string, nextActive: boolean) => {
    setLikedNames((previous) =>
      nextActive ? [...previous, name] : previous.filter((item) => item !== name),
    );
    showPillToast({
      message: nextActive ? `已给${name}的这一周点了一颗心` : `已收回给${name}的点赞`,
      kind: 'score',
    });
  }, []);

  return (
    <SplitScreen
      bottomGap={0}
      contentPadding="feed"
      statusBarStyle={null}
      title={
        <FeltTitleBlock
          title="书院"
          subtitle="亲友共读 · 每周一次线上夜谈"
          trailing={<Chip label="六人" surface="felt" selected />}
        />
      }
      figures={
        <FigureTrio
          items={[
            { value: '6', unit: '人', label: '共读亲友' },
            { value: '12', unit: '条', label: '本周发言' },
            { value: '3', unit: '本', label: '本月共读' },
          ]}
        />
      }
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollBody}>
        <SectionHead
          title="共读打卡日历"
          subtitle="点按任意日期即可打卡。"
        />
        <View style={styles.sectionGap}>
          <CalendarWeekMonthMorph onToggleDay={handleToggleDay} />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead
          title="本周共读积分榜"
          count="六位亲友"
          subtitle="加分后总分即时滚动。"
        />
        <View style={styles.sectionGap}>
          <LeaderboardPanel
            rows={leaderboard}
            likedNames={likedNames}
            onAddScore={handleAddScore}
            onLike={handleLike}
            active={active}
          />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead
          title="共读里程碑徽章"
          count="十二日"
          subtitle="十二日连读，一次未断。"
        />
        <View style={styles.sectionGap}>
          <MilestonePanel active={active} />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead title="亲友" count="四人在线" />
        <View style={styles.sectionGap}>
          <FriendRow />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead title="近况" count="三条" />
        <View style={styles.rowGroup}>
          <StateRow
            title="今晚八点共读《边城》"
            meta="六人 · 线上"
            leading={<DateTile weekday="周五" day="11" />}
            trailing={<SansText variant="meta" style={styles.trailingMeta}>今晚</SansText>}
          />
          <StateRow
            title="李满分享了读书笔记"
            meta="十分钟前 · 书院"
            leading={<GlyphTile icon={NotebookPen} />}
            trailing={<Portrait name="李满" hue="cobalt" size={26} />}
          />
          <StateRow
            title="本月共读选书已定"
            meta="《人间草木》· 下周开读"
            leading={<GlyphTile icon={BookOpen} />}
            trailing={<SansText variant="meta" style={styles.trailingMeta}>已定</SansText>}
          />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead
          title="展台调试与探针"
          action={
            <Chip
              label={devToolsOpen ? '收起' : '展开'}
              selected={devToolsOpen}
              onPress={() => {
                setDevToolsOpen((previous) => !previous);
              }}
            />
          }
        />
        {devToolsOpen ? (
          <>
            <SectionHead title="展台开关" subtitle="验证底栏未读点、安全区与全台呢姿态。" />
            <View style={styles.rowGroup}>
              <StateRow
                title="书院未读圆点"
                meta="关闭后底栏不再显示 indigo 圆点。"
                leading={<GlyphTile icon={Bell} />}
                onPress={onToggleUnread}
                trailing={
                  <Chip label={clubUnread ? '已开' : '已关'} selected={clubUnread} />
                }
              />
              <StateRow
                title="模拟经典三键导航"
                meta={`底部安全区 ${bottomInset}dp · 一键切换 48dp。`}
                leading={<GlyphTile icon={Compass} />}
                onPress={onToggleThreeKey}
                trailing={<Chip label={threeKeyNav ? '三键 48dp' : '手势条'} selected={threeKeyNav} />}
              />
              <StateRow
                title="全台呢欢迎态预览"
                meta="切到 FullBaizeScreen：台呢铺满、无白纸。"
                leading={<GlyphTile icon={Feather} />}
                onPress={onOpenWelcome}
                trailing={<Chip label="预览" />}
              />
              <StateRow
                title="减弱动态效果（150ms 降级）"
                meta="打开展台覆盖：十一处动效统一走 150ms 平稳降级。"
                leading={<GlyphTile icon={Activity} />}
                onPress={onToggleReducedMotion}
                trailing={
                  <Chip
                    label={forceReducedMotion ? '已开' : '已关'}
                    selected={forceReducedMotion}
                  />
                }
              />
              <StateRow
                title="模拟亲友拍一拍提示"
                meta="点一下就在顶部弹出深墨灵动胶囊。"
                leading={<GlyphTile icon={HandHeart} />}
                onPress={onPoke}
                trailing={<Chip label="触发" />}
              />
            </View>
            <Hairline style={styles.sectionDivider} />
            <SectionHead title="M0-4 自检" subtitle="冷启动与 SQLite 读数沿用探针结果。" />
            <View style={styles.rowGroup}>
              <StateRow
                title="冷启动耗时"
                meta="模块顶层到首帧 onLayout"
                leading={<GlyphTile icon={Clock} />}
                trailing={<SansText variant="meta" style={styles.trailingMeta}>{bootValue}</SansText>}
              />
              <StateRow
                title="SQLite WAL"
                meta="PRAGMA journal_mode · 中文读回"
                leading={<GlyphTile icon={Users} />}
                trailing={<SansText variant="meta" style={styles.trailingMeta}>{sqliteValue}</SansText>}
              />
            </View>
            <Hairline style={styles.sectionDivider} />
            <SectionHead title="探针入口" subtitle="专项页保持原样，仅作为跳转入口。" />
            <ProbeLinks />
          </>
        ) : null}
      </ScrollView>
    </SplitScreen>
  );
}

/** 书院欢迎态：全台呢铺满，唯一实心键反转为白底墨字。 */
function ClubWelcome({
  onBack,
  onLeave,
}: {
  readonly onBack: () => void;
  readonly onLeave: () => void;
}): React.JSX.Element {
  const { width } = useWindowDimensions();
  const welcome = resolveResponsiveTypography(width).welcome;
  return (
    <FullBaizeScreen bottomGap={0} statusBarStyle={null}>
      <View style={styles.welcomeBody}>
        <SansText variant="eyebrow" style={styles.welcomeEyebrow}>
          GLINT FOLIO
        </SansText>
        <SerifText
          style={[styles.welcomeLine, { fontSize: welcome.fontSize, lineHeight: welcome.lineHeight }]}
        >
          把书读成自己的
        </SerifText>
        <SansText variant="body" style={styles.welcomeSubtitle}>
          白泽书斋 · 亲友共读
        </SansText>
        <View style={styles.welcomeCovers}>
          <InsetCover
            bookId="shan-yue-ji"
            width={92}
            title="山月记"
            hue="orange"
            motif="overlapping_discs"
            tiltDeg={-5}
          />
          <InsetCover
            bookId="ren-jian-cao-mu"
            width={92}
            title="人间草木"
            hue="leaf"
            motif="leaf_fan"
            tiltDeg={7}
          />
        </View>
        <KeyCapsule label="回到今日" surface="felt" onPress={onBack} />
        <View style={styles.welcomeLink}>
          <TextLink label="回到书院常态" surface="felt" onPress={onLeave} />
        </View>
      </View>
    </FullBaizeScreen>
  );
}

/** keep-alive 页签容器：首次访问后常驻，隐藏时 display:none 且不参与无障碍与触摸。 */
function TabPane({
  active,
  children,
}: {
  readonly active: boolean;
  readonly children: ReactNode;
}): React.JSX.Element {
  return (
    <View
      style={{ flex: 1, display: active ? 'flex' : 'none' }}
      pointerEvents={active ? 'auto' : 'none'}
      accessibilityElementsHidden={!active}
      importantForAccessibility={active ? 'auto' : 'no-hide-descendants'}
    >
      {children}
    </View>
  );
}

/** 书籍详情覆盖层：in-tree（非 Modal）180ms 淡入、关闭前 150ms 淡出。 */
function BookDetailOverlay({
  book,
  onClose,
  onStartReading,
  onStartPractice,
  onPaperThemeChange,
  onSelectChapter,
  onRequestPack,
}: {
  readonly book: BookDetailItem;
  readonly onClose: () => void;
  readonly onStartReading: (book: BookDetailItem) => void;
  readonly onStartPractice: (book: BookDetailItem) => void;
  readonly onPaperThemeChange: (key: ReaderPaperKey) => void;
  readonly onSelectChapter?: (book: BookDetailItem, chapterIndex: number) => void;
  readonly onRequestPack?: (book: BookDetailItem) => void;
}): React.JSX.Element {
  const opacity = useSharedValue(0);
  const closingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    opacity.value = withTiming(1, { duration: 180 });
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, [opacity]);
  const close = useCallback(() => {
    if (closingRef.current) {
      return;
    }
    closingRef.current = true;
    opacity.value = withTiming(0, { duration: 150 }, (finished) => {
      'worklet';
      if (finished) {
        runOnJS(onClose)();
      }
    });
    // 兜底定时器：动画被打断时保证 onClose 仍会触发。
    timerRef.current = setTimeout(onClose, 200);
  }, [onClose, opacity]);
  return (
    <Animated.View style={[StyleSheet.absoluteFill, styles.detailOverlay, { opacity }]}>
      <BookDetailContent
        book={book}
        onBack={close}
        onStartReading={onStartReading}
        onStartPractice={onStartPractice}
        onPaperThemeChange={onPaperThemeChange}
        onSelectChapter={onSelectChapter}
        onRequestPack={onRequestPack}
      />
    </Animated.View>
  );
}

export default function ShowcaseScreen(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const [activeTab, setActiveTab] = useState<BaizeTabSlotKey>('today');
  const [detailBook, setDetailBook] = useState<BookDetailItem | null>(null);
  const [createSheetOpen, setCreateSheetOpen] = useState(false);
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<BaizeTabSlotKey>>(
    () => new Set<BaizeTabSlotKey>(['today']),
  );
  const [clubUnread, setClubUnread] = useState(true);
  const [threeKeyNav, setThreeKeyNav] = useState(false);
  const [clubWelcome, setClubWelcome] = useState(false);
  const [forceReducedMotion, setForceReducedMotion] = useState(false);
  const sheetRef = useRef<MultiDetentSpringSheetHandle>(null);
  const [boot, setBoot] = useState<BootTiming | null>(null);
  const [sqlite, setSqlite] = useState<SqliteProbeResult | null>(null);
  const [sqliteRunning, setSqliteRunning] = useState(true);
  // 真实 SQLite 藏书 + 统一导入编排（非阻塞、可取消）。
  const library = useLibrary();
  /** 详情页题包绑定进行中（用于防止重复点按与展示胶囊）。 */
  const [packBinding, setPackBinding] = useState(false);
  const detailBookRef = useRef<BookDetailItem | null>(null);
  /** 阅读器会话 / 打开请求（null 表示未打开）。 */
  const reader = useReader({
    onClosed: () => {
      // 回到单书详情：先刷新书架统计，再把这本书的最新进度补回详情卡。
      void library.refresh();
      const current = detailBookRef.current;
      if (current === null) {
        return;
      }
      void library.readBookDetail(current.bookId).then((detail) => {
        if (detail === null) {
          return;
        }
        setDetailBook((previous) => {
          if (previous === null || previous.bookId !== detail.id) {
            return previous;
          }
          const next = withBookDetail(detail);
          detailBookRef.current = next;
          return next;
        });
      });
    },
  });
  const openReader = reader.open;
  const readerRef = useRef<BookReaderOverlayHandle>(null);
  /** 阅读器内部面板（目录 / 外观 / 段落操作 / 批注汇总）是否展开，供返回键优先级使用。 */
  const [readerPanelOpen, setReaderPanelOpen] = useState(false);
  /** 当前阅读纸色（驱动根 StatusBar：white/warm 深色图标，night 浅色图标）。 */
  const [readerPaperKey, setReaderPaperKey] = useState<ReaderPaperKey>('white');
  /** 阅读器打开模式：由打开请求唯一决定（evidence → 只读查阅）。 */
  const readerMode = reader.request === null ? 'reading' : resolveReaderMode(reader.request);

  /** 划线 / 想法写入后：刷新书架「划线数」与当前详情卡统计。 */
  const handleHighlightsChanged = useCallback(() => {
    void library.refresh();
    const current = detailBookRef.current;
    if (current === null) {
      return;
    }
    void library.readBookDetail(current.bookId).then((detail) => {
      if (detail === null) {
        return;
      }
      setDetailBook((previous) => {
        if (previous === null || previous.bookId !== detail.id) {
          return previous;
        }
        const next = withBookDetail(detail);
        detailBookRef.current = next;
        return next;
      });
    });
  }, [library]);

  useEffect(() => {
    detailBookRef.current = detailBook;
  }, [detailBook]);

  /**
   * 伴读抽屉「去设置」的宿主承接（VAN-243）。
   *
   * 本单不实现完整设置页（VAN-247 负责）：只弹温和提示，
   * 说明设置页即将开放、离线阅读照常。抽屉内部已先收起自身。
   */
  const handleNavigateToAiSettings = useCallback(() => {
    showPillToast({
      message: '设置页将在今日与设置模块开放密钥填写，当前离线阅读与练习照常可用',
      kind: 'poke',
    });
  }, []);

  /** 点开单书：先用汇总数据即时打开，再在后台补齐章节与题包状态。 */
  const handleOpenBook = useCallback(
    (bookId: string) => {
      const summary = library.books.find((candidate) => candidate.id === bookId);
      if (summary === undefined) {
        return;
      }
      const item = toBookDetailItem(summary);
      setDetailBook(item);
      detailBookRef.current = item;
      void library.readBookDetail(bookId).then((detail) => {
        if (detail === null) {
          return;
        }
        setDetailBook((previous) => {
          if (previous === null || previous.bookId !== detail.id) {
            return previous;
          }
          const next = withBookDetail(detail);
          detailBookRef.current = next;
          return next;
        });
      });
    },
    [library],
  );

  // 章节点击：接通真实阅读器，直接打开第 k 章章首。
  const handleSelectChapter = useCallback(
    (book: BookDetailItem, chapterIndex: number) => {
      void openReader(book.bookId, { kind: 'chapter', chapterIndex });
    },
    [openReader],
  );

  // 详情页「绑定题包 / 更新题包」：调起 `.glint.json` 选择并直接绑定到这本书。
  const handleRequestPack = useCallback(
    (book: BookDetailItem) => {
      if (packBinding) {
        return;
      }
      void (async () => {
        const picked = await pickImportFile('pack');
        if (picked.kind === 'cancelled') {
          return;
        }
        if (picked.kind === 'too_large') {
          showPillToast({ message: getErrorCopy('import.file_too_large').message, kind: 'poke' });
          return;
        }
        setPackBinding(true);
        await library.importPackBytesForBook(book.bookId, {
          fileName: picked.fileName,
          bytes: picked.bytes,
        });
        setPackBinding(false);
        // 绑定完成后补齐详情（题目数 / 知识卡数即时更新）。
        const detail = await library.readBookDetail(book.bookId);
        if (detail !== null) {
          setDetailBook((previous) =>
            previous !== null && previous.bookId === detail.id ? withBookDetail(detail) : previous,
          );
        }
      })();
    },
    [library, packBinding],
  );

  useEffect(() => {
    let cancelled = false;
    setSqliteRunning(true);
    void runSqliteWalProbe().then((result) => {
      if (cancelled) {
        return;
      }
      setSqlite(result);
      setSqliteRunning(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLayout = useCallback(() => {
    setBoot((previous) => previous ?? lockBootTiming());
  }, []);

  const bootValue = boot === null ? '测量中…' : `${round1(boot.elapsedMs)} ms`;
  const sqliteValue = sqliteRunning
    ? '探测中…'
    : sqlite === null
      ? '无结果'
      : sqlite.ok
        ? `WAL · ${round1(sqlite.roundTripMs)} ms`
        : '未通过';

  const bottomInset = threeKeyNav ? THREE_KEY_NAV_INSET : insets.bottom;
  const tabBarVariant = activeTab === 'club' && clubWelcome ? 'dark' : 'light';

  const handleCloseDetail = useCallback(() => {
    setDetailBook(null);
  }, []);

  /** 详情页「继续阅读」：真正打开阅读器并落到上次续读位置。 */
  const handleStartReading = useCallback(
    (book: BookDetailItem) => {
      void openReader(book.bookId, { kind: 'continue' });
    },
    [openReader],
  );

  const handleStartPractice = useCallback((book: BookDetailItem) => {
    showPillToast({ message: `已切到刷题：${book.title}`, kind: 'score' });
    setDetailBook(null);
    setActiveTab('practice');
    setVisitedTabs((previous) =>
      previous.has('practice') ? previous : new Set([...previous, 'practice']),
    );
  }, []);

  /**
   * 训练页「查看原书依据」：打开只读查阅层落到真实章节段落。
   *
   * 只改阅读器的挂载参数，绝不碰 `resume` / `furthest` / `sync_outbox`；
   * 退出后训练页仍保持原题与原选项。
   */
  const handleOpenPracticeEvidence = useCallback(
    (target: PracticeEvidenceTarget) => {
      void openReader(target.bookId, {
        kind: 'evidence',
        chapterIndex: target.chapterIndex,
        paragraphIndex: target.paragraphIndex,
        evidenceQuote: target.quote,
        returnLabel: target.returnLabel,
      });
    },
    [openReader],
  );

  const handlePaperThemeChange = useCallback((key: ReaderPaperKey) => {
    const label = key === 'white' ? '纯白' : key === 'warm' ? '暖米' : '夜读';
    showPillToast({
      message: `阅读器纸色已切到${label}，只作用于这枚试读卡`,
      kind: 'checkin',
    });
  }, []);

  /** 阅读器内部切换纸色：只联动根 StatusBar，不再弹胶囊（避免打断沉浸）。 */
  const handleReaderPaperThemeChange = useCallback((key: ReaderPaperKey) => {
    setReaderPaperKey(key);
  }, []);

  const handleBackToday = useCallback(() => {
    setActiveTab('today');
    setClubWelcome(false);
  }, []);

  const handlePressCreate = useCallback(() => {
    // 底栏居中 + 直接呼出多档抽屉，并吸附到 58% 标准档。
    sheetRef.current?.open(1);
  }, []);

  const handleSelectTab = useCallback((tab: BaizeTabSlotKey) => {
    setActiveTab(tab);
    setVisitedTabs((previous) =>
      previous.has(tab) ? previous : new Set([...previous, tab]),
    );
    if (tab !== 'club') {
      setClubWelcome(false);
    }
  }, []);

  const handleToggleUnread = useCallback(() => {
    setClubUnread((previous) => !previous);
  }, []);

  const handleToggleThreeKey = useCallback(() => {
    setThreeKeyNav((previous) => !previous);
  }, []);

  const handleOpenWelcome = useCallback(() => {
    setClubWelcome(true);
  }, []);

  const handleCloseWelcome = useCallback(() => {
    setClubWelcome(false);
  }, []);

  const handleToggleReducedMotion = useCallback(() => {
    setForceReducedMotion((previous) => !previous);
  }, []);

  /** 模拟亲友拍一拍：只触发顶部胶囊，不切换页签。 */
  const handlePoke = useCallback(() => {
    showPillToast({
      message: '李满轻轻拍了你一下，邀你今晚共读',
      kind: 'poke',
    });
  }, []);

  /** 抽屉保存打卡：真落库（action_checkins + sync_outbox 原子写）。 */
  const handleCheckinNote = useCallback(
    (note: string) => {
      void library.saveCheckin(note);
    },
    [library],
  );

  /** 抽屉导入条目：按 kind 打开系统文件选择器，导入在后台非阻塞进行。 */
  const handleImportItemPress = useCallback(
    (kind: SheetImportKind, label: string) => {
      if (kind === 'article') {
        // 粘贴长文由抽屉内联表单处理，不弹系统选择器。
        return;
      }
      void (async () => {
        const picked = await pickImportFile(kind);
        if (picked.kind === 'cancelled') {
          return;
        }
        if (picked.kind === 'too_large') {
          showPillToast({ message: getErrorCopy('import.file_too_large').message, kind: 'poke' });
          return;
        }
        if (kind === 'epub') {
          await library.importEpubBytes({ fileName: picked.fileName, bytes: picked.bytes });
        } else if (kind === 'txt') {
          await library.importTxtBytes({ fileName: picked.fileName, bytes: picked.bytes });
        } else {
          await library.importPackBytes({ fileName: picked.fileName, bytes: picked.bytes });
        }
        void label;
      })();
    },
    [library],
  );

  /** 抽屉「粘贴长文」：落库成功后返回 true，表单自动收起。 */
  const handlePasteArticle = useCallback(
    (input: { readonly title: string; readonly content: string }) => library.importArticle(input),
    [library],
  );

  // 纯题包需要选书时：自动把抽屉打开到导入模式，让用户在列表里点一本书完成绑定。
  useEffect(() => {
    if (library.pendingBinding === null) {
      return;
    }
    sheetRef.current?.openImport(1);
  }, [library.pendingBinding]);

  // 衬线字体预载：等首帧 onLayout 之后的空闲窗口再做，避免挤占冷启动。
  useEffect(() => {
    if (boot === null) {
      return undefined;
    }
    const handle = InteractionManager.runAfterInteractions(() => {
      void preloadSkiaSerifTypeface();
    });
    return () => {
      handle.cancel();
    };
  }, [boot]);

  // 4 级物理返回键：面板 → 阅读器 → 单书详情 / 回今日 → 双击退出。
  useBackPriority(
    {
      createSheetOpen,
      readerPanelOpen,
      clubWelcomeOpen: clubWelcome,
      readerOpen: reader.session !== null,
      bookDetailOpen: detailBook !== null,
      activeTab,
      closeReaderPanel: () => readerRef.current?.closePanel() ?? false,
    },
    {
      closeOverlayOrPanel: () => {
        if (createSheetOpen) {
          sheetRef.current?.close();
          return true;
        }
        if (readerPanelOpen) {
          setReaderPanelOpen(false);
          return true;
        }
        if (clubWelcome) {
          setClubWelcome(false);
          return true;
        }
        return false;
      },
      exitReader: () => {
        readerRef.current?.requestExit();
      },
      closeBookDetail: () => {
        setDetailBook(null);
      },
      backToTodayTab: () => {
        setActiveTab('today');
      },
      promptExitAgain: () => {
        showPillToast({ message: '再按一次返回退出书见', kind: 'poke' });
      },
      exitApp: () => {
        BackHandler.exitApp();
      },
    },
  );

  const clubActive = activeTab === 'club' && !clubWelcome && detailBook === null;
  /** 内置示范书是否已在本地书房：决定训练页是否显示「查看原书依据」。 */
  const hasEvidenceBook = library.books.some((book) => book.id === PRACTICE_BOOK_ID);

  /** 今日书架：真实藏书前 4 本。 */
  const todayBooks = useMemo(
    () => library.books.slice(0, 4).map(toBookDetailItem),
    [library.books],
  );

  /** 抽屉里的纯题包绑定候选（含默认文案）。 */
  const pendingBindingForSheet = useMemo(() => {
    const pending = library.pendingBinding;
    if (pending === null) {
      return null;
    }
    return {
      packTitle: pending.outcome.packTitle,
      packVersion: pending.outcome.packVersion,
      fileName: pending.fileName,
      candidates: pending.outcome.candidates.map((candidate) => ({
        bookId: candidate.id,
        title: candidate.title,
        author: candidate.author,
        summary:
          candidate.chapterCount > 0
            ? `${candidate.chapterCount} 章 · ${candidate.paragraphCount} 段`
            : `纯题包 · ${candidate.questionCount} 题`,
      })),
    };
  }, [library.pendingBinding]);

  return (
    <ReducedMotionOverrideProvider forceReducedMotion={forceReducedMotion}>
      <View style={styles.root} onLayout={handleLayout}>
        {/* 状态栏单一来源：四页签姿态全部传 statusBarStyle={null}。
            阅读器打开期间随纸色联动（纸色主题自带 barStyle：white/warm → dark，night → light）；
            退出阅读器回到 Baize Folio 立即切回 light。 */}
        <StatusBar
          style={
            reader.session !== null
              ? readerPaperThemes[readerPaperKey].barStyle
              : 'light'
          }
        />
        <View style={styles.content}>
          {visitedTabs.has('today') ? (
            <TabPane active={activeTab === 'today'}>
              <TodayTab
                books={todayBooks}
                onOpenBook={(book) => {
                  handleOpenBook(book.bookId);
                }}
              />
            </TabPane>
          ) : null}
          {visitedTabs.has('library') ? (
            <TabPane active={activeTab === 'library'}>
              <LibraryTab
                books={library.books}
                onOpenBook={handleOpenBook}
                importJob={library.importJob}
                onCancelImport={library.cancelImport}
              />
            </TabPane>
          ) : null}
          {visitedTabs.has('practice') ? (
            <TabPane active={activeTab === 'practice'}>
              <PracticeTab
                onBack={handleBackToday}
                onOpenEvidence={handleOpenPracticeEvidence}
                hasEvidenceBook={hasEvidenceBook}
              />
            </TabPane>
          ) : null}
          {visitedTabs.has('club') ? (
            <TabPane active={activeTab === 'club'}>
              {/* ClubTab 在欢迎态也保持常驻挂载，欢迎页以 absoluteFill 覆盖层出现，保状态。 */}
              <ClubTab
                active={clubActive}
                clubUnread={clubUnread}
                onToggleUnread={handleToggleUnread}
                threeKeyNav={threeKeyNav}
                onToggleThreeKey={handleToggleThreeKey}
                onOpenWelcome={handleOpenWelcome}
                forceReducedMotion={forceReducedMotion}
                onToggleReducedMotion={handleToggleReducedMotion}
                onPoke={handlePoke}
                bottomInset={bottomInset}
                bootValue={bootValue}
                sqliteValue={sqliteValue}
              />
              {clubWelcome ? (
                <View style={StyleSheet.absoluteFill}>
                  <ClubWelcome onBack={handleBackToday} onLeave={handleCloseWelcome} />
                </View>
              ) : null}
            </TabPane>
          ) : null}
        </View>
        <BaizeTabBar
          activeTab={activeTab}
          onSelectTab={handleSelectTab}
          onPressCreate={handlePressCreate}
          clubUnread={clubUnread}
          variant={tabBarVariant}
          bottomInsetOverride={threeKeyNav ? THREE_KEY_NAV_INSET : undefined}
        />
        {/* 详情覆盖层盖住整页含底栏；抽屉仍在其上层。 */}
        {detailBook === null ? null : (
          <BookDetailOverlay
            book={detailBook}
            onClose={handleCloseDetail}
            onStartReading={handleStartReading}
            onStartPractice={handleStartPractice}
            onPaperThemeChange={handlePaperThemeChange}
            onSelectChapter={handleSelectChapter}
            onRequestPack={handleRequestPack}
          />
        )}
        {/* 阅读器：in-tree absoluteFill（非 Modal），位于单书详情之上、抽屉与胶囊之下。 */}
        {reader.session === null || reader.request === null ? null : (
          <BookReaderOverlay
            key={`${reader.session.bookId}-${
              reader.request.kind === 'chapter'
                ? `ch-${reader.request.chapterIndex}`
                : reader.request.kind === 'evidence'
                  ? `ev-${reader.request.chapterIndex}-${reader.request.paragraphIndex ?? 0}`
                  : 'continue'
            }`}
            ref={readerRef}
            session={reader.session}
            request={reader.request}
            mode={readerMode}
            onClose={reader.close}
            onPaperThemeChange={handleReaderPaperThemeChange}
            onPanelChange={setReaderPanelOpen}
            onHighlightsChanged={handleHighlightsChanged}
            onNavigateToSettings={handleNavigateToAiSettings}
          />
        )}
        {/* 抽屉挂在底栏之后：打开时遮罩盖住整页含底栏，关闭时 box-none 不挡触摸。 */}
        <MultiDetentSpringSheet
          ref={sheetRef}
          onCheckinNote={handleCheckinNote}
          onImportItemPress={handleImportItemPress}
          onPasteArticle={handlePasteArticle}
          importJob={library.importJob}
          onCancelImport={library.cancelImport}
          pendingBinding={pendingBindingForSheet}
          onBindPendingPackTo={(bookId) => {
            void library.bindPendingPackTo(bookId);
          }}
          onDismissPendingBinding={library.dismissPendingBinding}
          onSheetIndexChange={(index) => {
            setCreateSheetOpen(index >= 0);
          }}
        />
        {/* 灵动胶囊永远在最上层，不拦截下方点击。 */}
        <DynamicPillToast />
      </View>
    </ReducedMotionOverrideProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.baize,
  },
  content: {
    flex: 1,
  },
  detailOverlay: {
    backgroundColor: colors.baize,
  },
  scrollBody: {
    paddingBottom: 24,
  },
  importBanner: {
    marginBottom: 12,
  },
  shelfEmpty: {
    paddingHorizontal: 4,
    paddingVertical: 10,
    color: colors.ink3,
  },
  sectionGap: {
    paddingTop: 10,
  },
  shelfSectionGap: {
    paddingTop: 6,
  },
  sectionDivider: {
    marginVertical: 14,
  },
  rowGroup: {
    paddingTop: 4,
  },
  friendRow: {
    flexDirection: 'row',
  },
  friendCell: {
    flex: 1,
    alignItems: 'center',
  },
  friendName: {
    marginTop: 8,
    color: colors.ink,
  },
  friendMeta: {
    marginTop: 2,
    color: colors.ink3,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingVertical: 6,
  },
  summaryLeft: {
    flexShrink: 1,
    rowGap: 2,
  },
  summaryCaption: {
    color: colors.ink3,
  },
  summaryDivider: {
    marginVertical: 8,
  },
  leaderboardList: {
    rowGap: 0,
  },
  leaderboardRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
  },
  leaderboardBody: {
    flex: 1,
  },
  leaderboardName: {
    color: colors.ink,
  },
  leaderboardMeta: {
    marginTop: 2,
    color: colors.ink3,
  },
  milestonePanel: {
    alignItems: 'center',
    paddingVertical: 4,
  },
  cardEyebrow: {
    color: colors.ink3,
  },
  modeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  cardPrompt: {
    marginTop: 8,
    marginBottom: 16,
    fontSize: 20,
    lineHeight: 27,
    color: colors.ink,
  },
  cardDivider: {
    marginHorizontal: -20,
  },
  optionList: {
    paddingTop: 6,
    rowGap: 8,
  },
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
  optionCorrect: {
    backgroundColor: colors.correctOptionTint,
  },
  optionWrong: {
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
  hintWell: {
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  hintText: {
    color: colors.ink2,
  },
  feedback: {
    marginTop: 14,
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
  practiceBottom: {
    rowGap: 8,
  },
  evidenceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    paddingHorizontal: 16,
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
    color: colors.onBaize2,
  },
  evidenceInCardHint: {
    marginTop: 10,
  },
  probeRow: {
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
  },
  probeBody: {
    flex: 1,
  },
  probeTitle: {
    color: colors.ink,
  },
  probeCaption: {
    marginTop: 3,
    color: colors.ink2,
  },
  probeEyebrow: {
    color: colors.ink3,
  },
  pressed: {
    opacity: 0.7,
  },
  trailingMeta: {
    color: colors.ink3,
  },
  welcomeBody: {
    flex: 1,
    paddingHorizontal: 24,
  },
  welcomeEyebrow: {
    color: colors.onBaize3,
  },
  welcomeLine: {
    marginTop: 14,
    color: colors.onBaize,
  },
  welcomeSubtitle: {
    marginTop: 10,
    color: colors.onBaize2,
  },
  welcomeCovers: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 18,
  },
  welcomeLink: {
    marginTop: 14,
    alignItems: 'center',
  },
  blank: {
    flex: 1,
    backgroundColor: colors.baize,
  },
});
