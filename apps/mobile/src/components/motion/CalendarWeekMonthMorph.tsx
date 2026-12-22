/**
 * 日历「周历 / 月历」形变（Calendar Week/Month Morph，T-236 动效组件）。
 *
 * 行为约定：
 * - 顶部一行是月份标题与模式 Chip，点一次切换一次；
 * - 固定 5 行 7 列的 35 格网格，超出当月天数的格子渲染为空占位，不填底色、不参与无障碍；
 * - 每格热区 48 见方（外层 48 高、内层 44 高 + 上下 2dp 留白），不额外 hitSlop；
 * - 周历只显示今天所在那一周，月历显示整月；切换由同一个共享值驱动，
 *   容器高度在 48 与 264 之间弹簧变化，非当前行只做透明度与 10dp 上移的淡入；
 * - 首次进入周历只挂载今天所在那一行的 7 个日期格，其余整行渲染等高
 *   占位 View（不挂 Pressable / Animated 单元）；点开月历（hasExpandedMonth）
 *   后才挂载全部行，之后收起也不再回退占位，保证轨道对齐与零闪烁；
 * - 系统「移除动画」或展台「减弱动态」时，只保留 150ms 平稳 height / opacity 过渡，
 *   去掉 translateY 位移与弹簧回弹。
 *
 * 工艺红线：零 Skia、零模糊、零渐变；纸面零阴影零描边（今日细环除外）；
 * 颜色只取 `../../theme`，中文文案只用常见规范汉字。
 */
