/**
 * 情境对练持久化服务层验收测试（VAN-246，真 SQLite 集成）。
 *
 * 覆盖 AC：
 * - A. 内置剧本读取：4 本示范书各 2 个剧本，字段与书包 JSON 逐字段一致，
 *      `scopeBookId` 限定单书生效；
 * - B. 知识卡兜底：无剧本但有卡的书按卡派生情境（`card:<id>`、开场白取
 *      `commonPitfall` 首句 / `frontTrigger` 兜底、`goal` 取 `actionStep` 或
 *      固定文案、`rubric` 来自 `[backInsight, actionStep]`）；
 * - C. 作用域书目计数：新增 `scenarioCount`，只有剧本的书也进入作用域列表；
 * - D. 完整 3 轮原子落库：复盘行与 `roleplay_completed` 事件单事务同时落盘，
 *     payload 严格四键、`syncEventSchema.parse` 通过，离线可读回；
 * - E. 中途退出 / 非法输入零脏事件：6 类非法入参全部事务前拒绝，两表均 0 行；
 * - F. 事务内失败整体回滚：`BEFORE INSERT` 触发器 RAISE(ABORT) 后两表仍 0 行。
 *
 * 全部用例真实落盘 / 真实事务，不 mock `node:sqlite`。
 */
import { describe, expect, it } from 'vitest';

import {
  parseAndNormalizeBookPack,
  syncEventSchema,
  type BookPack,
  type RoleplayMessage,
} from '@glint/core';

import { upsertBookPack } from '../book-pack-store';
import { DEMO_BOOK_PACKS } from '../demo-packs';
import type { SqliteDriver } from '../driver';
import { runLocalMigrations } from '../migrations';
import { listPracticeScopeBooks } from '../practice-store';
import {
  completeRoleplaySession,
  listRoleplayScenarios,
  listRoleplaySummaries,
} from '../roleplay-store';
import { openNodeSqliteTestDriver } from './node-sqlite-driver';

/* ------------------------------------------------------------------ */
/* 通用 helper                                                          */
/* ------------------------------------------------------------------ */

/** 打开迁移完毕的内存库并导入 4 本示范书（固定时钟 1000ms）。 */
async function openDemoDriver(): Promise<SqliteDriver> {
  const driver = await openNodeSqliteTestDriver();
  await runLocalMigrations(driver);
  for (const pack of DEMO_BOOK_PACKS) {
    await upsertBookPack(driver, pack, { sourceType: 'demo_pack', nowMs: 1000 });
  }
  return driver;
}

/** 解析后的示范书（按 packId 索引）。 */
const DEMO_PACKS_BY_ID = new Map<string, BookPack>(
  DEMO_BOOK_PACKS.map((raw) => {
    const { pack } = parseAndNormalizeBookPack(raw);
    return [pack.packId, pack];
  }),
);

interface SummaryRow {
  readonly client_event_id: string;
  readonly local_seq: number;
  readonly book_id: string | null;
  readonly scenario_id: string;
  readonly turns: number;
  readonly score: number | null;
  readonly highlight_feedback: string | null;
  readonly improvement_tip: string | null;
  readonly transcript_json: string;
  readonly local_date: string;
  readonly created_at_ms: number;
}

function summaryRows(driver: SqliteDriver): Promise<SummaryRow[]> {
  return driver.getAll<SummaryRow>(
    `SELECT client_event_id, local_seq, book_id, scenario_id, turns, score,
            highlight_feedback, improvement_tip, transcript_json, local_date,
            created_at_ms
       FROM roleplay_summaries ORDER BY local_seq`,
  );
}

interface OutboxRow {
  readonly local_seq: number;
  readonly client_event_id: string;
  readonly event_type: string;
  readonly schema_version: number;
  readonly local_date: string;
  readonly historical: number;
  readonly payload_json: string;
}

function outboxRows(driver: SqliteDriver): Promise<OutboxRow[]> {
  return driver.getAll<OutboxRow>(
    `SELECT local_seq, client_event_id, event_type, schema_version, local_date,
            historical, payload_json
       FROM sync_outbox ORDER BY local_seq`,
  );
}

async function countRoleplayEvents(driver: SqliteDriver): Promise<number> {
  const row = await driver.getFirst<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sync_outbox WHERE event_type = 'roleplay_completed'",
  );
  return row?.n ?? 0;
}

