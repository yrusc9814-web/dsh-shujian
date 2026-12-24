/**
 * 真实书院页（T-M4-B5a / VAN-254 + VAN-255）。
 *
 * 结构：
 * - 未绑定态：Baize Folio 引导卡片（一键跳设置页加入 / 换机 / 建院）+ 默认折叠的展台调试与探针；
 * - 已绑定态（SplitScreen 姿态，离线秒读 `club_overview_cache` + 在线同步刷新）：
 *   1. 顶部我的大号本周总分（全页唯一 1 块 `MotionBlurRollingCounter` Skia 画布）+
 *      手动刷新同步 / 我的金句本 / 院长专属「书院管理」快捷入口；
 *   2. 10 人亲友积分排行榜：列表行严格零 Skia 画布（`AnimatedLeaderboardScoreText` 纯 RN），
 *      配 `Portrait`（`degreesToPosterHue(avatarHue)`）、`SerifText variant="name"`、排名、
 *      `本周学习 X 天`、在读进度描述与「拍一拍」按键；
 *   3. 周末限时 10 题冲榜赛卡片：未开赛时院长可一键发起；进行中点「开启 5 分钟限时冲榜」；
 *      已交卷 / 已结算展示得分、名次、`+50/+30/+20` 奖励与冲榜小榜单 + 3D 曜石纪念徽章；
 *   4. 个人周 / 月打卡日历（`CalendarWeekMonthMorph`，真实 `action_checkins` 日期集合）；
 *   5. 亲友「书见于行」打卡墙（`HeartParticleSprayBurst` 点赞）；
 *   6. 展台调试与探针（默认折叠）。
 *
 * 工艺红线：零模糊、零渐变、零阴影 / elevation；`<SerifText>` 零 fontWeight；
 * 列表行零 Skia 画布；不嵌套 Pressable；颜色只取 `../theme`。
 */
