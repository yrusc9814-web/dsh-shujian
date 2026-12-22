/**
 * 今日页主视图（VAN-247）。
 *
 * 视觉骨架：SplitScreen 台呢标题 + 三列数字，下方白纸只放三条主线——
 * 「每日书见」（共享元素卡展开）/「今日主线」（真实续读进度与两个 CTA）/
 * 「今日轻行动」（三项自动完成态）。
 *
 * 设计红线：
 * - 零头像墙 / 积分榜 / 亲友动态流 / 书架网格 / 旧静态待办夹具；
 * - 零阴影、零渐变、零模糊；可点元素热区 ≥ 48dp，绝不嵌套 Pressable；
 * - 所有文案来自 `view-model` 纯函数，数据来自 `useToday` 真实快照。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Keyboard, ScrollView, TextInput, View } from 'react-native';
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
  SharedElementCardExpand,
  SplitScreen,
  StateRow,
  TextLink,
  WashWell,
  showPillToast,
} from '../components';
import { useKeyboardAvoidScroll } from '../components/use-keyboard-avoid-scroll';
import type { TodayInspirationView } from '../db/today-store';
import { colors, SansText, SerifText } from '../theme';
import {
  buildActionRows,
  buildCumulativeLine,
  buildFigureItems,
  buildInspirationBody,
  buildInspirationTitle,
  buildPrimaryCta,
  buildSecondaryCta,
  buildTodaySubtitle,
  canRotateInspiration,
} from './view-model';
import { useToday } from './use-today';

/** 今日页宿主 props。 */
export interface TodayTabProps {
  readonly onOpenBook: (bookId: string) => void;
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
  /** 宿主数据版本号：阅读器关闭 / 训练落库后递增，驱动今日页重读本机快照。 */
  readonly refreshToken?: number;
  /** 今日页任一动作成功落库后回调（宿主刷新书架与详情统计）。 */
  readonly onDataChanged?: () => void;
  /** 打卡表单展开 / 收起状态回传（宿主接入返回键优先级：问题 9）。 */
  readonly onCheckinExpandedChange?: (expanded: boolean) => void;
  /** 宿主请求收起打卡表单的令牌：递增即收起表单并收键盘（返回键第 2 次）。 */
  readonly closeCheckinToken?: number;
}

/** 三列数字的加载占位：label 与 ready 态完全一致，只把数字换成破折号。 */
const PLACEHOLDER_FIGURES = [
  { value: '—', unit: '天', label: '连续学习' },
  { value: '—', unit: '分', label: '本周积分' },
  { value: '—', unit: '道', label: '到期复习' },
] as const;

/** 速记区当前挂在哪一处（同一块 state，保证全页只有一个输入框）。 */
type CheckinAnchor = 'mainline' | 'row';

/** 多行输入自动长高的上下限（dp）：超过上限后内部滚动。 */
const NOTE_GROW_LIMITS = { min: 64, max: 140 } as const;
/** 速记输入自动长高的上下限（dp）。 */
const CHECKIN_GROW_LIMITS = { min: 36, max: 120 } as const;

/** 内容高度钳制到 [min, max]；非法值回落 min。 */
function clampGrowHeight(contentHeight: number, limits: { min: number; max: number }): number {
  if (!Number.isFinite(contentHeight)) {
    return limits.min;
  }
  return Math.min(limits.max, Math.max(limits.min, contentHeight));
}

/** 内部：灵感卡展开态里的感悟输入区。 */
function InspirationNoteComposer({
  draft,
  onChangeDraft,
  onSave,
  busy,
}: {
  readonly draft: string;
  readonly onChangeDraft: (next: string) => void;
  readonly onSave: () => void;
  readonly busy: boolean;
}): React.JSX.Element {
  const empty = draft.trim().length === 0;
  const [height, setHeight] = useState<number>(NOTE_GROW_LIMITS.min);
  return (
    <View>
      <SansText variant="caption" style={{ color: colors.ink3 }}>
        我的感悟
      </SansText>
      <WashWell style={{ marginTop: 6, paddingHorizontal: 12, paddingVertical: 10 }}>
        <TextInput
          value={draft}
          onChangeText={onChangeDraft}
          multiline
          placeholder="写一段自己的感悟，会一起收进金句本"
          placeholderTextColor={colors.ink3}
          accessibilityLabel="写一段自己的感悟"
          onContentSizeChange={(event) => {
            setHeight(clampGrowHeight(event.nativeEvent.contentSize.height, NOTE_GROW_LIMITS));
          }}
          style={{
            // 随内容自动长高，写到上限后在框内滚动，用户始终看得到自己刚打的字。
            height: height,
            padding: 0,
            fontSize: 13.5,
            lineHeight: 20,
            color: colors.ink,
            textAlignVertical: 'top',
          }}
        />
      </WashWell>
      <KeyCapsule
        size="small"
        label="保存感悟并收藏"
        disabled={empty || busy}
        onPress={onSave}
        accessibilityLabel={empty ? '先写几句感悟再保存' : '保存感悟并收藏'}
        style={{ marginTop: 10, alignSelf: 'flex-start' }}
      />
    </View>
  );
}

