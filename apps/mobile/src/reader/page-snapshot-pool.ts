/**
 * 阅读器分页快照池（T-VAN-320-3B-CURL AC3）。
 *
 * 分页阅读器翻页时会用 Skia `makeImageFromView` 抓整页快照：翻下一页前抓旧页
 * （prev），翻回来时重用。本模块提供与 UI 无关的快照池，负责：
 * - 槽位预算（0 / 1 / 2 槽，0 表示禁用快照池）；
 * - 固定的两个 nullable 槽（current / prev 各一个 `{ key, image }` 槽），
 *   无论 pageKey 怎么变，池内同时最多只保留两份快照，杜绝跨页无上限增长；
 * - 「严格从槽摘掉之后，异步默认等两帧 RAF 再 dispose」——避免 dispose 一个
 *   仍挂在上屏树上的视图导致 Android 闪黑；同时允许调用方同步兜底冲刷 pending，
 *   应对紧急内存压力；
 * - 幂等 dispose + 全局 WeakSet 防跨池对同一对象 double dispose；
 * - 拒绝 dispose 仍处在活跃槽里的对象（防误删正在显示的快照），防止已释放
 *   对象被重复使用；全局已 dispose 的对象也拒绝再写回槽。
 *
 * 独立成纯模块（零原生依赖），Node Vitest 直接可测；RAF 通过注入的
 * `scheduleDisposal` 回调间接驱动，生产侧接 `requestAnimationFrame`。
 */

/** 每像素 RGBA 4 字节。 */
const BYTES_PER_PIXEL = 4;

/** 默认槽位显存预算：28 MiB。 */
export const DEFAULT_PAGE_SNAPSHOT_BUDGET_BYTES = 28 * 1024 * 1024;

/** 槽位预算：0 = 禁用快照池；1 = 只保留 current；2 = current + prev（正反翻页重用）。 */
export type PageSnapshotSlotBudget = 0 | 1 | 2;

/** 单个快照对象的最小契约：延迟释放最终只调这一个方法。 */
export interface PageSnapshotLike {
  dispose(): void;
}

/** 释放调度器：生产环境传 `(dispose) => requestAnimationFrame(dispose)`。 */
export type ScheduleDisposal = (dispose: () => void) => void;

/** `invalidateAll` / `disposeDetached` 的选项。 */
export interface PageSnapshotReleaseOptions {
  /**
   * true 时跳过两帧 RAF，同步立即 dispose 该对象本身 ——
   * 紧急内存压力下的兜底路径。注意：只作用于该对象，
   * 不冲刷与其它对象（例如仍与 Canvas 交接）相关的 pending 释放。
   */
  readonly immediate?: boolean;
}

/** 一次延迟释放默认等待的帧数：两帧，与覆盖层提交节奏对齐。 */
const DISPOSE_DELAY_FRAMES = 2;

/**
 * 估算一整页快照的原始字节数（RGBA8888）：
 * `ceil(width * pixelRatio) * ceil(height * pixelRatio) * 4`。
 *
 * 独立导出给探针 / 设置页显示「预计显存」。
 */
export function estimatePageSnapshotBytes(
  width: number,
  height: number,
  pixelRatio: number,
): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(pixelRatio)) {
    return 0;
  }
  if (width <= 0 || height <= 0 || pixelRatio <= 0) {
    return 0;
  }
  const deviceWidth = Math.max(1, Math.ceil(width * pixelRatio));
  const deviceHeight = Math.max(1, Math.ceil(height * pixelRatio));
  return deviceWidth * deviceHeight * BYTES_PER_PIXEL;
}

/**
 * 纯预算函数：根据页面尺寸与预算字节数决定开几槽。
 *
 * - 一页快照都放不下（> budgetBytes）→ 0 槽（禁用）；
 * - 恰好放下一页 → 1 槽（只保留 current，不保留 prev）；
 * - 放得下两页 → 2 槽（正反翻页重用）。
 *
 * `budgetBytes` 缺省 28 MiB。输入非法（非有限 / 非正数）时快速失败返回 0。
 */
export function resolveSnapshotSlotBudget(
  width: number,
  height: number,
  pixelRatio: number,
  budgetBytes: number = DEFAULT_PAGE_SNAPSHOT_BUDGET_BYTES,
): PageSnapshotSlotBudget {
  if (!Number.isFinite(budgetBytes) || budgetBytes <= 0) {
    return 0;
  }
  const bytesPerPage = estimatePageSnapshotBytes(width, height, pixelRatio);
  if (bytesPerPage === 0 || bytesPerPage > budgetBytes) {
    return 0;
  }
  // prev 槽的价值在于反向翻页重用：预算连两页都放不下时只开 1 槽更保守。
  return bytesPerPage * 2 <= budgetBytes ? 2 : 1;
}

/**
 * 快照池实例。通过 `createPageSnapshotPool` 创建。
 */
