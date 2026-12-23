/**
 * UX-11：全部题目已练过之后，「再来一组」必须按最久未练优先轮换覆盖全部题池。
 *
 * 测试用真 SQLite 集成：12 道题的题库先完整练过一遍，再连续开三组 5 题，
 * 断言每组都挑当前最久未练的 5 题，三组并集覆盖全部 12 题（不会死循环最近 5 题）。
 */
import { describe, expect, it } from 'vitest';

import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import { listReviewQueue, loadOrStartPracticeSession, submitObjectiveAttempt } from '../practice-store';
import type { PracticeSession } from '../../practice/types';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

const BOOK_ID = 'rotation-book';
const LOCAL_DATE = '2026-12-13';
const QUESTION_COUNT = 12;
const ALL_IDS = Array.from(
  { length: QUESTION_COUNT },
  (_unused, index) => `rot-q-${String(index + 1).padStart(2, '0')}`,
);

/** 插入一本有 12 道单选题的自造书。 */
async function openRotationDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  try {
    await runLocalMigrations(driver);
    await driver.run(
      `INSERT INTO books (
         id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
         cover_hue, cover_motif, chapter_count, question_count, card_count,
         archived, imported_at_ms, updated_at_ms
       ) VALUES (?, NULL, NULL, 'demo_pack', 'methodology', ?, '自造作者', NULL, '自造简介',
                 NULL, NULL, 0, ?, 0, 0, 2000, 2000)`,
      [BOOK_ID, '轮换题库', QUESTION_COUNT],
    );
    const quote = '自造书共享证据段：这一段真实存在，供引文逐字引用。';
    for (let index = 0; index < QUESTION_COUNT; index += 1) {
      const id = ALL_IDS[index] as string;
      await driver.run(
        `INSERT INTO questions (
           book_id, id, sort_order, type, prompt, options_json, correct_option_index,
           correct_boolean, rubric_json, reference_answer, explanation, evidence_quote,
           chapter_index, evidence_chapter_index, evidence_paragraph_index,
           aligned_chapter_index, aligned_paragraph_index, alignment_status,
           content_hash, stale, archived
         ) VALUES (?, ?, ?, 'single_choice', ?, ?, 0, NULL, NULL, '',
                   '自造解析：本题解析非空。', ?, 0, 0, 0, 0, 0, 'direct', ?, 0, 0)`,
        [
          BOOK_ID,
          id,
          index,
          `轮换题干 ${id}`,
          JSON.stringify(['正确项', '干扰项']),
          quote,
          'a'.repeat(64),
        ],
      );
    }
    return driver;
  } catch (error) {
    await driver.close();
    throw error;
  }
}

/** 开一组 5 题并全部答对，返回本轮题序并把每题的最后练习顺序记进 map。 */
async function practiceRound(
  driver: SqliteDriver,
  lastPracticedOrder: Map<string, number>,
  nextTick: () => number,
  nowMs: number,
): Promise<readonly string[]> {
  const session = await loadOrStartPracticeSession(driver, {
    scopeBookId: BOOK_ID,
    localDate: LOCAL_DATE,
    forceNew: true,
    limit: 5,
    nowMs,
  });
  expect(session).not.toBeNull();
  const current = session as PracticeSession;
  for (const question of current.questions) {
    await submitObjectiveAttempt(driver, {
      sessionId: current.snapshot.sessionId,
      bookId: question.bookId,
      questionId: question.questionId,
      selectedOptionIndex: question.correctOptionIndex ?? 0,
      localDate: LOCAL_DATE,
      nowMs: nowMs + 1,
    });
    lastPracticedOrder.set(question.questionId, nextTick());
  }
  return current.snapshot.items.map((item) => item.questionId);
}

