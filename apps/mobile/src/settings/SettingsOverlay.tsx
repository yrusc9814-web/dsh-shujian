/**
 * 设置页覆盖层（VAN-247）：AI 伴读与简评 / 每日学习提醒 / 单机与书院同步状态。
 *
 * 结构：`SheetLedScreen`（白纸 + 顶栏返回圆键）+ 单个 `ScrollView`；
 * 键盘弹起时按 `keyboardDidShow` 的 `endCoordinates.height` 抬高内容底部内边距，
 * 收起后回到 `insets.bottom + 24`，保证输入框与底部按钮永不被键盘遮挡。
 *
 * 红线：
 * - API Key 输入框初始值恒为空串，绝不预填明文；密钥只经 `saveAiSettings` 进入安全存储；
 * - 衬线只用于时间数字与行标题，绝不给 `<SerifText>` 传 fontWeight / fontFamily / fontStyle；
 * - 零阴影、零渐变、零模糊；不嵌套 `Pressable`；
 * - 任何数据库 / 通知异常都收敛为温和文案与胶囊提示，绝不让设置页崩溃。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { AppState, Keyboard, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowLeft } from 'lucide-react-native';

import type { AiProvider } from '@glint/core';

import {
  Chip,
  Hairline,
  KeyCapsule,
  QuietCapsule,
  RoundKey,
  SectionHead,
  SheetBar,
  SheetLedScreen,
  StateRow,
  WashWell,
  showPillToast,
} from '../components';
import { colors, layout, radii, SansText, SerifText } from '../theme';
import { DEFAULT_AI_PROVIDER, expoSecureSecretStore, readPublicAiSettings, saveAiSettings } from '../ai';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import { readLocalSyncStatus } from '../db/today-store';
import type { LocalSyncStatus } from '../db/today-store';
import { createExpoNotificationScheduler } from './expo-notification-port';
import {
  disableDailyReminder,
  enableDailyReminder,
  openReminderSystemSettings,
  readDailyReminderConfig,
} from './reminder-service';
import {
  REMINDER_TIME_PRESETS,
  buildAiProviderChips,
  formatReminderTime,
  isReminderPresetSelected,
  maskStoredApiKey,
  permissionGuidanceCopy,
  placeholderBaseUrl,
  placeholderModel,
  shiftReminderTime,
  summarizeSyncStatus,
} from './view-model';

/** 覆盖层 props（宿主据此接线，字段名不可更动）。 */
export interface SettingsOverlayProps {
  readonly onClose: () => void;
  /** 保存配置 / 清除密钥成功后回调当前 hasApiKey。 */
  readonly onAiSettingsChanged?: (hasApiKey: boolean) => void;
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

/** 单行输入框（标签 + 输入 + 说明），三处 AI 字段共用同一视觉口径。 */
function SettingsField({
  label,
  hint,
  value,
  onChangeText,
  placeholder,
  accessibilityLabel,
  secureTextEntry = false,
  editable,
}: {
  readonly label: string;
  readonly hint: string;
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly placeholder: string;
  readonly accessibilityLabel: string;
  readonly secureTextEntry?: boolean;
  readonly editable: boolean;
}): ReactElement {
  const showPlaceholder = value.length === 0 && placeholder.length > 0;
  return (
    <View style={styles.field}>
      <SansText variant="meta" style={styles.fieldLabel}>
        {label}
      </SansText>
      <View style={styles.inputShell}>
        <TextInput
          value={value}
          onChangeText={onChangeText}
          autoCapitalize="none"
          autoCorrect={false}
          multiline={false}
          numberOfLines={1}
          secureTextEntry={secureTextEntry}
          editable={editable}
          accessibilityLabel={accessibilityLabel}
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
      <SansText variant="caption" style={styles.fieldHint}>
        {hint}
      </SansText>
    </View>
  );
}

export function SettingsOverlay({
  onClose,
  onAiSettingsChanged,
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

  const [reminderEnabled, setReminderEnabled] = useState(false);
  const [reminderHour, setReminderHour] = useState(20);
  const [reminderMinute, setReminderMinute] = useState(30);
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [reminderBusy, setReminderBusy] = useState(false);

  const [syncStatus, setSyncStatus] = useState<LocalSyncStatus | null>(null);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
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
  /** 同上：用户动过提醒开关 / 时间控件后，回填不再覆盖时间草稿。 */
  const reminderEditedRef = useRef(false);
  /** 提醒开关的最新镜像：AppState 复查权限回调需要读实时值（不随订阅重建）。 */
  const reminderEnabledRef = useRef(false);

  /** 用户对某个 AI 字段的编辑：只标记该字段为脏输入（其余字段仍可回填）。 */
  const markAiFieldEdited = useCallback((field: 'provider' | 'baseUrl' | 'model') => {
    editedFieldsRef.current[field] = true;
  }, []);
  /** 用户对提醒控件的任意操作：标记脏输入。 */
  const markReminderEdited = useCallback(() => {
    reminderEditedRef.current = true;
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

  // 键盘高度：弹起时按实际高度抬高滚动内容底部，卸载时移除两个订阅。
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      setKeyboardHeight(Math.max(0, Math.round(event.endCoordinates.height)));
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setKeyboardHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  // 首屏加载：驱动 → AI 配置 → 提醒配置 → 同步状态。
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
    })();
    return () => {
      mountedRef.current = false;
    };
  }, [port, updateReminderEnabled]);

