/**
 * 「现在练一遍」练习模式（drill）无副作用验收测试（真 SQLite 集成，不 mock）。
 *
 * 背景：可用性测试 阻断-2 —— 错题复习页「看得到、点不动」，没有「现在练一遍」入口。
 * 修复时必须同时保证：**练习就是练习** —— 不改原来的复习日期 / 阶段、不写复习排期、
 * 不加积分、不产生云端 `quiz_attempt` 同步事件。
 *
 * 覆盖：
 * - D1 普通模式提交同一题**仍然**写 `quiz_attempts` + 入队 `quiz_attempt`（防修坏）；
 * - D2 drill 模式开一轮 + 提交（客观 / 判断 / 主观三种题型）：
 *   `quiz_attempts` / `sync_outbox` / `review_controls` 行数完全不变，
 *   复习队列的 `nextReviewDate` / `stage` / `status` / `wrongCount` 完全不变，
 *   但会话快照里确实记下了这一答案（练习对用户是可见的）；
 * - D3 drill 模式答错后 `newMistakeCount` 恒为 0，且绝不凭空造出一条错题复习项；
 * - D4 drill 组卷只练点名的题（不补新题 / 不补到期错题），来源全部为 `drill`；
 * - D5 drill 会话不会被 `restorePracticeSession` 当成可恢复的普通会话；
 * - D6 drill 模式绝不读写持久草稿表（`app_meta.practice_question_drafts`）。
 */
import { describe, expect, it } from 'vitest';

import { DEMO_BOOK_PACKS } from '../demo-packs';
import { runLocalMigrations } from '../migrations';
import { upsertBookPack } from '../book-pack-store';
import { APP_META_KEYS, readAppMeta } from '../app-meta';
import {
  advancePracticeSessionCursor,
  listReviewQueue,
  loadOrStartPracticeSession,
  loadPracticeSessionSnapshot,
  restorePracticeSession,
  savePracticeDraft,
  submitObjectiveAttempt,
  submitSubjectiveAttempt,
  summarizePracticeSession,
} from '../practice-store';
import type { SqliteDriver } from '../driver';
import {
  practiceAnswerKey,
  type PracticeQuestionItem,
  type PracticeReviewQueue,
  type PracticeSession,
} from '../../practice/types';
import {
  currentPid,
  loadNodeFs,
  loadNodeOs,
  openNodeSqliteTestDriver,
} from './node-sqlite-driver';

/** 本文件固定使用的书与题（示范书包 `demo-active-reading`）。 */
const BOOK_ID = 'demo-active-reading';
const SINGLE_Q = 'q-active-01';
const TRUE_FALSE_Q = 'q-active-05';
const SUBJECTIVE_Q = 'q-active-08';
const LOCAL_DATE = '2026-12-13';

/** 打开迁移完毕的内存库并导入 3 本示范书（固定时钟 1000ms）。 */
async function openDemoDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  for (const pack of DEMO_BOOK_PACKS) {
    await upsertBookPack(driver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
  }
  return driver;
}

async function countRows(driver: SqliteDriver, table: string): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return row?.n ?? 0;
}

/** 三张「会被练习污染」的表 + 队列状态，一起做成可深比较的快照。 */
interface SideEffectSnapshot {
  readonly quizAttempts: number;
  readonly syncOutbox: number;
  readonly reviewControls: number;
  readonly queue: readonly {
    readonly bookId: string;
    readonly questionId: string;
    readonly stage: number;
    readonly status: string;
    readonly nextReviewDate: string | null;
    readonly wrongCount: number;
    readonly isDue: boolean;
  }[];
  readonly outboxEventTypes: readonly string[];
}

async function captureSideEffects(driver: SqliteDriver): Promise<SideEffectSnapshot> {
  const queue: PracticeReviewQueue = await listReviewQueue(driver, {
    asOfLocalDate: LOCAL_DATE,
    includeMastered: true,
  });
  const outbox = await driver.getAll<{ event_type: string }>(
    'SELECT event_type FROM sync_outbox ORDER BY local_seq',
  );
  return {
    quizAttempts: await countRows(driver, 'quiz_attempts'),
    syncOutbox: await countRows(driver, 'sync_outbox'),
    reviewControls: await countRows(driver, 'review_controls'),
    queue: queue.items.map((item) => ({
      bookId: item.bookId,
      questionId: item.questionId,
      stage: item.stage,
      status: item.status,
      nextReviewDate: item.nextReviewDate,
      wrongCount: item.wrongCount,
      isDue: item.isDue,
    })),
    outboxEventTypes: outbox.map((row) => row.event_type),
  };
}

