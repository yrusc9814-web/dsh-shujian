/**
 * VAN-243 段落伴读服务层测试（真实 `node:sqlite` + 注入式 fetch）。
 *
 * 覆盖验收 AC：
 * 1. 未配置 Key：**fetch 调用次数严格为 0**，返回 `ai.key_missing` 原文案；
 * 2. 上下文裁剪：前后相邻段拼接、越界 / 空白过滤、超长安全截断、单段返回 undefined；
 * 3. 成功链路：请求体携带 bookTitle / chapterTitle / selectedPassage / surroundingContext，
 *    单段章节省略 surroundingContext 也不触发 ai.parse_failed；
 * 4. 401 / 超时 / 断网 → 脱敏文案，返回值与安全日志零 Key 泄露；
 * 5. 一键收藏：`noteSource: 'ai_companion'` 不覆盖用户原想法，outbox 事件含合并 note。
 */
import { describe, expect, it, vi } from 'vitest';
import { getErrorCopy } from '@glint/core';
import type { AiFetchLike, AiFetchResponse } from '@glint/core';

import {
  askReaderPassageCompanion,
  buildSurroundingContext,
  formatCompanionNoteBody,
} from '../passage-companion';
import type { SecretKeyValueStore } from '../ai-config-store';
import { saveAiSettings } from '../ai-config-store';
import { upsertParagraphHighlight } from '../../db/highlight-store';
import { runLocalMigrations } from '../../db/migrations';
import { upsertBookPack } from '../../db/book-pack-store';
import type { SqliteDriver } from '../../db/driver';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';

const LOCAL_DATE = '2026-12-13';
/** 测试用密钥（假值，仅用于断言不泄露）。 */
const TEST_SECRET = 'sk-live-super-secret-998877';

/** 内存密钥库。 */
function createMemorySecretStore(): SecretKeyValueStore & { readonly map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    async getSecret(key: string): Promise<string | null> {
      return map.get(key) ?? null;
    },
    async setSecret(key: string, value: string): Promise<void> {
      map.set(key, value);
    },
    async deleteSecret(key: string): Promise<void> {
      map.delete(key);
    },
  };
}

/** 合法 OpenAI 兼容响应（模型回复里是一段 JSON）。 */
function openAiResponse(payload: { answer: string; keyTakeaway?: string }): AiFetchResponse {
  return {
    status: 200,
    async text(): Promise<string> {
      return JSON.stringify({
        choices: [{ message: { content: JSON.stringify(payload) } }],
      });
    },
  };
}

/** 解析 fetch 收到的请求体（JSON）。 */
function readBody(init: { readonly body: string }): {
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly model: string;
} {
  return JSON.parse(init.body) as {
    readonly messages: readonly { readonly role: string; readonly content: string }[];
    readonly model: string;
  };
}

/** 取用户提示词（第二条 message）。 */
function userPrompt(init: { readonly body: string }): string {
  return readBody(init).messages[1]?.content ?? '';
}

interface Fixture {
  readonly driver: SqliteDriver;
  readonly bookId: string;
}

/** 导入一个 2 章书包：第 1 章 3 段、第 2 章 1 段（用于单段章节场景）。 */
async function openPackFixture(): Promise<Fixture> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  const result = await upsertBookPack(
    driver,
    {
      schemaVersion: '1.0',
      packId: 'ai-pack',
      packVersion: 1,
      book: {
        title: '山月记',
        author: '中岛敦',
        kind: 'literary',
        cover: { hue: 'leaf', motif: 'stacked_bars' },
      },
      chapters: [
        {
          id: 'ai-ch-1',
          index: 0,
          title: '第一章 山月',
          paragraphs: [
            '陇西的李征，少年时才气过人。',
            '他自恃甚高，不肯与俗人为伍，终于弃官而去。',
            '一年之后，他在路上遇见了旧友。',
          ],
        },
        {
          id: 'ai-ch-2',
          index: 1,
          title: '第二章 独白',
          paragraphs: ['我深怕自己本非美玉，故而不敢加以刻苦琢磨。'],
        },
      ],
      questions: [],
    },
    { sourceType: 'demo_pack', nowMs: 1_000 },
  );
  return { driver, bookId: result.bookId };
}

/** 已配置有效 Key 的 fixture。 */
async function withKey(fixture: Fixture): Promise<SecretKeyValueStore> {
  const secretStore = createMemorySecretStore();
  await saveAiSettings(fixture.driver, secretStore, {
    provider: 'openai_compatible',
    apiKey: TEST_SECRET,
  });
  return secretStore;
}