import { useMemo, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import {
  Activity,
  Bell,
  Clock,
  Compass,
  Feather,
  HandHeart,
  Trophy,
  Users,
} from 'lucide-react-native';

import {
  AnimatedLeaderboardScoreText,
  CalendarWeekMonthMorph,
  Chip,
  FigureTrio,
  FeltTitleBlock,
  GlyphTile,
  Hairline,
  HeartParticleSprayBurst,
  KeyCapsule,
  MotionBlurRollingCounter,
  ObsidianMilestoneBadge3D,
  Portrait,
  SectionHead,
  SplitScreen,
  StateRow,
  WashWell,
  showPillToast,
} from '../components';
import { colors, SerifText, SansText } from '../theme';
import { degreesToPosterHue } from './avatar-hue';
import {
  buildSprintCardView,
  SPRINT_NO_ELIGIBLE_PACK_COPY,
} from './sprint-view-model';
import {
  buildSprintInProgressCopy,
  CLUB_OFFLINE_BANNER_COPY,
  resolveClubOverviewEmptyState,
  resolveClubStatusChipLabel,
  shouldRenderDevProbe,
} from './view-model';
import {
  CALENDAR_CHECKED_LEGEND_COPY,
  describeCalendarDayTap,
} from './calendar-view-model';
import { useClubTab } from './use-club-tab';
import type { ClubFeedItem, ClubLeaderboardEntry } from '../sync';

/** `ClubTabView` props（宿主据此接线）。 */
export interface ClubTabViewProps {
  readonly active: boolean;
  readonly clubUnread: boolean;
  readonly onClubUnreadChange: (unread: boolean) => void;
  /** 展台调试与探针保留的全部既有开关。 */
  readonly onToggleUnread: () => void;
  readonly threeKeyNav: boolean;
  readonly onToggleThreeKey: () => void;
  readonly onOpenWelcome: () => void;
  readonly forceReducedMotion: boolean;
  readonly onToggleReducedMotion: () => void;
  readonly onPoke: () => void;
  readonly bottomInset: number;
  readonly bootValue: string;
  readonly sqliteValue: string;
  /** 打开设置页（未绑定引导：加入 / 换机 / 建院）。 */
  readonly onOpenSettings: () => void;
  /** 打开院长管理页（院长专属入口）。 */
  readonly onOpenClubAdmin: () => void;
  /** 打开我的金句本。 */
  readonly onOpenFavorites: () => void;
  /** 打开周末冲榜赛答题层（宿主顶层挂载 `SprintQuizOverlay`）。 */
  readonly onOpenSprintQuiz: (sprintId: string) => void;
  /** 书院状态版本号（加入 / 登出 / 转让 / 管理动作后递增，驱动重新拉取）。 */
  readonly refreshToken?: number;
  /** 探针入口（宿主传入既有 `<ProbeLinks />` JSX）。 */
  readonly probeLinks?: ReactNode;
  /** 任意书院数据变化后通知宿主刷新今日 / 书房 / 训练场。 */
  readonly onClubDataChanged?: () => void;
  /** 冲榜赛创建 / 刷新后回调宿主。 */
  readonly onClubOverviewChanged?: () => void;
}

/** 排行榜一行：头像 + 名字 + 排名 + 本周学习天数 + 在读进度 + 零 Skia 分数 + 拍一拍。 */
function ClubLeaderboardRow({
  entry,
  isSelf,
  onPoke,
}: {
  readonly entry: ClubLeaderboardEntry;
  readonly isSelf: boolean;
  readonly onPoke: (entry: ClubLeaderboardEntry) => void;
}): ReactElement {
  const reading = entry.latestReading;
  const readingLabel =
    reading === null
      ? '本周还没开始读'
      : reading.title !== null && reading.title.length > 0
        ? `在读《${reading.title}》第 ${reading.chapterIndex + 1} 章`
        : `在读第 ${reading.chapterIndex + 1} 章`;
  const bonusLabel =
    entry.sprintBonusPoints > 0 ? ` · 答题赛 +${entry.sprintBonusPoints}` : '';
  return (
    <View style={styles.leaderboardRow}>
      <SerifText variant="name" style={styles.rankNumber}>
        {`${entry.rank}`}
      </SerifText>
      <Portrait name={entry.displayName} hue={degreesToPosterHue(entry.avatarHue)} size={34} />
      <View style={styles.leaderboardBody}>
        <SerifText variant="name" numberOfLines={1} style={styles.leaderboardName}>
          {isSelf ? `${entry.displayName}（我）` : entry.displayName}
        </SerifText>
        <SansText variant="caption" numberOfLines={1} style={styles.leaderboardMeta}>
          {`本周学习 ${entry.studyDayCount} 天 · ${readingLabel}${bonusLabel}`}
        </SansText>
      </View>
      {/* 铁律：列表行分数是纯 RN 文本，这一行没有任何 Skia 画布 */}
      <AnimatedLeaderboardScoreText value={entry.totalPoints} />
      {isSelf ? null : (
        <Pressable
          onPress={() => {
            onPoke(entry);
          }}
          accessibilityRole="button"
          accessibilityLabel={
            entry.pokedTodayByMe ? `今日已拍${entry.displayName}` : `拍一拍${entry.displayName}`
          }
          accessibilityState={{ disabled: entry.pokedTodayByMe }}
          hitSlop={8}
          style={({ pressed }) => [styles.pokeKey, pressed ? styles.pressed : null]}
        >
          <SansText style={styles.pokeKeyText}>
            {entry.pokedTodayByMe ? '今日已拍' : '拍一拍'}
          </SansText>
        </Pressable>
      )}
    </View>
  );
}

/** 亲友打卡墙一条：头像 + 名字 + 笔记 + 点赞粒子。 */
function ClubFeedRow({
  item,
  onToggleLike,
}: {
  readonly item: ClubFeedItem;
  readonly onToggleLike: (item: ClubFeedItem, nextLiked: boolean) => void;
}): ReactElement {
  return (
    <View style={styles.feedRow}>
      <Portrait name={item.displayName} hue={degreesToPosterHue(item.avatarHue)} size={34} />
      <View style={styles.feedBody}>
        <SerifText variant="name" numberOfLines={1} style={styles.feedName}>
          {item.displayName}
        </SerifText>
        <SansText style={styles.feedNote}>
          {item.note !== null && item.note.trim().length > 0 ? item.note : '今日读书打卡'}
        </SansText>
        <SansText variant="caption" style={styles.feedMeta}>
          {item.scoringDate}
        </SansText>
      </View>
      <HeartParticleSprayBurst
        active={item.likedByMe}
        count={item.likeCount}
        label={item.likedByMe ? `收回给${item.displayName}的点赞` : `给${item.displayName}点一颗心`}
        hitSlop={8}
        onToggle={(nextActive) => {
          onToggleLike(item, nextActive);
        }}
      />
    </View>
  );
}

/** 展台调试与探针（默认折叠；未绑定态也保留）。 */
function DevProbeSection({
  clubUnread,
  onToggleUnread,
  threeKeyNav,
  onToggleThreeKey,
  onOpenWelcome,
  forceReducedMotion,
  onToggleReducedMotion,
  onPoke,
  bottomInset,
  bootValue,
  sqliteValue,
  probeLinks,
}: {
  readonly clubUnread: boolean;
  readonly onToggleUnread: () => void;
  readonly threeKeyNav: boolean;
  readonly onToggleThreeKey: () => void;
  readonly onOpenWelcome: () => void;
  readonly forceReducedMotion: boolean;
  readonly onToggleReducedMotion: () => void;
  readonly onPoke: () => void;
  readonly bottomInset: number;
  readonly bootValue: string;
  readonly sqliteValue: string;
  readonly probeLinks?: ReactNode;
}): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Hairline style={styles.sectionDivider} />
      <SectionHead
        title="展台调试与探针"
        action={
          <Chip
            label={open ? '收起' : '展开'}
            selected={open}
            onPress={() => {
              setOpen((previous) => !previous);
            }}
          />
        }
      />
      {open ? (
        <>
          <SectionHead title="展台开关" subtitle="验证底栏未读点、安全区与全台呢姿态。" />
          <View style={styles.rowGroup}>
            <StateRow
              title="书院未读圆点"
              meta="关闭后底栏不再显示 indigo 圆点。"
              leading={<GlyphTile icon={Bell} />}
              onPress={onToggleUnread}
              trailing={<Chip label={clubUnread ? '已开' : '已关'} selected={clubUnread} />}
            />
            <StateRow
              title="模拟经典三键导航"
              meta={`底部安全区 ${bottomInset}dp · 一键切换 48dp。`}
              leading={<GlyphTile icon={Compass} />}
              onPress={onToggleThreeKey}
              trailing={<Chip label={threeKeyNav ? '三键 48dp' : '手势条'} selected={threeKeyNav} />}
            />
            <StateRow
              title="全台呢欢迎态预览"
              meta="切到 FullBaizeScreen：台呢铺满、无白纸。"
              leading={<GlyphTile icon={Feather} />}
              onPress={onOpenWelcome}
              trailing={<Chip label="预览" />}
            />
            <StateRow
              title="减弱动态效果（150ms 降级）"
              meta="打开展台覆盖：十一处动效统一走 150ms 平稳降级。"
              leading={<GlyphTile icon={Activity} />}
              onPress={onToggleReducedMotion}
              trailing={
                <Chip
                  label={forceReducedMotion ? '已开' : '已关'}
                  selected={forceReducedMotion}
                />
              }
            />
            <StateRow
              title="模拟亲友拍一拍提示"
              meta="点一下就在顶部弹出深墨灵动胶囊。"
              leading={<GlyphTile icon={HandHeart} />}
              onPress={onPoke}
              trailing={<Chip label="触发" />}
            />
          </View>
          <Hairline style={styles.sectionDivider} />
          <SectionHead title="M0-4 自检" subtitle="冷启动与 SQLite 读数沿用探针结果。" />
          <View style={styles.rowGroup}>
            <StateRow
              title="冷启动耗时"
              meta="模块顶层到首帧 onLayout"
              leading={<GlyphTile icon={Clock} />}
              trailing={<SansText variant="meta" style={styles.trailingMeta}>{bootValue}</SansText>}
            />
            <StateRow
              title="SQLite WAL"
              meta="PRAGMA journal_mode · 中文读回"
              leading={<GlyphTile icon={Users} />}
              trailing={<SansText variant="meta" style={styles.trailingMeta}>{sqliteValue}</SansText>}
            />
          </View>
          <Hairline style={styles.sectionDivider} />
          <SectionHead title="探针入口" subtitle="专项页保持原样，仅作为跳转入口。" />
          {probeLinks}
        </>
      ) : null}
    </>
  );
}

