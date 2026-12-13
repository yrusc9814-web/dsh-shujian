/**
 * 全屏沉浸式轻阅读器（VAN-241）。
 *
 * 结构（360×800 dp 舒适精简）：
 * - 顶栏：不透明纸色实底 + `insets.top` + 底部发丝线；左返回圆键、中间书名 / 章名、
 *   右「目录」与「Aa」；正文上滚绝不与状态栏时间电量撞字；
 * - 正文：`FlatList` 单份渲染（绝不复制成两棵大列表），系统默认无衬线排长正文，
 *   字号 14~28、行高 1.68 倍；章节眉题与标题用衬线；尾行上一章 / 下一章；
 * - 外观面板：三档纸色胶囊（纯白 / 暖米 / 夜读）、数字字号步进器、从头重读二次确认；
 * - 目录面板：全书活跃章节，当前章高亮，点击立即切章并收起；
 * - 纸色切换：只挂一层 `pointerEvents="none"` 的旧纸色纯色覆盖层 200ms 淡出
 *   （减弱动态 150ms），带 `generationRef` + `setTimeout(duration + 80)` 强制卸载兜底；
 * - 前台计时：阅读器打开且 AppState 为 active 时每秒累计，切后台立刻停止并 flush；
 *   当日累计跨过 180 秒时弹「今日有效阅读满三分钟 +2」灵动胶囊（由服务层去重）。
 *
 * 红线：
 * - 长正文 `<SansText maxFontSizeMultiplier={0}>`，绝不指定 fontFamily；
 * - 章节标题 `<SerifText>` 不传 fontWeight，绝不 `as any`；
 * - 圆角视图不跨渲染动态增删 `borderWidth`（本文件所有描边宽度恒定，只变颜色；
 *   唯一例外是面板底卡不设 `overflow: 'hidden'`，仅用两个恒定圆角）；
 * - 本组件以 `absoluteFill` in-tree 挂载（非 Modal），胶囊提示永远在它之上。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import {
  AppState,
  FlatList,
  Pressable,
  StyleSheet,
  View,
  type AppStateStatus,
  type ListRenderItemInfo,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowLeft, ChevronLeft, ChevronRight } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import {
  colors,
  radii,
  readerPaperThemes,
  SansText,
  SerifText,
  type ReaderPaperKey,
  type ReaderPaperTheme,
} from '../theme';
import { showPillToast } from '../components';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from '../components/motion/ReducedMotionContext';
import { getMobileDatabase } from '../db/init';
import {
  formatDeviceLocalDate,
  readDailyReadingSeconds,
  recordActiveReadingTime,
  resetReaderProgress,
  saveReaderProgress,
  saveReaderPreferences,
  type ReaderOpenMode,
  type ReaderSession,
} from '../db/reader-store';
import {
  READER_FONT_DEFAULT,
  READER_FONT_MAX,
  READER_FONT_MIN,
  clampChapterIndex,
  clampParagraphIndex,
  clampReaderFontSize,
  resolvePersistParagraphIndex,
  resolveReaderEntry,
  stepReaderFontSize,
  type ReaderOpenRequest,
} from './reader-state';

/** 三档纸色展示顺序与中文标签。 */
const PAPER_OPTIONS: readonly { readonly key: ReaderPaperKey; readonly label: string }[] = [
  { key: 'white', label: '纯白' },
  { key: 'warm', label: '暖米' },
  { key: 'night', label: '夜读' },
];

/** 字号区间（与 `app_meta` 的持久化口径一致，统一在 reader-state 里定义）。 */
const FONT_MIN = READER_FONT_MIN;
const FONT_MAX = READER_FONT_MAX;
const FONT_DEFAULT = READER_FONT_DEFAULT;
/** 正文行高比例。 */
const LINE_HEIGHT_RATIO = 1.68;
/** 正文左右页边距。 */
const BODY_PADDING_H = 22;
/** 段落间距。 */
const PARAGRAPH_GAP = 18;
/** 纸色交叉淡化时长。 */
const CROSSFADE_MS = 200;
/** 滚动偏移落盘节流。 */
const SCROLL_FLUSH_MS = 900;
/** 前台秒数攒批落库粒度。 */
const SECONDS_FLUSH_EVERY = 5;
/** 单日积分门槛（与服务层一致，仅用于决定是否提前 flush）。 */
const REWARD_THRESHOLD_SECONDS = 180;
/** 顶栏高度（不含状态栏）。 */
const BAR_HEIGHT = 52;
/** 最小触控热区。 */
const TOUCH = 48;

/** 阅读器外壳句柄：供宿主返回键 / 顶栏统一触发「保存并退出」。 */
export interface BookReaderOverlayHandle {
  /** 保存进度与前台秒数后关闭阅读器。 */
  requestExit: () => void;
  /** 收起内部面板（目录 / 外观）；返回 true 表示确实收起了东西。 */
  closePanel: () => boolean;
}

/** 阅读器 props。 */
export interface BookReaderOverlayProps {
  readonly session: ReaderSession;
  readonly request: ReaderOpenRequest;
  /** 打开模式：`reading` 正常落库，`evidence_preview` 为 VAN-242 只读查阅预留。 */
  readonly mode?: ReaderOpenMode;
  /** 关闭阅读器（宿主负责刷新书籍统计）。 */
  readonly onClose: () => void;
  /** 纸色变化回调（宿主据此联动根 StatusBar）。 */
  readonly onPaperThemeChange?: (key: ReaderPaperKey) => void;
  /** 阅读器内部面板（目录 / 外观）开合回调，供返回键优先级状态机使用。 */
  readonly onPanelChange?: (open: boolean) => void;
}

/** 面板种类。 */
type ReaderPanel = 'none' | 'toc' | 'appearance';

/** 段落渲染项的稳定结构。 */
interface ParagraphItem {
  readonly id: string;
  readonly text: string;
}

