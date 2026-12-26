/**
 * VAN-323 小测按题型筛选与快照隔离（真 SQLite 集成测试，不 mock 驱动）。
 *
 * 覆盖：
 * - 题池按题型参数化过滤（单书 / 全部藏书）；
 * - 快照隔离：不同题型、不同书目绝不互相恢复；同书同题型可恢复；
 * - 旧快照兼容：缺失 `scopeQuestionType` 归一化为 null，可按全部题型恢复；
 * - 脏快照拒收：非法非空 `scopeQuestionType` 返回 null；
 * - 0 题返回 null；
 * - 练习模式（drill）点名题不受题型筛选影响。
 */
import { describe, expect, it } from 'vitest';

import { DEMO_BOOK_PACKS } from '../demo-packs';
import { upsertBookPack } from '../book-pack-store';
import { runLocalMigrations } from '../migrations';
import { APP_META_KEYS, readAppMeta, writeAppMeta } from '../app-meta';
import { loadOrStartPracticeSession, loadPracticeSessionSnapshot } from '../practice-store';
import type { SqliteDriver } from '../driver';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const LOCAL_DATE = '2026-12-13';
const BOOK = 'demo-bei-ying';
const OTHER_BOOK = 'demo-shan-yue-ji';

async function openDemoDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  for (const pack of DEMO_BOOK_PACKS) {
    await upsertBookPack(driver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
  }
  return driver;
}

async function openEmptyDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  return driver;
}

/** 读取当前磁盘快照原始 JSON，并返回可改写对象（测试旧 / 脏快照用）。 */
async function readRawSnapshot(driver: SqliteDriver): Promise<Record<string, unknown>> {
  const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
  expect(raw).not.toBeNull();
  return JSON.parse(raw as string) as Record<string, unknown>;
}

describe('VAN-323 小测按题型筛选：题池过滤', () => {
  it('单书 + 指定题型：只抽取该题型且作用域 / 快照字段一致', async () => {
    const driver = await openDemoDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'subjective',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      if (session === null) {
        return;
      }
      expect(session.resumed).toBe(false);
      expect(session.snapshot.scopeBookId).toBe(BOOK);
      expect(session.snapshot.scopeQuestionType).toBe('subjective');
      expect(session.questions.length).toBeGreaterThan(0);
      expect(
        session.questions.every((q) => q.type === 'subjective' && q.bookId === BOOK),
      ).toBe(true);
      expect(session.snapshot.items.length).toBe(session.questions.length);
    } finally {
      await driver.close();
    }
  });

  it('全部藏书 + 指定题型：只抽取该题型', async () => {
    const driver = await openDemoDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        scopeQuestionType: 'true_false',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      if (session === null) {
        return;
      }
      expect(session.snapshot.scopeBookId).toBeNull();
      expect(session.snapshot.scopeQuestionType).toBe('true_false');
      expect(session.questions.length).toBeGreaterThan(0);
      expect(session.questions.every((q) => q.type === 'true_false')).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('非法题型值按全部题型归一化（不会拼进 SQL）', async () => {
    const driver = await openDemoDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        // 运行时脏值：调用方绕过类型约束时也必须安全回落到全部题型。
        scopeQuestionType: 'bogus' as unknown as 'subjective',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(session).not.toBeNull();
      if (session === null) {
        return;
      }
      expect(session.snapshot.scopeQuestionType).toBeNull();
      expect(new Set(session.questions.map((q) => q.type)).size).toBeGreaterThan(1);
    } finally {
      await driver.close();
    }
  });
});

