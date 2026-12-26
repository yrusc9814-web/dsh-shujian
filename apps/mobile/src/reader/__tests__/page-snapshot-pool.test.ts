/**
 * T-VAN-320-3B-CURL AC3 分页快照池测试（Node Vitest，零原生依赖）：
 *
 * - 预算纯函数：`estimatePageSnapshotBytes` ceil 每边、`resolveSnapshotSlotBudget`
 *   0/1/2 规则与边界；
 * - 池行为：固定双 nullable 槽（current / prev 各一），任何 pageKey 序列下池内
 *   最多两份快照；0 槽禁用（入参安全释放）、1 槽拒绝 prev（入参安全释放）；
 * - promote 语义：正向 / 反向源缺失时清空两槽不留不匹配快照；反向有效时旧
 *   current 摘除、新 current 原地提升；
 * - 释放竞态：摘槽后默认两帧 RAF 再幂等 dispose、immediate 只定点释放该对象
 *   （不冲刷与 Canvas 交接的其它 pending）、仍处活跃槽（含跨槽同对象）拒绝
 *   释放、pending 对象重新入槽撤回释放、全局已 dispose 对象拒绝写回、跨池
 *   double dispose。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PAGE_SNAPSHOT_BUDGET_BYTES,
  createPageSnapshotPool,
  estimatePageSnapshotBytes,
  resolveSnapshotSlotBudget,
  type PageSnapshotLike,
} from '../page-snapshot-pool';

/** 最小快照替身：只记录 dispose 次数。 */
interface FakeSnapshot extends PageSnapshotLike {
  readonly id: string;
  disposeCount: number;
}

function makeSnapshot(id: string): FakeSnapshot {
  return { id, disposeCount: 0, dispose(): void { this.disposeCount += 1; } };
}

/**
 * 假帧驱动：`schedule` 收集本帧回调，`advanceFrame` 执行一帧。
 * tick 链语义：入队后第 1 帧倒数 2→1，第 2 帧 1→0 真正 dispose。
 */
function createFrameDriver() {
  const queue: Array<() => void> = [];
  const schedule = (cb: () => void): void => {
    queue.push(cb);
  };
  const advanceFrame = (): void => {
    const current = queue.splice(0, queue.length);
    for (const cb of current) {
      cb();
    }
  };
  return { schedule, advanceFrame, queuedCount: (): number => queue.length };
}

describe('estimatePageSnapshotBytes（RGBA8888 纯估算）', () => {
  it('按 ceil(每边 × pixelRatio) × 4 字节计算', () => {
    // 390×844 @3x → 1170×2532（均已是整数，无进位）。
    expect(estimatePageSnapshotBytes(390, 844, 3)).toBe(1170 * 2532 * 4);
    // 非整除：391.5×844.2 @2 → ceil(783)×ceil(1688.4)=783×1689。
    expect(estimatePageSnapshotBytes(391.5, 844.2, 2)).toBe(783 * 1689 * 4);
  });

  it('非法输入（非有限 / 非正数）返回 0，绝不抛错', () => {
    expect(estimatePageSnapshotBytes(0, 844, 3)).toBe(0);
    expect(estimatePageSnapshotBytes(390, -1, 3)).toBe(0);
    expect(estimatePageSnapshotBytes(390, 844, 0)).toBe(0);
    expect(estimatePageSnapshotBytes(Number.NaN, 844, 3)).toBe(0);
    expect(estimatePageSnapshotBytes(390, Number.POSITIVE_INFINITY, 3)).toBe(0);
  });
});

