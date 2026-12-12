/**
 * 阅读器局部三档护眼纸色切换（Ink Drop Theme Flip，M0-4 铁律版）。
 *
 * 行为约定：
 * - 三档纸色（纯白 / 暖米 / 夜读）来自 `readerPaperThemes`，仅作用于本组件
 *   的圆角卡片，绝不改动全局主题；卡片底色取 `theme.paper`，不用台呢色；
 * - 切换时序（零白闪、零 Skia 截图、零位图快照）：先 setDepartingTheme
 *   把旧主题快照入 state，再 setThemeKey 切底层，同批渲染后离场层（同一份
 *   排版用旧主题重渲染 + absoluteFill + pointerEvents none）以 200ms
 *   Easing.out(Easing.quad) 淡出，动画完成回调经代数号比对防陈旧，
 *   确认后才卸载离场层，另有 duration+80ms 定时器兜底强制卸载；
 * - 连续快速点击：先 cancelAnimation(departingOpacity)，以当前可见主题为新的
 *   departing 层重开一轮，代数号递增使上一轮回调失效；
 * - 三枚切换胶囊：外层 Pressable 高 48 满足最小热区，内层胶囊 34 高；选中态
 *   用宿主墨色描边，无障碍 role=button + accessibilityState.selected +
 *   明确的「切换到某纸色」标签；
 * - 字号调节：14~28 号、步进 1、默认 17；数字栏位于卡片之外的宿主白纸上，
 *   文字与控件一律固定使用宿主纸面色（绝不用 `theme.ink`，否则切到夜读时
 *   白纸上的胶囊会变成浅米色看不见）；当前字号同时传给底层与离场层排版，
 *   任意字号切换纸色仍然像素对齐、零白闪；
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
  colors,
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

/** 阅读字号下限（号）。 */
export const READER_FONT_SIZE_MIN = 14;
/** 阅读字号上限（号）。 */
export const READER_FONT_SIZE_MAX = 28;
/** 阅读字号默认值（号）。 */
export const READER_FONT_SIZE_DEFAULT = 17;

/** 正文字号与行高的比例。 */
const READER_LINE_HEIGHT_RATIO = 1.68;
/** 章节标题相对正文的字号比例。 */
const READER_CHAPTER_TITLE_RATIO = 1.22;
/** 章节标题行高相对其字号的比例。 */
const READER_CHAPTER_LINE_HEIGHT_RATIO = 1.38;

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
  /** 初始阅读字号，默认 17；非有限值回退默认，其余钳制到 14~28 的整数。 */
  readonly initialFontSize?: number;
  /** 字号变化时回调（已完成钳制）。 */
  readonly onFontSizeChange?: (fontSize: number) => void;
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
const PILL_VISUAL_HEIGHT = 32;
/** 选中描边宽度。 */
const PILL_SELECTED_BORDER_WIDTH = 1.2;
/** 字号按钮外层热区边长（>= 48dp）。 */
const FONT_KEY_TOUCH_SIZE = 48;
/** 字号按钮内层胶囊最小宽度。 */
const FONT_KEY_MIN_WIDTH = 44;
/** 中间数字显示区宽度：固定宽度，调大调小时数字不抖动。 */
const FONT_VALUE_WIDTH = 46;

/**
 * 把任意输入钳制成 14~28 的整数。
 *
 * 非有限值（NaN / Infinity / 缺省）一律回退默认值，避免脏值渗透进排版。
 */
function clampFontSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return READER_FONT_SIZE_DEFAULT;
  }
  return Math.min(READER_FONT_SIZE_MAX, Math.max(READER_FONT_SIZE_MIN, Math.round(value)));
}

/** 纸色胶囊的 props：三档共用一份排版。 */
interface ThemePillProps {
  readonly option: { readonly key: ReaderPaperKey; readonly label: string };
  readonly selected: boolean;
  readonly onSelect: (key: ReaderPaperKey) => void;
}

/**
 * 单枚纸色切换胶囊：48 高热区内放 34 高胶囊。
 *
 * 这一排位于阅读卡之外的宿主白纸上，所以描边与文字必须固定用宿主纸面色，
 * 不能跟随当前阅读纸色（否则夜读时浅米字在纯白宿主上几乎看不见）。
 */
