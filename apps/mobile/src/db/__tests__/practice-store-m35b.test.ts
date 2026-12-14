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
import {
  resolvePracticeRevalidation,
  shouldSkipSessionRevalidation,
} from '../../practice/view-model';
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
      // M3.5-C / R-M06 + M3.5-D / C-B02：首次恢复补算签名并条件写回（revision 推进到 1），
      // 既不丢未完成进度，又让后续热升级可识别改题。
      const restored = await restorePracticeSession(driver);
      expect(restored).not.toBeNull();
      expect(restored?.snapshot.revision).toBe(1);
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
  it('L1 组卷闸门拒绝过期提交：B 书未完成会话与主观草稿不被 A 书迟到结果覆盖', async () => {
    const driver = await openDemoDriver();
    try {
      // 1) 自造一本含主观题的书 B（questionContentSignature 依赖 content_hash，不能只靠演示包）。
      await insertSubjectiveBook(driver, 'l1-book-b', ['l1-b-sub', 'l1-b-q2']);
      const bSession = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'l1-book-b',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      const draftQuestion = bSession.questions.find((item) => item.type === 'subjective');
      // 无条件硬断言：必须真的抽到主观题，禁止跳过测试主体。
      expect(draftQuestion).toBeDefined();
      if (draftQuestion === undefined) {
        throw new Error('L1 自造书缺少主观题');
      }
      const draftAnswerKey = practiceAnswerKey(draftQuestion.bookId, draftQuestion.questionId);
      const draftSaved = await savePracticeDraft(driver, {
        sessionId: bSession.snapshot.sessionId,
        bookId: draftQuestion.bookId,
        questionId: draftQuestion.questionId,
        text: 'B 书未提交的草稿。',
        nowMs: 2100,
      });
      expect(draftSaved.draftTexts?.[draftAnswerKey]).toBe('B 书未提交的草稿。');
      const bSnapshotBefore = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);

      // 2) 用户切到 A 书（代际 +1），启动 A 的组卷；组卷 await 期间用户又秒切回 B
      //    （代际再 +1）—— 这份迟到的 A 结果必须被提交闸门拒绝。
      let gen = 1;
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

      // 3) SQLite 里的活跃会话仍是 B（sessionId 与草稿一字未变），持久草稿表同样完好。
      expect(await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)).toBe(
        bSnapshotBefore,
      );
      const persistedDraftsRaw = await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts);
      const persistedDrafts = JSON.parse(persistedDraftsRaw ?? '{}') as Record<
        string,
        { readonly text: string; readonly signature: string }
      >;
      expect(persistedDrafts[draftAnswerKey]?.text).toBe('B 书未提交的草稿。');
      expect(typeof persistedDrafts[draftAnswerKey]?.signature).toBe('string');
      expect((persistedDrafts[draftAnswerKey]?.signature ?? '').length).toBeGreaterThan(0);

      const restoredB = (await restorePracticeSession(driver)) as PracticeSession;
      expect(restoredB.snapshot.sessionId).toBe(bSession.snapshot.sessionId);
      expect(restoredB.snapshot.scopeBookId).toBe('l1-book-b');
      expect(restoredB.snapshot.draftTexts?.[draftAnswerKey]).toBe('B 书未提交的草稿。');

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

  /** C-B01：题包热升级修改同卷另一题触发强制重抽，未变主观题 Q1 的草稿 100% 保留。 */
  it('M3.5-D / C-B01 热升级重抽保留未变主观题草稿，改题旧草稿自动清理绝不串题', async () => {
    const driver = await openDemoDriver();
    try {
      await insertSubjectiveBook(driver, 'cb01-book', ['cb01-q1', 'cb01-q2', 'cb01-q3']);
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'cb01-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      const q1Key = practiceAnswerKey('cb01-book', 'cb01-q1');
      const q2Key = practiceAnswerKey('cb01-book', 'cb01-q2');
      const q3Key = practiceAnswerKey('cb01-book', 'cb01-q3');

      // 为 q1 与 q3 写草稿（q1 保持不变；q3 随后会被判分内容改写）。
      await savePracticeDraft(driver, {
        sessionId: started.snapshot.sessionId,
        bookId: 'cb01-book',
        questionId: 'cb01-q1',
        text: '未变题的宝贵草稿。',
        nowMs: 2100,
      });
      await savePracticeDraft(driver, {
        sessionId: started.snapshot.sessionId,
        bookId: 'cb01-book',
        questionId: 'cb01-q3',
        text: '会被改题失效的草稿。',
        nowMs: 2200,
      });

      // 模拟题包热升级：修改 q2 的判分内容（content_hash 变化 → 旧会话失效），改写 q3 的 content_hash。
      await driver.run('UPDATE questions SET content_hash = ? WHERE book_id = ? AND id = ?', [
        '2'.repeat(64),
        'cb01-book',
        'cb01-q2',
      ]);
      await driver.run('UPDATE questions SET content_hash = ? WHERE book_id = ? AND id = ?', [
        '3'.repeat(64),
        'cb01-book',
        'cb01-q3',
      ]);

      // 旧会话已失效：restore 返回 null。
      expect(await restorePracticeSession(driver)).toBeNull();

      // 强制重抽新卷（热升级恢复路径）。
      const rerolled = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'cb01-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 3000,
      })) as PracticeSession;
      expect(rerolled).not.toBeNull();
      expect(rerolled.snapshot.sessionId).not.toBe(started.snapshot.sessionId);
      // 新卷重新抽到全部 3 题（≤5）：q1 草稿自动带入新快照。
      expect(rerolled.snapshot.draftTexts?.[q1Key]).toBe('未变题的宝贵草稿。');
      // q3 判分内容已改写：旧草稿被自动清理，绝不串题；q2 无草稿。
      expect(rerolled.snapshot.draftTexts?.[q3Key]).toBeUndefined();
      expect(rerolled.snapshot.draftTexts?.[q2Key]).toBeUndefined();

      const persistedDrafts = JSON.parse(
        (await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts)) ?? '{}',
      ) as Record<string, { readonly text: string; readonly signature: string }>;
      expect(persistedDrafts[q1Key]?.text).toBe('未变题的宝贵草稿。');
      expect(persistedDrafts[q3Key]).toBeUndefined();
    } finally {
      await driver.close();
    }
  });

  /** C-B02 & C-M03：无签名旧快照升级改题拒绝盲签 + 补签条件锁。 */
  it('M3.5-D / C-B02 & C-M03 无签名旧快照升级改题拒绝盲签；shouldCommit 为假绝不覆写', async () => {
    const driver = await openDemoDriver();
    try {
      await insertSubjectiveBook(driver, 'cb02-book', ['cb02-q1', 'cb02-q2']);
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'cb02-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      await savePracticeDraft(driver, {
        sessionId: started.snapshot.sessionId,
        bookId: 'cb02-book',
        questionId: 'cb02-q1',
        text: '升级前草稿。',
        nowMs: 2200,
      });

      // 剥掉 revision / itemSignatures，模拟升级前无签名旧快照。
      const stripSignatures = async (): Promise<Record<string, unknown>> => {
        const raw = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
        const parsed = JSON.parse(raw ?? '{}') as Record<string, unknown>;
        delete parsed.revision;
        delete parsed.itemSignatures;
        await driver.run(
          `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 2200)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          [APP_META_KEYS.practiceActiveSession, JSON.stringify(parsed)],
        );
        return parsed;
      };
      const strippedBefore = await stripSignatures();

      // ① 升级改题（stale = 1，且书 updated_at_ms 晚于快照保存时间）：
      //    首次恢复必须识别失效返回 null，绝不盲目把新题签名钉进旧作答快照。
      await driver.run(
        'UPDATE questions SET stale = 1, content_hash = ? WHERE book_id = ? AND id = ?',
        ['4'.repeat(64), 'cb02-book', 'cb02-q2'],
      );
      await driver.run('UPDATE books SET updated_at_ms = 9999 WHERE id = ?', ['cb02-book']);
      expect(await restorePracticeSession(driver)).toBeNull();
      const afterStale = JSON.parse(
        (await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)) ?? '{}',
      ) as Record<string, unknown>;
      expect(afterStale['itemSignatures']).toBeUndefined();
      expect(afterStale['sessionId']).toBe(strippedBefore['sessionId']);
      // 未变题的持久草稿仍完整保留。
      expect((await readAppMeta(driver, APP_META_KEYS.practiceQuestionDrafts)) ?? '').toContain(
        '升级前草稿。',
      );

      // 还原 stale 与 books.updated_at_ms，回到「未改题、但提交闸门拒绝」场景。
      await driver.run(
        'UPDATE questions SET stale = 0, content_hash = ? WHERE book_id = ? AND id = ?',
        ['a'.repeat(64), 'cb02-book', 'cb02-q2'],
      );
      await driver.run('UPDATE books SET updated_at_ms = 2000 WHERE id = ?', ['cb02-book']);
      await stripSignatures();

      // ② shouldCommit 返回 false：补签绝不落盘，返回 null。
      const blocked = await restorePracticeSession(driver, { shouldCommit: () => false });
      expect(blocked).toBeNull();
      const afterBlocked = JSON.parse(
        (await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)) ?? '{}',
      ) as Record<string, unknown>;
      expect(afterBlocked['itemSignatures']).toBeUndefined();

      // ③ 无签名旧快照事务条件重读：期间被新会话 B 接管时绝不覆写 B。
      const rawA = await readAppMeta(driver, APP_META_KEYS.practiceActiveSession);
      const parsedA = JSON.parse(rawA ?? '{}') as Record<string, unknown>;
      // 先正常恢复一次（验证有效旧快照补签成功并 revision +1）。
      const restoredOnce = (await restorePracticeSession(driver)) as PracticeSession;
      expect(restoredOnce).not.toBeNull();
      expect(restoredOnce.snapshot.revision).toBe(1);
      expect(restoredOnce.snapshot.itemSignatures).toBeDefined();
      expect(parsedA['sessionId']).toBe(started.snapshot.sessionId);

      // 再剥一次签名，然后用「事务启动瞬间把活跃会话替换成会话 B」的驱动代理，
      // 确定性验证补签事务内重读条件：sessionId 不匹配 → 返回 null 且绝不覆写 B。
      await stripSignatures();
      const replacement = {
        sessionId: 'session-b-replacement',
        scopeBookId: 'cb02-book',
        items: [{ bookId: 'cb02-book', questionId: 'cb02-q1' }],
        currentIndex: 0,
        completed: false,
        answers: {},
        sources: { [practiceAnswerKey('cb02-book', 'cb02-q1')]: 'new' },
        revision: 7,
        itemSignatures: {
          [practiceAnswerKey('cb02-book', 'cb02-q1')]: 'subjective:cccc',
        },
        updatedAtMs: 6000,
      };
      let swapped = false;
      const racingDriver: SqliteDriver = {
        exec: (sql) => driver.exec(sql),
        run: (sql, params) => driver.run(sql, params),
        getFirst: (sql, params) => driver.getFirst(sql, params),
        getAll: (sql, params) => driver.getAll(sql, params),
        withTransaction: async (work) => {
          if (!swapped) {
            swapped = true;
            await driver.run(
              `INSERT INTO app_meta (key, value, updated_at_ms) VALUES (?, ?, 6000)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
              [APP_META_KEYS.practiceActiveSession, JSON.stringify(replacement)],
            );
          }
          return driver.withTransaction(work);
        },
        withSavepoint: (work) => driver.withSavepoint(work),
        close: () => driver.close(),
      };
      const raced = await restorePracticeSession(racingDriver);
      expect(raced).toBeNull();
      expect(swapped).toBe(true);
      const finalStatus = JSON.parse(
        (await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)) ?? '{}',
      ) as Record<string, unknown>;
      expect(finalStatus['sessionId']).toBe('session-b-replacement');
      expect(finalStatus['revision']).toBe(7);
      expect(finalStatus['itemSignatures']).toEqual({
        [practiceAnswerKey('cb02-book', 'cb02-q1')]: 'subjective:cccc',
      });
    } finally {
      await driver.close();
    }
  });

  /** C-M01 & C-M02：已完成会话不重开 + 题包只改解析时视图同步刷新。 */
  it('M3.5-D / C-M01 & C-M02 已完成会话刷新跳过重开；只改解析同步更新题目视图', async () => {
    const driver = await openDemoDriver();
    try {
      await insertSubjectiveBook(driver, 'cm01-book', ['cm01-q1', 'cm01-q2']);
      const started = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'cm01-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 2000,
      })) as PracticeSession;
      await advancePracticeSessionCursor(driver, {
        sessionId: started.snapshot.sessionId,
        nextIndex: 0,
        completed: true,
        nowMs: 2500,
      });
      // 已完成态：restore 返回 null，但刷新决策纯函数必须跳过（绝不重抽）。
      expect(await restorePracticeSession(driver)).toBeNull();
      const rawParsed = JSON.parse(
        (await readAppMeta(driver, APP_META_KEYS.practiceActiveSession)) ?? '{}',
      ) as Record<string, unknown>;
      expect(rawParsed['completed']).toBe(true);
      expect(
        shouldSkipSessionRevalidation({
          ...started,
          snapshot: { ...started.snapshot, completed: true },
        }),
      ).toBe(true);
      expect(shouldSkipSessionRevalidation(null)).toBe(true);
      expect(shouldSkipSessionRevalidation(started)).toBe(false);

      // 未完成会话 + 题包只润色解析（content_hash 不变）：restore 能拿到新 explanation。
      const fresh = (await loadOrStartPracticeSession(driver, {
        scopeBookId: 'cm01-book',
        localDate: '2026-12-13',
        forceNew: true,
        nowMs: 3000,
      })) as PracticeSession;
      const firstQuestionBefore = fresh.questions[0];
      if (firstQuestionBefore === undefined) {
        throw new Error('cm01 缺少题目');
      }
      expect(firstQuestionBefore.explanation).toBe('自造解析：非空。');
      await driver.run(
        `UPDATE questions SET explanation = ?, evidence_quote = ? WHERE book_id = ? AND id = ?`,
        ['新解析：题包升级润色。', '新引文：第 1 章。', 'cm01-book', firstQuestionBefore.questionId],
      );
      const restored = (await restorePracticeSession(driver)) as PracticeSession;
      expect(restored).not.toBeNull();
      const decision = resolvePracticeRevalidation({
        expectedSessionId: fresh.snapshot.sessionId,
        latest: fresh,
        restored,
      });
      expect(decision.kind).toBe('apply');
      if (decision.kind !== 'apply') {
        throw new Error('期望决策为 apply（同会话刷新题目视图）');
      }
      expect(decision.session.questions[0]?.explanation).toBe('新解析：题包升级润色。');
      expect(decision.session.snapshot.sessionId).toBe(fresh.snapshot.sessionId);
      // 内存已处于完成态时（即使库内恢复为 null）决策必须是 discard，绝不重开。
      expect(
        resolvePracticeRevalidation({
          expectedSessionId: fresh.snapshot.sessionId,
          latest: { ...fresh, snapshot: { ...fresh.snapshot, completed: true } },
          restored: null,
        }).kind,
      ).toBe('discard');
    } finally {
      await driver.close();
    }
  });
});
