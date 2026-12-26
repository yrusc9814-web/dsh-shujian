/**
 * 冷启本地数据库静默引导（VAN-239）。
 *
 * 顺序固定：
 * 1. `runLocalMigrations`：WAL 库建表到最新 schema（幂等）；
 * 2. `ensureClientInstallId` + `ensureSyncCursorInitialized`：本机身份与游标；
 * 3. 检查 `app_meta.demo_books_seed_version`：不等于当前种子版本才导入
 *    未被本机移除的示范书包，最后写种子版本。清掉种子标记重跑也不会重复行，
 *    因为 `upsertBookPack` 本身幂等（同版本同哈希走快速跳过）。
 *
 * 整个流程不读系统时钟以外的外部资源，也不阻塞 UI：调用方在
 * `useEffect` 里 fire-and-forget，错误捕获后只记录诊断快照。
 */
import type { SqliteDriver } from './driver';
import {
  APP_META_KEYS,
  ensureClientInstallId,
  ensureSyncCursorInitialized,
  readAppMeta,
  readDismissedDemoPackIds,
  writeAppMeta,
} from './app-meta';
import { upsertBookPack } from './book-pack-store';
import { runLocalMigrations } from './migrations';
import { DEMO_BOOK_PACKS, DEMO_BOOK_SEED_VERSION } from './demo-packs';

/** 冷启引导诊断快照。 */
export interface BootstrapSnapshot {
  /** 迁移后的 schema 版本（PRAGMA user_version）。 */
  readonly schemaVersion: number;
  /** 本机安装 id（持久复用，卸载重装才变化）。 */
  readonly clientInstallId: string;
  /** 本次实际新导入 / 升级的书包数（幂等重放时为 0）。 */
  readonly seededBookCount: number;
  /** 从进入函数到返回快照的耗时（ms）。 */
  readonly elapsedMs: number;
  /** 本次是否重新执行了示范书包种子流程。 */
  readonly seedRan: boolean;
}

/** 冷启引导结果（成功快照或失败快照）。 */
export type BootstrapResult =
  | { readonly ok: true; readonly snapshot: BootstrapSnapshot }
  | { readonly ok: false; readonly error: string; readonly elapsedMs: number };

/**
 * 执行冷启引导。
 *
 * 幂等：重复调用只会补缺口，绝不重复插入书包、章节、题目。
 */
export async function bootstrapLocalDatabase(driver: SqliteDriver): Promise<BootstrapSnapshot> {
  const startedAt = Date.now();
  const migration = await runLocalMigrations(driver);
  const clientInstallId = await ensureClientInstallId(driver);
  await ensureSyncCursorInitialized(driver);

  let seededBookCount = 0;
  let seedRan = false;
  const seedVersion = await readAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion);
  if (seedVersion !== DEMO_BOOK_SEED_VERSION) {
    seedRan = true;
    const dismissedPackIds = await readDismissedDemoPackIds(driver);
    for (const pack of DEMO_BOOK_PACKS) {
      if (
        typeof pack === 'object' && pack !== null && 'packId' in pack &&
        typeof pack.packId === 'string' && dismissedPackIds.has(pack.packId)
      ) {
        continue;
      }
      const result = await upsertBookPack(driver, pack, {
        sourceType: 'demo_pack',
        nowMs: Date.now(),
      });
      if (result.action !== 'unchanged') {
        seededBookCount += 1;
      }
    }
    await writeAppMeta(driver, APP_META_KEYS.demoBooksSeedVersion, DEMO_BOOK_SEED_VERSION, Date.now());
  }

  const elapsedMs = Math.max(0, Date.now() - startedAt);
  return {
    schemaVersion: migration.toVersion,
    clientInstallId,
    seededBookCount,
    elapsedMs,
    seedRan,
  };
}

/** 安全引导：把任何异常收敛成失败快照，绝不向 UI 抛错。 */
export async function bootstrapLocalDatabaseSafe(driver: SqliteDriver): Promise<BootstrapResult> {
  const startedAt = Date.now();
  try {
    const snapshot = await bootstrapLocalDatabase(driver);
    return { ok: true, snapshot };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      elapsedMs: Math.max(0, Date.now() - startedAt),
    };
  }
}
