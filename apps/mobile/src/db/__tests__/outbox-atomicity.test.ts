/**
 * 「业务写入 + sync_outbox 入队」单事务原子性（VAN-239 核心验收项）。
 *
 * 覆盖：
 * - 成功路径：quiz_attempt + outbox 同时落盘，local_seq 单调递增；
 * - 失败路径 A：先入队 outbox、后写业务表抛错 → outbox 0 新增；
 * - 失败路径 B：先写业务表、后入队非法事件 → 业务表 0 新增；
 * - 协议校验：非法 localDate / 未知字段 / 未知 type 一律拒绝；
 * - 嵌套事务 / SAVEPOINT 回滚；
 * - 事务作用域误用守卫。
 */
import { describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import { executeAtomicSyncWrite, generateUuidV4, type SyncEventDraft } from '../outbox';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

async function countRows(driver: SqliteDriver, table: string): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row?.n ?? 0;
}

async function countQueries(driver: SqliteDriver): Promise<number> {
  return countRows(driver, 'quiz_attempts');
}

async function outboxRows(driver: SqliteDriver): Promise<
  { local_seq: number; client_event_id: string; event_type: string; payload_json: string }[]
> {
  return driver.getAll<{
    local_seq: number;
    client_event_id: string;
    event_type: string;
    payload_json: string;
  }>('SELECT local_seq, client_event_id, event_type, payload_json FROM sync_outbox ORDER BY local_seq');
}

/** 一条合法 quiz_attempt 草稿（不含与 outbox 联动的 id）。 */
function quizDraft(localDate = '2026-12-13'): SyncEventDraft {
  return {
    type: 'quiz_attempt',
    localDate,
    payload: {
      bookId: 'demo-shan-yue-ji',
      questionId: 'q-shanyue-01',
      questionType: 'single_choice',
      status: 'graded',
      isCorrect: true,
      aiScore: null,
      selfRatedMastered: false,
    },
  };
}