export interface PageSnapshotPool<T extends PageSnapshotLike> {
  /** 当前页快照（可能为 null）。 */
  getCurrent(pageKey: string): T | null;
  /** 上一页快照（可能为 null）。 */
  getPrev(pageKey: string): T | null;
  /**
   * 写入当前页快照；若 current 槽已有别的快照，旧快照按延迟释放规则摘掉。
   * 0 槽预算下不接受写入，但入参会被安全释放（若仍被别的活跃槽持有则不释放）。
   */
  setCurrent(pageKey: string, image: T): void;
  /**
   * 写入上一页快照；同样延迟释放被替换的旧快照。
   * 0 / 1 槽预算下不接受写入，但入参会被安全释放（若仍被 current 槽持有则不释放）。
   */
  setPrev(pageKey: string, image: T): void;
  /**
   * 把 current 提升为 prev（正向翻页：旧页退居 prev 槽）。
   * 1 槽预算下不保留 prev：原 current 直接按延迟规则释放。
   * 源（`pageKey` 对应的 current）缺失时视为状态不匹配：清空 prev 与过时 current，
   * 确保翻页后不留任何不匹配的快照。
   */
  promoteCurrentToPrev(pageKey: string): void;
  /**
   * 把 prev 提升为 current（反向翻页：回到上一页）。
   * `pageKey` 是要提升的源快照所在槽的 key；反向有效时旧 current 摘除延迟释放，
   * 新 current 原地提升。源缺失时视为状态不匹配：清空 current 与过时 prev。
   */
  promotePrevToCurrent(pageKey: string): void;
  /** 清空全部槽位；默认延迟释放，`{ immediate: true }` 时同步冲刷（含 pending）。 */
  invalidateAll(options?: PageSnapshotReleaseOptions): void;
  /**
   * 释放一个已脱槽的快照（幂等；延迟规则同上）。`{ immediate: true }` 时同步
   * dispose 且只作用于该对象本身，不冲刷其它 pending。
   */
  disposeDetached(image: T, options?: PageSnapshotReleaseOptions): void;
  /** 当前仍存活（在槽或挂起待释放）的对象总数，槽内同对象去重，供探针显示。 */
  readonly size: number;
}

/**
 * 全局已 dispose 对象集合：防止同一快照对象被两个池实例先后 double dispose
 * （WeakSet 不阻止 GC，对象回收后集合条目自动消失）。
 */
const globallyDisposed = new WeakSet<object>();

/** 单个固定槽：持有最多一个 `{ key, image }`，两者同空或同非空。 */
interface Slot<T> {
  key: string | null;
  image: T | null;
}

/**
 * 创建分页快照池。
 *
 * @param slotBudget       0 / 1 / 2 槽预算（来自 `resolveSnapshotSlotBudget`）。
 * @param scheduleDisposal 可选释放调度器；缺省用 `requestAnimationFrame`
 *                         （Node 测试里由调用方注入假帧驱动）。
 */