  /**
   * M-17 / R-N03：从系统通知设置页切回前台时重查权限（双向同步）。
   *
   * - 系统已允许 → 引导块自动消失；
   * - 提醒开关仍开着但系统权限被收回（用户去系统设置里关了通知）→ 同步把
   *   `permissionDenied` 置真，绝不让界面假装提醒还在正常送达。
   */
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active' || !mountedRef.current) {
        return;
      }
      void port
        .getPermissionStatus()
        .then((status) => {
          if (!mountedRef.current) {
            return;
          }
          if (status === 'granted') {
            setPermissionDenied(false);
            return;
          }
          if (reminderEnabledRef.current) {
            setPermissionDenied(true);
          }
        })
        .catch(() => {
          // 查询失败保持现状：不清除引导，也绝不误判为已授权。
        });
    });
    return () => {
      subscription.remove();
    };
  }, [port]);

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
      showPillToast({ message: '已清除本机安全存储中的密钥', kind: 'checkin' });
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

  const handleOpenSystemSettings = useCallback(async () => {
    const opened = await openReminderSystemSettings(port);
    if (!opened) {
      showPillToast({ message: '没能打开系统设置，请手动在系统设置中允许通知', kind: 'poke' });
    }
  }, [port]);

  const aiReady = driverReady && driver !== null && aiHydrated;
  const reminderReady = driverReady && driver !== null;
  const syncSummary = summarizeSyncStatus({
    pendingOutboxCount: syncStatus?.pendingOutboxCount ?? 0,
    ackedEventCount: syncStatus?.ackedEventCount ?? 0,
    clientInstallId: syncStatus?.clientInstallId ?? '',
  });

  return (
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
        style={styles.scroll}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: keyboardHeight > 0 ? keyboardHeight + 24 : insets.bottom + 24 },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {/* 1. AI 伴读与简评 */}
        <SectionHead title="AI 伴读与简评" subtitle="密钥只存进系统安全存储，SQLite 零明文。" />
        <View style={styles.sectionBody}>
          <SansText variant="meta" style={styles.statusLine}>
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
              <KeyCapsule
                label={savingAi ? '保存中…' : '保存配置'}
                onPress={() => {
                  void handleSaveAi();
                }}
                disabled={savingAi || clearingKey}
              />
              <QuietCapsule
                label="清除密钥"
                size="small"
                style={styles.clearKey}
                onPress={() => {
                  void handleClearKey();
                }}
                disabled={savingAi || clearingKey}
              />
            </>
          ) : (
            <>
              <SansText variant="meta" style={styles.placeholderCopy}>
                {driverReady ? '本机数据库正在准备，请稍后再试' : '正在准备本机数据库…'}
              </SansText>
              <KeyCapsule label="保存配置" onPress={() => {}} disabled />
              <QuietCapsule label="清除密钥" size="small" style={styles.clearKey} onPress={() => {}} disabled />
            </>
          )}
        </View>

        <Hairline style={styles.sectionDivider} />

        {/* 2. 每日学习提醒 */}
        <SectionHead title="每日学习提醒" subtitle="只在本机触发，不需要登录或联网。" />
        <View style={styles.sectionBody}>
          <View style={styles.reminderHead}>
            <SerifText style={styles.reminderTime}>
              {formatReminderTime(reminderHour, reminderMinute)}
            </SerifText>
            <Chip
              label={reminderEnabled ? '已开启' : '已关闭'}
              selected={reminderEnabled}
              onPress={() => {
                void handleToggleReminder();
              }}
            />
          </View>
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
          {permissionDenied ? (
            <WashWell style={styles.permissionWell}>
              <SansText variant="meta" style={styles.permissionCopy}>
                {permissionGuidanceCopy()}
              </SansText>
              <QuietCapsule
                label="打开系统通知设置"
                size="small"
                style={styles.permissionKey}
                onPress={() => {
                  void handleOpenSystemSettings();
                }}
              />
            </WashWell>
          ) : null}
          {reminderReady ? null : (
            <SansText variant="meta" style={styles.placeholderCopy}>
              {driverReady ? '本机数据库正在准备，请稍后再试' : '正在准备本机数据库…'}
            </SansText>
          )}
        </View>

        <Hairline style={styles.sectionDivider} />

        {/* 3. 单机与书院同步状态 */}
        <SectionHead title="单机与书院同步状态" />
        <View style={styles.sectionBody}>
          <StateRow title="同步模式" meta={syncSummary.modeLabel} />
          <StateRow title="待同步队列" meta={syncSummary.queueLabel} />
          <StateRow
            title="本机设备"
            meta={syncSummary.deviceShortId}
            showDivider={false}
          />
          <SansText variant="caption" style={styles.syncFootnote}>
            无需登录即可完整使用全部离线阅读与训练功能。
          </SansText>
        </View>
      </ScrollView>
    </SheetLedScreen>
  );
}

const styles = StyleSheet.create({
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
    marginTop: 10,
    alignSelf: 'flex-start',
  },
  placeholderCopy: {
    marginTop: 12,
    color: colors.ink3,
  },
  reminderHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  reminderTime: {
    fontSize: 34,
    lineHeight: 40,
    color: colors.ink,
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
});
