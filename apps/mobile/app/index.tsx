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
import { Compass } from 'lucide-react-native';
import Animated, {
  runOnJS,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import { lockBootTiming, type BootTiming } from '../src/probe/boot-timing';
import { runSqliteWalProbe, type SqliteProbeResult } from '../src/probe/sqlite';
import { round1 } from '../src/probe/stats';
import { pickImportFile } from '../src/library/file-picker';
import { useLibrary, type SaveCheckinShareChoice } from '../src/library/use-library';
import { BookReaderOverlay } from '../src/reader/BookReaderOverlay';
import type { BookReaderOverlayHandle } from '../src/reader/BookReaderOverlay';
import { useReader } from '../src/reader/use-reader';
import { resolveReaderMode } from '../src/reader/reader-state';
import {
  PracticeTab,
  type PracticeEvidenceTargetLike,
  type PracticeLaunchRequest,
  type PracticeTabHandle,
} from '../src/practice/practice-tab';
import { TodayTab } from '../src/today';
import { FavoriteQuotesOverlay } from '../src/favorites';
import {
  closeFavoritesState,
  type FavoritesOrigin,
} from '../src/navigation/favorites-return';
import { shouldIgnoreCreatePress } from '../src/components/motion/sheet-guards';
import { SettingsOverlay, type SettingsInitialSection } from '../src/settings';
import { ClubAdminOverlay, ClubTabView, SprintQuizOverlay } from '../src/club';
import type { SprintQuizOverlayHandle } from '../src/club';
import { expoSecureSecretStore } from '../src/ai';
import { getMobileDatabase } from '../src/db/init';
import {
  bindLatestCheckinBook,
  hasLocalCheckinSince,
  localDateOf,
} from '../src/db/checkin-store';
import { syncClubNow } from '../src/sync';
import type { CloudPackViewItem, CloudPacksStatus } from '../src/library/types';
import { useBackPriority } from '../src/navigation/back-priority';
import {
  toBookDetailItem,
  toShelfMorphBook,
  toVinylShelfBook,
  withBookDetail,
} from '../src/library/view-model';
import { getErrorCopy } from '@glint/core';
import type { BookRemovalPreview, LibraryBookSummary } from '../src/db';
import {
  BaizeTabBar,
  BookDetailContent,
  DynamicPillToast,
  FullBaizeScreen,
  GridToListLayoutMorph,
  Hairline,
  ImportProgressCard,
  Chip,
  InsetCover,
  KeyCapsule,
  MultiDetentSpringSheet,
  ReducedMotionOverrideProvider,
  RoundKey,
  SectionHead,
  SheetBar,
  SheetLedScreen,
  StateRow,
  TextLink,
  Vinyl3dPerspectiveShelf,
  preloadSkiaSerifTypeface,
  showPillToast,
} from '../src/components';
import type {
  BaizeTabSlotKey,
  BookDetailItem,
  MultiDetentSpringSheetHandle,
  SheetImportJob,
  SheetImportKind,
  VinylShelfBook,
} from '../src/components';
import {
  colors,
  readerPaperThemes,
  resolveResponsiveTypography,
  SansText,
  SerifText,
} from '../src/theme';
import type { ReaderPaperKey } from '../src/theme';

/** 模拟经典三键导航时的底部安全区高度（dp）。 */
const THREE_KEY_NAV_INSET = 48;


/** 探针入口：保留 M0-4 的三个专项页。 */
interface ProbeEntry {
  readonly href: '/reader-probe' | '/safe-area-probe' | '/sheet-probe';
  readonly title: string;
  readonly caption: string;
}

const PROBE_ENTRIES: readonly ProbeEntry[] = [
  {
    href: '/reader-probe',
    title: '阅读负载与墨滴',
    caption: '2 万字中文 · 思源宋体 · Skia 快照连测',
  },
  {
    href: '/safe-area-probe',
    title: '全面屏安全区',
    caption: 'targetSdk 36 · edge-to-edge 四向 insets',
  },
  {
    href: '/sheet-probe',
    title: '多档抽屉',
    caption: 'BottomSheet v5 · 键盘避让 · 返回键',
  },
];



/** 书房页：真实藏书 3D 透视书架 + 海报架/详单形变 + 非阻塞导入进度卡 + 书院云端书包。 */
function LibraryTab({
  books,
  onOpenBook,
  importJob,
  onCancelImport,
  cloudPacks,
  cloudPacksStatus,
  cloudPacksError,
  hasClubSession,
  downloadingPackId,
  onRefreshCloudPacks,
  onDownloadCloudPack,
}: {
  readonly books: readonly LibraryBookSummary[];
  readonly onOpenBook: (bookId: string) => void;
  readonly importJob: SheetImportJob | null;
  readonly onCancelImport: () => void;
  readonly cloudPacks: readonly CloudPackViewItem[];
  readonly cloudPacksStatus: CloudPacksStatus;
  readonly cloudPacksError: string | null;
  readonly hasClubSession: boolean;
  readonly downloadingPackId: string | null;
  readonly onRefreshCloudPacks: () => void;
  readonly onDownloadCloudPack: (packId: string) => void;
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

  /** 云书包下载 / 升级点按：下载中直接忽略，避免重复提交与并发冲突。 */
  const handleCloudPackAction = useCallback(
    (packId: string) => {
      if (downloadingPackId !== null) {
        return;
      }
      onDownloadCloudPack(packId);
    },
    [downloadingPackId, onDownloadCloudPack],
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
        {hasClubSession ? (
          <>
            {/* 已绑定书院：云端书包清单（未绑定时不渲染，书房保持原样）。 */}
            <SectionHead
              title="书院云端书包"
              count={cloudPacksStatus === 'ready' ? `${cloudPacks.length} 本` : undefined}
              action={<Chip label="刷新" onPress={onRefreshCloudPacks} />}
            />
            <View style={styles.cloudPacksSection}>
              {cloudPacksStatus === 'error' ? (
                <SansText variant="meta" style={styles.cloudPackError}>
                  {cloudPacksError ?? '暂时没连上书院云端，稍后点刷新试试'}
                </SansText>
              ) : null}
              {cloudPacksStatus === 'loading' && cloudPacks.length === 0 ? (
                <SansText variant="meta" style={styles.cloudPackNotice}>
                  正在获取书院云端书包清单…
                </SansText>
              ) : null}
              {cloudPacksStatus === 'ready' && cloudPacks.length === 0 ? (
                <SansText variant="meta" style={styles.cloudPackNotice}>
                  书院云端还没有发布书包
                </SansText>
              ) : null}
              {cloudPacks.map((item) => {
                const packId = item.entry.packId;
                const isDownloading = downloadingPackId === packId;
                const metaParts = [item.entry.author, item.metaLabel];
                if (
                  item.status === 'update_available' &&
                  item.versionTransitionLabel !== null &&
                  item.versionTransitionLabel.length > 0
                ) {
                  metaParts.push(item.versionTransitionLabel);
                }
                const meta = metaParts.filter((part) => part.length > 0).join(' · ');
                const cover = (
                  <InsetCover bookId={packId} width={38} title={item.entry.title} />
                );
                const localBookId = item.localBookId;
                if (item.status === 'installed') {
                  return (
                    <StateRow
                      key={packId}
                      title={item.entry.title}
                      meta={meta}
                      leading={cover}
                      trailing={
                        <Chip label={`已装 v${item.entry.packVersion}`} />
                      }
                      onPress={
                        localBookId === null
                          ? undefined
                          : () => {
                              onOpenBook(localBookId);
                            }
                      }
                    />
                  );
                }
                const isUpdate = item.status === 'update_available';
                const actionLabel = isUpdate
                  ? isDownloading
                    ? '升级中…'
                    : `升级 v${item.entry.packVersion}`
                  : isDownloading
                    ? '下载中…'
                    : '下载';
                return (
                  <StateRow
                    key={packId}
                    title={item.entry.title}
                    meta={meta}
                    leading={cover}
                    trailing={
                      <Chip
                        label={actionLabel}
                        selected={isUpdate}
                        onPress={() => {
                          handleCloudPackAction(packId);
                        }}
                      />
                    }
                  />
                );
              })}
            </View>
            <Hairline style={styles.sectionDivider} />
          </>
        ) : null}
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
          </Pressable>
        </Link>
      ))}
    </View>
  );
}


