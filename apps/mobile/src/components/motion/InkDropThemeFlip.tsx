/**
 * 阅读器局部三档护眼纸色切换（Ink Drop Theme Flip，M0-4 铁律版）。
 *
 * 行为约定：
 * - 三档纸色（纯白 / 暖米 / 夜读）来自 `readerPaperThemes`，仅作用于本组件
 *   的圆角卡片，绝不改动全局主题；卡片底色取 `theme.paper`，不用台呢色；
 * - 切换时序（零白闪、零 Skia 截图、零位图快照）：先 setDepartingTheme
 *   把旧主题快照入 state，再 setThemeKey 切底层，同批渲染后离场层（同一份
 *   排版用旧主题重渲染 + absoluteFill + pointerEvents none）以 200ms
 *   Easing.out(Easing.quad) 淡出，动画完成回调经 generation 序号比对防陈旧，
 *   确认后才卸载离场层；
 * - 连续快速点击：先 cancelAnimation(departingOpacity)，以当前可见主题为新的
 *   departing 层重开一轮，generation 递增使上一轮回调失效；
 * - 三枚切换胶囊：外层 Pressable 高 48 满足最小热区，内层胶囊 34 高；选中态
 *   用当前主题 ink 描边（夜读下浅墨描边同样可见），无障碍 role=button +
 *   accessibilityState.selected + 明确的「切换到某纸色」标签；
 * - 系统「移除动画」或展台「减弱动态」时淡出时长降为 150ms，逻辑不变，
 *   仍保留双层交叉淡化。
 *
 * 工艺红线：全文件零 Skia import、零位图快照调用、零 Canvas；颜色全部
 * 来自 `../../theme` 的 colors / readerPaperThemes；衬线文字一律 <SerifText>；
 * 中文文案只用常见规范汉字。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';

import {
  radii,
  readerPaperThemes,
  SansText,
  SerifText,
} from '../../theme';
import type { ReaderPaperKey, ReaderPaperTheme } from '../../theme';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';

/** InkDropThemeFlip 的 props。 */
export interface InkDropThemeFlipProps {
  /** 初始纸色档位，默认 white。 */
  readonly initialThemeKey?: ReaderPaperKey;
  /** 眉题短词，默认「读者文摘」。 */
  readonly eyebrow?: string;
  /** 章节标题，默认「山中一个夏夜」。 */
  readonly chapterTitle?: string;
  /** 正文摘录，默认《画梦录》风格短句。 */
  readonly excerpt?: string;
  /** 署名，默认「何其芳 · 画梦录」。 */
  readonly source?: string;
  /** 纸色切换完成后回调，参数为切换后的档位。 */
  readonly onThemeChange?: (key: ReaderPaperKey) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** 三档纸色的展示顺序与中文标签。 */
const THEME_OPTIONS: readonly { readonly key: ReaderPaperKey; readonly label: string }[] = [
  { key: 'white', label: '纯白' },
  { key: 'warm', label: '暖米' },
  { key: 'night', label: '夜读' },
];

/** 交叉淡化常态时长（毫秒），对齐 reader-probe 的 CROSSFADE_FALLBACK_MS。 */
const CROSSFADE_MS = 200;
/** 胶囊可视高度；外层 Pressable 48 满足最小热区。 */
const PILL_VISUAL_HEIGHT = 34;
/** 选中描边宽度。 */
const PILL_SELECTED_BORDER_WIDTH = 1.2;

/** 纸色胶囊的 props：三档共用一份排版。 */
interface ThemePillProps {
  readonly option: { readonly key: ReaderPaperKey; readonly label: string };
  readonly selected: boolean;
  readonly theme: ReaderPaperTheme;
  readonly onSelect: (key: ReaderPaperKey) => void;
}

/** 单枚纸色切换胶囊：48 高热区内放 34 高胶囊，选中用主题 ink 描边。 */
function ThemePill({ option, selected, theme, onSelect }: ThemePillProps): ReactElement {
  const handlePress = useCallback(() => {
    onSelect(option.key);
  }, [onSelect, option.key]);

  return (
    <Pressable
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`切换到${option.label}纸色`}
      style={({ pressed }) => [styles.pillSlot, pressed ? styles.pressed : null]}
    >
      <View
        style={[
          styles.pill,
          selected
            ? [styles.pillSelected, { borderColor: theme.ink }]
            : { borderColor: theme.hairline },
        ]}
      >
        <SansText
          variant="meta"
          style={[styles.pillLabel, { color: selected ? theme.ink : theme.ink2 }]}
        >
          {option.label}
        </SansText>
      </View>
    </Pressable>
  );
}

/**
 * 卡片排版：eyebrow / 章节标题 / 正文摘录 / 署名 / 分隔线，颜色全部取自
 * 传入主题。当前层与离场层渲染同一份排版（分别用新旧主题），保证切换
 * 过程中像素级连续、零白闪。
 */
function PaperReaderBody({
  theme,
  eyebrow,
  chapterTitle,
  excerpt,
  source,
}: {
  readonly theme: ReaderPaperTheme;
  readonly eyebrow: string;
  readonly chapterTitle: string;
  readonly excerpt: string;
  readonly source: string;
}): ReactElement {
  return (
    <View style={styles.body}>
      <SansText variant="eyebrow" style={{ color: theme.ink2 }}>
        {eyebrow}
      </SansText>
      <SerifText style={[styles.chapterTitle, { color: theme.ink }]}>
        {chapterTitle}
      </SerifText>
      <SerifText style={[styles.excerpt, { color: theme.ink }]}>{excerpt}</SerifText>
      <View style={[styles.hairline, { backgroundColor: theme.hairline }]} />
      <SansText variant="meta" style={{ color: theme.ink2 }}>
        {source}
      </SansText>
    </View>
  );
}

