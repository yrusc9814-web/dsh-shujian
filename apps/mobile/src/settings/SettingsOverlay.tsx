/**
 * 设置页覆盖层（VAN-247 / T-M4-B4）：AI 伴读与简评 / 每日学习提醒 / 书院与同步。
 *
 * 结构：`SheetLedScreen`（白纸 + 顶栏返回圆键）+ 单个 `ScrollView`；
 * 键盘弹起时按 `keyboardDidShow` 的 `endCoordinates.height` 抬高内容底部内边距
 * （键盘高度 + 安全区底部 + 16），并以当前表单最下方提交按钮为锚点精确滚动：
 * 按钮底边停在键盘顶上方 16dp、聚焦输入框不被顶出视口；收起后回到 `insets.bottom + 24`。
 *
 * 第三节为书院连接与会话中心：未绑定时提供 服务地址 + 三种加入方式
 * （邀请码 / 换机码 / 建院密钥），已绑定时提供 立即同步 / 换机码 / 退出会话。
 *
 * 红线：
 * - API Key / 建院密钥输入框初始值恒为空串，绝不预填明文；密钥只进安全存储；
 * - 衬线只用于时间数字与行标题，绝不给 `<SerifText>` 传 fontWeight / fontFamily / fontStyle；
 * - 零阴影、零渐变、零模糊；不嵌套 `Pressable`；
 * - 换机码只存组件瞬态 state，绝不落库、绝不写日志；
 * - 任何数据库 / 网络 / 通知异常都收敛为温和文案与胶囊提示，绝不让设置页崩溃。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Switch, TextInput, View } from 'react-native';
import type { LayoutChangeEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowLeft, ChevronDown, ChevronRight } from 'lucide-react-native';

import type { AiProvider } from '@glint/core';

import {
  Chip,
  CheckRing,
  Hairline,
  KeyCapsule,
  Portrait,
  QuietCapsule,
  RoundKey,
  SectionHead,
  SheetBar,
  SheetLedScreen,
  StateRow,
  WashWell,
  showPillToast,
} from '../components';
import { useKeyboardAvoidScroll } from '../components/use-keyboard-avoid-scroll';
import { useEffectiveReducedMotion } from '../components/motion';
import { colors, layout, radii, SansText, SerifText, spacing } from '../theme';
import { DEFAULT_AI_PROVIDER, expoSecureSecretStore, readPublicAiSettings, saveAiSettings } from '../ai';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import { readLocalSyncStatus } from '../db/today-store';
import type { LocalSyncStatus } from '../db/today-store';
import {
  CLUB_LOGOUT_ALL_OPTION_LABEL,
  CLUB_LOGOUT_BUTTON_LABEL,
  CLUB_LOGOUT_CANCEL_LABEL,
  CLUB_LOGOUT_CONFIRM_ACTION_LABEL,
  CLUB_LOGOUT_CONFIRM_TITLE,
  CLUB_LOGOUT_IMPACT_COPY,
  POSTER_HUE_CHOICES,
  degreesToPosterHue,
  describeClubApiError,
  describeJoinError,
  formatClubCode,
  formatTransferCodeHint,
  isClubCodeComplete,
  normalizeAvatarHueDegrees,
  normalizeClubCode,
  posterHueToDegrees,
} from '../club';
import { registerSettingsDialogBackIntercept } from '../navigation/back-priority';
import {
  bootstrapNewClub,
  generateMyTransferCode,
  joinClubWithInvite,
  logoutAllMyDevices,
  logoutCurrentDevice,
  readClubServerUrl,
  readClubSyncStatus,
  recoverClubWithTransferCode,
  refreshClubSelfRole,
  syncClubNow,
} from '../sync';
import type { ClubMemberProfile, ClubSyncStatus } from '../sync';
import type { ClubErrorLike } from '../club';
import { createExpoNotificationScheduler } from './expo-notification-port';
import {
  disableDailyReminder,
  enableDailyReminder,
  openReminderSystemSettings,
  readDailyReminderConfig,
} from './reminder-service';
import {
  REMINDER_TIME_PRESETS,
  JOIN_NAME_MAX_CODE_POINTS,
  buildAiProviderChips,
  buildSettingsSyncRows,
  clampNameToCodePointLimit,
  countNameCodePoints,
  describeClubRoleLabel,
  describeClubSectionSummary,
  describeClubSyncStatusLine,
  describeAiSectionSummary,
  describeReminderSectionSummary,
  describeUnboundClubSyncLine,
  formatReminderTime,
  isReminderPresetSelected,
  maskStoredApiKey,
  normalizeJoinCodeInput,
  permissionGuidanceCopy,
  placeholderBaseUrl,
  placeholderModel,
  resolveFormBottomPadding,
  resolveInitialExpandedSection,
  resolveInitialSectionScrollY,
  shiftReminderTime,
  summarizeSyncStatus,
  validateJoinForm,
} from './view-model';
import type { JoinFormErrors, SettingsAccordionSection, SettingsInitialSection } from './view-model';

/** 覆盖层 props（宿主据此接线，字段名不可更动）。 */
export interface SettingsOverlayProps {
  readonly onClose: () => void;
  /** 保存配置 / 清除密钥成功后回调当前 hasApiKey。 */
  readonly onAiSettingsChanged?: (hasApiKey: boolean) => void;
  /** 新增：点击「书院管理」入口（院长专属）时通知宿主打开 ClubAdminOverlay。 */
  readonly onOpenClubAdmin?: () => void;
  /** 新增：书院绑定 / 登出 / 同步成功后回调宿主刷新今日页、书房、训练场。 */
  readonly onClubStateChanged?: () => void;
  /** 新增：宿主自增该数字时重新读取书院状态（例如院长转让后管理页关闭）。 */
  readonly clubAdminVersion?: number;
  /** 新增（T-M5-UX3 round1）：打开时直达的区块；`'club'` 滚动到「书院与同步」。 */
  readonly initialSection?: SettingsInitialSection | null;
}

/** 取得本机驱动：已有单例直接用，否则触发一次初始化并等待结果。 */
async function resolveDriver(): Promise<SqliteDriver | null> {
  const existing = getMobileDatabase();
  if (existing !== null) {
    return existing;
  }
  const init = await initMobileLocalDatabase();
  return init.ok ? init.driver : null;
}

/** 单行输入框（标签 + 输入 + 自绘占位 + 错误 + 说明），设置页各字段共用同一视觉口径。 */
function SettingsField({
  label,
  hint,
  value,
  onChangeText,
  placeholder,
  accessibilityLabel,
  secureTextEntry = false,
  autoCapitalize,
  editable,
  error = null,
  onFocus,
  onBlur,
  maxLength,
}: {
  readonly label: string;
  readonly hint: string;
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly placeholder: string;
  readonly accessibilityLabel: string;
  readonly secureTextEntry?: boolean;
  readonly autoCapitalize?: 'none' | 'characters';
  readonly editable: boolean;
  /** 该字段的校验 / 提交错误：红字显示在输入框正下方，直到用户改动该框。 */
  readonly error?: string | null;
  /** 输入框聚焦 / 失焦：传入该输入框自己的 ref，供键盘避让测量顶边。 */
  readonly onFocus?: (input: RefObject<TextInput | null>) => void;
  readonly onBlur?: (input: RefObject<TextInput | null>) => void;
  /** 透传 TextInput.maxLength（昵称按 UTF-16 上限放宽，钳制在 onChangeText 内做）。 */
  readonly maxLength?: number;
}): ReactElement {
  const inputRef = useRef<TextInput | null>(null);
  const showPlaceholder = value.length === 0 && placeholder.length > 0;
  return (
    <View style={styles.field}>
      <SansText variant="meta" style={styles.fieldLabel}>
        {label}
      </SansText>
      <View style={styles.inputShell}>
        <TextInput
          ref={inputRef}
          value={value}
          onChangeText={onChangeText}
          autoCapitalize={autoCapitalize ?? 'none'}
          autoCorrect={false}
          multiline={false}
          numberOfLines={1}
          secureTextEntry={secureTextEntry}
          editable={editable}
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={error ?? undefined}
          onFocus={onFocus === undefined ? undefined : () => onFocus(inputRef)}
          onBlur={onBlur === undefined ? undefined : () => onBlur(inputRef)}
          {...(maxLength !== undefined ? { maxLength } : {})}
          maxFontSizeMultiplier={1}
          style={styles.input}
        />
        {/* 自绘单行占位层：安卓原生 EditText.hint 在长 URL 下可能溢出重绘第二行
            露出底边残影小点；改由 RN Text 严格单行 + 尾部省略，杜绝折行。 */}
        {showPlaceholder ? (
          <View pointerEvents="none" style={styles.inputPlaceholderWrap}>
            <SansText
              numberOfLines={1}
              ellipsizeMode="tail"
              maxFontSizeMultiplier={1}
              style={styles.inputPlaceholder}
            >
              {placeholder}
            </SansText>
          </View>
        ) : null}
      </View>
      {error !== null && error.length > 0 ? (
        <SansText variant="caption" accessibilityLiveRegion="polite" style={styles.fieldError}>
          {error}
        </SansText>
      ) : null}
      <SansText variant="caption" style={styles.fieldHint}>
        {hint}
      </SansText>
    </View>
  );
}

/** 未绑定态的三种加入方式。 */
type ClubJoinMode = 'invite' | 'transfer' | 'bootstrap';

/**
 * 手风琴展开体的淡入容器（VAN-326）。
 *
 * 挂载时从 opacity 0 淡入到 1；`reducedMotion` 时跳过过渡直接落终态，
 * 尊重系统「减弱动态效果」。零缩放、零位移、零阴影。
 */
