/**
 * 多档位弹簧抽屉（Multi-Detent Spring Sheet，T-236 动效组件）。
 *
 * 基于 @gorhom/bottom-sheet v5 的三档位（45% / 62% / 88%）新建抽屉：
 * - 两种内容模式：「书见于行打卡」与「导入书目与长文」，Chip 切换；
 * - 导入模式主入口：EPUB / TXT / 粘贴长文；`.glint.json` 题包收进默认折叠的「高级导入」；
 * - 粘贴长文是抽屉内联表单（标题 + 多行正文），聚焦即抬到 88% 全幅档；
 * - 导入期间（含收起抽屉后）在抽屉内与书房顶部同步显示进度卡与「取消」；
 * - 纯题包需要选择绑定目标时，在抽屉内列出可绑定本地书；
 * - 45% / 62% / 88% 档位 Chip 收进默认折叠的「更多选项」；切换模式时若档位过低自动抬到 62%；
 * - 物理返回键在抽屉展开时拦截并收起；
 * - 键盘：keyboardBehavior="extend" + android_keyboardInputMode="adjustPan"，
 *   输入框获得焦点且档位低于全幅时主动抬到 88%，并用 Keyboard 事件记录
 *   键盘高度补足滚动内边距，保证输入框与主按钮始终可点；
 *   keyboardBlurBehavior="none"：收键盘不回弹到上一档（否则关闭后会自动重开）；
 * - 「收入书房」用同步单飞锁防重（连点 5 次只提交 1 次），失败给内联错误，
 *   标题 / 正文自动存草稿（`src/library/paste-draft`），再次打开时恢复；
 * - 打卡：空串只弹「先写一句再保存」不写库；提交用单飞锁防连点并显示「正在保存…」，
 *   等回调返回 `true` 才清空并关闭；失败 / 抛错保留原文与开关可重试；
 * - 打卡可见性开关「仅自己可见」与首页共用同一组件（默认关 = 分享给书友，
 *   未加入书院不显示，退出书院复位默认关）；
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
import { CheckinVisibilityToggle, useCheckinOnlyMe } from '../CheckinVisibilityToggle';
import { showPillToast } from './DynamicPillToast';
import { REDUCED_MOTION_DURATION_MS, useEffectiveReducedMotion } from './ReducedMotionContext';
import { ImportProgressCard } from '../ImportProgressCard';
import { createSingleFlight, type SingleFlight } from './single-flight';
import {
  createCheckinSubmitController,
  type CheckinSubmitController,
} from './checkin-submit';
import {
  PASTE_ERROR_COPY,
  resolveAutoGrowHeight,
  resolveKeyboardBottomPadding,
  type PasteSubmitOutcome,
} from './sheet-guards';
import type { CheckinShareChoice } from '../../library/checkin-visibility';
import {
  clearPasteDraft,
  PASTE_DRAFT_DEBOUNCE_MS,
  planPasteFormOpen,
  readPasteDraft,
  shouldFlushPasteDraftOnClose,
  writePasteDraft,
} from '../../library/paste-draft';
import { getMobileDatabase, initMobileLocalDatabase } from '../../db/init';
import type { SqliteDriver } from '../../db/driver';

/** 草稿读写用的驱动：优先单例，未就绪时等一次初始化；失败返回 null（草稿静默跳过）。 */
async function resolveDraftDriver(): Promise<SqliteDriver | null> {
  const existing = getMobileDatabase();
  if (existing !== null) {
    return existing;
  }
  try {
    const init = await initMobileLocalDatabase();
    return init.ok ? init.driver : null;
  } catch {
    return null;
  }
}

/**
 * 抽屉 ref 类型：从 BottomSheet 组件自身推导，避免依赖库的内部深路径类型
 * （`@gorhom/bottom-sheet` 的公共入口只导出 props 类型，不导出 methods）。
 */
type BottomSheetRef = ComponentRef<typeof BottomSheet>;