/** 把 outbox 结果写入 quiz_attempts（真实业务表联动）。 */
async function insertQuizAttempt(
  tx: Parameters<Parameters<typeof executeAtomicSyncWrite>[1]>[0]['tx'],
  event: { clientEventId: string; localDate: string },
  localSeq: number,
  nowMs: number,
): Promise<void> {
  await tx.run(
    `INSERT INTO quiz_attempts (
       client_event_id, local_seq, server_seq, book_id, question_id, question_type,
       status, is_correct, selected_option_index, self_rated_mastered,
       answered_local_date, created_at_ms
     ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      event.clientEventId,
      localSeq,
      'demo-shan-yue-ji',
      'q-shanyue-01',
      'single_choice',
      'graded',
      1,
      1,
      0,
      event.localDate,
      nowMs,
    ],
  );
}

async function prepareDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  return driver;
}

describe('executeAtomicSyncWrite：成功路径', () => {
  it('业务行与 outbox 同时落盘，local_seq 单调递增且被业务表复用', async () => {
    const driver = await prepareDriver();
    try {
      const first = await executeAtomicSyncWrite(
        driver,
        async ({ tx, enqueueSyncEvent, nowMs }) => {
          const { event, localSeq } = await enqueueSyncEvent(quizDraft('2026-12-13'));
          await insertQuizAttempt(tx, event, localSeq, nowMs);
          return { localSeq, clientEventId: event.clientEventId, nowMs };
        },
        { nowMs: 1_000 },
      );
      expect(first.localSeq).toBe(1);
      expect(first.clientEventId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      const second = await executeAtomicSyncWrite(
        driver,
        async ({ tx, enqueueSyncEvent, nowMs }) => {
          const { event, localSeq } = await enqueueSyncEvent(quizDraft('2026-12-14'));
          await insertQuizAttempt(tx, event, localSeq, nowMs);
          return { localSeq };
        },
        { nowMs: 2_000 },
      );
      expect(second.localSeq).toBe(2);

      expect(await countQueries(driver)).toBe(2);
      expect(await countRows(driver, 'sync_outbox')).toBe(2);
      const rows = await outboxRows(driver);
      expect(rows.map((row) => row.local_seq)).toEqual([1, 2]);
      expect(rows.map((row) => row.event_type)).toEqual(['quiz_attempt', 'quiz_attempt']);
      // 业务表 local_seq 与 outbox 完全一致。
      const attempts = await driver.getAll<{ local_seq: number; client_event_id: string }>(
        'SELECT local_seq, client_event_id FROM quiz_attempts ORDER BY local_seq',
      );
      expect(attempts.map((row) => row.local_seq)).toEqual([1, 2]);
      expect(attempts.map((row) => row.client_event_id)).toEqual(rows.map((row) => row.client_event_id));
      // 事务内统一时间戳。
      const createdAt = await driver.getAll<{ created_at_ms: number }>(
        'SELECT created_at_ms FROM sync_outbox ORDER BY local_seq',
      );
      expect(createdAt.map((row) => row.created_at_ms)).toEqual([1_000, 2_000]);
      // payload 只存业务载荷（不含信封字段）。
      const payload = JSON.parse(rows[0]?.payload_json ?? '{}') as Record<string, unknown>;
      expect(payload).toMatchObject({ questionId: 'q-shanyue-01' });
      expect(payload.clientEventId).toBeUndefined();
      expect(payload.schemaVersion).toBeUndefined();
    } finally {
      await driver.close();
    }
  });

  it('自动生成 clientEventId，显式传入则原样使用', async () => {
    const driver = await prepareDriver();
    try {
      const explicitId = generateUuidV4();
      const result = await executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
        const { event, localSeq } = await enqueueSyncEvent({
          ...quizDraft(),
          clientEventId: explicitId,
        });
        await insertQuizAttempt(tx, event, localSeq, nowMs);
        return event;
      });
      expect(result.clientEventId).toBe(explicitId);
      expect(result.schemaVersion).toBe(1);
      expect(result.historical).toBe(false);
      expect(result.type).toBe('quiz_attempt');
    } finally {
      await driver.close();
    }
  });

  it('11 类事件均可入队（review_control / action_checkin / daily_reading / club_poke 等）', async () => {
    const driver = await prepareDriver();
    try {
      const drafts: SyncEventDraft[] = [
        {
          type: 'reading_progress_furthest',
          localDate: '2026-12-13',
          payload: { bookId: 'b', chapterIndex: 0, paragraphIndex: 2, resetEpoch: 0 },
        },
        {
          type: 'reading_progress_resume',
          localDate: '2026-12-13',
          payload: { bookId: 'b', chapterIndex: 0, paragraphIndex: 2, resetEpoch: 0 },
        },
        {
          type: 'reading_progress_reset',
          localDate: '2026-12-13',
          payload: { bookId: 'b', resetEpoch: 1 },
        },
        {
          type: 'review_control',
          localDate: '2026-12-13',
          payload: { bookId: 'b', questionId: 'q', action: 'pause' },
        },
        {
          type: 'card_progress',
          localDate: '2026-12-13',
          payload: { bookId: 'b', cardId: 'c', status: 'understood' },
        },
        {
          type: 'highlight_upsert',
          localDate: '2026-12-13',
          payload: {
            highlightId: 'h',
            bookId: 'b',
            chapterIndex: 0,
            paragraphIndex: 1,
            quote: '月光',
            chapterContentHash: 'abc',
          },
        },
        { type: 'highlight_delete', localDate: '2026-12-13', payload: { highlightId: 'h' } },
        {
          type: 'action_checkin',
          localDate: '2026-12-13',
          payload: { bookId: 'b', actionId: 'a', title: '写下问题' },
        },
        {
          type: 'roleplay_completed',
          localDate: '2026-12-13',
          payload: { bookId: 'b', scenarioId: 's', turns: 3, score: 8 },
        },
        {
          type: 'daily_reading',
          localDate: '2026-12-13',
          payload: { bookId: 'b', activeSeconds: 180 },
        },
        { type: 'club_poke', localDate: '2026-12-13', payload: { toMemberId: 'm-2' } },
      ];
      const localSeqs = await executeAtomicSyncWrite(driver, async ({ enqueueSyncEvent }) => {
        const seqs: number[] = [];
        for (const draft of drafts) {
          const { localSeq } = await enqueueSyncEvent(draft);
          seqs.push(localSeq);
        }
        return seqs;
      });
      expect(localSeqs).toEqual(drafts.map((_, index) => index + 1));
      expect(await countRows(driver, 'sync_outbox')).toBe(11);
      const types = await driver.getAll<{ event_type: string }>(
        'SELECT event_type FROM sync_outbox ORDER BY local_seq',
      );
      expect(types.map((row) => row.event_type)).toEqual(drafts.map((draft) => draft.type));
    } finally {
      await driver.close();
    }
  });
});

describe('executeAtomicSyncWrite：失败路径 A（先入队，后业务抛错）', () => {
  it('outbox 0 新增，业务表 0 新增', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ enqueueSyncEvent }) => {
          await enqueueSyncEvent(quizDraft());
          // 模拟业务表写入抛错。
          throw new Error('业务写入失败');
        }),
      ).rejects.toThrow('业务写入失败');
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
      expect(await countQueries(driver)).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('业务表外键失败时 outbox 同样回滚（真实 SQLite 约束）', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
          const { event, localSeq } = await enqueueSyncEvent(quizDraft());
          // quiz_attempts 没有外键约束，这里改用真实外键表创造失败：
          // highlights.book_id REFERENCES books(id)。
          await tx.run(
            `INSERT INTO highlights (
               id, book_id, chapter_index, paragraph_index, quote, chapter_content_hash,
               client_event_id, created_at_ms, updated_at_ms
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ['h-1', 'not-existing-book', 0, 0, 'q', 'hash', event.clientEventId, nowMs, nowMs],
          );
          expect(localSeq).toBeGreaterThan(0);
        }),
      ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
      expect(await countRows(driver, 'highlights')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('约束冲突（同一 clientEventId 重复）整笔回滚', async () => {
    const driver = await prepareDriver();
    try {
      const duplicateId = generateUuidV4();
      await executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
        const { event, localSeq } = await enqueueSyncEvent({
          ...quizDraft(),
          clientEventId: duplicateId,
        });
        await insertQuizAttempt(tx, event, localSeq, nowMs);
      });
      expect(await countRows(driver, 'sync_outbox')).toBe(1);

      await expect(
        executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
          const { event, localSeq } = await enqueueSyncEvent({
            ...quizDraft(),
            clientEventId: duplicateId,
          });
          await insertQuizAttempt(tx, event, localSeq, nowMs);
        }),
      ).rejects.toThrow(/UNIQUE constraint failed/i);
      // 第二次事务完全回滚：outbox 与业务表仍各 1 行。
      expect(await countRows(driver, 'sync_outbox')).toBe(1);
      expect(await countQueries(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

describe('executeAtomicSyncWrite：失败路径 B（先写业务表，后入队非法事件）', () => {
  it('非法 localDate 被协议校验拒绝，业务表 0 新增', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
          const event = { clientEventId: generateUuidV4(), localDate: '2026-02-30' };
          await insertQuizAttempt(tx, event, 1, nowMs);
          await enqueueSyncEvent({
            type: 'quiz_attempt',
            localDate: '2026-02-30',
            payload: quizDraft().payload,
          } as SyncEventDraft);
        }),
      ).rejects.toThrow();
      expect(await countQueries(driver)).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('未知字段（严格对象）被拒绝，业务表 0 新增', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
          await insertQuizAttempt(
            tx,
            { clientEventId: generateUuidV4(), localDate: '2026-12-13' },
            1,
            nowMs,
          );
          await enqueueSyncEvent({
            type: 'quiz_attempt',
            localDate: '2026-12-13',
            payload: { ...quizDraft().payload, unexpected: 1 },
          } as unknown as SyncEventDraft);
        }),
      ).rejects.toThrow();
      expect(await countQueries(driver)).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('未知 type 被拒绝，业务表 0 新增', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
          await insertQuizAttempt(
            tx,
            { clientEventId: generateUuidV4(), localDate: '2026-12-13' },
            1,
            nowMs,
          );
          await enqueueSyncEvent({
            type: 'unknown_event',
            localDate: '2026-12-13',
            payload: {},
          } as unknown as SyncEventDraft);
        }),
      ).rejects.toThrow();
      expect(await countQueries(driver)).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('入队 payload 越界（daily_reading < 180 秒）被拒绝，业务表 0 新增', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
          await insertQuizAttempt(
            tx,
            { clientEventId: generateUuidV4(), localDate: '2026-12-13' },
            1,
            nowMs,
          );
          await enqueueSyncEvent({
            type: 'daily_reading',
            localDate: '2026-12-13',
            payload: { bookId: 'b', activeSeconds: 179 },
          });
        }),
      ).rejects.toThrow();
      expect(await countQueries(driver)).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('一笔事务内多次入队：任一失败全部回滚（含先前成功的入队）', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        executeAtomicSyncWrite(driver, async ({ tx, enqueueSyncEvent, nowMs }) => {
          const first = await enqueueSyncEvent(quizDraft('2026-12-13'));
          await insertQuizAttempt(tx, first.event, first.localSeq, nowMs);
          await enqueueSyncEvent(quizDraft('2026-13-01'));
        }),
      ).rejects.toThrow();
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
      expect(await countQueries(driver)).toBe(0);
      // AUTOINCREMENT 序号在回滚后不应被用掉（sqlite_sequence 也随事务回滚）。
      const next = await executeAtomicSyncWrite(driver, async ({ enqueueSyncEvent }) => {
        const { localSeq } = await enqueueSyncEvent(quizDraft());
        return localSeq;
      });
      expect(next).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