/** 书院欢迎态：全台呢铺满，唯一实心键反转为白底墨字。 */
function ClubWelcome({
  onBack,
  onLeave,
  onOpenSettings,
}: {
  readonly onBack: () => void;
  readonly onLeave: () => void;
  readonly onOpenSettings: () => void;
}): React.JSX.Element {
  const { width } = useWindowDimensions();
  const welcome = resolveResponsiveTypography(width).welcome;
  return (
    <FullBaizeScreen bottomGap={0} statusBarStyle={null}>
      <View style={styles.welcomeBody}>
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
        <View style={styles.welcomeLink}>
          <TextLink label="加入书院" surface="felt" onPress={onOpenSettings} />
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
  onPreviewBookRemoval,
  onDeleteBook,
}: {
  readonly book: BookDetailItem;
  readonly onClose: () => void;
  readonly onStartReading: (book: BookDetailItem) => void;
  readonly onStartPractice: (book: BookDetailItem) => void;
  readonly onPaperThemeChange: (key: ReaderPaperKey) => void;
  readonly onSelectChapter?: (book: BookDetailItem, chapterIndex: number) => void;
  readonly onRequestPack?: (book: BookDetailItem) => void;
  readonly onPreviewBookRemoval: (bookId: string) => Promise<BookRemovalPreview | null>;
  readonly onDeleteBook: (preview: BookRemovalPreview, options: { unshareClubHighlights?: boolean }) => Promise<boolean>;
}): React.JSX.Element {
  const opacity = useSharedValue(0);
  const closingRef = useRef(false);
  const removingRef = useRef(false);
  const removalPreviewRef = useRef<BookRemovalPreview | null>(null);
  const previewRemoval = useCallback(async () => {
    if (closingRef.current) {
      return null;
    }
    const preview = await onPreviewBookRemoval(book.bookId);
    if (closingRef.current) {
      return null;
    }
    removalPreviewRef.current = preview;
    return preview;
  }, [book.bookId, onPreviewBookRemoval]);
  const confirmRemoval = useCallback(async (options: { unshareClubHighlights?: boolean }) => {
    const preview = removalPreviewRef.current;
    if (closingRef.current || removingRef.current || preview?.bookId !== book.bookId) {
      return false;
    }
    removingRef.current = true;
    try {
      return await onDeleteBook(preview, options);
    } finally {
      removingRef.current = false;
    }
  }, [book.bookId, onDeleteBook]);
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
    if (closingRef.current || removingRef.current) {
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
    <Animated.View
      collapsable={false}
      style={[StyleSheet.absoluteFill, styles.detailOverlay, { opacity }]}
    >
      <BookDetailContent
        book={book}
        onBack={close}
        onStartReading={onStartReading}
        onStartPractice={onStartPractice}
        onPaperThemeChange={onPaperThemeChange}
        onSelectChapter={onSelectChapter}
        onRequestPack={onRequestPack}
        onPreviewBookRemoval={previewRemoval}
        onDeleteBook={confirmRemoval}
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
  /** 冲榜赛答题层句柄：物理返回先走 requestClose（答题中弹确认，绝不直接作废）。 */
  const sprintQuizRef = useRef<SprintQuizOverlayHandle>(null);
  const [boot, setBoot] = useState<BootTiming | null>(null);
  const [sqlite, setSqlite] = useState<SqliteProbeResult | null>(null);
  const [sqliteRunning, setSqliteRunning] = useState(true);
  /** 训练场命令式句柄：设置页保存/清除 AI Key 后立即刷新 key 状态（无需重启）。 */
  const practiceRef = useRef<PracticeTabHandle>(null);
  /** 今日页刷新令牌：收藏 / 打卡 / 阅读进度变化后递增，驱动 TodayTab 重读本机快照。 */
  const [todayRefreshToken, setTodayRefreshToken] = useState(0);
  /** 今日页内联打卡回看面板是否展开（问题 9：接入物理返回键优先级）。 */
  const [todayCheckinOpen, setTodayCheckinOpen] = useState(false);
  /** 宿主请求收起今日页打卡表单的令牌（递增一次 = 收起表单 + 收键盘）。 */
  const [todayCheckinCloseToken, setTodayCheckinCloseToken] = useState(0);
  /** 设置页覆盖层（层级高于阅读器与单书详情，返回键只关它）。 */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 设置页打开时直达的区块（`'club'` = 书院页「去设置页加入书院」）。 */
  const [settingsInitialSection, setSettingsInitialSection] =
    useState<SettingsInitialSection | null>(null);
  /** 书院管理页覆盖层（设置页内的子页面，层级高于设置页、低于新建抽屉）。 */
  const [clubAdminOpen, setClubAdminOpen] = useState(false);
  /** 周末限时冲榜赛全屏答题层：保存当前 sprintId（null = 关闭）。 */
  const [sprintQuizId, setSprintQuizId] = useState<string | null>(null);
  /** 书院页数据刷新令牌（加入 / 登出 / 管理动作后递增）。 */
  const [clubRefreshToken, setClubRefreshToken] = useState(0);
  /** 设置页重读书院状态的令牌：院长转让成功后递增，驱动设置页重取角色与同步状态。 */
  const [clubAdminVersion, setClubAdminVersion] = useState(0);
  /**
   * M-15：书库内容真的变更（导入 / 升级 / 绑定题包 / 粘贴长文成功）后，立即让
   * 今日页重读快照、训练页重读目录 —— 新内容绝不等下次手动下拉才出现。
   */
  const [favoritesCatalogVersion, setFavoritesCatalogVersion] = useState(0);
  const handleCatalogChanged = useCallback(() => {
    setTodayRefreshToken((previous) => previous + 1);
    setFavoritesCatalogVersion((previous) => previous + 1);
    void practiceRef.current?.refreshCatalog();
  }, []);
  // 真实 SQLite 藏书 + 统一导入编排（非阻塞、可取消）。
  const library = useLibrary({ onCatalogChanged: handleCatalogChanged });
  const detailMutationRef = useRef<'binding' | 'removing' | null>(null);
  /**
   * 训练页「直接刷题」进站请求：单书详情页按 bookId 指定作用域；
   * token 每次递增，保证同一本书重复进入也会重新对齐。
   */
  const [practiceLaunch, setPracticeLaunch] = useState<PracticeLaunchRequest | null>(null);
  /** 收藏金句本覆盖层（层级同上）。 */
  const [favoritesOpen, setFavoritesOpen] = useState(false);
  /** 打开金句本时所在的页签：关闭后回到它（书院打开回书院，高频-12）。 */
  const favoritesOriginRef = useRef<FavoritesOrigin | null>(null);
  /** 新建抽屉最近一次关闭的时刻：关闭动画期间忽略底栏「+」的穿透点击（高频-3）。 */
  const lastSheetClosedAtRef = useRef<number | null>(null);
  /**
   * 书院状态变化（加入 / 退出 / 转让院长 / 管理动作）：今日页、训练场、书架与云书包全部重读。
   */
  const handleClubStateChanged = useCallback(() => {
    setTodayRefreshToken((previous) => previous + 1);
    setClubRefreshToken((previous) => previous + 1);
    void practiceRef.current?.refreshCatalog();
    void library.refresh();
  }, [library]);
  /** 打开周末冲榜赛答题层。 */
  const handleOpenSprintQuiz = useCallback((sprintId: string) => {
    setSprintQuizId(sprintId);
  }, []);
  /** 收起周末冲榜赛答题层（答题层内部确认后的最终关闭）。 */
  const handleCloseSprintQuiz = useCallback(() => {
    setSprintQuizId(null);
  }, []);
  /**
   * 请求关闭冲榜赛：答题中由答题层先弹「倒计时不会暂停」确认；
   * 已交卷 / 加载 / 错误态直接关闭。句柄尚未挂载时回落为直接关闭。
   */
  const requestCloseSprintQuiz = useCallback(() => {
    const handle = sprintQuizRef.current;
    if (handle !== null) {
      handle.requestClose();
      return;
    }
    setSprintQuizId(null);
  }, []);
  /** 冲榜赛完成 / 刷新后：书院页刷新令牌递增。 */
  const handleSprintOverviewChanged = useCallback(() => {
    setClubRefreshToken((previous) => previous + 1);
  }, []);
  /** 书院管理页任意管理动作（上传书包 / 成员变化）后：立即刷新云书包与全书院状态。 */
  const handleClubDataChanged = useCallback(() => {
    void library.refreshCloudPacks();
    handleClubStateChanged();
  }, [handleClubStateChanged, library]);
  /** 打开书院管理页（设置页内的二级全屏覆盖层）。 */
  const handleOpenClubAdmin = useCallback(() => {
    setClubAdminOpen(true);
  }, []);
  /** 关闭书院管理页：回到仍开着的设置页。 */
  const handleCloseClubAdmin = useCallback(() => {
    setClubAdminOpen(false);
  }, []);
  /** 院长转让成功：让设置页重读书院状态，并刷新今日 / 训练场 / 云书包。 */
  const handleOwnershipTransferred = useCallback(() => {
    setClubAdminVersion((previous) => previous + 1);
    handleClubStateChanged();
  }, [handleClubStateChanged]);
  /**
   * 宿主统一关闭设置页：同时收起书院管理页，避免 45 层在设置页关闭后孤立悬浮。
   */
  const closeSettingsLayer = useCallback(() => {
    setClubAdminOpen(false);
    setSettingsOpen(false);
    setSettingsInitialSection(null);
  }, []);
  /** 书房「书院云端书包」刷新：手动重取云端清单，不阻塞页面。 */
  const handleRefreshCloudPacks = useCallback(() => {
    void library.refreshCloudPacks();
  }, [library]);
  /** 书房云书包下载 / 升级：交给统一编排（内部自带防重与 toast 反馈）。 */
  const handleDownloadCloudPack = useCallback(
    (packId: string) => {
      void library.downloadCloudPack(packId);
    },
    [library],
  );
  /** 阅读器伴读抽屉「去设置」承接：收起抽屉后顶层打开设置，返回即回到当前页。 */
  const handleOpenSettings = useCallback(() => {
    setSettingsInitialSection(null);
    setSettingsOpen(true);
  }, []);
  /** 书院页「去设置页加入书院」：打开设置页并直达「书院与同步」区域。 */
  const handleOpenSettingsForClubJoin = useCallback(() => {
    setSettingsInitialSection('club');
    setSettingsOpen(true);
  }, []);
  /** 打开金句本：记下来源页签，关闭时原路返回（高频-12）。 */
  const handleOpenFavoritesFrom = useCallback((origin: FavoritesOrigin) => {
    favoritesOriginRef.current = origin;
    setFavoritesOpen(true);
  }, []);
  const handleOpenFavorites = useCallback(() => {
    handleOpenFavoritesFrom('today');
  }, [handleOpenFavoritesFrom]);
  const handleOpenFavoritesFromClub = useCallback(() => {
    handleOpenFavoritesFrom('club');
  }, [handleOpenFavoritesFrom]);
  /** 关闭金句本：回到打开它的那个页签；来源一次性消费，下次打开重新记录。 */
  const handleCloseFavorites = useCallback(() => {
    const next = closeFavoritesState(favoritesOriginRef.current);
    favoritesOriginRef.current = null;
    setFavoritesOpen(next.favoritesOpen);
    setActiveTab(next.activeTab);
  }, []);
  /** AI 配置变化（保存 / 清除密钥）：训练场立即重读安全存储。 */
  const handleAiSettingsChanged = useCallback(() => {
    void practiceRef.current?.refreshAiKeyState();
  }, []);
  /** 数据变化（来自金句本等外部写入）：今日页与书架统计都需要重取。 */
  const handleLocalDataChanged = useCallback(() => {
    setTodayRefreshToken((previous) => previous + 1);
    void library.refresh();
  }, [library]);
  /**
   * 今日页自身动作落库后的宿主回调：只刷新书架 / 详情统计。
   *
   * 不再递增 `todayRefreshToken`——今日页在写成功后已经自己重读过一次快照，
   * 这里再触发会白白多查一次库。
   */
  const handleTodayDataChanged = useCallback(() => {
    void library.refresh();
  }, [library]);
  const detailBookRef = useRef<BookDetailItem | null>(null);
  /** 阅读器会话 / 打开请求（null 表示未打开）。 */
  const reader = useReader({
    onClosed: () => {
      // 回到单书详情：先刷新书架统计，再把这本书的最新进度补回详情卡；
      // 同时让今日页重算「今日已读 / 连击 / 累计收藏」。
      setTodayRefreshToken((previous) => previous + 1);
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

  /** 划线 / 想法写入后：刷新书架「划线数」与当前详情卡统计（同时让今日页重算累计收藏）。 */
  const handleHighlightsChanged = useCallback(() => {
    setTodayRefreshToken((previous) => previous + 1);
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

  /** 共享划线保存后：非阻塞触发一次后台同步（绝不阻塞阅读器交互）。 */
  const handleReaderSharedToClubChanged = useCallback(() => {
    const driver = getMobileDatabase();
    if (driver === null) {
      return;
    }
    void syncClubNow(driver, expoSecureSecretStore).catch(() => undefined);
  }, []);

  /** 训练页作答 / 卡进度落库后：刷新书架与详情统计，并让今日页重算积分与轻行动。 */
  const handlePracticeDataChanged = useCallback(() => {
    setTodayRefreshToken((previous) => previous + 1);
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
   * 伴读抽屉「去设置」的宿主承接（VAN-247）。
   *
   * 抽屉内部已先收起自身；这里把设置页作为**最顶层覆盖层**打开：
   * 阅读器会话与当前页位置全部保留，返回键只关设置页，填完密钥即可回到原来那一页。
   */
  const handleNavigateToAiSettings = useCallback(() => {
    setSettingsInitialSection(null);
    setSettingsOpen(true);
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
      if (detailMutationRef.current === 'removing') {
        return;
      }
      void openReader(book.bookId, { kind: 'chapter', chapterIndex });
    },
    [openReader],
  );

  // 详情页「绑定题包 / 更新题包」：调起 `.glint.json` 选择并直接绑定到这本书。
  const handleRequestPack = useCallback(
    (book: BookDetailItem) => {
      if (detailMutationRef.current !== null) {
        return;
      }
      detailMutationRef.current = 'binding';
      void (async () => {
        try {
          const picked = await pickImportFile('pack');
          if (picked.kind === 'cancelled') {
            return;
          }
          if (picked.kind === 'too_large') {
            showPillToast({ message: getErrorCopy('import.file_too_large').message, kind: 'poke' });
            return;
          }
          if (picked.kind === 'read_failed') {
            showPillToast({ message: getErrorCopy('import.corrupted_file').message, kind: 'poke' });
            return;
          }
          await library.importPackBytesForBook(book.bookId, {
            fileName: picked.fileName,
            bytes: picked.bytes,
          });
          const detail = await library.readBookDetail(book.bookId);
          if (detail !== null) {
            setDetailBook((previous) =>
              previous !== null && previous.bookId === detail.id ? withBookDetail(detail) : previous,
            );
          }
        } catch {
          showPillToast({ message: '题包暂时无法导入，请稍后再试', kind: 'poke' });
        } finally {
          detailMutationRef.current = null;
        }
      })();
    },
    [library],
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
    if (detailMutationRef.current !== 'removing') {
      detailBookRef.current = null;
      setDetailBook(null);
    }
  }, []);

  /** 详情页「继续阅读」：真正打开阅读器并落到上次续读位置。 */
  const handleStartReading = useCallback(
    (book: BookDetailItem) => {
      if (detailMutationRef.current === 'removing') {
        return;
      }
      void openReader(book.bookId, { kind: 'continue' });
    },
    [openReader],
  );

  const handleStartPractice = useCallback((book: BookDetailItem) => {
    if (detailMutationRef.current === 'removing') {
      return;
    }
    // 单书详情「直接刷题」：按该 bookId 打开训练页并切到问答模式；
    // token 递增确保同一本书重复进入也会重新对齐作用域与组卷。
    setDetailBook(null);
    setPracticeLaunch((previous) => ({
      bookId: book.bookId,
      token: (previous?.token ?? 0) + 1,
    }));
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
    (target: PracticeEvidenceTargetLike) => {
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

  /** 训练页空状态的「回到书房」：切到书房页签并确保它已挂载。 */
  const handleOpenLibraryTab = useCallback(() => {
    setActiveTab('library');
    setVisitedTabs((previous) =>
      previous.has('library') ? previous : new Set([...previous, 'library']),
    );
  }, []);

  const handlePressCreate = useCallback(() => {
    // 抽屉关闭动画期间，触摸可能穿透到底栏「+」：短时间内忽略，避免抽屉刚关又重开。
    const ignore = shouldIgnoreCreatePress({
      nowMs: Date.now(),
      lastSheetClosedAtMs: lastSheetClosedAtRef.current,
    });
    if (ignore) {
      return;
    }
    // 底栏居中 + 直接呼出多档抽屉，并吸附到 45% 速记档（露出输入框、消除底部大白板）。
    sheetRef.current?.open(0);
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

  const handlePreviewBookRemoval = useCallback(async (bookId: string) => {
    try {
      const preview = await library.previewBookRemoval(bookId);
      if (preview === null) {
        showPillToast({ message: '这本书已不在书架上', kind: 'poke' });
      }
      return preview;
    } catch {
      showPillToast({ message: '暂时无法读取书籍信息，请稍后再试', kind: 'poke' });
      return null;
    }
  }, [library]);

  const handleDeleteBook = useCallback(async (
    preview: BookRemovalPreview,
    options: { unshareClubHighlights?: boolean },
  ): Promise<boolean> => {
    if (detailBookRef.current?.bookId !== preview.bookId || detailMutationRef.current !== null) {
      showPillToast({ message: '书籍操作正在进行，请稍后再试', kind: 'poke' });
      return false;
    }
    detailMutationRef.current = 'removing';
    try {
      const current = await library.previewBookRemoval(preview.bookId);
      if (current === null || current.mode !== preview.mode || current.packId !== preview.packId ||
          current.highlightCount !== preview.highlightCount ||
          current.sharedHighlightCount !== preview.sharedHighlightCount) {
        showPillToast({ message: '书籍状态已变化，请重新确认', kind: 'poke' });
        return false;
      }
      const { deleted } = await library.deleteBook(preview.bookId, options);
      if (!deleted) {
        showPillToast({ message: '这本书已不在书架上', kind: 'poke' });
        return false;
      }
      detailBookRef.current = null;
      setDetailBook(null);
      handleSelectTab('library');
      showPillToast({
        message: preview.mode === 'permanent' ? '已永久删除这本书' : '已从本机移除这本书',
        kind: 'checkin',
      });
      return true;
    } catch {
      showPillToast({ message: '暂时无法移除这本书，请稍后再试', kind: 'poke' });
      return false;
    } finally {
      detailMutationRef.current = null;
    }
  }, [handleSelectTab, library]);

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

  /** 书院欢迎态「加入书院」：收起欢迎层并直达设置页「书院与同步」区块（与未绑定书院页入口一致）。 */
  const handleOpenSettingsFromWelcome = useCallback(() => {
    setClubWelcome(false);
    setSettingsInitialSection('club');
    setSettingsOpen(true);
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

  /**
   * 抽屉保存打卡：真落库（`action_checkins` + `sync_outbox` 原子写）。
   *
   * M-15：必须 **await 落库完成** 后再递增刷新令牌 —— 否则今日页会在打卡写入前
   * 就读库，读到旧的打卡数与旧得分，界面表现成「刚打完卡数字没变」。
   * T-M5-UX3：与首页共用分享语义（已入书院传 `{ sharedToClub: !onlyMe }`，未入传
   * `undefined`）；写入成功返回 `true`，失败返回 `false`（错误提示由数据层弹出），
   * 抽屉据此决定清空并关闭，还是保留草稿让用户重试。
   */
  const handleCheckinNote = useCallback(
    async (note: string, shareChoice?: SaveCheckinShareChoice): Promise<boolean> => {
      const saved = await library.saveCheckin(note, shareChoice);
      if (saved) {
        setTodayRefreshToken((previous) => previous + 1);
        // T-M5-UX3-round2：书院页停着时用底栏「+」打卡，立即重读本机打卡日期并刷新总览。
        setClubRefreshToken((previous) => previous + 1);
      }
      return saved;
    },
    [library],
  );

  /**
   * 今日页打卡（T-M5-UX2 / E + F1）：
   * - 统一走数据层 `saveCheckin(note, shareChoice)`：已加入书院由今日页传
   *   `{ sharedToClub: !onlyMe }`，未加入书院传 `undefined`（数据层默认 false）；
   * - 保存完成后把这条本地打卡关联到当前续读书，供「我的打卡」回看显示书名；
   * - `sinceMs` 限定只关联本次新写入的行，写入失败时安静跳过。
   */
  const handleTodaySaveCheckin = useCallback(
    async (
      note: string,
      shareChoice: SaveCheckinShareChoice | undefined,
      bookId: string | null,
    ): Promise<boolean> => {
      const sinceMs = Date.now();
      const savedCall = await library.saveCheckin(note, shareChoice);
      if (!savedCall) {
        // 保存失败：保留今日页草稿，直接返回 false 供用户重试（错误提示已弹出）。
        return false;
      }
      const localDate = localDateOf();
      const driver = getMobileDatabase();
      if (driver === null) {
        return false;
      }
      let saved = false;
      if (bookId !== null) {
        try {
          saved = await bindLatestCheckinBook(driver, { bookId, sinceMs, localDate });
        } catch {
          // 打卡本身已经落库；书名关联失败不影响记录与回看列表主数据。
          saved = false;
        }
      }
      if (!saved) {
        saved = await hasLocalCheckinSince(driver, { sinceMs, localDate });
      }
      return saved;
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
        // N-05：系统文件流读取失败（损坏 / 权限被收回）时温和提示，绝不留下未捕获拒绝。
        if (picked.kind === 'read_failed') {
          showPillToast({ message: getErrorCopy('import.corrupted_file').message, kind: 'poke' });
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

  // 物理返回键与覆盖层优先级：
  // 书院管理页 → 设置 → 金句本（顶层覆盖层）→ 新建抽屉 / 阅读器面板 → 阅读器 → 单书详情 / 回今日 → 双击退出。
  useBackPriority(
    {
      createSheetOpen,
      readerPanelOpen,
      clubWelcomeOpen: clubWelcome,
      settingsOpen,
      // 书院管理页是设置页内的子页面：返回先回设置页，再下一次返回才关设置页。
      clubAdminOpen,
      // 金句本可能通过「跳原文查阅」在其上方再叠一层阅读器：
      // 阅读器开着时它才是视觉最上层，返回先退阅读器、再关金句本（金句本保持挂载）。
      favoritesOpen: favoritesOpen && reader.session === null,
      readerOpen: reader.session !== null,
      bookDetailOpen: detailBook !== null,
      activeTab,
      sprintQuizOpen: sprintQuizId !== null,
      // 今日页「我的打卡」回看面板：返回键先收键盘（系统消费），再按一次收起内联面板（问题 9）。
      todayCheckinOpen: activeTab === 'today' && todayCheckinOpen && reader.session === null,
      closeReaderPanel: () => readerRef.current?.closePanel() ?? false,
    },
    {
      closeOverlayOrPanel: () => {
        if (sprintQuizId !== null) {
          requestCloseSprintQuiz();
          return true;
        }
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
      closeClubAdmin: () => {
        setClubAdminOpen(false);
      },
      closeSprintQuiz: () => {
        requestCloseSprintQuiz();
      },
      closeTodayCheckin: () => {
        setTodayCheckinCloseToken((previous) => previous + 1);
      },
      closeSettings: () => {
        // 收起设置页时一并收起书院管理页，避免孤立的 45 层悬浮。
        closeSettingsLayer();
      },
      closeFavorites: () => {
        handleCloseFavorites();
      },
      exitReader: () => {
        readerRef.current?.requestExit();
      },
      closeBookDetail: handleCloseDetail,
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

  const clubActive =
    activeTab === 'club' && !clubWelcome && detailBook === null && sprintQuizId === null;

  /** 阅读器「继续 / 章首」进站：今日页与主线卡共用同一入口。 */
  const handleOpenReaderFromToday = useCallback(
    (request: {
      readonly bookId: string;
      readonly kind: 'continue' | 'chapter' | 'evidence';
      readonly chapterIndex?: number;
      readonly paragraphIndex?: number;
      readonly quote?: string;
      readonly returnLabel?: string;
    }) => {
      if (request.kind === 'evidence') {
        void openReader(request.bookId, {
          kind: 'evidence',
          chapterIndex: request.chapterIndex ?? 0,
          ...(request.paragraphIndex === undefined
            ? {}
            : { paragraphIndex: request.paragraphIndex }),
          ...(request.quote === undefined ? {} : { evidenceQuote: request.quote }),
          ...(request.returnLabel === undefined ? {} : { returnLabel: request.returnLabel }),
        });
        return;
      }
      if (request.kind === 'chapter' && request.chapterIndex !== undefined) {
        void openReader(request.bookId, { kind: 'chapter', chapterIndex: request.chapterIndex });
        return;
      }
      void openReader(request.bookId, { kind: 'continue' });
    },
    [openReader],
  );

  /**
   * 今日页 → 训练场：切到训练页签并给出动作提示。
   *
   * 「复习到期错题」与「5 题随堂微练」都由训练场内部的真实队列与组卷入口承接，
   * 今日页不重复造第二套组卷逻辑，也不伪造 `PracticeLaunchRequest`（那需要真实 bookId）。
   */
  const handleOpenPracticeFromToday = useCallback((mode: 'quick' | 'review') => {
    setActiveTab('practice');
    setVisitedTabs((previous) =>
      previous.has('practice') ? previous : new Set([...previous, 'practice']),
    );
    showPillToast({
      message: mode === 'review' ? '已切到练习，去复习到期错题' : '已切到练习，做一组小测',
      kind: 'checkin',
    });
  }, []);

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
      <View collapsable={false} style={styles.root} onLayout={handleLayout}>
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
                refreshToken={todayRefreshToken}
                onDataChanged={handleTodayDataChanged}
                onCheckinExpandedChange={setTodayCheckinOpen}
                closeCheckinToken={todayCheckinCloseToken}
                onSaveCheckin={handleTodaySaveCheckin}
                onOpenReader={handleOpenReaderFromToday}
                onOpenPractice={handleOpenPracticeFromToday}
                onOpenFavorites={handleOpenFavorites}
                onOpenSettings={handleOpenSettings}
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
                cloudPacks={library.cloudPacks}
                cloudPacksStatus={library.cloudPacksStatus}
                cloudPacksError={library.cloudPacksError}
                hasClubSession={library.hasClubSession}
                downloadingPackId={library.downloadingPackId}
                onRefreshCloudPacks={handleRefreshCloudPacks}
                onDownloadCloudPack={handleDownloadCloudPack}
              />
            </TabPane>
          ) : null}
          {visitedTabs.has('practice') ? (
            <TabPane active={activeTab === 'practice'}>
              <PracticeTab
                ref={practiceRef}
                onBack={handleBackToday}
                onOpenLibrary={handleOpenLibraryTab}
                onOpenEvidence={handleOpenPracticeEvidence}
                onDataChanged={handlePracticeDataChanged}
                launchRequest={practiceLaunch}
                onOpenSettings={handleOpenSettings}
              />
            </TabPane>
          ) : null}
          {visitedTabs.has('club') ? (
            <TabPane active={activeTab === 'club'}>
              {/* ClubTabView 在欢迎态也保持常驻挂载，欢迎页以 absoluteFill 覆盖层出现，保状态。 */}
              <ClubTabView
                active={clubActive}
                clubUnread={clubUnread}
                onClubUnreadChange={setClubUnread}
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
                onOpenSettings={handleOpenSettingsForClubJoin}
                onOpenClubAdmin={handleOpenClubAdmin}
                onOpenFavorites={handleOpenFavoritesFromClub}
                onOpenSprintQuiz={handleOpenSprintQuiz}
                refreshToken={clubRefreshToken}
                probeLinks={<ProbeLinks />}
                onClubDataChanged={handleClubStateChanged}
                onClubOverviewChanged={handleSprintOverviewChanged}
              />
              {clubWelcome ? (
                <View style={StyleSheet.absoluteFill}>
                  <ClubWelcome
                    onBack={handleBackToday}
                    onLeave={handleCloseWelcome}
                    onOpenSettings={handleOpenSettingsFromWelcome}
                  />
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
            key={detailBook.bookId}
            book={detailBook}
            onClose={handleCloseDetail}
            onStartReading={handleStartReading}
            onStartPractice={handleStartPractice}
            onPaperThemeChange={handlePaperThemeChange}
            onSelectChapter={handleSelectChapter}
            onRequestPack={handleRequestPack}
            onPreviewBookRemoval={handlePreviewBookRemoval}
            onDeleteBook={handleDeleteBook}
          />
        )}
        {/* 收藏金句本覆盖层：挂载在阅读器之前，因此「跳原文查阅」打开的阅读器天然盖住它。
            金句本保持挂载（筛选、滚动位置、已读数据全部保留），退出阅读器即原样回到金句本；
            物理返回键由 back-priority 保证「阅读器开着时先退阅读器、再关金句本」。 */}
        {favoritesOpen ? (
          <View collapsable={false} style={[StyleSheet.absoluteFill, styles.favoritesLayer]}>
            <FavoriteQuotesOverlay
              key={favoritesCatalogVersion}
              onClose={handleCloseFavorites}
              onOpenSource={(target) => {
                void openReader(target.bookId, {
                  kind: 'evidence',
                  chapterIndex: target.chapterIndex,
                  paragraphIndex: target.paragraphIndex,
                  evidenceQuote: target.quote,
                  returnLabel: target.returnLabel,
                });
              }}
              onFavoritesChanged={handleLocalDataChanged}
            />
          </View>
        ) : null}
        {/* 阅读器：in-tree absoluteFill（非 Modal），位于单书详情之上、抽屉与胶囊之下。 */}
        {reader.session === null || reader.request === null ? null : (
          <View collapsable={false} style={[StyleSheet.absoluteFill, styles.readerLayer]}>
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
              // 设置页 / 书院管理页 / 新建抽屉 / 冲榜赛答题层盖住阅读器时暂停前台计时（进入暂停瞬间会 flush 已攒秒数）。
              paused={settingsOpen || createSheetOpen || clubAdminOpen || sprintQuizId !== null}
              onClose={reader.close}
              onPaperThemeChange={handleReaderPaperThemeChange}
              onPanelChange={setReaderPanelOpen}
              onHighlightsChanged={handleHighlightsChanged}
              onSharedToClubChanged={handleReaderSharedToClubChanged}
              hasClubSession={library.hasClubSession}
              onNavigateToSettings={handleNavigateToAiSettings}
            />
          </View>
        )}
        {/* 设置页覆盖层：层级高于阅读器与单书详情，返回键只关它，填完密钥即回到原页。 */}
        {settingsOpen ? (
          <View collapsable={false} style={[StyleSheet.absoluteFill, styles.settingsLayer]}>
            <SettingsOverlay
              initialSection={settingsInitialSection}
              onClose={() => {
                closeSettingsLayer();
              }}
              onAiSettingsChanged={handleAiSettingsChanged}
              onOpenClubAdmin={handleOpenClubAdmin}
              onClubStateChanged={handleClubStateChanged}
              clubAdminVersion={clubAdminVersion}
            />
          </View>
        ) : null}
        {/* 书院管理页：设置页内的二级全屏覆盖层（45 层，高于设置页、低于新建抽屉）。 */}
        {clubAdminOpen ? (
          <View collapsable={false} style={[StyleSheet.absoluteFill, styles.clubAdminLayer]}>
            <ClubAdminOverlay
              onClose={handleCloseClubAdmin}
              onOwnershipTransferred={handleOwnershipTransferred}
              onClubDataChanged={handleClubDataChanged}
            />
          </View>
        ) : null}
        {/* 周末限时冲榜赛全屏答题层（46 层：高于书院管理页、低于新建抽屉）。 */}
        {sprintQuizId !== null ? (
          <View collapsable={false} style={[StyleSheet.absoluteFill, styles.sprintLayer]}>
            <SprintQuizOverlay
              ref={sprintQuizRef}
              sprintId={sprintQuizId}
              onClose={handleCloseSprintQuiz}
              onSubmitted={handleSprintOverviewChanged}
            />
          </View>
        ) : null}
        {/* 抽屉挂在底栏之后：打开时遮罩盖住整页含底栏，关闭时 box-none 不挡触摸。 */}
        <MultiDetentSpringSheet
          ref={sheetRef}
          style={styles.createSheetLayer}
          hasClubSession={library.hasClubSession}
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
            // 记录关闭时刻：关闭动画期间忽略底栏「+」的穿透点击（高频-3）。
            if (index < 0) {
              lastSheetClosedAtRef.current = Date.now();
            }
          }}
        />
        {/* 灵动胶囊永远在最上层，不拦截下方点击。停留 3200ms：保存成功的提示要看得清。 */}
        <DynamicPillToast stayDurationMs={3200} style={styles.toastLayer} />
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
  // 顶层覆盖层显式 zIndex（仅 zIndex + collapsable，绝不加 elevation 免生阴影）：
  // 安卓 Fabric 会把无 collapsable={false} 的容器拍平，子节点提升到同一原生父级后
  // zIndex 会跨层穿透（阅读器 topBar zIndex:2 盖住设置页顶栏）。
  detailOverlay: {
    backgroundColor: colors.baize,
    zIndex: 10,
  },
  favoritesLayer: {
    zIndex: 20,
  },
  readerLayer: {
    zIndex: 30,
  },
  settingsLayer: {
    zIndex: 40,
    backgroundColor: colors.baize,
  },
  clubAdminLayer: {
    zIndex: 45,
    backgroundColor: colors.baize,
  },
  sprintLayer: {
    zIndex: 46,
    backgroundColor: colors.baize,
  },
  createSheetLayer: {
    zIndex: 50,
  },
  toastLayer: {
    zIndex: 60,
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
  cloudPacksSection: {
    paddingTop: 4,
  },
  cloudPackNotice: {
    paddingHorizontal: 4,
    paddingVertical: 10,
    color: colors.ink3,
  },
  cloudPackError: {
    paddingHorizontal: 4,
    paddingVertical: 6,
    color: colors.warning,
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
});
