/**
 * M0-4 阅读负载 + Skia 防闪帧墨滴探针。
 *
 * 同时验证四件事：
 * 1. 2 万字以上真实中文 + 思源宋体 Regular 的长文滚动负载（可切到系统无衬线对照）；
 * 2. 三档护眼纸色（纯白 / 暖米 / 夜读墨绿），仅本页局部状态（DESIGN.md PO-2）；
 * 3. `makeImageFromView` 墨滴切色时序：快照 → 覆盖层提交 2 帧 → 再切底层纸色 →
 *    Reanimated 350ms 圆形遮罩扩散 → 卸载覆盖层并 dispose 快照；快照失败时回退
 *    200ms 交叉淡化，绝不崩溃；
 * 4. 「连测 10 次求中位数」压测，按 ≤50ms / >50ms 给出静态定案。
 *
 * 仿真翻页探针和墨滴切色探针可从顶部入口切换。
 * - 两页真实中文正文（取自 PROBE_ARTICLE）+ 三档护眼纸色；
 * - 复用 production `compileCurlRuntimeEffect`（内部 CURL_PAGE_SKSL）与具名
 *   `CurlPageOverlay`：正翻覆盖 current / 底层 next，反翻覆盖 prev / 底层 current；
 * - 拖角（Pan 手势跟手）与按钮正反翻；复用 production 分页快照池管理快照生命周期
 *   （槽位预算、promote、延迟 dispose），显示 Shader 编译状态、单次
 *   `makeImageFromView` 耗时 ms、像素预算槽位上限与单页快照估算 MiB；
 * - 抓图内层保持独立实际 viewport 宽高、`collapsable={false}`、不透明纸色，
 *   不含 opacity / transform / Canvas / 控件；只有外壳可隐藏。异步抓图带 token、
 *   卸载与切后台统一清理，绝不在覆盖层仍绘制时释放快照。
 *
 * DESIGN.md PO-1：套用 SERIF_FONT_FAMILY 的 Text 一律不出现字重声明。
 */
import {
  Canvas,
  Circle,
  Group,
  Image as SkiaImage,
  makeImageFromView,
  type SkImage,
} from '@shopify/react-native-skia';
import { Link } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppState,
  PixelRatio,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type AppStateStatus,
  type LayoutChangeEvent,
} from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  Easing,
  cancelAnimation,
  runOnJS,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { ReaderFontFamily } from '../src/db/app-meta';
import { countHanCharacters, PROBE_ARTICLE } from '../src/probe/article';
import { PAPER_THEMES, nextPaperKey, paperThemeOf, type PaperKey, type PaperTheme } from '../src/probe/paper';
import { readerFontStyle, type ReaderFontMode } from '../src/probe/reader-font';
import { CurlPageOverlay } from '../src/reader/CurlPageOverlay';
import { ReaderBodyText } from '../src/reader/ReaderBodyText';
import { compileCurlRuntimeEffect } from '../src/reader/curl-shader';
import {
  createPageSnapshotPool,
  estimatePageSnapshotBytes,
  resolveSnapshotSlotBudget,
  type PageSnapshotPool,
} from '../src/reader/page-snapshot-pool';
import {
  CROSSFADE_FALLBACK_MS,
  DROPLET_REVEAL_MS,
  REDUCED_MOTION_FADE_MS,
  SNAPSHOT_COMMIT_FRAMES,
  STRESS_RUN_COUNT,
  describeSnapshotError,
  waitFrames,
  type SnapshotOutcome,
} from '../src/probe/snapshot';
import {
  DROPLET_BUDGET_MS,
  formatMedian,
  judgeDroplet,
  maximum,
  median,
  minimum,
  round1,
} from '../src/probe/stats';
import { SerifText } from '../src/theme';

const FELT = '#0E3B2C';
const RUST = '#C9500F';

const ARTICLE_CJK_COUNT = countHanCharacters(PROBE_ARTICLE);

/* ------------------------------------------------------------------ */
/* 顶部轻量切换：墨滴探针 / 仿真翻页探针                                 */
/* ------------------------------------------------------------------ */

type ProbeMode = 'droplet' | 'curl';

const PROBE_MODE_OPTIONS: readonly {
  readonly key: ProbeMode;
  readonly label: string;
  readonly accessibilityLabel: string;
}[] = [
  { key: 'droplet', label: '墨滴切色', accessibilityLabel: '切换到墨滴切色探针' },
  { key: 'curl', label: '仿真翻页', accessibilityLabel: '切换到仿真翻页探针' },
];

/* ------------------------------------------------------------------ */
/* T-VAN-320-3B-CURL AC5：仿真翻页探针常量与纯函数                       */
/* ------------------------------------------------------------------ */

type CurlPageIndex = 0 | 1;
type CurlDirection = 1 | -1;
type CurlSnapshotSlot = 'current' | 'prev';

interface CurlProbePage {
  readonly index: CurlPageIndex;
  readonly key: string;
  readonly eyebrow: string;
  readonly heading: string;
  readonly body: string;
}

/** 两页真实中文正文：直接取自 2 万字探针长文的两个真实章节首段。 */
const CURL_PAGE_0: CurlProbePage = {
  index: 0,
  key: 'curl-page-0',
  eyebrow: '仿真探针 · 第一页',
  heading: PROBE_ARTICLE.sections[0]?.heading ?? '纸上的月光',
  body: PROBE_ARTICLE.sections[0]?.paragraphs[0] ?? PROBE_ARTICLE.title,
};

const CURL_PAGE_1: CurlProbePage = {
  index: 1,
  key: 'curl-page-1',
  eyebrow: '仿真探针 · 第二页',
  heading: PROBE_ARTICLE.sections[1]?.heading ?? '墨痕深处',
  body: PROBE_ARTICLE.sections[1]?.paragraphs[0] ?? PROBE_ARTICLE.byline,
};

function curlPageOf(index: CurlPageIndex): CurlProbePage {
  return index === 0 ? CURL_PAGE_0 : CURL_PAGE_1;
}

/** 拖角落点：下 55% 区域，左半反翻 / 右半正翻。 */
const CURL_DRAG_ZONE_RATIO = 0.45;
/** 拖动进度映射行程：视口宽的 72%。 */
const CURL_DRAG_SPAN_RATIO = 0.72;
/** 松手提交阈值：进度 ≥ 28% 完成翻页，否则回弹取消。 */
const CURL_COMMIT_PROGRESS = 0.28;
/** 按钮/提交翻页落下时长（ms）与取消回弹时长（ms）。 */
const CURL_SETTLE_MS = 360;
const CURL_CANCEL_MS = 200;
/** 抓图内层候选页切换后等待布局提交的兜底超时（ms）。 */
const CURL_LAYOUT_TIMEOUT_MS = 120;

type CurlShaderEffect = NonNullable<ReturnType<typeof compileCurlRuntimeEffect>>;
type CurlSnapshotPool = PageSnapshotPool<SkImage>;

interface CurlShaderState {
  readonly status: 'compiling' | 'ready' | 'failed';
  readonly effect: CurlShaderEffect | null;
  readonly message: string;
}

interface ActiveCurlTurn {
  readonly direction: CurlDirection;
  readonly fromIndex: CurlPageIndex;
  readonly toIndex: CurlPageIndex;
  readonly sourceKey: string;
  readonly image: SkImage;
  readonly session: number;
}

/** 覆盖层卸载后至少等 2 帧（rAF）；切后台 rAF 暂停时用超时兜底，绝不悬挂。 */
function waitForOverlayCommit(): Promise<void> {
  const fallbackMs = CURL_LAYOUT_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      resolve();
    };
    timer = setTimeout(finish, fallbackMs);
    void waitFrames(SNAPSHOT_COMMIT_FRAMES).then(finish, finish);
  });
}

function resolveCurlDragDirection(
  x: number,
  y: number,
  width: number,
  height: number,
): CurlDirection | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || width <= 0 || height <= 0) {
    return null;
  }
  if (y < height * CURL_DRAG_ZONE_RATIO) {
    return null;
  }
  return x < width / 2 ? -1 : 1;
}

function canCurlTurnFrom(index: CurlPageIndex, direction: CurlDirection): boolean {
  const to = index + direction;
  return to === 0 || to === 1;
}

function formatMiB(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return `${mib.toFixed(2)} MiB`;
}

type Phase = 'idle' | 'capturing' | 'revealing';

interface SnapshotOverlayState {
  /** 快照图像：记录的是「切换前」纸色的整屏画面。 */
  readonly image: SkImage;
}