describe('resolveSnapshotSlotBudget（0/1/2 规则，缺省 28 MiB）', () => {
  const PAGE_BYTES = 1170 * 2532 * 4; // ≈ 11.5 MiB 的标准整页

  it('两页都放得下 → 2 槽（正反翻页重用）', () => {
    expect(resolveSnapshotSlotBudget(390, 844, 3)).toBe(2);
    expect(
      resolveSnapshotSlotBudget(390, 844, 3, DEFAULT_PAGE_SNAPSHOT_BUDGET_BYTES),
    ).toBe(2);
  });

  it('恰好放下一页但放不下两页 → 1 槽（不保留 prev）', () => {
    expect(resolveSnapshotSlotBudget(390, 844, 3, PAGE_BYTES)).toBe(1);
    // 恰好两页的预算 → 2 槽（边界包含）。
    expect(resolveSnapshotSlotBudget(390, 844, 3, PAGE_BYTES * 2)).toBe(2);
    // 两页差 1 字节 → 1 槽。
    expect(resolveSnapshotSlotBudget(390, 844, 3, PAGE_BYTES * 2 - 1)).toBe(1);
  });

  it('一页都放不下 → 0 槽（禁用）', () => {
    expect(resolveSnapshotSlotBudget(390, 844, 3, PAGE_BYTES - 1)).toBe(0);
    expect(resolveSnapshotSlotBudget(390, 844, 3, 0)).toBe(0);
  });

  it('默认预算区分常规、高分屏和超限的物理像素面积', () => {
    expect(resolveSnapshotSlotBudget(360, 800, 3)).toBe(2);
    expect(resolveSnapshotSlotBudget(480, 3200 / 3, 3)).toBe(1);
    expect(resolveSnapshotSlotBudget(600, 1500, 3)).toBe(0);
  });

  it('非法输入快速失败返回 0（不抛错）', () => {
    expect(resolveSnapshotSlotBudget(Number.NaN, 844, 3)).toBe(0);
    expect(resolveSnapshotSlotBudget(390, 844, -1)).toBe(0);
    expect(resolveSnapshotSlotBudget(-390, 844, 3)).toBe(0);
    expect(resolveSnapshotSlotBudget(390, 844, 3, Number.NaN)).toBe(0);
    expect(resolveSnapshotSlotBudget(390, 844, 3, -1)).toBe(0);
  });
});

describe('createPageSnapshotPool：0 槽禁用（入参安全释放）', () => {
  it('0 槽下写入被拒绝、读取恒为 null，入参按延迟规则安全释放', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(0, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    pool.setCurrent('p1', a);
    pool.setPrev('p1', b);
    pool.promoteCurrentToPrev('p1');
    pool.promotePrevToCurrent('p1');
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getPrev('p1')).toBeNull();
    // 入参未在活跃槽 → 进 pending 延迟释放（size 含 pending）。
    expect(a.disposeCount).toBe(0);
    expect(pool.size).toBe(2);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
    expect(b.disposeCount).toBe(1);
    expect(pool.size).toBe(0);
    // 显式 disposeDetached immediate 仍然有效。
    pool.disposeDetached(makeSnapshot('x'), { immediate: true });
  });

  it('0 槽下 setPrev 入参若仍被某个活跃槽持有则不能释放', () => {
    // 0 槽池自身无槽；此处验证 release 的「活跃槽保护」与 0 槽路径组合：
    // 构造 0 槽池写入（被拒），同对象不可能在其槽内——语义上等价于安全释放。
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(0, frames.schedule);
    const img = makeSnapshot('img');
    pool.setCurrent('p1', img);
    pool.setPrev('p1', img); // 同对象重复请求释放 → 入队以最晚为准，只释放一次
    frames.advanceFrame();
    frames.advanceFrame();
    expect(img.disposeCount).toBe(1);
  });
});