/** 6 条完整往返：对手开场 + user/opponent ×2 + 收尾 user。 */
function fullTranscript(): RoleplayMessage[] {
  return [
    { role: 'opponent', content: '  今天太累了，复习明天再说吧。  ' },
    { role: 'user', content: '我理解你想休息，先说说今天卡在哪。' },
    { role: 'opponent', content: '就是新概念太多，一打开就烦。' },
    { role: 'user', content: '那我们只挑一张卡片，三分钟看完。' },
    { role: 'opponent', content: '三分钟真的够吗？' },
    { role: 'user', content: '够，先建立开始的惯性。' },
  ];
}

/** 造一本只有知识卡的合法书包（无章节、无题、无剧本）。 */
function buildCardOnlyPack(packId: string) {
  return {
    schemaVersion: '1.0' as const,
    packId,
    packVersion: 1,
    book: {
      title: '卡片兜底之书',
      author: '测试作者',
      kind: 'methodology' as const,
    },
    knowledgeCards: [
      {
        id: 'fb-card-a',
        title: '先写问题',
        frontTrigger: '准备翻书时',
        backInsight: '先写下三个问题，再读正文。',
        commonPitfall: '从第一页逐字读。结果读完就忘，什么都没留下。',
        actionStep: '今晚写下三个问题。',
      },
      {
        id: 'fb-card-b',
        title: '复述检查',
        frontTrigger: '读完一章觉得懂了的时候',
        backInsight: '合上书复述一遍，卡住的地方就是缺口。',
        relatedQuestionIds: [],
      },
      {
        id: 'fb-card-c',
        title: '卡片去重',
        frontTrigger: '发现两张卡片像同一件事时',
        backInsight: '先写问题，再读正文。',
        commonPitfall: '直接删掉一张，结果两张都找不到重点。',
        actionStep: '把两张卡的差异写成一句话。',
      },
    ],
    questions: [],
    roleplayScenarios: [],
  };
}

