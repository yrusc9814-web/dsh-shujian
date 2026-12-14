/**
 * M3.5-B 训练场持久化层补充测试（K 组）：
 * - M-08 `restorePracticeSession`：被动恢复保留单书作用域、绝不新建 / 覆盖快照；
 * - M-09 快照 `revision` 单调递增与旧快照向后兼容；
 * - M-10 题包热升级的内容签名校验（`type:content_hash`）；
 * - M-14 主观题判对口径复用 `@glint/core` 的 `isAnswerCorrect`。
 *
 * 全部走真实 `node:sqlite` + 真实迁移，零 mock。
 */
import { describe, expect, it } from 'vitest';

import { DEMO_BOOK_PACKS } from '../demo-packs';
import { upsertBookPack } from '../book-pack-store';
import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import { APP_META_KEYS, readAppMeta } from '../app-meta';
import {
  advancePracticeSessionCursor,
  isPracticeSessionInvalidatedError,
  loadOrStartPracticeSession,
  restorePracticeSession,
  savePracticeDraft,
  submitObjectiveAttempt,
  submitSubjectiveAttempt,
} from '../practice-store';
import { practiceAnswerKey, type PracticeSession } from '../../practice/types';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

/** 打开迁移完毕的内存库并导入 3 本示范书。 */
async function openDemoDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  for (const pack of DEMO_BOOK_PACKS) {
    await upsertBookPack(driver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
  }
  return driver;
}

/** 直插一本只含主观题的自造书（含 1 章 1 段真实正文）。 */
async function insertSubjectiveBook(
  driver: SqliteDriver,
  bookId: string,
  questionIds: readonly string[],
): Promise<void> {
  const paragraph = '自造书证据段：这一段的文字真实存在。';
  await driver.run(
    `INSERT INTO books (
       id, pack_id, pack_version, source_type, kind, title, author, subtitle, summary,
       cover_hue, cover_motif, chapter_count, question_count, card_count,
       archived, imported_at_ms, updated_at_ms
     ) VALUES (?, NULL, NULL, 'demo_pack', 'methodology', 'K 组自造书', '自造作者', NULL, NULL,
               NULL, NULL, 1, ?, 0, 0, 2000, 2000)`,
    [bookId, questionIds.length],
  );
  await driver.run(
    `INSERT INTO chapters (
       book_id, id, chapter_index, title, paragraphs_json, paragraph_count,
       char_count, content_hash, archived
     ) VALUES (?, 'k-ch-0', 0, 'K 组第一章', ?, 1, ?, ?, 0)`,
    [bookId, JSON.stringify([paragraph]), Array.from(paragraph).length, 'b'.repeat(64)],
  );
  let sortOrder = 0;
  for (const questionId of questionIds) {
    await driver.run(
      `INSERT INTO questions (
         book_id, id, sort_order, type, prompt, options_json, correct_option_index,
         correct_boolean, rubric_json, reference_answer, explanation, evidence_quote,
         chapter_index, evidence_chapter_index, evidence_paragraph_index,
         aligned_chapter_index, aligned_paragraph_index, alignment_status,
         content_hash, stale, archived
       ) VALUES (?, ?, ?, 'subjective', ?, NULL, NULL, NULL, NULL, '参考答案',
                 '自造解析：非空。', ?, 0, 0, 0, 0, 0, 'direct', ?, 0, 0)`,
      [
        bookId,
        questionId,
        sortOrder,
        `题干 ${questionId}`,
        paragraph,
        'a'.repeat(64),
      ],
    );
    sortOrder += 1;
  }
}

