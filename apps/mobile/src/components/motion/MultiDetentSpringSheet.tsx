/**
 * 多档位弹簧抽屉（Multi-Detent Spring Sheet，T-236 动效组件）。
 *
 * 基于 @gorhom/bottom-sheet v5 的三档位（42% / 62% / 88%）新建抽屉：
 * - 两种内容模式：「书见于行打卡」与「导入书目与长文」，Chip 切换；
 * - 顶行档位 Chip 快捷吸附；切换模式时若档位过低自动抬到 62%；
 * - 物理返回键在抽屉展开时拦截并收起；
 * - 键盘：keyboardBehavior="extend" + android_keyboardInputMode="adjustPan"，
 *   输入框获得焦点且档位低于全幅时主动抬到 88%，并用 Keyboard 事件记录
 *   键盘高度补足滚动内边距，保证输入框与「保存打卡」始终可点；
 * - 系统「移除动画」或展台「减弱动态」时，动画配置降级为 150ms 平稳 timing。
 *
 * 工艺红线：零 Skia、零模糊、零渐变；抽屉纸张零阴影零描边；颜色只取 `../../theme`。
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ComponentRef, ReactElement } from 'react';
import { BackHandler, Keyboard, StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import { BookOpen, ClipboardPaste, FileText, Package, X } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import BottomSheet, {
  BottomSheetBackdrop,
  BottomSheetScrollView,
  BottomSheetTextInput,
  useBottomSheetTimingConfigs,
} from '@gorhom/bottom-sheet';
import type { BottomSheetBackdropProps } from '@gorhom/bottom-sheet';

import { colors, layout, radii, SansText, SerifText } from '../../theme';
import { Chip, GlyphTile, KeyCapsule, RoundKey, StateRow } from '../primitives';
import { REDUCED_MOTION_DURATION_MS, useEffectiveReducedMotion } from './ReducedMotionContext';

/**
 * 抽屉 ref 类型：从 BottomSheet 组件自身推导，避免依赖库的内部深路径类型
 * （`@gorhom/bottom-sheet` 的公共入口只导出 props 类型，不导出 methods）。
 */
type BottomSheetRef = ComponentRef<typeof BottomSheet>;

/** 抽屉句柄：open 默认吸附到 62%（index 1）。 */
export interface MultiDetentSpringSheetHandle {
  /** 打开并吸附到指定档位（0=42% / 1=62% / 2=88%）。 */
  open: (index?: number) => void;
  close: () => void;
}

/** 内容模式：打卡 / 导入。 */
export type SheetComposeMode = 'checkin' | 'import';

/** MultiDetentSpringSheet 的 props。 */
export interface MultiDetentSpringSheetProps {
  /** 保存打卡（已 trim，可能为空字符串）。 */
  readonly onCheckinNote?: (note: string) => void;
  /** 选中导入条目，参数为条目名称，如 'EPUB 电子书'。 */
  readonly onImportItemPress?: (label: string) => void;
  readonly onSheetIndexChange?: (index: number) => void;
  readonly style?: StyleProp<ViewStyle>;
}

/** 三个档位：速记 / 标准 / 全幅（360×800dp 下 42% ≈ 336dp，足够露出输入框）。 */
const SNAP_POINTS = ['42%', '62%', '88%'] as const;

/** 全幅档位下标：键盘弹起时抬到这里最稳。 */
const DETENT_INDEX_FULL = 2;

/** 档位快捷 Chip 文案（与 SNAP_POINTS 下标一一对应）。 */
const DETENT_CHIPS: readonly string[] = ['42% 速记', '62% 标准', '88% 全幅'];

/** 导入条目定义。 */
interface ImportItemDefinition {
  readonly label: string;
  readonly meta: string;
  readonly icon: LucideIcon;
}

/** 「导入书目与长文」固定条目。 */
const IMPORT_ITEMS: readonly ImportItemDefinition[] = [
  { label: 'EPUB 电子书', meta: '本地文件 · 章节与封面一起导入', icon: BookOpen },
  { label: 'TXT 纯文本', meta: '本地文件 · 按空行切章', icon: FileText },
  { label: '题包', meta: '导入练习与答案 · 供训练页使用', icon: Package },
  { label: '粘贴长文', meta: '从剪贴板读入 · 长文自动分段', icon: ClipboardPaste },
];

