/**
 * 灵动胶囊提示的停留计时（纯逻辑，可被单测直接执行）。
 *
 * 把计时器从 React 组件里抽出来，是为了能用假时钟精确验证：
 * - 宿主给保存成功提示的停留时长必须 ≥ 3000ms；
 * - 到点前不会被清掉，连续触发只重置计时；
 * - 无关重渲染不碰计时器（组件只在 dismiss / 新 payload / 卸载时取消）。
 */

/** 自动停留默认时长（ms）；宿主可传 `stayDurationMs` 覆盖。 */
export const DEFAULT_PILL_TOAST_STAY_MS = 2400;

/** 默认出场时长（ms）；降级时改用 REDUCED_MOTION_DURATION_MS。 */
export const PILL_TOAST_HIDE_DURATION_MS = 180;

/** 保存成功等关键提示的最短停留时长（ms）。 */
export const PILL_TOAST_MIN_STAY_MS = 3000;

/** 停留计时器句柄。 */
export interface PillToastTimer {
  /** 设置 / 重置一次停留计时；到点调用 `onElapsed`。 */
  schedule(durationMs: number, onElapsed: () => void): void;
  /** 取消当前计时；未在计时时是空操作。 */
  cancel(): void;
  /** 是否有尚未到点的计时。 */
  isPending(): boolean;
}

/**
 * 解析停留时长：缺省 / 非有限值 / 非正数回落默认 2400ms，否则四舍五入。
 * 合法传入值原样保留（宿主已为保存成功提示传入 3200ms）。
 */
export function resolvePillToastStayMs(stayDurationMs?: number): number {
  if (
    stayDurationMs === undefined ||
    typeof stayDurationMs !== 'number' ||
    !Number.isFinite(stayDurationMs) ||
    stayDurationMs <= 0
  ) {
    return DEFAULT_PILL_TOAST_STAY_MS;
  }
  return Math.round(stayDurationMs);
}

/** 创建一把可取消的停留计时器。 */
export function createPillToastTimer(): PillToastTimer {
  let handle: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(durationMs: number, onElapsed: () => void): void {
      if (handle !== null) {
        clearTimeout(handle);
      }
      handle = setTimeout(() => {
        handle = null;
        onElapsed();
      }, resolvePillToastStayMs(durationMs));
    },
    cancel(): void {
      if (handle !== null) {
        clearTimeout(handle);
        handle = null;
      }
    },
    isPending(): boolean {
      return handle !== null;
    },
  };
}
