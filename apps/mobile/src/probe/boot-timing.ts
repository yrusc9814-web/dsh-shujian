/**
 * 冷启动估算：把 boot.ts 记录的进程内起点与首页首次 onLayout 对齐。
 *
 * 结果缓存于模块级变量，保证「首页主容器首次 onLayout」只锁定一次；
 * 页面重渲染或重新挂载都不会覆盖首次读数。
 */
import { APP_BOOT_START_MS } from './boot';

export interface BootTiming {
  /** JS runtime 开始求值的墙钟时间。 */
  readonly bootStartMs: number;
  /** 首页主容器第一次完成布局的墙钟时间。 */
  readonly firstLayoutMs: number;
  /** 两者差值（ms），即「JS 加载至首帧渲染耗时」。 */
  readonly elapsedMs: number;
}

let locked: BootTiming | null = null;

/**
 * 锁定首帧耗时。只生效一次；后续调用返回同一对象。
 */
export function lockBootTiming(nowMs: number = Date.now()): BootTiming {
  if (locked !== null) {
    return locked;
  }
  locked = {
    bootStartMs: APP_BOOT_START_MS,
    firstLayoutMs: nowMs,
    elapsedMs: Math.max(0, nowMs - APP_BOOT_START_MS),
  };
  return locked;
}

/** 读取已锁定的结果；尚未 onLayout 时返回 null。 */
export function readBootTiming(): BootTiming | null {
  return locked;
}

/** 仅供测试或「重新测量」按钮重置。 */
export function resetBootTimingForProbe(): void {
  locked = null;
}
