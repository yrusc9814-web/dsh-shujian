/**
 * 今日页控制器（VAN-247）。
 *
 * 职责边界：
 * - 数据：本机 SQLite 今日快照（`readTodaySnapshot`），一切计数 / 得分 / 连击
 *   都来自 `db/today-store`，本文件绝不重算口径、绝不写 SQL；
 * - 动作：`refresh` 重取、`rotateInspiration` 换一条书见、`toggleFavorite` 红心、
 *   `saveNote` 写感悟并收藏、`writeCheckin` 落一条书见于行；
 * - 每次成功落库都回调 `onChanged`，让宿主刷新书架 / 单书详情；
 * - 所有失败收敛为温和中文 `errorMessage` 与胶囊提示，绝不向 UI 抛栈。
 *
 * 并发控制：
 * - `busyRef` 串行化写动作，连点不会叠两次库写；
 * - `tokenRef` 给 refresh 编号，迟到的旧快照绝不覆盖新结果；
 * - `mountedRef` 防卸载后 setState。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

import { expoSecureSecretStore } from '../ai';
import { showPillToast } from '../components';
import {
  localDateOf,
  readCheckinHistory,
  writeBookActionCheckin,
  type CheckinHistoryRecord,
} from '../db/checkin-store';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import { countPendingSyncOutbox } from '../db/outbox';
import { hasJoinedClub } from '../library/use-library';
import {
  bumpTodayRotationIndex,
  readTodayRotationIndex,
  readTodaySnapshot,
  saveTodayInspirationNote,
  toggleTodayInspirationFavorite,
  type TodaySnapshot,
} from '../db/today-store';
import {
  createDriverPendingSyncScheduler,
  DEFAULT_PENDING_SYNC_INTERVAL_MS,
  type PendingSyncScheduler,
} from '../sync/pending-sync';
import { buildFavoriteToast, buildNoteToast } from './view-model';

/** `useToday` 选项。 */
export interface UseTodayOptions {
  /** 任一动作成功落库后回调（宿主刷新书架 / 详情）。 */
  readonly onChanged?: () => void;
  /**
   * 宿主数据版本号：阅读器关闭、训练落库、其它页面写入后递增。
   * 值变化时重读本机快照（不重置轮换游标，不打断当前输入）。
   */
  readonly refreshToken?: number;
}

/** 打卡回看列表加载状态。 */
export type CheckinHistoryStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 今日页控制器。 */
export interface TodayController {
  readonly status: 'loading' | 'ready' | 'error';
  readonly snapshot: TodaySnapshot | null;
  readonly errorMessage: string | null;
  readonly busy: boolean;
  /** 本机当前是否已加入书院（决定打卡表单是否显示「仅自己可见」开关）。 */
  readonly joinedClub: boolean;
  /** 自己的本地打卡回看记录（F1，按日期倒序）。 */
  readonly checkinHistory: readonly CheckinHistoryRecord[];
  readonly checkinHistoryStatus: CheckinHistoryStatus;
  readonly loadCheckinHistory: () => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly rotateInspiration: () => Promise<void>;
  readonly toggleFavorite: () => Promise<void>;
  readonly saveNote: (note: string) => Promise<boolean>;
  readonly writeCheckin: (note: string) => Promise<boolean>;
}

/** 库尚未就绪 / 读失败时的统一温和提示。 */
const ERROR_LOAD = '今日数据还没读出来，稍后再试一次。';
/** 库不可用（初始化失败）。 */
const ERROR_UNAVAILABLE = '本地书房还没有准备好，稍后再试一次。';
/** 写库失败。 */
const ERROR_WRITE = '这一步没有存上，稍后再试一次。';