describe('VAN-323 快照隔离', () => {
  it('不同题型不互相恢复；同书同题型可恢复；换书不恢复', async () => {
    const driver = await openDemoDriver();
    try {
      const single = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'single_choice',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(single).not.toBeNull();
      if (single === null) {
        return;
      }
      expect(single.resumed).toBe(false);
      expect(single.snapshot.scopeQuestionType).toBe('single_choice');
      expect(single.questions.every((q) => q.type === 'single_choice')).toBe(true);

      // 同书 + 同题型：可恢复，sessionId 保持不变。
      const sameResumed = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'single_choice',
        localDate: LOCAL_DATE,
        nowMs: 2000,
      });
      expect(sameResumed).not.toBeNull();
      expect(sameResumed?.resumed).toBe(true);
      expect(sameResumed?.snapshot.sessionId).toBe(single.snapshot.sessionId);

      // 同书 + 不同题型（不 forceNew）：必须新开，不恢复旧单选快照。
      const switched = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'true_false',
        localDate: LOCAL_DATE,
        nowMs: 3000,
      });
      expect(switched).not.toBeNull();
      if (switched === null) {
        return;
      }
      expect(switched.resumed).toBe(false);
      expect(switched.snapshot.sessionId).not.toBe(single.snapshot.sessionId);
      expect(switched.snapshot.scopeQuestionType).toBe('true_false');
      expect(switched.questions.length).toBeGreaterThan(0);
      expect(switched.questions.every((q) => q.type === 'true_false')).toBe(true);

      // 同书 + 同题型（不 forceNew）：恢复新开的 true_false 快照。
      const tfResumed = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'true_false',
        localDate: LOCAL_DATE,
        nowMs: 4000,
      });
      expect(tfResumed?.resumed).toBe(true);
      expect(tfResumed?.snapshot.sessionId).toBe(switched.snapshot.sessionId);

      // 不同书 + 同题型（不 forceNew）：必须新开。
      const otherBook = await loadOrStartPracticeSession(driver, {
        scopeBookId: OTHER_BOOK,
        scopeQuestionType: 'true_false',
        localDate: LOCAL_DATE,
        nowMs: 5000,
      });
      expect(otherBook).not.toBeNull();
      if (otherBook === null) {
        return;
      }
      expect(otherBook.resumed).toBe(false);
      expect(otherBook.snapshot.scopeBookId).toBe(OTHER_BOOK);
      expect(otherBook.snapshot.scopeQuestionType).toBe('true_false');
      expect(otherBook.snapshot.sessionId).not.toBe(switched.snapshot.sessionId);
      expect(otherBook.questions.every((q) => q.type === 'true_false')).toBe(true);

      // 省略题型（= null 全部题型）：不恢复当前带题型筛选的快照。
      const omitted = await loadOrStartPracticeSession(driver, {
        scopeBookId: OTHER_BOOK,
        localDate: LOCAL_DATE,
        nowMs: 6000,
      });
      expect(omitted).not.toBeNull();
      if (omitted === null) {
        return;
      }
      expect(omitted.resumed).toBe(false);
      expect(omitted.snapshot.scopeQuestionType).toBeNull();
      expect(omitted.snapshot.sessionId).not.toBe(otherBook.snapshot.sessionId);
    } finally {
      await driver.close();
    }
  });
});