/** 在 items 里按作用域键找题视图；找不到直接失败。 */
function itemOf(
  session: PracticeSession,
  bookId: string,
  questionId: string,
): PracticeQuestionItem {
  const found = session.questions.find(
    (item) => item.bookId === bookId && item.questionId === questionId,
  );
  expect(found, `题目 ${bookId}/${questionId} 不在本轮 items 里`).toBeDefined();
  return found as PracticeQuestionItem;
}

/** 单选题的「必错」下标。 */
function wrongIndexOf(question: PracticeQuestionItem): number {
  const correct = question.correctOptionIndex ?? 0;
  return correct === 0 ? 1 : 0;
}

/** 读回库里当前的活跃快照（提交入口返回的快照就是落库后的那一份，这里按库内真值复核）。 */
async function loadPersistedSnapshot(
  driver: SqliteDriver,
): Promise<PracticeSession['snapshot']> {
  const snapshot = await loadPracticeSessionSnapshot(driver);
  expect(snapshot).not.toBeNull();
  return snapshot as PracticeSession['snapshot'];
}

/** 用普通模式开一轮并把指定题答错，建立一条真实的错题复习记录。 */
async function seedRealMistake(
  driver: SqliteDriver,
  questionId: string,
): Promise<PracticeSession> {
  const session = (await loadOrStartPracticeSession(driver, {
    scopeBookId: BOOK_ID,
    localDate: LOCAL_DATE,
    forceNew: true,
    seedQuestions: [{ bookId: BOOK_ID, questionId }],
    limit: 1,
    nowMs: 1000,
  })) as PracticeSession;
  expect(session).not.toBeNull();
  const question = itemOf(session, BOOK_ID, questionId);
  if (question.type === 'subjective') {
    await submitSubjectiveAttempt(driver, {
      sessionId: session.snapshot.sessionId,
      bookId: BOOK_ID,
      questionId,
      userAnswerText: '随便写一句肯定不对的话',
      localDate: LOCAL_DATE,
      nowMs: 1500,
      grade: { mode: 'self', selfRatedMastered: false },
    });
    return session;
  }
  await submitObjectiveAttempt(driver, {
    sessionId: session.snapshot.sessionId,
    bookId: BOOK_ID,
    questionId,
    ...(question.type === 'true_false'
      ? { selectedBoolean: question.correctOptionIndex !== 0 }
      : { selectedOptionIndex: wrongIndexOf(question) }),
    localDate: LOCAL_DATE,
    nowMs: 1500,
  });
  return session;
}

/** 开一轮 drill 会话（只练点名的那一道题）。 */
async function startDrill(
  driver: SqliteDriver,
  questionIds: readonly string[],
): Promise<PracticeSession> {
  const session = (await loadOrStartPracticeSession(driver, {
    scopeBookId: null,
    localDate: LOCAL_DATE,
    forceNew: true,
    drill: true,
    seedQuestions: questionIds.map((questionId) => ({ bookId: BOOK_ID, questionId })),
    nowMs: 2000,
  })) as PracticeSession;
  expect(session).not.toBeNull();
  return session;
}