/** 内部：书见于行速记（单行输入 + 存入键）。 */
function CheckinComposer({
  draft,
  onChangeDraft,
  onSubmit,
  busy,
  inputRef,
  submitRef,
  onInputFocus,
  onInputBlur,
}: {
  readonly draft: string;
  readonly onChangeDraft: (next: string) => void;
  readonly onSubmit: () => void;
  readonly busy: boolean;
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
        accessibilityLabel="书见于行速记"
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
      <View ref={submitRef} collapsable={false} style={{ marginTop: 10, alignSelf: 'flex-start' }}>
        <KeyCapsule
          size="small"
          label="存入书见于行"
          disabled={empty || busy}
          onPress={onSubmit}
          accessibilityLabel={empty ? '先写一句速记' : '存入书见于行'}
        />
      </View>
    </WashWell>
  );
}

/** 今日页：真实本机数据驱动的三条主线。 */
export function TodayTab({
  onOpenBook,
  onOpenReader,
  onOpenPractice,
  onOpenFavorites,
  onOpenSettings,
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
  const { snapshot, status, errorMessage, busy } = controller;

  const [noteDraft, setNoteDraft] = useState('');
  const [checkinAnchor, setCheckinAnchor] = useState<CheckinAnchor | null>(null);
  const [checkinDraft, setCheckinDraft] = useState('');
  /** 打卡速记输入框 ref：键盘避让时限制滚动上限，避免把输入框顶出视口。 */
  const checkinInputRef = useRef<TextInput | null>(null);

  /** 打卡表单展开态回传给宿主（返回键优先级：问题 9）。 */
  const onCheckinExpandedChangeRef = useRef(onCheckinExpandedChange);
  onCheckinExpandedChangeRef.current = onCheckinExpandedChange;
  useEffect(() => {
    onCheckinExpandedChangeRef.current?.(checkinAnchor !== null);
  }, [checkinAnchor]);
  useEffect(
    () => () => {
      onCheckinExpandedChangeRef.current?.(false);
    },
    [],
  );
  /** 宿主请求收起打卡表单（返回键第 2 次：先收键盘，再收表单）。 */
  useEffect(() => {
    if (closeCheckinToken === undefined || closeCheckinToken <= 0) {
      return;
    }
    Keyboard.dismiss();
    setCheckinAnchor(null);
  }, [closeCheckinToken]);

  /**
   * 键盘避让（高频-2 / 第二轮返工）：
   * 以打卡表单最下方的「存入书见于行」按钮为锚点，测量按钮底边与聚焦输入框顶边，
   * 精确滚到按钮底边位于键盘顶上方 16dp；不再把很长的今日页整页滚到底。
   * 键盘弹起后的系统聚焦滚动由 hook 内的延迟重测兜底，聚焦输入框也不会被顶出视口。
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

  const inspiration: TodayInspirationView | null = snapshot?.inspiration ?? null;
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
        ? { kind: 'quick' as const, label: '5 题随堂微练' }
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

  /**
   * 展开灵感卡前准备草稿：只有草稿为空时才补上已存感悟，
   * 避免用户收起再展开时把刚打的字冲掉。
   */
  const handleExpand = useCallback(() => {
    setNoteDraft((current) =>
      current.trim().length === 0 ? (inspiration?.userNote ?? '') : current,
    );
  }, [inspiration?.userNote]);

  // 只在「换了一条灵感」时把草稿对齐到它的已存感悟：
  // 打字 / 收藏 / 保存成功后的重取都不会打断当前输入。
  //
  // M-16：锚点用 `bookId + inspirationId` 精确隔离 —— 同一本书里换到另一条灵感
  // （甚至不同书恰好引用了同一句原文）都必须让草稿干净切换，绝不串味。
  const inspirationAnchor =
    inspiration === null
      ? null
      : `${inspiration.bookId}\u0000${inspiration.inspirationId}`;
  const draftQuoteRef = useRef<string | null>(null);
  useEffect(() => {
    if (draftQuoteRef.current === inspirationAnchor) {
      return;
    }
    draftQuoteRef.current = inspirationAnchor;
    setNoteDraft(inspiration?.userNote ?? '');
  }, [inspiration?.userNote, inspirationAnchor]);

  const handleToggleFavorite = useCallback(() => {
    void controller.toggleFavorite();
  }, [controller]);

  const handleSaveNote = useCallback(() => {
    void controller.saveNote(noteDraft).then((saved) => {
      // 成功后 draft 原样保留（就是刚存进库的那段文字）。
      if (saved) {
        setNoteDraft((current) => current.trim());
      }
    });
  }, [controller, noteDraft]);

  const openMainline = useCallback(() => {
    if (recommendation === null) {
      return;
    }
    onOpenReader({ bookId: recommendation.bookId, kind: 'continue' });
  }, [onOpenReader, recommendation]);

  const openInspirationSource = useCallback(() => {
    if (inspiration === null || !inspiration.jumpable) {
      return;
    }
    onOpenReader({
      bookId: inspiration.bookId,
      kind: 'evidence',
      ...(inspiration.chapterIndex === null ? {} : { chapterIndex: inspiration.chapterIndex }),
      ...(inspiration.paragraphIndex === null
        ? {}
        : { paragraphIndex: inspiration.paragraphIndex }),
      quote: inspiration.quote,
      returnLabel: '返回今日',
    });
  }, [inspiration, onOpenReader]);

  const toggleCheckin = useCallback((anchor: CheckinAnchor) => {
    setCheckinAnchor((current) => (current === anchor ? null : anchor));
  }, []);

  const submitCheckin = useCallback(() => {
    const draft = checkinDraft;
    if (draft.trim().length === 0) {
      return;
    }
    void controller.writeCheckin(draft).then((saved) => {
      if (saved) {
        setCheckinDraft('');
        setCheckinAnchor(null);
      }
    });
  }, [checkinDraft, controller]);

  const checkinLabel =
    snapshot !== null && snapshot.actions.checkin.done ? '再记一条书见于行' : '记一条书见于行';

  const checkinComposerAt = (anchor: CheckinAnchor): React.JSX.Element | null =>
    checkinAnchor === anchor ? (
      <CheckinComposer
        draft={checkinDraft}
        onChangeDraft={setCheckinDraft}
        onSubmit={submitCheckin}
        busy={busy}
        inputRef={checkinInputRef}
        submitRef={checkinSubmitRef}
        onInputFocus={onInputFocus}
        onInputBlur={onInputBlur}
      />
    ) : null;

  /** 轻行动行点击：读 → 续读或引导；练 → 微练；记 → 展开速记。 */
  const handleActionPress = useCallback(
    (id: 'reading' | 'practice' | 'checkin') => {
      if (id === 'reading') {
        if (recommendation === null) {
          showPillToast({ message: '先去书房导入一本书，再从今日开始读', kind: 'poke' });
          return;
        }
        onOpenReader({ bookId: recommendation.bookId, kind: 'continue' });
        return;
      }
      if (id === 'practice') {
        onOpenPractice('quick');
        return;
      }
      toggleCheckin('row');
    },
    [onOpenPractice, onOpenReader, recommendation, toggleCheckin],
  );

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
              <QuietCapsule
                surface="felt"
                size="small"
                label={favoriteCount > 0 ? `金句 · ${favoriteCount}` : '金句本'}
                accessibilityLabel="打开收藏金句本"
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
        {status === 'loading' ? (
          <SansText variant="meta" style={{ marginTop: 4, color: colors.ink2 }}>
            正在读本机今日数据…
          </SansText>
        ) : null}

        {status === 'error' ? (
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
        ) : null}

        {status === 'ready' && unackedCount > 0 ? (
          <SansText variant="caption" style={{ marginTop: 2, color: colors.ink3 }}>
            {`本周还有 ${unackedCount} 条积分在本机等确认，联网后会自动补上`}
          </SansText>
        ) : null}

        {/* a. 每日书见 */}
        <View style={{ marginTop: status === 'ready' ? 0 : 18 }}>
          <SectionHead
            title="每日书见"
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
                  还没有书见灵感。导入一本书后，这里每天会换一条值得停一停的句子。
                </SansText>
              </WashWell>
            ) : (
              <SharedElementCardExpand
                quote={inspiration.quote}
                bookTitle={inspiration.bookTitle}
                bookId={inspiration.bookId}
                hue={inspiration.hue}
                motif={inspiration.motif}
                insightTitle={buildInspirationTitle(inspiration)}
                insightBody={buildInspirationBody(inspiration) ?? undefined}
                favoriteActive={inspiration.isFavorite}
                favoriteLabel="收藏这句灵感"
                collapseOnFavorite={false}
                onExpand={handleExpand}
                onFavorite={handleToggleFavorite}
                expandedExtra={
                  <InspirationNoteComposer
                    draft={noteDraft}
                    onChangeDraft={setNoteDraft}
                    onSave={handleSaveNote}
                    busy={busy}
                  />
                }                expandedFooter={
                  inspiration.jumpable ? (
                    <View>
                      <TextLink label="跳原文查阅" onPress={openInspirationSource} />
                      {inspiration.chapterLabel === null ? null : (
                        <SansText variant="caption" style={{ marginTop: 4, color: colors.ink3 }}>
                          {inspiration.chapterLabel}
                        </SansText>
                      )}
                    </View>
                  ) : (
                    <SansText variant="meta" style={{ color: colors.ink3 }}>
                      这条灵感暂无原文落点
                    </SansText>
                  )
                }
                trailingAction={
                  <HeartParticleSprayBurst
                    active={inspiration.isFavorite}
                    label={inspiration.isFavorite ? '取消喜欢这句' : '喜欢这句'}
                    onToggle={handleToggleFavorite}
                  />
                }
              />
            )}
          </View>
        </View>

        <Hairline style={{ marginVertical: 20 }} />

        {/* b. 今日主线 */}
        <SectionHead
          title="今日主线"
          count={recommendation === null ? undefined : `${recommendation.progressPercent}%`}
        />
        <WashWell style={{ marginTop: 10, paddingHorizontal: 16, paddingVertical: 16 }}>
          {recommendation === null ? (
            <SansText variant="meta" style={{ color: colors.ink2 }}>
              书房里还没有可续读的书。导入一本，今日主线就会自动接上。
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
          <QuietCapsule
            size="small"
            label={checkinLabel}
            onPress={() => toggleCheckin('mainline')}
            accessibilityLabel={checkinLabel}
            style={{ marginTop: 10, alignSelf: 'flex-start' }}
          />
          {checkinComposerAt('mainline')}
        </WashWell>

        <Hairline style={{ marginVertical: 20 }} />

        {/* c. 今日轻行动 */}
        <SectionHead title="今日轻行动" count={`${doneCount} / 3`} />
        <View style={{ marginTop: 4 }}>
          {actionRows.map((row) => (
            <StateRow
              key={row.id}
              leadingWidth={28}
              leading={
                <CheckRing
                  checked={row.done}
                  accessibilityLabel={`${row.done ? '已完成' : '未完成'}：${row.title}`}
                  onPress={() => handleActionPress(row.id)}
                />
              }
              title={row.title}
              meta={row.meta}
              done={row.done}
            />
          ))}
          {checkinComposerAt('row')}
        </View>

        {cumulativeLine === '' ? null : (
          <>
            <Hairline style={{ marginVertical: 20 }} />
            <SansText variant="caption" style={{ color: colors.ink3 }}>
              {cumulativeLine}
            </SansText>
          </>
        )}

        {/* 单书名轻入口：今日页也允许从推荐直接看书目详情，绝不铺书架网格 */}
        {recommendation === null ? null : (
          <View style={{ marginTop: 16 }}>
            <TextLink
              label={`查看《${recommendation.bookTitle}》`}
              accessibilityLabel={`查看《${recommendation.bookTitle}》书目详情`}
              onPress={() => onOpenBook(recommendation.bookId)}
            />
          </View>
        )}
      </ScrollView>
    </SplitScreen>
  );
}