describe('UX-11 已练题温习轮换', () => {
  it('最久未练优先，连续「再来一组」三组覆盖全部 12 题', async () => {
    const driver = await openRotationDriver();
    try {
      const lastPracticedOrder = new Map<string, number>();
      let tick = 0;
      const nextTick = (): number => {
        tick += 1;
        return tick;
      };

      // 先把 12 题全部练过（每轮 5 题：5 + 5 + 2 新题 + 3 道最久未练的温习）。
      const seeded: string[] = [];
      for (let round = 0; round < 3; round += 1) {
        const ids = await practiceRound(
          driver,
          lastPracticedOrder,
          nextTick,
          1000 + round * 100,
        );
        seeded.push(...ids);
      }
      expect(new Set(seeded)).toEqual(new Set(ALL_IDS));
      expect(lastPracticedOrder.size).toBe(QUESTION_COUNT);

      // 之后每一组都必须严格取当前最久未练的 5 题。
      const rotated: string[] = [];
      const rounds: (readonly string[])[] = [];
      for (let round = 0; round < 3; round += 1) {
        const expected = [...lastPracticedOrder.entries()]
          .sort((a, b) => a[1] - b[1])
          .slice(0, 5)
          .map(([questionId]) => questionId);
        const ids = await practiceRound(
          driver,
          lastPracticedOrder,
          nextTick,
          3000 + round * 100,
        );
        expect(ids).toEqual(expected);
        rounds.push(ids);
        rotated.push(...ids);
      }

      // 三组轮换覆盖全部 12 题，且不是重复同一批最近 5 题。
      expect(new Set(rotated)).toEqual(new Set(ALL_IDS));
      expect(new Set(rotated).size).toBe(QUESTION_COUNT);
      expect(rounds[0]).not.toEqual(rounds[1]);
      expect(rounds[1]).not.toEqual(rounds[2]);
    } finally {
      await driver.close();
    }
  });

  it('全部 12 题达到 mastered 后，温习按最久未练先后轮换', async () => {
    const driver = await openRotationDriver();
    try {
      // 直接写入每条题「首答错 → 连续答对四次」的真实重放历史，全部到达 mastered。
      const dates = ['2026-11-01', '2026-11-03', '2026-11-07', '2026-11-14', '2026-11-28'];
      const lastPracticedOrder = new Map<string, number>();
      let seq = 0;
      for (const questionId of ALL_IDS) {
        for (let step = 0; step < dates.length; step += 1) {
          seq += 1;
          const date = dates[step] as string;
          await driver.run(
            `INSERT INTO quiz_attempts (
               client_event_id, local_seq, server_seq, book_id, question_id, question_type,
               status, is_correct, selected_option_index, selected_boolean, user_answer_text,
               ai_score, ai_feedback, self_rated_mastered, answered_local_date, scoring_date,
               historical, created_at_ms
             ) VALUES (?, ?, NULL, ?, ?, 'single_choice', 'graded', ?, 0, NULL, NULL,
                       NULL, NULL, 0, ?, NULL, 0, ?)`,
            [
              `seed-${questionId}-${step}`,
              seq,
              BOOK_ID,
              questionId,
              step === 0 ? 0 : 1,
              date,
              1000 + seq,
            ],
          );
          // 让 outbox 序号与 quiz_attempts 对齐，后续真实作答的 local_seq 从 61 继续。
          await driver.run(
            `INSERT INTO sync_outbox (
               local_seq, client_event_id, event_type, schema_version, local_date,
               historical, payload_json, created_at_ms
             ) VALUES (?, ?, 'quiz_attempt', 1, ?, 0, '{}', ?)`,
            [seq, `seed-${questionId}-${step}`, date, 1000 + seq],
          );
        }
        lastPracticedOrder.set(questionId, seq);
      }

      const queue = await listReviewQueue(driver, {
        asOfLocalDate: LOCAL_DATE,
        includeMastered: true,
      });
      expect(queue.items).toHaveLength(QUESTION_COUNT);
      expect(queue.items.every((item) => item.status === 'mastered')).toBe(true);

      let tick = 1000;
      const nextTick = (): number => {
        tick += 1;
        return tick;
      };
      const rotated: string[] = [];
      for (let round = 0; round < 3; round += 1) {
        const expected = [...lastPracticedOrder.entries()]
          .sort((a, b) => a[1] - b[1])
          .slice(0, 5)
          .map(([questionId]) => questionId);
        const ids = await practiceRound(
          driver,
          lastPracticedOrder,
          nextTick,
          4000 + round * 100,
        );
        expect(ids).toEqual(expected);
        rotated.push(...ids);
      }
      expect(new Set(rotated)).toEqual(new Set(ALL_IDS));
    } finally {
      await driver.close();
    }
  });
});
