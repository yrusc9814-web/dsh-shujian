/**
 * 书院院长管理页覆盖层（T-M4-B4）。
 *
 * 结构：`SheetLedScreen`（白纸 + 顶栏返回圆键 + 刷新圆键）+ 单个 `ScrollView`；
 * 键盘弹起时按 `keyboardDidShow` 的 `endCoordinates.height` 抬高内容底部内边距，
 * 收起后回到 `insets.bottom + 24`。
 *
 * 覆盖能力（全部对接 `../sync` 既有编排函数，绝不自拼 HTTP / SQL）：
 * 1. 书院概览与兑换防穷举安全锁（可解除熔断，可选同时作废未用邀请码）；
 * 2. 8 位邀请码签发与作废（明文码仅存瞬态内存，显示一次即弃）；
 * 3. 成员管理（代发换机码、移出书院与转让院长的行内二次确认）；
 * 4. 云端书架发布（选择 `.glint.json` 书包并用 `@glint/core` 校验后直传）。
 *
 * 红线：
 * - 明文邀请码 / 换机码绝不落库、不写日志，关闭或再次签发时由组件瞬态 state 丢弃；
 * - 衬线只用于码面与行标题，绝不给 `<SerifText>` 传 fontWeight / fontFamily / fontStyle；
 * - 零阴影、零渐变、零模糊；不嵌套 `Pressable`；单行输入框绝不用原生 `placeholder`；
 * - 所有异步状态更新前检查 mountedRef，错误一律收敛为胶囊提示，绝不抛给渲染。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Keyboard, ScrollView, Share, StyleSheet, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ArrowLeft, RefreshCw, Upload } from 'lucide-react-native';

import { decodeUtf8Bytes } from '@glint/core';

import {
  Chip,
  Hairline,
  KeyCapsule,
  Portrait,
  QuietCapsule,
  RoundKey,
  SectionHead,
  SheetBar,
  SheetLedScreen,
  WashWell,
  showPillToast,
} from '../components';
import { colors, layout, radii, SansText, SerifText } from '../theme';
import { expoSecureSecretStore } from '../ai';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import type { SqliteDriver } from '../db/driver';
import { parseGlintJsonBytes } from '../db/book-importer';
import { pickImportFile } from '../library/file-picker';
import {
  createAdminInvite,
  fetchAdminOverview,
  issueMemberTransferCode,
  readClubMemberProfile,
  readClubServerUrl,
  removeClubMember,
  resetAdminRateLimit,
  revokeAdminInvite,
  transferClubOwnership,
  uploadPackToClub,
  type ClubAdminOverviewResponse,
} from '../sync';
import {
  buildAdminInviteShareMessage,
  describeAdminUploadSuccess,
  parseAdminUploadPack,
  resolveAdminError,
  type AdminErrorInput,
} from './admin-view-model';
import { formatClubCode } from './invite-code';
import {
  INLINE_CONFIRM_RESET_MS,
  buildClubAdminOverviewView,
  describeInlineConfirmLabel,
  formatTransferCodeHint,
  type ClubAdminMemberView,
} from './view-model';

/** 院长管理页覆盖层 props（宿主据此接线，字段名不可更动）。 */
export interface ClubAdminOverlayProps {
  readonly onClose: () => void;
  /** 转让院长成功后触发：宿主更新本地资料并自动关闭管理页回到设置页；本组件内部已调用 updateClubMemberProfileRole。 */
  readonly onOwnershipTransferred?: () => void;
  /** 任意管理动作（上传书包、成员变化、重置熔断等）后回调宿主刷新书房云书包/今日/训练场。 */
  readonly onClubDataChanged?: () => void;
}

/** 瞬态明文邀请码（只存内存，绝不落库）。 */
interface IssuedInviteCode {
  readonly code: string;
  readonly expiresAtMs: number;
  /** 本地配置中的书院服务地址，随邀请码一并展示与分享。 */
  readonly serverUrl: string | null;
}