describe('嵌套事务 / SAVEPOINT（M3.5-A 显式契约）', () => {
  it('内层 withSavepoint 抛错只回滚内层，外层继续提交', async () => {
    const driver = await prepareDriver();
    try {
      const result = await driver.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO app_meta (key, value, updated_at_ms) VALUES ('outer', 'kept', 1)`,
        );
        const innerError = await tx
          .withSavepoint(async (innerTx) => {
            await innerTx.run(
              `INSERT INTO app_meta (key, value, updated_at_ms) VALUES ('inner', 'rolled-back', 1)`,
            );
            throw new Error('inner failed');
          })
          .catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
        expect(innerError).toBe('inner failed');
        await tx.run(
          `INSERT INTO app_meta (key, value, updated_at_ms) VALUES ('outer2', 'kept', 1)`,
        );
        return 'done';
      });
      expect(result).toBe('done');
      const keys = await driver.getAll<{ key: string }>('SELECT key FROM app_meta ORDER BY key');
      expect(keys.map((row) => row.key)).toEqual(['outer', 'outer2']);
    } finally {
      await driver.close();
    }
  });

  it('事务内 executeAtomicSyncWrite(tx) 走 savepoint，外层 rollback 时一并回滚', async () => {
    const driver = await prepareDriver();
    try {
      await expect(
        driver.withTransaction(async (tx) => {
          await executeAtomicSyncWrite(tx, async ({ tx: inner, enqueueSyncEvent, nowMs }) => {
            const { event, localSeq } = await enqueueSyncEvent(quizDraft());
            await insertQuizAttempt(inner, event, localSeq, nowMs);
          });
          throw new Error('outer failed');
        }),
      ).rejects.toThrow('outer failed');
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
      expect(await countQueries(driver)).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('嵌套 savepoint 内 executeAtomicSyncWrite(tx) 局部回滚只撤销本笔', async () => {
    const driver = await prepareDriver();
    try {
      await driver.withTransaction(async (tx) => {
        await executeAtomicSyncWrite(tx, async ({ tx: inner, enqueueSyncEvent, nowMs }) => {
          const { event, localSeq } = await enqueueSyncEvent(quizDraft('2026-12-13'));
          await insertQuizAttempt(inner, event, localSeq, nowMs);
        });
        await tx
          .withSavepoint(async (savepointTx) => {
            await executeAtomicSyncWrite(
              savepointTx,
              async ({ tx: inner, enqueueSyncEvent, nowMs }) => {
                const { event, localSeq } = await enqueueSyncEvent(quizDraft('2026-12-14'));
                await insertQuizAttempt(inner, event, localSeq, nowMs);
              },
            );
            throw new Error('savepoint failed');
          })
          .catch(() => undefined);
      });
      expect(await countRows(driver, 'sync_outbox')).toBe(1);
      expect(await countQueries(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });

  it('三层嵌套 savepoint 回滚互不影响', async () => {
    const driver = await prepareDriver();
    try {
      await driver.withTransaction(async (tx) => {
        await tx.run(`INSERT INTO app_meta VALUES ('l1', 'v', 1)`);
        await tx.withSavepoint(async (tx2) => {
          await tx2.run(`INSERT INTO app_meta VALUES ('l2', 'v', 1)`);
          await tx2
            .withSavepoint(async (tx3) => {
              await tx3.run(`INSERT INTO app_meta VALUES ('l3', 'v', 1)`);
              throw new Error('l3 fails');
            })
            .catch(() => undefined);
          await tx2.run(`INSERT INTO app_meta VALUES ('l2b', 'v', 1)`);
        });
        await tx.run(`INSERT INTO app_meta VALUES ('l1b', 'v', 1)`);
      });
      const keys = await driver.getAll<{ key: string }>('SELECT key FROM app_meta ORDER BY key');
      expect(keys.map((row) => row.key)).toEqual(['l1', 'l1b', 'l2', 'l2b']);
    } finally {
      await driver.close();
    }
  });

  it('过期 tx 调用 withSavepoint 必须被拒绝（不允许跨事务续写）', async () => {
    const driver = await prepareDriver();
    try {
      let stale: Parameters<Parameters<SqliteDriver['withTransaction']>[0]>[0] | null = null;
      await driver.withTransaction(async (tx) => {
        stale = tx;
      });
      const staleTx = stale as unknown as Parameters<
        Parameters<SqliteDriver['withTransaction']>[0]
      >[0];
      await expect(
        staleTx.withSavepoint(async () => {
          await Promise.resolve();
        }),
      ).rejects.toThrow(/已超出当前事务作用域/);
      expect(await countRows(driver, 'app_meta')).toBe(0);
    } finally {
      await driver.close();
    }
  });
});

describe('generateUuidV4', () => {
  it('输出 36 字符小写 v4 UUID 且不重复', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const id = generateUuidV4();
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });
});