describe('createPageSnapshotPool：固定双槽基础读写', () => {
  it('setCurrent / getCurrent 正常读写', () => {
    const pool = createPageSnapshotPool<FakeSnapshot>(2, () => {});
    const a = makeSnapshot('a');
    pool.setCurrent('p1', a);
    expect(pool.getCurrent('p1')).toBe(a);
    expect(pool.getCurrent('p2')).toBeNull();
    expect(pool.getPrev('p1')).toBeNull();
    expect(pool.size).toBe(1);
  });

  it('getPrev / setCurrent 按 key 精确匹配：key 不一致读不到', () => {
    const pool = createPageSnapshotPool<FakeSnapshot>(2, () => {});
    const a = makeSnapshot('a');
    pool.setCurrent('p1', a);
    expect(pool.getCurrent('p9')).toBeNull();
    const p = makeSnapshot('p');
    pool.setPrev('p0', p);
    expect(pool.getPrev('p0')).toBe(p);
    expect(pool.getPrev('p1')).toBeNull();
  });

  it('不同 key 连续写：current 槽只有一个，旧快照全部延迟释放（池内不随 pageKey 增长）', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    const c = makeSnapshot('c');
    const fresh = makeSnapshot('fresh');
    pool.setCurrent('p1', a);
    pool.setCurrent('p2', b);
    pool.setCurrent('p3', c);
    // Map 增量实现的漏洞场景：任意多 key 也不会撑大池。
    pool.setCurrent('p9', fresh);
    expect(pool.getCurrent('p9')).toBe(fresh);
    expect(pool.getCurrent('p3')).toBeNull();
    expect(pool.getPrev('p1')).toBeNull();
    // 槽内 1 + pending 3（a / b / c）。
    expect(pool.size).toBe(4);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
    expect(b.disposeCount).toBe(1);
    expect(c.disposeCount).toBe(1);
    expect(fresh.disposeCount).toBe(0);
    expect(pool.size).toBe(1);
  });

  it('替换 current：旧快照摘槽后两帧才 dispose，期间帧间不提前释放', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const old = makeSnapshot('old');
    const fresh = makeSnapshot('fresh');
    pool.setCurrent('p1', old);
    pool.setCurrent('p1', fresh);
    expect(pool.getCurrent('p1')).toBe(fresh);
    expect(old.disposeCount).toBe(0);
    expect(pool.size).toBe(2); // 槽内 1 + pending 1

    frames.advanceFrame(); // 倒数 2→1
    expect(old.disposeCount).toBe(0);
    frames.advanceFrame(); // 倒数 1→0 → dispose
    expect(old.disposeCount).toBe(1);
    expect(pool.size).toBe(1);
  });
});

describe('createPageSnapshotPool：promote 语义（源缺失清理 / 反向提升）', () => {
  it('2 槽正向 promote：旧页退居 prev 槽、被替换的旧 prev 延迟释放', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    pool.setCurrent('p1', a);
    pool.setPrev('p1', makeSnapshot('stale-prev'));

    // 正向翻页：a 从 current 提升为 prev，原 stale-prev 延迟释放。
    pool.promoteCurrentToPrev('p1');
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getPrev('p1')).toBe(a);
    expect(pool.size).toBe(2); // prev 槽 1 + pending 1

    // 新页抓图写入 current。
    pool.setCurrent('p1', b);
    expect(pool.getCurrent('p1')).toBe(b);
    expect(pool.size).toBe(3);
  });

  it('连翻正向两页再反向翻回：重用对象存活，过时对象按期释放', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    const c = makeSnapshot('c');
    // 第 0 页。
    pool.setCurrent('k:0', a);
    // 正向翻到第 1 页：a 退居 prev，b 写入 current。
    pool.promoteCurrentToPrev('k:0');
    pool.setCurrent('k:1', b);
    // 再正向翻到第 2 页：b 退居 prev（a 让位进 pending），c 写入 current。
    pool.promoteCurrentToPrev('k:1');
    pool.setCurrent('k:2', c);
    expect(pool.getPrev('k:1')).toBe(b);
    expect(pool.getCurrent('k:2')).toBe(c);
    expect(pool.getPrev('k:0')).toBeNull();
    // 反向翻回第 1 页：c 摘除进 pending，b 原地提升为 current。
    pool.promotePrevToCurrent('k:1');
    expect(pool.getCurrent('k:1')).toBe(b);
    expect(pool.getPrev('k:1')).toBeNull();
    expect(b.disposeCount).toBe(0);
    expect(pool.size).toBe(3); // current b + pending a / c
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1); // 被 b 顶掉的旧 prev，按期释放
    expect(c.disposeCount).toBe(1); // 反向翻页摘掉的旧 current，按期释放
    expect(b.disposeCount).toBe(0); // 重用对象存活
    expect(pool.size).toBe(1);
  });

  it('正向 promote 源缺失：清空 prev 与过时 current，不留不匹配快照', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    pool.setCurrent('p1', a);
    pool.setPrev('p2', b);
    // 请求 promote 的 key 与 current 槽不匹配 → 两槽全部清空。
    pool.promoteCurrentToPrev('p9');
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getCurrent('p9')).toBeNull();
    expect(pool.getPrev('p2')).toBeNull();
    expect(pool.getPrev('p9')).toBeNull();
    expect(pool.size).toBe(2); // 全部进 pending
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
    expect(b.disposeCount).toBe(1);
    expect(pool.size).toBe(0);
  });

  it('反向 promote 源缺失：清空 current 与过时 prev，不留不匹配快照', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    pool.setCurrent('p1', a);
    pool.setPrev('p2', b);
    // 请求反向 promote 的 key 与 prev 槽不匹配 → 两槽全部清空。
    pool.promotePrevToCurrent('p9');
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getPrev('p2')).toBeNull();
    expect(pool.size).toBe(2);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
    expect(b.disposeCount).toBe(1);
  });

  it('反向 promote 有效时：旧 current 摘除延迟释放，新 current 原地提升', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const cur = makeSnapshot('cur');
    const prev = makeSnapshot('prev');
    pool.setCurrent('p1', cur);
    pool.setPrev('p0', prev);
    pool.promotePrevToCurrent('p0');
    expect(pool.getCurrent('p0')).toBe(prev);
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getPrev('p0')).toBeNull();
    expect(pool.size).toBe(2); // current prev + pending cur
    frames.advanceFrame();
    frames.advanceFrame();
    expect(cur.disposeCount).toBe(1);
    expect(prev.disposeCount).toBe(0);
    expect(pool.size).toBe(1);
  });
});