/** 抽屉句柄：open 默认吸附到 62%（index 1）。 */
export interface MultiDetentSpringSheetHandle {
  /** 打开并吸附到指定档位（0=45% / 1=62% / 2=88%）。 */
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
  /**
   * 保存打卡（已 trim；空串已在抽屉内拦截并提示「先写一句再保存」）。
   * `shareChoice` 与首页口径一致：已加入书院传 `{ sharedToClub: !onlyMe }`，
   * 未加入书院传 `undefined`。返回 `true` 表示写入成功（抽屉才清空并关闭）；
   * 返回 `false` 或抛错时保留原文、不关闭，用户可直接重试。
   */
  readonly onCheckinNote?: (
    note: string,
    shareChoice?: CheckinShareChoice,
  ) => Promise<boolean>;
  /** 本机是否已绑定书院：已加入书院才展示「仅自己可见」开关（与首页同一组件）。 */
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

/** 三个档位：速记 / 标准 / 全幅（360×800dp 下 45% = 360dp，露出输入框、消除底部大白板）。 */
const SNAP_POINTS = ['45%', '62%', '88%'] as const;

/** 全幅档位下标：键盘弹起时抬到这里最稳。 */
const DETENT_INDEX_FULL = 2;

/** 正文框自动长高的上下限：超过上限后内部滚动。 */
const PASTE_BODY_GROW = { min: 168, max: 260 } as const;
/** 键盘弹起（compact）时的上下限。 */
const PASTE_BODY_GROW_COMPACT = { min: 96, max: 136 } as const;

/** 档位快捷 Chip 文案（与 SNAP_POINTS 下标一一对应）。 */
const DETENT_CHIPS: readonly string[] = ['45% 速记', '62% 标准', '88% 全幅'];

/** 导入条目定义。 */
interface ImportItemDefinition {
  readonly kind: SheetImportKind;
  readonly label: string;
  readonly meta: string;
  readonly icon: LucideIcon;
}

/** 「导入书目与长文」固定条目（主列表：EPUB / TXT / 粘贴长文）。 */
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
    kind: 'article',
    label: '粘贴长文',
    meta: '直接贴进抽屉 · 长文自动分段成书',
    icon: ClipboardPaste,
  },
];

