/**
 * 书院页数据控制器（T-M4-B5a / VAN-254 + VAN-255）。
 *
 * 纯 React Hook + 服务层编排（不直接写 SQL / HTTP）：
 * - 读取本机绑定状态与真实打卡日期集合；
 * - 离线秒读 `club_overview_cache`，在线刷新总览 + 冲榜赛 + 云书包清单；
 * - 未读拍一拍：点亮底栏未读点 + 弹胶囊 + 标记已读消点；
 * - 拍一拍（409 当日上限温和提示）、打卡墙点赞、院长一键发起冲榜赛、手动同步刷新。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { toShanghaiDate, toShanghaiWeekStart } from '@glint/core';

import { expoSecureSecretStore } from '../ai';
import { showPillToast } from '../components';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import { countPendingSyncOutbox } from '../db/outbox';
import { buildCalendarModel } from './calendar-view-model';
import {
  describeClubApiError,
  describeManualRefreshFeedback,
  type ClubOverviewFailureState,
  type ClubOverviewFetchFailure,
} from './view-model';
import {
  buildSprintPackSelection,
  computeSprintDisplayRemainingSeconds,
  readMonotonicNowMs,
  resolveSprintCreatePack,
  SPRINT_NO_ELIGIBLE_PACK_COPY,
  type SprintPackSelection,
} from './sprint-view-model';
import { SPRINT_BASE_SECONDS, SPRINT_GRACE_SECONDS } from '@glint/core';
import { readClubOverviewCache } from '../sync/club-cache';
import { readClubSyncStatus } from '../sync/club-config-store';
import {
  createClubSprint,
  fetchClubOverview,
  fetchCurrentSprint,
  markClubPokesRead,
  pokeClubMember,
  syncClubNow,
  toggleClubCheckinLike,
} from '../sync/club-session-service';
import { fetchCloudPackManifest } from '../sync/cloud-packs-service';
import {
  createDriverPendingSyncScheduler,
  DEFAULT_PENDING_SYNC_INTERVAL_MS,
  flushPendingSyncOnce,
  type PendingSyncScheduler,
} from '../sync/pending-sync';
import type {
  ClubFeedItem,
  ClubLeaderboardEntry,
  ClubOverviewData,
  CloudPackManifestEntry,
  SprintCurrentResponse,
} from '../sync';

/** 取驱动：优先单例，否则触发一次初始化。 */
export async function resolveClubDriver(): Promise<SqliteDriver | null> {
  const existing = getMobileDatabase();
  if (existing !== null) {
    return existing;
  }
  const init = await initMobileLocalDatabase();
  return init.ok ? init.driver : null;
}

/** 本机真实打卡日期集合（`action_checkins`，仅非历史）。 */
export async function readLocalCheckinDates(driver: SqliteDriver): Promise<readonly string[]> {
  try {
    const rows = await driver.getAll<{ readonly local_date: string }>(
      'SELECT DISTINCT local_date FROM action_checkins WHERE historical = 0 ORDER BY local_date ASC',
    );
    return rows.map((row) => row.local_date);
  } catch {
    return [];
  }
}

/** `useClubTab` 选项。 */
export interface UseClubTabOptions {
  readonly active: boolean;
  readonly refreshToken?: number;
  readonly onClubUnreadChange: (unread: boolean) => void;
  readonly onClubDataChanged?: () => void;
  readonly onClubOverviewChanged?: () => void;
}

/** `refreshAll` 结果：`failure === 'none'` 表示总览在线拉取成功。 */
export interface ClubRefreshOutcome {
  readonly failure: ClubOverviewFetchFailure;
}

