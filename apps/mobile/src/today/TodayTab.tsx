/**
 * 今日页主视图（VAN-247 / T-M5-UX2）。
 *
 * 视觉骨架：SplitScreen 台呢标题 + 三列数字，下方白纸只放三条主线——
 * 「每日一句」（静态金句卡 + 换一条 + 爱心）/「继续读」（续读、小测与读书打卡）/
 * 「今日小目标」（三项只读完成态）。
 *
 * T-M5-UX2 入口精简：
 * - 首屏可点击入口控制在约 8 个：我的金句、设置、换一条、爱心、继续读、
 *   5 题小测、打卡保存、我的打卡回看；
 * - 去掉「展开灵感卡」「跳原文查阅」「查看《…》」「再记一条」等重复入口；
 * - 今日小目标只显示完成状态，不再做成跳转入口；
 * - 加载中显示「加载中…」，绝不先闪一下空状态。
 *
 * 设计红线：
 * - 零头像墙 / 积分榜 / 亲友动态流 / 书架网格 / 旧静态待办夹具；
 * - 零阴影、零渐变、零模糊；可点元素热区 ≥ 48dp，绝不嵌套 Pressable；
 * - 所有文案来自 `view-model` 纯函数，数据来自 `useToday` 真实快照。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Keyboard, Pressable, ScrollView, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Settings } from 'lucide-react-native';

import {
  CheckRing,
  FeltTitleBlock,
  FigureTrio,
  Hairline,
  HeartParticleSprayBurst,
  KeyCapsule,
  ProgressLine,
  QuietCapsule,
  RoundKey,
  SectionHead,
  SplitScreen,
  StateRow,
  TextLink,
  WashWell,
  showPillToast,
} from '../components';
import { useKeyboardAvoidScroll } from '../components/use-keyboard-avoid-scroll';
import { colors, SansText, SerifText } from '../theme';
import { CheckinHistoryPanel } from './CheckinHistoryPanel';
import {
  buildActionRows,
  buildCheckinHistoryRows,
  buildCheckinSubmitRequest,
  buildCumulativeLine,
  buildFigureItems,
  buildInspirationBody,
  buildInspirationTitle,
  buildPrimaryCta,
  buildSecondaryCta,
  buildTodaySubtitle,
  canRotateInspiration,
  type CheckinShareChoice,
} from './view-model';
import { useToday } from './use-today';

/** 今日页宿主 props。 */
export interface TodayTabProps {
  readonly onOpenReader: (request: {
    readonly bookId: string;
    readonly kind: 'continue' | 'chapter' | 'evidence';
    readonly chapterIndex?: number;
    readonly paragraphIndex?: number;
    readonly quote?: string;
    readonly returnLabel?: string;
  }) => void;
  readonly onOpenPractice: (mode: 'quick' | 'review') => void;
  readonly onOpenFavorites: () => void;
  readonly onOpenSettings: () => void;
  /**
   * 保存一次读书打卡（E 组）：
   * 已加入书院时由今日页显式传 `{ sharedToClub: !onlyMe }`；
   * 未加入书院时传 `undefined`，由数据层默认保存为「仅自己可见」。
   */
  readonly onSaveCheckin: (
    note: string,
    shareChoice: CheckinShareChoice | undefined,
    bookId: string | null,
  ) => Promise<boolean>;
  /** 宿主数据版本号：阅读器关闭 / 训练落库后递增，驱动今日页重读本机快照。 */
  readonly refreshToken?: number;
  /** 今日页任一动作成功落库后回调（宿主刷新书架与详情统计）。 */
  readonly onDataChanged?: () => void;
  /** 内联面板展开 / 收起状态回传（宿主接入返回键优先级：问题 9）。 */
  readonly onCheckinExpandedChange?: (expanded: boolean) => void;
  /** 宿主请求收起内联打卡面板的令牌：递增即收起并收键盘。 */
  readonly closeCheckinToken?: number;
}

