/**
 * M0-4 性能探针使用的纯函数统计工具（无 React / 无原生依赖，便于单测与复用）。
 */

/** 保留一位小数，避免报告里出现 12.3456789 这类噪声。 */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * 中位数。空数组返回 null；偶数个样本取中间两个的均值。
 * 不修改入参数组。
 */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    const only = sorted[middle];
    return only === undefined ? null : only;
  }
  const left = sorted[middle - 1];
  const right = sorted[middle];
  if (left === undefined || right === undefined) {
    return null;
  }
  return (left + right) / 2;
}

/** 最小值；空数组返回 null。 */
export function minimum(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  let min = values[0];
  if (min === undefined) {
    return null;
  }
  for (const value of values) {
    if (value < min) {
      min = value;
    }
  }
  return min;
}

/** 最大值；空数组返回 null。 */
export function maximum(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  let max = values[0];
  if (max === undefined) {
    return null;
  }
  for (const value of values) {
    if (value > max) {
      max = value;
    }
  }
  return max;
}

/** M0-4 定案阈值：Skia 快照编码耗时中位数 ≤ 50ms 才保留墨滴动效。 */
export const DROPLET_BUDGET_MS = 50;

export type DropletVerdict = 'pass' | 'fail' | 'unknown';

/**
 * 依中位数给出静态定案判定。
 * - `pass`：保留墨滴动效；
 * - `fail`：定案改用 200ms 交叉淡化；
 * - `unknown`：没有成功样本，无法定案。
 */
export function judgeDroplet(medianMs: number | null): DropletVerdict {
  if (medianMs === null) {
    return 'unknown';
  }
  return medianMs <= DROPLET_BUDGET_MS ? 'pass' : 'fail';
}

/** 中位数单元格文案，便于在 UI 与日志中保持一致。 */
export function formatMedian(medianMs: number | null): string {
  return medianMs === null ? '—' : `${round1(medianMs)} ms`;
}