/**
 * 阅读器局部三档护眼纸色切换：双层交叉淡化，零白闪，局部作用域。
 */
export function InkDropThemeFlip({
  initialThemeKey = 'white',
  eyebrow = '读者文摘',
  chapterTitle = '山中一个夏夜',
  excerpt = '我走到那里，正逢着细雨。石级湿了，苔痕青青，从石隙间生长出来。我坐了很久，听檐水滴落，一声一声，都落在心里。',
  source = '何其芳 · 画梦录',
  onThemeChange,
  style,
}: InkDropThemeFlipProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const [themeKey, setThemeKey] = useState<ReaderPaperKey>(initialThemeKey);
  // 旧主题快照：非 null 表示离场层在屏（渲染用旧主题的同一份排版）。
  const [departingTheme, setDepartingTheme] = useState<ReaderPaperTheme | null>(null);
  const theme: ReaderPaperTheme = readerPaperThemes[themeKey];

  const departingOpacity = useSharedValue(0);
  // 防陈旧回调：每轮切换递增的代数号。动画完成回调运行在 UI 线程 worklet，
  // SharedValue 引用共享、读到的是最新值；启动时把当前代数按值捕获进回调，
  // 两相比较即可判定本轮是否已被新一轮切换取代。
  const generation = useSharedValue(0);
  // 卸载后再收到动画完成回调时不再 setState（React 19 虽静默，但避免无效更新）。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelAnimation(departingOpacity);
    };
  }, [departingOpacity]);

  /** 动画完成后的收尾：仅在仍挂载时卸载离场层。 */
  const clearDeparting = useCallback(() => {
    if (mountedRef.current) {
      setDepartingTheme(null);
    }
  }, []);

  /** 切换到指定纸色：先快照旧主题，再切底层，最后启动离场层淡出。 */
  const switchTheme = useCallback(
    (nextKey: ReaderPaperKey) => {
      if (nextKey === themeKey) {
        return;
      }
      cancelAnimation(departingOpacity);
      generation.value += 1;
      const myGeneration = generation.value;
      // setDepartingTheme 与 setThemeKey 同批提交：提交后首帧就是
      // 「新纸底 + 旧内容快照叠满」，不存在白底帧。
      setDepartingTheme(theme);
      setThemeKey(nextKey);
      departingOpacity.value = 1;
      departingOpacity.value = withTiming(
        0,
        {
          duration: reduceMotion ? REDUCED_MOTION_DURATION_MS : CROSSFADE_MS,
          easing: Easing.out(Easing.quad),
        },
        (finished) => {
          'worklet';
          // 非正常结束（被 cancelAnimation 打断）或已被新一轮切换取代：不卸载。
          if (!finished || myGeneration !== generation.value) {
            return;
          }
          runOnJS(clearDeparting)();
        },
      );
      onThemeChange?.(nextKey);
    },
    [clearDeparting, departingOpacity, generation, onThemeChange, reduceMotion, theme, themeKey],
  );

  const departingStyle = useAnimatedStyle(() => ({ opacity: departingOpacity.value }));

  const pillRow = useMemo(
    () => (
      <View style={styles.pillRow}>
        {THEME_OPTIONS.map((option) => (
          <ThemePill
            key={option.key}
            option={option}
            selected={option.key === themeKey}
            theme={theme}
            onSelect={switchTheme}
          />
        ))}
      </View>
    ),
    [switchTheme, theme, themeKey],
  );

  return (
    <View style={style}>
      {pillRow}
      <View style={[styles.card, { backgroundColor: theme.paper }]}>
        <PaperReaderBody
          theme={theme}
          eyebrow={eyebrow}
          chapterTitle={chapterTitle}
          excerpt={excerpt}
          source={source}
        />
        {/* 离场层：旧主题快照叠满卡片淡出，保证切换全程无白帧 */}
        {departingTheme === null ? null : (
          <Animated.View
            pointerEvents="none"
            style={[styles.departingFill, { backgroundColor: departingTheme.paper }, departingStyle]}
          >
            <PaperReaderBody
              theme={departingTheme}
              eyebrow={eyebrow}
              chapterTitle={chapterTitle}
              excerpt={excerpt}
              source={source}
            />
          </Animated.View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pillRow: {
    flexDirection: 'row',
    columnGap: 10,
    marginBottom: 12,
  },
  pillSlot: {
    height: 48,
    justifyContent: 'center',
  },
  pill: {
    height: PILL_VISUAL_HEIGHT,
    paddingHorizontal: 14,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pillSelected: {
    borderWidth: PILL_SELECTED_BORDER_WIDTH,
  },
  pillLabel: {
    // 胶囊文字微调字距，视觉对齐阅读器眉题。
    letterSpacing: 1,
  },
  pressed: {
    opacity: 0.85,
  },
  card: {
    borderRadius: radii.card,
    overflow: 'hidden',
  },
  departingFill: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
  },
  body: {
    padding: 20,
  },
  chapterTitle: {
    fontSize: 20,
    lineHeight: 28,
    marginTop: 10,
  },
  excerpt: {
    fontSize: 15,
    lineHeight: 26,
    marginTop: 12,
  },
  hairline: {
    height: StyleSheet.hairlineWidth,
    marginTop: 16,
    marginBottom: 10,
  },
});
