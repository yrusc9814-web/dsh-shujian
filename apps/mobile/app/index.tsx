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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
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
import type { PosterHue, PosterMotif } from '@glint/core';

import { lockBootTiming, type BootTiming } from '../src/probe/boot-timing';
import { runSqliteWalProbe, type SqliteProbeResult } from '../src/probe/sqlite';
import { round1 } from '../src/probe/stats';
import {
  BaizeTabBar,
  CheckRing,
  Chip,
  DateTile,
  DynamicPillToast,
  FactTrio,
  FeltBar,
  FeltTitleBlock,
  FigureTrio,
  FreeCard,
  FullBaizeScreen,
  GridToListLayoutMorph,
  GlyphTile,
  Hairline,
  InsetCover,
  KeyCapsule,
  MultiDetentSpringSheet,
  Portrait,
  PosterCover,
  QuietCapsule,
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
  InkDropThemeFlip,
  MotionBlurRollingCounter,
  ObsidianMilestoneBadge3D,
  showPillToast,
} from '../src/components';
import type {
  ArcCardDeckFanPickerHandle,
  BaizeTabSlotKey,
  MultiDetentSpringSheetHandle,
  ShelfMorphBook,
  VinylShelfBook,
} from '../src/components';
import {
  colors,
  radii,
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

/** 书架夹具：书封色相与纹样覆盖 6 种 motif、8 组 hue。 */
interface BookFixture {
  readonly id: string;
  readonly title: string;
  readonly caption: string;
  readonly progress: number;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
}

const BOOKS: readonly BookFixture[] = [
  { id: 'shan-yue-ji', title: '山月记', caption: '读了 86 页', progress: 0.62, hue: 'orange', motif: 'overlapping_discs' },
  { id: 'ren-jian-cao-mu', title: '人间草木', caption: '读完 2 遍', progress: 1, hue: 'leaf', motif: 'leaf_fan' },
  { id: 'bian-cheng', title: '边城', caption: '已读 42 页', progress: 0.28, hue: 'cobalt', motif: 'stacked_bars' },
  { id: 'bei-ying', title: '背影', caption: '读完 1 遍', progress: 1, hue: 'plum', motif: 'compass_star' },
  { id: 'ya-she-xiao-pin', title: '雅舍小品', caption: '读了 31 页', progress: 0.44, hue: 'yellow', motif: 'arch_window' },
  { id: 'wei-cheng', title: '围城', caption: '读了 18 页', progress: 0.15, hue: 'rose', motif: 'diagonal_ribbon' },
  { id: 'yue-xia-xiao-jing', title: '月下小景', caption: '读了 55 页', progress: 0.7, hue: 'pink', motif: 'overlapping_discs' },
  { id: 'deng-xia-man-bi', title: '灯下漫笔', caption: '读完 3 遍', progress: 1, hue: 'mint', motif: 'arch_window' },
];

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
    prompt: '「乡」字的本义更接近下面哪一项？',
    hint: '想想古代两人对坐共食的画面。',
    options: ['城镇，有人围墙聚居', '乡野，两人相对共食', '方向，朝向自己的家'],
    answer: 1,
  },
  {
    prompt: '「学而时习之」的「习」本义是什么？',
    hint: '「习」的本字与鸟有关。',
    options: ['复习旧课', '小鸟练飞', '养成习惯'],
    answer: 1,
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
  readonly books: readonly BookFixture[];
  readonly onSelect: (book: BookFixture) => void;
}): React.JSX.Element {
  const { width } = useWindowDimensions();
  const shelf = resolveShelfLayout(width);
  const rows = useMemo(() => {
    const chunks: BookFixture[][] = [];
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
              key={book.id}
              bookId={book.id}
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

/** 书房的布局形变夹具：直接复用书架书目，避免两套数据漂移。 */
const SHELF_MORPH_BOOKS: readonly ShelfMorphBook[] = BOOKS.map((book) => ({
  bookId: book.id,
  title: book.title,
  progress: book.progress,
  caption: book.caption,
  hue: book.hue,
  motif: book.motif,
}));

/** 阅读器纸色预览的节选：按书目给出家喻户晓的一句，缺省回落到首册金句。 */
const READER_EXCERPTS: Readonly<Record<string, string>> = {
  'shan-yue-ji': '我生怕自己并非明珠，故不敢刻苦琢磨；又半信自己是块美玉，故不肯与瓦砾为伍。',
  'ren-jian-cao-mu': '如果你来访我，我不在，请和我门外的花坐一会儿。',
  'bian-cheng': '这个人也许永远不回来了，也许明天回来！',
  'bei-ying': '我与父亲不相见已二年余了，我最不能忘记的是他的背影。',
  'ya-she-xiao-pin': '雅舍最宜月夜，地势较高，得月较先。',
  'wei-cheng': '婚姻是一座围城，城外的人想进去，城里的人想出来。',
  'yue-xia-xiao-jing': '月光如流水一般，静静地泻在这一片叶子和花上。',
  'deng-xia-man-bi': '我们自古以来，就有埋头苦干的人，有拼命硬干的人。',
};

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
  onOpenBook,
}: {
  readonly onOpenBook: (book: BookFixture) => void;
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
        />
        {/* 红心收藏：静息零 Skia 画布，点击迸发 600ms 橙黄粒子后画布自动卸载 */}
        <View style={styles.insightLikeRow}>
          <View style={styles.insightLikeText}>
            <SansText variant="meta" style={styles.insightLikeCaption}>
              {insightLiked ? '这句已收进喜欢的句子' : '喜欢这一句，就点一颗心'}
            </SansText>
          </View>
          <HeartParticleSprayBurst
            active={insightLiked}
            label={insightLiked ? '取消喜欢这句' : '喜欢这句'}
            onToggle={handleToggleInsightLike}
          />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead title="书架" count="四册" />
        <View style={styles.sectionGap}>
          <ShelfGrid books={BOOKS.slice(0, 4)} onSelect={onOpenBook} />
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

/** 书房页：SheetBar + 全量书架 + 单书详情（大封面 / InsetCover / FactTrio / 双操作）。 */
function LibraryTab({
  selectedBook,
  onSelectBook,
}: {
  readonly selectedBook: BookFixture;
  readonly onSelectBook: (book: BookFixture) => void;
}): React.JSX.Element {
  const selectedIndex = BOOKS.findIndex((book) => book.id === selectedBook.id);
  const handleNext = useCallback(() => {
    const next = BOOKS[(selectedIndex + 1) % BOOKS.length];
    if (next !== undefined) {
      onSelectBook(next);
    }
  }, [onSelectBook, selectedIndex]);

  /** 详单/海报架点选：按 bookId 找回夹具后交给统一选中回调。 */
  const handleSelectMorphBook = useCallback(
    (bookId: string) => {
      const book = BOOKS.find((item) => item.id === bookId);
      if (book !== undefined) {
        onSelectBook(book);
      }
    },
    [onSelectBook],
  );

  /** 3D 书架初始焦点：对齐当前单书预览在前 8 本夹具里的位置。 */
  const shelfInitialIndex = Math.max(0, selectedIndex);

  /** 3D 书架焦点跨册：命中前 8 本夹具时同步下方单书预览。 */
  const handleVinylFocus = useCallback(
    (book: VinylShelfBook) => {
      const matched = BOOKS.find((item) => item.id === book.bookId);
      if (matched !== undefined) {
        onSelectBook(matched);
      }
    },
    [onSelectBook],
  );

  /** 3D 书架点按：前 8 本打开详情，其余 12 本给出灵动胶囊反馈。 */
  const handleVinylSelect = useCallback(
    (book: VinylShelfBook) => {
      const matched = BOOKS.find((item) => item.id === book.bookId);
      if (matched !== undefined) {
        onSelectBook(matched);
        return;
      }
      showPillToast({
        message: `已选中《${book.title}》，这本书的详情还在整理`,
        kind: 'score',
      });
    },
    [onSelectBook],
  );

  /** 阅读器纸色切换回执：只播报局部纸色，不改全局主题。 */
  const handlePaperThemeChange = useCallback((key: ReaderPaperKey) => {
    const label = key === 'white' ? '纯白' : key === 'warm' ? '暖米' : '夜读';
    showPillToast({
      message: `阅读器纸色已切到${label}，只作用于这枚预览卡`,
      kind: 'checkin',
    });
  }, []);

  return (
    <SheetLedScreen
      bottomGap={0}
      contentPadding="feed"
      sheetBar={
        <SheetBar
          title="书房"
          trailing={
            <RoundKey
              icon={Compass}
              accessibilityLabel="浏览分类"
              onPress={handleNext}
            />
          }
        />
      }
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollBody}>
        <SectionHead
          title="透视巡礼 · 二十册"
          count="二十册"
          subtitle="横向拖动书架换册，轻点中心书封翻开；两侧书封可轻点居中。"
        />
        <View style={styles.shelfSectionGap}>
          <Vinyl3dPerspectiveShelf
            initialIndex={shelfInitialIndex}
            onFocusChange={handleVinylFocus}
            onSelectBook={handleVinylSelect}
          />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead title="全部藏书" count="八册" />
        <View style={styles.sectionGap}>
          <GridToListLayoutMorph
            books={SHELF_MORPH_BOOKS}
            onSelectBook={handleSelectMorphBook}
          />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead
          title="单书预览"
          action={<TextLink label="换一本" onPress={handleNext} />}
        />
        <View style={styles.detailRow}>
          <PosterCover
            bookId={selectedBook.id}
            width={132}
            title={selectedBook.title}
            hue={selectedBook.hue}
            motif={selectedBook.motif}
            showCoverTitle
          />
          <View style={styles.detailBody}>
            <SerifText variant="name" numberOfLines={1} style={styles.detailTitle}>
              {selectedBook.title}
            </SerifText>
            <SansText variant="meta" numberOfLines={2} style={styles.detailMeta}>
              {selectedBook.caption} · 共 210 页
            </SansText>
            <SansText variant="caption" style={styles.detailIntro}>
              从上次停下的那一段接着读，读到今夜收灯。
            </SansText>
          </View>
        </View>
        <View style={styles.insetRow}>
          <InsetCover
            bookId={selectedBook.id}
            width={76}
            hue={selectedBook.hue}
            motif={selectedBook.motif}
            tiltDeg={-4}
          />
          <SansText variant="caption" style={styles.insetNote}>
            白边与唯一投影只属于这一枚压在纸上的小书封。
          </SansText>
        </View>
        <Hairline style={styles.sectionDivider} />
        {/* PO-2 局部作用域：纸色只作用于这枚阅读器预览卡，外围仍是台呢 + 白纸 */}
        <SectionHead
          title="护眼纸色预览"
          count="局部三档"
          subtitle="纯白 / 暖米 / 夜读三档只改这一枚阅读卡；切换走双层交叉淡化，没有一帧露白。"
        />
        <View style={styles.sectionGap}>
          <InkDropThemeFlip
            eyebrow="读者文摘"
            chapterTitle={selectedBook.title}
            excerpt={READER_EXCERPTS[selectedBook.id] ?? DAILY_INSIGHT.quote}
            source={`${selectedBook.title} · 节选`}
            onThemeChange={handlePaperThemeChange}
          />
        </View>
        <Hairline style={styles.sectionDivider} />
        <FactTrio
          items={[
            { value: '210', label: '全书页数' },
            { value: '62%', label: '当前进度' },
            { value: '4', label: '我的笔记' },
          ]}
        />
        <View style={styles.actionStack}>
          <KeyCapsule label="继续阅读" onPress={handleNext} />
          <QuietCapsule label="直接刷题" onPress={handleNext} />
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
 */
function PracticeTab({
  onBack,
}: {
  readonly onBack: () => void;
}): React.JSX.Element {
  const [mode, setMode] = useState<PracticeMode>('deck');
  const [deckFlipped, setDeckFlipped] = useState(false);
  const deckRef = useRef<ArcCardDeckFanPickerHandle>(null);
  const [questionIndex, setQuestionIndex] = useState(0);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [hintVisible, setHintVisible] = useState(false);

  const question = QUESTIONS[questionIndex % QUESTIONS.length] ?? QUESTIONS[0];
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

  if (question === undefined) {
    return <View style={styles.blank} />;
  }

  return (
    <TableScreen
      bottomGap={0}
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
      bottomPanel={<KeyCapsule label={primaryLabel} onPress={handlePrimaryAction} />}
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
      <Portrait name={row.name} hue={row.hue} size={38} />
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
 * 积分榜面板：顶部一枚大号滚轮总分（唯一 Canvas）+ 加分按钮，
 * 下方六行亲友榜每行用零 Skia 的行内数字。
 */
function LeaderboardPanel({
  rows,
  likedNames,
  onAddScore,
  onLike,
}: {
  readonly rows: readonly LeaderboardRow[];
  readonly likedNames: readonly string[];
  readonly onAddScore: () => void;
  readonly onLike: (name: string, nextActive: boolean) => void;
}): React.JSX.Element {
  const me = rows[0];
  return (
    <View>
      <FreeCard style={styles.leaderboardHead}>
        <SansText variant="eyebrow" style={styles.leaderboardEyebrow}>
          MY WEEKLY SCORE
        </SansText>
        <View style={styles.leaderboardScoreRow}>
          <MotionBlurRollingCounter
            value={me?.score ?? 0}
            unitLabel="分"
            fontSize={36}
          />
        </View>
        <View style={styles.leaderboardAction}>
          <KeyCapsule label="记一次共读 +5 分" onPress={onAddScore} />
        </View>
      </FreeCard>
      <View style={styles.leaderboardList}>
        {rows.slice(1).map((row) => (
          <LeaderboardRowItem
            key={row.name}
            row={row}
            liked={likedNames.includes(row.name)}
            onLike={(nextActive) => {
              onLike(row.name, nextActive);
            }}
          />
        ))}
      </View>
    </View>
  );
}

/** 里程碑面板：一枚深森绿烫金折面徽章（唯一 Canvas）+ 外部中文标题。 */
function MilestonePanel(): React.JSX.Element {
  return (
    <FreeCard style={styles.milestoneCard}>
      <ObsidianMilestoneBadge3D surface="paper" />
      <SansText variant="caption" style={styles.milestoneNote}>
        十二天里没有断过一次打卡，这枚徽章先在结算页预览。
      </SansText>
    </FreeCard>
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

/** 书院常态：SplitScreen + 亲友 + 共读打卡日历 + 展台开关 + 探针收纳。 */
function ClubTab({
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
          subtitle="周历只看这一周，月历摊开整月；点按任意日期即可打卡。"
        />
        <View style={styles.sectionGap}>
          <CalendarWeekMonthMorph onToggleDay={handleToggleDay} />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead
          title="本周共读积分榜"
          count="六位亲友"
          subtitle="顶部一枚大号滚轮数字只在加分时纵向滚动并带方向性模糊；下方每行数字是纯 RN 文本，列表里没有任何 Skia 画布。"
        />
        <View style={styles.sectionGap}>
          <LeaderboardPanel
            rows={leaderboard}
            likedNames={likedNames}
            onAddScore={handleAddScore}
            onLike={handleLike}
          />
        </View>
        <Hairline style={styles.sectionDivider} />
        <SectionHead
          title="共读里程碑徽章"
          count="十二日"
          subtitle="深森绿折面 + 烫金双环；横向或纵向轻拂会带动轻微视差与一道金属高光，点按也能扫一次。"
        />
        <View style={styles.sectionGap}>
          <MilestonePanel />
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
    <FullBaizeScreen bottomGap={0}>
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

/** 书架与详情夹具的首册：常量非空，读取时用显式兜底避免 undefined。 */
const FIRST_BOOK: BookFixture = BOOKS[0] ?? {
  id: 'shan-yue-ji',
  title: '山月记',
  caption: '读了 86 页',
  progress: 0.62,
  hue: 'orange',
  motif: 'overlapping_discs',
};

/** 五个可停留页签的渲染分派。 */
function renderTab(
  activeTab: BaizeTabSlotKey,
  options: {
    readonly selectedBook: BookFixture;
    readonly clubUnread: boolean;
    readonly threeKeyNav: boolean;
    readonly bottomInset: number;
    readonly bootValue: string;
    readonly sqliteValue: string;
    readonly onOpenBook: (book: BookFixture) => void;
    readonly onBackToday: () => void;
    readonly onToggleUnread: () => void;
    readonly onToggleThreeKey: () => void;
    readonly onOpenWelcome: () => void;
    readonly forceReducedMotion: boolean;
    readonly onToggleReducedMotion: () => void;
    readonly onPoke: () => void;
  },
): React.JSX.Element {
  switch (activeTab) {
    case 'today':
      return <TodayTab onOpenBook={options.onOpenBook} />;
    case 'library':
      return <LibraryTab selectedBook={options.selectedBook} onSelectBook={options.onOpenBook} />;
    case 'practice':
      return <PracticeTab onBack={options.onBackToday} />;
    case 'club':
      return (
        <ClubTab
          clubUnread={options.clubUnread}
          onToggleUnread={options.onToggleUnread}
          threeKeyNav={options.threeKeyNav}
          onToggleThreeKey={options.onToggleThreeKey}
          onOpenWelcome={options.onOpenWelcome}
          forceReducedMotion={options.forceReducedMotion}
          onToggleReducedMotion={options.onToggleReducedMotion}
          onPoke={options.onPoke}
          bottomInset={options.bottomInset}
          bootValue={options.bootValue}
          sqliteValue={options.sqliteValue}
        />
      );
  }
}

export default function ShowcaseScreen(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const [activeTab, setActiveTab] = useState<BaizeTabSlotKey>('today');
  const [selectedBook, setSelectedBook] = useState<BookFixture>(FIRST_BOOK);
  const [clubUnread, setClubUnread] = useState(true);
  const [threeKeyNav, setThreeKeyNav] = useState(false);
  const [clubWelcome, setClubWelcome] = useState(false);
  const [forceReducedMotion, setForceReducedMotion] = useState(false);
  const sheetRef = useRef<MultiDetentSpringSheetHandle>(null);
  const [boot, setBoot] = useState<BootTiming | null>(null);
  const [sqlite, setSqlite] = useState<SqliteProbeResult | null>(null);
  const [sqliteRunning, setSqliteRunning] = useState(true);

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

  const handleOpenBook = useCallback((book: BookFixture) => {
    setSelectedBook(book);
    setActiveTab('library');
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

  /** 抽屉保存打卡：联动顶部灵动胶囊。 */
  const handleCheckinNote = useCallback((note: string) => {
    showPillToast({
      message:
        note.length === 0
          ? '已记下今日书见于行 · 空白的也算数'
          : `已记下今日书见于行：${note}`,
      kind: 'checkin',
      points: '+5',
    });
  }, []);

  /** 抽屉导入条目：统一给出「已开始准备」的胶囊反馈。 */
  const handleImportItemPress = useCallback((label: string) => {
    showPillToast({
      message: `已选择：${label}，正在等你放入内容`,
      kind: 'score',
    });
  }, []);

  const showClubWelcome = activeTab === 'club' && clubWelcome;
  const tabContent = showClubWelcome ? (
    <ClubWelcome onBack={handleBackToday} onLeave={handleCloseWelcome} />
  ) : (
    renderTab(activeTab, {
      selectedBook,
      clubUnread,
      threeKeyNav,
      bottomInset,
      bootValue,
      sqliteValue,
      forceReducedMotion,
      onOpenBook: handleOpenBook,
      onBackToday: handleBackToday,
      onToggleUnread: handleToggleUnread,
      onToggleThreeKey: handleToggleThreeKey,
      onOpenWelcome: handleOpenWelcome,
      onToggleReducedMotion: handleToggleReducedMotion,
      onPoke: handlePoke,
    })
  );

  return (
    <ReducedMotionOverrideProvider forceReducedMotion={forceReducedMotion}>
      <View style={styles.root} onLayout={handleLayout}>
        <View style={styles.content}>{tabContent}</View>
        <BaizeTabBar
          activeTab={activeTab}
          onSelectTab={handleSelectTab}
          onPressCreate={handlePressCreate}
          clubUnread={clubUnread}
          variant={tabBarVariant}
          bottomInsetOverride={threeKeyNav ? THREE_KEY_NAV_INSET : undefined}
        />
        {/* 抽屉挂在底栏之后：打开时遮罩盖住整页含底栏，关闭时 box-none 不挡触摸。 */}
        <MultiDetentSpringSheet
          ref={sheetRef}
          onCheckinNote={handleCheckinNote}
          onImportItemPress={handleImportItemPress}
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
  scrollBody: {
    paddingBottom: 24,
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
  insightLikeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    marginTop: 6,
  },
  insightLikeText: {
    flex: 1,
  },
  insightLikeCaption: {
    color: colors.ink3,
  },
  leaderboardHead: {
    alignItems: 'flex-start',
  },
  leaderboardEyebrow: {
    color: colors.ink3,
  },
  leaderboardScoreRow: {
    marginTop: 8,
  },
  leaderboardAction: {
    alignSelf: 'stretch',
    marginTop: 14,
  },
  leaderboardList: {
    marginTop: 10,
    rowGap: 2,
  },
  leaderboardRow: {
    minHeight: 56,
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
  milestoneCard: {
    alignItems: 'center',
  },
  milestoneNote: {
    marginTop: 12,
    textAlign: 'center',
    color: colors.ink2,
  },
  detailRow: {
    flexDirection: 'row',
    columnGap: 16,
    paddingTop: 14,
  },
  detailBody: {
    flex: 1,
  },
  detailTitle: {
    color: colors.ink,
  },
  detailMeta: {
    marginTop: 3,
    color: colors.ink2,
  },
  detailIntro: {
    marginTop: 10,
    color: colors.ink2,
  },
  insetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 14,
    marginTop: 18,
  },
  insetNote: {
    flex: 1,
    color: colors.ink2,
  },
  actionStack: {
    marginTop: 22,
    rowGap: 10,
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