describe('createPageSnapshotPool：1 槽（不保留 prev）', () => {
  it('promoteCurrentToPrev 直接延迟释放原 current，prev 恒为 null', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(1, frames.schedule);
    const a = makeSnapshot('a');
    pool.setCurrent('p1', a);
    pool.promoteCurrentToPrev('p1');
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getPrev('p1')).toBeNull();
    expect(a.disposeCount).toBe(0);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
  });

  it('setPrev 在 1 槽下被拒绝：不写入，但入参安全释放', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(1, frames.schedule);
    const a = makeSnapshot('a');
    pool.setPrev('p1', a);
    expect(pool.getPrev('p1')).toBeNull();
    expect(pool.size).toBe(1); // pending
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
    expect(pool.size).toBe(0);
  });

  it('1 槽下 setPrev 入参若仍在 current 活跃槽则不能释放', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(1, frames.schedule);
    const a = makeSnapshot('a');
    pool.setCurrent('p1', a);
    pool.setPrev('p1', a); // 拒绝写入，但 a 仍被 current 槽持有 → 不释放
    expect(pool.getPrev('p1')).toBeNull();
    expect(pool.getCurrent('p1')).toBe(a);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(0);
    expect(pool.size).toBe(1);
  });
});

describe('同对象跨槽边界', () => {
  it('同对象同入 current 与 prev 槽：size 去重为 1，脱一槽仍被另一槽保护', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const shared = makeSnapshot('shared');
    pool.setCurrent('p1', shared);
    pool.setPrev('p0', shared);
    expect(pool.getCurrent('p1')).toBe(shared);
    expect(pool.getPrev('p0')).toBe(shared);
    expect(pool.size).toBe(1); // 同对象跨槽去重
    pool.disposeDetached(shared); // 仍在活跃槽 → 拒绝
    expect(shared.disposeCount).toBe(0);
    // 替换 current：shared 仍被 prev 槽持有 → 不能释放。
    pool.setCurrent('p1', makeSnapshot('next'));
    frames.advanceFrame();
    frames.advanceFrame();
    expect(shared.disposeCount).toBe(0);
    expect(pool.getPrev('p0')).toBe(shared);
    expect(pool.size).toBe(2); // current next + prev shared
  });

  it('promotePrevToCurrent 遇同对象占两槽：摘 current 不误释放，原地提升', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const shared = makeSnapshot('shared');
    pool.setCurrent('p1', shared);
    pool.setPrev('p1', shared);
    pool.promotePrevToCurrent('p1');
    expect(pool.getCurrent('p1')).toBe(shared);
    expect(pool.getPrev('p1')).toBeNull();
    frames.advanceFrame();
    frames.advanceFrame();
    expect(shared.disposeCount).toBe(0);
    expect(pool.size).toBe(1);
  });
});