/** 瞬态明文换机码（只存内存，绝不落库）。 */
interface IssuedTransferCode {
  readonly code: string;
  readonly expiresAtMs: number;
  readonly memberName: string;
}

/** 行内二次确认目标。 */
interface PendingConfirm {
  readonly memberId: string;
  readonly kind: 'remove' | 'transfer';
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

/** 单行备注输入框：标签 + 输入 + 自绘单行占位层（绝不传原生 placeholder）。 */
function NoteField({
  value,
  onChangeText,
  placeholder,
  editable,
}: {
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly placeholder: string;
  readonly editable: boolean;
}): ReactElement {
  const showPlaceholder = value.length === 0 && placeholder.length > 0;
  return (
    <View style={styles.field}>
      <SansText variant="meta" style={styles.fieldLabel}>
        备注（可选）
      </SansText>
      <View style={styles.inputShell}>
        <TextInput
          value={value}
          onChangeText={onChangeText}
          autoCapitalize="none"
          autoCorrect={false}
          multiline={false}
          numberOfLines={1}
          editable={editable}
          accessibilityLabel="邀请码备注"
          maxFontSizeMultiplier={1}
          style={styles.input}
        />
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
    </View>
  );
}

export function ClubAdminOverlay({
  onClose,
  onOwnershipTransferred,
  onClubDataChanged,
}: ClubAdminOverlayProps): ReactElement {
  const insets = useSafeAreaInsets();

  const [driver, setDriver] = useState<SqliteDriver | null>(null);
  const [selfMemberId, setSelfMemberId] = useState('');
  const [overview, setOverview] = useState<ClubAdminOverviewResponse | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  const [noteDraft, setNoteDraft] = useState('');
  const [creatingInvite, setCreatingInvite] = useState(false);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);
  const [issuedCode, setIssuedCode] = useState<IssuedInviteCode | null>(null);

  const [resettingLock, setResettingLock] = useState(false);
  const [revokeOpenInvites, setRevokeOpenInvites] = useState(false);

  const [issuedTransferCode, setIssuedTransferCode] = useState<IssuedTransferCode | null>(null);
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingConfirm | null>(null);

  const [uploadingPack, setUploadingPack] = useState(false);