/** 造一本只有 1 个剧本、0 卡 0 题的合法书包。 */
function buildScenarioOnlyPack(packId: string) {
  return {
    schemaVersion: '1.0' as const,
    packId,
    packVersion: 1,
    book: {
      title: '只有剧本之书',
      author: '测试作者',
      kind: 'methodology' as const,
    },
    knowledgeCards: [],
    questions: [],
    roleplayScenarios: [
      {
        id: 'solo-rp-1',
        title: '唯一剧本',
        context: '对方正准备放弃一次练习。',
        opponentOpening: '这次就算了吧，反正也没人看着。',
        goal: '三轮内让对方愿意只做最小一步。',
        rubric: ['先共情', '再给最小行动'],
      },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* A. 内置剧本读取                                                      */
/* ------------------------------------------------------------------ */

describe('A. 内置剧本读取', () => {
  it('读出 8 个 pack 情境，字段与书包 JSON 逐字段一致', async () => {
    const driver = await openDemoDriver();
    try {
      const scenarios = await listRoleplayScenarios(driver);
      expect(scenarios).toHaveLength(8);
      expect(scenarios.every((item) => item.source === 'pack')).toBe(true);

      for (const pack of DEMO_PACKS_BY_ID.values()) {
        for (const declared of pack.roleplayScenarios) {
          const found = scenarios.find(
            (item) => item.bookId === pack.packId && item.scenarioId === declared.id,
          );
          expect(found, `缺少剧本 ${pack.packId}/${declared.id}`).toBeDefined();
          expect(found).toMatchObject({
            bookTitle: pack.book.title,
            title: declared.title,
            context: declared.context,
            opponentOpening: declared.opponentOpening,
            goal: declared.goal,
            relatedCardId: declared.relatedCardId ?? null,
          });
          expect(found?.rubric).toEqual(declared.rubric ?? []);
        }
      }

      // 排序口径：书 updated_at_ms DESC → sort_order ASC → book_id ASC → scenario_id ASC。
      // 四本示范书同一 nowMs 导入，故按 sort_order 再按 book_id 码点序。
      const expectedOrder = scenarios
        .map((item) => ({
          bookId: item.bookId,
          sortOrder: item.sortOrder,
          scenarioId: item.scenarioId,
        }))
        .sort((a, b) => {
          if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
          if (a.bookId !== b.bookId) return a.bookId < b.bookId ? -1 : 1;
          return a.scenarioId < b.scenarioId ? -1 : 1;
        });
      expect(scenarios.map((item) => item.scenarioId)).toEqual(
        expectedOrder.map((entry) => entry.scenarioId),
      );
    } finally {
      await driver.close();
    }
  });

  it('scopeBookId 只返回该书剧本', async () => {
    const driver = await openDemoDriver();
    try {
      const only = await listRoleplayScenarios(driver, { scopeBookId: 'demo-bei-ying' });
      expect(only).toHaveLength(2);
      expect(only.every((item) => item.bookId === 'demo-bei-ying')).toBe(true);

      // 空串 / null / 省略 = 全部藏书。
      expect(await listRoleplayScenarios(driver, { scopeBookId: '' })).toHaveLength(8);
      expect(await listRoleplayScenarios(driver, { scopeBookId: null })).toHaveLength(8);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* B. 知识卡兜底                                                        */
/* ------------------------------------------------------------------ */

describe('B. 知识卡兜底', () => {
  it('无剧本有卡的书按卡派生情境，开场白 / 目标 / 细则口径正确', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(driver, buildCardOnlyPack('card-only-pack'), {
        sourceType: 'demo_pack',
        nowMs: 3000,
      });

      const scenarios = await listRoleplayScenarios(driver, { scopeBookId: 'card-only-pack' });
      expect(scenarios).toHaveLength(3);
      expect(scenarios.every((item) => item.source === 'card_fallback')).toBe(true);
      expect(scenarios.map((item) => item.scenarioId)).toEqual([
        'card:fb-card-a',
        'card:fb-card-b',
        'card:fb-card-c',
      ]);

      const cardA = scenarios[0];
      expect(cardA).toMatchObject({
        bookId: 'card-only-pack',
        bookTitle: '卡片兜底之书',
        title: '先写问题',
        context: '先写下三个问题，再读正文。',
        // commonPitfall 首句（含中文句号）。
        opponentOpening: '从第一页逐字读。',
        goal: '今晚写下三个问题。',
        relatedCardId: 'fb-card-a',
        sortOrder: 0,
      });
      expect(cardA?.rubric).toEqual(['先写下三个问题，再读正文。', '今晚写下三个问题。']);

      const cardB = scenarios[1];
      expect(cardB).toMatchObject({
        // 无 commonPitfall → 取 frontTrigger。
        opponentOpening: '读完一章觉得懂了的时候',
        // 无 actionStep → 固定兜底文案。
        goal: '结合书中观点，在三轮对话里回应对方并给出可落地的做法。',
      });
      expect(cardB?.rubric).toEqual(['合上书复述一遍，卡住的地方就是缺口。']);

      const cardC = scenarios[2];
      // 有 commonPitfall 且 rubric 首项与 cardA 重复时，按卡内顺序保序去重。
      expect(cardC?.rubric).toEqual(['先写问题，再读正文。', '把两张卡的差异写成一句话。']);

      // 示范书都有剧本，兜底不应污染它们。
      const all = await listRoleplayScenarios(driver);
      expect(all.filter((item) => item.source === 'card_fallback')).toHaveLength(3);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* C. 作用域书目计数                                                    */
/* ------------------------------------------------------------------ */

describe('C. 作用域书目计数', () => {
  it('scenarioCount 反映活跃剧本数，只有剧本的书也进入作用域列表', async () => {
    const driver = await openDemoDriver();
    try {
      await upsertBookPack(driver, buildScenarioOnlyPack('scenario-only-pack'), {
        sourceType: 'demo_pack',
        nowMs: 3000,
      });
      await upsertBookPack(driver, buildCardOnlyPack('card-only-pack'), {
        sourceType: 'demo_pack',
        nowMs: 4000,
      });

      const books = await listPracticeScopeBooks(driver);
      const byId = new Map(books.map((book) => [book.bookId, book]));

      const only = byId.get('scenario-only-pack');
      expect(only, '只有剧本的书必须进入作用域列表').toBeDefined();
      expect(only).toMatchObject({ cardCount: 0, questionCount: 0, scenarioCount: 1 });

      const cardOnly = byId.get('card-only-pack');
      expect(cardOnly).toMatchObject({ cardCount: 3, questionCount: 0, scenarioCount: 0 });

      for (const bookId of ['demo-shan-yue-ji', 'demo-bei-ying', 'demo-active-reading']) {
        const row = await driver.getFirst<{ n: number }>(
          'SELECT COUNT(*) AS n FROM roleplay_scenarios WHERE book_id = ? AND archived = 0',
          [bookId],
        );
        expect(byId.get(bookId)?.scenarioCount).toBe(row?.n ?? 0);
        expect(row?.n ?? 0).toBe(2);
      }
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* D. 完整 3 轮原子落库                                                 */
/* ------------------------------------------------------------------ */

describe('D. 完整 3 轮原子落库', () => {
  it('复盘行与 roleplay_completed 事件单事务同时落盘且可离线读回', async () => {
    const driver = await openDemoDriver();
    try {
      const transcript = fullTranscript();
      const saved = await completeRoleplaySession(driver, {
        bookId: 'demo-bei-ying',
        scenarioId: 'rp-beiying-platform',
        score: 8,
        highlight: '  先接住对方的累，再给最小行动。  ',
        improvement: '  下次把行动拆到 3 分钟以内。  ',
        transcript,
        localDate: '2026-12-14',
        nowMs: 5000,
      });

      const rows = await summaryRows(driver);
      expect(rows).toHaveLength(1);
      const row = rows[0];
      expect(row).toMatchObject({
        book_id: 'demo-bei-ying',
        scenario_id: 'rp-beiying-platform',
        turns: 3,
        score: 8,
        highlight_feedback: '先接住对方的累，再给最小行动。',
        improvement_tip: '下次把行动拆到 3 分钟以内。',
        local_date: '2026-12-14',
        created_at_ms: 5000,
      });
      const persisted = JSON.parse(row?.transcript_json ?? '[]') as RoleplayMessage[];
      expect(persisted).toHaveLength(6);
      expect(persisted).toEqual(transcript.map((m) => ({ role: m.role, content: m.content.trim() })));

      const events = await outboxRows(driver);
      expect(events).toHaveLength(1);
      const event = events[0];
      expect(event?.event_type).toBe('roleplay_completed');
      const payload = JSON.parse(event?.payload_json ?? '{}') as Record<string, unknown>;
      // payload 键集合必须恰好四键（strictObject）。
      expect(Object.keys(payload).sort()).toEqual(['bookId', 'scenarioId', 'score', 'turns']);
      expect(payload).toEqual({
        bookId: 'demo-bei-ying',
        scenarioId: 'rp-beiying-platform',
        turns: 3,
        score: 8,
      });
      const parsedEvent = syncEventSchema.parse({
        clientEventId: event?.client_event_id,
        schemaVersion: event?.schema_version,
        localDate: event?.local_date,
        historical: event?.historical === 1,
        type: event?.event_type,
        payload,
      });
      expect(parsedEvent.type).toBe('roleplay_completed');

      const summaries = await listRoleplaySummaries(driver);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        clientEventId: saved.clientEventId,
        localSeq: saved.localSeq,
        bookId: 'demo-bei-ying',
        bookTitle: '背影',
        scenarioId: 'rp-beiying-platform',
        scenarioTitle: '月台上的告别',
        turns: 3,
        score: 8,
        highlight: '先接住对方的累，再给最小行动。',
        improvement: '下次把行动拆到 3 分钟以内。',
        localDate: '2026-12-14',
        createdAtMs: 5000,
      });
      expect(summaries[0]?.transcript).toHaveLength(6);

      // scopeBookId 过滤：其他书读不到这张卡，本书能读到。
      expect(await listRoleplaySummaries(driver, { scopeBookId: 'demo-shan-yue-ji' })).toHaveLength(0);
      expect(
        await listRoleplaySummaries(driver, { scopeBookId: 'demo-bei-ying' }),
      ).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });

  it('知识卡兜底情境落库时 scenarioTitle 取自 knowledge_cards', async () => {
    const driver = await openNodeSqliteTestDriver();
    try {
      await runLocalMigrations(driver);
      await upsertBookPack(driver, buildCardOnlyPack('card-only-pack'), {
        sourceType: 'demo_pack',
        nowMs: 1000,
      });
      const saved = await completeRoleplaySession(driver, {
        bookId: 'card-only-pack',
        scenarioId: 'card:fb-card-a',
        turns: 3,
        score: 6,
        highlight: '先问清了卡点。',
        improvement: '下次把问题收敛到一个。',
        transcript: fullTranscript(),
        localDate: '2026-12-14',
        nowMs: 6000,
      });
      expect(saved.scenarioTitle).toBe('先写问题');
      expect(saved.bookTitle).toBe('卡片兜底之书');

      const summaries = await listRoleplaySummaries(driver);
      expect(summaries[0]?.scenarioTitle).toBe('先写问题');
    } finally {
      await driver.close();
    }
  });

  it('归档后的原书 / 剧本仍保留展示标题（不吞历史卡）', async () => {
    const driver = await openDemoDriver();
    try {
      await completeRoleplaySession(driver, {
        bookId: 'demo-shan-yue-ji',
        scenarioId: 'rp-shanyue-clerk',
        score: 9,
        highlight: '先承认风险。',
        improvement: '替代路线要更具体。',
        transcript: fullTranscript(),
        localDate: '2026-12-14',
        nowMs: 7000,
      });
      await driver.run("UPDATE books SET archived = 1 WHERE id = 'demo-shan-yue-ji'");
      const summaries = await listRoleplaySummaries(driver);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.bookTitle).toBe('山月记');
      expect(summaries[0]?.scenarioTitle).toBe('劝御史绕路');
    } finally {
      await driver.close();
    }
  });

  it('transcript_json 损坏的行回空数组，不阻断其他行', async () => {
    const driver = await openDemoDriver();
    try {
      await completeRoleplaySession(driver, {
        bookId: 'demo-bei-ying',
        scenarioId: 'rp-beiying-platform',
        score: 5,
        highlight: '守住了节奏。',
        improvement: '对方情绪还要接得更稳。',
        transcript: fullTranscript(),
        localDate: '2026-12-14',
        nowMs: 8000,
      });
      await driver.run("UPDATE roleplay_summaries SET transcript_json = 'not-json'");
      const summaries = await listRoleplaySummaries(driver);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]?.transcript).toEqual([]);
      expect(summaries[0]?.score).toBe(5);
    } finally {
      await driver.close();
    }
  });

  it('limit 默认 20、上限 100、非法值回落 20', async () => {
    const driver = await openDemoDriver();
    try {
      for (let i = 0; i < 25; i += 1) {
        await completeRoleplaySession(driver, {
          bookId: 'demo-bei-ying',
          scenarioId: 'rp-beiying-platform',
          score: i % 11,
          highlight: `亮点 ${i}`,
          improvement: `改进 ${i}`,
          transcript: fullTranscript(),
          localDate: '2026-12-14',
          nowMs: 9000 + i,
        });
      }
      expect(await listRoleplaySummaries(driver)).toHaveLength(20);
      expect(await listRoleplaySummaries(driver, { limit: 100 })).toHaveLength(25);
      expect(await listRoleplaySummaries(driver, { limit: 0 })).toHaveLength(20);
      expect(await listRoleplaySummaries(driver, { limit: -1 })).toHaveLength(20);
      expect(await listRoleplaySummaries(driver, { limit: 3 })).toHaveLength(3);
      // created_at_ms DESC 排序。
      const ordered = await listRoleplaySummaries(driver, { limit: 5 });
      expect(ordered.map((item) => item.createdAtMs)).toEqual([
        9024, 9023, 9022, 9021, 9020,
      ]);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* E. 非法输入零脏事件                                                  */
/* ------------------------------------------------------------------ */

describe('E. 非法输入零脏事件', () => {
  it('六类非法入参全部事务前拒绝，两表均 0 行', async () => {
    const driver = await openDemoDriver();
    try {
      const base = {
        bookId: 'demo-bei-ying',
        scenarioId: 'rp-beiying-platform',
        score: 8,
        highlight: '亮点',
        improvement: '改进',
        transcript: fullTranscript(),
        localDate: '2026-12-14',
        nowMs: 5000,
      };

      const invalidInputs: readonly { readonly name: string; readonly input: unknown }[] = [
        { name: 'turns=2', input: { ...base, turns: 2 } },
        { name: 'turns=4（只跑 3 轮却上报 4 轮）', input: { ...base, turns: 4 } },
        {
          name: '残缺 transcript',
          input: { ...base, transcript: fullTranscript().slice(0, 3) },
        },
        {
          name: 'transcript 多出第 7 条',
          input: {
            ...base,
            transcript: [...fullTranscript(), { role: 'opponent', content: '再多说一句。' }],
          },
        },
        { name: 'score=11', input: { ...base, score: 11 } },
        { name: 'score=-1', input: { ...base, score: -1 } },
        { name: 'score=8.5', input: { ...base, score: 8.5 } },
        { name: '空 highlight', input: { ...base, highlight: '   ' } },
        { name: '空 improvement', input: { ...base, improvement: '  ' } },
        { name: '非法 localDate', input: { ...base, localDate: '2026-02-30' } },
        { name: '非日期形状 localDate', input: { ...base, localDate: '2026-2-30' } },
        {
          name: '首条为 user',
          input: {
            ...base,
            transcript: [
              { role: 'user', content: '我先说。' },
              ...fullTranscript().slice(1),
            ],
          },
        },
        {
          name: 'transcript 含空白内容',
          input: {
            ...base,
            transcript: fullTranscript().map((message, index) =>
              index === 3 ? { role: message.role, content: '   ' } : message,
            ),
          },
        },
        {
          name: 'transcript 含非法角色',
          input: {
            ...base,
            transcript: fullTranscript().map((message, index) =>
              index === 2 ? { role: 'narrator', content: message.content } : message,
            ),
          },
        },
      ];

      for (const { name, input } of invalidInputs) {
        await expect(
          completeRoleplaySession(driver, input as Parameters<typeof completeRoleplaySession>[1]),
          name,
        ).rejects.toThrow();
      }

      expect(await summaryRows(driver)).toHaveLength(0);
      expect(await outboxRows(driver)).toHaveLength(0);
      expect(await countRoleplayEvents(driver)).toBe(0);
    } finally {
      await driver.close();
    }
  });

  it('turns 与 transcript 中 user 条数不一致时拒绝', async () => {
    const driver = await openDemoDriver();
    try {
      await expect(
        completeRoleplaySession(driver, {
          bookId: 'demo-bei-ying',
          scenarioId: 'rp-beiying-platform',
          turns: 4,
          score: 8,
          highlight: '亮点',
          improvement: '改进',
          transcript: fullTranscript(),
          localDate: '2026-12-14',
        }),
      ).rejects.toThrow();
      expect(await summaryRows(driver)).toHaveLength(0);
      expect(await outboxRows(driver)).toHaveLength(0);
    } finally {
      await driver.close();
    }
  });

  it('先复盘后中途退出：第 1 / 2 轮不落库，只有第 3 轮完成才有 1 行', async () => {
    const driver = await openDemoDriver();
    try {
      // 第 1 轮结束、第 2 轮结束都只有内存态，库里必须保持 0 行。
      expect(await summaryRows(driver)).toHaveLength(0);
      expect(await countRoleplayEvents(driver)).toBe(0);

      // 第 3 轮完成 → 恰好 1 行复盘 + 1 条事件。
      await completeRoleplaySession(driver, {
        bookId: 'demo-bei-ying',
        scenarioId: 'rp-beiying-platform',
        score: 9,
        highlight: '亮点',
        improvement: '改进',
        transcript: fullTranscript(),
        localDate: '2026-12-14',
        nowMs: 6000,
      });
      expect(await summaryRows(driver)).toHaveLength(1);
      expect(await countRoleplayEvents(driver)).toBe(1);
    } finally {
      await driver.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* F. 事务内失败整体回滚                                                */
/* ------------------------------------------------------------------ */

describe('F. 事务内失败整体回滚', () => {
  it('插入复盘行时 RAISE(ABORT) → 复盘行与 outbox 同时 0 新增', async () => {
    const driver = await openDemoDriver();
    try {
      await driver.run(
        `CREATE TRIGGER boom_roleplay_summaries
         BEFORE INSERT ON roleplay_summaries
         BEGIN
           SELECT RAISE(ABORT, 'boom');
         END`,
      );
      await expect(
        completeRoleplaySession(driver, {
          bookId: 'demo-bei-ying',
          scenarioId: 'rp-beiying-platform',
          score: 7,
          highlight: '亮点',
          improvement: '改进',
          transcript: fullTranscript(),
          localDate: '2026-12-14',
          nowMs: 5000,
        }),
      ).rejects.toThrow(/boom/);

      expect(await summaryRows(driver)).toHaveLength(0);
      expect(await outboxRows(driver)).toHaveLength(0);
      expect(await countRoleplayEvents(driver)).toBe(0);

      await driver.run('DROP TRIGGER boom_roleplay_summaries');
      // 恢复后同一入参可正常落库（证明只是回滚而非污染）。
      await completeRoleplaySession(driver, {
        bookId: 'demo-bei-ying',
        scenarioId: 'rp-beiying-platform',
        score: 7,
        highlight: '亮点',
        improvement: '改进',
        transcript: fullTranscript(),
        localDate: '2026-12-14',
        nowMs: 5000,
      });
      expect(await summaryRows(driver)).toHaveLength(1);
      expect(await outboxRows(driver)).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });
});