import { useCallback, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import type { SharedValue } from 'react-native-reanimated';

import { colors, radii, SansText, SerifText } from '../../theme';
import { Chip } from '../primitives';
import {
  REDUCED_MOTION_DURATION_MS,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';

/** 日历模式：周历 / 月历。 */
export type CalendarMorphMode = 'week' | 'month';

/** CalendarWeekMonthMorph 的 props。 */
export interface CalendarWeekMonthMorphProps {
  /** 月份标题，默认「十二月」。 */
  readonly monthLabel?: string;
  /** 当月天数，默认 31。 */
  readonly daysInMonth?: number;
  /** 今天（1 起），默认 11。 */
  readonly today?: number;
  /** 初始已打卡日期，默认 1 至 5、8 至 11。 */
  readonly initialCheckedDays?: readonly number[];
  /** 点按日期格后回调，参数为日期与切换后的打卡状态。 */
  readonly onToggleDay?: (day: number, checked: boolean) => void;
  /** 展示型日历的日期点按回调：传入后只上报当前日期是否已打卡，不改变色块状态。 */
  readonly onDayPress?: (day: number, checked: boolean) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** 一周 7 天。 */
const DAYS_PER_WEEK = 7;
/** 固定 5 行。 */
const CALENDAR_ROWS = 5;
/** 单格热区高度。 */
const DAY_CELL_HEIGHT = 48;
/** 行间距。 */
const ROW_GAP = 6;
/** 一行连同间距占用的高度（48 + 6）。 */
const ROW_TOTAL_HEIGHT = DAY_CELL_HEIGHT + ROW_GAP;
/** 整月网格高度：5*48 + 4*6 = 264。 */
const MONTH_GRID_HEIGHT =
  CALENDAR_ROWS * DAY_CELL_HEIGHT + (CALENDAR_ROWS - 1) * ROW_GAP;
/** 展开增量：264 - 48 = 216。 */
const EXPAND_HEIGHT_DELTA = MONTH_GRID_HEIGHT - DAY_CELL_HEIGHT;
/**
 * 左右负外边距：恒为 0。
 *
 * 这里是 `ScrollView` 的内容区，任何负外边距都会被父级滚动视口硬裁，
 * 导致周一列左圆角与周日列右圆角被切平、列宽缩窄。7 列严格排在
 * `FolioSheet` 内容宽（320dp）内部，每列约 45.7dp。
 */
const GRID_SIDE_BLEED = 0;
/** 非当前行淡入时的上移距离（dp）。 */
const ROW_FADE_OFFSET = 10;
/** 星期表头，从周一排到周日。 */
const WEEKDAY_LABELS: readonly string[] = ['一', '二', '三', '四', '五', '六', '日'];
/** 默认已打卡日期。 */
const DEFAULT_CHECKED_DAYS: readonly number[] = [1, 2, 3, 4, 5, 8, 9, 10, 11];
/** 板外热区：32dp 的 Chip 视觉高度补到 48。 */
const HIT_SLOP_8 = { top: 8, bottom: 8, left: 8, right: 8 } as const;
/** 日期格水平热区补足：45.7dp 槽位 + 左右各 1.5dp ≈ 48.7dp，高度已 48dp。 */
const HIT_SLOP_CELL = { top: 0, bottom: 0, left: 1.5, right: 1.5 } as const;

/** CalendarRow 的 props：共享值、是否今天所在行、是否降级与是否可交互。 */
interface CalendarRowProps {
  readonly expand: SharedValue<number>;
  readonly isCurrent: boolean;
  readonly reduceMotion: boolean;
  readonly interactive: boolean;
  readonly children: ReactNode;
}

/**
 * 网格单行：当前行恒为不透明；其余行的透明度跟随 `expand`，
 * 正常态再叠加 10dp 上移，降级态只做透明度变化。
 */
function CalendarRow({
  expand,
  isCurrent,
  reduceMotion,
  interactive,
  children,
}: CalendarRowProps): ReactElement {
  const rowStyle = useAnimatedStyle(() => {
    if (isCurrent) {
      return { opacity: 1, transform: [] };
    }
    if (reduceMotion) {
      return { opacity: expand.value, transform: [] };
    }
    return {
      opacity: expand.value,
      transform: [{ translateY: (1 - expand.value) * -ROW_FADE_OFFSET }],
    };
  });

  return (
    <Animated.View
      pointerEvents={interactive ? 'auto' : 'none'}
      accessibilityElementsHidden={!interactive}
      importantForAccessibility={interactive ? 'auto' : 'no-hide-descendants'}
      style={[styles.row, rowStyle]}
    >
      {children}
    </Animated.View>
  );
}

/**
 * 日历周历 / 月历形变：同一份 35 格数据在两种高度之间弹簧切换。
 */
export function CalendarWeekMonthMorph({
  monthLabel = '十二月',
  daysInMonth = 31,
  today = 11,
  initialCheckedDays = DEFAULT_CHECKED_DAYS,
  onToggleDay,
  onDayPress,
  style,
}: CalendarWeekMonthMorphProps): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const [mode, setMode] = useState<CalendarMorphMode>('week');
  // 是否真正展开过月历：首次进入只挂当前周的 7 个日期格，其余整行占位；
  // 一旦展开过就保持全部行挂载，收起后不再回退占位。
  const [hasExpandedMonth, setHasExpandedMonth] = useState(mode === 'month');
  const [checkedDays, setCheckedDays] = useState<ReadonlySet<number>>(
    () => new Set(initialCheckedDays),
  );

  // 今天所在行（0 起），钳制在 0..4；今天 11 日落在第二行（index 1）。
  const currentWeek = Math.min(
    CALENDAR_ROWS - 1,
    Math.max(0, Math.ceil(today / DAYS_PER_WEEK) - 1),
  );

  // 0 = 周历（单行 48），1 = 月历（五行 264）。
  const expand = useSharedValue(mode === 'month' ? 1 : 0);

  // 弹簧允许瞬时超调，统一钳制到 0..1：高度不越界、轨道不露出多余行。
  const viewportStyle = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, expand.value));
    return { height: DAY_CELL_HEIGHT + p * EXPAND_HEIGHT_DELTA };
  });

  // 周历时把整个轨道上移到当前行，月历时归零。
  const trackStyle = useAnimatedStyle(() => {
    const p = Math.min(1, Math.max(0, expand.value));
    return {
      transform: [{ translateY: -currentWeek * ROW_TOTAL_HEIGHT * (1 - p) }],
    };
  });

  /** 切换模式：先取消同一共享值上的旧动画，再按是否降级选择弹簧或 150ms timing。 */
  const toggleMode = useCallback(() => {
    const next: CalendarMorphMode = mode === 'week' ? 'month' : 'week';
    const target = next === 'month' ? 1 : 0;
    if (next === 'month') {
      setHasExpandedMonth(true);
    }
    setMode(next);
    cancelAnimation(expand);
    expand.value = reduceMotion
      ? withTiming(target, { duration: REDUCED_MOTION_DURATION_MS })
      : withSpring(target, { damping: 20, stiffness: 180 });
  }, [expand, mode, reduceMotion]);

  /** 切换单格打卡状态，并把结果回调给父级；展示模式下只上报当前是否已打卡。 */
  const toggleDay = useCallback(
    (day: number) => {
      if (onDayPress !== undefined) {
        onDayPress(day, checkedDays.has(day));
        return;
      }
      const willCheck = !checkedDays.has(day);
      setCheckedDays((previous) => {
        const next = new Set(previous);
        if (willCheck) {
          next.add(day);
        } else {
          next.delete(day);
        }
        return next;
      });
      onToggleDay?.(day, willCheck);
    },
    [checkedDays, onDayPress, onToggleDay],
  );

  const isMonth = mode === 'month';
  const modeLabel = isMonth ? '月历' : '周历';
  const toggleLabel = isMonth ? '切换为周历' : '切换为月历';

  return (
    <View style={style}>
      {/* 顶行：月份标题 + 模式 Chip（Chip 不接 accessibilityLabel，外层补明确的动作标签） */}
      <View style={styles.headerRow}>
        <SerifText
          variant="name"
          numberOfLines={1}
          style={styles.monthTitle}
        >
          {monthLabel}
        </SerifText>
        <Pressable
          onPress={toggleMode}
          accessibilityRole="button"
          accessibilityLabel={toggleLabel}
          hitSlop={HIT_SLOP_8}
          style={({ pressed }) => (pressed ? styles.pressed : null)}
        >
          <Chip label={modeLabel} selected />
        </Pressable>
      </View>

      {/* 星期表头：与网格同宽，7 列居中 */}
      <View style={styles.weekdayRow}>
        {WEEKDAY_LABELS.map((label) => (
          <View key={label} style={styles.weekdayCell}>
            <SansText variant="caption" style={styles.weekdayLabel}>
              {label}
            </SansText>
          </View>
        ))}
      </View>

      {/* 网格视口：高度随 expand 变化，超出部分裁掉 */}
      <Animated.View style={[styles.viewport, viewportStyle]}>
        <Animated.View style={[styles.track, trackStyle]}>
          {Array.from({ length: CALENDAR_ROWS }, (_, rowIndex) => {
            const isCurrent = rowIndex === currentWeek;
            // 首次进入周历：非当前行且从未展开过月历时只挂等高占位，
            // 不挂 CalendarRow 与 7 个 Pressable / Animated 单元；
            // 占位行高度精确等于 DAY_CELL_HEIGHT，配合 rowGap 轨道对齐不变。
            if (!hasExpandedMonth && !isCurrent) {
              return (
                <View
                  key={`week-placeholder-${rowIndex}`}
                  style={{ height: DAY_CELL_HEIGHT }}
                />
              );
            }
            const interactive = isMonth || isCurrent;
            return (
              <CalendarRow
                key={`week-${rowIndex}`}
                expand={expand}
                isCurrent={isCurrent}
                reduceMotion={reduceMotion}
                interactive={interactive}
              >
                {Array.from({ length: DAYS_PER_WEEK }, (_, columnIndex) => {
                  const day = rowIndex * DAYS_PER_WEEK + columnIndex + 1;
                  if (day > daysInMonth) {
                    return (
                      <View
                        key={`empty-${day}`}
                        style={styles.emptyCell}
                        accessibilityElementsHidden
                        importantForAccessibility="no"
                      />
                    );
                  }
                  const checked = checkedDays.has(day);
                  const isToday = day === today;
                  return (
                    <Pressable
                      key={`day-${day}`}
                      onPress={() => toggleDay(day)}
                      accessibilityRole={onDayPress !== undefined ? 'button' : 'checkbox'}
                      accessibilityState={{ checked }}
                      accessibilityLabel={`${monthLabel}${day}日`}
                      // 7 列排在 320dp 内容宽内，单格实际宽约 45.7dp；水平各补 1.5dp
                      // hitSlop 后命中区约 48.7dp，高度 48dp 不变，满足 >= 48×48dp 铁律。
                      hitSlop={HIT_SLOP_CELL}
                      style={({ pressed }) => [
                        styles.cell,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <View
                        style={[
                          styles.cellFill,
                          checked ? styles.cellFillDone : styles.cellFillWash,
                        ]}
                      >
                        <SerifText
                          style={[
                            styles.cellNumber,
                            checked ? styles.checkedNumber : styles.uncheckedNumber,
                          ]}
                        >
                          {day}
                        </SerifText>
                        {/* 今日细环单独一层：与色块同圆角同心，避免 border 与
                            圆角曲线不贴合而在四角露出白色缺口。 */}
                        {isToday ? <View pointerEvents="none" style={styles.todayRing} /> : null}
                      </View>
                    </Pressable>
                  );
                })}
              </CalendarRow>
            );
          })}
        </Animated.View>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  monthTitle: {
    flexShrink: 1,
    color: colors.ink,
  },
  weekdayRow: {
    flexDirection: 'row',
    marginHorizontal: GRID_SIDE_BLEED,
    marginTop: 8,
    marginBottom: 4,
  },
  weekdayCell: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  weekdayLabel: {
    color: colors.ink3,
  },
  viewport: {
    marginHorizontal: GRID_SIDE_BLEED,
    overflow: 'hidden',
  },
  track: {
    rowGap: ROW_GAP,
  },
  row: {
    flexDirection: 'row',
  },
  cell: {
    flex: 1,
    height: DAY_CELL_HEIGHT,
  },
  emptyCell: {
    flex: 1,
    height: DAY_CELL_HEIGHT,
  },
  pressed: {
    opacity: 0.85,
  },
  cellFill: {
    alignSelf: 'stretch',
    height: 44,
    // 水平 1.5dp、垂直 2dp：45.7dp 槽位内色块宽约 42.7dp、高 44dp，列间留白 3dp，
    // 7 列全部拥有完整圆润的 radii.well 四角（外层 Pressable 仍保持 48 高）。
    marginHorizontal: 1.5,
    marginVertical: 2,
    borderRadius: radii.well,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cellFillDone: {
    backgroundColor: colors.done,
  },
  cellFillWash: {
    backgroundColor: colors.wash,
  },
  // 今日细环：全组件唯一允许的描边。绝对定位铺满色块、同圆角，环形与色块同心。
  todayRing: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderWidth: 1.5,
    borderColor: colors.ink,
    borderRadius: radii.well,
  },
  cellNumber: {
    fontSize: 15,
    lineHeight: 20,
  },
  checkedNumber: {
    color: colors.sheet,
  },
  uncheckedNumber: {
    color: colors.ink,
  },
});