  const mountedRef = useRef(true);
  const confirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  // 卸载清理：取消行内确认计时器并标记已卸载。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (confirmTimerRef.current !== null) {
        clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
    };
  }, []);

  const clearPendingConfirm = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setPendingAction(null);
  }, []);

  const armPendingConfirm = useCallback((action: PendingConfirm) => {
    if (confirmTimerRef.current !== null) {
      clearTimeout(confirmTimerRef.current);
    }
    setPendingAction(action);
    confirmTimerRef.current = setTimeout(() => {
      confirmTimerRef.current = null;
      if (mountedRef.current) {
        setPendingAction(null);
      }
    }, INLINE_CONFIRM_RESET_MS);
  }, []);

  /** 统一错误处理：会话失效时清空明文码并关闭管理页，其余只弹温和提示。 */
  const handleAdminError = useCallback(
    (error: AdminErrorInput) => {
      if (!mountedRef.current) {
        return;
      }
      const decision = resolveAdminError(error, Date.now());
      showPillToast({ message: decision.message, kind: 'poke' });
      if (decision.sessionInvalid) {
        setIssuedCode(null);
        setIssuedTransferCode(null);
        setPendingAction(null);
        onClose();
      }
    },
    [onClose],
  );

  /** 拉取院长总览：成功写入 state；静默模式下不额外提示普通错误。 */
  const refreshOverview = useCallback(
    async (driverArg: SqliteDriver, silent: boolean): Promise<void> => {
      if (!mountedRef.current) {
        return;
      }
      setRefreshing(true);
      try {
        const result = await fetchAdminOverview(driverArg, expoSecureSecretStore);
        if (!mountedRef.current) {
          return;
        }
        if (result.ok) {
          setOverview(result.data);
          return;
        }
        const decision = resolveAdminError(result, Date.now());
        if (decision.sessionInvalid) {
          showPillToast({ message: decision.message, kind: 'poke' });
          setIssuedCode(null);
          setIssuedTransferCode(null);
          setPendingAction(null);
          onClose();
          return;
        }
        if (!silent) {
          showPillToast({ message: decision.message, kind: 'poke' });
        }
      } catch {
        if (mountedRef.current && !silent) {
          showPillToast({ message: '书院管理数据没能刷新，请稍后再试', kind: 'poke' });
        }
      } finally {
        if (mountedRef.current) {
          setRefreshing(false);
        }
      }
    },
    [onClose],
  );

  // 首屏：解析驱动 → 读本机成员资料 → 拉取一次院长总览。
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
      if (resolved === null) {
        showPillToast({ message: '数据还没准备好，请稍后再试', kind: 'poke' });
        return;
      }
      setDriver(resolved);
      try {
        const profile = await readClubMemberProfile(resolved);
        if (mountedRef.current) {
          setSelfMemberId(profile?.memberId ?? '');
        }
      } catch {
        // 读取本地资料失败不阻塞总览加载：自身标记按空串处理。
      }
      await refreshOverview(resolved, false);
    })();
  }, [refreshOverview]);

  const handleManualRefresh = useCallback(() => {
    if (driver === null || refreshing) {
      return;
    }
    void refreshOverview(driver, false);
  }, [driver, refreshOverview, refreshing]);

  const guardDriver = useCallback((): SqliteDriver | null => {
    if (driver === null) {
      showPillToast({ message: '数据还没准备好，请稍后再试', kind: 'poke' });
      return null;
    }
    return driver;
  }, [driver]);

  // -------------------------------------------------------------------------
  // 解除兑换熔断锁
  // -------------------------------------------------------------------------
  const handleResetRateLimit = useCallback(async () => {
    if (resettingLock) {
      return;
    }
    const activeDriver = guardDriver();
    if (activeDriver === null) {
      return;
    }
    setResettingLock(true);
    try {
      const result = await resetAdminRateLimit(activeDriver, expoSecureSecretStore, {
        revokeOpenInvites,
      });
      if (!mountedRef.current) {
        return;
      }
      if (!result.ok) {
        handleAdminError(result);
        return;
      }
      showPillToast({ message: '已解除兑换熔断锁', kind: 'checkin' });
      onClubDataChanged?.();
      await refreshOverview(activeDriver, true);
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '没能解除兑换熔断锁，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setResettingLock(false);
      }
    }
  }, [guardDriver, handleAdminError, onClubDataChanged, refreshOverview, resettingLock, revokeOpenInvites]);

  // -------------------------------------------------------------------------
  // 邀请码签发 / 作废
  // -------------------------------------------------------------------------
  const handleCreateInvite = useCallback(async () => {
    if (creatingInvite) {
      return;
    }
    const activeDriver = guardDriver();
    if (activeDriver === null) {
      return;
    }
    setCreatingInvite(true);
    try {
      const trimmedNote = noteDraft.trim();
      const result = await createAdminInvite(
        activeDriver,
        expoSecureSecretStore,
        trimmedNote.length > 0 ? { note: trimmedNote } : {},
      );
      if (!mountedRef.current) {
        return;
      }
      if (!result.ok) {
        handleAdminError(result);
        return;
      }
      let serverUrl: string | null = null;
      try {
        serverUrl = await readClubServerUrl(activeDriver);
      } catch {
        // 读本地配置失败不拦截邀请码展示：地址行回落「请向院长确认」。
        serverUrl = null;
      }
      if (!mountedRef.current) {
        return;
      }
      setIssuedCode({
        code: result.data.code,
        expiresAtMs: result.data.expiresAtMs,
        serverUrl,
      });
      setNoteDraft('');
      showPillToast({ message: '已生成新的邀请码', kind: 'checkin' });
      await refreshOverview(activeDriver, true);
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '邀请码没能生成，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setCreatingInvite(false);
      }
    }
  }, [creatingInvite, guardDriver, handleAdminError, noteDraft, refreshOverview]);

  /** 调起系统分享面板发送完整邀请信息（地址 + 8 位码 + 有效期）。 */
  const handleShareInvite = useCallback(async () => {
    if (issuedCode === null) {
      return;
    }
    const message = buildAdminInviteShareMessage({
      serverUrl: issuedCode.serverUrl,
      code: issuedCode.code,
      expiresAtMs: issuedCode.expiresAtMs,
      nowMs: Date.now(),
    });
    try {
      await Share.share({ message });
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '暂时无法调起系统分享', kind: 'poke' });
      }
    }
  }, [issuedCode]);

  const handleRevokeInvite = useCallback(
    async (inviteId: string) => {
      if (revokingInviteId !== null) {
        return;
      }
      const activeDriver = guardDriver();
      if (activeDriver === null) {
        return;
      }
      setRevokingInviteId(inviteId);
      try {
        const result = await revokeAdminInvite(activeDriver, expoSecureSecretStore, inviteId);
        if (!mountedRef.current) {
          return;
        }
        if (!result.ok) {
          handleAdminError(result);
          return;
        }
        showPillToast({ message: '已作废该邀请码', kind: 'checkin' });
        await refreshOverview(activeDriver, true);
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '邀请码没能作废，请稍后再试', kind: 'poke' });
        }
      } finally {
        if (mountedRef.current) {
          setRevokingInviteId(null);
        }
      }
    },
    [guardDriver, handleAdminError, refreshOverview, revokingInviteId],
  );

  // -------------------------------------------------------------------------
  // 成员管理：代发换机码 / 移出 / 转让院长
  // -------------------------------------------------------------------------
  const handleIssueTransferCode = useCallback(
    async (member: ClubAdminMemberView) => {
      if (memberBusyId !== null) {
        return;
      }
      const activeDriver = guardDriver();
      if (activeDriver === null) {
        return;
      }
      clearPendingConfirm();
      setMemberBusyId(member.id);
      try {
        const result = await issueMemberTransferCode(activeDriver, expoSecureSecretStore, member.id);
        if (!mountedRef.current) {
          return;
        }
        if (!result.ok) {
          handleAdminError(result);
          return;
        }
        setIssuedTransferCode({
          code: result.data.code,
          expiresAtMs: result.data.expiresAtMs,
          memberName: member.displayName,
        });
        showPillToast({ message: `已为「${member.displayName}」代发换机码`, kind: 'checkin' });
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '换机码没能生成，请稍后再试', kind: 'poke' });
        }
      } finally {
        if (mountedRef.current) {
          setMemberBusyId(null);
        }
      }
    },
    [clearPendingConfirm, guardDriver, handleAdminError, memberBusyId],
  );

  const runMemberAction = useCallback(
    async (member: ClubAdminMemberView, kind: 'remove' | 'transfer') => {
      if (memberBusyId !== null) {
        return;
      }
      const activeDriver = guardDriver();
      if (activeDriver === null) {
        return;
      }
      clearPendingConfirm();
      setMemberBusyId(member.id);
      try {
        const result =
          kind === 'remove'
            ? await removeClubMember(activeDriver, expoSecureSecretStore, member.id)
            : await transferClubOwnership(activeDriver, expoSecureSecretStore, member.id);
        if (!mountedRef.current) {
          return;
        }
        if (!result.ok) {
          handleAdminError(result);
          return;
        }
        if (kind === 'remove') {
          showPillToast({ message: `已将「${member.displayName}」移出书院`, kind: 'checkin' });
          onClubDataChanged?.();
          await refreshOverview(activeDriver, true);
          return;
        }
        // 转让院长：服务层已把本地 profile 角色降为 member；先回调宿主再关闭管理页。
        showPillToast({ message: `已将院长转让给「${member.displayName}」`, kind: 'checkin' });
        onOwnershipTransferred?.();
        onClubDataChanged?.();
        onClose();
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '操作没有成功，请稍后再试', kind: 'poke' });
        }
      } finally {
        if (mountedRef.current) {
          setMemberBusyId(null);
        }
      }
    },
    [
      clearPendingConfirm,
      guardDriver,
      handleAdminError,
      memberBusyId,
      onClubDataChanged,
      onClose,
      onOwnershipTransferred,
      refreshOverview,
    ],
  );

  const handleMemberActionPress = useCallback(
    (member: ClubAdminMemberView, kind: 'remove' | 'transfer') => {
      if (memberBusyId !== null) {
        return;
      }
      if (pendingAction !== null && pendingAction.memberId === member.id && pendingAction.kind === kind) {
        void runMemberAction(member, kind);
        return;
      }
      armPendingConfirm({ memberId: member.id, kind });
    },
    [armPendingConfirm, memberBusyId, pendingAction, runMemberAction],
  );

  // -------------------------------------------------------------------------
  // 云端书架发布：选择 `.glint.json` → 校验 → 原文直传
  // -------------------------------------------------------------------------
  const handleUploadPack = useCallback(async () => {
    if (uploadingPack) {
      return;
    }
    setUploadingPack(true);
    try {
      const picked = await pickImportFile('pack');
      if (!mountedRef.current) {
        return;
      }
      if (picked.kind === 'cancelled') {
        return;
      }
      if (picked.kind === 'too_large') {
        showPillToast({ message: '文件过大，请选择不超过 25MB 的书包文件', kind: 'poke' });
        return;
      }
      if (picked.kind === 'read_failed') {
        showPillToast({ message: '文件读取失败，请重新选择', kind: 'poke' });
        return;
      }
      let rawPack: unknown;
      try {
        rawPack = parseGlintJsonBytes(picked.bytes);
      } catch {
        showPillToast({ message: '文件内容不符合书包格式', kind: 'poke' });
        return;
      }
      const meta = parseAdminUploadPack(rawPack);
      if (meta === null) {
        showPillToast({ message: '文件内容不符合书包格式', kind: 'poke' });
        return;
      }
      let rawText: string;
      try {
        rawText = decodeUtf8Bytes(picked.bytes);
      } catch {
        showPillToast({ message: '文件读取失败，请重新选择', kind: 'poke' });
        return;
      }
      const activeDriver = guardDriver();
      if (activeDriver === null) {
        return;
      }
      const result = await uploadPackToClub(activeDriver, expoSecureSecretStore, {
        packId: meta.packId,
        rawText,
      });
      if (!mountedRef.current) {
        return;
      }
      if (!result.ok) {
        handleAdminError(result);
        return;
      }
      showPillToast({
        message: describeAdminUploadSuccess(meta.title, result.data.entry.packVersion),
        kind: 'checkin',
      });
      onClubDataChanged?.();
    } catch {
      if (mountedRef.current) {
        showPillToast({ message: '上传没有成功，请稍后再试', kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setUploadingPack(false);
      }
    }
  }, [guardDriver, handleAdminError, onClubDataChanged, uploadingPack]);

  const overviewView = useMemo(
    () =>
      overview === null
        ? null
        : buildClubAdminOverviewView(overview, { selfMemberId, nowMs: Date.now() }),
    [overview, selfMemberId],
  );

  const nowMs = Date.now();

  return (
    <SheetLedScreen
      contentPadding="feed"
      bottomGap={0}
      statusBarStyle={null}
      sheetBar={
        <SheetBar
          title="书院管理"
          mark={
            <View style={styles.barMark}>
              <RoundKey icon={ArrowLeft} accessibilityLabel="返回设置" onPress={onClose} />
            </View>
          }
          trailing={
            <RoundKey
              icon={RefreshCw}
              accessibilityLabel="刷新书院管理数据"
              onPress={handleManualRefresh}
            />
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
        {/* 瞬态明文码区：仅本次显示，关闭或再次签发即覆盖 */}
        {issuedCode !== null ? (
          <WashWell style={styles.codeWell}>
            <View style={styles.codeHead}>
              <SansText variant="meta" style={styles.wellLabel}>
                新邀请码
              </SansText>
              <QuietCapsule
                label="隐藏"
                size="small"
                style={styles.wellCapsule}
                onPress={() => {
                  setIssuedCode(null);
                }}
              />
            </View>
            <SansText selectable style={styles.inviteShareBlock}>
              {buildAdminInviteShareMessage({
                serverUrl: issuedCode.serverUrl,
                code: issuedCode.code,
                expiresAtMs: issuedCode.expiresAtMs,
                nowMs,
              })}
            </SansText>
            <SansText variant="caption" style={styles.wellHint}>
              仅本次显示，关闭后仅存哈希
            </SansText>
            <QuietCapsule
              label="分享邀请信息"
              size="small"
              style={[styles.inviteShareAction, styles.wellCapsule]}
              onPress={() => {
                void handleShareInvite();
              }}
            />
          </WashWell>
        ) : null}

        {issuedTransferCode !== null ? (
          <WashWell style={styles.codeWell}>
            <View style={styles.codeHead}>
              <SansText variant="meta" style={styles.wellLabel}>
                {`${issuedTransferCode.memberName} 的换机码`}
              </SansText>
              <QuietCapsule
                label="隐藏"
                size="small"
                style={styles.wellCapsule}
                onPress={() => {
                  setIssuedTransferCode(null);
                }}
              />
            </View>
            <SerifText selectable style={styles.codeGlyph}>
              {formatClubCode(issuedTransferCode.code)}
            </SerifText>
            <SansText variant="meta" style={styles.wellCopy}>
              {formatTransferCodeHint(issuedTransferCode.expiresAtMs, nowMs)}
            </SansText>
            <SansText variant="caption" style={styles.wellHint}>
              仅本次显示，关闭后失效
            </SansText>
          </WashWell>
        ) : null}

        {/* 1. 书院概览与防穷举安全锁 */}
        <SectionHead title="书院概览" subtitle="成员配额与兑换防穷举状态。" />
        <View style={styles.sectionBody}>
          {overviewView !== null ? (
            <>
              <SansText variant="body" style={styles.overviewLine}>
                {`活跃成员 ${overviewView.memberQuotaLabel}`}
              </SansText>
              <SansText variant="meta" style={styles.overviewLine}>
                {`近 1 小时兑换失败 ${overviewView.windowFailureCount} 次`}
              </SansText>
              {overviewView.lock.locked ? (
                <WashWell style={styles.lockWell}>
                  <SansText variant="meta" style={styles.lockCopy}>
                    {overviewView.lock.message}
                  </SansText>
                  <View style={styles.chipRow}>
                    <Chip
                      label="同时作废未用邀请码"
                      selected={revokeOpenInvites}
                      onPress={() => {
                        setRevokeOpenInvites((current) => !current);
                      }}
                    />
                  </View>
                  <QuietCapsule
                    label={resettingLock ? '正在解除…' : '解除兑换熔断锁'}
                    size="small"
                    style={[styles.lockAction, styles.wellCapsule]}
                    onPress={() => {
                      void handleResetRateLimit();
                    }}
                    disabled={resettingLock}
                  />
                </WashWell>
              ) : null}
            </>
          ) : (
            <SansText variant="meta" style={styles.placeholderCopy}>
              {refreshing ? '正在加载书院管理数据…' : '书院管理数据尚未加载，请点击右上角刷新'}
            </SansText>
          )}
        </View>

        <Hairline style={styles.sectionDivider} />

        {/* 2. 邀请码管理 */}
        <SectionHead
          title="邀请码"
          subtitle="生成 24 小时有效的 8 位邀请码，新书友凭码加入书院。"
        />
        <View style={styles.sectionBody}>
          <NoteField
            value={noteDraft}
            onChangeText={setNoteDraft}
            placeholder="给表妹"
            editable={!creatingInvite}
          />
          <KeyCapsule
            label={creatingInvite ? '正在生成…' : '生成 24 小时邀请码'}
            style={styles.inviteKey}
            onPress={() => {
              void handleCreateInvite();
            }}
            disabled={creatingInvite}
          />
          <View style={styles.inviteList}>
            {overviewView === null ? null : overviewView.invites.length === 0 ? (
              <SansText variant="meta" style={styles.emptyCopy}>
                当前没有未使用的邀请码
              </SansText>
            ) : (
              overviewView.invites.map((invite) => (
                <View key={invite.id} style={styles.inviteRow}>
                  <View style={styles.inviteText}>
                    <SerifText numberOfLines={1} style={styles.inviteNote}>
                      {invite.noteLabel}
                    </SerifText>
                    <SansText variant="meta" numberOfLines={1} style={styles.inviteMeta}>
                      {invite.expiryLabel}
                    </SansText>
                  </View>
                  <QuietCapsule
                    label={revokingInviteId === invite.id ? '正在作废…' : '作废'}
                    size="small"
                    onPress={() => {
                      void handleRevokeInvite(invite.id);
                    }}
                    disabled={revokingInviteId !== null}
                  />
                </View>
              ))
            )}
          </View>
        </View>

        <Hairline style={styles.sectionDivider} />

        {/* 3. 成员管理 */}
        <SectionHead
          title="成员管理"
          subtitle="代发换机码；移出或转让院长需再次点击确认。"
        />
        <View style={styles.sectionBody}>
          {overviewView === null ? (
            <SansText variant="meta" style={styles.placeholderCopy}>
              正在准备成员列表…
            </SansText>
          ) : overviewView.activeMembers.length === 0 ? (
            <SansText variant="meta" style={styles.emptyCopy}>
              当前没有活跃成员
            </SansText>
          ) : (
            overviewView.activeMembers.map((member) => {
              const pendingRemove =
                pendingAction !== null &&
                pendingAction.memberId === member.id &&
                pendingAction.kind === 'remove';
              const pendingTransfer =
                pendingAction !== null &&
                pendingAction.memberId === member.id &&
                pendingAction.kind === 'transfer';
              const hasPendingForMember = pendingRemove || pendingTransfer;
              const busy = memberBusyId !== null;
              const issuing = memberBusyId === member.id;
              return (
                <View key={member.id} style={styles.memberCard}>
                  <View style={styles.memberHead}>
                    <Portrait name={member.displayName} hue={member.hue} size={36} />
                    <View style={styles.memberText}>
                      <View style={styles.memberNameRow}>
                        <SerifText numberOfLines={1} style={styles.memberName}>
                          {member.displayName}
                        </SerifText>
                        {member.isSelf ? (
                          <SansText variant="caption" style={styles.selfTag}>
                            （我）
                          </SansText>
                        ) : null}
                      </View>
                      <SansText variant="meta" numberOfLines={1} style={styles.memberMeta}>
                        {`${member.roleLabel} · ${member.sessionLabel}`}
                      </SansText>
                    </View>
                  </View>
                  <View style={styles.memberActions}>
                    <QuietCapsule
                      label="代发换机码"
                      size="small"
                      onPress={() => {
                        void handleIssueTransferCode(member);
                      }}
                      disabled={busy}
                    />
                    {member.removable ? (
                      <QuietCapsule
                        label={describeInlineConfirmLabel('remove', pendingRemove)}
                        size="small"
                        onPress={() => {
                          handleMemberActionPress(member, 'remove');
                        }}
                        disabled={busy}
                      />
                    ) : null}
                    {member.transferable ? (
                      <QuietCapsule
                        label={describeInlineConfirmLabel('transfer', pendingTransfer)}
                        size="small"
                        onPress={() => {
                          handleMemberActionPress(member, 'transfer');
                        }}
                        disabled={busy}
                      />
                    ) : null}
                    {hasPendingForMember ? (
                      <QuietCapsule
                        label="取消"
                        size="small"
                        onPress={clearPendingConfirm}
                      />
                    ) : null}
                    {issuing ? (
                      <SansText variant="caption" style={styles.inlineStatus}>
                        正在处理…
                      </SansText>
                    ) : null}
                  </View>
                </View>
              );
            })
          )}
        </View>

        <Hairline style={styles.sectionDivider} />

        {/* 4. 云端书架发布 */}
        <SectionHead
          title="云端书架发布"
          subtitle="选择本机 .glint.json 书包，校验后发布到书院云端。"
        />
        <View style={styles.sectionBody}>
          <KeyCapsule
            label={uploadingPack ? '正在发布…' : '上传 .glint.json 书包到书院云端'}
            onPress={() => {
              void handleUploadPack();
            }}
            disabled={uploadingPack}
          />
          <View style={styles.uploadNoteRow}>
            <Upload size={14} strokeWidth={1.8} color={colors.ink3} />
            <SansText variant="caption" style={styles.uploadNote}>
              云端已有更高版本时不会覆盖，文件不超过 25MB。
            </SansText>
          </View>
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
  codeWell: {
    padding: 16,
    marginBottom: 20,
  },
  wellCapsule: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  codeHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  wellLabel: {
    color: colors.ink2,
  },
  codeGlyph: {
    marginTop: 6,
    fontSize: 30,
    lineHeight: 38,
    color: colors.ink,
  },
  wellCopy: {
    marginTop: 4,
    color: colors.ink2,
  },
  inviteShareBlock: {
    marginTop: 8,
    color: colors.ink,
    fontSize: 14,
    lineHeight: 21,
  },
  inviteShareAction: {
    marginTop: 12,
    alignSelf: 'flex-start',
  },
  wellHint: {
    marginTop: 6,
    color: colors.warning,
  },
  overviewLine: {
    color: colors.ink,
  },
  lockWell: {
    marginTop: 12,
    padding: 14,
  },
  lockCopy: {
    color: colors.ink2,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 8,
    rowGap: 8,
    marginTop: 10,
  },
  lockAction: {
    marginTop: 12,
    alignSelf: 'flex-start',
  },
  field: {
    marginTop: 4,
  },
  fieldLabel: {
    marginBottom: 6,
    color: colors.ink2,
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
  inviteKey: {
    marginTop: 12,
    alignSelf: 'stretch',
  },
  inviteList: {
    marginTop: 14,
  },
  inviteRow: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline,
  },
  inviteText: {
    flex: 1,
    minWidth: 0,
  },
  inviteNote: {
    fontSize: 15,
    lineHeight: 20,
    color: colors.ink,
  },
  inviteMeta: {
    marginTop: 2,
    color: colors.ink2,
  },
  emptyCopy: {
    color: colors.ink3,
  },
  placeholderCopy: {
    color: colors.ink3,
  },
  memberCard: {
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.hairline,
  },
  memberHead: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  memberText: {
    flex: 1,
    minWidth: 0,
  },
  memberNameRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  memberName: {
    flexShrink: 1,
    fontSize: 15,
    lineHeight: 20,
    color: colors.ink,
  },
  selfTag: {
    color: colors.ink3,
  },
  memberMeta: {
    marginTop: 2,
    color: colors.ink2,
  },
  memberActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 8,
    rowGap: 8,
    marginTop: 10,
    paddingLeft: 46,
  },
  inlineStatus: {
    color: colors.ink3,
  },
  uploadNoteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
    marginTop: 10,
  },
  uploadNote: {
    flex: 1,
    color: colors.ink3,
  },
});