describe('pending 对象重新入槽：撤回挂起释放', () => {
  it('pending 中的对象重新入槽：撤回挂起释放，绝不 dispose 仍要显示的快照', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const reused = makeSnapshot('reused');
    pool.setPrev('p1', reused);
    pool.promotePrevToCurrent('p1'); // prev → current（同对象换槽）
    expect(pool.getCurrent('p1')).toBe(reused);
    expect(pool.getPrev('p1')).toBeNull();

    // 旧引用竞态：外部仍持 stale 引用调 disposeDetached，但对象已在活跃槽 → 拒绝。
    pool.disposeDetached(reused);
    expect(reused.disposeCount).toBe(0);

    // 再模拟「已脱槽但很快被重新抓回来用」：先替换掉（进 pending），又写回同槽。
    pool.setCurrent('p1', makeSnapshot('next'));
    pool.disposeDetached(reused); // 现在确实脱槽了
    pool.setCurrent('p1', reused); // dispose 前重新入槽
    frames.advanceFrame();
    frames.advanceFrame();
    expect(reused.disposeCount).toBe(0); // 重新入槽撤回了释放
    expect(pool.getCurrent('p1')).toBe(reused);
  });

  it('过时抓图竞态：外部 stale 引用调 disposeDetached，dispose 前同对象被重新入槽 → 撤回', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const snapshot = makeSnapshot('race');
    pool.setCurrent('p1', snapshot);
    const staleRef = snapshot; // 模拟旧持有者
    pool.setCurrent('p1', makeSnapshot('newer')); // snapshot 进 pending
    pool.disposeDetached(staleRef); // 过时抓图请求释放
    pool.setCurrent('p1', snapshot); // 但同一对象刚被抓回来重新入槽
    frames.advanceFrame();
    frames.advanceFrame();
    expect(snapshot.disposeCount).toBe(0);
    expect(pool.getCurrent('p1')).toBe(snapshot);
  });
});

describe('disposeDetached：幂等、拒活跃槽、immediate 定点释放、跨池防 double dispose', () => {
  it('已脱槽对象延迟释放；重复调用只 dispose 一次', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const orphan = makeSnapshot('orphan');
    pool.disposeDetached(orphan);
    pool.disposeDetached(orphan); // 重复入队幂等
    expect(orphan.disposeCount).toBe(0);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(orphan.disposeCount).toBe(1);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(orphan.disposeCount).toBe(1); // 不重复
  });

  it('immediate: true 同步 dispose', () => {
    const pool = createPageSnapshotPool<FakeSnapshot>(2, () => {});
    const orphan = makeSnapshot('orphan');
    pool.disposeDetached(orphan, { immediate: true });
    expect(orphan.disposeCount).toBe(1);
  });

  it('immediate 只定点释放该对象：不冲刷与 Canvas 交接的其它 pending', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const handingToCanvas = makeSnapshot('handing');
    pool.setCurrent('p1', handingToCanvas);
    pool.setCurrent('p1', makeSnapshot('newer')); // handingToCanvas 进 pending（仍在 Canvas 交接中）
    // 过时抓图结果：disposeDetached immediate 不得同步冲刷其它 pending。
    pool.disposeDetached(makeSnapshot('stale-capture'), { immediate: true });
    expect(handingToCanvas.disposeCount).toBe(0); // 旧 Canvas 交接对象未被同步冲刷
    expect(pool.size).toBe(2); // 槽内 1 + pending 1
    frames.advanceFrame();
    expect(handingToCanvas.disposeCount).toBe(0);
    frames.advanceFrame();
    expect(handingToCanvas.disposeCount).toBe(1); // 两帧后按期释放
  });

  it('仍处于活跃槽的对象拒绝释放（防误删正在显示的快照）', () => {
    const pool = createPageSnapshotPool<FakeSnapshot>(2, () => {});
    const held = makeSnapshot('held');
    pool.setCurrent('p1', held);
    pool.disposeDetached(held);
    expect(held.disposeCount).toBe(0);
    expect(pool.getCurrent('p1')).toBe(held);
    // prev 槽同样受保护。
    const heldPrev = makeSnapshot('held-prev');
    pool.setPrev('p1', heldPrev);
    pool.disposeDetached(heldPrev);
    expect(heldPrev.disposeCount).toBe(0);
  });

  it('跨池 double dispose 防护：两个池对同一对象只 dispose 一次', () => {
    const framesA = createFrameDriver();
    const framesB = createFrameDriver();
    const poolA = createPageSnapshotPool<FakeSnapshot>(2, framesA.schedule);
    const poolB = createPageSnapshotPool<FakeSnapshot>(2, framesB.schedule);
    const shared = makeSnapshot('shared');
    poolA.setCurrent('p1', shared);
    poolA.invalidateAll({ immediate: true });
    expect(shared.disposeCount).toBe(1);
    // 池 B 拿到同一对象（例如缓存层交接）：已释放 → 拒绝再 dispose。
    poolB.disposeDetached(shared);
    poolB.disposeDetached(shared, { immediate: true });
    framesB.advanceFrame();
    framesB.advanceFrame();
    expect(shared.disposeCount).toBe(1);
    // 已释放对象拒绝写回槽：setCurrent / setPrev 均不接受。
    poolB.setCurrent('p1', shared);
    poolB.setPrev('p0', shared);
    expect(poolB.getCurrent('p1')).toBeNull();
    expect(poolB.getPrev('p0')).toBeNull();
    expect(poolB.size).toBe(0);
    poolB.invalidateAll({ immediate: true });
    expect(shared.disposeCount).toBe(1); // 仍然只有一次
  });

  it('invalidateAll 默认路径后继续 advanceFrame，幂等不重复 dispose', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    pool.setCurrent('p1', a);
    pool.invalidateAll();
    frames.advanceFrame();
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
    pool.disposeDetached(a); // 已释放对象再请求释放 → 拒绝
    expect(a.disposeCount).toBe(1);
  });
});