/** 书院页主体。 */
export function ClubTabView({
  active,
  clubUnread,
  onClubUnreadChange,
  onToggleUnread,
  threeKeyNav,
  onToggleThreeKey,
  onOpenWelcome,
  forceReducedMotion,
  onToggleReducedMotion,
  onPoke,
  bottomInset,
  bootValue,
  sqliteValue,
  onOpenSettings,
  onOpenClubAdmin,
  onOpenFavorites,
  onOpenSprintQuiz,
  refreshToken = 0,
  probeLinks,
  onClubDataChanged,
  onClubOverviewChanged,
}: ClubTabViewProps): ReactElement {
  const {
    bound,
    selfMemberId,
    selfRole,
    overview,
    overviewLoading,
    sprint,
    sprintPackSelection,
    creatingSprint,
    offline,
    overviewFailure,
    sprintRemainingSeconds,
    calendarModel,
    feedItems,
    handleManualRefresh,
    handlePoke,
    handleToggleLike,
    handleSelectSprintPack,
    handleCreateSprint,
  } = useClubTab({
    active,
    refreshToken,
    onClubUnreadChange,
    ...(onClubDataChanged !== undefined ? { onClubDataChanged } : {}),
    ...(onClubOverviewChanged !== undefined ? { onClubOverviewChanged } : {}),
  });

  const me = useMemo(
    () => overview?.leaderboard.find((entry) => entry.memberId === selfMemberId) ?? null,
    [overview, selfMemberId],
  );
  const myTotalPoints = me?.totalPoints ?? 0;
  const isAdmin = selfRole === 'admin';
  const emptyState = resolveClubOverviewEmptyState({
    hasOverview: overview !== null,
    offline,
    overviewFailure,
  });
  const overviewEmpty = emptyState.kind !== null;
  const statusChipLabel = resolveClubStatusChipLabel({
    isAdmin,
    hasOverview: overview !== null,
    leaderCount: overview?.leaderboard.length ?? 0,
    offline,
    overviewFailure,
  });
  const sprintCard = useMemo(
    () =>
      buildSprintCardView(sprint, {
        isAdmin,
        hasCloudPacks: sprintPackSelection.hasEligiblePack,
      }),
    [isAdmin, sprint, sprintPackSelection.hasEligiblePack],
  );
  const showCreateSection = isAdmin && sprintCard.createWindowOpen;
  const createButtonLabel =
    sprintCard.phase === 'none' ? '发起周末答题赛' : '发起本周答题赛';

  /** 未绑定引导态（Baize Folio 白纸）：一键跳设置 + 折叠调试探针。 */
  if (bound !== true) {
    return (
      <SplitScreen
        bottomGap={0}
        contentPadding="feed"
        statusBarStyle={null}
        title={
          <FeltTitleBlock
            title="书院"
            subtitle="亲友共读 · 一起把书读成自己的"
            trailing={<Chip label="未加入" surface="felt" />}
          />
        }
      >
        <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollBody}>
          <View style={styles.unboundCard}>
            <SerifText variant="sectionHead" style={styles.unboundTitle}>
              把一个人的阅读，变成一群人的灯火
            </SerifText>
            <SansText style={styles.unboundBody}>
              加入亲友的书院，可以看见彼此本周的读书积分、读书打卡与共享划线；周末还有 10 题答题赛。加入后，本机已读的书与笔记会自动带给书院，不会丢失。
            </SansText>
            <View style={styles.unboundActions}>
              <KeyCapsule label="去设置页加入书院" onPress={onOpenSettings} />
            </View>
            <View style={styles.unboundLinks}>
              <SansText style={styles.unboundHint}>
                已有书院：用院长给的邀请码加入，或用换机码找回老身份；也可以在这里创建新书院。
              </SansText>
            </View>
          </View>
          {bound === null ? (
            <SansText variant="meta" style={styles.loadingHint}>
              正在读取书院状态…
            </SansText>
          ) : null}
          {shouldRenderDevProbe(__DEV__) ? (
            <DevProbeSection
              clubUnread={clubUnread}
              onToggleUnread={onToggleUnread}
              threeKeyNav={threeKeyNav}
              onToggleThreeKey={onToggleThreeKey}
              onOpenWelcome={onOpenWelcome}
              forceReducedMotion={forceReducedMotion}
              onToggleReducedMotion={onToggleReducedMotion}
              onPoke={onPoke}
              bottomInset={bottomInset}
              bootValue={bootValue}
              sqliteValue={sqliteValue}
              {...(probeLinks !== undefined ? { probeLinks } : {})}
            />
          ) : null}
        </ScrollView>
      </SplitScreen>
    );
  }

  return (
    <SplitScreen
      bottomGap={0}
      contentPadding="feed"
      statusBarStyle={null}
      title={
        <FeltTitleBlock
          title="书院"
          subtitle={overview?.clubName ?? '亲友共读'}
          trailing={
            <Chip
              label={statusChipLabel}
              surface="felt"
              selected
            />
          }
        />
      }
      {...(overviewEmpty
        ? {}
        : {
            figures: (
              <FigureTrio
                items={[
                  { value: `${overview?.leaderboard.length ?? 0}`, unit: '人', label: '共读亲友' },
                  { value: `${myTotalPoints}`, unit: '分', label: '我的本周总分' },
                  { value: `${me?.studyDayCount ?? 0}`, unit: '天', label: '本周学习' },
                ]}
              />
            ),
          })}
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.scrollBody}>
        {overviewEmpty ? (
          <WashWell style={styles.offlineEmptyWell}>
            <SansText style={styles.offlineEmptyCopy}>{emptyState.copy}</SansText>
            <View style={styles.emptyActions}>
              {emptyState.showSettingsAction ? (
                <KeyCapsule label="去设置" onPress={onOpenSettings} />
              ) : null}
              <KeyCapsule
                label={overviewLoading ? '重试中…' : '重试'}
                onPress={() => {
                  void handleManualRefresh();
                }}
                disabled={overviewLoading}
              />
            </View>
          </WashWell>
        ) : (
          <>
        {offline ? (
          <View collapsable={false} style={styles.offlineBanner}>
            <SansText variant="meta" style={styles.offlineBannerText}>
              {CLUB_OFFLINE_BANNER_COPY}
            </SansText>
          </View>
        ) : null}
        {/* 顶部我的大号本周总分：全页唯一 1 块滚筒 Skia 画布 */}
        <View style={styles.summaryRow}>
          <View style={styles.summaryLeft}>
            <SansText variant="caption" style={styles.summaryCaption}>
              我的本周总分
            </SansText>
            <MotionBlurRollingCounter
              value={myTotalPoints}
              unitLabel="分"
              fontSize={32}
              active={active}
            />
            <SansText variant="caption" style={styles.summarySub}>
              {me === null
                ? '本周还没有学习记录'
                : `本周学习 ${me.studyDayCount} 天${me.sprintBonusPoints > 0 ? ` · 含答题赛加分 +${me.sprintBonusPoints}` : ''}`}
            </SansText>
          </View>
          <View style={styles.summaryActions}>
            <Chip
              label={overviewLoading ? '同步中…' : '刷新'}
              onPress={() => {
                void handleManualRefresh();
              }}
            />
            <Chip label="我的金句" onPress={onOpenFavorites} />
            {isAdmin ? <Chip label="书院管理" onPress={onOpenClubAdmin} /> : null}
          </View>
        </View>
        <Hairline style={styles.sectionDivider} />

        {/* 周末 10 题答题赛卡片 */}
        <SectionHead
          title="周末答题赛"
          count="10 题 · 5 分钟"
          subtitle="答对越多、用时越短，得分越高；前三名周榜加 +50 / +30 / +20。"
        />
        <View style={styles.sectionGap}>
          <WashWell style={styles.sprintCard}>
            <View style={styles.sprintHead}>
              <View style={styles.sprintHeadLeft}>
                <SansText variant="eyebrow" style={styles.sprintPhase}>
                  {`${sprintCard.phaseLabel}${sprintCard.bookTitle.length > 0 ? ` · 《${sprintCard.bookTitle}》` : ''}`}
                </SansText>
                <SerifText variant="name" numberOfLines={1} style={styles.sprintTitle}>
                  {sprintCard.title}
                </SerifText>
              </View>
              <Trophy size={22} strokeWidth={1.8} color={colors.ink2} />
            </View>
            <SansText style={styles.sprintStatus}>
              {sprintCard.phase === 'in_progress'
                ? buildSprintInProgressCopy(sprintRemainingSeconds).statusLine
                : sprintCard.statusLine}
            </SansText>
            {sprintCard.windowLabel.length > 0 ? (
              <SansText variant="caption" style={styles.sprintWindow}>
                {`答题时间：${sprintCard.windowLabel}`}
              </SansText>
            ) : null}
            {sprintCard.canStart && sprint !== null && sprint.sprint !== null ? (
              <KeyCapsule
                label={
                  sprintCard.phase === 'in_progress'
                    ? buildSprintInProgressCopy(sprintRemainingSeconds).buttonLabel
                    : '开启 5 分钟限时答题'
                }
                onPress={() => {
                  if (sprint?.sprint != null) {
                    onOpenSprintQuiz(sprint.sprint.id);
                  }
                }}
                style={styles.sprintButton}
              />
            ) : null}
            {showCreateSection ? (
              <>
                {sprintPackSelection.hasEligiblePack ? (
                  <>
                    <SansText variant="caption" style={styles.sprintWindow}>
                      选择发起比赛的书包
                    </SansText>
                    <View style={styles.sprintPackChips}>
                      {sprintPackSelection.options.map((option) => {
                        const isSelected = sprintPackSelection.selectedPackId === option.packId;
                        return (
                          <Chip
                            key={option.packId}
                            label={option.label}
                            selected={isSelected}
                            style={[
                              isSelected ? null : styles.wellChip,
                              option.disabled ? styles.packChipDisabled : undefined,
                            ]}
                            {...(option.disabled
                              ? {}
                              : {
                                  onPress: () => {
                                    handleSelectSprintPack(option.packId);
                                  },
                                })}
                          />
                        );
                      })}
                    </View>
                  </>
                ) : (
                  <SansText variant="caption" style={styles.sprintWindow}>
                    {sprintPackSelection.emptyCopy ?? SPRINT_NO_ELIGIBLE_PACK_COPY}
                  </SansText>
                )}
                <KeyCapsule
                  label={creatingSprint ? '正在发起…' : createButtonLabel}
                  disabled={creatingSprint || !sprintCard.canCreate}
                  onPress={() => {
                    void handleCreateSprint(sprintPackSelection.selectedPackId ?? undefined);
                  }}
                  style={styles.sprintButton}
                />
              </>
            ) : null}
            {sprintCard.showBadge && sprintCard.badgeTitle !== null ? (
              <View style={styles.badgeBlock}>
                <ObsidianMilestoneBadge3D
                  size={112}
                  surface="paper"
                  active={active && sprintCard.phase === 'submitted'}
                  title={sprintCard.badgeTitle}
                  subtitle={sprintCard.badgeSubtitle ?? ''}
                />
              </View>
            ) : null}
            {sprintCard.leaderboard.length > 0 ? (
              <View style={styles.sprintBoard}>
                <Hairline style={styles.sprintBoardDivider} />
                {sprintCard.leaderboard.slice(0, 5).map((entry) => (
                  <View key={entry.memberId} style={styles.sprintBoardRow}>
                    <SerifText variant="name" style={styles.sprintBoardRank}>
                      {`${entry.rank}`}
                    </SerifText>
                    <SansText style={styles.sprintBoardName} numberOfLines={1}>
                      {entry.memberId === selfMemberId ? `${entry.displayName}（我）` : entry.displayName}
                    </SansText>
                    <SansText style={styles.sprintBoardPoints}>
                      {`${entry.score} 分${entry.bonusPoints > 0 ? ` · +${entry.bonusPoints}` : ''}`}
                    </SansText>
                  </View>
                ))}
              </View>
            ) : null}
          </WashWell>
        </View>
        <Hairline style={styles.sectionDivider} />

        {/* 10 人亲友积分排行榜：列表行严格零 Skia 画布 */}
        <SectionHead
          title="本周亲友积分榜"
          count={`${overview?.leaderboard.length ?? 0} 位书友`}
          subtitle="总分 = 日常学习分 + 已结算答题赛加分。"
        />
        <View style={styles.sectionGap}>
          {overview === null || overview.leaderboard.length === 0 ? (
            <SansText variant="meta" style={styles.emptyHint}>
              {overview === null ? '正在同步书院榜单…' : '书院里还没有书友，去设置页邀请亲友吧'}
            </SansText>
          ) : (
            <View style={styles.leaderboardList}>
              {overview.leaderboard.map((entry, index) => (
                <View key={entry.memberId}>
                  {index === 0 ? null : <Hairline />}
                  <ClubLeaderboardRow
                    entry={entry}
                    isSelf={entry.memberId === selfMemberId}
                    onPoke={(target) => {
                      void handlePoke(target);
                    }}
                  />
                </View>
              ))}
            </View>
          )}
        </View>
        <Hairline style={styles.sectionDivider} />
          </>
        )}

        {/* 个人周 / 月打卡日历 */}
        <SectionHead
          title="我的打卡日历"
          subtitle="点按日期格查看当天是否打卡"
        />
        <View style={styles.sectionGap}>
          <CalendarWeekMonthMorph
            monthLabel={calendarModel.monthLabel}
            daysInMonth={calendarModel.daysInMonth}
            today={calendarModel.today}
            firstWeekdayOffset={calendarModel.firstWeekdayOffset}
            checkedDays={calendarModel.checkedDays}
            onDayPress={(day, checked) => {
              showPillToast({
                message: describeCalendarDayTap(calendarModel.monthLabel, day, checked),
                kind: checked ? 'checkin' : 'poke',
              });
            }}
          />
          <SansText variant="caption" style={styles.calendarLegend}>
            {CALENDAR_CHECKED_LEGEND_COPY}
          </SansText>
        </View>

        {!overviewEmpty ? (
          <>
            <Hairline style={styles.sectionDivider} />

            {/* 亲友读书打卡墙（云端已过滤 historical: true） */}
            <SectionHead
              title="亲友读书打卡"
              count={feedItems.length > 0 ? `${feedItems.length} 条` : undefined}
              subtitle="展示亲友最近的真实打卡，历史补录不会混进来。"
            />
            <View style={styles.sectionGap}>
              {feedItems.length === 0 ? (
                <SansText variant="meta" style={styles.emptyHint}>
                  还没有亲友分享打卡，去今日页或点底部「+」打卡，默认会分享给书友。
                </SansText>
              ) : (
                <View style={styles.feedList}>
                  {feedItems.map((item, index) => (
                    <View key={item.checkinId}>
                      {index === 0 ? null : <Hairline style={styles.feedDivider} />}
                      <ClubFeedRow
                        item={item}
                        onToggleLike={(target, nextLiked) => {
                          void handleToggleLike(target, nextLiked);
                        }}
                      />
                    </View>
                  ))}
                </View>
              )}
            </View>
          </>
        ) : null}

        {/* 展台调试与探针（默认折叠；正式包整块不渲染） */}
        {shouldRenderDevProbe(__DEV__) ? (
          <DevProbeSection
            clubUnread={clubUnread}
            onToggleUnread={onToggleUnread}
            threeKeyNav={threeKeyNav}
            onToggleThreeKey={onToggleThreeKey}
            onOpenWelcome={onOpenWelcome}
            forceReducedMotion={forceReducedMotion}
            onToggleReducedMotion={onToggleReducedMotion}
            onPoke={onPoke}
            bottomInset={bottomInset}
            bootValue={bootValue}
            sqliteValue={sqliteValue}
            {...(probeLinks !== undefined ? { probeLinks } : {})}
          />
        ) : null}
      </ScrollView>
    </SplitScreen>
  );
}