/** 顶栏圆形图标键：48dp 热区 + 36dp 视觉圆；描边宽度恒定。 */
function ReaderIconKey({
  icon,
  label,
  onPress,
  theme,
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly onPress: () => void;
  readonly theme: ReaderPaperTheme;
}): ReactElement {
  const IconGlyph = icon;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [styles.iconKeyHit, pressed ? styles.pressed : null]}
    >
      <View style={[styles.iconKeyCircle, { borderColor: theme.hairline }]}>
        <IconGlyph size={17} strokeWidth={1.9} color={theme.ink} />
      </View>
    </Pressable>
  );
}

/** 顶栏文字键（目录 / Aa）：48dp 高。 */
function ReaderTextKey({
  label,
  accessibilityLabel,
  active,
  onPress,
  theme,
}: {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly active: boolean;
  readonly onPress: () => void;
  readonly theme: ReaderPaperTheme;
}): ReactElement {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected: active }}
      style={({ pressed }) => [styles.textKey, pressed ? styles.pressed : null]}
    >
      <SansText
        style={{
          fontSize: 13,
          lineHeight: 17,
          fontWeight: '600',
          color: active ? theme.ink : theme.ink2,
        }}
      >
        {label}
      </SansText>
    </Pressable>
  );
}

/** 面板通用容器：底部实底纸色 + 顶部大圆角 + hairline。 */
function PanelShell({
  title,
  theme,
  bottomInset,
  children,
}: {
  readonly title: string;
  readonly theme: ReaderPaperTheme;
  readonly bottomInset: number;
  readonly children: ReactElement | readonly ReactElement[];
}): ReactElement {
  return (
    <View
      style={[
        styles.panel,
        { backgroundColor: theme.paper, paddingBottom: Math.max(16, bottomInset) },
      ]}
    >
      <View style={[styles.panelHairline, { backgroundColor: theme.hairline }]} />
      <View style={styles.panelHead}>
        <SansText style={{ fontSize: 13, lineHeight: 17, fontWeight: '600', color: theme.ink2 }}>
          {title}
        </SansText>
      </View>
      {children}
    </View>
  );
}

/**
 * 全屏沉浸式轻阅读器。
 *
 * 所有持久化写入都经 `src/db/reader-store` 的原子服务；本组件只维护
 * 渲染态（当前章 / 可见段 / 像素偏移 / 面板 / 字号纸色）。
 */