export function createPageSnapshotPool<T extends PageSnapshotLike>(
  slotBudget: PageSnapshotSlotBudget,
  scheduleDisposal?: ScheduleDisposal,
): PageSnapshotPool<T> {
  const schedule: ScheduleDisposal =
    scheduleDisposal ??
    ((dispose: () => void) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(dispose);
      } else {
        setTimeout(dispose, 16);
      }
    });

  /** 两个固定槽：无论 pageKey 如何变化，池内最多只有这两份快照。 */
  const currentSlot: Slot<T> = { key: null, image: null };
  const prevSlot: Slot<T> = { key: null, image: null };
  /** 挂起的延迟释放：对象 → 剩余帧数（每个新入队对象从两帧重新倒数）。 */
  const pending = new Map<T, number>();
  /** 是否已向调度器挂了一个未触发的 tick（避免同一帧排多个 tick）。 */
  let tickScheduled = false;

  function isGloballyDisposed(image: PageSnapshotLike): boolean {
    return globallyDisposed.has(image);
  }

  function isHeldInAnySlot(image: T): boolean {
    return currentSlot.image === image || prevSlot.image === image;
  }

  /** 真正执行 dispose（幂等：全局 WeakSet 保证跨池也只调一次）。 */
  function finalizeDispose(image: T): void {
    pending.delete(image);
    if (!isGloballyDisposed(image)) {
      globallyDisposed.add(image);
      image.dispose();
    }
  }

  /** 同步冲刷全部挂起释放（仅 invalidateAll immediate 兜底路径使用）。 */
  function flushPendingDisposals(): void {
    for (const image of Array.from(pending.keys())) {
      finalizeDispose(image);
    }
  }

  /** 推进一帧：全部挂起释放剩余帧数减一，归零者真正 dispose。 */
  function tickFrame(): void {
    tickScheduled = false;
    for (const [image, framesRemaining] of Array.from(pending.entries())) {
      const next = framesRemaining - 1;
      if (next <= 0) {
        finalizeDispose(image);
      } else {
        pending.set(image, next);
      }
    }
    // 还有幸存者（例如中途新入队）→ 继续排下一帧。
    if (pending.size > 0 && !tickScheduled) {
      tickScheduled = true;
      schedule(tickFrame);
    }
  }

  /** 确保有一条 tick 帧链在跑。 */
  function ensureTickScheduled(): void {
    if (!tickScheduled) {
      tickScheduled = true;
      schedule(tickFrame);
    }
  }

  /** 调用方摘槽后再释放，仍被另一槽引用的对象继续保留。 */
  function release(image: T, immediate: boolean): void {
    if (isGloballyDisposed(image) || isHeldInAnySlot(image)) {
      return;
    }
    if (immediate) {
      finalizeDispose(image);
      return;
    }
    if (!pending.has(image)) {
      pending.set(image, DISPOSE_DELAY_FRAMES);
      ensureTickScheduled();
    }
  }

  /** 清空一个槽：摘掉持有者并按延迟（或立即）规则释放。 */
  function evictSlot(slot: Slot<T>, immediate: boolean): void {
    const image = slot.image;
    slot.key = null;
    slot.image = null;
    if (image !== null) {
      release(image, immediate);
    }
  }

  /** 正向 / 反向 promote 的源缺失：状态不匹配，两个槽全部清空（延迟释放）。 */
  function evictAllSlots(): void {
    evictSlot(currentSlot, false);
    evictSlot(prevSlot, false);
  }

  /** 写入某个固定槽并按延迟规则释放被替换的旧快照。 */
  function writeSlot(slot: Slot<T>, pageKey: string, image: T): void {
    const occupant = slot.image;
    if (occupant !== null && occupant !== image) {
      evictSlot(slot, false);
    }
    // 同对象被重新入槽：撤回其挂起释放（尚未 dispose 时）。
    pending.delete(image);
    slot.key = pageKey;
    slot.image = image;
  }

  return {
    getCurrent(pageKey: string): T | null {
      return currentSlot.key === pageKey ? currentSlot.image : null;
    },
    getPrev(pageKey: string): T | null {
      return prevSlot.key === pageKey ? prevSlot.image : null;
    },
    setCurrent(pageKey: string, image: T): void {
      if (isGloballyDisposed(image)) {
        return; // 已释放对象拒绝写入。
      }
      if (slotBudget === 0) {
        release(image, false); // 不接受写入，但安全释放入参。
        return;
      }
      writeSlot(currentSlot, pageKey, image);
    },
    setPrev(pageKey: string, image: T): void {
      if (isGloballyDisposed(image)) {
        return; // 已释放对象拒绝写入。
      }
      if (slotBudget !== 2) {
        release(image, false); // 0 / 1 槽不接受 prev 写入，但安全释放入参。
        return;
      }
      writeSlot(prevSlot, pageKey, image);
    },
    promoteCurrentToPrev(pageKey: string): void {
      if (slotBudget === 0) {
        return;
      }
      const source = currentSlot.key === pageKey ? currentSlot.image : null;
      if (source === null) {
        // 源缺失：清掉 prev 与过时 current，不留不匹配快照。
        evictAllSlots();
        return;
      }
      if (slotBudget === 1) {
        // 1 槽不保留 prev：原 current 走延迟释放。
        evictSlot(currentSlot, false);
        return;
      }
      // 2 槽：旧 prev 让位（延迟释放），current 原地转 prev。
      evictSlot(prevSlot, false);
      currentSlot.key = null;
      currentSlot.image = null;
      prevSlot.key = pageKey;
      prevSlot.image = source;
    },
    promotePrevToCurrent(pageKey: string): void {
      if (slotBudget === 0) {
        return;
      }
      const source = prevSlot.key === pageKey ? prevSlot.image : null;
      if (source === null) {
        // 源缺失：清掉 current 与过时 prev，不留不匹配快照。
        evictAllSlots();
        return;
      }
      // 旧 current 摘除（若与 source 同对象，仍在 prev 槽会被 release 拒绝）。
      evictSlot(currentSlot, false);
      prevSlot.key = null;
      prevSlot.image = null;
      currentSlot.key = pageKey;
      currentSlot.image = source;
    },
    invalidateAll(options?: PageSnapshotReleaseOptions): void {
      const immediate = options?.immediate === true;
      evictSlot(currentSlot, immediate);
      evictSlot(prevSlot, immediate);
      if (immediate) {
        // 紧急兜底：连 pending 一并同步冲刷。
        flushPendingDisposals();
      }
    },
    disposeDetached(image: T, options?: PageSnapshotReleaseOptions): void {
      // immediate 只作用于该对象本身：不冲刷仍与 Canvas 等交接的其它 pending。
      release(image, options?.immediate === true);
    },
    get size(): number {
      const current = currentSlot.image === null ? 0 : 1;
      const prev = prevSlot.image === null || prevSlot.image === currentSlot.image ? 0 : 1;
      return current + prev + pending.size;
    },
  };
}