/** 三列数字的加载占位：label 与 ready 态完全一致，只把数字换成破折号。 */
const PLACEHOLDER_FIGURES = [
  { value: '—', unit: '天', label: '连续学习' },
  { value: '—', unit: '分', label: '本周积分' },
  { value: '—', unit: '道', label: '到期复习' },
] as const;

/** 打卡速记输入自动长高的上下限（dp）：超过上限后内部滚动。 */
const CHECKIN_GROW_LIMITS = { min: 36, max: 120 } as const;

/** 内容高度钳制到 [min, max]；非法值回落 min。 */
function clampGrowHeight(contentHeight: number, limits: { min: number; max: number }): number {
  if (!Number.isFinite(contentHeight)) {
    return limits.min;
  }
  return Math.min(limits.max, Math.max(limits.min, contentHeight));
}

/** 内部：读书打卡速记（多行输入 + 仅自己可见开关 + 保存键）。 */
function CheckinComposer({
  draft,
  onChangeDraft,
  onSubmit,
  busy,
  onlyMe,
  showShareToggle,
  onToggleOnlyMe,
  inputRef,
  submitRef,
  onInputFocus,
  onInputBlur,
}: {
  readonly draft: string;
  readonly onChangeDraft: (next: string) => void;
  readonly onSubmit: () => void;
  readonly busy: boolean;
  /** 是否打开「仅自己可见」（只在已加入书院时可用）。 */
  readonly onlyMe: boolean;
  /** 已加入书院才显示可见性开关；未加入书院时完全不出现。 */
  readonly showShareToggle: boolean;
  readonly onToggleOnlyMe: () => void;
  /** 速记输入框 ref：键盘避让测量其顶边，确保不被滚出视口顶部。 */
  readonly inputRef: RefObject<TextInput | null>;
  /** 提交按钮外层 View ref：键盘避让以其底边为锚点精确滚动。 */
  readonly submitRef: RefObject<View | null>;
  /** 输入框聚焦 / 失焦：登记与清理当前避让目标。 */
  readonly onInputFocus: (input: RefObject<TextInput | null>) => void;
  readonly onInputBlur: (input: RefObject<TextInput | null>) => void;
}): React.JSX.Element {
  const empty = draft.trim().length === 0;
  const [height, setHeight] = useState<number>(CHECKIN_GROW_LIMITS.min);
  return (
    <WashWell style={{ marginTop: 10, paddingHorizontal: 12, paddingVertical: 10 }}>
      <TextInput
        ref={inputRef}
        value={draft}
        onChangeText={onChangeDraft}
        multiline
        onFocus={() => onInputFocus(inputRef)}
        onBlur={() => onInputBlur(inputRef)}
        placeholder="今天把书里哪句话落到了哪件小事上？"
        placeholderTextColor={colors.ink3}
        accessibilityLabel="读书打卡速记"
        onContentSizeChange={(event) => {
          setHeight(clampGrowHeight(event.nativeEvent.contentSize.height, CHECKIN_GROW_LIMITS));
        }}
        style={{
          // 多行自动长高（上限 120dp 后内部滚动）：长文字也能看到自己打了什么。
          height: height,
          fontSize: 13.5,
          lineHeight: 20,
          color: colors.ink,
        }}
      />
      {showShareToggle ? (
        <Pressable
          onPress={onToggleOnlyMe}
          accessibilityRole="switch"
          accessibilityLabel="仅自己可见"
          accessibilityState={{ checked: onlyMe }}
          style={({ pressed }) => [
            {
              minHeight: 48,
              marginTop: 4,
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              columnGap: 12,
              opacity: pressed ? 0.7 : 1,
            },
          ]}
        >
          <View style={{ flex: 1 }}>
            <SansText variant="caption" style={{ color: colors.ink }}>
              仅自己可见
            </SansText>
            <SansText variant="caption" style={{ marginTop: 2, color: colors.ink3 }}>
              {onlyMe ? '这条打卡只有自己看得到' : '关闭时打卡会分享给书院书友'}
            </SansText>
          </View>
          <View
            style={{
              width: 40,
              height: 24,
              borderRadius: 12,
              padding: 2,
              justifyContent: 'center',
              alignItems: onlyMe ? 'flex-end' : 'flex-start',
              backgroundColor: onlyMe ? colors.ink : colors.hairline,
            }}
          >
            <View
              style={{
                width: 20,
                height: 20,
                borderRadius: 10,
                backgroundColor: colors.sheet,
              }}
            />
          </View>
        </Pressable>
      ) : null}
      <View ref={submitRef} collapsable={false} style={{ marginTop: 10, alignSelf: 'flex-start' }}>
        <KeyCapsule
          size="small"
          label="保存打卡"
          disabled={busy}
          onPress={onSubmit}
          accessibilityLabel={empty ? '先写一句再保存' : '保存打卡'}
        />
      </View>
    </WashWell>
  );
}