describe('VAN-323 旧快照兼容与脏快照拒收', () => {
  it('缺失 scopeQuestionType 的旧快照解析为 null；可按全部题型恢复，但不会被指定题型恢复', async () => {
    const driver = await openDemoDriver();
    try {
      const started = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'single_choice',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(started).not.toBeNull();
      if (started === null) {
        return;
      }

      // 模拟升级前的旧快照：删掉 scopeQuestionType 字段。
      const legacy = await readRawSnapshot(driver);
      delete legacy.scopeQuestionType;
      await writeAppMeta(
        driver,
        APP_META_KEYS.practiceActiveSession,
        JSON.stringify(legacy),
        1000,
      );

      const parsedLegacy = await loadPracticeSessionSnapshot(driver);
      expect(parsedLegacy).not.toBeNull();
      expect(parsedLegacy?.scopeQuestionType).toBeNull();
      expect(parsedLegacy?.sessionId).toBe(started.snapshot.sessionId);

      // 以全部题型（null）不 forceNew：应恢复旧快照，不丢进度。
      const resumedLegacy = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: null,
        localDate: LOCAL_DATE,
        nowMs: 2000,
      });
      expect(resumedLegacy).not.toBeNull();
      expect(resumedLegacy?.resumed).toBe(true);
      expect(resumedLegacy?.snapshot.sessionId).toBe(started.snapshot.sessionId);
      expect(resumedLegacy?.snapshot.scopeQuestionType).toBeNull();

      // 以指定题型不 forceNew：不得恢复旧快照，必须新开该题型快照。
      const fresh = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'subjective',
        localDate: LOCAL_DATE,
        nowMs: 3000,
      });
      expect(fresh).not.toBeNull();
      if (fresh === null) {
        return;
      }
      expect(fresh.resumed).toBe(false);
      expect(fresh.snapshot.sessionId).not.toBe(started.snapshot.sessionId);
      expect(fresh.snapshot.scopeQuestionType).toBe('subjective');
      expect(fresh.questions.every((q) => q.type === 'subjective')).toBe(true);
    } finally {
      await driver.close();
    }
  });

  it('显式 null 解析为 null；非法非空 scopeQuestionType 的脏快照被拒收返回 null', async () => {
    const driver = await openDemoDriver();
    try {
      const started = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK,
        scopeQuestionType: 'single_choice',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(started).not.toBeNull();
      if (started === null) {
        return;
      }

      const base = await readRawSnapshot(driver);

      const explicitNull = { ...base, scopeQuestionType: null };
      await writeAppMeta(
        driver,
        APP_META_KEYS.practiceActiveSession,
        JSON.stringify(explicitNull),
        1000,
      );
      const parsedNull = await loadPracticeSessionSnapshot(driver);
      expect(parsedNull).not.toBeNull();
      expect(parsedNull?.scopeQuestionType).toBeNull();

      const invalidValues: readonly unknown[] = [
        'bogus',
        '',
        42,
        true,
        { type: 'subjective' },
        ['subjective'],
      ];
      for (const invalid of invalidValues) {
        const dirty = { ...base, scopeQuestionType: invalid };
        await writeAppMeta(
          driver,
          APP_META_KEYS.practiceActiveSession,
          JSON.stringify(dirty),
          1000,
        );
        expect(await loadPracticeSessionSnapshot(driver)).toBeNull();
      }
    } finally {
      await driver.close();
    }
  });
});

describe('VAN-323 0 题返回 null 与练习模式点名', () => {
  it('空库按题型筛选返回 null', async () => {
    const driver = await openEmptyDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        scopeQuestionType: 'single_choice',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(session).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('限定书目不在库中 / 过滤后无题时返回 null', async () => {
    const driver = await openDemoDriver();
    try {
      const session = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'no-such-book',
        scopeQuestionType: 'single_choice',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(session).toBeNull();
      // 失败路径不得留下半截快照。
      expect(await loadPracticeSessionSnapshot(driver)).toBeNull();
    } finally {
      await driver.close();
    }
  });

  it('drill 点名模式即使传入 scopeQuestionType 也不过滤掉点名题', async () => {
    const driver = await openDemoDriver();
    try {
      const seedSession = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-active-reading',
        scopeQuestionType: 'single_choice',
        localDate: LOCAL_DATE,
        forceNew: true,
        nowMs: 1000,
      });
      expect(seedSession).not.toBeNull();
      const named = seedSession?.questions[0];
      expect(named).toBeDefined();
      if (named === undefined) {
        return;
      }
      expect(named.type).toBe('single_choice');

      const drill = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        scopeQuestionType: 'subjective',
        localDate: LOCAL_DATE,
        forceNew: true,
        drill: true,
        seedQuestions: [{ bookId: named.bookId, questionId: named.questionId }],
        nowMs: 2000,
      });
      expect(drill).not.toBeNull();
      if (drill === null) {
        return;
      }
      expect(drill.questions.map((q) => q.questionId)).toEqual([named.questionId]);
      expect(drill.questions[0]?.type).toBe('single_choice');
      expect(drill.questions[0]?.source).toBe('drill');
    } finally {
      await driver.close();
    }
  });
});