describe('D. 「现在练一遍」练习模式必须零副作用', () => {
  it('D1 普通模式提交同一题仍然写 quiz_attempts 并产生 quiz_attempt 同步事件', async () => {
    const driver = await openDemoDriver();
    try {
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK_ID,
        localDate: LOCAL_DATE,
        forceNew: true,
        seedQuestions: [{ bookId: BOOK_ID, questionId: SINGLE_Q }],
        limit: 1,
        nowMs: 1000,
      })) as PracticeSession;
      const question = itemOf(session, BOOK_ID, SINGLE_Q);
      expect(question.source).not.toBe('drill');

      const result = await submitObjectiveAttempt(driver, {
        sessionId: session.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SINGLE_Q,
        selectedOptionIndex: wrongIndexOf(question),
        localDate: LOCAL_DATE,
        nowMs: 1500,
      });

      expect(result.alreadyAnswered).toBe(false);
      expect(result.answer.isCorrect).toBe(false);
      // 普通练习：这次是首答即错 → 必须是新错题。
      expect(result.answer.isNewMistake).toBe(true);
      expect(await countRows(driver, 'quiz_attempts')).toBe(1);
      expect(await countRows(driver, 'sync_outbox')).toBe(1);

      const outbox = await driver.getAll<{ event_type: string; payload_json: string }>(
        'SELECT event_type, payload_json FROM sync_outbox ORDER BY local_seq',
      );
      expect(outbox[0]?.event_type).toBe('quiz_attempt');
      expect(outbox[0]?.payload_json).toContain(SINGLE_Q);

      // 普通答错确实进错题复习：第 1 阶间隔 2 天 → 2026-12-15。
      const queue = await listReviewQueue(driver, { asOfLocalDate: LOCAL_DATE });
      const item = queue.items.find((entry) => entry.questionId === SINGLE_Q);
      expect(item?.stage).toBe(0);
      expect(item?.status).toBe('active');
      expect(item?.nextReviewDate).toBe('2026-12-15');
    } finally {
      await driver.close();
    }
  });

  it('D2 drill 提交客观 / 判断 / 主观题：三张表与复习队列完全不变，快照记下答案', async () => {
    const driver = await openDemoDriver();
    try {
      // 先用普通模式把三道题各答错一次，建立真实错题记录（stage 0 / +2 天）。
      for (const questionId of [SINGLE_Q, TRUE_FALSE_Q, SUBJECTIVE_Q]) {
        await seedRealMistake(driver, questionId);
      }
      const normalBefore = await loadPersistedSnapshot(driver);
      const normalRawBefore = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
      const before = await captureSideEffects(driver);
      expect(before.quizAttempts).toBe(3);
      expect(before.syncOutbox).toBe(3);
      expect(before.reviewControls).toBe(0);
      expect(before.queue).toHaveLength(3);
      expect(before.queue.every((item) => item.stage === 0 && item.status === 'active')).toBe(true);

      // 练习模式：一次练这三道题。
      const drill = await startDrill(driver, [SINGLE_Q, TRUE_FALSE_Q, SUBJECTIVE_Q]);
      expect(drill.resumed).toBe(false);
      expect(drill.snapshot.items).toHaveLength(3);
      // D4：只练点名的题，来源全部为 drill。
      expect(drill.questions.map((item) => item.questionId).sort()).toEqual(
        [SINGLE_Q, SUBJECTIVE_Q, TRUE_FALSE_Q].sort(),
      );
      for (const item of drill.snapshot.items) {
        const key = practiceAnswerKey(item.bookId, item.questionId);
        expect(drill.snapshot.sources[key]).toBe('drill');
      }
      for (const question of drill.questions) {
        expect(question.source).toBe('drill');
      }

      const single = itemOf(drill, BOOK_ID, SINGLE_Q);
      const trueFalse = itemOf(drill, BOOK_ID, TRUE_FALSE_Q);
      expect(itemOf(drill, BOOK_ID, SUBJECTIVE_Q).type).toBe('subjective');

      const objectiveResult = await submitObjectiveAttempt(driver, {
        sessionId: drill.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SINGLE_Q,
        selectedOptionIndex: wrongIndexOf(single),
        localDate: LOCAL_DATE,
        nowMs: 3000,
      });
      const trueFalseResult = await submitObjectiveAttempt(driver, {
        sessionId: drill.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: TRUE_FALSE_Q,
        selectedBoolean: trueFalse.correctOptionIndex !== 0,
        localDate: LOCAL_DATE,
        nowMs: 3100,
      });
      const subjectiveResult = await submitSubjectiveAttempt(driver, {
        sessionId: drill.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SUBJECTIVE_Q,
        userAnswerText: '练习模式下随手写的一句理解',
        localDate: LOCAL_DATE,
        nowMs: 3200,
        grade: { mode: 'self', selfRatedMastered: false },
      });

      // 判分照常（用户要看到对错），但绝不产生新错题。
      expect(objectiveResult.alreadyAnswered).toBe(false);
      expect(objectiveResult.answer.isCorrect).toBe(false);
      expect(objectiveResult.answer.isNewMistake).toBe(false);
      expect(trueFalseResult.answer.isNewMistake).toBe(false);
      expect(subjectiveResult.answer.isNewMistake).toBe(false);
      expect(subjectiveResult.answer.userAnswerText).toBe('练习模式下随手写的一句理解');

      // 硬性断言：零副作用。
      const after = await captureSideEffects(driver);
      expect(after.quizAttempts).toBe(before.quizAttempts);
      expect(after.syncOutbox).toBe(before.syncOutbox);
      expect(after.reviewControls).toBe(before.reviewControls);
      expect(after.outboxEventTypes).toEqual(before.outboxEventTypes);
      expect(after.queue).toEqual(before.queue);

      // 但本轮练习会话中确实记下了这三道题的作答（练习对用户可见）。
      // UX-02：drill 只驻内存，磁盘上的普通练习快照完全没被改写。
      const persisted = subjectiveResult.snapshot;
      expect(await loadPracticeSessionSnapshot(driver)).toEqual(normalBefore);
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBe(normalRawBefore);
      for (const questionId of [SINGLE_Q, TRUE_FALSE_Q, SUBJECTIVE_Q]) {
        const key = practiceAnswerKey(BOOK_ID, questionId);
        const answer = persisted.answers[key];
        expect(answer, `快照缺少 ${questionId} 的作答`).toBeDefined();
        expect(answer?.isCorrect).toBe(false);
        expect(answer?.isNewMistake).toBe(false);
        // 快照里的 clientEventId 不对应任何 outbox 行（练习不入队）。
        const matched = await driver.getFirst<{ n: number }>(
          'SELECT COUNT(*) AS n FROM sync_outbox WHERE client_event_id = ?',
          [answer?.clientEventId ?? ''],
        );
        expect(matched?.n ?? 0).toBe(0);
      }
    } finally {
      await driver.close();
    }
  });

  it('D3 drill 答错后 newMistakeCount 为 0，且绝不凭空造出错题复习项', async () => {
    const driver = await openDemoDriver();
    try {
      // 这道题此前从未答错过：普通模式下答错会进错题本，练习模式下绝不能。
      const drill = await startDrill(driver, [SINGLE_Q]);
      const question = itemOf(drill, BOOK_ID, SINGLE_Q);
      const drillResult = await submitObjectiveAttempt(driver, {
        sessionId: drill.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SINGLE_Q,
        selectedOptionIndex: wrongIndexOf(question),
        localDate: LOCAL_DATE,
        nowMs: 3000,
      });

      const summary = summarizePracticeSession({
        ...drill,
        snapshot: drillResult.snapshot,
      });
      expect(summary.answeredCount).toBe(1);
      expect(summary.wrongCount).toBe(1);
      expect(summary.newMistakeCount).toBe(0);
      expect(summary.dueCount).toBe(0);
      // drill 只驻内存：磁盘上没有普通快照，也绝不能被 drill 创建出来。
      expect(await loadPracticeSessionSnapshot(driver)).toBeNull();

      const queue = await listReviewQueue(driver, {
        asOfLocalDate: LOCAL_DATE,
        includeMastered: true,
      });
      expect(queue.items).toHaveLength(0);
      expect(queue.summary.dueCount).toBe(0);
      expect(queue.summary.scheduledCount).toBe(0);
      expect(await countRows(driver, 'quiz_attempts')).toBe(0);
      expect(await countRows(driver, 'sync_outbox')).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('D4 drill 组卷只练点名的题：不补新题、不补到期错题、不受 limit 截断', async () => {
    const driver = await openDemoDriver();
    try {
      const drill = await startDrill(driver, [SINGLE_Q]);
      expect(drill.snapshot.items).toEqual([
        { bookId: BOOK_ID, questionId: SINGLE_Q },
      ]);
      // 点名一道不存在的题 → 交集为空 → null（绝不静默换成别的题）。
      const missing = await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: LOCAL_DATE,
        forceNew: true,
        drill: true,
        seedQuestions: [{ bookId: BOOK_ID, questionId: 'q-does-not-exist' }],
        nowMs: 2000,
      });
      expect(missing).toBeNull();

      // 重复点名同一题只算一次。
      const duplicated = await startDrill(driver, [SINGLE_Q, SINGLE_Q]);
      expect(duplicated.snapshot.items).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });

  it('D5 drill 会话不会被当成可恢复的普通会话', async () => {
    const driver = await openDemoDriver();
    try {
      const drill = await startDrill(driver, [SINGLE_Q]);
      expect(drill.snapshot.completed).toBe(false);
      expect(await restorePracticeSession(driver)).toBeNull();

      // 普通模式也不会把上一轮练习会话当成自己的进度恢复。
      const normal = await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK_ID,
        localDate: LOCAL_DATE,
        nowMs: 2500,
      });
      expect(normal?.resumed).toBe(false);
      expect(normal?.snapshot.sessionId).not.toBe(drill.snapshot.sessionId);
    } finally {
      await driver.close();
    }
  });

  it('D6 drill 模式绝不读写持久草稿表', async () => {
    const driver = await openDemoDriver();
    try {
      // 先在普通会话里留一条真实草稿。
      const normal = (await loadOrStartPracticeSession(driver, {
        scopeBookId: BOOK_ID,
        localDate: LOCAL_DATE,
        forceNew: true,
        seedQuestions: [{ bookId: BOOK_ID, questionId: SUBJECTIVE_Q }],
        limit: 1,
        nowMs: 1000,
      })) as PracticeSession;
      await savePracticeDraft(driver, {
        sessionId: normal.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SUBJECTIVE_Q,
        text: '真实练习里写的草稿',
        nowMs: 1200,
      });
      const rawBefore = await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts);
      expect(rawBefore).toContain('真实练习里写的草稿');
      const activeRawBefore = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);

      // 练习模式：开轮不带入草稿，写草稿不落持久表，提交也不清持久表。
      const drill = await startDrill(driver, [SUBJECTIVE_Q]);
      const drillKey = practiceAnswerKey(BOOK_ID, SUBJECTIVE_Q);
      expect(drill.snapshot.draftTexts?.[drillKey]).toBeUndefined();

      await savePracticeDraft(driver, {
        sessionId: drill.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SUBJECTIVE_Q,
        text: '练习模式里随手写的草稿',
        nowMs: 2100,
      });
      expect(await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts)).toBe(rawBefore);

      await submitSubjectiveAttempt(driver, {
        sessionId: drill.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SUBJECTIVE_Q,
        userAnswerText: '练习模式里随手写的作答',
        localDate: LOCAL_DATE,
        nowMs: 2200,
        grade: { mode: 'self', selfRatedMastered: false },
      });
      // 提交后持久表仍原封不动：真实草稿没有被练习清掉。
      expect(await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts)).toBe(rawBefore);
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBe(activeRawBefore);
    } finally {
      await driver.close();
    }
  });

  it('D7 drill 进入 / 作答 / 退出绝不覆盖普通快照，冷启动恢复到普通练习第 3 题', async () => {
    const os = loadNodeOs();
    const fs = loadNodeFs();
    const path = `${os.tmpdir()}/glint-practice-drill-${currentPid()}-${Date.now()}.db`;
    let killedDriver: SqliteDriver | null = null;
    try {
      killedDriver = await openNodeSqliteTestDriver(path);
      await runLocalMigrations(killedDriver);
      for (const pack of DEMO_BOOK_PACKS) {
        await upsertBookPack(killedDriver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
      }

      // 普通练习做到第 2 题后停在 / 恢复到第 3 题（currentIndex = 2）。
      const normal = (await loadOrStartPracticeSession(killedDriver, {
        scopeBookId: null,
        localDate: LOCAL_DATE,
        nowMs: 2000,
      })) as PracticeSession;
      expect(normal).not.toBeNull();
      for (const question of normal.questions.slice(0, 2)) {
        if (question.type === 'subjective') {
          await submitSubjectiveAttempt(killedDriver, {
            sessionId: normal.snapshot.sessionId,
            bookId: question.bookId,
            questionId: question.questionId,
            userAnswerText: '普通练习的真实作答',
            localDate: LOCAL_DATE,
            nowMs: 2500,
            grade: { mode: 'self', selfRatedMastered: true },
          });
        } else {
          await submitObjectiveAttempt(killedDriver, {
            sessionId: normal.snapshot.sessionId,
            bookId: question.bookId,
            questionId: question.questionId,
            ...(question.type === 'true_false'
              ? { selectedBoolean: question.correctOptionIndex === 0 }
              : { selectedOptionIndex: question.correctOptionIndex ?? 0 }),
            localDate: LOCAL_DATE,
            nowMs: 2600,
          });
        }
      }
      await advancePracticeSessionCursor(killedDriver, {
        sessionId: normal.snapshot.sessionId,
        nextIndex: 2,
        nowMs: 2700,
      });

      const diskBefore = await loadPracticeSessionSnapshot(killedDriver);
      const rawBefore = await readAppMeta(killedDriver, APP_META_KEYS.practiceActiveSession);
      const outboxBefore = await countRows(killedDriver, 'sync_outbox');
      expect(diskBefore?.currentIndex).toBe(2);
      expect(Object.keys(diskBefore?.answers ?? {})).toHaveLength(2);

      // 进入 drill：启动、作答、推进并标记完成都应只改内存。
      const drill = await startDrill(killedDriver, [SINGLE_Q]);
      expect(drill.snapshot.sessionId).not.toBe(normal.snapshot.sessionId);
      const drillQuestion = itemOf(drill, BOOK_ID, SINGLE_Q);
      const drillResult = await submitObjectiveAttempt(killedDriver, {
        sessionId: drill.snapshot.sessionId,
        bookId: BOOK_ID,
        questionId: SINGLE_Q,
        selectedOptionIndex: wrongIndexOf(drillQuestion),
        localDate: LOCAL_DATE,
        nowMs: 3000,
      });
      expect(drillResult.answer.isNewMistake).toBe(false);
      await advancePracticeSessionCursor(killedDriver, {
        sessionId: drill.snapshot.sessionId,
        nextIndex: 0,
        completed: true,
        nowMs: 3100,
      });

      // 进入、作答、完成 / 退出之后，磁盘普通快照逐字节不变。
      expect(await readAppMeta(killedDriver, APP_META_KEYS.practiceActiveSession)).toBe(rawBefore);
      expect(await loadPracticeSessionSnapshot(killedDriver)).toEqual(diskBefore);
      expect(await countRows(killedDriver, 'sync_outbox')).toBe(outboxBefore);

      // 同一进程内从 drill 返回普通练习：被动恢复仍是原来的第 3 题。
      const restoredBeforeRestart = await restorePracticeSession(killedDriver);
      expect(restoredBeforeRestart?.snapshot.sessionId).toBe(normal.snapshot.sessionId);
      expect(restoredBeforeRestart?.snapshot.currentIndex).toBe(2);
      expect(restoredBeforeRestart?.snapshot.completed).toBe(false);

      // 模拟杀掉 App 后冷启动：关闭连接、重开同一 WAL 文件库。
      await killedDriver.close();
      killedDriver = null;
      const revived = await openNodeSqliteTestDriver(path);
      try {
        await runLocalMigrations(revived);
        expect(await readAppMeta(revived, APP_META_KEYS.practiceActiveSession)).toBe(rawBefore);
        const restored = await restorePracticeSession(revived);
        expect(restored?.snapshot.sessionId).toBe(normal.snapshot.sessionId);
        expect(restored?.snapshot.currentIndex).toBe(2);
        expect(restored?.snapshot.completed).toBe(false);
        expect(Object.keys(restored?.snapshot.answers ?? {})).toHaveLength(2);
        // drill 驻内存，新 driver 上不存在，迟到的 drill 会话不能被提交。
        await expect(
          submitObjectiveAttempt(revived, {
            sessionId: drill.snapshot.sessionId,
            bookId: BOOK_ID,
            questionId: SINGLE_Q,
            selectedOptionIndex: 0,
            localDate: LOCAL_DATE,
            nowMs: 4000,
          }),
        ).rejects.toThrow();
      } finally {
        await revived.close();
      }
    } finally {
      if (killedDriver !== null) {
        await killedDriver.close();
      }
      fs.rmSync(path, { force: true });
      fs.rmSync(`${path}-wal`, { force: true });
      fs.rmSync(`${path}-shm`, { force: true });
    }
  });
});
