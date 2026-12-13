/**
 * 冷启引导耗时基准（VAN-239）。
 *
 * 目的：给出可复现的真实数字，而不是「应该很快」。
 * - 内存库：纯逻辑 + 建表 + 3 本书导入的 CPU 成本；
 * - 文件库（WAL）：真机更接近的形态（含 fsync / WAL 写入）。
 *
 * 这里用 Node 24 内置 node:sqlite，真机 expo-sqlite 的绝对数字会不同，
 * 但同一套事务与 SQL 结构可以横向比较。
 */
import { describe, expect, it } from 'vitest';

import { bootstrapLocalDatabase } from '../bootstrap';
import type { SqliteDriver } from '../driver';
import { upsertBookPack } from '../book-pack-store';
import { DEMO_BOOK_PACKS } from '../demo-packs';
import { runLocalMigrations } from '../migrations';
import { currentPid, loadNodeFs, loadNodeOs, openNodeSqliteTestDriver } from './node-sqlite-driver';

function percentile(samples: readonly number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

/** 重复打开 / 关闭临时文件库并跑完整冷启，返回每次耗时（ms）。 */
async function benchmarkFileRuns(runs: number): Promise<number[]> {
  const os = loadNodeOs();
  const fs = loadNodeFs();
  const base = `${os.tmpdir()}/glint-bench-${currentPid()}-${Date.now()}`;
  const samples: number[] = [];
  try {
    for (let i = 0; i < runs; i += 1) {
      const path = `${base}-${i}.db`;
      let driver: SqliteDriver | null = null;
      try {
        driver = await openNodeSqliteTestDriver(path);
        const startedAt = performance.now();
        await bootstrapLocalDatabase(driver);
        samples.push(performance.now() - startedAt);
      } finally {
        if (driver !== null) {
          await driver.close();
        }
        fs.rmSync(path, { force: true });
        fs.rmSync(`${path}-wal`, { force: true });
        fs.rmSync(`${path}-shm`, { force: true });
      }
    }
  } finally {
    // 兜底清理：即使中途抛错也不留临时库。
    for (let i = 0; i < runs; i += 1) {
      const path = `${base}-${i}.db`;
      fs.rmSync(path, { force: true });
      fs.rmSync(`${path}-wal`, { force: true });
      fs.rmSync(`${path}-shm`, { force: true });
    }
  }
  return samples;
}

describe('冷启耗时基准', () => {
  it('空库首次冷启（内存）< 300ms', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      const start = performance.now();
      const snapshot = await bootstrapLocalDatabase(driver);
      const elapsed = performance.now() - start;
      expect(snapshot.seededBookCount).toBe(3);
      expect(snapshot.elapsedMs).toBeLessThanOrEqual(Math.ceil(elapsed) + 5);
      // 任务要求 < 300ms 目标、< 3s 硬上限。
      expect(elapsed).toBeLessThan(300);
    } finally {
      await driver.close();
    }
  });

  it('已有库二次冷启（内存）< 50ms', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await bootstrapLocalDatabase(driver);
      const start = performance.now();
      const snapshot = await bootstrapLocalDatabase(driver);
      const elapsed = performance.now() - start;
      expect(snapshot.seededBookCount).toBe(0);
      expect(elapsed).toBeLessThan(50);
    } finally {
      await driver.close();
    }
  });

  it('3 次真实 WAL 文件库冷启：P50 / 最大值均 < 3000ms，并打印实测值', async () => {
    const samples = await benchmarkFileRuns(3);
    expect(samples).toHaveLength(3);
    const p50 = percentile(samples, 50);
    const max = Math.max(...samples);
    console.log(
      `[bench] 文件库冷启 ${samples.length} 次：` +
        samples.map((value) => value.toFixed(1)).join(' / ') +
        ` ms（P50 ${p50.toFixed(1)} ms，最大 ${max.toFixed(1)} ms）`,
    );
    expect(p50).toBeLessThan(3000);
    expect(max).toBeLessThan(3000);
  });

  it('单本书 10 次重复导入（同版本同哈希）平均 < 10ms（幂等快路径）', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const pack = DEMO_BOOK_PACKS[0];
      expect(pack).toBeDefined();
      await upsertBookPack(driver, pack, { sourceType: 'demo_pack' });
      const samples: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const start = performance.now();
        const result = await upsertBookPack(driver, pack, { sourceType: 'demo_pack' });
        samples.push(performance.now() - start);
        expect(result.action).toBe('unchanged');
      }
      const average = samples.reduce((total, value) => total + value, 0) / samples.length;
      console.log(`[bench] 幂等重导入平均 ${average.toFixed(2)} ms / 次`);
      expect(average).toBeLessThan(10);
    } finally {
      await driver.close();
    }
  });
});