/** 收进「高级导入」的条目（默认折叠）：题包 (.glint.json)。 */
const ADVANCED_IMPORT_ITEMS: readonly ImportItemDefinition[] = [
  {
    kind: 'pack',
    label: '题包 (.glint.json)',
    meta: '完整书包升级 · 纯题包自动绑定本地书',
    icon: FileJson,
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
    marginTop: 10,
    textAlignVertical: 'top',
  },
  pasteRestoredHint: {
    marginTop: 4,
    color: colors.ink3,
  },
  pasteErrorText: {
    marginTop: 8,
    color: colors.warning,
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
  /** 档位快捷 Chip 收在「更多选项」里，默认折叠。 */
  const [detentOptionsOpen, setDetentOptionsOpen] = useState(false);
  /** 导入列表里的「高级导入」（题包 .glint.json）默认折叠。 */
  const [advancedImportOpen, setAdvancedImportOpen] = useState(false);
  const [note, setNote] = useState('');
  /** 打卡提交进行中：按钮显示「正在保存…」并禁用连点。 */
  const [checkinBusy, setCheckinBusy] = useState(false);
  /** 打卡可见性开关：与首页共用同一套语义 / 组件（默认关 = 分享给书友）。 */
  const { onlyMe, toggleOnlyMe, resetOnlyMe, showShareToggle } = useCheckinOnlyMe(hasClubSession);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteTitle, setPasteTitle] = useState('');
  const [pasteBody, setPasteBody] = useState('');
  const [pasteSubmitting, setPasteSubmitting] = useState(false);
  /** 粘贴长文提交失败的内联错误（null = 不显示）。 */
  const [pasteError, setPasteError] = useState<keyof typeof PASTE_ERROR_COPY | null>(null);
  /** 打开表单时恢复出非空草稿：显示一行小字提示。 */
  const [pasteRestored, setPasteRestored] = useState(false);
  /** 正文框内容高度：驱动 min/max 之间自动长高。 */
  const [pasteBodyHeight, setPasteBodyHeight] = useState(0);
  /**
   * 同步单飞锁：`pasteSubmitting` 只驱动按钮文案 / disabled，
   * 防重靠这把 ref 锁 —— 连点 5 次时 React 还没重渲染，state 仍是旧的 false。
   */
  const pasteFlightRef = useRef<SingleFlight | null>(null);
  if (pasteFlightRef.current === null) {
    pasteFlightRef.current = createSingleFlight();
  }
  /** 草稿防抖计时器。 */
  const pasteDraftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * 粘贴表单的会话状态（第二轮-草稿提示）：
   * - 抽屉常驻挂载，关掉再打开时旧 state 会残留，导致「内容在但没走草稿恢复、
   *   不显示已恢复提示」；关闭时统一 flush 草稿并清空，下次打开一律从草稿恢复。
   */
  const pasteTitleRef = useRef('');
  const pasteBodyRef = useRef('');
  /** 本次会话是否真的打开 / 编辑过粘贴表单（只在这时关闭才写草稿，避免误清旧草稿）。 */
  const pasteTouchedRef = useRef(false);
  /** 表单打开代次：关闭 / 提交 / 重开时递增，迟到的草稿读取结果直接丢弃。 */
  const pasteFormGenRef = useRef(0);
  /** 串行化草稿写入 / 清除，保证「关闭 → 立刻重开」读到的永远是最后一次写入。 */
  const draftWriteChainRef = useRef<Promise<void>>(Promise.resolve());
  /** 当前是否停留在粘贴长文表单（关闭时据此决定下次打开仍回到表单并走草稿恢复）。 */
  const pasteOpenRef = useRef(false);
  /** 关闭时正停在粘贴长文表单：下次 `open()` 自动重新进入表单（从草稿恢复 + 显示已恢复提示）。 */
  const pasteReopenPendingRef = useRef(false);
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

  const applyPasteFields = useCallback((title: string, body: string) => {
    pasteTitleRef.current = title;
    pasteBodyRef.current = body;
    setPasteTitle(title);
    setPasteBody(body);
  }, []);

  const setPasteOpenState = useCallback((next: boolean) => {
    pasteOpenRef.current = next;
    setPasteOpen(next);
  }, []);

  const cancelPasteDraftTimer = useCallback(() => {
    if (pasteDraftTimerRef.current !== null) {
      clearTimeout(pasteDraftTimerRef.current);
      pasteDraftTimerRef.current = null;
    }
  }, []);

  /** 串行写草稿：等上一次写 / 清完成后再执行，保证「关闭后立刻重开」读到最新内容。 */
  const enqueuePasteDraftWrite = useCallback(
    (title: string, body: string): Promise<void> => {
      const next = draftWriteChainRef.current
        .catch(() => undefined)
        .then(() => resolveDraftDriver())
        .then((driver) => writePasteDraft({ title, body }, driver));
      draftWriteChainRef.current = next.catch(() => undefined);
      return draftWriteChainRef.current;
    },
    [],
  );

  /** 串行清草稿：排在旧的草稿写入之后，避免迟到的写又把已保存成功的草稿写回来。 */
  const enqueuePasteDraftClear = useCallback((): Promise<void> => {
    const next = draftWriteChainRef.current
      .catch(() => undefined)
      .then(() => resolveDraftDriver())
      .then((driver) => clearPasteDraft(driver));
    draftWriteChainRef.current = next.catch(() => undefined);
    return draftWriteChainRef.current;
  }, []);

  /** 把当前输入立刻落草稿（取消防抖计时器），不等 450ms 防抖。 */
  const flushPasteDraftNow = useCallback((): Promise<void> => {
    cancelPasteDraftTimer();
    return enqueuePasteDraftWrite(pasteTitleRef.current, pasteBodyRef.current);
  }, [cancelPasteDraftTimer, enqueuePasteDraftWrite]);

  /**
   * 抽屉关闭后复位粘贴表单（常驻组件不能把上一次内容带进下一次打开）：
   * - 本次会话动过表单：先把内容刷进草稿，再清空内存字段（下次从草稿恢复并提示「已恢复」）；
   * - 没动过表单：不碰数据库里的旧草稿，避免开关打卡抽屉误清草稿；
   * - 关闭前正停在粘贴表单：记下 `pasteReopenPending`，下次打开仍直接进表单并走一次草稿恢复。
   */
  const resetPasteFormAfterClose = useCallback(() => {
    if (shouldFlushPasteDraftOnClose({ formTouched: pasteTouchedRef.current })) {
      void flushPasteDraftNow();
    } else {
      cancelPasteDraftTimer();
    }
    pasteReopenPendingRef.current = pasteOpenRef.current;
    pasteFormGenRef.current += 1;
    pasteTouchedRef.current = false;
    applyPasteFields('', '');
    setPasteRestored(false);
    setPasteError(null);
    setPasteBodyHeight(0);
  }, [applyPasteFields, cancelPasteDraftTimer, flushPasteDraftNow]);

  const handleChange = useCallback(
    (index: number) => {
      setSheetIndex(index);
      onSheetIndexChange?.(index);
      if (index < 0) {
        resetPasteFormAfterClose();
      }
    },
    [onSheetIndexChange, resetPasteFormAfterClose],
  );

  const close = useCallback(() => {
    // 先收键盘再关抽屉：否则「键盘收起」事件会在关闭动画期间触发库的
    // keyboardBlurBehavior="restore" 分支，把抽屉重新顶回上一个档位（高频-3）。
    Keyboard.dismiss();
    // 关闭前立刻落草稿（不等 450ms 防抖）：关掉马上重开也能从草稿恢复并显示提示。
    if (shouldFlushPasteDraftOnClose({ formTouched: pasteTouchedRef.current })) {
      void flushPasteDraftNow();
    }
    sheetRef.current?.close();
  }, [flushPasteDraftNow]);

  /**
   * 进入粘贴长文表单：恢复上次没保存的草稿（读失败静默，绝不阻塞）。
   * 先等队列里未完成的草稿写入，再读；读到什么显示什么，不再沿用内存残留。
   */
  const enterPasteForm = useCallback(() => {
    const generation = pasteFormGenRef.current + 1;
    pasteFormGenRef.current = generation;
    pasteReopenPendingRef.current = false;
    pasteTouchedRef.current = true;
    setPasteOpenState(true);
    setPasteError(null);
    setPasteRestored(false);
    void draftWriteChainRef.current
      .catch(() => undefined)
      .then(() => resolveDraftDriver())
      .then((driver) => readPasteDraft(driver))
      .then((draft) => {
        if (generation !== pasteFormGenRef.current) {
          return;
        }
        const plan = planPasteFormOpen(draft);
        applyPasteFields(plan.title, plan.body);
        setPasteRestored(plan.restored);
      })
      .catch(() => {
        // 读失败：保持空白表单，不把上一次内存残留当成草稿内容。
      });
  }, [applyPasteFields, setPasteOpenState]);

  const open = useCallback(
    (index: number = 1) => {
      if (pasteReopenPendingRef.current) {
        // 上次关抽屉时正停在粘贴长文表单：同一次使用中再打开也走草稿恢复，显示「已恢复」提示。
        enterPasteForm();
      }
      sheetRef.current?.snapToIndex(index);
    },
    [enterPasteForm],
  );

  /** 直接进入导入模式并吸附到指定档位（纯题包待选书 / 详情页入口复用）。 */
  const openImport = useCallback(
    (index: number = 1) => {
      setMode('import');
      pasteReopenPendingRef.current = false;
      pasteFormGenRef.current += 1;
      setPasteOpenState(false);
      sheetRef.current?.snapToIndex(index);
    },
    [setPasteOpenState],
  );

  const openPaste = useCallback(() => {
    setMode('import');
    enterPasteForm();
    sheetRef.current?.snapToIndex(DETENT_INDEX_FULL);
  }, [enterPasteForm]);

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
        close();
        return true;
      }
      return false;
    });
    return () => subscription.remove();
  }, [close, sheetIndex]);

  /** 切换内容模式：当前档位低于 62% 时抬到 index 1。 */
  const switchMode = useCallback(
    (next: SheetComposeMode) => {
      setMode(next);
      if (next === 'checkin') {
        // 离开粘贴表单前先把已输入的内容落草稿，下次点「粘贴长文」仍能恢复并提示。
        if (shouldFlushPasteDraftOnClose({ formTouched: pasteTouchedRef.current })) {
          void flushPasteDraftNow();
        }
        pasteReopenPendingRef.current = false;
        pasteFormGenRef.current += 1;
        setPasteOpenState(false);
      }
      if (sheetIndex >= 0 && sheetIndex < 1) {
        sheetRef.current?.snapToIndex(1);
      }
    },
    [flushPasteDraftNow, setPasteOpenState, sheetIndex],
  );

  /** 输入框聚焦：键盘弹起前先把抽屉抬到 88% 全幅档。 */
  const handleInputFocus = useCallback(() => {
    if (sheetIndex < DETENT_INDEX_FULL) {
      sheetRef.current?.snapToIndex(DETENT_INDEX_FULL);
    }
  }, [sheetIndex]);

  /**
   * 打卡提交控制器依赖的最新值（组件常驻挂载，控制器只建一次，
   * 通过 ref 读取当前输入 / 开关 / 回调，避免闭包过期）。
   */
  const checkinNoteRef = useRef(note);
  checkinNoteRef.current = note;
  const checkinClubRef = useRef(hasClubSession);
  checkinClubRef.current = hasClubSession;
  const checkinOnlyMeRef = useRef(onlyMe);
  checkinOnlyMeRef.current = onlyMe;
  const onCheckinNoteRef = useRef(onCheckinNote);
  onCheckinNoteRef.current = onCheckinNote;
  const closeRef = useRef(close);
  closeRef.current = close;
  const checkinSubmitRef = useRef<CheckinSubmitController | null>(null);
  if (checkinSubmitRef.current === null) {
    checkinSubmitRef.current = createCheckinSubmitController({
      getDraft: () => checkinNoteRef.current,
      getJoinedClub: () => checkinClubRef.current,
      getOnlyMe: () => checkinOnlyMeRef.current,
      submit: async (noteText, shareChoice) => {
        const saved = await onCheckinNoteRef.current?.(noteText, shareChoice);
        return saved === true;
      },
      onToast: (toast) => {
        showPillToast(toast);
      },
      onBusyChange: (busy) => {
        setCheckinBusy(busy);
      },
      onSuccess: () => {
        setNote('');
        resetOnlyMe();
        closeRef.current();
      },
    });
  }

  /**
   * 保存打卡（T-M5-UX3 / UX-10 + UX-01）：
   * - 空串（含纯空白）只弹「先写一句再保存」，不写库、不清空、不关闭抽屉；
   * - 同步单飞锁防连点：提交中按钮显示「正在保存…」并禁用；
   * - 等待回调返回 `true` 才清空并关闭；`false` / 抛错保留原文与开关，可重试。
   * 关闭前先收键盘，避免键盘收起事件在关闭动画期间把抽屉恢复到上一档（高频-3）。
   */
  const handleSaveCheckin = useCallback(() => {
    void checkinSubmitRef.current?.submit();
  }, []);

  /** 导入条目点击：进入粘贴表单或回调 UI 层选文件（抽屉保持打开以便看进度）。 */
  const handleImportPress = useCallback(
    (item: ImportItemDefinition) => {
      if (item.kind === 'article') {
        enterPasteForm();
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
    [enterPasteForm, onImportItemPress, sheetIndex],
  );

  /**
   * 粘贴长文提交：同步单飞锁防重，成功才清空并回到列表；失败给出内联错误并保留内容。
   * 第一次点击立即占锁 → 按钮变「正在保存…」且 disabled；后续点击直接返回。
   */
  const handleSubmitPaste = useCallback(() => {
    const flight = pasteFlightRef.current;
    if (flight === null || flight.isBusy()) {
      return;
    }
    setPasteError(null);
    setPasteSubmitting(true);
    void flight
      .run(async () => {
        let outcome: PasteSubmitOutcome = 'rejected';
        try {
          const ok = await onPasteArticle?.({ title: pasteTitle, content: pasteBody });
          outcome = ok === true ? 'success' : 'rejected';
        } catch {
          outcome = 'error';
        }
        if (outcome === 'success') {
          cancelPasteDraftTimer();
          pasteFormGenRef.current += 1;
          pasteReopenPendingRef.current = false;
          pasteTouchedRef.current = false;
          applyPasteFields('', '');
          setPasteRestored(false);
          setPasteOpenState(false);
          setPasteBodyHeight(0);
          // 已入库：等队列里旧的草稿写入落定后再清，避免迟到的写把草稿又写回来。
          void enqueuePasteDraftClear();
        } else {
          // 调用方返回 false → rejected；抛异常 → error。标题与正文原样保留供重试。
          setPasteError(outcome);
        }
      })
      .finally(() => {
        setPasteSubmitting(false);
      });
  }, [
    applyPasteFields,
    cancelPasteDraftTimer,
    enqueuePasteDraftClear,
    onPasteArticle,
    pasteBody,
    pasteTitle,
    setPasteOpenState,
  ]);

  /** 标题 / 正文变化：约 450ms 防抖写草稿，写失败静默，绝不阻塞输入。 */
  const schedulePasteDraft = useCallback(
    (title: string, body: string) => {
      cancelPasteDraftTimer();
      pasteDraftTimerRef.current = setTimeout(() => {
        pasteDraftTimerRef.current = null;
        void enqueuePasteDraftWrite(title, body);
      }, PASTE_DRAFT_DEBOUNCE_MS);
    },
    [cancelPasteDraftTimer, enqueuePasteDraftWrite],
  );

  const handlePasteTitleChange = useCallback(
    (text: string) => {
      pasteTitleRef.current = text;
      pasteTouchedRef.current = true;
      setPasteTitle(text);
      setPasteRestored(false);
      schedulePasteDraft(text, pasteBodyRef.current);
    },
    [schedulePasteDraft],
  );

  const handlePasteBodyChange = useCallback(
    (text: string) => {
      pasteBodyRef.current = text;
      pasteTouchedRef.current = true;
      setPasteBody(text);
      setPasteRestored(false);
      schedulePasteDraft(pasteTitleRef.current, text);
    },
    [schedulePasteDraft],
  );

  // 卸载时清掉草稿计时器。
  useEffect(
    () => () => {
      cancelPasteDraftTimer();
    },
    [cancelPasteDraftTimer],
  );

  const handleBackToImportList = useCallback(() => {
    // 返回导入列表不清内存内容，但立刻落库：下次点粘贴长文能从草稿恢复并提示「已恢复」。
    if (shouldFlushPasteDraftOnClose({ formTouched: pasteTouchedRef.current })) {
      void flushPasteDraftNow();
    }
    pasteReopenPendingRef.current = false;
    pasteFormGenRef.current += 1;
    setPasteOpenState(false);
  }, [flushPasteDraftNow, setPasteOpenState]);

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
  const checkinEmpty = note.trim().length === 0;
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
        // 'restore' 会在键盘收起时把抽屉恢复到上一个档位；程序化 close 后
        // 键盘才收起的场景下，这等于把已关闭的抽屉又弹回来（高频-3 的根因）。
        keyboardBlurBehavior="none"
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
            // 粘贴长文的 compact 态只补足键盘高度，避免 360dp 宽屏上按钮被顶出屏幕。
            paddingBottom: resolveKeyboardBottomPadding({
              keyboardHeight,
              bottomInset: insets.bottom,
              base: pasteCompact ? 12 : 24,
              ...(pasteCompact ? { extra: -8 } : {}),
            }),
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

          {/* 功能切换行（档位快捷 Chip 收进「更多选项」，默认折叠） */}
          <View style={{ flexDirection: 'row', columnGap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            <Chip
              label="读书打卡"
              selected={isCheckin}
              onPress={() => switchMode('checkin')}
            />
            <Chip
              label="导入书目与长文"
              selected={!isCheckin}
              onPress={() => switchMode('import')}
            />
            <Chip
              label="更多选项"
              selected={detentOptionsOpen}
              onPress={() => {
                setDetentOptionsOpen((previous) => !previous);
              }}
            />
          </View>

          {/* 更多选项展开后才显示 45% / 62% / 88% 档位；粘贴长文 + 键盘弹起时折叠 */}
          {detentOptionsOpen && !pasteCompact ? (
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
                记下今天读到的一句话，明天再来回看。
              </SansText>
              <BottomSheetTextInput
                value={note}
                onChangeText={setNote}
                onFocus={handleInputFocus}
                editable={!checkinBusy}
                placeholder="写下今天的读书打卡"
                placeholderTextColor={colors.ink3}
                returnKeyType="done"
                accessibilityLabel="读书打卡输入框"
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
              {showShareToggle ? (
                <View style={{ marginTop: 4 }}>
                  <CheckinVisibilityToggle
                    onlyMe={onlyMe}
                    onToggle={toggleOnlyMe}
                    disabled={checkinBusy}
                  />
                </View>
              ) : null}
              <KeyCapsule
                label={checkinBusy ? '正在保存…' : '保存打卡'}
                disabled={checkinBusy}
                accessibilityLabel={checkinEmpty ? '先写一句再保存' : '保存打卡'}
                onPress={handleSaveCheckin}
                style={{ marginTop: 12 }}
              />
            </View>
          ) : pasteOpen ? (
            <View style={{ marginTop: 10 }}>
              <SansText variant="meta" style={{ color: colors.ink2 }}>
                标题留空就用正文首句命名，作者默认记为「本地摘录」。
              </SansText>
              {pasteRestored ? (
                <SansText variant="caption" style={styles.pasteRestoredHint}>
                  已恢复上次没保存的内容
                </SansText>
              ) : null}
              <BottomSheetTextInput
                value={pasteTitle}
                onChangeText={handlePasteTitleChange}
                onFocus={handleInputFocus}
                placeholder="长文标题（可留空）"
                placeholderTextColor={colors.ink3}
                accessibilityLabel="长文标题输入框"
                style={[styles.pasteTitleField, { marginTop: 10 }]}
              />
              <BottomSheetTextInput
                value={pasteBody}
                onChangeText={handlePasteBodyChange}
                onFocus={handleInputFocus}
                placeholder="把正文贴在这里，空行会自动分段"
                placeholderTextColor={colors.ink3}
                multiline
                textAlignVertical="top"
                accessibilityLabel="长文正文输入框"
                onContentSizeChange={(event) => {
                  setPasteBodyHeight(event.nativeEvent.contentSize.height);
                }}
                style={[
                  styles.pasteField,
                  styles.pasteBody,
                  {
                    // 跟随内容自动长高，超过上限后内部滚动。
                    height: resolveAutoGrowHeight(
                      pasteBodyHeight,
                      pasteCompact ? PASTE_BODY_GROW_COMPACT : PASTE_BODY_GROW,
                    ),
                  },
                ]}
              />
              {pasteError === null ? null : (
                <SansText
                  variant="caption"
                  accessibilityLiveRegion="polite"
                  style={styles.pasteErrorText}
                >
                  {PASTE_ERROR_COPY[pasteError]}
                </SansText>
              )}
              <View
                style={[styles.pasteActions, pasteCompact ? styles.pasteActionsCompact : null]}
              >
                <KeyCapsule
                  label={pasteSubmitting ? '正在保存…' : '收入书房'}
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
              <StateRow
                title="高级导入"
                meta="完整书包升级、绑定本地书等进阶功能"
                leading={<GlyphTile icon={FileJson} accessibilityLabel="高级导入" />}
                showDivider={advancedImportOpen}
                onPress={() => {
                  setAdvancedImportOpen((previous) => !previous);
                }}
                trailing={
                  <SansText variant="caption" style={{ color: colors.ink3 }}>
                    {advancedImportOpen ? '收起' : '展开'}
                  </SansText>
                }
              />
              {advancedImportOpen
                ? ADVANCED_IMPORT_ITEMS.map((item, i) => {
                    const IconGlyph = item.icon;
                    return (
                      <StateRow
                        key={item.kind}
                        title={item.label}
                        meta={item.meta}
                        leading={<GlyphTile icon={IconGlyph} accessibilityLabel={item.label} />}
                        showDivider={i < ADVANCED_IMPORT_ITEMS.length - 1}
                        onPress={() => handleImportPress(item)}
                      />
                    );
                  })
                : null}
            </View>
          )}
        </BottomSheetScrollView>
      </BottomSheet>
    </View>
  );
});

MultiDetentSpringSheet.displayName = 'MultiDetentSpringSheet';