/** `useClubTab` 返回值。 */
export interface ClubTabController {
  readonly bound: boolean | null;
  readonly selfMemberId: string;
  readonly selfRole: string;
  readonly overview: ClubOverviewData | null;
  readonly overviewLoading: boolean;
  readonly sprint: SprintCurrentResponse | null;
  readonly cloudPacks: readonly CloudPackManifestEntry[];
  /** 发起答题赛选书视图（默认第一本满 10 题的合格书包；不足 10 题禁用）。 */
  readonly sprintPackSelection: SprintPackSelection;
  readonly creatingSprint: boolean;
  /** 离线中（当前展示的是上次缓存数据；在线刷新成功后归 false）。 */
  readonly offline: boolean;
  /**
   * 总览拉取失败状态（UX-19）：区分 `none`（在线成功）/ `offline` /
   * `server`（5xx 等服务端异常）/ `unauthorized`（401）。
   */
  readonly overviewFailure: ClubOverviewFailureState;
  /** 冲榜赛剩余秒数（服务端基准 + 本机单调流逝，每 500ms 更新）。 */
  readonly sprintRemainingSeconds: number;
  readonly calendarModel: ReturnType<typeof buildCalendarModel>;
  readonly feedItems: readonly ClubFeedItem[];
  readonly refreshAll: () => Promise<ClubRefreshOutcome>;
  readonly handleManualRefresh: () => Promise<void>;
  readonly handlePoke: (entry: ClubLeaderboardEntry) => Promise<void>;
  readonly handleToggleLike: (item: ClubFeedItem, nextLiked: boolean) => Promise<void>;
  readonly handleSelectSprintPack: (packId: string | null) => void;
  readonly handleCreateSprint: (packId?: string) => Promise<void>;
}

