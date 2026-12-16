/**
 * 多档位弹簧抽屉（Multi-Detent Spring Sheet，T-236 动效组件）。
 *
 * 基于 @gorhom/bottom-sheet v5 的三档位（42% / 62% / 88%）新建抽屉：
 * - 两种内容模式：「书见于行打卡」与「导入书目与长文」，Chip 切换；
 * - 导入模式四个真入口：EPUB / TXT / `.glint.json` 题包 / 粘贴长文；
 * - 粘贴长文是抽屉内联表单（标题 + 多行正文），聚焦即抬到 88% 全幅档；
 * - 导入期间（含收起抽屉后）在抽屉内与书房顶部同步显示进度卡与「取消」；
 * - 纯题包需要选择绑定目标时，在抽屉内列出可绑定本地书；
 * - 顶行档位 Chip 快捷吸附；切换模式时若档位过低自动抬到 62%；
 * - 物理返回键在抽屉展开时拦截并收起；
 * - 键盘：keyboardBehavior="extend" + android_keyboardInputMode="adjustPan"，
 *   输入框获得焦点且档位低于全幅时主动抬到 88%，并用 Keyboard 事件记录
 *   键盘高度补足滚动内边距，保证输入框与主按钮始终可点；
 * - 系统「移除动画」或展台「减弱动态」时，动画配置降级为 150ms 平稳 timing。
 *
 * 工艺红线：零 Skia、零模糊、零渐变；抽屉纸张零阴影零描边；颜色只取 `../../theme`。
 * 本组件只负责「选什么」，不直接读写数据库：导入与打卡全部经 props 回调交给
 * `useLibrary`，因此绝不因为选文件或解析阻塞 UI。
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
import { BookOpen, ClipboardPaste, FileJson, FileText, X } from 'lucide-react-native';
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
import { Chip, GlyphTile, KeyCapsule, QuietCapsule, RoundKey, StateRow } from '../primitives';
import { REDUCED_MOTION_DURATION_MS, useEffectiveReducedMotion } from './ReducedMotionContext';
import { ImportProgressCard } from '../ImportProgressCard';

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
  /** 直接打开「导入书目与长文」模式（纯题包待选书时由页面调用）。 */
  openImport: (index?: number) => void;
  /** 直接打开「粘贴长文」内联表单（全幅档）。 */
  openPaste: () => void;}

/** 内容模式：打卡 / 导入。 */
export type SheetComposeMode = 'checkin' | 'import';

/** 导入条目 key。 */
export type SheetImportKind = 'epub' | 'txt' | 'pack' | 'article';

/** 绑定候选（纯题包选书列表）。 */
export interface SheetBindingCandidate {
  readonly bookId: string;
  readonly title: string;
  readonly author: string;
  readonly summary: string;
}

/** 进度卡数据（与 `useLibrary` 的 `ImportJob` 同构，避免反向依赖）。 */
export interface SheetImportJob {
  readonly id: number;
  readonly kind: SheetImportKind;
  readonly fileName: string;
  readonly stage: 'reading' | 'parse' | 'align' | 'write' | 'done' | 'cancelled' | 'failed';
  readonly ratio: number;
  readonly label: string;
}

/** MultiDetentSpringSheet 的 props。 */
export interface MultiDetentSpringSheetProps {
  /** 保存打卡（已 trim，可能为空字符串）。`sharedToClub` 表示是否同步分享到书院动态。 */
  readonly onCheckinNote?: (note: string, sharedToClub?: boolean) => void;
  /** 本机是否已绑定书院：绑定时才展示「同步分享到书院动态」开关。 */
  readonly hasClubSession?: boolean;
  /** 选中导入条目。 */
  readonly onImportItemPress?: (kind: SheetImportKind, label: string) => void;
  /** 粘贴长文「收入书房」。返回 true 表示成功（抽屉切回列表）。 */
  readonly onPasteArticle?: (input: {
    readonly title: string;
    readonly content: string;
  }) => Promise<boolean>;
  /** 进行中的导入任务（书房顶部与抽屉内共用）。 */
  readonly importJob?: SheetImportJob | null;
  /** 取消当前导入。 */
  readonly onCancelImport?: () => void;
  /** 待选择绑定目标的纯题包。 */
  readonly pendingBinding?: {
    readonly packTitle: string;
    readonly packVersion: number;
    readonly candidates: readonly SheetBindingCandidate[];
    readonly fileName: string;
  } | null;
  /** 选择绑定目标。 */
  readonly onBindPendingPackTo?: (bookId: string) => void;
  /** 放弃这次绑定选择。 */
  readonly onDismissPendingBinding?: () => void;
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
  readonly kind: SheetImportKind;
  readonly label: string;
  readonly meta: string;
  readonly icon: LucideIcon;
}