const styles = StyleSheet.create({
  scrollBody: {
    paddingBottom: 24,
  },
  offlineBanner: {
    marginBottom: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    backgroundColor: colors.wash,
  },
  offlineBannerText: {
    color: colors.ink2,
  },
  offlineEmptyWell: {
    paddingHorizontal: 16,
    paddingVertical: 16,
    rowGap: 6,
  },
  offlineEmptyCopy: {
    fontSize: 14,
    lineHeight: 21,
    color: colors.ink2,
  },
  emptyActions: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    marginTop: 8,
  },
  sprintPackChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 8,
    rowGap: 8,
    marginTop: 4,
  },
  wellChip: {
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.hairline,
  },
  packChipDisabled: {
    opacity: 0.45,
  },
  calendarLegend: {
    marginTop: 8,
    color: colors.ink2,
  },
  summaryRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingVertical: 6,
  },
  summaryLeft: {
    flexShrink: 1,
    rowGap: 2,
  },
  summaryCaption: {
    color: colors.ink3,
  },
  summarySub: {
    color: colors.ink3,
  },
  summaryActions: {
    alignItems: 'flex-end',
    rowGap: 8,
  },
  sectionDivider: {
    marginVertical: 14,
  },
  sectionGap: {
    paddingTop: 8,
  },
  emptyHint: {
    paddingHorizontal: 4,
    paddingVertical: 10,
    color: colors.ink3,
  },
  leaderboardList: {
    rowGap: 0,
  },
  leaderboardRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    paddingVertical: 4,
  },
  rankNumber: {
    width: 20,
    color: colors.ink3,
  },
  leaderboardBody: {
    flex: 1,
  },
  leaderboardName: {
    color: colors.ink,
  },
  leaderboardMeta: {
    marginTop: 2,
    color: colors.ink3,
  },
  pokeKey: {
    minHeight: 36,
    minWidth: 48,
    paddingHorizontal: 10,
    borderRadius: 9999,
    backgroundColor: colors.wash,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pokeKeyText: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '600',
    color: colors.ink2,
  },
  sprintCard: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    rowGap: 6,
  },
  sprintHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 10,
  },
  sprintHeadLeft: {
    flex: 1,
    rowGap: 2,
  },
  sprintPhase: {
    color: colors.ink3,
  },
  sprintTitle: {
    color: colors.ink,
  },
  sprintStatus: {
    fontSize: 13.5,
    lineHeight: 20,
    color: colors.ink2,
  },
  sprintWindow: {
    color: colors.ink3,
  },
  sprintButton: {
    marginTop: 8,
  },
  badgeBlock: {
    alignItems: 'center',
    paddingVertical: 8,
  },
  sprintBoard: {
    marginTop: 4,
  },
  sprintBoardDivider: {
    marginVertical: 8,
  },
  sprintBoardRow: {
    minHeight: 34,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
  },
  sprintBoardRank: {
    width: 18,
    color: colors.ink3,
  },
  sprintBoardName: {
    flex: 1,
    fontSize: 13.5,
    lineHeight: 19,
    color: colors.ink,
  },
  sprintBoardPoints: {
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: '600',
    color: colors.ink2,
  },
  feedList: {
    rowGap: 0,
  },
  feedDivider: {
    marginVertical: 10,
  },
  feedRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    columnGap: 10,
  },
  feedBody: {
    flex: 1,
    rowGap: 2,
  },
  feedName: {
    color: colors.ink,
  },
  feedNote: {
    fontSize: 14,
    lineHeight: 21,
    color: colors.ink,
  },
  feedMeta: {
    color: colors.ink3,
  },
  unboundCard: {
    paddingVertical: 12,
    rowGap: 12,
  },
  unboundTitle: {
    color: colors.ink,
  },
  unboundBody: {
    fontSize: 14,
    lineHeight: 22,
    color: colors.ink2,
  },
  unboundActions: {
    marginTop: 4,
  },
  unboundLinks: {
    marginTop: 2,
  },
  unboundHint: {
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.ink3,
  },
  loadingHint: {
    paddingVertical: 8,
    color: colors.ink3,
  },
  rowGroup: {
    paddingTop: 4,
  },
  trailingMeta: {
    color: colors.ink3,
  },
  pressed: {
    opacity: 0.7,
  },
});