function ThemePill({ option, selected, onSelect }: ThemePillProps): ReactElement {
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
            ? [styles.pillSelected, { borderColor: colors.ink }]
            : { borderColor: colors.hairline },
        ]}
      >
        <SansText
          variant="meta"
          style={[styles.pillLabel, { color: selected ? colors.ink : colors.ink2 }]}
        >
          {option.label}
        </SansText>
      </View>
    </Pressable>
  );
}

/** 字号步进按钮的 props。 */
interface FontStepButtonProps {
  readonly label: string;
  readonly accessibilityLabel: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}

/** 字号步进键：外层 48×48 热区，内层 34 高水洼胶囊（同样固定宿主纸面色）。 */
function FontStepButton({
  label,
  accessibilityLabel,
  disabled,
  onPress,
}: FontStepButtonProps): ReactElement {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      style={({ pressed }) => [
        styles.fontKey,
        pressed && !disabled ? styles.pressed : null,
      ]}
    >
      <View style={[styles.fontKeyPill, disabled ? styles.disabled : null]}>
        <SansText variant="meta" style={styles.fontKeyLabel}>
          {label}
        </SansText>
      </View>
    </Pressable>
  );
}

/**
 * 卡片排版：eyebrow / 章节标题 / 正文摘录 / 署名 / 分隔线，颜色全部取自
 * 传入主题，字号取自当前阅读字号。当前层与离场层渲染同一份排版
 * （分别用新旧主题、同一字号），保证切换过程中像素级连续、零白闪。
 */