/** 今日页：真实本机数据驱动的三条主线。 */
export function TodayTab({
  onOpenReader,
  onOpenPractice,
  onOpenFavorites,
  onOpenSettings,
  onSaveCheckin,
  refreshToken,
  onDataChanged,
  onCheckinExpandedChange,
  closeCheckinToken,
}: TodayTabProps): React.JSX.Element {
  const insets = useSafeAreaInsets();
  /** 宿主回调走 ref：`useToday` 的 options 保持稳定引用，避免每次渲染重订阅。 */
  const onDataChangedRef = useRef<(() => void) | null>(null);
  onDataChangedRef.current = onDataChanged ?? null;
  const handleChanged = useCallback(() => {
    // 今日页自身落库后已重取；这里只让宿主同步书架 / 详情统计。
    onDataChangedRef.current?.();
  }, []);

  const controller = useToday({
    onChanged: handleChanged,
    ...(refreshToken === undefined ? {} : { refreshToken }),
  });
  const {
    snapshot,
    status,
    errorMessage,
    busy,
    joinedClub,
    checkinHistory,
    checkinHistoryStatus,
  } = controller;

  const [checkinDraft, setCheckinDraft] = useState('');
  /** 打卡可见性开关：默认关 = 共享给书友；打开 = 仅自己可见。 */
  const [onlyMe, setOnlyMe] = useState(false);
  const [checkinBusy, setCheckinBusy] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  /** 打卡速记输入框 ref：键盘避让时限制滚动上限，避免把输入框顶出视口。 */
  const checkinInputRef = useRef<TextInput | null>(null);

  /** 内联打卡面板展开态回传给宿主（返回键优先级：问题 9）。 */
  const onCheckinExpandedChangeRef = useRef(onCheckinExpandedChange);
  onCheckinExpandedChangeRef.current = onCheckinExpandedChange;
  useEffect(() => {
    onCheckinExpandedChangeRef.current?.(historyOpen);
  }, [historyOpen]);
  useEffect(
    () => () => {
      onCheckinExpandedChangeRef.current?.(false);
    },
    [],
  );
  /** 宿主请求收起内联打卡面板（返回键：先收键盘与回看面板）。 */
  useEffect(() => {
    if (closeCheckinToken === undefined || closeCheckinToken <= 0) {
      return;
    }
    Keyboard.dismiss();
    setHistoryOpen(false);
  }, [closeCheckinToken]);
  /** 未加入书院时开关不显示，也不保留上次打开状态，避免再次入院时默认「仅自己可见」。 */
  useEffect(() => {
    if (!joinedClub) {
      setOnlyMe(false);
    }
  }, [joinedClub]);

  /**
   * 键盘避让：以打卡表单最下方的「保存打卡」按钮为锚点，测量按钮底边与聚焦输入框顶边，
   * 精确滚到按钮底边位于键盘顶上方 16dp；不再把很长的今日页整页滚到底。
   */
  const {
    keyboardHeight,
    scrollRef,
    targetRef: checkinSubmitRef,
    onInputFocus,
    onInputBlur,
    onScroll: handleScroll,
    onLayout: handleScrollLayout,
    onContentSizeChange: handleScrollContentSizeChange,
  } = useKeyboardAvoidScroll({ bottomInset: insets.bottom });

  const inspiration = snapshot?.inspiration ?? null;
  const recommendation = snapshot?.recommendation ?? null;
  const favoriteCount = snapshot?.cumulative.favoriteHighlightCount ?? 0;

  const figures = useMemo(
    () => (snapshot === null ? PLACEHOLDER_FIGURES : buildFigureItems(snapshot)),
    [snapshot],
  );

  const subtitle = useMemo(() => {
    if (snapshot === null) {
      return undefined;
    }
    return buildTodaySubtitle({
      asOfLocalDate: snapshot.asOfLocalDate,
      activeBookCount: snapshot.activeBookCount,
      cumulative: snapshot.cumulative,
    });
  }, [snapshot]);

  const cumulativeLine = useMemo(
    () => (snapshot === null ? '' : buildCumulativeLine(snapshot.cumulative)),
    [snapshot],
  );

  const secondary = useMemo(
    () =>
      snapshot === null
        ? { kind: 'quick' as const, label: '5 题小测' }
        : buildSecondaryCta(snapshot),
    [snapshot],
  );

  const actionRows = useMemo(
    () => (snapshot === null ? [] : buildActionRows(snapshot.actions)),
    [snapshot],
  );
  const doneCount = actionRows.filter((row) => row.done).length;
  /**
   * 本机待确认积分（M-13）：诚实区分「本周积分」与「其中还有多少条在等确认」。
   * 没有待确认事件时不渲染任何提示，绝不用 0 占位制造噪音。
   */
  const unackedCount = snapshot?.unackedScoreEventCount ?? 0;

  const inspirationBody = inspiration === null ? null : buildInspirationBody(inspiration);
  const historyRows = useMemo(() => buildCheckinHistoryRows(checkinHistory), [checkinHistory]);
  /** 打卡关联书目：优先当前续读书，其次今日一句的来源书（F1 列表展示书名）。 */
  const checkinBookId = recommendation?.bookId ?? inspiration?.bookId ?? null;

  const handleToggleFavorite = useCallback(() => {
    void controller.toggleFavorite();
  }, [controller]);

  const openMainline = useCallback(() => {
    if (recommendation === null) {
      return;
    }
    onOpenReader({ bookId: recommendation.bookId, kind: 'continue' });
  }, [onOpenReader, recommendation]);

  const toggleOnlyMe = useCallback(() => {
    setOnlyMe((previous) => !previous);
  }, []);

  const toggleHistory = useCallback(() => {
    if (historyOpen) {
      setHistoryOpen(false);
      return;
    }
    Keyboard.dismiss();
    setHistoryOpen(true);
    void controller.loadCheckinHistory();
  }, [controller, historyOpen]);

  const submitCheckin = useCallback(() => {
    if (checkinBusy) {
      return;
    }
    const request = buildCheckinSubmitRequest({ draft: checkinDraft, joinedClub, onlyMe });
    if (request.kind === 'empty') {
      // F6：空打卡不静默吞掉，明确提示先写一句。
      showPillToast(request.toast);
      return;
    }
    setCheckinBusy(true);
    void (async () => {
      try {
        const saved = await onSaveCheckin(request.note, request.shareChoice, checkinBookId);
        if (!saved) {
          // 保存失败时保留草稿，方便直接重试；错误提示已由数据层给出。
          return;
        }
        setCheckinDraft('');
        setOnlyMe(false);
        await controller.refresh();
        if (historyOpen) {
          await controller.loadCheckinHistory();
        }
        handleChanged();
      } finally {
        setCheckinBusy(false);
      }
    })();
  }, [
    checkinBookId,
    checkinBusy,
    checkinDraft,
    controller,
    handleChanged,
    historyOpen,
    joinedClub,
    onSaveCheckin,
    onlyMe,
  ]);

  const showLoading = status === 'loading' && snapshot === null;
  const showErrorOnly = status === 'error' && snapshot === null;
  const showContent = !showLoading && !showErrorOnly && snapshot !== null;

  const errorBlock =
    status === 'error' ? (
      <View style={{ marginTop: 4, alignItems: 'flex-start' }}>
        <SansText variant="meta" style={{ color: colors.ink2 }}>
          {errorMessage ?? '今日数据还没读出来，稍后再试一次。'}
        </SansText>
        <QuietCapsule
          size="small"
          label="重试"
          accessibilityLabel="重试读取今日数据"
          onPress={() => {
            void controller.refresh();
          }}
          style={{ marginTop: 10 }}
        />
      </View>
    ) : null;

  return (
    <SplitScreen
      bottomGap={0}
      contentPadding="feed"
      statusBarStyle={null}
      title={
        <FeltTitleBlock
          title="今日"
          subtitle={subtitle}
          trailing={
            <View style={{ flexDirection: 'row', alignItems: 'center', columnGap: 8 }}>
              <KeyCapsule
                surface="felt"
                size="small"
                label={favoriteCount > 0 ? `我的金句 · ${favoriteCount}` : '我的金句'}
                accessibilityLabel="打开我的金句"
                onPress={onOpenFavorites}
              />
              <RoundKey
                surface="felt"
                icon={Settings}
                accessibilityLabel="打开设置"
                onPress={onOpenSettings}
              />
            </View>
          }
        />
      }
      figures={<FigureTrio items={figures} />}
    >
      <ScrollView
        ref={scrollRef}
        onScroll={handleScroll}
        scrollEventThrottle={16}
        onLayout={handleScrollLayout}
        onContentSizeChange={handleScrollContentSizeChange}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          // 键盘弹起时补足底部内边距，内容才滚得动，提交按钮才能精确停在键盘上方。
          paddingBottom: 24 + keyboardHeight,
        }}
      >
        {showLoading ? (
          <View style={{ marginTop: 28 }}>
            <SansText variant="meta" style={{ color: colors.ink2 }}>
              加载中…
            </SansText>
          </View>
        ) : null}

        {status === 'error' ? errorBlock : null}

        {showContent ? (
          <>
            {status === 'ready' && unackedCount > 0 ? (
              <SansText variant="caption" style={{ marginTop: 2, color: colors.ink3 }}>
                {`本周还有 ${unackedCount} 条积分在本机等确认，联网后会自动补上`}
              </SansText>
            ) : null}

            {/* a. 每日一句：只保留「换一条」和爱心，不做展开热区 */}
            <View style={{ marginTop: status === 'ready' ? 0 : 18 }}>
              <SectionHead
                title="每日一句"
                action={
                  canRotateInspiration(inspiration) ? (
                    <TextLink label="换一条" onPress={() => void controller.rotateInspiration()} />
                  ) : undefined
                }
              />
              <View style={{ marginTop: 10 }}>
                {inspiration === null ? (
                  <WashWell style={{ paddingHorizontal: 16, paddingVertical: 18 }}>
                    <SansText variant="meta" style={{ color: colors.ink2 }}>
                      还没有每日一句。导入一本书后，这里每天会换一条值得停一停的句子。
                    </SansText>
                  </WashWell>
                ) : (
                  <WashWell style={{ paddingHorizontal: 16, paddingVertical: 16 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', columnGap: 8 }}>
                      <View style={{ flex: 1 }}>
                        <SansText variant="eyebrow" numberOfLines={2} style={{ color: colors.ink3 }}>
                          {buildInspirationTitle(inspiration)}
                        </SansText>
                        <SerifText
                          numberOfLines={4}
                          style={{ marginTop: 8, fontSize: 16, lineHeight: 24, color: colors.ink }}
                        >
                          {inspiration.quote}
                        </SerifText>
                        {inspirationBody === null ? null : (
                          <SansText variant="meta" style={{ marginTop: 8, color: colors.ink2 }}>
                            {inspirationBody}
                          </SansText>
                        )}
                        <SansText
                          variant="caption"
                          numberOfLines={1}
                          style={{ marginTop: 8, color: colors.ink3 }}
                        >
                          {`摘自《${inspiration.bookTitle}》`}
                        </SansText>
                      </View>
                      <HeartParticleSprayBurst
                        active={inspiration.isFavorite}
                        label={inspiration.isFavorite ? '取消喜欢这句' : '喜欢这句'}
                        onToggle={handleToggleFavorite}
                      />
                    </View>
                  </WashWell>
                )}
              </View>
            </View>

            <Hairline style={{ marginVertical: 20 }} />

            {/* b. 继续读：续读 + 小测 + 读书打卡（输入框常驻，不再有重复开关） */}
            <SectionHead
              title="继续读"
              count={recommendation === null ? undefined : `${recommendation.progressPercent}%`}
            />
            <WashWell style={{ marginTop: 10, paddingHorizontal: 16, paddingVertical: 16 }}>
              {recommendation === null ? (
                <SansText variant="meta" style={{ color: colors.ink2 }}>
                  书房里还没有可续读的书。导入一本，这里就会自动接上。
                </SansText>
              ) : (
                <View>
                  <SerifText variant="shelfTitle" numberOfLines={2} style={{ color: colors.ink }}>
                    {recommendation.bookTitle}
                  </SerifText>
                  <SansText variant="meta" style={{ marginTop: 4, color: colors.ink2 }}>
                    {`第 ${recommendation.chapterIndex + 1} 章 · ${recommendation.chapterLabel}`}
                  </SansText>
                  <ProgressLine
                    progress={recommendation.progress}
                    caption={`已读 ${recommendation.progressPercent}%`}
                    style={{ marginTop: 10 }}
                  />
                </View>
              )}
              <KeyCapsule
                label={buildPrimaryCta(recommendation)}
                disabled={recommendation === null}
                onPress={openMainline}
                accessibilityLabel={buildPrimaryCta(recommendation)}
                style={{ marginTop: 14 }}
              />
              <QuietCapsule
                label={secondary.label}
                onPress={() => onOpenPractice(secondary.kind)}
                accessibilityLabel={secondary.label}
                style={{ marginTop: 8 }}
              />
              <CheckinComposer
                draft={checkinDraft}
                onChangeDraft={setCheckinDraft}
                onSubmit={submitCheckin}
                busy={busy || checkinBusy}
                onlyMe={onlyMe}
                showShareToggle={joinedClub}
                onToggleOnlyMe={toggleOnlyMe}
                inputRef={checkinInputRef}
                submitRef={checkinSubmitRef}
                onInputFocus={onInputFocus}
                onInputBlur={onInputBlur}
              />
              <View style={{ marginTop: 10, flexDirection: 'row', alignItems: 'center' }}>
                <QuietCapsule
                  size="small"
                  label={historyOpen ? '收起我的打卡' : '我的打卡'}
                  accessibilityLabel={historyOpen ? '收起我的打卡记录' : '查看我的打卡记录'}
                  onPress={toggleHistory}
                />
              </View>
              {historyOpen ? (
                <CheckinHistoryPanel
                  status={checkinHistoryStatus}
                  rows={historyRows}
                  onRetry={() => void controller.loadCheckinHistory()}
                />
              ) : null}
            </WashWell>

            <Hairline style={{ marginVertical: 20 }} />

            {/* c. 今日小目标：只读完成状态，不再做成重复跳转入口 */}
            <SectionHead title="今日小目标" count={`${doneCount} / 3`} />
            <View style={{ marginTop: 4 }}>
              {actionRows.map((row) => (
                <StateRow
                  key={row.id}
                  leadingWidth={28}
                  leading={
                    <CheckRing
                      checked={row.done}
                      accessibilityLabel={`${row.done ? '已完成' : '未完成'}：${row.title}`}
                    />
                  }
                  title={row.title}
                  meta={row.meta}
                  done={row.done}
                />
              ))}
            </View>

            {cumulativeLine === '' ? null : (
              <>
                <Hairline style={{ marginVertical: 20 }} />
                <SansText variant="caption" style={{ color: colors.ink3 }}>
                  {cumulativeLine}
                </SansText>
              </>
            )}
          </>
        ) : null}
      </ScrollView>
    </SplitScreen>
  );
}