function AccordionReveal({
  reducedMotion,
  children,
}: {
  readonly reducedMotion: boolean;
  readonly children: ReactNode;
}): ReactElement {
  const fade = useRef(new Animated.Value(reducedMotion ? 1 : 0)).current;
  useEffect(() => {
    if (reducedMotion) {
      fade.setValue(1);
      return undefined;
    }
    fade.setValue(0);
    const animation = Animated.timing(fade, {
      toValue: 1,
      duration: 150,
      useNativeDriver: true,
    });
    animation.start();
    return () => {
      animation.stop();
    };
  }, [fade, reducedMotion]);
  return <Animated.View style={{ opacity: fade }}>{children}</Animated.View>;
}

/** 我的换机码瞬态展示（组件卸载即销毁，绝不持久化）。 */
interface MyTransferCodeView {
  readonly code: string;
  readonly expiresAtMs: number;
}

export function SettingsOverlay({
  onClose,
  onAiSettingsChanged,
  onOpenClubAdmin,
  onClubStateChanged,
  clubAdminVersion,
  initialSection = null,
}: SettingsOverlayProps): ReactElement {
  const insets = useSafeAreaInsets();
  const port = useMemo(() => createExpoNotificationScheduler(), []);

  const [driver, setDriver] = useState<SqliteDriver | null>(null);
  const [driverReady, setDriverReady] = useState(false);
  /**
   * 首屏 AI 配置是否已读完（M3.5-D / C-M06）。
   *
   * 读完前禁止「保存配置」提前提交：否则未回填的 provider / baseUrl / model 草稿
   * 会被当成用户刚编辑的空白值覆盖真实配置。
   */
  const [aiHydrated, setAiHydrated] = useState(false);

  const [hasApiKey, setHasApiKey] = useState(false);
  const [provider, setProvider] = useState<AiProvider>(DEFAULT_AI_PROVIDER);
  const [baseUrlDraft, setBaseUrlDraft] = useState('');
  const [modelDraft, setModelDraft] = useState('');
  /** 密钥输入恒从空串开始，绝不预填既有明文。 */
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [savingAi, setSavingAi] = useState(false);
  const [clearingKey, setClearingKey] = useState(false);
  /** U-2：「高级选项（自定义地址与模型）」折叠状态；有自定义配置回填时自动展开。 */
  const [aiAdvancedOpen, setAiAdvancedOpen] = useState(false);

  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [reminderHour, setReminderHour] = useState(20);
  const [reminderMinute, setReminderMinute] = useState(30);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [reminderBusy, setReminderBusy] = useState(false);

  const [syncStatus, setSyncStatus] = useState<LocalSyncStatus | null>(null);
  const mountedRef = useRef(true);
  /**
   * N-06c / R-N01：首屏异步回填的「脏输入」保护（逐字段）。
   *
   * 数据库 / 安全存储读得慢时，用户可能已经改了某一个字段；此时只跳过用户
   * 确实动过的那个字段，其余未动过的字段仍要正常回填真实配置 —— 不再用
   * 一个全局布尔把整组字段一刀切地放弃回填。
   */
  const editedFieldsRef = useRef({
    provider: false,
    baseUrl: false,
    model: false,
  });
  /** U-2：用户点过「高级选项」折叠开关后，首屏回填不再自动改变展开状态。 */
  const aiAdvancedTouchedRef = useRef(false);
  /** 同上：用户动过提醒开关 / 时间控件后，回填不再覆盖时间草稿。 */
  const reminderEditedRef = useRef(false);
  /** 提醒开关的最新镜像：AppState 复查权限回调需要读实时值（不随订阅重建）。 */
  const reminderEnabledRef = useRef(false);
  /** 用户动过服务地址输入后，书院状态回填不再覆盖该草稿。 */
  const serverUrlEditedRef = useRef(false);

  /** 用户对某个 AI 字段的编辑：只标记该字段为脏输入（其余字段仍可回填）。 */
  const markAiFieldEdited = useCallback((field: 'provider' | 'baseUrl' | 'model') => {
    editedFieldsRef.current[field] = true;
  }, []);
  /** 用户对提醒控件的任意操作：标记脏输入。 */
  const markReminderEdited = useCallback(() => {
    reminderEditedRef.current = true;
  }, []);
  /** 用户动过服务地址输入。 */
  const markServerUrlEdited = useCallback(() => {
    serverUrlEditedRef.current = true;
  }, []);
  /**
   * 同时写状态与镜像的提醒开关更新。
   *
   * AppState 复查权限的回调不随渲染重建，必须通过 ref 读到最新开关值，
   * 因此所有 `setReminderEnabled` 调用点统一走这里，绝不漏同步镜像。
   */
  const updateReminderEnabled = useCallback((enabled: boolean) => {
    reminderEnabledRef.current = enabled;
    setReminderEnabled(enabled);
  }, []);

  // 键盘高度与精确避让：以当前表单最下方提交按钮为锚点测量底边，精确定位滚动偏移；
  // 聚焦输入框的顶边作为滚动上限，避免把输入框顶出视口；键盘弹起后的系统聚焦滚动
  // 由 hook 内的延迟重测覆盖。
  const {
    keyboardHeight,
    scrollRef,
    targetRef: joinSubmitTargetRef,
    onInputFocus: scrollFieldIntoView,
    onInputBlur: handleFieldBlur,
    onScroll: handleScroll,
    onLayout: handleScrollLayout,
    onContentSizeChange: handleScrollContentSizeChange,
  } = useKeyboardAvoidScroll({ bottomInset: insets.bottom });

  /**
   * UX-07：「去设置页加入书院」直达「书院与同步」。
   *
   * 记录书院区块相对 ScrollView 内容顶部的 y；等待驱动与 AI 配置首屏回填完成
   * 后再按最终 y 滚动，避免上方表单晚出现把书院区顶下去后仍停在旧位置。
   * 每次 y 变化都重新校正一次，同一 y 不重复滚动；其他入口 `initialSection`
   * 为空，停在顶部不动。
   */
  const [clubSectionY, setClubSectionY] = useState<number | null>(null);
  const lastInitialScrollYRef = useRef<number | null>(null);
  const handleClubSectionLayout = useCallback((event: LayoutChangeEvent) => {
    const nextY = event.nativeEvent.layout.y;
    if (typeof nextY === 'number' && Number.isFinite(nextY)) {
      setClubSectionY(nextY);
    }
  }, []);

  /**
   * VAN-326 手风琴：三行默认收起、任一时刻最多展开一个。
   * 外部带 `initialSection === 'club'` 打开时自动展开书院区。
   */
  const [expandedSection, setExpandedSection] = useState<SettingsAccordionSection | null>(() =>
    resolveInitialExpandedSection(initialSection),
  );
  const toggleSection = useCallback((section: SettingsAccordionSection) => {
    setExpandedSection((previous) => (previous === section ? null : section));
  }, []);
  useEffect(() => {
    const initial = resolveInitialExpandedSection(initialSection);
    if (initial !== null) {
      setExpandedSection(initial);
    }
  }, [initialSection]);
  /** 展开体淡入过渡时长；减弱动态时直接落终态（不播过渡）。 */
  const reduceMotion = useEffectiveReducedMotion();

  useEffect(() => {
    if (!driverReady || !aiHydrated) {
      return undefined;
    }
    const targetY = resolveInitialSectionScrollY(initialSection, clubSectionY);
    if (targetY === null || lastInitialScrollYRef.current === targetY) {
      return undefined;
    }
    const timer = setTimeout(() => {
      if (!mountedRef.current) {
        return;
      }
      lastInitialScrollYRef.current = targetY;
      scrollRef.current?.scrollTo({ y: targetY, animated: false });
    }, 80);
    return () => {
      clearTimeout(timer);
    };
  }, [aiHydrated, clubSectionY, driverReady, initialSection, scrollRef]);

  // 首屏加载：驱动 → AI 配置 → 提醒配置 → 本机同步状态 → 书院状态与服务地址。
  useEffect(() => {
    void (async () => {
      let resolved: SqliteDriver | null = null;
      try {
        resolved = await resolveDriver();
      } catch {
        resolved = null;
      }
      if (!mountedRef.current) {
        return;
      }
      setDriver(resolved);
      setDriverReady(true);
      if (resolved === null) {
        if (mountedRef.current) {
          setAiHydrated(true);
        }
        return;
      }

      try {
        const settings = await readPublicAiSettings(resolved, expoSecureSecretStore);
        if (!mountedRef.current) {
          return;
        }
        setHasApiKey(settings.hasApiKey);
        // U-2：回填完成后若已有自定义地址 / 模型，且用户没动过折叠开关，自动展开便于回看。
        if (
          !aiAdvancedTouchedRef.current &&
          (settings.baseUrl.trim().length > 0 || settings.model.trim().length > 0)
        ) {
          setAiAdvancedOpen(true);
        }
        // N-06c / R-N01：首屏回填逐字段判断 —— 只跳过用户确实动过的那个字段，
        // 未动过的字段照常补上真实配置（不再一个字段被碰就放弃整组回填）。
        if (!editedFieldsRef.current.provider) {
          setProvider(settings.provider);
        }
        if (!editedFieldsRef.current.baseUrl) {
          setBaseUrlDraft(settings.baseUrl);
        }
        if (!editedFieldsRef.current.model) {
          setModelDraft(settings.model);
        }
      } catch {
        // AI 配置读失败不影响其余两段：保持默认「未配置」展示。
      } finally {
        // M3.5-D / C-M06：无论成功 / 失败，读完才解锁保存键，绝不提前覆盖未编辑字段。
        if (mountedRef.current) {
          setAiHydrated(true);
        }
      }

      // 首次挂载查一次权限（不自动改库），仅当「已开启但权限已被收回」时展示引导块。
      let permissionOk = true;
      try {
        permissionOk = (await port.getPermissionStatus()) === 'granted';
      } catch {
        permissionOk = true;
      }

      try {
        const config = await readDailyReminderConfig(resolved);
        if (!mountedRef.current) {
          return;
        }
        updateReminderEnabled(config.enabled);
        // N-06c：用户动过时间控件后，回填不再覆盖他的时间草稿（开关状态仍回填）。
        if (!reminderEditedRef.current) {
          setReminderHour(config.hour);
          setReminderMinute(config.minute);
        }
        if (config.enabled && !permissionOk) {
          setPermissionDenied(true);
        }
      } catch {
        // 配置读失败：保持默认关闭态，不额外展示引导块。
      }

      try {
        const status = await readLocalSyncStatus(resolved);
        if (mountedRef.current) {
          setSyncStatus(status);
        }
      } catch {
        // 同步状态读失败：保留 null，渲染零计数兜底。
      }

      // 书院状态（含 Token / 成员资料 / 待同步队列）：失败静默兜底为未绑定。
      try {
        const club = await readClubSyncStatus(resolved, expoSecureSecretStore);
        if (mountedRef.current) {
          setClubStatus(club);
        }
      } catch {
        // 读失败保持 null：视为未绑定，不清空用户草稿。
      }

      // 服务地址仅回填未编辑的草稿，防脏输入覆盖。
      try {
        const url = await readClubServerUrl(resolved);
        if (mountedRef.current && url !== null && !serverUrlEditedRef.current) {
          setServerUrlDraft(url);
        }
      } catch {
        // 读失败保持空串。
      }
    })();
    return () => {
      mountedRef.current = false;
    };
  }, [port, updateReminderEnabled]);

  // clubAdminVersion 变化（如管理页关闭）时重读书院状态，角色变化即时反映。
  useEffect(() => {
    if (clubAdminVersion === undefined || driver === null) {
      return;
    }
    void (async () => {
      try {
        const club = await readClubSyncStatus(driver, expoSecureSecretStore);
        if (mountedRef.current) {
          setClubStatus(club);
        }
      } catch {
        // 读失败保持现状。
      }
    })();
  }, [clubAdminVersion, driver]);

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  const handleSaveAi = useCallback(async () => {
    if (driver === null || savingAi) {
      return;
    }
    setSavingAi(true);
    try {
      const trimmedKey = apiKeyDraft.trim();
      const next = await saveAiSettings(driver, expoSecureSecretStore, {
        provider,
        baseUrl: baseUrlDraft.trim(),
        model: modelDraft.trim(),
        // 空 Key 绝不能传 `apiKey` 字段，否则会误清空既有密钥。
        ...(trimmedKey.length > 0 ? { apiKey: apiKeyDraft } : {}),
      });
      if (!mountedRef.current) {
        return;
      }
      setHasApiKey(next.hasApiKey);
      setProvider(next.provider);
      setBaseUrlDraft(next.baseUrl);
      setModelDraft(next.model);
      setApiKeyDraft('');
      onAiSettingsChanged?.(next.hasApiKey);
      showPillToast({ message: 'AI 配置已保存', kind: 'checkin' });
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '配置没能保存，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setSavingAi(false);
      }
    }
  }, [apiKeyDraft, baseUrlDraft, driver, modelDraft, onAiSettingsChanged, provider, savingAi]);

  const handleClearKey = useCallback(async () => {
    if (driver === null || clearingKey) {
      return;
    }
    setClearingKey(true);
    try {
      await saveAiSettings(driver, expoSecureSecretStore, { apiKey: '' });
      if (!mountedRef.current) {
        return;
      }
      setHasApiKey(false);
      setApiKeyDraft('');
      onAiSettingsChanged?.(false);
      showPillToast({ message: '已清除保存的密钥', kind: 'checkin' });
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '没能清除密钥，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setClearingKey(false);
      }
    }
  }, [clearingKey, driver, onAiSettingsChanged]);

  const handleToggleReminder = useCallback(async () => {
    if (driver === null || reminderBusy) {
      return;
    }
    // 用户主动操作提醒：之后不再接受首屏时间回填（N-06c）。
    markReminderEdited();
    setReminderBusy(true);
    try {
      if (reminderEnabled) {
        const config = await disableDailyReminder({ driver, port });
        if (!mountedRef.current) {
          return;
        }
        updateReminderEnabled(false);
        setReminderHour(config.hour);
        setReminderMinute(config.minute);
        showPillToast({ message: '每日提醒已关闭', kind: 'checkin' });
        return;
      }
      const result = await enableDailyReminder({ driver, port }, {
        hour: reminderHour,
        minute: reminderMinute,
      });
      if (!mountedRef.current) {
        return;
      }
      if (result.kind === 'scheduled') {
        updateReminderEnabled(true);
        setReminderHour(result.config.hour);
        setReminderMinute(result.config.minute);
        setPermissionDenied(false);
        showPillToast({
          message: `每日 ${formatReminderTime(result.config.hour, result.config.minute)} 的轻读提醒已开启`,
          kind: 'checkin',
        });
      } else if (result.kind === 'permission_denied') {
        updateReminderEnabled(false);
        setReminderHour(result.config.hour);
        setReminderMinute(result.config.minute);
        setPermissionDenied(true);
      } else {
        updateReminderEnabled(false);
        setReminderHour(result.config.hour);
        setReminderMinute(result.config.minute);
        showPillToast({ message: '提醒没能排定，请稍后再试', kind: 'poke' });
      }
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '提醒设置没能完成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setReminderBusy(false);
      }
    }
  }, [
    driver,
    markReminderEdited,
    port,
    reminderBusy,
    reminderEnabled,
    reminderHour,
    reminderMinute,
    updateReminderEnabled,
  ]);

  /**
   * 时间微调：先更新内存草稿；已开启时立即重排（`enableDailyReminder` 内部先取消旧通知），
   * 未开启时只留在内存，等用户真正打开开关时再落库。
   */
  const applyReminderTime = useCallback(
    async (next: { readonly hour: number; readonly minute: number }) => {
      // 正在排定 / 关闭时忽略微调，避免界面时间与真实排定时间错位。
      if (reminderBusy) {
        return;
      }
      // 用户主动改时间：之后不再接受首屏慢回填（N-06c）。
      markReminderEdited();
      setReminderHour(next.hour);
      setReminderMinute(next.minute);
      if (!reminderEnabled || driver === null) {
        return;
      }
      setReminderBusy(true);
      try {
        const result = await enableDailyReminder({ driver, port }, next);
        if (!mountedRef.current) {
          return;
        }
        if (result.kind === 'scheduled') {
          updateReminderEnabled(true);
          setPermissionDenied(false);
          showPillToast({
            message: `提醒时间已改为每日 ${formatReminderTime(result.config.hour, result.config.minute)}`,
            kind: 'checkin',
          });
        } else if (result.kind === 'permission_denied') {
          updateReminderEnabled(false);
          setPermissionDenied(true);
        } else {
          updateReminderEnabled(false);
          showPillToast({ message: '提醒没能重新排定，请稍后再试', kind: 'poke' });
        }
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '提醒时间没能更新，请稍后再试', kind: 'poke' });
        }
      } finally {
        if (mountedRef.current) {
          setReminderBusy(false);
        }
      }
    },
    [driver, markReminderEdited, port, reminderBusy, reminderEnabled, updateReminderEnabled],
  );

  const handleOpenSystemSettings = useCallback(async () => {    const opened = await openReminderSystemSettings(port);
    if (!opened) {
      showPillToast({ message: '没能打开系统设置，请手动在系统设置中允许通知', kind: 'poke' });
    }
  }, [port]);

  // ------------------------------------------------------------------
  // 书院连接与会话（第三节）
  // ------------------------------------------------------------------

  const [clubStatus, setClubStatus] = useState<ClubSyncStatus | null>(null);
  const [serverUrlDraft, setServerUrlDraft] = useState('');
  const [joinMode, setJoinMode] = useState<ClubJoinMode>('invite');
  /** 「更多方式」默认收起：只露出「邀请码加入」，换机码恢复 / 创建新书院收在里面。 */
  const [moreJoinModesOpen, setMoreJoinModesOpen] = useState(false);
  const [inviteCodeDraft, setInviteCodeDraft] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  /** 加入表单各字段错误：红字显示在对应输入框下方，直到用户改动该框。 */
  const [joinFormErrors, setJoinFormErrors] = useState<JoinFormErrors>({});
  /** general 错误（网络 / 服务端问题，不归属某个输入框）。 */
  const [joinGeneralError, setJoinGeneralError] = useState<string | null>(null);
  const [selectedHue, setSelectedHue] = useState(POSTER_HUE_CHOICES[0]?.hue ?? 'leaf');
  const [transferCodeDraft, setTransferCodeDraft] = useState('');
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(true);
  const [bootstrapSecretDraft, setBootstrapSecretDraft] = useState('');
  const [clubNameDraft, setClubNameDraft] = useState('');
  const [adminNameDraft, setAdminNameDraft] = useState('');
  /** 三态互斥的书院 busy 标记，防重复提交。 */
  const [clubBusyKind, setClubBusyKind] = useState<
    'none' | 'join' | 'transfer' | 'bootstrap' | 'sync' | 'code' | 'logout' | 'logoutAll'
  >('none');
  const [myTransferCode, setMyTransferCode] = useState<MyTransferCodeView | null>(null);
  /** 「退出书院」二次确认框是否展开。 */
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  /** 确认框里是否勾选「同时退出我所有设备」（默认不勾）。 */
  const [logoutAllChoice, setLogoutAllChoice] = useState(false);
  /** F-01：换绑新成员时的行内二次确认态（`auth.member_mismatch` 后展示）。 */
  const [accountSwitchConfirming, setAccountSwitchConfirming] = useState<
    'none' | 'join' | 'transfer' | 'bootstrap'
  >('none');
  /** 服务地址是否被用户编辑过（镜像 state，渲染判断用；ref 防闭包过期）。 */
  const [serverUrlTouched, setServerUrlTouched] = useState(false);

  /** 清空敏感草稿（密钥 / 码），绝不回显。 */
  const clearSensitiveDrafts = useCallback(() => {
    setInviteCodeDraft('');
    setTransferCodeDraft('');
    setBootstrapSecretDraft('');
  }, []);

  /** 重读书院状态；失败静默兜底为未绑定（不清空草稿）。 */
  const refreshClubStatus = useCallback(async () => {
    if (driver === null) {
      return;
    }
    try {
      const club = await readClubSyncStatus(driver, expoSecureSecretStore);
      if (mountedRef.current) {
        setClubStatus(club);
      }
    } catch {
      // 读失败保持现状：绝不把设置页打崩。
    }
  }, [driver]);

  /**
   * UX-04：核对 `/api/v1/auth/me` 的最新角色并写回本地（院长移交后无需重登）。
   * 角色变化时通知宿主刷新书院页 / 设置页；失败静默容忍，绝不打断设置页。
   */
  const refreshClubRoleFromServer = useCallback(async () => {
    if (driver === null) {
      return;
    }
    try {
      const outcome = await refreshClubSelfRole(driver, expoSecureSecretStore);
      if (!mountedRef.current) {
        return;
      }
      if (outcome.ok && outcome.changed) {
        onClubStateChanged?.();
      }
      await refreshClubStatus();
    } catch {
      // 网络 / 解析异常：保持现状。
    }
  }, [driver, onClubStateChanged, refreshClubStatus]);

  const clubHasBoundToken = clubStatus?.hasToken === true;

  // 进入设置页 / 院长移交后（clubAdminVersion 变化）核对最新角色，新院长 / 旧院长即时生效。
  useEffect(() => {
    if (driver === null || !clubHasBoundToken) {
      return;
    }
    void refreshClubRoleFromServer();
  }, [clubAdminVersion, clubHasBoundToken, driver, refreshClubRoleFromServer]);

  /** 收起「退出书院」确认框并复位勾选。 */
  const closeLogoutConfirm = useCallback(() => {
    setLogoutConfirmOpen(false);
    setLogoutAllChoice(false);
  }, []);

  /** 鉴权 / 登出成功的公共尾部：清敏感草稿 + 刷新 + 通知宿主。 */
  const afterClubAuthChange = useCallback(() => {
    clearSensitiveDrafts();
    setMyTransferCode(null);
    setMoreJoinModesOpen(false);
    setJoinMode('invite');
    closeLogoutConfirm();
    onClubStateChanged?.();
    void refreshClubStatus();
  }, [clearSensitiveDrafts, closeLogoutConfirm, onClubStateChanged, refreshClubStatus]);

  // 确认框展开时注册返回键拦截：物理返回只关确认框，不关整个设置页。
  useEffect(() => {
    if (!logoutConfirmOpen) {
      return undefined;
    }
    return registerSettingsDialogBackIntercept({ close: closeLogoutConfirm });
  }, [closeLogoutConfirm, logoutConfirmOpen]);

  /** 只清某个字段的加入错误（用户改动该框时调用）。 */
  const clearJoinFieldError = useCallback((field: keyof JoinFormErrors): void => {
    setJoinFormErrors((previous) =>
      previous[field] === undefined ? previous : { ...previous, [field]: undefined },
    );
  }, []);

  /** 加入失败 → 把错误写进对应字段框下方（general 写到表单底部统一提示）。 */
  const applyJoinError = useCallback((error: ClubErrorLike): void => {
    const nowMs = Date.now();
    const view = describeJoinError(error, nowMs);
    if (view.field === 'serverUrl') {
      setJoinFormErrors((previous) => ({ ...previous, serverUrl: view.message }));
      setJoinGeneralError(null);
    } else if (view.field === 'inviteCode') {
      setJoinFormErrors((previous) => ({ ...previous, inviteCode: view.message }));
      setJoinGeneralError(null);
    } else if (view.field === 'nickname') {
      setJoinFormErrors((previous) => ({ ...previous, name: view.message }));
      setJoinGeneralError(null);
    } else {
      setJoinGeneralError(view.message);
    }
    showPillToast({ message: view.message, kind: 'poke' });
  }, []);

  /** 邀请码加入书院。 */
  const handleJoinClub = useCallback(async () => {
    if (clubBusyKind !== 'none') {
      return;
    }
    if (driver === null) {
      // 本机数据库还没就绪：绝不静默返回，必须给出可见反馈。
      setJoinGeneralError('本机还在准备，请稍等一秒再点');
      return;
    }
    // 本地校验一次把所有错都报出来（不遇错就 return）。
    const localErrors = validateJoinForm({
      serverUrl: serverUrlDraft,
      inviteCode: inviteCodeDraft,
      name: nameDraft,
    });
    if (
      localErrors.serverUrl !== undefined ||
      localErrors.inviteCode !== undefined ||
      localErrors.name !== undefined
    ) {
      setJoinFormErrors(localErrors);
      setJoinGeneralError(null);
      return;
    }
    const normalized = normalizeClubCode(inviteCodeDraft);
    if (normalized === null) {
      setJoinFormErrors((previous) => ({ ...previous, inviteCode: '请输入 8 位邀请码' }));
      return;
    }
    const displayName = clampNameToCodePointLimit(
      nameDraft.trim(),
      JOIN_NAME_MAX_CODE_POINTS,
    );
    setJoinFormErrors({});
    setJoinGeneralError(null);
    setClubBusyKind('join');
    try {
      const attemptingSwitch = accountSwitchConfirming === 'join';
      const outcome = await joinClubWithInvite(driver, expoSecureSecretStore, {
        serverUrl: serverUrlDraft.trim(),
        code: normalized,
        displayName,
        avatarHue: posterHueToDegrees(selectedHue),
        ...(attemptingSwitch ? { allowAccountSwitch: true } : {}),
      });
      if (!mountedRef.current) {
        return;
      }
      if (outcome.ok) {
        setAccountSwitchConfirming('none');
        setJoinFormErrors({});
        setJoinGeneralError(null);
        afterClubAuthChange();
        showPillToast({ message: '已加入书院，正在与云端对齐进度', kind: 'checkin' });
      } else if (outcome.errorCode === 'auth.member_mismatch') {
        setAccountSwitchConfirming('join');
        // 二次确认提示不能只停在 2 秒 toast 上：同时写进表单底部，直到下次提交。
        applyJoinError(outcome);
      } else {
        applyJoinError(outcome);
      }
    } catch {
      if (mountedRef.current) {
        setJoinGeneralError('加入没有完成，请稍后再试');
        showPillToast({ message: '加入没有完成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setClubBusyKind('none');
      }
    }
  }, [
    accountSwitchConfirming,
    afterClubAuthChange,
    applyJoinError,
    clubBusyKind,
    driver,
    inviteCodeDraft,
    nameDraft,
    selectedHue,
    serverUrlDraft,
  ]);

  /** 换机码恢复账号。 */
  const handleRecoverClub = useCallback(async () => {
    if (driver === null || clubBusyKind !== 'none') {
      return;
    }
    const normalized = normalizeClubCode(transferCodeDraft);
    if (normalized === null) {
      showPillToast({ message: '请输入 8 位换机码', kind: 'poke' });
      return;
    }
    setClubBusyKind('transfer');
    try {
      const attemptingSwitch = accountSwitchConfirming === 'transfer';
      const outcome = await recoverClubWithTransferCode(driver, expoSecureSecretStore, {
        serverUrl: serverUrlDraft.trim(),
        code: normalized,
        revokeOtherSessions,
        ...(attemptingSwitch ? { allowAccountSwitch: true } : {}),
      });
      if (!mountedRef.current) {
        return;
      }
      if (outcome.ok) {
        setAccountSwitchConfirming('none');
        afterClubAuthChange();
        showPillToast({ message: '已恢复账号，正在与云端对齐进度', kind: 'checkin' });
      } else if (outcome.errorCode === 'auth.member_mismatch') {
        setAccountSwitchConfirming('transfer');
        showPillToast({ message: describeClubApiError(outcome, Date.now()), kind: 'poke' });
      } else {
        showPillToast({ message: describeClubApiError(outcome, Date.now()), kind: 'poke' });
      }
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '恢复没有完成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setClubBusyKind('none');
      }
    }
  }, [accountSwitchConfirming, afterClubAuthChange, clubBusyKind, driver, revokeOtherSessions, serverUrlDraft, transferCodeDraft]);

  /** 创建新书院（建院密钥绝不预填、绝不回显）。 */
  const handleBootstrapClub = useCallback(async () => {
    if (driver === null || clubBusyKind !== 'none') {
      return;
    }
    const secret = bootstrapSecretDraft.trim();
    if (secret.length === 0) {
      showPillToast({ message: '请填写建院密钥', kind: 'poke' });
      return;
    }
    const clubName = clubNameDraft.trim();
    if (clubName.length === 0) {
      showPillToast({ message: '请填写书院名称', kind: 'poke' });
      return;
    }
    const adminName = adminNameDraft.trim();
    if (adminName.length === 0) {
      showPillToast({ message: '请填写院长昵称', kind: 'poke' });
      return;
    }
    setClubBusyKind('bootstrap');
    try {
      const attemptingSwitch = accountSwitchConfirming === 'bootstrap';
      const outcome = await bootstrapNewClub(driver, expoSecureSecretStore, {
        serverUrl: serverUrlDraft.trim(),
        bootstrapSecret: secret,
        clubName,
        adminDisplayName: adminName,
        avatarHue: posterHueToDegrees(selectedHue),
        ...(attemptingSwitch ? { allowAccountSwitch: true } : {}),
      });
      if (!mountedRef.current) {
        return;
      }
      if (outcome.ok) {
        setAccountSwitchConfirming('none');
        afterClubAuthChange();
        showPillToast({ message: '书院已创建，正在与云端对齐进度', kind: 'checkin' });
      } else if (outcome.errorCode === 'auth.member_mismatch') {
        setAccountSwitchConfirming('bootstrap');
        showPillToast({ message: describeClubApiError(outcome, Date.now()), kind: 'poke' });
      } else {
        showPillToast({ message: describeClubApiError(outcome, Date.now()), kind: 'poke' });
      }
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '创建没有完成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setClubBusyKind('none');
      }
    }
  }, [
    accountSwitchConfirming,
    adminNameDraft,
    afterClubAuthChange,
    bootstrapSecretDraft,
    clubBusyKind,
    clubNameDraft,
    driver,
    selectedHue,
    serverUrlDraft,
  ]);

  /** 立即同步。 */
  const handleSyncNow = useCallback(async () => {
    if (driver === null || clubBusyKind !== 'none') {
      return;
    }
    setClubBusyKind('sync');
    try {
      const result = await syncClubNow(driver, expoSecureSecretStore);
      if (!mountedRef.current) {
        return;
      }
      if (result.status === 'synced') {
        showPillToast({ message: '同步完成，本机与书院已对齐', kind: 'checkin' });
        onClubStateChanged?.();
        // UX-04：同步成功后一并核对角色（院长移交后立即刷新管理 / 发赛入口）。
        await refreshClubRoleFromServer();
      } else if (result.status === 'unauthorized') {
        await refreshClubStatus();
        showPillToast({ message: '会话已失效，请重新加入书院', kind: 'poke' });
        onClubStateChanged?.();
      } else if (result.status === 'offline') {
        showPillToast({ message: '网络未连上，稍后再试', kind: 'poke' });
      } else {
        await refreshClubStatus();
      }
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '同步没能完成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setClubBusyKind('none');
      }
    }
  }, [clubBusyKind, driver, onClubStateChanged, refreshClubRoleFromServer, refreshClubStatus]);

  /** 生成我的换机码（瞬态展示，绝不落库）。 */
  const handleGenerateTransferCode = useCallback(async () => {
    if (driver === null || clubBusyKind !== 'none') {
      return;
    }
    setClubBusyKind('code');
    try {
      const result = await generateMyTransferCode(driver, expoSecureSecretStore);
      if (!mountedRef.current) {
        return;
      }
      if (result.ok) {
        setMyTransferCode({
          code: result.data.code,
          expiresAtMs: result.data.expiresAtMs,
        });
      } else if (result.kind === 'unauthorized') {
        await refreshClubStatus();
        showPillToast({ message: '会话已失效，请重新加入书院', kind: 'poke' });
        onClubStateChanged?.();
      } else {
        showPillToast({ message: describeClubApiError(result, Date.now()), kind: 'poke' });
      }
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '换机码没能生成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setClubBusyKind('none');
      }
    }
  }, [clubBusyKind, driver, onClubStateChanged, refreshClubStatus]);

  /**
   * 退出书院：按确认框里的勾选沿用两个底层接口。
   * - 未勾选：只退出本机（`logoutCurrentDevice`）；
   * - 勾选「同时退出我所有设备」：调用 `logoutAllMyDevices`。
   * 无论走哪条，本机书籍与学习记录都不删除。
   */
  const handleConfirmLogout = useCallback(async () => {
    if (driver === null || clubBusyKind !== 'none') {
      return;
    }
    const allDevices = logoutAllChoice;
    setClubBusyKind(allDevices ? 'logoutAll' : 'logout');
    try {
      if (allDevices) {
        const outcome = await logoutAllMyDevices(driver, expoSecureSecretStore);
        if (!mountedRef.current) {
          return;
        }
        const serverConfirmed = outcome.ok === true || outcome.kind === 'unauthorized';
        if (serverConfirmed && outcome.localTokenCleared) {
          closeLogoutConfirm();
          setMyTransferCode(null);
          onClubStateChanged?.();
          await refreshClubStatus();
          showPillToast({
            message: '已退出全部设备，本机所有书籍与学习记录完整保留',
            kind: 'checkin',
          });
        } else if (serverConfirmed) {
          showPillToast({ message: '未能清除本机凭证，请稍后再试', kind: 'poke' });
        } else {
          showPillToast({
            message: '网络未连通，未能退出全部设备，请稍后重试',
            kind: 'poke',
          });
        }
        return;
      }
      const outcome = await logoutCurrentDevice(driver, expoSecureSecretStore);
      if (!mountedRef.current) {
        return;
      }
      if (outcome.localTokenCleared) {
        closeLogoutConfirm();
        setMyTransferCode(null);
        onClubStateChanged?.();
        await refreshClubStatus();
        showPillToast({
          message: '已退出书院，本机书籍与学习记录完整保留',
          kind: 'checkin',
        });
      } else {
        showPillToast({ message: '未能清除本机凭证，请稍后再试', kind: 'poke' });
      }
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '退出没有完成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setClubBusyKind('none');
      }
    }
  }, [
    clubBusyKind,
    closeLogoutConfirm,
    driver,
    logoutAllChoice,
    onClubStateChanged,
    refreshClubStatus,
  ]);

  const aiReady = driverReady && driver !== null && aiHydrated;
  const reminderReady = driverReady && driver !== null;
  const clubReady = driverReady && driver !== null;
  const clubBound = clubStatus !== null && clubStatus.hasToken && clubStatus.member !== null;
  const member: ClubMemberProfile | null = clubBound ? clubStatus.member : null;
  const clubPending = clubStatus?.pendingOutboxCount ?? syncStatus?.pendingOutboxCount ?? 0;
  const syncSummary = summarizeSyncStatus({
    pendingOutboxCount: clubBound ? clubPending : (syncStatus?.pendingOutboxCount ?? 0),
    ackedEventCount: syncStatus?.ackedEventCount ?? 0,
  });
  /**
   * 未绑定书院时只留 join 表单内一处同步提示；状态行与同步行仅绑定后展示，
   * 避免同一条「N 条记录待同步」在设置页里连续出现三遍。
   */
  const clubSyncStatusLine = clubBound
    ? describeClubSyncStatusLine({
        hasToken: clubStatus?.hasToken ?? false,
        pendingOutboxCount: clubPending,
        member: member === null ? null : { role: member.role },
      })
    : null;
  const syncRows = clubBound
    ? buildSettingsSyncRows({ queueLabel: syncSummary.queueLabel })
    : [];
  const clubBusy = clubBusyKind !== 'none';
  const clubInputsDisabled = clubBusy || driver === null;
  /** 手风琴三个区块的展开态（单展开互斥）。 */
  const aiExpanded = expandedSection === 'ai';
  const reminderExpanded = expandedSection === 'reminder';
  const clubExpanded = expandedSection === 'club';

  const renderUnboundClub = (): ReactElement => {
    // 未绑定只显示这一条同步提示（不再叠加状态行与待同步记录行造成三行重复）。
    const queueCopy = describeUnboundClubSyncLine(clubPending);
    return (
      <>
        <SansText variant="meta" style={styles.statusLine}>
          {queueCopy}
        </SansText>
        <SettingsField
          label="书院服务地址"
          hint="由搭建者提供，形如 https://… 的书院服务地址。"
          value={serverUrlDraft}
          onChangeText={(text) => {
            markServerUrlEdited();
            setServerUrlDraft(text);
            setServerUrlTouched(true);
            clearJoinFieldError('serverUrl');
          }}
          onFocus={scrollFieldIntoView}
          onBlur={handleFieldBlur}
          placeholder="https://你的书院服务地址"
          accessibilityLabel="书院服务地址"
          editable={!clubInputsDisabled}
          error={joinFormErrors.serverUrl ?? null}
        />
        <View style={styles.chipRow}>
          <Chip
            label="邀请码加入"
            selected={joinMode === 'invite'}
            onPress={() => {
              setJoinMode('invite');
            }}
          />
          <Chip
            label="更多方式"
            selected={moreJoinModesOpen}
            onPress={() => {
              const next = !moreJoinModesOpen;
              setMoreJoinModesOpen(next);
              if (!next) {
                setJoinMode('invite');
              }
            }}
          />
        </View>
        {moreJoinModesOpen ? (
          <View style={styles.chipRow}>
            <Chip
              label="换机码恢复"
              selected={joinMode === 'transfer'}
              onPress={() => {
                setJoinMode('transfer');
              }}
            />
            <Chip
              label="创建新书院"
              selected={joinMode === 'bootstrap'}
              onPress={() => {
                setJoinMode('bootstrap');
              }}
            />
          </View>
        ) : null}
        {joinMode === 'invite' ? (
          <>
            <SettingsField
              label="邀请码"
              hint="院长在管理页生成的 8 位邀请码，例如 ABCD-EFGH。"
              value={inviteCodeDraft}
              onChangeText={(text) => {
                setInviteCodeDraft(text);
                clearJoinFieldError('inviteCode');
              }}
              onFocus={scrollFieldIntoView}
              onBlur={handleFieldBlur}
              placeholder="例如 ABCD-EFGH"
              accessibilityLabel="书院邀请码"
              autoCapitalize="characters"
              editable={!clubInputsDisabled}
              error={joinFormErrors.inviteCode ?? null}
            />
            {isClubCodeComplete(inviteCodeDraft) ? (
              <SansText variant="meta" style={styles.codePreview}>
                {normalizeJoinCodeInput(inviteCodeDraft) ?? ''}
              </SansText>
            ) : null}
            <View>
              <SettingsField
                label="昵称"
                hint={`书院里怎么称呼你，最多 ${JOIN_NAME_MAX_CODE_POINTS} 个字。`}
                value={nameDraft}
                onChangeText={(text) => {
                  // maxLength 按 UTF-16 截断可能切出半个 emoji：放宽到 40 再按码点钳制到 20。
                  setNameDraft(clampNameToCodePointLimit(text, JOIN_NAME_MAX_CODE_POINTS));
                  clearJoinFieldError('name');
                }}
                onFocus={scrollFieldIntoView}
                onBlur={handleFieldBlur}
                placeholder="书友怎么称呼"
                accessibilityLabel="加入书院昵称"
                editable={!clubInputsDisabled}
                maxLength={JOIN_NAME_MAX_CODE_POINTS * 2}
                error={joinFormErrors.name ?? null}
              />
              {nameDraft.length > 0 ? (
                <SansText variant="meta" style={styles.nameCounter}>
                  {`${countNameCodePoints(nameDraft)}/${JOIN_NAME_MAX_CODE_POINTS}`}
                </SansText>
              ) : null}
            </View>
            <SansText variant="meta" style={styles.fieldLabel}>
              头像颜色
            </SansText>
            <View style={styles.chipRow}>
              {POSTER_HUE_CHOICES.map((choice) => (
                <Chip
                  key={choice.hue}
                  label={choice.label}
                  selected={selectedHue === choice.hue}
                  onPress={() => {
                    setSelectedHue(choice.hue);
                  }}
                />
              ))}
            </View>
            {joinGeneralError !== null ? (
              <SansText
                variant="meta"
                accessibilityLiveRegion="polite"
                style={styles.joinGeneralError}
              >
                {joinGeneralError}
              </SansText>
            ) : null}
            <View ref={joinSubmitTargetRef} collapsable={false}>
              <KeyCapsule
                label={
                  driver === null
                    ? '正在准备…'
                    : clubBusyKind === 'join'
                      ? '正在加入…'
                      : '加入书院并同步'
                }
                onPress={() => {
                  void handleJoinClub();
                }}
                disabled={clubBusy || driver === null}
                style={styles.primaryAction}
              />
            </View>
          </>
        ) : null}
        {joinMode === 'transfer' ? (
          <>
            <SettingsField
              label="换机码"
              hint="旧设备「生成我的换机码」得到的 8 位码，例如 ABCD-EFGH。"
              value={transferCodeDraft}
              onChangeText={setTransferCodeDraft}
              onFocus={scrollFieldIntoView}
              onBlur={handleFieldBlur}
              placeholder="例如 ABCD-EFGH"
              accessibilityLabel="换机码"
              autoCapitalize="characters"
              editable={!clubInputsDisabled}
            />
            <View style={styles.chipRow}>
              <Chip
                label="兑换后下线旧设备"
                selected={revokeOtherSessions}
                onPress={() => {
                  setRevokeOtherSessions((previous) => !previous);
                }}
              />
            </View>
            {accountSwitchConfirming === 'transfer' ? (
              <>
                <SansText variant="meta" style={styles.codePreview}>
                  本机已绑定旧书友身份，确认换新身份后将清空书院同步游标与缓存。
                </SansText>
                <View ref={joinSubmitTargetRef} collapsable={false}>
                  <KeyCapsule
                    label="确认换新身份并恢复"
                    onPress={() => {
                      void handleRecoverClub();
                    }}
                    disabled={clubBusy}
                    style={styles.primaryAction}
                  />
                </View>
              </>
            ) : (
              <View ref={joinSubmitTargetRef} collapsable={false}>
                <KeyCapsule
                  label={clubBusyKind === 'transfer' ? '正在恢复…' : '恢复账号并同步'}
                  onPress={() => {
                    void handleRecoverClub();
                  }}
                  disabled={clubBusy}
                  style={styles.primaryAction}
                />
              </View>
            )}
          </>
        ) : null}
        {joinMode === 'bootstrap' ? (
          <>
            <SettingsField
              label="建院密钥"
              hint="服务端部署时约定的建院密钥，只用于创建书院这一次。"
              value={bootstrapSecretDraft}
              onChangeText={setBootstrapSecretDraft}
              onFocus={scrollFieldIntoView}
              onBlur={handleFieldBlur}
              placeholder="填写建院密钥"
              accessibilityLabel="建院密钥"
              secureTextEntry
              editable={!clubInputsDisabled}
            />
            <SettingsField
              label="书院名称"
              hint="创建后展示在书院与成员列表里。"
              value={clubNameDraft}
              onChangeText={setClubNameDraft}
              onFocus={scrollFieldIntoView}
              onBlur={handleFieldBlur}
              placeholder="给书院起个名字"
              accessibilityLabel="书院名称"
              editable={!clubInputsDisabled}
            />
            <SettingsField
              label="院长昵称"
              hint="书院里怎么称呼你，创建后你就是院长。"
              value={adminNameDraft}
              onChangeText={setAdminNameDraft}
              onFocus={scrollFieldIntoView}
              onBlur={handleFieldBlur}
              placeholder="书友怎么称呼"
              accessibilityLabel="院长昵称"
              editable={!clubInputsDisabled}
            />
            <SansText variant="meta" style={styles.fieldLabel}>
              头像颜色
            </SansText>
            <View style={styles.chipRow}>
              {POSTER_HUE_CHOICES.map((choice) => (
                <Chip
                  key={choice.hue}
                  label={choice.label}
                  selected={selectedHue === choice.hue}
                  onPress={() => {
                    setSelectedHue(choice.hue);
                  }}
                />
              ))}
            </View>
            {accountSwitchConfirming === 'bootstrap' ? (
              <>
                <SansText variant="meta" style={styles.codePreview}>
                  本机已绑定旧书友身份。确认换新身份后，将清空书院同步游标与缓存，本机书籍与笔记完整保留。
                </SansText>
                <View ref={joinSubmitTargetRef} collapsable={false}>
                  <KeyCapsule
                    label="确认换新身份并创建"
                    onPress={() => {
                      void handleBootstrapClub();
                    }}
                    disabled={clubBusy}
                    style={styles.primaryAction}
                  />
                </View>
              </>
            ) : (
              <View ref={joinSubmitTargetRef} collapsable={false}>
                <KeyCapsule
                  label={clubBusyKind === 'bootstrap' ? '正在创建…' : '创建书院'}
                  onPress={() => {
                    void handleBootstrapClub();
                  }}
                  disabled={clubBusy}
                  style={styles.primaryAction}
                />
              </View>
            )}
          </>
        ) : null}
        {accountSwitchConfirming === 'join' && joinMode === 'invite' ? (
          <>
            <SansText variant="meta" style={styles.codePreview}>
              本机已绑定旧书友身份，找回老号请用换机码；确需换新身份请再次确认。
            </SansText>
            <KeyCapsule
              label="仍要换新身份加入"
              onPress={() => {
                void handleJoinClub();
              }}
              disabled={clubBusy}
              style={styles.primaryAction}
            />
          </>
        ) : null}
      </>
    );
  };

  const renderBoundClub = (): ReactElement => {
    if (member === null) {
      return <></>;
    }
    const roleLabel = describeClubRoleLabel(member.role);
    const hue = degreesToPosterHue(normalizeAvatarHueDegrees(member.avatarHue));
    return (
      <>
        <View style={styles.memberHead}>
          <Portrait name={member.displayName} hue={hue} size={44} />
          <View style={styles.memberMeta}>
            <SerifText style={styles.memberName}>{member.displayName}</SerifText>
            <SansText variant="meta" style={styles.memberSub}>
              {member.clubName ?? '我的书院'} · {roleLabel}
            </SansText>
          </View>
          <Chip label={roleLabel} selected={member.role === 'admin'} onPress={() => {}} />
        </View>
        {member.role === 'admin' && onOpenClubAdmin !== undefined ? (
          <StateRow
            title="书院管理"
            meta="邀请码、成员、云端书架"
            onPress={onOpenClubAdmin}
            showDivider={false}
            style={styles.adminRow}
          />
        ) : null}
        <KeyCapsule
          label={clubBusyKind === 'sync' ? '正在同步…' : '立即同步'}
          onPress={() => {
            void handleSyncNow();
          }}
          disabled={clubBusy}
          style={styles.primaryAction}
        />
        <QuietCapsule
          label={myTransferCode === null ? '生成我的换机码' : '关闭换机码'}
          size="small"
          style={styles.quietKey}
          onPress={() => {
            if (myTransferCode === null) {
              void handleGenerateTransferCode();
            } else {
              setMyTransferCode(null);
            }
          }}
          disabled={clubBusy}
        />
        {myTransferCode !== null ? (
          <WashWell style={styles.transferWell}>
            <SansText variant="meta" style={styles.transferLabel}>
              我的换机码
            </SansText>
            <SerifText style={styles.transferCode}>
              {formatClubCode(myTransferCode.code)}
            </SerifText>
            <SansText variant="caption" style={styles.transferHint}>
              {formatTransferCodeHint(myTransferCode.expiresAtMs, Date.now())}
            </SansText>
          </WashWell>
        ) : null}
        <SansText variant="caption" style={styles.syncFootnote}>
          仅断开云端同步，本机所有书籍与学习记录完整保留
        </SansText>
        <View style={styles.logoutRow}>
          <QuietCapsule
            label={CLUB_LOGOUT_BUTTON_LABEL}
            size="small"
            accessibilityLabel={CLUB_LOGOUT_BUTTON_LABEL}
            onPress={() => {
              setLogoutAllChoice(false);
              setLogoutConfirmOpen(true);
            }}
            disabled={clubBusy}
          />
        </View>
      </>
    );
  };

  return (
    <View style={styles.root}>
      <SheetLedScreen
      contentPadding="feed"
      bottomGap={0}
      statusBarStyle={null}
      sheetBar={
        <SheetBar
          title="设置"
          mark={
            <View style={styles.barMark}>
              <RoundKey icon={ArrowLeft} accessibilityLabel="关闭设置" onPress={handleClose} />
            </View>
          }
          trailing={
            <SansText variant="meta" style={styles.barMeta}>
              共 3 项
            </SansText>
          }
        />
      }
    >
      <ScrollView
        ref={scrollRef}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        onLayout={handleScrollLayout}
        onContentSizeChange={handleScrollContentSizeChange}
        style={styles.scroll}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: resolveFormBottomPadding(keyboardHeight, insets.bottom) },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/* 1. AI 伴读与简评 */}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: aiExpanded }}
          onPress={() => {
            toggleSection('ai');
          }}
          style={styles.sectionHeader}
          hitSlop={{ top: 8, bottom: 8 }}
        >
          <View style={styles.sectionHeadText}>
            <SectionHead title="AI 伴读与简评" subtitle="密钥只存进系统安全存储。" />
          </View>
          <SansText
            variant="meta"
            numberOfLines={1}
            ellipsizeMode="tail"
            style={styles.sectionSummaryTrailing}
          >
            {describeAiSectionSummary({ hasApiKey, provider })}
          </SansText>
          <View style={styles.headerChevronSlot}>
            {aiExpanded ? (
              <ChevronDown size={16} color={colors.ink3} pointerEvents="none" />
            ) : (
              <ChevronRight size={16} color={colors.ink3} pointerEvents="none" />
            )}
          </View>
        </Pressable>
        {aiExpanded ? (
          <AccordionReveal reducedMotion={reduceMotion}>
            <View style={styles.sectionBody}>
              <SansText
                variant="meta"
                style={[styles.statusLine, hasApiKey ? null : styles.statusLineIdle]}
              >
                {maskStoredApiKey(hasApiKey)}
              </SansText>
              <View style={styles.chipRow}>
                {buildAiProviderChips().map((chip) => (
                  <Chip
                    key={chip.value}
                    label={chip.label}
                    selected={provider === chip.value}
                    onPress={() => {
                      markAiFieldEdited('provider');
                      setProvider(chip.value);
                    }}
                  />
                ))}
              </View>
              {aiReady ? (
                <>
                  <SettingsField
                    label="API Key"
                    hint="保存后只写入系统安全存储，可随时清除。"
                    value={apiKeyDraft}
                    onChangeText={(text) => {
                      // API Key 输入框没有首屏回填（恒为空串），无需脏输入标记。
                      setApiKeyDraft(text);
                    }}
                    placeholder={hasApiKey ? '已保存密钥，留空保持不变' : '粘贴你的 API Key'}
                    accessibilityLabel="AI API Key"
                    secureTextEntry
                    editable={!savingAi && !clearingKey}
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: aiAdvancedOpen }}
                    onPress={() => {
                      aiAdvancedTouchedRef.current = true;
                      setAiAdvancedOpen((previous) => !previous);
                    }}
                    style={styles.advancedToggle}
                  >
                    <SansText variant="meta" style={styles.advancedToggleLabel}>
                      高级选项（自定义地址与模型）
                    </SansText>
                    <SansText variant="caption" style={styles.advancedToggleState}>
                      {aiAdvancedOpen ? '收起' : '展开'}
                    </SansText>
                  </Pressable>
                  {aiAdvancedOpen ? (
                    <View style={styles.advancedFields}>
                      <SettingsField
                        label="Base URL"
                        hint="留空则使用该厂商默认地址。"
                        value={baseUrlDraft}
                        onChangeText={(text) => {
                          markAiFieldEdited('baseUrl');
                          setBaseUrlDraft(text);
                        }}
                        placeholder={placeholderBaseUrl(provider)}
                        accessibilityLabel="AI Base URL"
                        editable={!savingAi && !clearingKey}
                      />
                      <SettingsField
                        label="模型"
                        hint="留空则使用该厂商默认模型。"
                        value={modelDraft}
                        onChangeText={(text) => {
                          markAiFieldEdited('model');
                          setModelDraft(text);
                        }}
                        placeholder={placeholderModel(provider)}
                        accessibilityLabel="AI 模型名"
                        editable={!savingAi && !clearingKey}
                      />
                    </View>
                  ) : null}
                  <KeyCapsule
                    label={savingAi ? '保存中…' : '保存配置'}
                    onPress={() => {
                      void handleSaveAi();
                    }}
                    disabled={savingAi || clearingKey}
                    style={styles.primaryAction}
                  />
                  {hasApiKey ? (
                    <QuietCapsule
                      label="清除密钥"
                      size="small"
                      style={styles.clearKey}
                      onPress={() => {
                        void handleClearKey();
                      }}
                      disabled={savingAi || clearingKey}
                    />
                  ) : null}
                </>
              ) : (
                <>
                  <SansText variant="meta" style={styles.placeholderCopy}>
                    {driverReady ? '数据正在准备，请稍后再试' : '正在准备…'}
                  </SansText>
                  <KeyCapsule label="保存配置" onPress={() => {}} disabled style={styles.primaryAction} />
                </>
              )}
            </View>
          </AccordionReveal>
        ) : null}

        <Hairline style={styles.sectionDivider} />

        {/* 2. 每日学习提醒 */}
        <View style={styles.reminderRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: reminderExpanded }}
            onPress={() => {
              toggleSection('reminder');
            }}
            style={[styles.sectionHeader, styles.reminderHeaderPress]}
            hitSlop={{ top: 8, bottom: 8 }}
          >
            <View style={styles.sectionHeadText}>
              <SectionHead title="每日学习提醒" subtitle="只在本机触发，不需要登录或联网。" />
              <SansText variant="meta" style={styles.sectionSummary}>
                {describeReminderSectionSummary({
                  enabled: reminderEnabled,
                  hour: reminderHour,
                  minute: reminderMinute,
                })}
              </SansText>
            </View>
          </Pressable>
          <View style={styles.reminderSwitchWrap}>
            <Switch
              value={reminderEnabled}
              onValueChange={() => {
                void handleToggleReminder();
              }}
              disabled={reminderBusy || !reminderReady}
              trackColor={{ false: colors.ink3, true: colors.baize }}
              thumbColor={colors.sheet}
              accessibilityLabel="每日学习提醒开关"
            />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={reminderExpanded ? '收起每日学习提醒' : '展开每日学习提醒'}
            accessibilityState={{ expanded: reminderExpanded }}
            onPress={() => {
              toggleSection('reminder');
            }}
            style={styles.chevronKey}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            {reminderExpanded ? (
              <ChevronDown size={16} color={colors.ink3} pointerEvents="none" />
            ) : (
              <ChevronRight size={16} color={colors.ink3} pointerEvents="none" />
            )}
          </Pressable>
        </View>
        {reminderExpanded ? (
          <AccordionReveal reducedMotion={reduceMotion}>
            <View style={styles.sectionBody}>
              <SerifText style={styles.reminderTime}>
                {formatReminderTime(reminderHour, reminderMinute)}
              </SerifText>
              <SansText variant="meta" style={styles.statusLine}>
                {reminderEnabled
                  ? '到点会收到一条温和的轻读提醒。'
                  : '开启后每天到点提醒你读一段句子。'}
              </SansText>
              <View style={styles.chipRow}>
                {REMINDER_TIME_PRESETS.map((preset) => (
                  <Chip
                    key={preset.label}
                    label={preset.label}
                    selected={isReminderPresetSelected(reminderHour, reminderMinute, preset)}
                    onPress={() => {
                      void applyReminderTime({ hour: preset.hour, minute: preset.minute });
                    }}
                  />
                ))}
              </View>
              <View style={styles.shiftRow}>
                <QuietCapsule
                  label="-15 分钟"
                  size="small"
                  accessibilityLabel="提醒时间提前 15 分钟"
                  onPress={() => {
                    void applyReminderTime(shiftReminderTime(reminderHour, reminderMinute, -15));
                  }}
                  disabled={!reminderReady}
                />
                <QuietCapsule
                  label="+15 分钟"
                  size="small"
                  accessibilityLabel="提醒时间推后 15 分钟"
                  onPress={() => {
                    void applyReminderTime(shiftReminderTime(reminderHour, reminderMinute, 15));
                  }}
                  disabled={!reminderReady}
                />
              </View>
              {reminderReady ? null : (
                <SansText variant="meta" style={styles.placeholderCopy}>
                  {driverReady ? '数据正在准备，请稍后再试' : '正在准备…'}
                </SansText>
              )}
            </View>
          </AccordionReveal>
        ) : null}
        {/* 通知权限被拒：不随手风琴收起，拨动 Switch 遇拒后立刻可见。 */}
        {permissionDenied ? (
          <WashWell style={styles.permissionWell}>
            <SansText variant="meta" style={styles.permissionCopy}>
              {permissionGuidanceCopy()}
            </SansText>
            <QuietCapsule
              label="打开系统通知设置"
              size="small"
              style={[styles.permissionKey, styles.wellCapsule]}
              onPress={() => {
                void handleOpenSystemSettings();
              }}
            />
          </WashWell>
        ) : null}

        <Hairline style={styles.sectionDivider} />

        {/* 3. 书院与同步 */}
        <View collapsable={false} onLayout={handleClubSectionLayout}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: clubExpanded }}
            onPress={() => {
              toggleSection('club');
            }}
            style={styles.sectionHeader}
            hitSlop={{ top: 8, bottom: 8 }}
          >
            <View style={styles.sectionHeadText}>
              <SectionHead title="书院与同步" subtitle="绑定书院后进度跨设备同步；不绑定也能离线阅读。" />
            </View>
            <SansText
              variant="meta"
              numberOfLines={1}
              ellipsizeMode="tail"
              style={styles.sectionSummaryTrailing}
            >
              {describeClubSectionSummary({ bound: clubBound, member, pendingOutboxCount: clubPending })}
            </SansText>
            <View style={styles.headerChevronSlot}>
              {clubExpanded ? (
                <ChevronDown size={16} color={colors.ink3} pointerEvents="none" />
              ) : (
                <ChevronRight size={16} color={colors.ink3} pointerEvents="none" />
              )}
            </View>
          </Pressable>
          {clubExpanded ? (
            <AccordionReveal reducedMotion={reduceMotion}>
              <View style={styles.sectionBody}>
                {clubSyncStatusLine !== null ? (
                  <SansText variant="meta" style={styles.statusLine}>
                    {clubSyncStatusLine}
                  </SansText>
                ) : null}
                {syncRows.map((row) => (
                  <StateRow
                    key={row.key}
                    title={row.title}
                    meta={row.meta}
                    showDivider={false}
                  />
                ))}
                {clubReady ? (
                  clubBound ? (
                    renderBoundClub()
                  ) : (
                    renderUnboundClub()
                  )
                ) : (
                  <SansText variant="meta" style={styles.placeholderCopy}>
                    {driverReady ? '数据正在准备，请稍后再试' : '正在准备…'}
                  </SansText>
                )}
                {!clubBound && !serverUrlTouched && serverUrlDraft.length === 0 && driverReady ? (
                  <SansText variant="caption" style={styles.syncFootnote}>
                    无需登录即可完整使用全部离线阅读与练习功能。
                  </SansText>
                ) : null}
              </View>
            </AccordionReveal>
          ) : null}
        </View>
      </ScrollView>
      </SheetLedScreen>
      {logoutConfirmOpen ? (
        <View
          collapsable={false}
          style={[StyleSheet.absoluteFill, styles.logoutDialogLayer]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭退出书院确认"
            disabled={clubBusy}
            onPress={closeLogoutConfirm}
            style={[StyleSheet.absoluteFill, styles.logoutDialogScrim]}
          />
          <View collapsable={false} style={styles.logoutDialogCard}>
            <SerifText variant="sectionHead" style={styles.logoutDialogTitle}>
              {CLUB_LOGOUT_CONFIRM_TITLE}
            </SerifText>
            <SansText variant="body" style={styles.logoutDialogBody}>
              {CLUB_LOGOUT_IMPACT_COPY}
            </SansText>
            <Pressable
              onPress={() => {
                setLogoutAllChoice((previous) => !previous);
              }}
              disabled={clubBusy}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: logoutAllChoice, disabled: clubBusy }}
              accessibilityLabel={CLUB_LOGOUT_ALL_OPTION_LABEL}
              style={({ pressed }) => [
                styles.logoutDialogOption,
                pressed ? styles.logoutDialogPressed : null,
              ]}
            >
              <CheckRing
                checked={logoutAllChoice}
                accessibilityLabel={CLUB_LOGOUT_ALL_OPTION_LABEL}
                disabled={clubBusy}
              />
              <SansText style={styles.logoutDialogOptionText}>
                {CLUB_LOGOUT_ALL_OPTION_LABEL}
              </SansText>
            </Pressable>
            <View style={styles.logoutDialogActions}>
              <QuietCapsule
                label={CLUB_LOGOUT_CANCEL_LABEL}
                size="small"
                onPress={closeLogoutConfirm}
                disabled={clubBusy}
              />
              <KeyCapsule
                label={
                  clubBusyKind === 'logout' || clubBusyKind === 'logoutAll'
                    ? '正在退出…'
                    : CLUB_LOGOUT_CONFIRM_ACTION_LABEL
                }
                size="small"
                onPress={() => {
                  void handleConfirmLogout();
                }}
                disabled={clubBusy || driver === null}
              />
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  barMark: {
    marginRight: 10,
    marginLeft: -4,
  },
  barMeta: {
    color: colors.ink3,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: 14,
  },
  sectionBody: {
    marginTop: 12,
  },
  sectionDivider: {
    marginVertical: 18,
  },
  statusLine: {
    color: colors.ink2,
  },
  statusLineIdle: {
    color: colors.ink3,
  },
  advancedToggle: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    marginTop: 14,
  },
  advancedToggleLabel: {
    flex: 1,
    color: colors.ink2,
  },
  advancedToggleState: {
    color: colors.ink3,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 8,
    rowGap: 8,
    marginTop: 10,
  },
  shiftRow: {
    flexDirection: 'row',
    columnGap: 10,
    marginTop: 10,
  },
  field: {
    marginTop: 14,
  },
  fieldLabel: {
    marginBottom: 6,
    color: colors.ink2,
  },
  fieldHint: {
    marginTop: 6,
    color: colors.ink3,
  },
  fieldError: {
    marginTop: 6,
    color: colors.warning,
  },
  joinGeneralError: {
    marginTop: 10,
    color: colors.warning,
  },
  nameCounter: {
    marginTop: 4,
    alignSelf: 'flex-end',
    color: colors.ink3,
  },
  inputShell: {
    position: 'relative',
  },
  input: {
    height: layout.inputHeight,
    borderRadius: radii.input,
    borderWidth: 1,
    borderColor: colors.hairline,
    backgroundColor: colors.wash,
    paddingHorizontal: 14,
    paddingVertical: 0,
    fontSize: 15,
    lineHeight: 20,
    textAlignVertical: 'center',
    includeFontPadding: false,
    color: colors.ink,
  },
  inputPlaceholderWrap: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    justifyContent: 'center',
    paddingHorizontal: 15,
  },
  inputPlaceholder: {
    fontSize: 15,
    lineHeight: 20,
    includeFontPadding: false,
    color: colors.ink3,
  },
  clearKey: {
    marginTop: spacing.s16,
    alignSelf: 'flex-start',
  },
  primaryAction: {
    marginTop: spacing.s16,
  },
  advancedFields: {
    paddingLeft: 12,
    borderLeftWidth: 2,
    borderLeftColor: colors.hairline,
    marginTop: 4,
  },
  wellCapsule: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  placeholderCopy: {
    marginTop: 12,
    color: colors.ink3,
  },
  reminderTime: {
    fontSize: 34,
    lineHeight: 40,
    color: colors.ink,
  },
  reminderSwitchWrap: {
    minWidth: 48,
    minHeight: 48,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  sectionHeader: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    paddingVertical: 4,
  },
  sectionHeadText: {
    flex: 1,
    minWidth: 0,
  },
  sectionSummary: {
    color: colors.ink3,
  },
  sectionSummaryTrailing: {
    flexShrink: 1,
    maxWidth: '46%',
    color: colors.ink3,
  },
  reminderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
    marginTop: 4,
  },
  reminderHeaderPress: {
    flex: 1,
    minWidth: 0,
  },
  headerChevronSlot: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chevronKey: {
    minWidth: 48,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  permissionWell: {
    marginTop: 14,
    padding: 14,
  },
  permissionCopy: {
    color: colors.ink2,
  },
  permissionKey: {
    marginTop: 10,
    alignSelf: 'flex-start',
  },
  syncFootnote: {
    marginTop: 12,
    color: colors.ink3,
  },
  codePreview: {
    marginTop: 6,
    color: colors.ink2,
  },
  memberHead: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
    marginTop: 4,
    marginBottom: 10,
  },
  memberMeta: {
    flex: 1,
    justifyContent: 'center',
  },
  memberName: {
    fontSize: 18,
    lineHeight: 24,
    color: colors.ink,
  },
  memberSub: {
    marginTop: 2,
    color: colors.ink2,
  },
  adminRow: {
    marginTop: 10,
  },
  quietKey: {
    marginTop: 10,
    alignSelf: 'flex-start',
  },
  transferWell: {
    marginTop: 12,
    padding: 14,
  },
  transferLabel: {
    color: colors.ink2,
  },
  transferCode: {
    marginTop: 8,
    fontSize: 28,
    lineHeight: 34,
    color: colors.ink,
  },
  transferHint: {
    marginTop: 6,
    color: colors.ink3,
  },
  logoutRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 10,
    rowGap: 8,
    marginTop: 4,
  },
  logoutDialogLayer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  logoutDialogScrim: {
    backgroundColor: colors.ink,
    opacity: 0.28,
  },
  logoutDialogCard: {
    width: '100%',
    maxWidth: 360,
    borderRadius: radii.sheet,
    backgroundColor: colors.sheet,
    paddingHorizontal: 18,
    paddingVertical: 18,
    rowGap: 12,
  },
  logoutDialogTitle: {
    color: colors.ink,
  },
  logoutDialogBody: {
    color: colors.ink2,
  },
  logoutDialogOption: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  logoutDialogOptionText: {
    flex: 1,
    color: colors.ink,
  },
  logoutDialogActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    columnGap: 10,
  },
  logoutDialogPressed: {
    opacity: 0.75,
  },
});
