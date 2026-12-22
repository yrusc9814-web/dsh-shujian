/**
 * 同步单飞锁（single-flight guard）。
 *
 * 用途：把「异步提交」类的 onPress 变成**同步**防重 —— 第一次调用在同一 tick 内
 * 占锁并返回要执行的任务，之后的调用在任务结束前一律返回 `null`（调用方直接 return）。
 *
 * 为什么不只用 React state（`submitting`）：
 * `setSubmitting(true)` 要等下一次渲染才反映到闭包里。连点 5 次时，5 个 press 事件
 * 都在重渲染之前到达，各自读到的都是旧值 `false`，于是 5 个任务全部启动。
 * ref 是可变对象、读写同步生效，不依赖渲染批次。
 *
 * 纯 TS、零依赖：不引用 react / react-native / node，可被单测直接执行。
 */
export interface SingleFlight {
  /** 当前是否有任务在执行。 */
  readonly isBusy: () => boolean;
  /**
   * 尤断占锁并执行 `task`。
   * - 空闲：同步置忙 → 执行 → 结束（无论成功 / 抛错）后复位，返回任务结果；
   * - 忙：返回 `null`，**不执行** `task`。
   */
  readonly run: <T>(task: () => Promise<T>) => Promise<T | null>;
  /** 强制复位（组件卸载时清理用；正常流程不需要）。 */
  readonly reset: () => void;
}

/** 创建一把独立单飞锁。 */
export function createSingleFlight(): SingleFlight {
  let busy = false;
  return {
    isBusy: () => busy,
    run<T>(task: () => Promise<T>): Promise<T | null> {
      if (busy) {
        return Promise.resolve(null);
      }
      busy = true;
      return task().finally(() => {
        busy = false;
      });
    },
    reset(): void {
      busy = false;
    },
  };
}