export const BookReaderOverlay = forwardRef<BookReaderOverlayHandle, BookReaderOverlayProps>(
  function BookReaderOverlay(
    { session, request, mode = 'reading', onClose, onPaperThemeChange, onPanelChange },
    ref,
  ) {
    const insets = useSafeAreaInsets();
    const reduceMotion = useEffectiveReducedMotion();
    const chapters = session.chapters;
    const entry = useMemo(
      () => resolveReaderEntry(request, session.progress, chapters),
      [chapters, request, session.progress],
    );
    const initialChapterIndex = clampChapterIndex(entry.chapterIndex, chapters.length);
    const initialParagraphIndex = clampParagraphIndex(
      entry.paragraphIndex,
      chapters[initialChapterIndex]?.paragraphCount ?? 0,
    );

    const [chapterIndex, setChapterIndex] = useState(initialChapterIndex);
    const [paragraphIndex, setParagraphIndex] = useState(initialParagraphIndex);
    const [panel, setPanel] = useState<ReaderPanel>('none');
    const [paperKey, setPaperKey] = useState<ReaderPaperKey>(session.preferences.paperTheme);
    const [fontSize, setFontSize] = useState(() => clampReaderFontSize(session.preferences.fontSize));
    const [confirmReset, setConfirmReset] = useState(false);
    const [departingPaper, setDepartingPaper] = useState<ReaderPaperTheme | null>(null);
    /** 当前是否处于前台；只有前台才累计有效阅读秒数（'unknown' / 'inactive' 不阻塞启动）。 */
    const [appActive, setAppActive] = useState(() => AppState.currentState !== 'background');

    const paperTheme = readerPaperThemes[paperKey];
    const chapter = chapters[chapterIndex];
    const isLastChapter = chapterIndex >= chapters.length - 1;

    const listRef = useRef<FlatList<ParagraphItem>>(null);
    const chapterIndexRef = useRef(chapterIndex);
    const paragraphIndexRef = useRef(paragraphIndex);
    const offsetRef = useRef(entry.restoreScrollOffset);
    const restoreTargetRef = useRef(entry.restoreScrollOffset);
    // 有像素偏移，或续读落在章中段（需要按段落回锚）时，才需要首帧恢复。
    const restoredRef = useRef(entry.restoreScrollOffset <= 0 && entry.paragraphIndex <= 0);
    /** 是否已滚动到全书底部（末章末尾）：决定 100% 完读的落库口径。 */
    const reachedEndRef = useRef(false);
    /** 正文列表可视高度（用于判断「整章完全可见」的极短书）。 */
    const listHeightRef = useRef(0);
    /** 首帧恢复保护窗口：期间不采信「比续读更靠前」的可视项，避免把落点写回首段。 */
    const restoreGuardUntilRef = useRef(Date.now() + 800);
    const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const progressQueueRef = useRef<Promise<void>>(Promise.resolve());
    const closedRef = useRef(false);
    const mountedRef = useRef(true);
    const secondsRef = useRef({ pending: 0, known: 0, flushing: false });
    /** 卸载兜底 flush 用的稳定引用（卸载清理里不能依赖 useCallback 的最新绑定）。 */
    const flushSecondsRef = useRef<() => Promise<void>>(async () => {});
    const paperKeyRef = useRef(paperKey);
    const modeRef = useRef(mode);
    /** 打开时的轮次快照：reset 成功后立即递增，任何残余写入都会被服务层拒绝。 */
    const epochRef = useRef(session.progress.resetEpoch);
    /** 当前章节的只读快照（供滚动回调判断末段，避免闭包陈旧）。 */
    const chapterRef = useRef<{
      readonly paragraphCount: number;
      readonly isLast: boolean;
    }>({
      paragraphCount: chapters[chapterIndex]?.paragraphCount ?? 0,
      isLast: chapterIndex >= chapters.length - 1,
    });
    useEffect(() => {
      chapterRef.current = {
        paragraphCount: chapters[chapterIndex]?.paragraphCount ?? 0,
        isLast: chapterIndex >= chapters.length - 1,
      };
      // 换章后「已到全书末尾」必须重新判定（只有末章才可能为真）。
      reachedEndRef.current = false;
    }, [chapterIndex, chapters]);

    useEffect(() => {
      chapterIndexRef.current = chapterIndex;
    }, [chapterIndex]);
    useEffect(() => {
      paragraphIndexRef.current = paragraphIndex;
    }, [paragraphIndex]);
    useEffect(() => {
      paperKeyRef.current = paperKey;
    }, [paperKey]);
    useEffect(() => {
      modeRef.current = mode;
    }, [mode]);

    // 打开即把持久化纸色同步给宿主（StatusBar 联动），不等用户首次切换。
    useEffect(() => {
      onPaperThemeChange?.(paperKeyRef.current);
    }, [onPaperThemeChange]);

    /* ---------------- 纸色交叉淡化（单层纯色覆盖，绝不复制列表） ---------------- */
    const departingOpacity = useSharedValue(0);
    const crossfadeGenerationRef = useRef(0);
    const crossfadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearDepartingForGen = useCallback((gen: number) => {
      if (!mountedRef.current || gen !== crossfadeGenerationRef.current) {
        return;
      }
      if (crossfadeTimerRef.current !== null) {
        clearTimeout(crossfadeTimerRef.current);
        crossfadeTimerRef.current = null;
      }
      setDepartingPaper(null);
    }, []);

    const switchPaper = useCallback(
      (nextKey: ReaderPaperKey) => {
        const currentKey = paperKeyRef.current;
        if (nextKey === currentKey) {
          return;
        }
        crossfadeGenerationRef.current += 1;
        const gen = crossfadeGenerationRef.current;
        if (crossfadeTimerRef.current !== null) {
          clearTimeout(crossfadeTimerRef.current);
          crossfadeTimerRef.current = null;
        }
        cancelAnimation(departingOpacity);
        departingOpacity.value = 1;
        setDepartingPaper(readerPaperThemes[currentKey]);
        setPaperKey(nextKey);
        paperKeyRef.current = nextKey;
        const duration = reduceMotion ? REDUCED_MOTION_DURATION_MS : CROSSFADE_MS;
        crossfadeTimerRef.current = setTimeout(() => {
          clearDepartingForGen(gen);
        }, duration + 80);
        requestAnimationFrame(() => {
          if (!mountedRef.current || gen !== crossfadeGenerationRef.current) {
            return;
          }
          departingOpacity.value = withTiming(
            0,
            { duration, easing: Easing.out(Easing.quad) },
            (finished) => {
              'worklet';
              if (!finished) {
                return;
              }
              runOnJS(clearDepartingForGen)(gen);
            },
          );
        });
        onPaperThemeChange?.(nextKey);
        const driver = getMobileDatabase();
        if (driver !== null) {
          void saveReaderPreferences(driver, { paperTheme: nextKey }).catch(() => {
            // 偏好写入失败不打断阅读：下一次切换会再次尝试。
          });
        }
      },
      [clearDepartingForGen, departingOpacity, onPaperThemeChange, reduceMotion],
    );

    const departingStyle = useAnimatedStyle(() => ({ opacity: departingOpacity.value }));

    /* ---------------- 进度落盘（串行队列 + 节流） ---------------- */
    const queueProgressSave = useCallback((): Promise<void> => {
      if (modeRef.current === 'evidence_preview') {
        return progressQueueRef.current;
      }
      const driver = getMobileDatabase();
      if (driver === null) {
        return progressQueueRef.current;
      }
      const snapshot = {
        chapterIndex: chapterIndexRef.current,
        paragraphIndex: paragraphIndexRef.current,
        offset: offsetRef.current,
        reachedBookEnd: reachedEndRef.current,
      };
      const chapterParagraphs =
        chapters[clampChapterIndex(snapshot.chapterIndex, chapters.length)]?.paragraphCount ?? 0;
      const persistParagraphIndex = resolvePersistParagraphIndex({
        chapterIndex: snapshot.chapterIndex,
        chapterCount: chapters.length,
        paragraphIndex: snapshot.paragraphIndex,
        paragraphCount: chapterParagraphs,
        reachedBookEnd: snapshot.reachedBookEnd,
      });
      progressQueueRef.current = progressQueueRef.current.then(async () => {
        try {
          await saveReaderProgress(driver, {
            bookId: session.bookId,
            chapterIndex: snapshot.chapterIndex,
            paragraphIndex: persistParagraphIndex,
            localScrollOffset: snapshot.offset,
            localDate: formatDeviceLocalDate(),
            mode: modeRef.current,
            resetEpoch: epochRef.current,
            nowMs: Date.now(),
          });
        } catch {
          // 落盘失败不阻断阅读；下次滚动 / 切章会重试。
        }
      });
      return progressQueueRef.current;
    }, [chapters.length, session.bookId]);

    const scheduleScrollFlush = useCallback(() => {
      if (scrollTimerRef.current !== null) {
        clearTimeout(scrollTimerRef.current);
      }
      scrollTimerRef.current = setTimeout(() => {
        scrollTimerRef.current = null;
        void queueProgressSave();
      }, SCROLL_FLUSH_MS);
    }, [queueProgressSave]);

    /* ---------------- 有效阅读计时 ---------------- */
    const flushSeconds = useCallback(async (): Promise<void> => {
      const driver = getMobileDatabase();
      const state = secondsRef.current;
      if (driver === null || modeRef.current !== 'reading') {
        return;
      }
      if (state.flushing || state.pending <= 0) {
        return;
      }
      const delta = state.pending;
      state.pending = 0;
      state.flushing = true;
      try {
        const result = await recordActiveReadingTime(driver, {
          bookId: session.bookId,
          localDate: formatDeviceLocalDate(),
          deltaSeconds: delta,
          nowMs: Date.now(),
        });
        state.known = result.activeSeconds;
        if (result.newlyRewarded) {
          showPillToast({ message: '今日有效阅读满三分钟', kind: 'score', points: '+2' });
        }
      } catch {
        // 计时写失败：把秒数放回待写池，下一次 tick 再试。
        state.pending += delta;
      } finally {
        state.flushing = false;
      }
    }, [session.bookId]);

    useEffect(() => {
      flushSecondsRef.current = flushSeconds;
    }, [flushSeconds]);

    useEffect(() => {
      if (mode !== 'reading') {
        return undefined;
      }
      let cancelled = false;
      const driver = getMobileDatabase();
      if (driver !== null) {
        void readDailyReadingSeconds(driver, formatDeviceLocalDate())
          .then((seconds) => {
            if (!cancelled) {
              secondsRef.current.known = seconds;
            }
          })
          .catch(() => {
            // 读不到就按 0 起算；写库时服务层仍会读真实累计。
          });
      }
      return () => {
        cancelled = true;
      };
    }, [mode]);

    useEffect(() => {
      const subscription = AppState.addEventListener('change', (next: AppStateStatus) => {
        if (next === 'active') {
          setAppActive(true);
          return;
        }
        // 切后台 / 失焦：立刻停止计时并把已攒秒数与阅读进度 flush 落库。
        setAppActive(false);
        void flushSeconds();
        void queueProgressSave();
      });
      return () => {
        subscription.remove();
      };
    }, [flushSeconds, queueProgressSave]);

    /* ---------------- 卸载清理 ---------------- */
    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        cancelAnimation(departingOpacity);
        if (scrollTimerRef.current !== null) {
          clearTimeout(scrollTimerRef.current);
          scrollTimerRef.current = null;
        }
        if (crossfadeTimerRef.current !== null) {
          clearTimeout(crossfadeTimerRef.current);
          crossfadeTimerRef.current = null;
        }
        // 组件被宿主直接卸载（未走 requestExit）时兜底 flush 一次，绝不丢已攒秒数。
        void flushSecondsRef.current();
      };
    }, [departingOpacity]);

    /* ---------------- 越界守卫：章节数据变化时钳制 ---------------- */
    useEffect(() => {
      const clamped = clampChapterIndex(chapterIndexRef.current, chapters.length);
      if (clamped !== chapterIndexRef.current) {
        chapterIndexRef.current = clamped;
        setChapterIndex(clamped);
        paragraphIndexRef.current = 0;
        setParagraphIndex(0);
      }
    }, [chapters.length]);

    /* ---------------- 首帧：保存落点（目录点击立即推进 resume） ---------------- */
    const didInitialSaveRef = useRef(false);
    useEffect(() => {
      if (didInitialSaveRef.current) {
        return;
      }
      didInitialSaveRef.current = true;
      void queueProgressSave();
    }, [queueProgressSave]);

    /* ---------------- 前台秒数 tick ---------------- */
    useEffect(() => {
      if (mode !== 'reading' || !appActive) {
        return undefined;
      }
      let lastTick = Date.now();
      const interval = setInterval(() => {
        const now = Date.now();
        const elapsed = Math.round((now - lastTick) / 1000);
        if (elapsed < 1) {
          return;
        }
        lastTick += elapsed * 1000;
        const state = secondsRef.current;
        state.pending += elapsed;
        const knownTotal = state.known + state.pending;
        if (state.pending >= SECONDS_FLUSH_EVERY || knownTotal >= REWARD_THRESHOLD_SECONDS) {
          void flushSeconds();
        }
      }, 1000);
      return () => {
        clearInterval(interval);
      };
    }, [appActive, flushSeconds, mode]);

    /* ---------------- 目录 / 外观面板开合 ---------------- */
    const updatePanel = useCallback(
      (next: ReaderPanel) => {
        setPanel(next);
        setConfirmReset(false);
        onPanelChange?.(next !== 'none');
      },
      [onPanelChange],
    );

    const togglePanel = useCallback(
      (next: Exclude<ReaderPanel, 'none'>) => {
        updatePanel(panel === next ? 'none' : next);
      },
      [panel, updatePanel],
    );

    /* ---------------- 退出 ---------------- */
    const requestExit = useCallback(() => {
      if (closedRef.current) {
        return;
      }
      closedRef.current = true;
      if (scrollTimerRef.current !== null) {
        clearTimeout(scrollTimerRef.current);
        scrollTimerRef.current = null;
      }
      void (async () => {
        await flushSeconds();
        await queueProgressSave();
        // 等队列里所有写入收尾，绝不丢最后一次滚动偏移。
        await progressQueueRef.current;
        if (mountedRef.current) {
          onClose();
        }
      })();
    }, [flushSeconds, onClose, queueProgressSave]);

    /** 收起内部面板（供宿主返回键使用）；没有面板时返回 false。 */
    const closePanel = useCallback((): boolean => {
      if (panel === 'none') {
        return false;
      }
      updatePanel('none');
      return true;
    }, [panel, updatePanel]);

    useImperativeHandle(ref, () => ({ requestExit, closePanel }), [closePanel, requestExit]);

    /* ---------------- 章节切换 ---------------- */
    const goToChapter = useCallback(
      (nextIndex: number) => {
        const clamped = clampChapterIndex(nextIndex, chapters.length);
        if (clamped === chapterIndexRef.current) {
          return;
        }
        // 先落盘旧章与偏移，再把续读位置推到新章首。
        void queueProgressSave();
        chapterIndexRef.current = clamped;
        paragraphIndexRef.current = 0;
        offsetRef.current = 0;
        restoreTargetRef.current = 0;
        restoredRef.current = true;
        reachedEndRef.current = false;
        // 同步更新章节快照，保证紧随其后的落库使用的是新章段数（不等 effect 下一帧）。
        chapterRef.current = {
          paragraphCount: chapters[clamped]?.paragraphCount ?? 0,
          isLast: clamped >= chapters.length - 1,
        };
        setChapterIndex(clamped);
        setParagraphIndex(0);
        setPanel('none');
        setConfirmReset(false);
        onPanelChange?.(false);
        void queueProgressSave();
      },
      [chapters.length, onPanelChange, queueProgressSave],
    );

    /** 目录点击：切章并收起面板。 */
    const handleTocSelect = useCallback(
      (index: number) => {
        goToChapter(index);
      },
      [goToChapter],
    );

    /* ---------------- 字号 ---------------- */
    const changeFontSize = useCallback((next: number) => {
      setFontSize((previous) => {
        const clamped = clampReaderFontSize(next);
        if (clamped === previous) {
          return previous;
        }
        const driver = getMobileDatabase();
        if (driver !== null) {
          void saveReaderPreferences(driver, { fontSize: clamped }).catch(() => {
            // 偏好写入失败不阻断当前会话。
          });
        }
        return clamped;
      });
    }, []);

    /** 字号变化后把当前可见段重新锚到顶部，避免用户丢失位置。 */
    const fontAnchorReadyRef = useRef(false);
    useEffect(() => {
      if (!fontAnchorReadyRef.current) {
        // 首次挂载由 tryRestoreScroll 负责落点，这里跳过，避免与首帧恢复竞争。
        fontAnchorReadyRef.current = true;
        return undefined;
      }
      const index = paragraphIndexRef.current;
      if (index <= 0) {
        return undefined;
      }
      // 字号改变会重排正文：等下一帧再按段落索引锚回顶部。
      const handle = requestAnimationFrame(() => {
        try {
          listRef.current?.scrollToIndex({ index, animated: false, viewPosition: 0 });
        } catch {
          // 未测量项由 onScrollToIndexFailed 兜底。
        }
      });
      return () => {
        cancelAnimationFrame(handle);
      };
    }, [fontSize]);

    /* ---------------- 从头重读 ---------------- */
    const performReset = useCallback(() => {
      const driver = getMobileDatabase();
      if (driver === null) {
        showPillToast({ message: '本地书房还没准备好，稍后再试一次', kind: 'poke' });
        return;
      }
      setConfirmReset(false);
      void (async () => {
        // 先排空旧写入，避免旧快照在 reset 之后把 resume 写回去。
        await progressQueueRef.current;
        let resetResult: { readonly resetEpoch: number };
        try {
          resetResult = await resetReaderProgress(driver, {
            bookId: session.bookId,
            localDate: formatDeviceLocalDate(),
            nowMs: Date.now(),
          });
        } catch {
          showPillToast({ message: '这次没重置成功，再点一次就好', kind: 'poke' });
          return;
        }
        chapterIndexRef.current = 0;
        paragraphIndexRef.current = 0;
        offsetRef.current = 0;
        restoreTargetRef.current = 0;
        restoredRef.current = true;
        didInitialSaveRef.current = true;
        // 立即切到新轮次：此后任何残留 flush 都带新 epoch，不会被服务层拒绝，
        // 而 reset 之前已排队的旧快照带旧 epoch，会被拒绝。
        epochRef.current = resetResult.resetEpoch;
        setChapterIndex(0);
        setParagraphIndex(0);
        setPanel('none');
        onPanelChange?.(false);
        listRef.current?.scrollToOffset({ offset: 0, animated: false });
        showPillToast({ message: '已重置阅读进度，从第一章重新开始', kind: 'checkin' });
      })();
    }, [onPanelChange, session.bookId]);

    /* ---------------- 正文列表 ---------------- */
    const paragraphItems = useMemo<readonly ParagraphItem[]>(() => {
      const paragraphs = chapter?.paragraphs ?? [];
      return paragraphs.map((text, index) => ({
        id: `${chapter?.id ?? 'chapter'}-${index}`,
        text,
      }));
    }, [chapter]);

    const lineHeight = Math.round(fontSize * LINE_HEIGHT_RATIO);
    const titleFontSize = Math.round(fontSize * 1.28);
    const titleLineHeight = Math.round(titleFontSize * 1.36);

    const handleViewableItemsChanged = useRef(
      (info: { readonly viewableItems: readonly { readonly index: number | null }[] }): void => {
        const guardActive = Date.now() < restoreGuardUntilRef.current;
        const first = info.viewableItems.find((item) => item.index !== null);
        if (first !== undefined && first.index !== null) {
          const nextIndex = first.index;
          // 首帧恢复窗口内，比续读更靠前的可视项是恢复前的中间态，绝不写回。
          const rewind =
            guardActive &&
            (nextIndex < paragraphIndexRef.current ||
              (nextIndex === 0 &&
                paragraphIndexRef.current === initialParagraphIndex &&
                initialParagraphIndex > 0));
          if (!rewind && nextIndex !== paragraphIndexRef.current) {
            paragraphIndexRef.current = nextIndex;
            setParagraphIndex(nextIndex);
            void queueProgressSave();
          }
        }
      },
    ).current;

    const viewabilityConfig = useRef({
      itemVisiblePercentThreshold: 12,
      minimumViewTime: 60,
    }).current;
    /**
     * 内容高度 / 视口高度测量完成后更新「是否已到全书末尾」。
     *
     * 不可滚动（`contentHeight <= viewportHeight`）时整章完全可见：
     * 末章即视为读完（短书 1 章 1 段底部可见即 100%），非末章不算完读。
     */
    const updateEndReached = useCallback(
      (contentHeight: number, viewportHeight: number, offsetY: number): void => {
        const isLast = chapterRef.current.isLast;
        if (!isLast || contentHeight <= 0 || viewportHeight <= 0) {
          if (reachedEndRef.current) {
            reachedEndRef.current = false;
            void queueProgressSave();
          }
          return;
        }
        const atEnd =
          contentHeight <= viewportHeight ||
          offsetY + viewportHeight >= contentHeight - 24;
        if (atEnd !== reachedEndRef.current) {
          reachedEndRef.current = atEnd;
          void queueProgressSave();
        }
      },
      [queueProgressSave],
    );

    const handleScroll = useCallback(
      (event: {
        readonly nativeEvent: {
          readonly contentOffset: { readonly y: number };
          readonly contentSize: { readonly height: number };
          readonly layoutMeasurement: { readonly height: number };
        };
      }) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        const y = Math.max(0, contentOffset.y);
        offsetRef.current = y;
        updateEndReached(contentSize.height, layoutMeasurement.height, y);
        if (!restoredRef.current) {
          // 首帧恢复期间的滚动事件可能来自恢复前的 0，绝不覆盖目标偏移。
          if (y === 0) {
            return;
          }
        }
        scheduleScrollFlush();
      },
      [scheduleScrollFlush, updateEndReached],
    );

    const tryRestoreScroll = useCallback((contentHeight?: number) => {
      if (restoredRef.current) {
        return;
      }
      const target = restoreTargetRef.current;
      if (target > 0) {
        // 内容还没测量到目标偏移（首帧高度不足）时继续等下一次 onContentSizeChange，
        // 否则 scrollToOffset 会被 FlatList 静默吞掉，续读位置就丢了。
        if (contentHeight !== undefined && contentHeight > 0 && contentHeight <= target) {
          return;
        }
        listRef.current?.scrollToOffset({ offset: target, animated: false });
        restoredRef.current = true;
        offsetRef.current = target;
        return;
      }
      // 没有像素偏移但续读落在章中段（例如上次切换章节后直接退出）：按段落索引回锚。
      const index = paragraphIndexRef.current;
      if (index > 0) {
        requestAnimationFrame(() => {
          try {
            listRef.current?.scrollToIndex({ index, animated: false, viewPosition: 0 });
          } catch {
            // 未测量项由 onScrollToIndexFailed 兜底。
          }
        });
      }
      restoredRef.current = true;
      offsetRef.current = 0;
    }, []);


    const renderParagraph = useCallback(
      ({ item }: ListRenderItemInfo<ParagraphItem>): ReactElement => (
        <SansText
          maxFontSizeMultiplier={0}
          style={{
            fontSize,
            lineHeight,
            color: paperTheme.ink,
            marginBottom: PARAGRAPH_GAP,
          }}
        >
          {item.text}
        </SansText>
      ),
      [fontSize, lineHeight, paperTheme.ink],
    );

    const header = useMemo(
      () => (
        <View style={styles.chapterHead}>
          <SansText
            style={{
              fontSize: 11,
              lineHeight: 15,
              fontWeight: '600',
              letterSpacing: 1.2,
              color: paperTheme.ink2,
            }}
          >
            {`第 ${chapterIndex + 1} / ${chapters.length} 章`}
          </SansText>
          <SerifText
            maxFontSizeMultiplier={0}
            style={{
              fontSize: titleFontSize,
              lineHeight: titleLineHeight,
              color: paperTheme.ink,
              marginTop: 10,
            }}
          >
            {chapter?.title ?? session.title}
          </SerifText>
          <View style={[styles.chapterHairline, { backgroundColor: paperTheme.hairline }]} />
        </View>
      ),
      [
        chapter?.title,
        chapterIndex,
        chapters.length,
        paperTheme.hairline,
        paperTheme.ink,
        paperTheme.ink2,
        session.title,
        titleFontSize,
        titleLineHeight,
      ],
    );

    const footer = useMemo(
      () => (
        <View style={styles.chapterFoot}>
          <View style={[styles.footHairline, { backgroundColor: paperTheme.hairline }]} />
          <View style={styles.footActions}>
            <Pressable
              onPress={() => {
                goToChapter(chapterIndex - 1);
              }}
              disabled={chapterIndex <= 0}
              accessibilityRole="button"
              accessibilityLabel="上一章"
              accessibilityState={{ disabled: chapterIndex <= 0 }}
              style={({ pressed }) => [
                styles.footKey,
                { borderColor: paperTheme.hairline },
                chapterIndex <= 0 ? styles.disabled : null,
                pressed && chapterIndex > 0 ? styles.pressed : null,
              ]}
            >
              <ChevronLeft size={15} strokeWidth={1.9} color={paperTheme.ink2} />
              <SansText style={{ fontSize: 13, lineHeight: 17, color: paperTheme.ink2 }}>
                上一章
              </SansText>
            </Pressable>
            {isLastChapter ? (
              <SansText style={{ fontSize: 12.5, lineHeight: 17, color: paperTheme.ink2 }}>
                已读至全书末尾
              </SansText>
            ) : (
              <Pressable
                onPress={() => {
                  goToChapter(chapterIndex + 1);
                }}
                accessibilityRole="button"
                accessibilityLabel="下一章"
                style={({ pressed }) => [
                  styles.footKey,
                  { borderColor: paperTheme.hairline },
                  pressed ? styles.pressed : null,
                ]}
              >
                <SansText style={{ fontSize: 13, lineHeight: 17, color: paperTheme.ink2 }}>
                  下一章
                </SansText>
                <ChevronRight size={15} strokeWidth={1.9} color={paperTheme.ink2} />
              </Pressable>
            )}
          </View>
        </View>
      ),
      [chapterIndex, goToChapter, isLastChapter, paperTheme.hairline, paperTheme.ink2, paperTheme.ink2],
    );

    /* ---------------- 渲染 ---------------- */
    return (
      <View style={[StyleSheet.absoluteFill, styles.root, { backgroundColor: paperTheme.paper }]}>
        {/* 顶栏：不透明纸色实底 + 状态栏安全区，正文上滚不撞系统图标。 */}
        <View
          style={[
            styles.topBar,
            { backgroundColor: paperTheme.paper, paddingTop: insets.top },
          ]}
        >
          <View style={styles.topBarRow}>
            <ReaderIconKey
              icon={ArrowLeft}
              label="退出阅读并保存进度"
              onPress={requestExit}
              theme={paperTheme}
            />
            <Pressable
              style={styles.topTitle}
              onPress={() => {
                togglePanel('toc');
              }}
              accessibilityRole="button"
              accessibilityLabel={`《${session.title}》${chapter?.title ?? ''}，打开章节目录`}
            >
              <SansText
                numberOfLines={1}
                style={{ fontSize: 14, lineHeight: 19, fontWeight: '600', color: paperTheme.ink }}
              >
                {chapter?.title ?? session.title}
              </SansText>
            </Pressable>
            <ReaderTextKey
              label="目录"
              accessibilityLabel="打开章节目录"
              active={panel === 'toc'}
              onPress={() => {
                togglePanel('toc');
              }}
              theme={paperTheme}
            />
            <ReaderTextKey
              label="Aa"
              accessibilityLabel="调整字号与纸色"
              active={panel === 'appearance'}
              onPress={() => {
                togglePanel('appearance');
              }}
              theme={paperTheme}
            />
          </View>
          <View style={[styles.topBarHairline, { backgroundColor: paperTheme.hairline }]} />
        </View>

        {/* 正文：单份 FlatList，绝不复制两棵大列表。 */}
        <FlatList
          key={chapter?.id ?? 'empty'}
          ref={listRef}
          data={paragraphItems}
          renderItem={renderParagraph}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          contentContainerStyle={styles.bodyContent}
          style={styles.body}
          showsVerticalScrollIndicator={false}
          onScroll={handleScroll}
          scrollEventThrottle={16}
          onLayout={(event) => {
            listHeightRef.current = event.nativeEvent.layout.height;
            tryRestoreScroll();
          }}
          onContentSizeChange={(_width, height) => {
            tryRestoreScroll(height);
            // 内容高度足够后判断「不可滚动 / 已到底」，覆盖短书与首帧整章可见的情况。
            updateEndReached(height, listHeightRef.current, offsetRef.current);
          }}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={9}
          removeClippedSubviews
          onViewableItemsChanged={handleViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
          onScrollToIndexFailed={(info) => {
            listRef.current?.scrollToOffset({
              offset: Math.max(0, info.averageItemLength * info.index),
              animated: false,
            });
          }}
          ListEmptyComponent={
            <SansText style={{ fontSize: 14, lineHeight: 21, color: paperTheme.ink2 }}>
              这一章还没有正文，切到相邻章节继续读。
            </SansText>
          }
        />

        {/* 纸色切换覆盖层：仅一层旧纸色纯色，pointerEvents none，绝不复制正文。 */}
        {departingPaper === null ? null : (
          <Animated.View
            pointerEvents="none"
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: departingPaper.paper },
              departingStyle,
            ]}
          />
        )}

        {/* 面板：遮罩 + 底部实底纸色卡。 */}
        {panel === 'none' ? null : (
          <View style={StyleSheet.absoluteFill}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="收起面板"
              style={[styles.scrim, { backgroundColor: colors.ink, opacity: 0.22 }]}
              onPress={() => {
                updatePanel('none');
              }}
            />
            {panel === 'toc' ? (
              <PanelShell title={`章节目录 · ${chapters.length} 章`} theme={paperTheme} bottomInset={insets.bottom}>
                <FlatList
                  data={chapters}
                  keyExtractor={(item) => item.id}
                  style={styles.tocList}
                  contentContainerStyle={styles.tocContent}
                  showsVerticalScrollIndicator={false}
                  renderItem={({ item, index }) => {
                    const active = index === chapterIndex;
                    return (
                      <Pressable
                        onPress={() => {
                          handleTocSelect(index);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={`第 ${index + 1} 章 ${item.title}`}
                        accessibilityState={{ selected: active }}
                        style={({ pressed }) => [
                          styles.tocRow,
                          active ? { backgroundColor: paperTheme.hairline } : null,
                          pressed ? styles.pressed : null,
                        ]}
                      >
                        <SansText
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            fontSize: 14,
                            lineHeight: 19,
                            fontWeight: active ? '600' : '400',
                            color: active ? paperTheme.ink : paperTheme.ink2,
                          }}
                        >
                          {`${index + 1}. ${item.title}`}
                        </SansText>
                        {active ? (
                          <SansText style={{ fontSize: 10.5, lineHeight: 14, color: paperTheme.ink2 }}>
                            在读
                          </SansText>
                        ) : null}
                      </Pressable>
                    );
                  }}
                />
              </PanelShell>
            ) : (
              <PanelShell title="外观与纸色" theme={paperTheme} bottomInset={insets.bottom}>
                <View style={styles.paperRow}>
                  {PAPER_OPTIONS.map((option) => {
                    const selected = option.key === paperKey;
                    return (
                      <Pressable
                        key={option.key}
                        onPress={() => {
                          switchPaper(option.key);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={`切换到${option.label}纸色`}
                        accessibilityState={{ selected }}
                        style={({ pressed }) => [styles.paperKey, pressed ? styles.pressed : null]}
                      >
                        <View
                          style={[
                            styles.paperSwatch,
                            {
                              backgroundColor: readerPaperThemes[option.key].paper,
                              borderColor: selected ? paperTheme.ink : paperTheme.hairline,
                            },
                          ]}
                        />
                        <SansText
                          style={{
                            fontSize: 12.5,
                            lineHeight: 17,
                            fontWeight: selected ? '600' : '400',
                            color: selected ? paperTheme.ink : paperTheme.ink2,
                          }}
                        >
                          {option.label}
                        </SansText>
                      </Pressable>
                    );
                  })}
                </View>
                <View style={[styles.panelHairlineInner, { backgroundColor: paperTheme.hairline }]} />
                <View style={styles.fontRow}>
                  <SansText style={{ fontSize: 12.5, lineHeight: 17, color: paperTheme.ink2 }}>
                    正文字号
                  </SansText>
                  <View style={styles.fontControls}>
                    <Pressable
                      onPress={() => {
                        changeFontSize(stepReaderFontSize(fontSize, -1));
                      }}
                      disabled={fontSize <= FONT_MIN}
                      accessibilityRole="button"
                      accessibilityLabel="调小字号"
                      accessibilityState={{ disabled: fontSize <= FONT_MIN }}
                      style={({ pressed }) => [
                        styles.fontKey,
                        { borderColor: paperTheme.hairline },
                        fontSize <= FONT_MIN ? styles.disabled : null,
                        pressed && fontSize > FONT_MIN ? styles.pressed : null,
                      ]}
                    >
                      <SansText style={{ fontSize: 14, lineHeight: 18, color: paperTheme.ink }}>A-</SansText>
                    </Pressable>
                    <SansText
                      style={{
                        minWidth: 62,
                        textAlign: 'center',
                        fontSize: 14,
                        lineHeight: 18,
                        fontWeight: '600',
                        color: paperTheme.ink,
                      }}
                    >
                      {`${fontSize} 号`}
                    </SansText>
                    <Pressable
                      onPress={() => {
                        changeFontSize(stepReaderFontSize(fontSize, 1));
                      }}
                      disabled={fontSize >= FONT_MAX}
                      accessibilityRole="button"
                      accessibilityLabel="调大字号"
                      accessibilityState={{ disabled: fontSize >= FONT_MAX }}
                      style={({ pressed }) => [
                        styles.fontKey,
                        { borderColor: paperTheme.hairline },
                        fontSize >= FONT_MAX ? styles.disabled : null,
                        pressed && fontSize < FONT_MAX ? styles.pressed : null,
                      ]}
                    >
                      <SansText style={{ fontSize: 14, lineHeight: 18, color: paperTheme.ink }}>A+</SansText>
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        changeFontSize(FONT_DEFAULT);
                      }}
                      disabled={fontSize === FONT_DEFAULT}
                      accessibilityRole="button"
                      accessibilityLabel="恢复默认字号"
                      accessibilityState={{ disabled: fontSize === FONT_DEFAULT }}
                      style={({ pressed }) => [
                        styles.defaultKey,
                        { backgroundColor: paperTheme.hairline },
                        fontSize === FONT_DEFAULT ? styles.disabled : null,
                        pressed && fontSize !== FONT_DEFAULT ? styles.pressed : null,
                      ]}
                    >
                      <SansText style={{ fontSize: 12, lineHeight: 16, color: paperTheme.ink }}>
                        默认
                      </SansText>
                    </Pressable>
                  </View>
                </View>
                <View style={[styles.panelHairlineInner, { backgroundColor: paperTheme.hairline }]} />
                <Pressable
                  onPress={() => {
                    if (!confirmReset) {
                      setConfirmReset(true);
                      return;
                    }
                    performReset();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={confirmReset ? '确认从头重读' : '从头重读'}
                  style={({ pressed }) => [styles.resetRow, pressed ? styles.pressed : null]}
                >
                  <SansText
                    style={{
                      fontSize: 13.5,
                      lineHeight: 18,
                      fontWeight: confirmReset ? '600' : '400',
                      color: confirmReset ? colors.warning : paperTheme.ink2,
                    }}
                  >
                    {confirmReset ? '确认从头重读' : '从头重读'}
                  </SansText>
                  <SansText style={{ fontSize: 11.5, lineHeight: 15, color: paperTheme.ink2 }}>
                    {confirmReset ? '再点一次即清零进度' : '回到第一章开头'}
                  </SansText>
                </Pressable>
              </PanelShell>
            )}
          </View>
        )}
      </View>
    );
  },
);

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  topBar: {
    zIndex: 2,
  },
  topBarRow: {
    height: BAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 2,
    paddingHorizontal: 6,
  },
  topBarHairline: {
    height: StyleSheet.hairlineWidth,
  },
  iconKeyHit: {
    width: TOUCH,
    height: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconKeyCircle: {
    width: 36,
    height: 36,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topTitle: {
    flex: 1,
    minHeight: TOUCH,
    justifyContent: 'center',
    paddingHorizontal: 6,
    rowGap: 1,
  },
  textKey: {
    minWidth: TOUCH,
    height: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    paddingHorizontal: BODY_PADDING_H,
    paddingTop: 20,
    paddingBottom: 32,
  },
  chapterHead: {
    paddingBottom: 18,
  },
  chapterHairline: {
    height: StyleSheet.hairlineWidth,
    marginTop: 18,
  },
  chapterFoot: {
    paddingTop: 12,
  },
  footHairline: {
    height: StyleSheet.hairlineWidth,
  },
  footActions: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingTop: 18,
  },
  footKey: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 4,
    paddingHorizontal: 14,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  scrim: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  panel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: radii.sheet,
    borderTopRightRadius: radii.sheet,
    paddingTop: 2,
    maxHeight: '68%',
  },
  panelHairline: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 18,
  },
  panelHead: {
    paddingHorizontal: 22,
    paddingTop: 16,
    paddingBottom: 10,
  },
  panelHairlineInner: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 22,
    marginVertical: 14,
  },
  tocList: {
    flexGrow: 0,
  },
  tocContent: {
    paddingHorizontal: 10,
    paddingBottom: 8,
  },
  tocRow: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    paddingHorizontal: 12,
    borderRadius: radii.well,
  },
  paperRow: {
    flexDirection: 'row',
    columnGap: 10,
    paddingHorizontal: 22,
  },
  paperKey: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    paddingHorizontal: 12,
    borderRadius: radii.full,
  },
  paperSwatch: {
    width: 22,
    height: 22,
    borderRadius: radii.full,
    borderWidth: 1.5,
  },
  fontRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 10,
    paddingHorizontal: 22,
  },
  fontControls: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
  },
  fontKey: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  defaultKey: {
    minWidth: TOUCH,
    height: 32,
    paddingHorizontal: 12,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  resetRow: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingHorizontal: 22,
    paddingBottom: 6,
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.7,
  },
});

/** 只读导出的辅助函数：宿主 / 测试可复用同一字号口径。 */
export {
  READER_FONT_DEFAULT as FONT_DEFAULT,
  READER_FONT_MAX as FONT_MAX,
  READER_FONT_MIN as FONT_MIN,
  clampReaderFontSize,
  stepReaderFontSize,
};
