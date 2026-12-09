/**
 * Skia `makeImageFromView` 墨滴切色的共享状态与边界辅助。
 *
 * 这里只放与 UI 无关的纯逻辑：快照结果类型、覆盖层时序常量、
 * 以及对异常的统一折叠，方便 reader-probe 页面与后续 M2 阅读器共用。
 */

/** 覆盖层至少等待的帧数：2 帧确保 Android 已经把整屏 Skia Canvas 提交上屏。 */
export const SNAPSHOT_COMMIT_FRAMES = 2;

/** 墨滴圆形遮罩扩散时长（ms）。 */
export const DROPLET_REVEAL_MS = 350;

/** `useReducedMotion()` 时的降级淡出时长（ms）。 */
export const REDUCED_MOTION_FADE_MS = 150;

/** 快照失败时的兜底交叉淡化时长（ms）。 */
export const CROSSFADE_FALLBACK_MS = 200;

/** 连测次数。 */
export const STRESS_RUN_COUNT = 10;

export type SnapshotOutcome =
  | { readonly status: 'ok'; readonly elapsedMs: number; readonly frames: number }
  | { readonly status: 'failed'; readonly elapsedMs: number; readonly reason: string };

/** 把任意异常折叠成可读文案（绝不向上抛，保证探针页不崩）。 */
export function describeSnapshotError(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`;
  }
  if (typeof error === 'string') {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * 等待 n 个 requestAnimationFrame。RN 的 rAF 回调时间戳不可依赖，
 * 这里只关心「经过几帧」，因此忽略回调参数。
 */
export function waitFrames(frames: number): Promise<number> {
  return new Promise((resolve) => {
    let remaining = Math.max(1, frames);
    const step = (): void => {
      remaining -= 1;
      if (remaining <= 0) {
        resolve(frames);
        return;
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