function PaperReaderBody({
  theme,
  eyebrow,
  chapterTitle,
  excerpt,
  source,
  fontSize,
}: {
  readonly theme: ReaderPaperTheme;
  readonly eyebrow: string;
  readonly chapterTitle: string;
  readonly excerpt: string;
  readonly source: string;
  readonly fontSize: number;
}): ReactElement {
  const chapterFontSize = Math.round(fontSize * READER_CHAPTER_TITLE_RATIO);
  return (
    <View style={styles.body}>
      <SansText variant="eyebrow" style={{ color: theme.ink2 }}>
        {eyebrow}
      </SansText>
      <SerifText
        maxFontSizeMultiplier={0}
        style={[
          styles.chapterTitle,
          {
            fontSize: chapterFontSize,
            lineHeight: Math.round(chapterFontSize * READER_CHAPTER_LINE_HEIGHT_RATIO),
            color: theme.ink,
          },
        ]}
      >
        {chapterTitle}
      </SerifText>
      <SerifText
        maxFontSizeMultiplier={0}
        style={[
          styles.excerpt,
          {
            fontSize,
            lineHeight: Math.round(fontSize * READER_LINE_HEIGHT_RATIO),
            color: theme.ink,
          },
        ]}
      >
        {excerpt}
      </SerifText>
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
  initialFontSize,
  onFontSizeChange,
  onThemeChange,
  style,
}: InkDropThemeFlipProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const [themeKey, setThemeKey] = useState<ReaderPaperKey>(initialThemeKey);
  // 旧主题快照：非 null 表示离场层在屏（渲染用旧主题的同一份排版）。
  const [departingTheme, setDepartingTheme] = useState<ReaderPaperTheme | null>(null);
  // 阅读字号：初始化即钳制到 14~28 的整数，后续只允许步进 1。
  const [fontSize, setFontSize] = useState(() => clampFontSize(initialFontSize));
  const theme: ReaderPaperTheme = readerPaperThemes[themeKey];

  const departingOpacity = useSharedValue(0);
  // 防陈旧回调：每轮切换递增的代数号。JS 线程同步递增、按值捕获进回调，
  // 收尾时与最新代数号比对，不一致即说明本轮已被新一轮切换取代，直接丢弃。
  const generationRef = useRef(0);
  // 离场层卸载兜底计时器：动画回调意外丢失时也保证离场层最终被卸载。
  const clearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 卸载后再收到动画完成回调时不再 setState（React 19 虽静默，但避免无效更新）。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelAnimation(departingOpacity);
      if (clearTimerRef.current !== null) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, [departingOpacity]);

  /** 收尾卸载离场层：仅在仍挂载且代数号仍是本轮时执行。 */
  const clearDepartingForGen = useCallback((gen: number) => {
    if (!mountedRef.current || gen !== generationRef.current) {
      return;
    }
    if (clearTimerRef.current !== null) {
      clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setDepartingTheme(null);
  }, []);

  /** 切换到指定纸色：先快照旧主题，再切底层，最后启动离场层淡出。 */
  const switchTheme = useCallback(
    (nextKey: ReaderPaperKey) => {
      if (nextKey === themeKey) {
        return;
      }
      generationRef.current += 1;
      const myGeneration = generationRef.current;
      if (clearTimerRef.current !== null) {
        clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
      cancelAnimation(departingOpacity);
      departingOpacity.value = 1;
      // setDepartingTheme 与 setThemeKey 同批提交：提交后首帧就是
      // 「新纸底 + 旧内容快照叠满」，不存在白底帧。
      setDepartingTheme(theme);
      setThemeKey(nextKey);
      const duration = reduceMotion ? REDUCED_MOTION_DURATION_MS : CROSSFADE_MS;
      clearTimerRef.current = setTimeout(() => {
        clearDepartingForGen(myGeneration);
      }, duration + 80);
      requestAnimationFrame(() => {
        if (!mountedRef.current || myGeneration !== generationRef.current) {
          return;
        }
        departingOpacity.value = withTiming(
          0,
          {
            duration,
            easing: Easing.out(Easing.quad),
          },
          (finished) => {
            'worklet';
            // 非正常结束（被 cancelAnimation 打断）或已被新一轮切换取代：不卸载。
            if (!finished) {
              return;
            }
            runOnJS(clearDepartingForGen)(myGeneration);
          },
        );
      });
      onThemeChange?.(nextKey);
    },
    [clearDepartingForGen, departingOpacity, onThemeChange, reduceMotion, theme, themeKey],
  );

  const departingStyle = useAnimatedStyle(() => ({ opacity: departingOpacity.value }));

  /** 字号步进：钳制到 14~28 的整数，变化时通知宿主。 */
  const changeFontSize = useCallback(
    (next: number) => {
      setFontSize((previous) => {
        const clamped = clampFontSize(next);
        if (clamped === previous) {
          return previous;
        }
        onFontSizeChange?.(clamped);
        return clamped;
      });
    },
    [onFontSizeChange],
  );

  const decreaseFontSize = useCallback(() => {
    changeFontSize(fontSize - 1);
  }, [changeFontSize, fontSize]);
  const increaseFontSize = useCallback(() => {
    changeFontSize(fontSize + 1);
  }, [changeFontSize, fontSize]);
  const resetFontSize = useCallback(() => {
    changeFontSize(READER_FONT_SIZE_DEFAULT);
  }, [changeFontSize]);

  const canDecrease = fontSize > READER_FONT_SIZE_MIN;
  const canIncrease = fontSize < READER_FONT_SIZE_MAX;
  const isDefaultFontSize = fontSize === READER_FONT_SIZE_DEFAULT;

  const pillRow = useMemo(
    () => (
      <View style={styles.pillRow}>
        {THEME_OPTIONS.map((option) => (
          <ThemePill
            key={option.key}
            option={option}
            selected={option.key === themeKey}
            onSelect={switchTheme}
          />
        ))}
      </View>
    ),
    [switchTheme, themeKey],
  );

  const fontSizeRow = useMemo(
    () => (
      <View style={styles.fontRow}>
        <SansText variant="meta" style={styles.fontRowLabel}>
          字号
        </SansText>
        <View style={styles.fontControls}>
          <FontStepButton
            label="A-"
            accessibilityLabel="调小字号"
            disabled={!canDecrease}
            onPress={decreaseFontSize}
          />
          <View style={styles.fontValue}>
            <SerifText style={styles.fontValueNumber}>{fontSize}</SerifText>
            <SansText variant="caption" style={styles.fontValueUnit}>
              号
            </SansText>
          </View>
          <FontStepButton
            label="A+"
            accessibilityLabel="调大字号"
            disabled={!canIncrease}
            onPress={increaseFontSize}
          />
          <Pressable
            onPress={resetFontSize}
            disabled={isDefaultFontSize}
            accessibilityRole="button"
            accessibilityLabel="恢复默认字号"
            accessibilityState={{ disabled: isDefaultFontSize }}
            style={({ pressed }) => [
              styles.fontKey,
              pressed && !isDefaultFontSize ? styles.pressed : null,
            ]}
          >
            <View
              style={[styles.fontKeyPill, isDefaultFontSize ? styles.disabled : null]}
            >
              <SansText variant="meta" style={styles.fontKeyLabel}>
                默认
              </SansText>
            </View>
          </Pressable>
        </View>
      </View>
    ),
    [
      canDecrease,
      canIncrease,
      decreaseFontSize,
      fontSize,
      increaseFontSize,
      isDefaultFontSize,
      resetFontSize,
    ],
  );

  return (
    <View style={style}>
      {pillRow}
      <View style={styles.fontRowSlot}>{fontSizeRow}</View>
      <View collapsable={false} style={[styles.card, { backgroundColor: theme.paper }]}>
        <PaperReaderBody
          theme={theme}
          eyebrow={eyebrow}
          chapterTitle={chapterTitle}
          excerpt={excerpt}
          source={source}
          fontSize={fontSize}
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
              fontSize={fontSize}
            />
          </Animated.View>
        )}
        {/* 静态描边层：borderWidth 跨渲染恒定，颜色随纸色，绝无动态 borderWidth */}
        <View
          pointerEvents="none"
          style={[styles.cardEdgeOverlay, { borderColor: theme.hairline }]}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  pillRow: {
    flexDirection: 'row',
    columnGap: 10,
    // pillSlot 高 48 包 32 胶囊自带 8dp 底留白，下方 fontKey 也自带 8dp 顶留白，
    // 收成 2 后视觉间距仍有舒适的 18dp。
    marginBottom: 2,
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
  fontRowSlot: {
    // fontKey 自带 8dp 底留白，6 + 8 = 14dp，距阅读卡顶边视觉间距正好。
    marginBottom: 6,
  },
  fontRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 8,
  },
  fontRowLabel: {
    // 这一排位于卡片外的宿主白纸上，必须固定用宿主纸面墨色。
    color: colors.ink2,
    flexShrink: 1,
  },
  fontControls: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 2,
  },
  fontKey: {
    width: FONT_KEY_TOUCH_SIZE,
    height: FONT_KEY_TOUCH_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fontKeyPill: {
    minWidth: FONT_KEY_MIN_WIDTH,
    height: PILL_VISUAL_HEIGHT,
    paddingHorizontal: 10,
    borderRadius: radii.full,
    backgroundColor: colors.wash,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fontKeyLabel: {
    color: colors.ink,
  },
  fontValue: {
    width: FONT_VALUE_WIDTH,
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'center',
    columnGap: 2,
  },
  fontValueNumber: {
    fontSize: 16,
    lineHeight: 20,
    color: colors.ink,
    textAlign: 'center',
  },
  fontValueUnit: {
    color: colors.ink3,
  },
  disabled: {
    opacity: 0.4,
  },
  card: {
    borderRadius: radii.card,
    overflow: 'hidden',
  },
  cardEdgeOverlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderRadius: radii.card,
    borderWidth: StyleSheet.hairlineWidth,
  },
  departingFill: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
  },
  body: {
    paddingHorizontal: 18,
    paddingVertical: 15,
  },
  chapterTitle: {
    fontSize: 20,
    lineHeight: 28,
    marginTop: 8,
  },
  excerpt: {
    fontSize: 15,
    lineHeight: 26,
    marginTop: 10,
  },
  hairline: {
    height: StyleSheet.hairlineWidth,
    marginTop: 12,
    marginBottom: 8,
  },
});