describe('buildSurroundingContext：上下文裁剪', () => {
  const paragraphs = ['第一段。', '第二段。', '第三段。'];

  it('取前后相邻段，用换行拼接', () => {
    expect(buildSurroundingContext(paragraphs, 1)).toBe('第一段。\n第三段。');
  });

  it('首段只有后一段，末段只有前一段', () => {
    expect(buildSurroundingContext(paragraphs, 0)).toBe('第二段。');
    expect(buildSurroundingContext(paragraphs, 2)).toBe('第二段。');
  });

  it('单段章节返回 undefined（调用方据此省略属性）', () => {
    expect(buildSurroundingContext(['只有一段。'], 0)).toBeUndefined();
  });

  it('过滤空白段与越界索引', () => {
    expect(buildSurroundingContext(['   ', '中间。', ''], 1)).toBeUndefined();
    expect(buildSurroundingContext(paragraphs, -1)).toBeUndefined();
    expect(buildSurroundingContext(paragraphs, 9)).toBeUndefined();
  });

  it('超长时按预算截断，且不切断代理对', () => {
    const long = String.fromCodePoint(0x20bb7).repeat(400);
    const result = buildSurroundingContext(['前面', long], 0, 10);
    expect(result).toBeDefined();
    expect(Array.from(result ?? '').length).toBeLessThanOrEqual(10);
    // 截断后不应留下半个代理对（孤立代理项）。
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/u.test(result ?? '')).toBe(false);
  });

  it('非正数 / 非有限预算回落到默认 600', () => {
    const long = '字'.repeat(1_000);
    const result = buildSurroundingContext([long], 1, Number.NaN);
    expect(result).toBeDefined();
    expect((result ?? '').length).toBeLessThanOrEqual(600);
    expect(buildSurroundingContext([long], 1, -5)?.length).toBeLessThanOrEqual(600);
  });
});