/** 抽屉纸张与指示条样式（零阴影零描边）。 */
const styles = StyleSheet.create({
  sheetBackground: {
    backgroundColor: colors.sheet,
    borderTopLeftRadius: radii.sheet,
    borderTopRightRadius: radii.sheet,
  },
  handleIndicator: {
    backgroundColor: colors.ink3,
    width: 44,
  },
});

/**
 * 多档位弹簧抽屉：挂在页面根部，经 ref 调用 open / close。
 *
 * index={-1} 初始隐藏；open(index) / close 经 useImperativeHandle 暴露给父级。
 */
export const MultiDetentSpringSheet = forwardRef<
  MultiDetentSpringSheetHandle,
  MultiDetentSpringSheetProps
>(function MultiDetentSpringSheet(
  { onCheckinNote, onImportItemPress, onSheetIndexChange, style },
  ref,
): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const insets = useSafeAreaInsets();
  const sheetRef = useRef<BottomSheetRef>(null);
  const [sheetIndex, setSheetIndex] = useState(-1);
  const [mode, setMode] = useState<SheetComposeMode>('checkin');
  const [note, setNote] = useState('');
  // 键盘高度（含安全区之外的软键盘），用于给滚动内容补足底部内边距。
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  const snapPoints = useMemo(() => [...SNAP_POINTS], []);

  // 降级动画配置：只传 duration（库默认 exp 缓出满足平稳过渡），hooks 无条件调用。
  const timingConfigs = useBottomSheetTimingConfigs({ duration: REDUCED_MOTION_DURATION_MS });

  // Android 15 全面屏（targetSdk 36）在 adjustPan 下根视图不缩放，
  // 必须自己记录键盘高度，才能让「保存打卡」滚动到键盘上方。
  useEffect(() => {
    const showSubscription = Keyboard.addListener('keyboardDidShow', (event) => {
      setKeyboardHeight(event.endCoordinates.height);
    });
    const hideSubscription = Keyboard.addListener('keyboardDidHide', () => {
      setKeyboardHeight(0);
    });
    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, []);

  const handleChange = useCallback(
    (index: number) => {
      setSheetIndex(index);
      onSheetIndexChange?.(index);
    },
    [onSheetIndexChange],
  );

  const open = useCallback((index: number = 1) => {
    sheetRef.current?.snapToIndex(index);
  }, []);

  const close = useCallback(() => {
    sheetRef.current?.close();
  }, []);

  useImperativeHandle(ref, () => ({ open, close }), [open, close]);

  // 物理返回键：抽屉展开时拦截并收起，收起后放行给系统。
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (sheetIndex >= 0) {
        sheetRef.current?.close();
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, [sheetIndex]);

  /** 切换内容模式：当前档位低于 62% 时抬到 index 1。 */
  const switchMode = useCallback(
    (next: SheetComposeMode) => {
      setMode(next);
      if (sheetIndex >= 0 && sheetIndex < 1) {
        sheetRef.current?.snapToIndex(1);
      }
    },
    [sheetIndex],
  );

  /**
   * 输入框聚焦：键盘弹起前先把抽屉抬到 88% 全幅档。
   * Android 15 上 adjustPan 不会缩放根视图，只有全幅档位才能保证输入框不被盖住。
   */
  const handleNoteFocus = useCallback(() => {
    if (sheetIndex < DETENT_INDEX_FULL) {
      sheetRef.current?.snapToIndex(DETENT_INDEX_FULL);
    }
  }, [sheetIndex]);

  /** 保存打卡：先回调再清空并收起；空串不拦截，提示文案由调用方决定。 */
  const handleSaveCheckin = useCallback(() => {
    const trimmed = note.trim();
    onCheckinNote?.(trimmed);
    setNote('');
    sheetRef.current?.close();
  }, [note, onCheckinNote]);

  /** 导入条目点击：回调条目名并收起。 */
  const handleImportPress = useCallback(
    (label: string) => {
      onImportItemPress?.(label);
      sheetRef.current?.close();
    },
    [onImportItemPress],
  );

  /** 背景层：appearsOnIndex 0，消失档位 -1，半透明遮罩可点关闭。 */
  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        appearsOnIndex={0}
        disappearsOnIndex={-1}
        opacity={0.45}
        pressBehavior="close"
      />
    ),
    [],
  );

  const isCheckin = mode === 'checkin';

  return (
    // 外层铺满全屏但 box-none：抽屉关闭时不拦截任何触摸，打开时遮罩才接管。
    <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, style]}>
      <BottomSheet
        ref={sheetRef}
        index={-1}
        snapPoints={snapPoints}
        enablePanDownToClose
        enableDynamicSizing={false}
        keyboardBehavior="extend"
        keyboardBlurBehavior="restore"
        android_keyboardInputMode="adjustPan"
        backdropComponent={renderBackdrop}
        backgroundStyle={styles.sheetBackground}
        handleIndicatorStyle={styles.handleIndicator}
        onChange={handleChange}
        animationConfigs={reduceMotion ? timingConfigs : undefined}
      >
        <BottomSheetScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            paddingTop: 4,
            paddingHorizontal: 20,
            // 键盘弹起时把内容整体抬到键盘上方，保证「保存打卡」滚得到、点得着。
            paddingBottom: insets.bottom + keyboardHeight + 24,
          }}
        >
          {/* 顶行：标题 + 关闭圆键 */}
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
            }}
          >
            <SerifText variant="sectionHead" style={{ color: colors.ink }}>
              新建
            </SerifText>
            <RoundKey icon={X} accessibilityLabel="关闭新建抽屉" onPress={close} />
          </View>

          {/* 档位快捷切换行 */}
          <View
            style={{
              flexDirection: 'row',
              columnGap: 8,
              flexWrap: 'wrap',
              marginTop: 8,
            }}
          >
            {DETENT_CHIPS.map((label, i) => (
              <Chip
                key={label}
                label={label}
                selected={sheetIndex === i}
                onPress={() => sheetRef.current?.snapToIndex(i)}
              />
            ))}
          </View>

          {/* 功能切换行 */}
          <View style={{ flexDirection: 'row', columnGap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            <Chip
              label="书见于行打卡"
              selected={isCheckin}
              onPress={() => switchMode('checkin')}
            />
            <Chip
              label="导入书目与长文"
              selected={!isCheckin}
              onPress={() => switchMode('import')}
            />
          </View>

          {isCheckin ? (
            <View style={{ marginTop: 10 }}>
              <SansText variant="meta" style={{ color: colors.ink2 }}>
                记下今天读到的一句话，明日整理成书见。
              </SansText>
              <BottomSheetTextInput
                value={note}
                onChangeText={setNote}
                onFocus={handleNoteFocus}
                placeholder="写下今天的书见于行"
                placeholderTextColor={colors.ink3}
                returnKeyType="done"
                accessibilityLabel="书见于行打卡输入框"
                style={{
                  height: layout.inputHeight,
                  borderRadius: radii.input,
                  backgroundColor: colors.wash,
                  paddingHorizontal: 14,
                  fontSize: 14,
                  color: colors.ink,
                  marginTop: 10,
                }}
              />
              <KeyCapsule
                label="保存打卡"
                onPress={handleSaveCheckin}
                style={{ marginTop: 12 }}
              />
            </View>
          ) : (
            <View style={{ marginTop: 6 }}>
              {IMPORT_ITEMS.map((item, i) => {
                const IconGlyph = item.icon;
                return (
                  <StateRow
                    key={item.label}
                    title={item.label}
                    meta={item.meta}
                    leading={<GlyphTile icon={IconGlyph} accessibilityLabel={item.label} />}
                    showDivider={i < IMPORT_ITEMS.length - 1}
                    onPress={() => handleImportPress(item.label)}
                  />
                );
              })}
            </View>
          )}
        </BottomSheetScrollView>
      </BottomSheet>
    </View>
  );
});

MultiDetentSpringSheet.displayName = 'MultiDetentSpringSheet';