/** 书院页数据控制器。 */
export function useClubTab(options: UseClubTabOptions): ClubTabController {
  const { active, refreshToken = 0, onClubUnreadChange, onClubDataChanged, onClubOverviewChanged } = options;
  const mountedRef = useRef(true);
  const [bound, setBound] = useState<boolean | null>(null);
  const [selfMemberId, setSelfMemberId] = useState('');
  const [selfRole, setSelfRole] = useState('member');
  const [overview, setOverview] = useState<ClubOverviewData | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [sprint, setSprint] = useState<SprintCurrentResponse | null>(null);
  const [cloudPacks, setCloudPacks] = useState<readonly CloudPackManifestEntry[]>([]);
  const [sprintPackChoice, setSprintPackChoice] = useState<string | null>(null);
  const [creatingSprint, setCreatingSprint] = useState(false);
  const [offline, setOffline] = useState(false);
  const [overviewFailure, setOverviewFailure] = useState<ClubOverviewFailureState>('none');
  const [checkinDates, setCheckinDates] = useState<readonly string[]>([]);
  const [likeOverrides, setLikeOverrides] = useState<
    ReadonlyMap<string, { readonly liked: boolean; readonly likeCount: number }>
  >(new Map());
  const unreadAnnouncedRef = useRef<string>('');
  /** 冲榜倒计时权威基准（服务端 serverNowMs + 本机单调时钟锚点）。 */
  const [sprintRemainingSeconds, setSprintRemainingSeconds] = useState(0);
  const sprintClockRef = useRef<{
    readonly serverNowMs: number;
    readonly deadlineMs: number;
    readonly monotonicAtFetch: number | null;
  } | null>(null);

  /** 单调时钟（毫秒）：仅计算本机流逝；不可用时返回 null，绝不回退系统时间。 */
  const monotonicNowMs = useCallback((): number | null => readMonotonicNowMs(), []);

  /** 服务端响应到达：记录倒计时基准。 */
  const anchorSprintClock = useCallback((data: SprintCurrentResponse): void => {
    if (data.sprint === null || data.memberState !== 'in_progress' || data.timer === null) {
      sprintClockRef.current = null;
      setSprintRemainingSeconds(0);
      return;
    }
    const monotonic = monotonicNowMs();
    // 卡片倒计时与答题页同口径：扣除 30 秒服务端宽限并钳制 05:00（小问题-3）。
    const anchored = computeSprintDisplayRemainingSeconds(
      data.timer.deadlineMs,
      data.serverNowMs,
      0,
      SPRINT_GRACE_SECONDS,
      SPRINT_BASE_SECONDS,
    );
    if (monotonic === null) {
      // 无单调时钟：保持服务端锚点不前进（不采信系统日期时间）。
      sprintClockRef.current = {
        serverNowMs: data.serverNowMs,
        deadlineMs: data.timer.deadlineMs,
        monotonicAtFetch: null,
      };
      setSprintRemainingSeconds(anchored);
      return;
    }
    sprintClockRef.current = {
      serverNowMs: data.serverNowMs,
      deadlineMs: data.timer.deadlineMs,
      monotonicAtFetch: monotonic,
    };
    setSprintRemainingSeconds(anchored);
  }, [monotonicNowMs]);

  // 冲榜倒计时心跳：服务端基准 + 本机单调流逝。
  useEffect(() => {
    if (sprintClockRef.current === null) {
      return undefined;
    }
    const timer = setInterval(() => {
      const clock = sprintClockRef.current;
      if (clock === null) {
        return;
      }
      const nowMonotonic = monotonicNowMs();
      const elapsed =
        nowMonotonic === null || clock.monotonicAtFetch === null
          ? 0
          : Math.max(0, nowMonotonic - clock.monotonicAtFetch);
      setSprintRemainingSeconds(
        computeSprintDisplayRemainingSeconds(
          clock.deadlineMs,
          clock.serverNowMs,
          elapsed,
          SPRINT_GRACE_SECONDS,
          SPRINT_BASE_SECONDS,
        ),
      );
    }, 500);
    return () => {
      clearInterval(timer);
    };
  }, [monotonicNowMs, sprintRemainingSeconds]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** 读取本机绑定状态与打卡日期集合。 */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const driver = await resolveClubDriver();
      if (driver === null || cancelled) {
        if (!cancelled) {
          setBound(false);
        }
        return;
      }
      try {
        const status = await readClubSyncStatus(driver, expoSecureSecretStore);
        if (cancelled) {
          return;
        }
        const isBound = status.configured && status.hasToken && status.member !== null;
        setBound(isBound);
        setSelfMemberId(status.member?.memberId ?? '');
        setSelfRole(status.member?.role ?? 'member');
        setCheckinDates(await readLocalCheckinDates(driver));
        if (!isBound) {
          // 未绑定：清掉可能残留的旧身份展示状态。
          setOverview(null);
          setSprint(null);
          setOverviewFailure('none');
        }
      } catch {
        if (!cancelled) {
          setBound(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshToken]);

  /** 离线秒读缓存：绑定后立即用最新缓存渲染一帧。 */
  const loadCacheFirst = useCallback(async (): Promise<void> => {
    const driver = await resolveClubDriver();
    if (driver === null) {
      return;
    }
    try {
      // `club_overview_cache` 以上海自然周的周一（week_start）为主键。
      const weekStart = toShanghaiWeekStart(toShanghaiDate(Date.now()));
      const cached = await readClubOverviewCache(driver, weekStart);
      if (cached !== null && mountedRef.current) {
        const data = cached as unknown as ClubOverviewData;
        if (Array.isArray(data.leaderboard) && Array.isArray(data.feed)) {
          setOverview((previous) => previous ?? data);
        }
      }
    } catch {
      // 忽略缓存读失败。
    }
  }, []);

  /** 在线同步刷新：总览 + 冲榜赛 + 云书包（院长发起冲榜用）。 */
  const refreshAll = useCallback(async (): Promise<ClubRefreshOutcome> => {
    const driver = await resolveClubDriver();
    if (driver === null || !mountedRef.current) {
      return { failure: 'error' };
    }
    let fetchFailure: ClubOverviewFetchFailure = 'error';
    setOverviewLoading(true);
    try {
      // 离线打卡 / 待确认事件：刷新总览前先补传，书院的「我的本周总分」才能立刻对上。
      try {
        if ((await countPendingSyncOutbox(driver)) > 0) {
          await flushPendingSyncOnce(driver, expoSecureSecretStore);
        }
      } catch {
        // 补传失败（离线）不阻塞总览拉取。
      }
      const result = await fetchClubOverview(driver, expoSecureSecretStore);
      if (mountedRef.current) {
        if (result.ok) {
          setOverview(result.data);
          setLikeOverrides(new Map());
          // `source === 'cache'` 说明在线拉取失败、回退到了上次缓存。
          setOffline(result.source === 'cache');
          fetchFailure = result.source === 'cache' ? 'offline' : 'none';
          setOverviewFailure(result.source === 'cache' ? 'offline' : 'none');
          // UX-04：在线总览已把本人最新 role 写回本地，这里同步刷新 UI 角色。
          if (result.selfRole !== null && result.selfRole.length > 0) {
            setSelfRole(result.selfRole);
          }
        } else if (result.kind === 'network' || result.kind === 'timeout') {
          setOffline(true);
          fetchFailure = 'offline';
          setOverviewFailure('offline');
        } else if (result.kind === 'unauthorized') {
          setOffline(false);
          fetchFailure = 'unauthorized';
          setOverviewFailure('unauthorized');
        } else {
          // 5xx / 非法响应等服务端异常：与离线区分，避免空态伪装成 0 人 0 分。
          setOffline(false);
          fetchFailure = 'error';
          setOverviewFailure('server');
        }
      } else if (result.ok) {
        fetchFailure = result.source === 'cache' ? 'offline' : 'none';
      } else if (result.kind === 'network' || result.kind === 'timeout') {
        fetchFailure = 'offline';
      } else if (result.kind === 'unauthorized') {
        fetchFailure = 'unauthorized';
      }
      const sprintResult = await fetchCurrentSprint(driver, expoSecureSecretStore);
      if (mountedRef.current && sprintResult.ok) {
        setSprint(sprintResult.data);
        anchorSprintClock(sprintResult.data);
      }
      if (mountedRef.current) {
        const status = await readClubSyncStatus(driver, expoSecureSecretStore);
        const latestRole = status.member?.role ?? 'member';
        setSelfRole(latestRole);
        if (latestRole === 'admin') {
          const manifest = await fetchCloudPackManifest(driver, expoSecureSecretStore);
          if (mountedRef.current && manifest.ok) {
            setCloudPacks(manifest.manifest.packs);
          }
        } else {
          // 旧院长被移交后同步降级：清掉院长专属的云端书包选择。
          setCloudPacks([]);
        }
        setCheckinDates(await readLocalCheckinDates(driver));
      }
      // 有未读拍一拍：点亮底栏未读点 + 弹胶囊 + 已读消点。
      if (mountedRef.current && result.ok) {
        const data = result.data;
        if (data.unreadPokeCount > 0 && active) {
          const first = data.unreadPokes[0];
          const announceKey = `${data.unreadPokeCount}:${first?.pokeId ?? ''}`;
          if (unreadAnnouncedRef.current !== announceKey) {
            unreadAnnouncedRef.current = announceKey;
            showPillToast({
              message:
                first !== undefined
                  ? `${first.displayName} 轻轻拍了你一下，邀你一起读书`
                  : `有 ${data.unreadPokeCount} 位书友轻轻拍了拍你`,
              kind: 'poke',
            });
          }
          onClubUnreadChange(true);
          const maxCreatedAt = data.unreadPokes.reduce(
            (max, item) => (item.createdAtMs > max ? item.createdAtMs : max),
            0,
          );
          const marked = await markClubPokesRead(
            driver,
            expoSecureSecretStore,
            maxCreatedAt > 0 ? maxCreatedAt : undefined,
          );
          if (marked.ok && mountedRef.current) {
            onClubUnreadChange(false);
          }
        } else if (data.unreadPokeCount === 0) {
          onClubUnreadChange(false);
        }
      }
    } catch {
      // 离线 / 异常：保留缓存帧，绝不崩页。
      fetchFailure = 'offline';
      if (mountedRef.current) {
        setOffline(true);
        setOverviewFailure('offline');
      }
    } finally {
      if (mountedRef.current) {
        setOverviewLoading(false);
      }
    }
    return { failure: fetchFailure };
  }, [active, onClubUnreadChange]);

  useEffect(() => {
    if (bound !== true) {
      return;
    }
    void loadCacheFirst();
    if (active) {
      void refreshAll();
    }
  }, [active, bound, loadCacheFirst, refreshAll, refreshToken]);

  /**
   * 停留在书院页时的离线补传：前台每 20s 检查一次 pending 事件，
   * 补传成功后立刻重拉总览，让「我的本周总分」跟上刚确认的离线打卡。
   */
  useEffect(() => {
    if (bound !== true || !active) {
      return undefined;
    }
    let cancelled = false;
    let scheduler: PendingSyncScheduler | null = null;
    void (async () => {
      const driver = await resolveClubDriver();
      if (cancelled || driver === null) {
        return;
      }
      const next = createDriverPendingSyncScheduler({
        driver,
        secretStore: expoSecureSecretStore,
        intervalMs: DEFAULT_PENDING_SYNC_INTERVAL_MS,
        isActive: () => AppState.currentState !== 'background',
        onSynced: () => {
          void refreshAll();
        },
      });
      scheduler = next;
      next.start();
    })();
    return () => {
      cancelled = true;
      scheduler?.stop();
    };
  }, [active, bound, refreshAll]);

  /** 手动刷新：同步一轮 + 重拉总览 / 冲榜；按真实结果提示，绝不假报已同步。 */
  const handleManualRefresh = useCallback(async (): Promise<void> => {
    if (overviewLoading) {
      return;
    }
    const driver = await resolveClubDriver();
    if (driver === null) {
      return;
    }
    const syncResult = await syncClubNow(driver, expoSecureSecretStore);
    const refreshOutcome = await refreshAll();
    const feedback = describeManualRefreshFeedback({
      syncStatus: syncResult.status,
      overviewFailure: refreshOutcome.failure,
    });
    showPillToast({ message: feedback.message, kind: feedback.tone });
    onClubDataChanged?.();
  }, [onClubDataChanged, overviewLoading, refreshAll]);

  /** 拍一拍：409 club.poke_daily_limit 温和胶囊提示。 */
  const handlePoke = useCallback(async (entry: ClubLeaderboardEntry): Promise<void> => {
    if (entry.pokedTodayByMe) {
      showPillToast({ message: '今天已经拍过这位书友啦，明天再来打招呼吧', kind: 'poke' });
      return;
    }
    const driver = await resolveClubDriver();
    if (driver === null) {
      return;
    }
    const result = await pokeClubMember(driver, expoSecureSecretStore, entry.memberId);
    if (!mountedRef.current) {
      return;
    }
    if (result.ok) {
      setOverview((previous) =>
        previous === null
          ? previous
          : {
              ...previous,
              leaderboard: previous.leaderboard.map((row) =>
                row.memberId === entry.memberId ? { ...row, pokedTodayByMe: true } : row,
              ),
            },
      );
      showPillToast({ message: `拍了拍 ${entry.displayName}`, kind: 'poke' });
      return;
    }
    if (result.errorCode === 'club.poke_daily_limit') {
      setOverview((previous) =>
        previous === null
          ? previous
          : {
              ...previous,
              leaderboard: previous.leaderboard.map((row) =>
                row.memberId === entry.memberId ? { ...row, pokedTodayByMe: true } : row,
              ),
            },
      );
      showPillToast({ message: '今天已经拍过这位书友啦，明天再来打招呼吧', kind: 'poke' });
      return;
    }
    showPillToast({ message: describeClubApiError(result, Date.now()), kind: 'poke' });
  }, []);

  /** 点赞 / 取消点赞打卡墙某条。 */
  const handleToggleLike = useCallback(
    async (item: ClubFeedItem, nextLiked: boolean): Promise<void> => {
      const driver = await resolveClubDriver();
      if (driver === null) {
        return;
      }
      const result = await toggleClubCheckinLike(
        driver,
        expoSecureSecretStore,
        item.checkinId,
        nextLiked,
      );
      if (!mountedRef.current) {
        return;
      }
      if (result.ok) {
        setLikeOverrides((previous) => {
          const next = new Map(previous);
          next.set(item.checkinId, {
            liked: result.data.liked,
            likeCount: result.data.likeCount,
          });
          return next;
        });
      } else {
        showPillToast({ message: describeClubApiError(result, Date.now()), kind: 'poke' });
      }
    },
    [],
  );

  const sprintPackSelection = useMemo(
    () => buildSprintPackSelection(cloudPacks, sprintPackChoice),
    [cloudPacks, sprintPackChoice],
  );

  /** 切换发起答题赛所选书包（不可选 / 不合规的会在选择模型里回退到默认合格书包）。 */
  const handleSelectSprintPack = useCallback((packId: string | null): void => {
    setSprintPackChoice(packId);
  }, []);

  /** 院长发起周末冲榜赛：使用用户所选书包（默认第一本满 10 题的合格书包）。 */
  const handleCreateSprint = useCallback(async (requestedPackId?: string): Promise<void> => {
    if (creatingSprint) {
      return;
    }
    const driver = await resolveClubDriver();
    if (driver === null) {
      return;
    }
    const manifest = await fetchCloudPackManifest(driver, expoSecureSecretStore);
    if (!manifest.ok) {
      showPillToast({ message: describeClubApiError(manifest, Date.now()), kind: 'poke' });
      return;
    }
    const targetPack = resolveSprintCreatePack(
      manifest.manifest.packs,
      requestedPackId ?? sprintPackSelection.selectedPackId,
    );
    if (targetPack === null) {
      showPillToast({ message: SPRINT_NO_ELIGIBLE_PACK_COPY, kind: 'poke' });
      return;
    }
    setCreatingSprint(true);
    try {
      const created = await createClubSprint(driver, expoSecureSecretStore, {
        packId: targetPack.packId,
        title: `周末答题赛 · ${targetPack.title}`,
      });
      if (!mountedRef.current) {
        return;
      }
      if (created.ok) {
        showPillToast({ message: '周末答题赛已发起，书友可以来挑战了', kind: 'checkin' });
        const sprintResult = await fetchCurrentSprint(driver, expoSecureSecretStore);
        if (mountedRef.current && sprintResult.ok) {
          setSprint(sprintResult.data);
        }
        onClubOverviewChanged?.();
      } else {
        showPillToast({ message: describeClubApiError(created, Date.now()), kind: 'poke' });
      }
    } finally {
      if (mountedRef.current) {
        setCreatingSprint(false);
      }
    }
  }, [creatingSprint, onClubOverviewChanged, sprintPackSelection.selectedPackId]);

  const calendarModel = useMemo(() => buildCalendarModel(checkinDates, Date.now()), [checkinDates]);

  const feedItems = useMemo<readonly ClubFeedItem[]>(() => {
    if (overview === null) {
      return [];
    }
    return overview.feed.map((item) => {
      const override = likeOverrides.get(item.checkinId);
      return override === undefined
        ? item
        : { ...item, likedByMe: override.liked, likeCount: override.likeCount };
    });
  }, [likeOverrides, overview]);

  return {
    bound,
    selfMemberId,
    selfRole,
    overview,
    overviewLoading,
    sprint,
    cloudPacks,
    sprintPackSelection,
    creatingSprint,
    offline,
    overviewFailure,
    sprintRemainingSeconds,
    calendarModel,
    feedItems,
    refreshAll,
    handleManualRefresh,
    handlePoke,
    handleToggleLike,
    handleSelectSprintPack,
    handleCreateSprint,
  };
}