describe('K. M-08 被动恢复：restorePracticeSession 绝不新建或覆盖快照', () => {
  it('K1 快照有效且未完成时原样恢复，并保留快照自身的单书作用域', async () => {
    const driver = await openDemoDriver();
    try {
      // 单书详情页「直接刷题」：组一轮限定单书的会话。
      const scoped = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-shan-yue-ji',
        localDate: '2026-12-13',
        nowMs: 2000,
      });
      expect(scoped).not.toBeNull();
      const scopedSession = scoped as PracticeSession;
      expect(scopedSession.snapshot.scopeBookId).toBe('demo-shan-yue-ji');
      const rawBefore = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);

      const restored = await restorePracticeSession(driver);
      expect(restored).not.toBeNull();
      const restoredSession = restored as PracticeSession;
      expect(restoredSession.resumed).toBe(true);
      expect(restoredSession.snapshot.sessionId).toBe(scopedSession.snapshot.sessionId);
      // 关键：被动恢复不看调用方默认作用域，快照自己的 scopeBookId 必须原样保住。
      expect(restoredSession.snapshot.scopeBookId).toBe('demo-shan-yue-ji');
      expect(restoredSession.questions.map((item) => item.questionId)).toEqual(
        scopedSession.questions.map((item) => item.questionId),
      );
      // 绝不写库：快照 JSON 与 updated_at 一字未改。
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBe(rawBefore);
    } finally {
      await driver.close();
    }
  });

  it('K2 无快照 / 已完成时返回 null，且不创建任何新会话', async () => {
    const driver = await openDemoDriver();
    try {
      // 无快照。
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBeNull();
      expect(await restorePracticeSession(driver)).toBeNull();
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBeNull();

      // 造一轮并标记完成。
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      await advancePracticeSessionCursor(driver, {
        sessionId: started.snapshot.sessionId,
        nextIndex: started.snapshot.currentIndex,
        completed: true,
        nowMs: 3000,
      });
      const rawAfterComplete = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
      expect(await restorePracticeSession(driver)).toBeNull();
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBe(
        rawAfterComplete,
      );
    } finally {
      await driver.close();
    }
  });

  it('K3 题目行失效（归档）时返回 null，绝不返回半截会话', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      const victim = started.snapshot.items[0];
      if (victim === undefined) {
        throw new Error('会话题序为空');
      }
      await driver.run('UPDATE questions SET archived = 1 WHERE book_id = ? AND id = ?', [
        victim.bookId,
        victim.questionId,
      ]);
      expect(await restorePracticeSession(driver)).toBeNull();
    } finally {
      await driver.close();
    }
  });
});

