/**
 * 可选证据定位与空值落库（VAN-239）。
 *
 * 真实书包里存在「无 evidenceLocator」的老格式题：
 * - 题目 / 知识卡 / 灵感没有 locator 时必须落 NULL，而不是 'undefined'；
 * - 题目 alignment_status 必须是 'unaligned'（不能冒称 direct）；
 * - 主观题没有 rubric、判断题没有选项等可选字段必须是 NULL。
 */
import { describe, expect, it } from 'vitest';

import { runLocalMigrations } from '../migrations';
import { upsertBookPack } from '../book-pack-store';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

/** 无 locator / 无可选字段的最小书包。 */
function buildMinimalPack(packId: string): unknown {
  return {
    schemaVersion: '1.0',
    packId,
    packVersion: 1,
    book: { title: '最小书包', author: '佚名', kind: 'literary' },
    chapters: [
      {
        id: 'ch-1',
        index: 0,
        title: '第一章',
        paragraphs: ['正文一。', '正文二。'],
      },
    ],
    knowledgeCards: [
      {
        id: 'card-no-locator',
        title: '无定位卡片',
        frontTrigger: '触发',
        backInsight: '洞见',
      },
    ],
    questions: [
      {
        id: 'q-no-locator',
        type: 'true_false',
        prompt: '没有证据定位的判断题。',
        correctAnswer: true,
        referenceAnswer: '正确。',
        explanation: '解析。',
        evidenceQuote: '正文一。',
      },
      {
        id: 'q-no-rubric',
        type: 'subjective',
        prompt: '没有评分细则的主观题。',
        referenceAnswer: '参考答案。',
        explanation: '解析。',
        evidenceQuote: '正文二。',
      },
    ],
    inspirations: [
      {
        id: 'insp-no-locator',
        quote: '正文一。',
      },
    ],
    roleplayScenarios: [
      {
        id: 'rp-no-card',
        title: '无关联卡',
        context: '背景',
        opponentOpening: '开场',
        goal: '目标',
      },
    ],
  };
}

describe('无 evidenceLocator / 无可选字段时的落库形态', () => {
  it('NULL 而不是字符串，alignment_status = unaligned', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      const result = await upsertBookPack(driver, buildMinimalPack('pack-minimal'));
      expect(result.action).toBe('inserted');

      const questions = await driver.getAll<{
        id: string;
        chapter_index: number | null;
        evidence_chapter_index: number | null;
        evidence_paragraph_index: number | null;
        aligned_chapter_index: number | null;
        aligned_paragraph_index: number | null;
        alignment_status: string;
        options_json: string | null;
        rubric_json: string | null;
        correct_boolean: number | null;
      }>(
        `SELECT id, chapter_index, evidence_chapter_index, evidence_paragraph_index,
                aligned_chapter_index, aligned_paragraph_index, alignment_status,
                options_json, rubric_json, correct_boolean
           FROM questions ORDER BY sort_order`,
      );
      expect(questions).toHaveLength(2);
      for (const question of questions) {
        expect(question.chapter_index).toBeNull();
        expect(question.evidence_chapter_index).toBeNull();
        expect(question.evidence_paragraph_index).toBeNull();
        expect(question.aligned_chapter_index).toBeNull();
        expect(question.aligned_paragraph_index).toBeNull();
        expect(question.alignment_status).toBe('unaligned');
      }
      expect(questions[0]).toMatchObject({
        id: 'q-no-locator',
        options_json: null,
        rubric_json: null,
        correct_boolean: 1,
      });
      expect(questions[1]).toMatchObject({
        id: 'q-no-rubric',
        correct_boolean: null,
        rubric_json: null,
      });

      const card = await driver.getFirst<{
        chapter_index: number | null;
        evidence_quote: string | null;
        evidence_chapter_index: number | null;
        common_pitfall: string | null;
        action_step: string | null;
        related_question_ids_json: string;
      }>(
        `SELECT chapter_index, evidence_quote, evidence_chapter_index, common_pitfall,
                action_step, related_question_ids_json
           FROM knowledge_cards WHERE id = 'card-no-locator'`,
      );
      expect(card).toEqual({
        chapter_index: null,
        evidence_quote: null,
        evidence_chapter_index: null,
        common_pitfall: null,
        action_step: null,
        related_question_ids_json: '[]',
      });

      const inspiration = await driver.getFirst<{
        note: string | null;
        chapter_index: number | null;
        evidence_chapter_index: number | null;
      }>('SELECT note, chapter_index, evidence_chapter_index FROM inspirations');
      expect(inspiration).toEqual({
        note: null,
        chapter_index: null,
        evidence_chapter_index: null,
      });

      const scenario = await driver.getFirst<{
        rubric_json: string | null;
        related_card_id: string | null;
      }>('SELECT rubric_json, related_card_id FROM roleplay_scenarios');
      expect(scenario).toEqual({ rubric_json: null, related_card_id: null });

      const book = await driver.getFirst<{
        subtitle: string | null;
        summary: string | null;
        cover_hue: string | null;
        cover_motif: string | null;
      }>('SELECT subtitle, summary, cover_hue, cover_motif FROM books');
      expect(book).toEqual({
        subtitle: null,
        summary: null,
        cover_hue: null,
        cover_motif: null,
      });
    } finally {
      await driver.close();
    }
  });

  it('无 locator 的书包再次同版本导入：仍幂等跳过', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(driver, buildMinimalPack('pack-minimal'));
      const second = await upsertBookPack(driver, buildMinimalPack('pack-minimal'));
      expect(second.action).toBe('unchanged');
      const books = await driver.getFirst<{ n: number }>('SELECT COUNT(*) AS n FROM books');
      expect(books?.n).toBe(1);
    } finally {
      await driver.close();
    }
  });
});