/** 「导入书目与长文」固定条目（四种真入口）。 */
const IMPORT_ITEMS: readonly ImportItemDefinition[] = [
  {
    kind: 'epub',
    label: 'EPUB 电子书',
    meta: '本地文件 · 章节与正文一起导入',
    icon: BookOpen,
  },
  {
    kind: 'txt',
    label: 'TXT 纯文本',
    meta: '本地文件 · 自动识别编码与章节',
    icon: FileText,
  },
  {
    kind: 'pack',
    label: '题包 (.glint.json)',
    meta: '完整书包升级 · 纯题包自动绑定本地书',
    icon: FileJson,
  },
  {
    kind: 'article',
    label: '粘贴长文',
    meta: '直接贴进抽屉 · 长文自动分段成书',
    icon: ClipboardPaste,
  },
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
  pasteField: {
    borderRadius: radii.input,
    backgroundColor: colors.wash,
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 12,
    fontSize: 14,
    lineHeight: 21,
    color: colors.ink,
  },
  pasteTitleField: {
    height: layout.inputHeight,
    borderRadius: radii.input,
    backgroundColor: colors.wash,
    paddingHorizontal: 14,
    fontSize: 14,
    color: colors.ink,
  },
  pasteBody: {
    minHeight: 168,
    maxHeight: 260,
    marginTop: 10,
    textAlignVertical: 'top',
  },
  pasteBodyCompact: {
    minHeight: 96,
    maxHeight: 136,
  },
  pasteActions: {
    marginTop: 12,
    rowGap: 10,
  },
  pasteActionsCompact: {
    flexDirection: 'row',
    columnGap: 10,
    alignItems: 'center',
  },
  bindingCard: {
    marginTop: 10,
    padding: 12,
    borderRadius: radii.well,
    backgroundColor: colors.wash,
  },
  bindingHead: {
    rowGap: 2,
  },
  bindingActions: {
    marginTop: 10,
    flexDirection: 'row',
    justifyContent: 'flex-end',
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
  {
    onCheckinNote,
    hasClubSession = false,
    onImportItemPress,
    onPasteArticle,
    importJob,
    onCancelImport,
    pendingBinding,
    onBindPendingPackTo,
    onDismissPendingBinding,
    onSheetIndexChange,
    style,
  },
  ref,
): ReactElement {
  const reduceMotion = useEffectiveReducedMotion();
  const insets = useSafeAreaInsets();
  const sheetRef = useRef<BottomSheetRef>(null);
  const [sheetIndex, setSheetIndex] = useState(-1);
  const [mode, setMode] = useState<SheetComposeMode>('checkin');
  const [note, setNote] = useState('');
  // 绑定书院时默认开启「同步分享到书院动态」；未绑定不打扰。
  const [shareToClub, setShareToClub] = useState(true);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteBody, setPasteBody] = useState('');
  const [pasteSubmitting, setPasteSubmitting] = useState(false);
  // 键盘高度（含安全区之外的软键盘），用于给滚动内容补足底部内边距。
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  const snapPoints = useMemo(() => [...SNAP_POINTS], []);

  // 降级动画配置：只传 duration（库默认 exp 缓出满足平稳过渡），hooks 无条件调用。
  const timingConfigs = useBottomSheetTimingConfigs({ duration: REDUCED_MOTION_DURATION_MS });

  // Android 15 全面屏（targetSdk 36）在 adjustPan 下根视图不缩放，
  // 必须自己记录键盘高度，才能让主按钮滚动到键盘上方。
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

  /** 直接进入导入模式并吸附到指定档位（纯题包待选书 / 详情页入口复用）。 */
  const openImport = useCallback((index: number = 1) => {
    setMode('import');
    setPasteOpen(false);
    sheetRef.current?.snapToIndex(index);
  }, []);

  /** 直接打开粘贴长文表单（全幅档，键盘弹出时仍可看到主按钮）。 */
  const openPaste = useCallback(() => {
    setMode('import');
    setPasteOpen(true);
    sheetRef.current?.snapToIndex(DETENT_INDEX_FULL);
  }, []);

  useImperativeHandle(ref, () => ({ open, close, openImport, openPaste }), [
    close,
    open,
    openImport,
    openPaste,
  ]);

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
      if (next === 'checkin') {
        setPasteOpen(false);
      }
      if (sheetIndex >= 0 && sheetIndex < 1) {
        sheetRef.current?.snapToIndex(1);
      }
    },
    [sheetIndex],
  );

  /** 输入框聚焦：键盘弹起前先把抽屉抬到 88% 全幅档。 */
  const handleInputFocus = useCallback(() => {
    if (sheetIndex < DETENT_INDEX_FULL) {
      sheetRef.current?.snapToIndex(DETENT_INDEX_FULL);
    }
  }, [sheetIndex]);

  /** 保存打卡：先回调再清空并收起；空串不拦截，提示文案由调用方决定。 */
  const handleSaveCheckin = useCallback(() => {
    const trimmed = note.trim();
    onCheckinNote?.(trimmed, hasClubSession && shareToClub);
    setNote('');
    sheetRef.current?.close();
  }, [hasClubSession, note, onCheckinNote, shareToClub]);

  /** 导入条目点击：进入粘贴表单或回调 UI 层选文件（抽屉保持打开以便看进度）。 */
  const handleImportPress = useCallback(
    (item: ImportItemDefinition) => {
      if (item.kind === 'article') {
        setPasteOpen(true);
        if (sheetIndex < DETENT_INDEX_FULL) {
          sheetRef.current?.snapToIndex(DETENT_INDEX_FULL);
        }
        return;
      }
      onImportItemPress?.(item.kind, item.label);
      // 选文件与导入都在后台进行：抽屉可以保持打开展示进度，用户也能收起。
      if (sheetIndex < 1) {
        sheetRef.current?.snapToIndex(1);
      }
    },
    [onImportItemPress, sheetIndex],
  );

  /** 粘贴长文提交：成功才清空并回到列表。 */
  const handleSubmitPaste = useCallback(() => {
    if (pasteSubmitting) {
      return;
    }
    setPasteSubmitting(true);
    void (async () => {
      try {
        const ok = await onPasteArticle?.({ title: pasteTitle, content: pasteBody });
        if (ok === true) {
          setPasteTitle('');
          setPasteBody('');
          setPasteOpen(false);
        }
      } finally {
        setPasteSubmitting(false);
      }
    })();
  }, [onPasteArticle, pasteBody, pasteSubmitting, pasteTitle]);

  const handleBackToImportList = useCallback(() => {
    setPasteOpen(false);
  }, []);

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
  const showProgress = importJob !== null && importJob !== undefined;
  const showBinding = pendingBinding !== null && pendingBinding !== undefined;
  const pasteBodyEmpty = pasteBody.trim().length === 0;
  // 键盘弹起且正处于粘贴长文表单：收紧档位行 / 正文框 / 动作区，保证主按钮不被键盘顶出屏幕。
  const pasteCompact = keyboardHeight > 0 && pasteOpen;

  return (
    // 外层铺满全屏但 box-none：抽屉关闭时不拦截任何触摸，打开时遮罩才接管。
    // collapsable={false}：保留独立原生 ViewGroup，避免安卓视图拍平让抽屉层级失控。
    <View
      collapsable={false}
      pointerEvents="box-none"
      style={[StyleSheet.absoluteFill, style]}
    >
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
            // 键盘弹起时把内容整体抬到键盘上方，保证主按钮滚得到、点得着。
            // 粘贴长文的 compact 态额外收紧，避免 360dp 宽屏上按钮被顶出屏幕。
            paddingBottom: pasteCompact
              ? insets.bottom + Math.max(0, keyboardHeight - 8) + 12
              : insets.bottom + keyboardHeight + 24,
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

          {/* 档位快捷切换行：粘贴长文 + 键盘弹起时折叠（保留模式 Chip 让用户仍知道在哪） */}
          {!pasteCompact ? (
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
          ) : null}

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

          {/* 进行中的导入：抽屉保持打开时也看得到进度与取消 */}
          {showProgress ? (
            <View style={{ marginTop: 10 }}>
              <ImportProgressCard job={importJob} onCancel={() => onCancelImport?.()} />
            </View>
          ) : null}

          {/* 纯题包待选书：列表内直接点一本即绑定 */}
          {showBinding ? (
            <View style={styles.bindingCard}>
              <View style={styles.bindingHead}>
                <SerifText variant="name" numberOfLines={1} style={{ color: colors.ink }}>
                  {`《${pendingBinding.packTitle}》要绑到哪本书？`}
                </SerifText>
                <SansText variant="caption" style={{ color: colors.ink2 }}>
                  {`题包第 ${pendingBinding.packVersion} 版 · ${pendingBinding.fileName}`}
                </SansText>
              </View>
              {pendingBinding.candidates.map((candidate) => (
                <StateRow
                  key={candidate.bookId}
                  title={candidate.title}
                  meta={`${candidate.author} · ${candidate.summary}`}
                  leading={<GlyphTile icon={BookOpen} />}
                  onPress={() => onBindPendingPackTo?.(candidate.bookId)}
                />
              ))}
              <View style={styles.bindingActions}>
                <QuietCapsule
                  size="small"
                  label="暂不绑定"
                  onPress={() => onDismissPendingBinding?.()}
                />
              </View>
            </View>
          ) : null}

          {isCheckin ? (
            <View style={{ marginTop: 10 }}>
              <SansText variant="meta" style={{ color: colors.ink2 }}>
                记下今天读到的一句话，明日整理成书见。
              </SansText>
              <BottomSheetTextInput
                value={note}
                onChangeText={setNote}
                onFocus={handleInputFocus}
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
              {hasClubSession ? (
                <View
                  style={{
                    flexDirection: 'row',
                    flexWrap: 'wrap',
                    marginTop: 10,
                  }}
                >
                  <Chip
                    label="同步分享到书院动态"
                    selected={shareToClub}
                    onPress={() => {
                      setShareToClub((previous) => !previous);
                    }}
                  />
                </View>
              ) : null}
              <KeyCapsule
                label="保存打卡"
                onPress={handleSaveCheckin}
                style={{ marginTop: 12 }}
              />
            </View>
          ) : pasteOpen ? (
            <View style={{ marginTop: 10 }}>
              <SansText variant="meta" style={{ color: colors.ink2 }}>
                标题留空就用正文首句命名，作者默认记为「本地摘录」。
              </SansText>
              <BottomSheetTextInput
                value={pasteTitle}
                onChangeText={setPasteTitle}
                onFocus={handleInputFocus}
                placeholder="长文标题（可留空）"
                placeholderTextColor={colors.ink3}
                accessibilityLabel="长文标题输入框"
                style={[styles.pasteTitleField, { marginTop: 10 }]}
              />
              <BottomSheetTextInput
                value={pasteBody}
                onChangeText={setPasteBody}
                onFocus={handleInputFocus}
                placeholder="把正文贴在这里，空行会自动分段"
                placeholderTextColor={colors.ink3}
                multiline
                textAlignVertical="top"
                accessibilityLabel="长文正文输入框"
                style={[
                  styles.pasteField,
                  styles.pasteBody,
                  pasteCompact ? styles.pasteBodyCompact : null,
                ]}
              />
              <View
                style={[styles.pasteActions, pasteCompact ? styles.pasteActionsCompact : null]}
              >
                <KeyCapsule
                  label={pasteSubmitting ? '正在收入书房…' : '收入书房'}
                  disabled={pasteBodyEmpty || pasteSubmitting}
                  onPress={handleSubmitPaste}
                  style={pasteCompact ? { flex: 1 } : undefined}
                />
                <QuietCapsule
                  label="返回导入列表"
                  disabled={pasteSubmitting}
                  onPress={handleBackToImportList}
                  style={pasteCompact ? { flex: 1 } : undefined}
                />
              </View>
            </View>
          ) : (
            <View style={{ marginTop: 6 }}>
              {IMPORT_ITEMS.map((item, i) => {
                const IconGlyph = item.icon;
                return (
                  <StateRow
                    key={item.kind}
                    title={item.label}
                    meta={item.meta}
                    leading={<GlyphTile icon={IconGlyph} accessibilityLabel={item.label} />}
                    showDivider={i < IMPORT_ITEMS.length - 1}
                    onPress={() => handleImportPress(item)}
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