describe('K. M-09 会话版本号：revision 单调递增且解析向后兼容', () => {
  it('K4 新建快照 revision = 1；游标 / 作答 / 草稿每次推进 +1（幂等不推进）', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      expect(started.snapshot.revision).toBe(1);

      const advanced = await advancePracticeSessionCursor(driver, {
        sessionId: started.snapshot.sessionId,
        nextIndex: 1,
        nowMs: 3000,
      });
      expect(advanced.revision).toBe(2);

      // 同一游标重复推进：无变化不写库，revision 保持不变。
      const same = await advancePracticeSessionCursor(driver, {
        sessionId: started.snapshot.sessionId,
        nextIndex: 1,
        nowMs: 3500,
      });
      expect(same.revision).toBe(2);

      const objective = started.questions.find((item) => item.type !== 'subjective');
      if (objective === undefined) {
        throw new Error('演示卷缺少客观题');
      }
      const submitted = await submitObjectiveAttempt(driver, {
        sessionId: started.snapshot.sessionId,
        bookId: objective.bookId,
        questionId: objective.questionId,
        selectedOptionIndex: objective.type === 'single_choice' ? 0 : undefined,
        selectedBoolean: objective.type === 'true_false' ? true : undefined,
        localDate: '2026-12-13',
        nowMs: 4000,
      });
      expect(submitted.snapshot.revision).toBe(3);
      // 幂等重复提交：原样返回，revision 不动。
      const again = await submitObjectiveAttempt(driver, {
        sessionId: started.snapshot.sessionId,
        bookId: objective.bookId,
        questionId: objective.questionId,
        selectedOptionIndex: objective.type === 'single_choice' ? 0 : undefined,
        selectedBoolean: objective.type === 'true_false' ? true : undefined,
        localDate: '2026-12-13',
        nowMs: 5000,
      });
      expect(again.alreadyAnswered).toBe(true);
      expect(again.snapshot.revision).toBe(3);

      const subjective = started.questions.find((item) => item.type === 'subjective');
      if (subjective !== undefined) {
        const drafted = await savePracticeDraft(driver, {
          sessionId: started.snapshot.sessionId,
          bookId: subjective.bookId,
          questionId: subjective.questionId,
          text: '先写一行草稿',
          nowMs: 6000,
        });
        expect(drafted.revision).toBe(4);
      }
    } finally {
      await driver.close();
    }
  });

  it('K5 旧快照（无 revision / itemSignatures）解析为 undefined，恢复时按当前库内行补齐签名落盘', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
      const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
      delete parsed.revision;
      delete parsed.itemSignatures;
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 2000)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [APP_META_KEYS.practiceActiveSession, JSON.stringify(parsed)],
      );
      // M3.5-C / R-M06：首次恢复补算签名 —— 既不丢未完成进度，又让后续热升级可识别改题。
      const restored = await restorePracticeSession(driver);
      expect(restored).not.toBeNull();
      expect(restored?.snapshot.revision).toBeUndefined();
      expect(restored?.snapshot.sessionId).toBe(started.snapshot.sessionId);
      const signatures = restored?.snapshot.itemSignatures ?? {};
      expect(Object.keys(signatures)).toHaveLength(restored?.snapshot.items.length ?? 0);
      for (const key of restored?.snapshot.items ?? []) {
        const answerKey = practiceAnswerKey(key.bookId, key.questionId);
        const row = await driver.getFirst<{ type: string; content_hash: string }>(
          'SELECT type, content_hash FROM questions WHERE book_id = ? AND id = ?',
          [key.bookId, key.questionId],
        );
        expect(signatures[answerKey]).toBe(`${row?.type}:${row?.content_hash}`);
      }
      // 已真正落盘：直接读 app_meta 也能看到补齐的签名。
      const persisted = JSON.parse(
        (await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)) ?? '{}',
      ) as Record<string, unknown>;
      expect(persisted['itemSignatures']).toEqual(signatures);
    } finally {
      await driver.close();
    }
  });

  it('K6 非法 revision / itemSignatures 形状：revision 丢弃，半截签名表直接判会话无效', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      expect(started.snapshot.revision).toBe(1);
      const overwrite = async (mutate: (parsed: Record<string, unknown>) => void) => {
        const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
        const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
        mutate(parsed);
        await driver.run(
          `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 2000)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [APP_META_KEYS.practiceActiveSession, JSON.stringify(parsed)],
        );
      };
      // 非法 revision 单独出现：只丢弃版本号，会话仍可安全恢复。
      await overwrite((parsed) => {
        parsed.revision = -3;
      });
      const restored = await restorePracticeSession(driver);
      expect(restored).not.toBeNull();
      expect(restored?.snapshot.revision).toBeUndefined();

      // 半截签名表（缺题键 / 值类型非法）：直接判整份快照无效，绝不降级成不校验。
      await overwrite((parsed) => {
        parsed.itemSignatures = { 'not-in-session': 'x:y', nested: 42 };
      });
      expect(await restorePracticeSession(driver)).toBeNull();
    } finally {
      await driver.close();
    }
  });
});

describe('K. M-10 题包热升级：内容签名校验让旧会话安全失效', () => {
  it('K7 组卷时写入每题签名（type:content_hash）', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      const signatures = started.snapshot.itemSignatures ?? {};
      expect(Object.keys(signatures)).toHaveLength(started.snapshot.items.length);
      for (const key of started.snapshot.items) {
        const answerKey = practiceAnswerKey(key.bookId, key.questionId);
        const row = await driver.getFirst<{ type: string; content_hash: string }>(
          'SELECT type, content_hash FROM questions WHERE book_id = ? AND id = ?',
          [key.bookId, key.questionId],
        );
        expect(signatures[answerKey]).toBe(`${row?.type}:${row?.content_hash}`);
      }
    } finally {
      await driver.close();
    }
  });

  it('K8 中途改写某题 content_hash：restore 返回 null，旧会话提交被拒', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      const victim = started.questions.find((item) => item.type !== 'subjective');
      if (victim === undefined) {
        throw new Error('演示卷缺少客观题');
      }
      // 模拟题包热升级：题型与内容哈希都被改写。
      await driver.run(
        `UPDATE questions SET type = 'single_choice', content_hash = ?, options_json = ?,
             correct_option_index = 0
           WHERE book_id = ? AND id = ?`,
        ['c'.repeat(64), JSON.stringify(['新甲', '新乙']), victim.bookId, victim.questionId],
      );

      // 被动恢复必须失败（让 UI 重抽新卷）。
      expect(await restorePracticeSession(driver)).toBeNull();
      // 旧 sessionId 已失效：提交被明确拒绝，绝不拿旧选项 / 旧题型硬判新题。
      let message = '';
      try {
        await submitObjectiveAttempt(driver, {
          sessionId: started.snapshot.sessionId,
          bookId: victim.bookId,
          questionId: victim.questionId,
          selectedOptionIndex: 0,
          localDate: '2026-12-13',
          nowMs: 4000,
        });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message.length).toBeGreaterThan(0);
    } finally {
      await driver.close();
    }
  });

  it('K9 仅改写 content_hash（题型不变）时提交被清晰拒绝并提示「练习途中更新了」', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: null,
        localDate: '2026-12-13',
        nowMs: 2000,
      })) as PracticeSession;
      const victim = started.questions.find((item) => item.type !== 'subjective');
      if (victim === undefined) {
        throw new Error('演示卷缺少客观题');
      }
      await driver.run('UPDATE questions SET content_hash = ? WHERE book_id = ? AND id = ?', [
        'd'.repeat(64),
        victim.bookId,
        victim.questionId,
      ]);
      let message = '';
      try {
        await submitObjectiveAttempt(driver, {
          sessionId: started.snapshot.sessionId,
          bookId: victim.bookId,
          questionId: victim.questionId,
          selectedOptionIndex: victim.type === 'single_choice' ? 0 : undefined,
          selectedBoolean: victim.type === 'true_false' ? true : undefined,
          localDate: '2026-12-13',
          nowMs: 4000,
        });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('在练习途中更新了');
    } finally {
      await driver.close();
    }
  });

  it('K10 主观题中途改写 content_hash：提交同样被拒（不拿旧 rubric 硬判）', async () => {
    const driver = await openDemoDriver();
    try {
      await insertSubjectiveBook(driver, 'k10-book', ['k10-q1']);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'k10-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2500,
      })) as PracticeSession;
      expect(session.snapshot.itemSignatures).toBeDefined();
      await driver.run('UPDATE questions SET content_hash = ? WHERE book_id = ? AND id = ?', [
        'e'.repeat(64),
        'k10-book',
        'k10-q1',
      ]);
      let message = '';
      try {
        await submitSubjectiveAttempt(driver, {
          sessionId: session.snapshot.sessionId,
          bookId: 'k10-book',
          questionId: 'k10-q1',
          userAnswerText: '我的理解。',
          localDate: '2026-12-13',
          nowMs: 4000,
          grade: { mode: 'self', selfRatedMastered: true },
        });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('在练习途中更新了');
    } finally {
      await driver.close();
    }
  });
});

describe('K. M-14 主观题判对口径复用 @glint/core 的 isAnswerCorrect', () => {
  it('K11 AI 6 分记错 / 7 分记对；自评掌握记对 / 需复习记错', async () => {
    const driver = await openDemoDriver();
    try {
      await insertSubjectiveBook(driver, 'k11-book', [
        'k11-low',
        'k11-edge',
        'k11-self-ok',
        'k11-self-no',
      ]);
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'k11-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      const submit = async (
        questionId: string,
        grade:
          | { readonly mode: 'ai'; readonly aiScore: number }
          | { readonly mode: 'self'; readonly selfRatedMastered: boolean },
      ): Promise<boolean> => {
        const result = await submitSubjectiveAttempt(driver, {
          sessionId: session.snapshot.sessionId,
          bookId: 'k11-book',
          questionId,
          userAnswerText: '作答原文。',
          localDate: '2026-12-13',
          nowMs: 3000,
          grade:
            grade.mode === 'ai'
              ? { mode: 'ai', aiScore: grade.aiScore, feedback: '点评' }
              : grade,
        });
        return result.answer.isCorrect;
      };
      expect(await submit('k11-low', { mode: 'ai', aiScore: 6 })).toBe(false);
      expect(await submit('k11-edge', { mode: 'ai', aiScore: 7 })).toBe(true);
      expect(await submit('k11-self-ok', { mode: 'self', selfRatedMastered: true })).toBe(true);
      expect(await submit('k11-self-no', { mode: 'self', selfRatedMastered: false })).toBe(false);
    } finally {
      await driver.close();
    }
  });
});

describe('L. M3.5-C：快速切书 / 题包热升级删题的会话一致性', () => {
  /**
   * L1：B 书未完成会话（含草稿）→ 切到 A 组卷（慢查询期间用户秒切回 B）→
   * 最终必须 B 书会话在 UI 与 SQLite 中一致，且 B 的草稿完好无损。
   */
  it('L1 组卷闸门拒绝过期提交：B 书未完成会话与草稿不被 A 书迟到结果覆盖', async () => {
    const driver = await openDemoDriver();
    try {
      // 1) B 书开一轮并写一条主观草稿。
      const bSession = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-bei-ying',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      let gen = 1;
      const draftQuestion = bSession.questions.find((item) => item.type === 'subjective');
      if (draftQuestion !== undefined) {
        await savePracticeDraft(driver, {
          sessionId: bSession.snapshot.sessionId,
          bookId: draftQuestion.bookId,
          questionId: draftQuestion.questionId,
          text: 'B 书未提交的草稿。',
          nowMs: 2100,
        });
      }
      const bSnapshotBefore = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);

      // 2) 用户切到 A 书（代际 +1），启动 A 的组卷；组卷 await 期间用户又秒切回 B
      //    （代际再 +1）—— 这份迟到的 A 结果必须被提交闸门拒绝。
      gen += 1; // 切到 A
      const aGen = gen;
      const pendingA = loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-shan-yue-ji',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 3000,
        // 用户已切回 B：这次组卷必须放弃落盘，绝不污染活跃会话。
        shouldCommit: () => aGen === gen,
      });
      gen += 1; // 秒切回 B
      const aResult = await pendingA;
      expect(aResult).toBeNull();

      // 3) SQLite 里的活跃会话仍是 B（sessionId 与草稿一字未变）。
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBe(
        bSnapshotBefore,
      );
      const restoredB = (await restorePracticeSession(driver)) as PracticeSession;
      expect(restoredB.snapshot.sessionId).toBe(bSession.snapshot.sessionId);
      expect(restoredB.snapshot.scopeBookId).toBe('demo-bei-ying');
      if (draftQuestion !== undefined) {
        const answerKey = practiceAnswerKey(draftQuestion.bookId, draftQuestion.questionId);
        expect(restoredB.snapshot.draftTexts?.[answerKey]).toBe('B 书未提交的草稿。');
      }

      // 4) 对照：代数未变时同样的组卷会正常落盘（闸门本身不误伤正常路径）。
      const committedGen = gen;
      const committed = await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-shan-yue-ji',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 4000,
        shouldCommit: () => committedGen === gen,
      });
      expect(committed).not.toBeNull();
      const persisted = (await restorePracticeSession(driver)) as PracticeSession;
      expect(persisted.snapshot.sessionId).toBe(committed?.snapshot.sessionId);
      expect(persisted.snapshot.scopeBookId).toBe('demo-shan-yue-ji');
    } finally {
      await driver.close();
    }
  });

  /** L2：题包热升级删掉当前在练题 → restore 返回 null，提交抛结构化失效错误。 */
  it('L2 题包升级删题：restore 失效且提交抛可识别的 PracticeSessionInvalidatedError', async () => {
    const driver = await openDemoDriver();
    try {
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-bei-ying',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      const victim = session.questions[0];
      if (victim === undefined) {
        throw new Error('演示卷缺少题目');
      }
      // 模拟「题包升级把这题删了」：先归档，旧会话立刻失效。
      await driver.run('UPDATE questions SET archived = 1 WHERE book_id = ? AND id = ?', [
        victim.bookId,
        victim.questionId,
      ]);
      expect(await restorePracticeSession(driver)).toBeNull();

      let caught: unknown = null;
      try {
        await submitObjectiveAttempt(driver, {
          sessionId: session.snapshot.sessionId,
          bookId: victim.bookId,
          questionId: victim.questionId,
          selectedOptionIndex: 0,
          localDate: '2026-12-13',
          nowMs: 4000,
        });
      } catch (error) {
        caught = error;
      }
      expect(isPracticeSessionInvalidatedError(caught)).toBe(true);
      expect(
        isPracticeSessionInvalidatedError(caught) ? caught.reason : null,
      ).toBe('question_missing');
    } finally {
      await driver.close();
    }
  });

  /** L4：无签名旧快照在提交时按当前库内行现场补算签名，正常提交并写回签名。 */
  it('L4 无签名旧快照提交时按需补算签名：未改题正常落库，改题则抛 content_changed', async () => {
    const driver = await openDemoDriver();
    try {
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-bei-ying',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      const victim = started.questions.find((item) => item.type !== 'subjective');
      if (victim === undefined) {
        throw new Error('演示卷缺少客观题');
      }
      // 剥掉签名（模拟升级前旧快照，且未经过 restore / loadOrStart 补齐）。
      const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
      const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
      delete parsed.itemSignatures;
      await driver.run(
        `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 2000)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [APP_META_KEYS.practiceActiveSession, JSON.stringify(parsed)],
      );

      // 未改题：提交成功，写回的会话快照已补齐完整签名。
      const submitted = await submitObjectiveAttempt(driver, {
        sessionId: started.snapshot.sessionId,
        bookId: victim.bookId,
        questionId: victim.questionId,
        selectedOptionIndex: victim.type === 'single_choice' ? 0 : undefined,
        selectedBoolean: victim.type === 'true_false' ? true : undefined,
        localDate: '2026-12-13',
        nowMs: 3000,
      });
      expect(submitted.alreadyAnswered).toBe(false);
      expect(Object.keys(submitted.snapshot.itemSignatures ?? {})).toHaveLength(
        submitted.snapshot.items.length,
      );

      // 签名已随上次提交落盘：此后热升级改掉另一道题 → 提交被识别为 content_changed。
      const other = started.questions.find(
        (item) => item.type !== 'subjective' && item.questionId !== victim.questionId,
      );
      if (other === undefined) {
        throw new Error('演示卷缺少第二道客观题');
      }
      await driver.run('UPDATE questions SET content_hash = ? WHERE book_id = ? AND id = ?', [
        '8'.repeat(64),
        other.bookId,
        other.questionId,
      ]);
      let caught: unknown = null;
      try {
        await submitObjectiveAttempt(driver, {
          sessionId: started.snapshot.sessionId,
          bookId: other.bookId,
          questionId: other.questionId,
          selectedOptionIndex: other.type === 'single_choice' ? 0 : undefined,
          selectedBoolean: other.type === 'true_false' ? true : undefined,
          localDate: '2026-12-13',
          nowMs: 4000,
        });
      } catch (error) {
        caught = error;
      }
      expect(isPracticeSessionInvalidatedError(caught)).toBe(true);
      expect(isPracticeSessionInvalidatedError(caught) ? caught.reason : null).toBe(
        'content_changed',
      );
    } finally {
      await driver.close();
    }
  });

  /** L3：题包升级改题（内容签名漂移）→ 提交抛 content_changed。 */
  it('L3 题包升级改题：提交抛 content_changed，可被控制器识别后自动重抽', async () => {
    const driver = await openDemoDriver();
    try {
      const session = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'demo-bei-ying',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      const victim = session.questions.find((item) => item.type !== 'subjective');
      if (victim === undefined) {
        throw new Error('演示卷缺少客观题');
      }
      await driver.run('UPDATE questions SET content_hash = ? WHERE book_id = ? AND id = ?', [
        '9'.repeat(64),
        victim.bookId,
        victim.questionId,
      ]);
      let caught: unknown = null;
      try {
        await submitObjectiveAttempt(driver, {
          sessionId: session.snapshot.sessionId,
          bookId: victim.bookId,
          questionId: victim.questionId,
          selectedOptionIndex: victim.type === 'single_choice' ? 0 : undefined,
          selectedBoolean: victim.type === 'true_false' ? true : undefined,
          localDate: '2026-12-13',
          nowMs: 4000,
        });
      } catch (error) {
        caught = error;
      }
      expect(isPracticeSessionInvalidatedError(caught)).toBe(true);
      expect(isPracticeSessionInvalidatedError(caught) ? caught.reason : null).toBe(
        'content_changed',
      );
    } finally {
      await driver.close();
    }
  });
});