interface CrossfadeOverlayState {
  readonly fromTheme: PaperTheme;
  readonly reason: string;
}

export default function ReaderProbeScreen(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const reduceMotion = useReducedMotion();

  const [probeMode, setProbeMode] = useState<ProbeMode>('droplet');
  const [paperKey, setPaperKey] = useState<PaperKey>('white');
  const [fontMode, setFontMode] = useState<ReaderFontMode>('serif');
  const [phase, setPhase] = useState<Phase>('idle');
  const [snapshotOverlay, setSnapshotOverlay] = useState<SnapshotOverlayState | null>(null);
  const [crossfadeOverlay, setCrossfadeOverlay] = useState<CrossfadeOverlayState | null>(null);
  const [lastOutcome, setLastOutcome] = useState<SnapshotOutcome | null>(null);
  const [samples, setSamples] = useState<readonly number[]>([]);
  const [failures, setFailures] = useState<readonly string[]>([]);
  const [stressRunning, setStressRunning] = useState(false);
  const [stressNote, setStressNote] = useState<string | null>(null);
  const [fallbackCount, setFallbackCount] = useState(0);
  /** 被截屏阅读器的实测尺寸：Skia 覆盖层必须用它对齐，而不是窗口尺寸。 */
  const [readerSize, setReaderSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  const readerRef = useRef<View | null>(null);
  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const themeRef = useRef<PaperKey>('white');
  const snapshotRef = useRef<SkImage | null>(null);

  const revealRadius = useSharedValue(0);
  const revealFade = useSharedValue(1);
  const crossfadeOpacity = useSharedValue(0);

  useEffect(() => {
    themeRef.current = paperKey;
  }, [paperKey]);

  useEffect(
    () => () => {
      mountedRef.current = false;
      cancelAnimation(revealRadius);
      cancelAnimation(revealFade);
      cancelAnimation(crossfadeOpacity);
      snapshotRef.current?.dispose?.();
      snapshotRef.current = null;
    },
    [crossfadeOpacity, revealFade, revealRadius],
  );

  const maxRadius = Math.hypot(readerSize.width, readerSize.height) + 8;

  /** 仅 reduced-motion 使用：快照覆盖层整体淡出。 */
  const revealFadeStyle = useAnimatedStyle(() => {
    return { opacity: revealFade.value };
  });

  const crossfadeStyle = useAnimatedStyle(() => {
    return { opacity: crossfadeOpacity.value };
  });

  /** 覆盖层卸载 + 原生图像释放。先摘树，等 2 帧确认 Skia 不再引用，再 dispose。 */
  const teardownOverlays = useCallback(async () => {
    setSnapshotOverlay(null);
    setCrossfadeOverlay(null);
    await waitFrames(SNAPSHOT_COMMIT_FRAMES);
    snapshotRef.current?.dispose?.();
    snapshotRef.current = null;
    revealRadius.value = 0;
    revealFade.value = 1;
    crossfadeOpacity.value = 0;
  }, [crossfadeOpacity, revealFade, revealRadius]);

  /** 快照失败兜底：200ms 交叉淡化（旧纸色纯色层淡出，无黑帧）。 */
  const crossfadeTo = useCallback(
    async (nextKey: PaperKey, reason: string) => {
      const fromTheme = paperThemeOf(themeRef.current);
      setPhase('capturing');
      setFallbackCount((count) => count + 1);
      setLastOutcome({ status: 'failed', elapsedMs: CROSSFADE_FALLBACK_MS, reason });
      themeRef.current = nextKey;
      setPaperKey(nextKey);
      setCrossfadeOverlay({ fromTheme, reason });
      crossfadeOpacity.value = 1;
      setPhase('revealing');
      await new Promise<void>((resolve) => {
        crossfadeOpacity.value = withTiming(
          0,
          { duration: CROSSFADE_FALLBACK_MS, easing: Easing.out(Easing.quad) },
          (finished) => {
            if (finished) {
              runOnJS(resolve)();
            }
          },
        );
      });
      if (!mountedRef.current) {
        return;
      }
      setCrossfadeOverlay(null);
      crossfadeOpacity.value = 0;
      setPhase('idle');
    },
    [crossfadeOpacity],
  );

  /** 单次墨滴切色。调用方负责 busyRef，防止重入。 */
  const runDropletOnce = useCallback(
    async (nextKey: PaperKey): Promise<SnapshotOutcome> => {
      const startedAt = performance.now();
      // 抓图一开始就锁住模式切换（phase 立即离开 idle），避免截屏对象被切换卸载。
      setPhase('capturing');
      let snapshot: SkImage | null = null;
      try {
        snapshot = await makeImageFromView(readerRef);
      } catch (error) {
        const reason = describeSnapshotError(error);
        await crossfadeTo(nextKey, reason);
        return { status: 'failed', elapsedMs: performance.now() - startedAt, reason };
      }

      if (snapshot === null) {
        const reason = 'makeImageFromView 返回 null（视图拍平或尚未上屏）';
        await crossfadeTo(nextKey, reason);
        return { status: 'failed', elapsedMs: performance.now() - startedAt, reason };
      }

      const elapsedMs = performance.now() - startedAt;
      const capture = snapshot;

      // 1) 先挂覆盖层：同一帧内把快照铺满阅读器区域。
      snapshotRef.current = capture;
      revealRadius.value = 0;
      revealFade.value = 1;
      crossfadeOpacity.value = 0;
      setSnapshotOverlay({ image: capture });
      setPhase('capturing');
      setLastOutcome({ status: 'ok', elapsedMs, frames: SNAPSHOT_COMMIT_FRAMES });

      // 2) 等 2 帧，确保覆盖层已整屏提交。
      await waitFrames(SNAPSHOT_COMMIT_FRAMES);
      if (!mountedRef.current) {
        return { status: 'ok', elapsedMs, frames: SNAPSHOT_COMMIT_FRAMES };
      }

      // 3) 覆盖层就位之后才切换底层纸色。
      themeRef.current = nextKey;
      setPaperKey(nextKey);
      setPhase('revealing');

      /*
       * 4) 圆形遮罩扩散；reduced-motion 走 150ms 淡出。
       * 动画起点落在「覆盖层已经提交」的这一帧之后，避免新纸色在覆盖层上屏前
       * 露出；这也是连测时每次都要重新走同一路径的原因。
       */
      const duration = reduceMotion ? REDUCED_MOTION_FADE_MS : DROPLET_REVEAL_MS;
      await waitFrames(1);
      await new Promise<void>((resolve) => {
        if (reduceMotion) {
          revealFade.value = withTiming(
            0,
            { duration, easing: Easing.out(Easing.quad) },
            (finished) => {
              if (finished) {
                runOnJS(resolve)();
              }
            },
          );
          return;
        }
        revealRadius.value = withTiming(
          maxRadius,
          { duration, easing: Easing.out(Easing.cubic) },
          (finished) => {
            if (finished) {
              runOnJS(resolve)();
            }
          },
        );
      });

      // 5) 卸载覆盖层并释放快照。
      await teardownOverlays();
      if (mountedRef.current) {
        setPhase('idle');
      }
      return { status: 'ok', elapsedMs, frames: SNAPSHOT_COMMIT_FRAMES };
    },
    [
      crossfadeOpacity,
      crossfadeTo,
      maxRadius,
      reduceMotion,
      revealFade,
      revealRadius,
      teardownOverlays,
    ],
  );

  const requestPaper = useCallback(
    (nextKey: PaperKey) => {
      if (busyRef.current || stressRunning || nextKey === themeRef.current) {
        return;
      }
      busyRef.current = true;
      void runDropletOnce(nextKey)
        .catch(async (error: unknown) => {
          await crossfadeTo(nextKey, describeSnapshotError(error));
        })
        .finally(() => {
          busyRef.current = false;
        });
    },
    [crossfadeTo, runDropletOnce, stressRunning],
  );

  const runStress = useCallback(async () => {
    if (busyRef.current || stressRunning) {
      return;
    }
    busyRef.current = true;
    setStressRunning(true);
    setSamples([]);
    setFailures([]);
    setStressNote(null);
    const collected: number[] = [];
    const failed: string[] = [];
    try {
      for (let index = 0; index < STRESS_RUN_COUNT; index += 1) {
        if (!mountedRef.current) {
          break;
        }
        const nextKey = nextPaperKey(themeRef.current);
        let outcome: SnapshotOutcome;
        try {
          outcome = await runDropletOnce(nextKey);
        } catch (error) {
          outcome = {
            status: 'failed',
            elapsedMs: 0,
            reason: describeSnapshotError(error),
          };
          await crossfadeTo(nextKey, outcome.reason);
        }
        if (outcome.status === 'ok') {
          collected.push(outcome.elapsedMs);
          setSamples([...collected]);
        } else {
          failed.push(`第 ${index + 1} 次：${outcome.reason}`);
          setFailures([...failed]);
        }
        await waitFrames(1);
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setStressRunning(false);
        setStressNote(
          collected.length === STRESS_RUN_COUNT
            ? `${STRESS_RUN_COUNT} 轮真实切色全部完成。`
            : `完成 ${collected.length}/${STRESS_RUN_COUNT} 次快照，失败 ${failed.length} 次（失败轮次已回退 ${CROSSFADE_FALLBACK_MS}ms 交叉淡化）。`,
        );
      }
    }
  }, [crossfadeTo, runDropletOnce, stressRunning]);

  const theme = paperThemeOf(paperKey);
  const fontStyle = readerFontStyle(fontMode);
  const medianValue = useMemo(() => median(samples), [samples]);
  const minValue = useMemo(() => minimum(samples), [samples]);
  const maxValue = useMemo(() => maximum(samples), [samples]);
  const verdict = judgeDroplet(medianValue);
  const dropletControlLocked = phase !== 'idle' || stressRunning;
  const selectProbeMode = useCallback(
    (next: ProbeMode) => {
      if (next === probeMode) {
        return;
      }
      if (probeMode === 'droplet' && dropletControlLocked) {
        return;
      }
      setProbeMode(next);
    },
    [dropletControlLocked, probeMode],
  );

  return (
    <View style={styles.screen}>
      <StatusBar style="light" />

      {/* 顶部轻量切换：不改变两档探针各自的控件与统计。 */}
      <View style={[styles.modeBar, { paddingTop: insets.top + 2 }]}>
        <View style={styles.modeSwitch}>
          {PROBE_MODE_OPTIONS.map((option) => {
            const selected = probeMode === option.key;
            const disabled = !selected && probeMode === 'droplet' && dropletControlLocked;
            return (
              <Pressable
                key={option.key}
                onPress={() => {
                  selectProbeMode(option.key);
                }}
                disabled={disabled}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled }}
                accessibilityLabel={option.accessibilityLabel}
                style={styles.modeChipTouch}
              >
                <View
                  style={[
                    styles.modeChipFace,
                    selected ? styles.modeChipFaceSelected : null,
                    disabled ? styles.modeChipFaceDisabled : null,
                  ]}
                >
                  <Text
                    style={[
                      styles.modeChipLabel,
                      selected ? styles.modeChipLabelSelected : null,
                    ]}
                  >
                    {option.label}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>

      {probeMode === 'droplet' ? (
        <>
      <View style={styles.readerHost}>
        {/* 被截屏对象：collapsable={false} 防止 Android 视图拍平导致拿不到 view tag。 */}
        <View
          ref={readerRef}
          collapsable={false}
          onLayout={(event) => {
            const { width: layoutWidth, height: layoutHeight } = event.nativeEvent.layout;
            setReaderSize({ width: layoutWidth, height: layoutHeight });
          }}
          style={[styles.reader, { backgroundColor: theme.paper }]}
        >
          <ScrollView
            contentContainerStyle={[
              styles.readerContent,
              { paddingTop: 60, paddingBottom: 132 + insets.bottom },
            ]}
          >
            <Text style={[styles.articleEyebrow, { color: theme.ink2 }]}>
              {`M0-4 · ${ARTICLE_CJK_COUNT.toLocaleString('zh-CN')} 个汉字`}
            </Text>
            <Text style={[styles.articleTitle, fontStyle, { color: theme.ink }]}>
              {PROBE_ARTICLE.title}
            </Text>
            <Text style={[styles.articleByline, { color: theme.ink2 }]}>
              {PROBE_ARTICLE.byline}
            </Text>
            <View style={[styles.articleRule, { backgroundColor: theme.hairline }]} />

            {PROBE_ARTICLE.sections.map((section, sectionIndex) => (
              <View key={`${section.heading}-${sectionIndex}`}>
                <Text style={[styles.sectionHeading, fontStyle, { color: theme.ink }]}>
                  {section.heading}
                </Text>
                {section.paragraphs.map((paragraph, paragraphIndex) => (
                  <Text
                    key={`p-${sectionIndex}-${paragraphIndex}`}
                    style={[styles.paragraph, fontStyle, { color: theme.ink }]}
                  >
                    {paragraph}
                  </Text>
                ))}
              </View>
            ))}

            <Text style={[styles.articleEnd, { color: theme.ink2 }]}>— 正文结束 —</Text>
          </ScrollView>

          <View style={[styles.topBar, { paddingTop: 8 }]}>
            <Link href="/" asChild>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回探针首页"
                style={[styles.roundKey, { backgroundColor: theme.hairline }]}
              >
                <Text style={[styles.roundKeyGlyph, { color: theme.ink }]}>‹</Text>
              </Pressable>
            </Link>
            <View style={styles.fontToggle}>
              {(['serif', 'sans'] as const).map((mode) => {
                const selected = fontMode === mode;
                return (
                  <Pressable
                    key={mode}
                    onPress={() => {
                      setFontMode(mode);
                    }}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={mode === 'serif' ? '思源宋体' : '系统无衬线'}
                    style={[
                      styles.fontChip,
                      { backgroundColor: selected ? theme.ink : theme.hairline },
                    ]}
                  >
                    <Text
                      style={[
                        styles.fontChipLabel,
                        { color: selected ? theme.paper : theme.ink },
                      ]}
                    >
                      {mode === 'serif' ? '思源宋体' : '系统无衬线'}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={[styles.bottomBar, { paddingBottom: insets.bottom + 10 }]}>
            <View style={styles.paperRow}>
              {PAPER_THEMES.map((item) => {
                const selected = item.key === paperKey;
                return (
                  <Pressable
                    key={item.key}
                    onPress={() => {
                      requestPaper(item.key);
                    }}
                    disabled={stressRunning}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled: stressRunning }}
                    accessibilityLabel={`护眼纸色 ${item.label}`}
                    style={[
                      styles.paperChip,
                      { backgroundColor: selected ? '#3B36D9' : theme.hairline },
                    ]}
                  >
                    <View style={[styles.paperChipFill, { backgroundColor: item.paper }]}>
                      <Text
                        style={[
                          styles.paperChipLabel,
                          { color: item.key === 'night' ? '#EAE4D7' : '#17171A' },
                        ]}
                      >
                        {item.label}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
            <Pressable
              onPress={() => {
                void runStress();
              }}
              disabled={stressRunning}
              accessibilityRole="button"
              accessibilityLabel="连测 10 次求中位数"
              style={({ pressed }) => [
                styles.stressKey,
                { opacity: stressRunning ? 0.6 : pressed ? 0.85 : 1 },
              ]}
            >
              <Text style={styles.stressKeyLabel}>
                {stressRunning ? '压测进行中…' : '连测 10 次求中位数'}
              </Text>
            </Pressable>
            <Text style={[styles.bottomHint, { color: theme.ink2 }]}>
              {lastOutcome === null
                ? `时序：快照 → 提交 ${SNAPSHOT_COMMIT_FRAMES} 帧 → 换纸 → ${DROPLET_REVEAL_MS}ms 扩散`
                : lastOutcome.status === 'ok'
                  ? `上次快照 ${round1(lastOutcome.elapsedMs)} ms · 覆盖层已释放`
                  : `上次回退 ${CROSSFADE_FALLBACK_MS}ms 交叉淡化：${lastOutcome.reason}`}
            </Text>
          </View>

          {/* 快照覆盖层：Skia 内用 dstOut 把快照「挖」出一个从中心扩散的圆洞，
              洞口下方就是已经切换好的新纸色正文 —— 这才是墨滴揭色，而不是四角先露。 */}
          {snapshotOverlay === null || readerSize.width === 0 ? null : (
            <Animated.View
              style={[styles.overlayHost, reduceMotion ? revealFadeStyle : null]}
              pointerEvents="none"
            >
              <Canvas style={styles.overlayCanvas}>
                <Group layer>
                  <SkiaImage
                    image={snapshotOverlay.image}
                    fit="cover"
                    x={0}
                    y={0}
                    width={readerSize.width}
                    height={readerSize.height}
                  />
                  <Circle
                    cx={readerSize.width / 2}
                    cy={readerSize.height / 2}
                    r={revealRadius}
                    color="#000000"
                    blendMode="dstOut"
                  />
                </Group>
              </Canvas>
            </Animated.View>
          )}

          {/* 兜底交叉淡化：旧纸色纯色层 200ms 淡出，绝不闪黑。 */}
          {crossfadeOverlay === null ? null : (
            <Animated.View
              pointerEvents="none"
              style={[
                styles.overlayHost,
                { backgroundColor: crossfadeOverlay.fromTheme.paper },
                crossfadeStyle,
              ]}
            />
          )}
        </View>
      </View>

      <View style={[styles.resultPanel, { paddingBottom: insets.bottom > 0 ? 8 : 12 }]}>
        <View style={styles.resultHeaderRow}>
          <SerifText style={styles.resultTitle}>墨滴快照压测</SerifText>
          <Text style={styles.resultParam}>
            {`${Math.round(windowWidth)}×${Math.round(windowHeight)} dp · ${phase === 'idle' ? '待机' : phase === 'capturing' ? '快照中' : '扩散中'}`}
          </Text>
        </View>
        <Text style={styles.resultSamples}>
          {samples.length === 0
            ? `尚未测量：下方按钮会连续执行 ${STRESS_RUN_COUNT} 次真实切色。`
            : `原始耗时 [${samples.map((value) => round1(value)).join(', ')}] ms`}
        </Text>
        <View style={styles.resultStatRow}>
          <StatCell label="最小值" value={minValue === null ? '—' : `${round1(minValue)} ms`} />
          <StatCell label="中位数" value={formatMedian(medianValue)} emphasize />
          <StatCell label="最大值" value={maxValue === null ? '—' : `${round1(maxValue)} ms`} />
          <StatCell label="样本" value={`${samples.length}/${STRESS_RUN_COUNT}`} />
        </View>
        <View
          style={[
            styles.verdictBar,
            verdict === 'pass'
              ? styles.verdictPass
              : verdict === 'fail'
                ? styles.verdictFail
                : styles.verdictUnknown,
          ]}
        >
          <Text
            style={[
              styles.verdictText,
              verdict === 'fail' ? styles.verdictTextFail : null,
            ]}
          >
            {verdict === 'pass'
              ? `通过：保留墨滴动效（中位数 ≤ ${DROPLET_BUDGET_MS}ms）`
              : verdict === 'fail'
                ? `超标：定案改用 ${CROSSFADE_FALLBACK_MS}ms 交叉淡化（中位数 > ${DROPLET_BUDGET_MS}ms）`
                : `待测：门槛 ${DROPLET_BUDGET_MS}ms，尚无有效样本`}
          </Text>
        </View>
        {stressNote === null ? null : <Text style={styles.resultNote}>{stressNote}</Text>}
        {failures.length === 0 ? null : (
          <Text style={styles.resultFailure}>{failures.join('\n')}</Text>
        )}
        {fallbackCount === 0 ? null : (
          <Text style={styles.resultNote}>{`累计回退交叉淡化 ${fallbackCount} 次`}</Text>
        )}
      </View>
        </>
      ) : (
        <CurlProbePane fontMode={fontMode} onChangeFontMode={setFontMode} />
      )}
    </View>
  );
}

interface CurlProbePaneProps {
  readonly fontMode: ReaderFontMode;
  readonly onChangeFontMode: (mode: ReaderFontMode) => void;
}

interface CurlPageBodyProps {
  readonly page: CurlProbePage;
  readonly theme: PaperTheme;
  readonly fontMode: ReaderFontMode;
}

/**
 * 仿真探针的单页正文：标题走 `<SerifText>`（不传字重 / 字体族），
 * 正文走 `<ReaderBodyText>`（内部锁定字体与字重），样式只给字号 / 行高 / 颜色。
 */
function CurlPageBody({ page, theme, fontMode }: CurlPageBodyProps): React.JSX.Element {
  const family: ReaderFontFamily = fontMode === 'serif' ? 'song' : 'system';
  return (
    <View style={[styles.curlPage, { backgroundColor: theme.paper }]}>
      <Text style={[styles.curlPageEyebrow, { color: theme.ink2 }]}>{page.eyebrow}</Text>
      <SerifText style={[styles.curlPageHeading, { color: theme.ink }]}>{page.heading}</SerifText>
      <View style={[styles.curlPageRule, { backgroundColor: theme.hairline }]} />
      <ReaderBodyText
        family={family}
        maxFontSizeMultiplier={0}
        style={[styles.curlPageBody, { color: theme.ink }]}
      >
        {page.body}
      </ReaderBodyText>
    </View>
  );
}

/**
 * T-VAN-320-3B-CURL AC5：仿真翻页探针。
 *
 * 与墨滴探针完全隔离的第二档视图；两页真实中文正文、三纸色、拖角 + 按钮正反翻。
 * 抓图内层是独立实际 viewport 宽高的不透明 View，只有外包装壳可隐藏 opacity；
 * 覆盖层卸载并等 2 帧后才动快照池（池自身还会再延迟 2 帧 dispose），
 * 异步抓图用 session / captureToken 双 token，卸载与切后台统一清池。
 */
function CurlProbePane({ fontMode, onChangeFontMode }: CurlProbePaneProps): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const pixelRatio = PixelRatio.get();

  const [paperKey, setPaperKey] = useState<PaperKey>('white');
  const [viewport, setViewport] = useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  });
  const [displayIndex, setDisplayIndex] = useState<CurlPageIndex>(0);
  const [captureIndex, setCaptureIndex] = useState<CurlPageIndex>(0);
  const [maskIndex, setMaskIndex] = useState<CurlPageIndex | null>(null);
  const [turn, setTurn] = useState<ActiveCurlTurn | null>(null);
  const [curlLayerReady, setCurlLayerReady] = useState(false);
  const automaticTurnRef = useRef<ActiveCurlTurn | null>(null);
  const [busy, setBusy] = useState(false);
  const [shader, setShader] = useState<CurlShaderState>({
    status: 'compiling',
    effect: null,
    message: 'Shader 编译中…',
  });
  const [lastCaptureMs, setLastCaptureMs] = useState<number | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [poolSize, setPoolSize] = useState(0);

  const theme = paperThemeOf(paperKey);
  const currentPage = curlPageOf(displayIndex);
  const capturePage = curlPageOf(captureIndex);

  const slotBudget = useMemo(
    () => resolveSnapshotSlotBudget(viewport.width, viewport.height, pixelRatio),
    [pixelRatio, viewport.height, viewport.width],
  );
  const estimateBytes = useMemo(
    () => estimatePageSnapshotBytes(viewport.width, viewport.height, pixelRatio),
    [pixelRatio, viewport.height, viewport.width],
  );

  /** 抓图目标内层：唯一被 makeImageFromView 截取的视图（collapsable={false}）。 */
  const captureRef = useRef<View | null>(null);
  const mountedRef = useRef(true);
  /** 会话代数：重置 / 切后台 / 尺寸变化 / 卸载时递增，使旧异步结果整体失效。 */
  const sessionRef = useRef(0);
  /** 单次抓图 token：只接受最新一次 makeImageFromView 的结果。 */
  const captureTokenRef = useRef(0);
  const turnRef = useRef<ActiveCurlTurn | null>(null);
  const busyRef = useRef(false);
  const settlingRef = useRef(false);
  const displayIndexRef = useRef<CurlPageIndex>(0);
  const captureIndexRef = useRef<CurlPageIndex>(0);
  const fontModeRef = useRef<ReaderFontMode>(fontMode);
  const pointerDownRef = useRef(false);
  const pendingReleaseRef = useRef(false);
  const dragReadyRef = useRef(false);
  const viewportRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const poolRef = useRef<CurlSnapshotPool | null>(null);
  const poolBudgetRef = useRef<0 | 1 | 2 | null>(null);
  const releasePool = useMemo(() => createPageSnapshotPool<SkImage>(0), []);

  const progress = useSharedValue(0);
  const originX = useSharedValue(0);
  const originY = useSharedValue(0);
  const touchX = useSharedValue(0);
  const touchY = useSharedValue(0);
  const dragReady = useSharedValue(0);
  const dragDirection = useSharedValue(0);
  const stageWidth = useSharedValue(0);

  /* ---------------- Shader 编译状态（production 同一实现） ---------------- */

  useEffect(() => {
    let cancelled = false;
    try {
      const effect: CurlShaderEffect | null = compileCurlRuntimeEffect();
      if (cancelled) {
        return undefined;
      }
      if (effect === null) {
        setShader({ status: 'failed', effect: null, message: 'compileCurlRuntimeEffect 返回 null' });
      } else {
        setShader({ status: 'ready', effect, message: '已编译' });
      }
    } catch (error) {
      if (!cancelled) {
        setShader({
          status: 'failed',
          effect: null,
          message: describeSnapshotError(error),
        });
      }
    }
    return () => {
      cancelled = true;
    };
  }, []);

  /* ---------------- 字体切换：正文重排后旧快照失效 ---------------- */

  useEffect(() => {
    if (fontModeRef.current === fontMode) {
      return;
    }
    fontModeRef.current = fontMode;
    const pool = poolRef.current;
    if (pool !== null) {
      pool.invalidateAll();
      setPoolSize(pool.size);
    }
    setCaptureError(null);
  }, [fontMode]);

  /* ---------------- 快照池 ---------------- */

  const ensurePool = useCallback((): CurlSnapshotPool => {
    if (poolRef.current === null || poolBudgetRef.current !== slotBudget) {
      poolRef.current?.invalidateAll();
      const next = createPageSnapshotPool<SkImage>(slotBudget);
      poolRef.current = next;
      poolBudgetRef.current = slotBudget;
      setPoolSize(next.size);
      return next;
    }
    return poolRef.current;
  }, [slotBudget]);

  const releasePreparedIfDetached = useCallback((prep: ActiveCurlTurn): void => {
    const pool = poolRef.current;
    if (pool === null) {
      releasePool.disposeDetached(prep.image);
      return;
    }
    const held =
      pool.getCurrent(prep.sourceKey) === prep.image || pool.getPrev(prep.sourceKey) === prep.image;
    if (!held) {
      pool.disposeDetached(prep.image);
    }
    setPoolSize(pool.size);
  }, [releasePool]);

  /* ---------------- 截图 ---------------- */

  const captureSnapshot = useCallback(async (session: number, pool: CurlSnapshotPool): Promise<SkImage | null> => {
    if (!mountedRef.current || sessionRef.current !== session) {
      return null;
    }
    if (captureRef.current === null) {
      setCaptureError('抓图内层尚未完成布局');
      return null;
    }
    const token = ++captureTokenRef.current;
    const startedAt = performance.now();
    try {
      const image = await makeImageFromView(captureRef);
      const elapsedMs = performance.now() - startedAt;
      if (image === null) {
        if (mountedRef.current && sessionRef.current === session && token === captureTokenRef.current) {
          setCaptureError('makeImageFromView 返回 null');
        }
        return null;
      }
      if (!mountedRef.current || sessionRef.current !== session || token !== captureTokenRef.current) {
        // 过期结果从未上屏绘制，可直接安全释放。
        pool.disposeDetached(image, { immediate: true });
        return null;
      }
      setLastCaptureMs(elapsedMs);
      setCaptureError(null);
      return image;
    } catch (error) {
      if (mountedRef.current && sessionRef.current === session && token === captureTokenRef.current) {
        setCaptureError(describeSnapshotError(error));
      }
      return null;
    }
  }, []);

  /* ---------------- 翻页准备：确保源页快照可用 ---------------- */

  const prepareTurn = useCallback(
    async (direction: CurlDirection, session: number): Promise<ActiveCurlTurn | null> => {
      if (slotBudget === 0 || !mountedRef.current || sessionRef.current !== session) {
        return null;
      }
      const fromIndex = displayIndexRef.current;
      const toCandidate = fromIndex + direction;
      if (toCandidate !== 0 && toCandidate !== 1) {
        return null;
      }
      const toIndex: CurlPageIndex = toCandidate;
      // 正翻覆盖 current（源 = fromIndex）底层 next；反翻覆盖 prev（源 = toIndex）底层 current。
      const sourceIndex: CurlPageIndex = direction === 1 ? fromIndex : toIndex;
      const sourceKey = curlPageOf(sourceIndex).key;
      const sourceSlot: CurlSnapshotSlot = direction === 1 ? 'current' : 'prev';
      const pool = ensurePool();
      if (sourceSlot === 'prev' && slotBudget === 1) {
        // 单槽反翻借用同一份预算，先等仍存活的 current 脱离再抓上一页。
        pool.invalidateAll();
        await waitFrames(SNAPSHOT_COMMIT_FRAMES);
        if (!mountedRef.current || sessionRef.current !== session) {
          return null;
        }
      }

      let image: SkImage | null =
        sourceSlot === 'current' ? pool.getCurrent(sourceKey) : pool.getPrev(sourceKey);
      if (image === null) {
        const renderingSource = captureIndexRef.current === sourceIndex;
        if (!renderingSource) {
          // 反翻缺 prev 快照时，把抓图内层临时切到 prev 页，并用当前真实页遮住它，
          // 等布局提交后再抓图，避免屏幕闪页。
          captureIndexRef.current = sourceIndex;
          setCaptureIndex(sourceIndex);
          if (sourceSlot === 'prev') {
            setMaskIndex(fromIndex);
          }
          await waitForOverlayCommit();
          if (!mountedRef.current || sessionRef.current !== session) {
            return null;
          }
        } else if (sourceSlot === 'prev') {
          setMaskIndex(fromIndex);
        }

        const captured = await captureSnapshot(session, pool);
        if (captured === null) {
          if (mountedRef.current && sessionRef.current === session && sourceSlot === 'prev') {
            captureIndexRef.current = fromIndex;
            setCaptureIndex(fromIndex);
            setMaskIndex(null);
          }
          return null;
        }
        if (!mountedRef.current || sessionRef.current !== session) {
          pool.disposeDetached(captured);
          return null;
        }
        image = captured;
        if (sourceSlot === 'current') {
          pool.setCurrent(sourceKey, image);
        } else if (slotBudget >= 2) {
          pool.setPrev(sourceKey, image);
        }
        setPoolSize(pool.size);
      }

      return {
        direction,
        fromIndex,
        toIndex,
        sourceKey,
        image,
        session,
      };
    },
    [captureSnapshot, ensurePool, slotBudget],
  );

  /** 拖角在准备阶段就松手：保留可复用的池快照，丢弃未入池的临时快照并复位抓图页。 */
  const discardPrepared = useCallback(
    (prep: ActiveCurlTurn, session: number): void => {
      releasePreparedIfDetached(prep);
      if (mountedRef.current && sessionRef.current === session) {
        if (captureIndexRef.current !== prep.fromIndex) {
          captureIndexRef.current = prep.fromIndex;
          setCaptureIndex(prep.fromIndex);
        }
        setMaskIndex(null);
      }
    },
    [releasePreparedIfDetached],
  );

  /* ---------------- 翻页收尾：覆盖层卸载后 2 帧再动快照池 ---------------- */

  const finalizeTurn = useCallback(
    async (active: ActiveCurlTurn, commit: boolean): Promise<void> => {
      await waitForOverlayCommit();
      if (!mountedRef.current || sessionRef.current !== active.session) {
        return;
      }
      const pool = poolRef.current;
      if (pool !== null) {
        const heldCurrent = pool.getCurrent(active.sourceKey) === active.image;
        const heldPrev = pool.getPrev(active.sourceKey) === active.image;
        if (commit) {
          if (active.direction === 1) {
            if (heldCurrent) {
              // 2 槽：旧 current 退居 prev 供反翻复用；1 槽：池内延迟释放、不保留 prev。
              pool.promoteCurrentToPrev(active.sourceKey);
            } else if (!heldPrev) {
              pool.disposeDetached(active.image);
            }
          } else if (heldPrev) {
            // 反翻：prev 提升回 current（源 key）。
            pool.promotePrevToCurrent(active.sourceKey);
          } else if (!heldCurrent) {
            if (slotBudget >= 1) {
              pool.setCurrent(active.sourceKey, active.image);
            } else {
              pool.disposeDetached(active.image);
            }
          }
        } else if (!heldCurrent && !heldPrev) {
          pool.disposeDetached(active.image);
        }
        setPoolSize(pool.size);
        // pending dispose 还要 2 帧才真正释放，3 帧后再刷新一次存活计数。
        const session = sessionRef.current;
        void waitFrames(3).then(
          () => {
            if (mountedRef.current && sessionRef.current === session) {
              setPoolSize(pool.size);
            }
          },
          () => undefined,
        );
      }
      busyRef.current = false;
      setBusy(false);
      pointerDownRef.current = false;
      pendingReleaseRef.current = false;
    },
    [slotBudget],
  );

  const handleTurnSettled = useCallback(
    (commit: boolean): void => {
      const active = turnRef.current;
      if (active === null || !mountedRef.current) {
        return;
      }
      turnRef.current = null;
      settlingRef.current = false;
      setTurn(null);
      const nextDisplay = commit ? active.toIndex : active.fromIndex;
      if (commit && displayIndexRef.current !== nextDisplay) {
        displayIndexRef.current = nextDisplay;
        setDisplayIndex(nextDisplay);
      }
      if (captureIndexRef.current !== nextDisplay) {
        captureIndexRef.current = nextDisplay;
        setCaptureIndex(nextDisplay);
      }
      void finalizeTurn(active, commit);
    },
    [finalizeTurn],
  );

  const settleTurn = useCallback(
    (commit: boolean): void => {
      if (turnRef.current === null || settlingRef.current) {
        return;
      }
      settlingRef.current = true;
      dragReadyRef.current = false;
      dragReady.value = 0;
      const target = commit ? 1 : 0;
      if (progress.value === target) {
        // 已是终态（例如拖角未移动就取消）：直接收尾，不依赖 0→0 动画回调。
        handleTurnSettled(commit);
        return;
      }
      progress.value = withTiming(
        target,
        {
          duration: commit ? CURL_SETTLE_MS : CURL_CANCEL_MS,
          easing: commit ? Easing.out(Easing.cubic) : Easing.out(Easing.quad),
        },
        (finished) => {
          'worklet';
          if (finished) {
            runOnJS(handleTurnSettled)(commit);
          }
        },
      );
    },
    [dragReady, handleTurnSettled, progress],
  );

  /* ---------------- 翻页启动（拖角 / 按钮共用） ---------------- */

  const beginPreparation = useCallback(
    (direction: CurlDirection, mode: 'drag' | 'button', x: number, y: number): void => {
      if (busyRef.current || turnRef.current !== null) {
        return;
      }
      const session = sessionRef.current;
      busyRef.current = true;
      setBusy(true);
      settlingRef.current = false;
      dragReadyRef.current = false;
      dragReady.value = 0;
      dragDirection.value = direction;
      if (mode === 'button') {
        // 与 production 自动翻页一致的合成手势：按下点在页底角，触点上移 20% 页高。
        const height = viewportRef.current.height;
        originX.value = x;
        originY.value = height * 0.88;
        touchX.value = x;
        touchY.value = height * 0.68;
      } else {
        originX.value = x;
        originY.value = y;
        touchX.value = x;
        touchY.value = y;
      }
      progress.value = 0;

      void (async () => {
        const prep = await prepareTurn(direction, session);
        if (!mountedRef.current || sessionRef.current !== session) {
          if (prep !== null) {
            releasePreparedIfDetached(prep);
          }
          return;
        }
        if (prep === null) {
          busyRef.current = false;
          setBusy(false);
          return;
        }
        if (mode === 'drag' && (!pointerDownRef.current || pendingReleaseRef.current)) {
          discardPrepared(prep, session);
          busyRef.current = false;
          setBusy(false);
          pendingReleaseRef.current = false;
          return;
        }
        turnRef.current = { ...prep };
        automaticTurnRef.current = mode === 'button' ? turnRef.current : null;
        setCurlLayerReady(false);
        setMaskIndex(null);
        setTurn(turnRef.current);
      })();
    },
    [
      discardPrepared,
      dragDirection,
      dragReady,
      originX,
      originY,
      prepareTurn,
      progress,
      releasePreparedIfDetached,
      touchX,
      touchY,
    ],
  );

  useEffect(() => {
    if (turn === null) {
      return;
    }
    void waitFrames(SNAPSHOT_COMMIT_FRAMES).then(() => {
      if (!mountedRef.current || turnRef.current !== turn || sessionRef.current !== turn.session) {
        return;
      }
      setCurlLayerReady(true);
      if (automaticTurnRef.current === turn) {
        automaticTurnRef.current = null;
        settleTurn(true);
      } else if (pointerDownRef.current) {
        dragReadyRef.current = true;
        dragReady.value = 1;
      } else {
        settleTurn(false);
      }
    });
  }, [dragReady, settleTurn, turn]);

  /* ---------------- 拖角手势 ---------------- */

  const handleDragBegin = useCallback(
    (x: number, y: number): void => {
      pendingReleaseRef.current = false;
      if (busyRef.current || turnRef.current !== null || shader.effect === null) {
        return;
      }
      const { width, height } = viewportRef.current;
      const direction = resolveCurlDragDirection(x, y, width, height);
      if (direction === null || !canCurlTurnFrom(displayIndexRef.current, direction)) {
        return;
      }
      pointerDownRef.current = true;
      beginPreparation(direction, 'drag', x, y);
    },
    [beginPreparation, shader.effect],
  );

  const handleDragEnd = useCallback(
    (success: boolean): void => {
      if (!dragReadyRef.current || turnRef.current === null || settlingRef.current) {
        if (!dragReadyRef.current && turnRef.current === null) {
          pendingReleaseRef.current = true;
        }
        return;
      }
      const commit = success && progress.value >= CURL_COMMIT_PROGRESS;
      settleTurn(commit);
    },
    [progress, settleTurn],
  );

  const handleDragFinalize = useCallback((): void => {
    pointerDownRef.current = false;
    if (dragReadyRef.current && turnRef.current !== null && !settlingRef.current) {
      // Pan 被系统取消（未能激活）时不会触发 onEnd：直接回弹取消，绝不悬挂。
      settleTurn(false);
    }
  }, [settleTurn]);

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(shader.effect !== null && slotBudget > 0)
        .onBegin((event) => {
          'worklet';
          runOnJS(handleDragBegin)(event.x, event.y);
        })
        .onUpdate((event) => {
          'worklet';
          if (dragReady.value !== 1) {
            return;
          }
          touchX.value = event.x;
          touchY.value = event.y;
          const span = Math.max(1, stageWidth.value * CURL_DRAG_SPAN_RATIO);
          const travel =
            dragDirection.value === 1 ? originX.value - event.x : event.x - originX.value;
          progress.value = Math.max(0, Math.min(1, travel / span));
        })
        .onEnd((_event, success) => {
          'worklet';
          runOnJS(handleDragEnd)(success);
        })
        .onFinalize(() => {
          'worklet';
          runOnJS(handleDragFinalize)();
        }),
    [
      dragDirection,
      dragReady,
      handleDragBegin,
      handleDragEnd,
      handleDragFinalize,
      originX,
      progress,
      shader.effect,
      slotBudget,
      stageWidth,
      touchX,
      touchY,
    ],
  );

  /* ---------------- 中断复位：尺寸变化 / 切后台 ---------------- */

  const interruptReset = useCallback((): void => {
    sessionRef.current += 1;
    captureTokenRef.current += 1;
    cancelAnimation(progress);
    dragReady.value = 0;
    dragReadyRef.current = false;
    settlingRef.current = false;
    pointerDownRef.current = false;
    pendingReleaseRef.current = false;

    const activeImage = turnRef.current?.image ?? null;
    turnRef.current = null;
    automaticTurnRef.current = null;
    setTurn(null);
    setMaskIndex(null);
    if (captureIndexRef.current !== displayIndexRef.current) {
      captureIndexRef.current = displayIndexRef.current;
      setCaptureIndex(displayIndexRef.current);
    }
    // 摘除池引用后仍留两帧给 Skia 完成上一帧绘制。
    const pool = poolRef.current;
    if (pool !== null) {
      pool.invalidateAll();
      if (activeImage !== null) {
        pool.disposeDetached(activeImage);
      }
      setPoolSize(pool.size);
    }
    busyRef.current = false;
    setBusy(false);
  }, [dragReady, progress]);

  const handleStageLayout = useCallback(
    (event: LayoutChangeEvent): void => {
      const { width, height } = event.nativeEvent.layout;
      const previous = viewportRef.current;
      if (Math.abs(previous.width - width) < 0.5 && Math.abs(previous.height - height) < 0.5) {
        return;
      }
      const hadViewport = previous.width > 0 && previous.height > 0;
      viewportRef.current = { width, height };
      stageWidth.value = width;
      setViewport({ width, height });
      if (hadViewport) {
        // 旋转 / 分屏尺寸已变：旧快照尺寸作废，中断翻页并清池。
        void interruptReset();
      }
    },
    [interruptReset, stageWidth],
  );

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        return;
      }
      void interruptReset();
    });
    return () => {
      subscription.remove();
    };
  }, [interruptReset]);

  const previousPixelRatio = useRef(pixelRatio);
  useEffect(() => {
    if (previousPixelRatio.current !== pixelRatio) {
      previousPixelRatio.current = pixelRatio;
      interruptReset();
    }
  }, [interruptReset, pixelRatio]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      // 组件卸载：覆盖层随子树一并卸载，不再绘制；同步冲刷池与临时快照。
      mountedRef.current = false;
      sessionRef.current += 1;
      captureTokenRef.current += 1;
      cancelAnimation(progress);
      dragReady.value = 0;
      dragReadyRef.current = false;
      settlingRef.current = false;
      pointerDownRef.current = false;
      pendingReleaseRef.current = false;
      const activeImage = turnRef.current?.image ?? null;
      turnRef.current = null;
      const pool = poolRef.current;
      poolRef.current = null;
      poolBudgetRef.current = null;
      if (pool !== null) {
        // 与墨滴探针一致：覆盖层卸载后仍留池的 2 帧延迟窗口再真正 dispose，
        // 绝不释放可能仍在 Skia 绘制管线里的 image。
        pool.invalidateAll();
        if (activeImage !== null) {
          pool.disposeDetached(activeImage);
        }
      } else if (activeImage !== null) {
        releasePool.disposeDetached(activeImage);
      }
    };
  }, [dragReady, progress, releasePool]);

  /* ---------------- 纸色 / 字体切换 ---------------- */

  const handleSelectPaper = useCallback(
    (nextKey: PaperKey): void => {
      if (nextKey === paperKey || busyRef.current || turnRef.current !== null) {
        return;
      }
      setPaperKey(nextKey);
      setCaptureError(null);
      const pool = poolRef.current;
      if (pool !== null) {
        pool.invalidateAll();
        setPoolSize(pool.size);
      }
    },
    [paperKey],
  );

  const handleFontModePress = useCallback(
    (mode: ReaderFontMode): void => {
      if (mode === fontMode || busyRef.current || turnRef.current !== null) {
        return;
      }
      onChangeFontMode(mode);
    },
    [fontMode, onChangeFontMode],
  );

  /* ---------------- 展示派生 ---------------- */

  const shaderReady = shader.effect !== null;
  const fontLocked = busy || turn !== null;
  const controlsDisabled = busy || turn !== null || !shaderReady || slotBudget === 0;
  const forwardDisabled = controlsDisabled || !canCurlTurnFrom(displayIndex, 1);
  const reverseDisabled = controlsDisabled || !canCurlTurnFrom(displayIndex, -1);
  const shaderLabel =
    shader.status === 'ready' ? '已编译' : shader.status === 'failed' ? '编译失败' : '编译中…';
  const bottomIndex: CurlPageIndex =
    turn === null ? displayIndex : turn.direction === 1 ? turn.toIndex : turn.fromIndex;
  const bottomPage = curlPageOf(bottomIndex);
  const dragHint = displayIndex === 0 ? '按住纸张右下角向左拖 → 正翻' : '按住纸张左下角向右拖 ← 反翻';

  return (
    <View style={styles.curlPane}>
      <View style={styles.curlHeader}>
        <View style={styles.curlHeaderLeft}>
          <Link href="/" asChild>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="返回探针首页"
              style={styles.curlRoundKey}
            >
              <Text style={styles.curlRoundKeyGlyph}>‹</Text>
            </Pressable>
          </Link>
          <SerifText style={styles.curlHeaderTitle}>仿真翻页探针</SerifText>
        </View>
        <View style={styles.fontToggle}>
          {(['serif', 'sans'] as const).map((mode) => {
            const selected = fontMode === mode;
            return (
              <Pressable
                key={mode}
                onPress={() => {
                  handleFontModePress(mode);
                }}
                disabled={fontLocked}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: fontLocked }}
                accessibilityLabel={mode === 'serif' ? '思源宋体' : '系统无衬线'}
                style={[
                  styles.curlFontChip,
                  selected ? styles.curlFontChipSelected : null,
                  fontLocked ? styles.curlControlDisabled : null,
                ]}
              >
                <Text
                  style={[
                    styles.curlFontChipLabel,
                    selected ? styles.curlFontChipLabelSelected : null,
                  ]}
                >
                  {mode === 'serif' ? '思源宋体' : '系统无衬线'}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.curlStage} onLayout={handleStageLayout}>
        {viewport.width > 0 && viewport.height > 0 ? (
          <>
            {/* 翻页底层真实页：正翻 = next，反翻 = current。 */}
            {turn === null ? null : (
              <View
                pointerEvents="none"
                style={[styles.curlBottom, { width: viewport.width, height: viewport.height }]}
              >
                <CurlPageBody page={curlLayerReady ? bottomPage : currentPage} theme={theme} fontMode={fontMode} />
              </View>
            )}

            {/* 抓图内层：独立实际 viewport 宽高 + opaque 纸色 + collapsable=false；
                内部只有正文文字，无 opacity / transform / Canvas / 控件。外壳（curlCaptureShell）才可隐藏。 */}
            <View
              pointerEvents="none"
              style={[styles.curlCaptureShell, turn !== null ? styles.curlShellHidden : null]}
            >
              <View
                ref={captureRef}
                collapsable={false}
                style={[
                  styles.curlCaptureInner,
                  {
                    width: viewport.width,
                    height: viewport.height,
                    backgroundColor: theme.paper,
                  },
                ]}
              >
                <CurlPageBody page={capturePage} theme={theme} fontMode={fontMode} />
              </View>
            </View>

            {/* 反翻缺 prev 快照：抓图期间用当前页的不透明真实渲染遮住临时切页。 */}
            {maskIndex === null || turn !== null ? null : (
              <View
                pointerEvents="none"
                style={[styles.curlMask, { width: viewport.width, height: viewport.height }]}
              >
                <CurlPageBody page={curlPageOf(maskIndex)} theme={theme} fontMode={fontMode} />
              </View>
            )}

            {/* Curl 覆盖层：正翻用 current 快照，反翻用 prev 快照。 */}
            {turn === null || shader.effect === null ? null : (
              <View
                pointerEvents="none"
                style={[styles.curlOverlay, { width: viewport.width, height: viewport.height }]}
              >
                <CurlPageOverlay
                  effect={shader.effect}
                  image={turn.image}
                  width={viewport.width}
                  height={viewport.height}
                  paperMode={paperKey}
                  direction={turn.direction}
                  progress={progress}
                  originX={originX}
                  originY={originY}
                  touchX={touchX}
                  touchY={touchY}
                />
              </View>
            )}

            <GestureDetector gesture={panGesture}>
              <View
                collapsable={false}
                style={[styles.curlTouchLayer, { width: viewport.width, height: viewport.height }]}
              />
            </GestureDetector>

            {busy && turn === null ? (
              <View pointerEvents="none" style={styles.curlBusyTag}>
                <Text style={styles.curlBusyText}>准备快照…</Text>
              </View>
            ) : null}
          </>
        ) : null}
      </View>

      <View style={[styles.curlPanel, { paddingBottom: insets.bottom + 10 }]}>
        <View style={styles.paperRow}>
          {PAPER_THEMES.map((item) => {
            const selected = item.key === paperKey;
            return (
              <Pressable
                key={item.key}
                onPress={() => {
                  handleSelectPaper(item.key);
                }}
                disabled={controlsDisabled}
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: controlsDisabled }}
                accessibilityLabel={`仿真纸色 ${item.label}`}
                style={[
                  styles.paperChip,
                  { backgroundColor: selected ? '#3B36D9' : theme.hairline },
                  controlsDisabled ? styles.curlControlDisabled : null,
                ]}
              >
                <View style={[styles.paperChipFill, { backgroundColor: item.paper }]}>
                  <Text
                    style={[
                      styles.paperChipLabel,
                      { color: item.key === 'night' ? '#EAE4D7' : '#17171A' },
                    ]}
                  >
                    {item.label}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.curlTurnRow}>
          <Pressable
            onPress={() => {
              beginPreparation(-1, 'button', 0, 0);
            }}
            disabled={reverseDisabled}
            accessibilityRole="button"
            accessibilityState={{ disabled: reverseDisabled }}
            accessibilityLabel="反翻上一页"
            style={[styles.curlTurnKey, reverseDisabled ? styles.curlKeyDisabled : null]}
          >
            <Text style={styles.curlTurnKeyLabel}>← 反翻</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              beginPreparation(1, 'button', viewport.width, 0);
            }}
            disabled={forwardDisabled}
            accessibilityRole="button"
            accessibilityState={{ disabled: forwardDisabled }}
            accessibilityLabel="正翻下一页"
            style={[styles.curlTurnKey, forwardDisabled ? styles.curlKeyDisabled : null]}
          >
            <Text style={styles.curlTurnKeyLabel}>正翻 →</Text>
          </Pressable>
        </View>

        <Text style={styles.curlReadout}>
          {`Shader：${shaderLabel} · 像素预算槽位上限 ${slotBudget} · 快照估算 ${formatMiB(estimateBytes)}（单页）`}
        </Text>
        <Text style={styles.curlReadout}>
          {`单次 makeImageFromView：${lastCaptureMs === null ? '—' : `${round1(lastCaptureMs)} ms`} · 第 ${displayIndex + 1}/2 页《${currentPage.heading}》`}
        </Text>
        <Text style={styles.curlReadout}>
          {`存活快照 ${poolSize} 张 · ${dragHint}${busy ? ' · 处理中…' : ''}`}
        </Text>
        {shader.status === 'failed' ? (
          <Text style={styles.curlError}>{`Shader 编译失败：${shader.message}`}</Text>
        ) : null}
        {captureError === null ? null : (
          <Text style={styles.curlError}>{`抓图失败：${captureError}`}</Text>
        )}
      </View>
    </View>
  );
}

