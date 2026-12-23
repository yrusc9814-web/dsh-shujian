/**
 * T-M5-UX3-round3 项 4（UX-02）：退出错题练习时区分「读库失败」与「无快照」。
 *
 * 覆盖：
 * - 纯决策 `resolveDrillExitNextStep` 四态；
 * - `performLeaveDrillForOrdinary`：empty 才新开普通练习；error / 注入异常绝不调用
 *   `ensureSession`，只提示「暂时没读到上次练习进度，再点一次试试」并保持原状；
 * - 真 SQLite：磁盘已有普通练习快照（currentIndex = 2）时注入读库失败，
 *   快照与 currentIndex 原样保留；
 * - PracticeScreen / use-practice 接线断言（只读源码，不加载 React / RN）。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

import { DEMO_BOOK_PACKS } from '../../db/demo-packs';
import { runLocalMigrations } from '../../db/migrations';
import { upsertBookPack } from '../../db/book-pack-store';
import { APP_META_KEYS, readAppMeta } from '../../db/app-meta';
import {
  advancePracticeSessionCursor,
  loadOrStartPracticeSession,
  loadPracticeSessionSnapshot,
  restorePracticeSession,
} from '../../db/practice-store';
import type { SqliteBindValue, SqliteDriver, SqliteTransactionExecutor } from '../../db/driver';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';
import type { ExitDrillSessionOutcome, PracticeSession } from '../types';
import {
  DRILL_EXIT_READ_ERROR_COPY,
  performLeaveDrillForOrdinary,
  resolveDrillExitNextStep,
} from '../view-model';

const BOOK_ID = 'demo-active-reading';
const SINGLE_Q = 'q-active-01';
const TRUE_FALSE_Q = 'q-active-05';
const SUBJECTIVE_Q = 'q-active-08';
const LOCAL_DATE = '2026-12-13';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

function makeSession(): PracticeSession {
  return {
    snapshot: {
      sessionId: 'normal-session',
      scopeBookId: BOOK_ID,
      items: [{ bookId: BOOK_ID, questionId: SINGLE_Q }],
      currentIndex: 2,
      completed: false,
      answers: {},
      sources: {},
      updatedAtMs: 1000,
    },
    questions: [],
    resumed: true,
  };
}

interface Harness {
  readonly ensureSession: ReturnType<typeof vi.fn>;
  readonly toasts: { readonly message: string; readonly kind: 'poke' }[];
  readonly run: (
    exitDrillSession: () => Promise<ExitDrillSessionOutcome>,
    options?: { readonly scopeBookId?: string | null; readonly forceNew?: boolean },
  ) => Promise<void>;
}

function makeHarness(): Harness {
  const ensureSession = vi.fn(async () => null);
  const toasts: { readonly message: string; readonly kind: 'poke' }[] = [];
  return {
    ensureSession,
    toasts,
    run: async (exitDrillSession, options = {}) => {
      await performLeaveDrillForOrdinary({
        forceNewWhenMissing: options.forceNew ?? true,
        scopeBookId: options.scopeBookId ?? BOOK_ID,
        exitDrillSession,
        ensureSession,
        showToast: (toast) => {
          toasts.push(toast);
        },
      });
    },
  };
}

describe('UX-02 resolveDrillExitNextStep', () => {
  it('仅 empty 允许新开普通练习；error 只提示重试；restored / cancelled 静默', () => {
    expect(resolveDrillExitNextStep('empty')).toBe('start_ordinary');
    expect(resolveDrillExitNextStep('error')).toBe('notify_read_error');
    expect(resolveDrillExitNextStep('restored')).toBe('noop');
    expect(resolveDrillExitNextStep('cancelled')).toBe('noop');
  });

  it('提示文案与需求一致', () => {
    expect(DRILL_EXIT_READ_ERROR_COPY).toBe('暂时没读到上次练习进度，再点一次试试');
  });
});

describe('UX-02 performLeaveDrillForOrdinary', () => {
  it('error（读库失败）绝不触发 ensureSession，只弹温和重试提示', async () => {
    const h = makeHarness();
    await h.run(async () => ({ status: 'error' }));

    expect(h.ensureSession).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      { message: '暂时没读到上次练习进度，再点一次试试', kind: 'poke' },
    ]);
  });

  it('注入读取异常（Promise reject）同样按 error 处理，绝不触发 ensureSession', async () => {
    const h = makeHarness();
    await h.run(async () => {
      throw new Error('simulated disk read failure');
    });

    expect(h.ensureSession).not.toHaveBeenCalled();
    expect(h.toasts).toEqual([
      { message: '暂时没读到上次练习进度，再点一次试试', kind: 'poke' },
    ]);
  });

  it('只有 empty 才调用 ensureSession（透传 bookId / forceNew）', async () => {
    const h = makeHarness();
    await h.run(async () => ({ status: 'empty' }), { scopeBookId: 'book-x', forceNew: true });

    expect(h.ensureSession).toHaveBeenCalledTimes(1);
    expect(h.ensureSession).toHaveBeenCalledWith({ bookId: 'book-x', forceNew: true });
    expect(h.toasts).toEqual([]);
  });

  it('restored 保留原进度，不新开也不提示；cancelled 静默返回', async () => {
    const restoredHarness = makeHarness();
    await restoredHarness.run(async () => ({ status: 'restored', session: makeSession() }));
    expect(restoredHarness.ensureSession).not.toHaveBeenCalled();
    expect(restoredHarness.toasts).toEqual([]);

    const cancelledHarness = makeHarness();
    await cancelledHarness.run(async () => ({ status: 'cancelled' }));
    expect(cancelledHarness.ensureSession).not.toHaveBeenCalled();
    expect(cancelledHarness.toasts).toEqual([]);
  });
});

describe('UX-02 真 SQLite：注入读库失败不覆盖磁盘普通快照与 currentIndex', () => {
  it('已有普通练习快照 currentIndex = 2；读取抛错时 ensureSession 不触发，快照原样保留', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      for (const pack of DEMO_BOOK_PACKS) {
        await upsertBookPack(driver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
      }
      const normal = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK_ID,
        localDate: LOCAL_DATE,
        forceNew: true,
        seedQuestions: [
          { bookId: BOOK_ID, questionId: SINGLE_Q },
          { bookId: BOOK_ID, questionId: TRUE_FALSE_Q },
          { bookId: BOOK_ID, questionId: SUBJECTIVE_Q },
        ],
        nowMs: 1000,
      });
      expect(normal).not.toBeNull();
      if (normal === null) {
        return;
      }
      await advancePracticeSessionCursor(driver, {
        sessionId: normal.snapshot.sessionId,
        nextIndex: 2,
      });
      const before = await loadPracticeSessionSnapshot(driver);
      const rawBefore = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
      expect(before?.currentIndex).toBe(2);

      const failingDriver: SqliteDriver = {
        async exec(sql: string): Promise<void> {
          return driver.exec(sql);
        },
        async run(sql: string, params?: readonly SqliteBindValue[]) {
          return driver.run(sql, params);
        },
        async getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null> {
          if (sql.includes('app_meta')) {
            throw new Error('simulated practice snapshot read failure');
          }
          return driver.getFirst<T>(sql, params);
        },
        async getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]> {
          return driver.getAll<T>(sql, params);
        },
        async withTransaction<T>(work: (tx: SqliteTransactionExecutor) => Promise<T>): Promise<T> {
          return driver.withTransaction(work);
        },
        async withSavepoint<T>(work: (tx: SqliteTransactionExecutor) => Promise<T>): Promise<T> {
          return driver.withSavepoint(work);
        },
        async close(): Promise<void> {
          return driver.close();
        },
      };

      const h = makeHarness();
      await h.run(async (): Promise<ExitDrillSessionOutcome> => {
        try {
          const restored = await restorePracticeSession(failingDriver, {
            shouldCommit: () => true,
          });
          return restored === null
            ? { status: 'empty' }
            : { status: 'restored', session: restored };
        } catch {
          return { status: 'error' };
        }
      });

      expect(h.ensureSession).not.toHaveBeenCalled();
      expect(h.toasts).toEqual([
        { message: '暂时没读到上次练习进度，再点一次试试', kind: 'poke' },
      ]);
      const after = await loadPracticeSessionSnapshot(driver);
      expect(after?.sessionId).toBe(before?.sessionId);
      expect(after?.currentIndex).toBe(2);
      expect(after?.items).toEqual(before?.items);
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBe(rawBefore);
    } finally {
      await driver.close();
    }
  });
});

describe('UX-02 接线断言（源码只读）', () => {
  const usePracticeSource = readSource('../use-practice.ts');
  const screenSource = readSource('../PracticeScreen.tsx');

  it('exitDrillSession 返回明确判别结果，不再用 null 混同异常与空快照', () => {
    expect(usePracticeSource).toContain('Promise<ExitDrillSessionOutcome>');
    expect(usePracticeSource).toContain("return { status: 'restored', session: restored };");
    expect(usePracticeSource).toContain("return { status: 'empty' };");
    expect(usePracticeSource).toContain("return { status: 'error' };");
    expect(usePracticeSource).toContain("return { status: 'cancelled' };");
  });

  it('PracticeScreen 通过 performLeaveDrillForOrdinary 编排，只在 empty 分支才 ensureSession', () => {
    expect(screenSource).toContain('performLeaveDrillForOrdinary({');
    expect(screenSource).toContain('showToast: showPillToast,');
    expect(screenSource).toContain('exitDrillSession,');
    expect(screenSource).toContain('ensureSession,');
    expect(screenSource).not.toContain(
      'const restored = await exitDrillSession();\n      if (restored !== null) {\n        return;\n      }\n      await ensureSession(',
    );
  });
});