describe('invalidateAll：延迟与 immediate 两种释放路径', () => {
  it('默认：全部摘槽进 pending，两帧后统一 dispose', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    pool.setCurrent('p1', a);
    pool.setPrev('p1', b);
    pool.invalidateAll();
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getPrev('p1')).toBeNull();
    expect(pool.size).toBe(2);
    expect(a.disposeCount).toBe(0);
    expect(b.disposeCount).toBe(0);
    frames.advanceFrame();
    expect(a.disposeCount).toBe(0);
    frames.advanceFrame();
    expect(a.disposeCount).toBe(1);
    expect(b.disposeCount).toBe(1);
    expect(pool.size).toBe(0);
  });

  it('immediate：同步立即冲刷 pending 并直接 dispose（紧急兜底）', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    pool.setCurrent('p1', a);
    pool.setPrev('p1', b);
    pool.setCurrent('p1', makeSnapshot('a2')); // a 进 pending
    pool.invalidateAll({ immediate: true });
    expect(pool.size).toBe(0);
    expect(a.disposeCount).toBe(1); // pending 一并冲刷
    expect(b.disposeCount).toBe(1);
    expect(pool.getCurrent('p1')).toBeNull();
    expect(pool.getPrev('p1')).toBeNull();
  });
});

describe('size getter（探针显示）与默认 RAF 调度', () => {
  it('size = 槽内（跨槽去重）+ pending，释放完成后归零', () => {
    const frames = createFrameDriver();
    const pool = createPageSnapshotPool<FakeSnapshot>(2, frames.schedule);
    expect(pool.size).toBe(0);
    const a = makeSnapshot('a');
    const b = makeSnapshot('b');
    const c = makeSnapshot('c');
    pool.setCurrent('p1', a);
    pool.setCurrent('p2', b); // a 进 pending（固定双槽）
    pool.setPrev('p1', c);
    expect(pool.size).toBe(3); // current c + prev b + pending a
    pool.invalidateAll();
    expect(pool.size).toBe(3);
    frames.advanceFrame();
    frames.advanceFrame();
    expect(pool.size).toBe(0);
    expect(a.disposeCount).toBe(1);
    expect(b.disposeCount).toBe(1);
    expect(c.disposeCount).toBe(1);
  });

  it('未传 scheduleDisposal 时缺省走 requestAnimationFrame（可用 vi.stubGlobal 验证链路）', () => {
    const raf = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    vi.stubGlobal('requestAnimationFrame', raf);
    try {
      const pool = createPageSnapshotPool<FakeSnapshot>(1);
      const a = makeSnapshot('a');
      pool.setCurrent('p1', a);
      pool.promoteCurrentToPrev('p1');
      // 缺省调度器每帧立即回调（stub 同步触发），两帧后 dispose。
      expect(a.disposeCount).toBe(1);
      expect(raf).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
