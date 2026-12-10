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
 * DESIGN.md PO-1：套用 SERIF_FONT_FAMILY 的 Text 一律不出现 fontWeight。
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
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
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

import { countHanCharacters, PROBE_ARTICLE } from '../src/probe/article';
import { PAPER_THEMES, nextPaperKey, paperThemeOf, type PaperKey, type PaperTheme } from '../src/probe/paper';
import { readerFontStyle, type ReaderFontMode } from '../src/probe/reader-font';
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

  return (
    <View style={styles.screen}>
      <StatusBar style={theme.barStyle} />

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
              { paddingTop: insets.top + 60, paddingBottom: 132 + insets.bottom },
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

          <View style={[styles.topBar, { paddingTop: insets.top + 8 }]}>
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
                      {
                        backgroundColor: item.paper,
                        borderColor: selected ? '#3B36D9' : theme.hairline,
                        borderWidth: selected ? 2 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.paperChipLabel,
                        { color: item.key === 'night' ? '#EAE4D7' : '#17171A' },
                      ]}
                    >
                      {item.label}
                    </Text>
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
});