/** 今日页控制器。 */
export function useToday(options: UseTodayOptions = {}): TodayController {
  const mountedRef = useRef(true);
  const driverRef = useRef<SqliteDriver | null>(null);
  const tokenRef = useRef(0);
  const busyRef = useRef(false);
  const rotationRef = useRef(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [snapshot, setSnapshot] = useState<TodaySnapshot | null>(null);
  /** 快照镜像：AppState 回调里要读最新快照，不能依赖闭包陈旧值。 */
  const snapshotRef = useRef<TodaySnapshot | null>(null);
  /** 是否还有待推送的本地同步事件（存在时才启动前台补传调度器）。 */
  const [hasPendingSync, setHasPendingSync] = useState(false);
  const syncSchedulerRef = useRef<PendingSyncScheduler | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [joinedClub, setJoinedClub] = useState(false);
  const [checkinHistory, setCheckinHistory] = useState<readonly CheckinHistoryRecord[]>([]);
  const [checkinHistoryStatus, setCheckinHistoryStatus] =
    useState<CheckinHistoryStatus>('idle');

  const onChangedRef = useRef(options.onChanged);
  useEffect(() => {
    onChangedRef.current = options.onChanged;
  }, [options.onChanged]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 让所有在途 refresh 的 token 立即失效。
      tokenRef.current += 1;
    };
  }, []);

  const resolveDriver = useCallback(async (): Promise<SqliteDriver | null> => {
    const existing = driverRef.current ?? getMobileDatabase();
    if (existing !== null) {
      driverRef.current = existing;
      return existing;
    }
    try {
      const init = await initMobileLocalDatabase();
      if (!init.ok) {
        return null;
      }
      driverRef.current = init.driver;
      return init.driver;
    } catch {
      return null;
    }
  }, []);

  /** 按给定轮换序号重取快照；迟到结果按 token 丢弃。 */
  const load = useCallback(
    async (driver: SqliteDriver, rotationIndex: number): Promise<void> => {
      const token = tokenRef.current + 1;
      tokenRef.current = token;
      // M-13：同一次 `now` 同时给出设备本地日与上海自然周的锚点，
      // 跨零点 / 跨时区都不会把两套口径算歪。
      const now = new Date();
      try {
        const next = await readTodaySnapshot(driver, {
          asOfLocalDate: localDateOf(now),
          rotationIndex,
          nowMs: now.getTime(),
        });
        let pendingCount = 0;
        try {
          pendingCount = await countPendingSyncOutbox(driver);
        } catch {
          pendingCount = 0;
        }
        if (!mountedRef.current || token !== tokenRef.current) {
          return;
        }
        snapshotRef.current = next;
        setSnapshot(next);
        setHasPendingSync(pendingCount > 0);
        setStatus('ready');
        setErrorMessage(null);
        // 是否已加入书院：与书院页同口径（服务地址 + 成员资料 + 会话 Token）。
        // 读取失败一律按「未加入」处理，绝不误把打卡默认公开；不阻塞快照先展示。
        let joined = false;
        try {
          joined = await hasJoinedClub(driver, expoSecureSecretStore);
        } catch {
          joined = false;
        }
        if (!mountedRef.current || token !== tokenRef.current) {
          return;
        }
        setJoinedClub(joined);
      } catch {
        if (!mountedRef.current || token !== tokenRef.current) {
          return;
        }
        setStatus('error');
        setErrorMessage(ERROR_LOAD);
      }
    },
    [],
  );

  /** 首次挂载：解析驱动 → 读轮换游标 → 读快照。 */
  useEffect(() => {
    let cancelled = false;
    const boot = async (): Promise<void> => {
      const driver = await resolveDriver();
      if (!mountedRef.current || cancelled) {
        return;
      }
      if (driver === null) {
        setStatus('error');
        setErrorMessage(ERROR_UNAVAILABLE);
        return;
      }
      let rotation = 0;
      try {
        rotation = await readTodayRotationIndex(driver);
      } catch {
        rotation = 0;
      }
      if (!mountedRef.current || cancelled) {
        return;
      }
      rotationRef.current = rotation;
      await load(driver, rotation);
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [load, resolveDriver]);

  /** 手动重取（下拉 / 重试 / 落库后）。 */
  const refresh = useCallback(async (): Promise<void> => {
    const driver = await resolveDriver();
    if (!mountedRef.current) {
      return;
    }
    if (driver === null) {
      setStatus('error');
      setErrorMessage(ERROR_UNAVAILABLE);
      return;
    }
    await load(driver, rotationRef.current);
  }, [load, resolveDriver]);

  /**
   * 宿主数据版本号变化：重读快照。
   *
   * 首次取值（含挂载时的 0）跳过，避免与上面的 boot effect 双读；
   * 之后每次递增都只做一次静默重取，绝不重置轮换游标或草稿。
   */
  const hostTokenRef = useRef<number | null>(null);
  const refreshToken = options.refreshToken ?? 0;
  useEffect(() => {
    if (hostTokenRef.current === null) {
      hostTokenRef.current = refreshToken;
      return;
    }
    if (hostTokenRef.current === refreshToken) {
      return;
    }
    hostTokenRef.current = refreshToken;
    void refresh();
  }, [refresh, refreshToken]);

  /**
   * 离线打卡自动补传（T-M5-UX1-FIX-A-round2 / 高频-3）：
   * 本机还有 pending 事件时，前台每 20s 检查一次（关掉飞行模式后 2 分钟内自动推上去），
   * 打卡后 / 从后台回到前台时立即尝试；同步成功后重读快照，待确认提示随之消失。
   */
  useEffect(() => {
    if (!hasPendingSync) {
      syncSchedulerRef.current?.stop();
      syncSchedulerRef.current = null;
      return undefined;
    }
    const driver = driverRef.current;
    if (driver === null) {
      return undefined;
    }
    const scheduler = createDriverPendingSyncScheduler({
      driver,
      secretStore: expoSecureSecretStore,
      intervalMs: DEFAULT_PENDING_SYNC_INTERVAL_MS,
      isActive: () => AppState.currentState !== 'background',
      onSynced: () => {
        void refresh();
      },
    });
    syncSchedulerRef.current = scheduler;
    scheduler.start();
    return () => {
      scheduler.stop();
      if (syncSchedulerRef.current === scheduler) {
        syncSchedulerRef.current = null;
      }
    };
  }, [hasPendingSync, refresh]);

  /**
   * App 从后台回到前台：立即尝试补传离线期间攒下的 pending 事件，
   * 若本地自然日已经变化，立刻重读快照 —— 「今日三项轻行动 / 连击 / 到期复习」绝不隔夜还停在昨天。
   */
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (next) => {
      if (next !== 'active') {
        return;
      }
      syncSchedulerRef.current?.triggerNowSafe();
      const latest = snapshotRef.current;
      if (latest === null) {
        return;
      }
      if (localDateOf() !== latest.asOfLocalDate) {
        void refresh();
      }
    });
    return () => {
      subscription.remove();
    };
  }, [refresh]);

  /** 写动作统一串行化：占锁 → 执行 → 释放，返回是否真的执行了。 */
  const runBusy = useCallback(async (task: () => Promise<void>): Promise<void> => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    if (mountedRef.current) {
      setBusy(true);
    }
    try {
      await task();
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, []);

  /** 换一条书见：递增游标 → 用新序号重取；只有一条池子时无事可做。 */
  const rotateInspiration = useCallback(async (): Promise<void> => {
    await runBusy(async () => {
      const driver = await resolveDriver();
      if (!mountedRef.current || driver === null) {
        return;
      }
      try {
        const next = await bumpTodayRotationIndex(driver);
        if (!mountedRef.current) {
          return;
        }
        rotationRef.current = next;
        await load(driver, next);
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '暂时换不了下一条，稍后再试', kind: 'poke' });
        }
      }
    });
  }, [load, resolveDriver, runBusy]);

  /** 红心收藏 / 取消：按落库结果弹胶囊，成功后重取并通知宿主。 */
  const toggleFavorite = useCallback(async (): Promise<void> => {
    await runBusy(async () => {
      const current = snapshot;
      const inspiration = current?.inspiration ?? null;
      if (current === null || inspiration === null) {
        return;
      }
      const driver = await resolveDriver();
      if (!mountedRef.current || driver === null) {
        return;
      }
      try {
        // M3.5-C / R-N05：localDate 取点击当下的本地日，而非快照缓存里的旧日。
        // 用户开着今日页跨过零点后再点收藏，绝不能把今天的操作记到昨天。
        const clickLocalDate = localDateOf();
        const outcome = await toggleTodayInspirationFavorite(driver, {
          bookId: inspiration.bookId,
          chapterIndex: inspiration.chapterIndex,
          paragraphIndex: inspiration.paragraphIndex,
          quote: inspiration.quote,
          localDate: clickLocalDate,
        });
        if (!mountedRef.current) {
          return;
        }
        const toast = buildFavoriteToast({ kind: outcome.kind, quote: inspiration.quote });
        showPillToast(toast);
        if (outcome.kind === 'unavailable') {
          return;
        }
        // 跨零点：写完后的 refresh 会按新的 localDateOf() 重取，自然把今日页刷到新一天。
        await refresh();
        onChangedRef.current?.();
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: ERROR_WRITE, kind: 'poke' });
        }
      }
    });
  }, [refresh, resolveDriver, runBusy, snapshot]);

  /** 写感悟并收藏：空串提前拦截并提示。 */
  const saveNote = useCallback(
    async (note: string): Promise<boolean> => {
      const current = snapshot;
      const inspiration = current?.inspiration ?? null;
      if (current === null || inspiration === null) {
        return false;
      }
      if (note.trim().length === 0) {
        showPillToast(buildNoteToast({ saved: false, quote: inspiration.quote }));
        return false;
      }
      let saved = false;
      await runBusy(async () => {
        const driver = await resolveDriver();
        if (!mountedRef.current || driver === null) {
          return;
        }
        try {
          // M3.5-C / R-N05：localDate 取点击当下的本地日，而非快照缓存里的旧日；
          // 跨零点后写完的 `refresh()` 会按新的 `localDateOf()` 把今日页刷到新一天。
          const clickLocalDate = localDateOf();
          const outcome = await saveTodayInspirationNote(driver, {
            bookId: inspiration.bookId,
            chapterIndex: inspiration.chapterIndex,
            paragraphIndex: inspiration.paragraphIndex,
            quote: inspiration.quote,
            note,
            localDate: clickLocalDate,
          });
          if (!mountedRef.current) {
            return;
          }
          if (outcome.kind !== 'saved') {
            showPillToast({ message: '这条灵感暂无原文落点，感悟还存不进我的金句', kind: 'poke' });
            return;
          }
          saved = true;
          showPillToast(buildNoteToast({ saved: true, quote: inspiration.quote }));
          await refresh();
          onChangedRef.current?.();
        } catch {
          if (mountedRef.current) {
            showPillToast({ message: ERROR_WRITE, kind: 'poke' });
          }
        }
      });
      return saved;
    },
    [refresh, resolveDriver, runBusy, snapshot],
  );

  /**
   * 落一条「书见于行」：成功后重取今日快照并通知宿主。
   *
   * M-14：积分到账与否由服务层按每日上限判定 —— 只有真拿到分才显示 `+5`，
   * 封顶时如实说明「今日打卡积分已满」（记录照常落库）。
   */
  const writeCheckin = useCallback(
    async (note: string): Promise<boolean> => {
      let saved = false;
      await runBusy(async () => {
        const driver = await resolveDriver();
        if (!mountedRef.current || driver === null) {
          return;
        }
        try {
          const result = await writeBookActionCheckin(driver, note, { localDate: localDateOf() });
          if (!mountedRef.current) {
            return;
          }
          saved = true;
          // 在线时立即在后台补传；离线时由调度器在恢复联网后的下一次 tick 自动补上。
          syncSchedulerRef.current?.triggerNowSafe();
          if (result.awardedPoints > 0) {
            showPillToast({
              message: note.trim().length > 0 ? '已打卡' : '今天也算落下了一笔',
              kind: 'checkin',
              points: '+5',
            });
          } else {
            showPillToast({
              message:
                note.trim().length > 0
                  ? '已打卡（今日打卡积分已满）'
                  : '今天也算落下了一笔（今日打卡积分已满）',
              kind: 'checkin',
            });
          }
          await refresh();
          onChangedRef.current?.();
        } catch {
          if (mountedRef.current) {
            showPillToast({ message: '打卡没存上，稍后再试一次', kind: 'poke' });
          }
        }
      });
      return saved;
    },
    [refresh, resolveDriver, runBusy],
  );

  /** 读取自己的打卡回看列表（F1）：只在需要时查本地 `action_checkins`，失败温和降级。 */
  const loadCheckinHistory = useCallback(async (): Promise<void> => {
    const driver = await resolveDriver();
    if (!mountedRef.current) {
      return;
    }
    if (driver === null) {
      setCheckinHistoryStatus('error');
      return;
    }
    setCheckinHistoryStatus('loading');
    try {
      const rows = await readCheckinHistory(driver);
      if (!mountedRef.current) {
        return;
      }
      setCheckinHistory(rows);
      setCheckinHistoryStatus('ready');
    } catch {
      if (mountedRef.current) {
        setCheckinHistoryStatus('error');
      }
    }
  }, [resolveDriver]);

  return {
    status,
    snapshot,
    errorMessage,
    busy,
    joinedClub,
    checkinHistory,
    checkinHistoryStatus,
    loadCheckinHistory,
    refresh,
    rotateInspiration,
    toggleFavorite,
    saveNote,
    writeCheckin,
  };
}