describe('askReaderPassageCompanion：未配置 Key 铁律', () => {
  it('未存 Key 时 fetch 严格 0 次，返回 ai.key_missing 原文案', async () => {
    const fixture = await openPackFixture();
    const secretStore = createMemorySecretStore();
    const fetchSpy = vi.fn();
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        chapterTitle: '第一章 山月',
        selectedPassage: '他自恃甚高，不肯与俗人为伍，终于弃官而去。',
        question: '这段话的核心意思是什么？',
        fetch: fetchSpy as unknown as AiFetchLike,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.key_missing');
      expect(outcome.copy).toEqual(getErrorCopy('ai.key_missing'));
      expect(outcome.retryable).toBe(false);
    } finally {
      await fixture.driver.close();
    }
  });

  it('只有空白 Key 时同样 0 次网络请求', async () => {
    const fixture = await openPackFixture();
    const secretStore = createMemorySecretStore();
    const fetchSpy = vi.fn();
    try {
      await saveAiSettings(fixture.driver, secretStore, { apiKey: '   ' });
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        selectedPassage: '文本。',
        question: '问题？',
        fetch: fetchSpy as unknown as AiFetchLike,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(outcome.ok).toBe(false);
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('askReaderPassageCompanion：成功链路', () => {
  it('请求体携带书名 / 章名 / 选中段 / 相邻上下文，并返回 answer + keyTakeaway', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const seen: string[] = [];
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      seen.push(init.body);
      return openAiResponse({
        answer: '作者借月夜自白道出进退两难。',
        keyTakeaway: '承认平凡比逃避打磨更需要勇气。',
      });
    });
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        chapterTitle: '第一章 山月',
        selectedPassage: '他自恃甚高，不肯与俗人为伍，终于弃官而去。',
        question: '这段话的核心意思是什么？',
        surroundingContext: buildSurroundingContext(
          ['陇西的李征，少年时才气过人。', '他自恃甚高，不肯与俗人为伍，终于弃官而去。', '一年之后，他在路上遇见了旧友。'],
          1,
        ),
        fetch: fetchSpy as unknown as AiFetchLike,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({
        ok: true,
        answer: '作者借月夜自白道出进退两难。',
        keyTakeaway: '承认平凡比逃避打磨更需要勇气。',
      });

      const prompt = userPrompt({ body: seen[0] ?? '{}' });
      expect(prompt).toContain('书目：《山月记》');
      expect(prompt).toContain('章节：《第一章 山月》');
      expect(prompt).toContain('选中段落：他自恃甚高，不肯与俗人为伍，终于弃官而去。');
      expect(prompt).toContain('上下文：陇西的李征，少年时才气过人。');
      expect(prompt).toContain('一年之后，他在路上遇见了旧友。');
      expect(prompt).toContain('我的问题：这段话的核心意思是什么？');
      // 密钥绝不能出现在提示词或请求体里。
      expect(prompt).not.toContain(TEST_SECRET);
      expect(seen[0]).not.toContain(TEST_SECRET);
    } finally {
      await fixture.driver.close();
    }
  });

  it('单段章节 + 空章名：省略可选属性，不触发 ai.parse_failed', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return openAiResponse({ answer: '这一段是自我剖白。' });
    });
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        chapterTitle: '   ',
        selectedPassage: '我深怕自己本非美玉，故而不敢加以刻苦琢磨。',
        question: '这句怎么理解？',
        surroundingContext: buildSurroundingContext(
          ['我深怕自己本非美玉，故而不敢加以刻苦琢磨。'],
          0,
        ),
        fetch: fetchSpy as unknown as AiFetchLike,
      });
      expect(outcome).toEqual({ ok: true, answer: '这一段是自我剖白。' });
      const prompt = userPrompt({ body: captured });
      expect(prompt).not.toContain('章节：');
      expect(prompt).not.toContain('上下文：');
    } finally {
      await fixture.driver.close();
    }
  });

  it('keyTakeaway 缺省时不返回该字段', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(async () => openAiResponse({ answer: '只有回答。' }));
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        selectedPassage: '文本。',
        question: '问题？',
        fetch: fetchSpy as unknown as AiFetchLike,
      });
      expect(outcome).toEqual({ ok: true, answer: '只有回答。' });
      expect(outcome.ok && 'keyTakeaway' in outcome).toBe(false);
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('askReaderPassageCompanion：失败脱敏', () => {
  it('HTTP 401 → ai.auth_expired，文案与安全日志零密钥泄露', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const logs: string[] = [];
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> => ({
      status: 401,
      async text(): Promise<string> {
        // 上游响应体刻意带密钥：绝不能被透传。
        return `{"error":"invalid api key ${TEST_SECRET}"}`;
      },
    }));
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        selectedPassage: '文本。',
        question: '问题？',
        fetch: fetchSpy as unknown as AiFetchLike,
        logWarn: (message) => {
          logs.push(message);
        },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.auth_expired');
      expect(outcome.copy).toEqual(getErrorCopy('ai.auth_expired'));
      expect(outcome.retryable).toBe(false);
      const serialized = JSON.stringify(outcome);
      expect(serialized).not.toContain(TEST_SECRET);
      expect(serialized).not.toContain('Bearer');
      expect(logs.join('\n')).not.toContain(TEST_SECRET);
      expect(logs[0]).toBe('[ai] provider=openai_compatible code=ai.auth_expired status=401 retryable=false');
    } finally {
      await fixture.driver.close();
    }
  });

  it('底层网络异常 message 含密钥与 URL → ai.network，返回值与日志 100% 脱敏', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const leakMessage = `Bearer ${TEST_SECRET} https://api.openai.com`;
    const logs: string[] = [];
    const fetchSpy = vi.fn(async () => {
      throw new Error(leakMessage);
    });
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        selectedPassage: '文本。',
        question: '问题？',
        fetch: fetchSpy as unknown as AiFetchLike,
        logWarn: (message) => {
          logs.push(message);
        },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      const serialized = JSON.stringify(outcome) + logs.join('\n') + outcome.copy.message;
      expect(outcome.errorCode).toBe('ai.network');
      expect(outcome.copy).toEqual(getErrorCopy('ai.network'));
      expect(serialized).not.toContain(TEST_SECRET);
      expect(serialized).not.toContain('Bearer');
      expect(serialized).not.toContain('api.openai.com');
      // 底层 reject 已被核心客户端收敛成静态 `AiClientError`，日志只保留错误码与状态。
      expect(logs[0]).toBe(
        '[ai] provider=openai_compatible code=ai.network status=- retryable=true',
      );
      expect(logs[0]).not.toContain('undefined');
    } finally {
      await fixture.driver.close();
    }
  });

  it('请求挂起超时 → ai.timeout，可重试', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(
      async () =>
        new Promise<AiFetchResponse>(() => {
          // 永不 resolve，交给核心客户端超时竞速。
        }),
    );
    try {
      const started = Date.now();
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        selectedPassage: '文本。',
        question: '问题？',
        fetch: fetchSpy as unknown as AiFetchLike,
        timeoutMs: 20,
      });
      const elapsed = Date.now() - started;
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.timeout');
      expect(outcome.copy).toEqual(getErrorCopy('ai.timeout'));
      expect(outcome.retryable).toBe(true);
      expect(elapsed).toBeLessThan(3_000);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.driver.close();
    }
  });

  it('外部取消信号已 aborted → ai.timeout 且不发送任何请求', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        selectedPassage: '文本。',
        question: '问题？',
        fetch: fetchSpy as unknown as AiFetchLike,
        signal: { aborted: true },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.timeout');
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    } finally {
      await fixture.driver.close();
    }
  });

  it('非 AiClientError 统一归为 ai.network', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(async () => {
      // 同步 throw 一个字符串（非 Error）。
      throw 'boom';
    });
    try {
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        selectedPassage: '文本。',
        question: '问题？',
        fetch: fetchSpy as unknown as AiFetchLike,
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.network');
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('formatCompanionNoteBody：本章想法正文', () => {
  it('包含问题、回答与关键收获，无多余 Markdown', () => {
    const body = formatCompanionNoteBody(
      { answer: '作者借月夜自白道出进退两难。', keyTakeaway: '承认平凡比逃避打磨更需要勇气。' },
      '这段话的核心意思是什么？',
    );
    expect(body).toBe(
      [
        '问：这段话的核心意思是什么？',
        '伴读：作者借月夜自白道出进退两难。',
        '关键收获：承认平凡比逃避打磨更需要勇气。',
      ].join('\n'),
    );
  });

  it('无问题 / 无关键收获时只留回答一行', () => {
    expect(formatCompanionNoteBody({ answer: '只有回答。' })).toBe('伴读：只有回答。');
    expect(formatCompanionNoteBody({ answer: '只有回答。' }, '   ')).toBe('伴读：只有回答。');
  });
});

describe('一键收藏为本章想法：ai_companion 槽位不覆盖用户原想法', () => {
  it('用户想法与伴读想法并存，outbox 合并 note', async () => {
    const fixture = await openPackFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(async () =>
      openAiResponse({
        answer: '作者借月夜自白道出进退两难。',
        keyTakeaway: '承认平凡比逃避打磨更需要勇气。',
      }),
    );
    try {
      const quote = '他自恃甚高，不肯与俗人为伍，终于弃官而去。';
      const userNote = '我自己读到这句很触动';
      // 1) 用户先写自己的想法。
      const userResult = await upsertParagraphHighlight(fixture.driver, {
        bookId: fixture.bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote,
        note: userNote,
        localDate: LOCAL_DATE,
        nowMs: 2_000,
      });
      expect(userResult.notes).toEqual([
        expect.objectContaining({ source: 'user', body: userNote }),
      ]);

      // 2) 调伴读并收藏为 ai_companion。
      const outcome = await askReaderPassageCompanion({
        driver: fixture.driver,
        secretStore,
        bookTitle: '山月记',
        chapterTitle: '第一章 山月',
        selectedPassage: quote,
        question: '这段话的核心意思是什么？',
        surroundingContext: buildSurroundingContext(
          ['陇西的李征，少年时才气过人。', quote, '一年之后，他在路上遇见了旧友。'],
          1,
        ),
        fetch: fetchSpy as unknown as AiFetchLike,
      });
      expect(outcome.ok).toBe(true);

      const noteBody = formatCompanionNoteBody(
        outcome.ok ? { answer: outcome.answer, keyTakeaway: outcome.keyTakeaway ?? '' } : { answer: '' },
        '这段话的核心意思是什么？',
      );
      const aiResult = await upsertParagraphHighlight(fixture.driver, {
        bookId: fixture.bookId,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote,
        note: noteBody,
        noteSource: 'ai_companion',
        isFavorite: userResult.isFavorite,
        sharedToClub: userResult.sharedToClub,
        highlightId: userResult.highlightId,
        localDate: LOCAL_DATE,
        nowMs: 3_000,
      });

      // 3) 同一段划线：两条活跃批注并存，用户原想法未被覆盖。
      const sources = aiResult.notes.map((note) => note.source).sort();
      expect(sources).toEqual(['ai_companion', 'user']);
      expect(aiResult.notes.find((note) => note.source === 'user')?.body).toBe(userNote);
      expect(aiResult.notes.find((note) => note.source === 'ai_companion')?.body).toBe(noteBody);
      expect(aiResult.noteSummary).toBe(`${userNote}\n\n${noteBody}`);

      // 4) outbox 最新一条 highlight_upsert 事件包含合并后的 note。
      const events = await fixture.driver.getAll<{ event_type: string; payload_json: string }>(
        'SELECT event_type, payload_json FROM sync_outbox ORDER BY local_seq ASC',
      );
      const upserts = events.filter((event) => event.event_type === 'highlight_upsert');
      expect(upserts.length).toBeGreaterThanOrEqual(2);
      const last = upserts[upserts.length - 1];
      const payload = JSON.parse(last?.payload_json ?? '{}') as { note?: string };
      expect(payload.note).toBe(`${userNote}\n\n${noteBody}`);
      expect(last?.payload_json).not.toContain(TEST_SECRET);
    } finally {
      await fixture.driver.close();
    }
  });
});