interface StatCellProps {
  readonly label: string;
  readonly value: string;
  readonly emphasize?: boolean;
}

function StatCell({ label, value, emphasize = false }: StatCellProps): React.JSX.Element {
  return (
    <View style={styles.statCell}>
      <Text style={styles.statLabel}>{label}</Text>
      <Text style={[styles.statValue, emphasize ? styles.statValueStrong : null]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: FELT,
  },
  readerHost: {
    flex: 1,
  },
  reader: {
    flex: 1,
  },
  readerContent: {
    paddingHorizontal: 24,
  },
  articleEyebrow: {
    fontSize: 11.5,
    letterSpacing: 1.1,
    marginBottom: 10,
  },
  articleTitle: {
    fontSize: 31,
    lineHeight: 39,
  },
  articleByline: {
    fontSize: 13.5,
    lineHeight: 20,
    marginTop: 8,
  },
  articleRule: {
    height: 1,
    marginVertical: 18,
  },
  sectionHeading: {
    fontSize: 23,
    lineHeight: 30,
    marginTop: 18,
    marginBottom: 8,
  },
  paragraph: {
    fontSize: 17,
    lineHeight: 30,
    marginBottom: 14,
  },
  articleEnd: {
    fontSize: 13,
    lineHeight: 20,
    textAlign: 'center',
    marginTop: 24,
  },
  topBar: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    paddingHorizontal: 16,
    paddingBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  roundKey: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  roundKeyGlyph: {
    fontSize: 26,
    lineHeight: 28,
  },
  fontToggle: {
    flexDirection: 'row',
    gap: 6,
  },
  fontChip: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fontChipLabel: {
    fontSize: 13,
  },
  bottomBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 8,
  },
  paperRow: {
    flexDirection: 'row',
    gap: 8,
  },
  paperChip: {
    flex: 1,
    minHeight: 46,
    borderRadius: 999,
    padding: 2,
  },
  paperChipFill: {
    flex: 1,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  paperChipLabel: {
    fontSize: 13.5,
  },
  stressKey: {
    minHeight: 48,
    borderRadius: 999,
    backgroundColor: '#1B1B1F',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stressKeyLabel: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '600',
  },
  bottomHint: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  overlayHost: {
    ...StyleSheet.absoluteFill,
    overflow: 'hidden',
  },
  overlayCanvas: {
    flex: 1,
  },
  resultPanel: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
    paddingTop: 12,
    gap: 8,
  },
  resultHeaderRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
  },
  resultTitle: {
    fontSize: 19.5,
    lineHeight: 25,
    color: '#17171A',
  },
  resultParam: {
    fontSize: 11.5,
    color: '#9A9CA1',
    fontVariant: ['tabular-nums'],
  },
  resultSamples: {
    fontSize: 11.5,
    lineHeight: 17,
    color: '#5E6064',
    fontVariant: ['tabular-nums'],
  },
  resultStatRow: {
    flexDirection: 'row',
    gap: 8,
  },
  statCell: {
    flex: 1,
  },
  statLabel: {
    fontSize: 10.5,
    letterSpacing: 0.6,
    color: '#9A9CA1',
  },
  statValue: {
    fontSize: 14,
    lineHeight: 20,
    color: '#17171A',
    fontVariant: ['tabular-nums'],
  },
  statValueStrong: {
    fontSize: 17,
  },
  verdictBar: {
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  verdictPass: {
    backgroundColor: '#EAF3EE',
  },
  verdictFail: {
    backgroundColor: '#F9EDE7',
  },
  verdictUnknown: {
    backgroundColor: '#F4F2EC',
  },
  verdictText: {
    fontSize: 12.5,
    lineHeight: 18,
    color: '#17171A',
  },
  verdictTextFail: {
    color: RUST,
  },
  resultNote: {
    fontSize: 11.5,
    lineHeight: 16,
    color: '#5E6064',
  },
  resultFailure: {
    fontSize: 11.5,
    lineHeight: 16,
    color: RUST,
  },
  modeBar: {
    alignItems: 'center',
    paddingBottom: 4,
  },
  modeSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 2,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.09)',
  },
  modeChipTouch: {
    minHeight: 48,
    justifyContent: 'center',
    paddingHorizontal: 2,
  },
  modeChipFace: {
    minWidth: 64,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modeChipFaceSelected: {
    backgroundColor: '#FFFFFF',
  },
  modeChipFaceDisabled: {
    opacity: 0.5,
  },
  modeChipLabel: {
    fontSize: 13,
    lineHeight: 17,
    color: '#A9C4B7',
  },
  modeChipLabelSelected: {
    color: '#17171A',
  },
  curlPane: {
    flex: 1,
  },
  curlHeader: {
    minHeight: 52,
    paddingHorizontal: 12,
    paddingBottom: 4,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  curlHeaderLeft: {
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  curlRoundKey: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.09)',
  },
  curlRoundKeyGlyph: {
    fontSize: 26,
    lineHeight: 28,
    color: '#FFFFFF',
  },
  curlHeaderTitle: {
    fontSize: 17,
    lineHeight: 22,
    color: '#FFFFFF',
  },
  curlFontChip: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.09)',
  },
  curlFontChipSelected: {
    backgroundColor: '#FFFFFF',
  },
  curlFontChipLabel: {
    fontSize: 13,
    lineHeight: 17,
    color: '#A9C4B7',
  },
  curlFontChipLabelSelected: {
    color: '#17171A',
  },
  curlControlDisabled: {
    opacity: 0.45,
  },
  curlStage: {
    flex: 1,
    marginHorizontal: 12,
    marginBottom: 8,
    borderRadius: 6,
    overflow: 'hidden',
    backgroundColor: '#0A2E22',
  },
  curlBottom: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  curlCaptureShell: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  curlShellHidden: {
    opacity: 0,
  },
  curlCaptureInner: {
    overflow: 'hidden',
  },
  curlMask: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  curlOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  curlTouchLayer: {
    position: 'absolute',
    top: 0,
    left: 0,
  },
  curlBusyTag: {
    position: 'absolute',
    top: 10,
    right: 10,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: 'rgba(27,27,31,0.82)',
  },
  curlBusyText: {
    fontSize: 11.5,
    lineHeight: 16,
    color: '#FFFFFF',
  },
  curlPage: {
    flex: 1,
    paddingHorizontal: 22,
    paddingTop: 22,
    paddingBottom: 16,
    overflow: 'hidden',
  },
  curlPageEyebrow: {
    fontSize: 11,
    lineHeight: 16,
    letterSpacing: 1,
    marginBottom: 6,
  },
  curlPageHeading: {
    fontSize: 22,
    lineHeight: 30,
  },
  curlPageRule: {
    height: 1,
    marginTop: 10,
    marginBottom: 12,
  },
  curlPageBody: {
    fontSize: 15,
    lineHeight: 25,
  },
  curlPanel: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 6,
  },
  curlTurnRow: {
    flexDirection: 'row',
    gap: 8,
  },
  curlTurnKey: {
    flex: 1,
    minHeight: 48,
    borderRadius: 999,
    backgroundColor: '#1B1B1F',
    alignItems: 'center',
    justifyContent: 'center',
  },
  curlKeyDisabled: {
    opacity: 0.35,
  },
  curlTurnKeyLabel: {
    fontSize: 14.5,
    lineHeight: 20,
    color: '#FFFFFF',
  },
  curlReadout: {
    fontSize: 11.5,
    lineHeight: 16,
    color: '#5E6064',
    fontVariant: ['tabular-nums'],
  },
  curlError: {
    fontSize: 11.5,
    lineHeight: 16,
    color: RUST,
  },
});
