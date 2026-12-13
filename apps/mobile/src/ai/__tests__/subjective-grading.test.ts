/**
 * VAN-245 主观题 AI 简评服务层测试（真实 `node:sqlite` + 注入式 fetch）。
 *
 * 覆盖验收 AC：
 * 1. 未配置 Key / 空白 Key：**fetch 调用次数严格为 0**，返回 `ai.key_missing` 原文案；
 * 2. 成功链路：请求体携带题干 / 参考答案 / 全部评分细则 / 原书引文 / 用户作答；
 * 3. 空 rubric 兜底：回退参考答案或去空白条目，不触发 ai.parse_failed；
 * 4. 401 / 断网 → 脱敏文案，返回值与安全日志零密钥泄露；
 * 5. 空题干 / 空作答 → 前置短路（fetch 0 次）返回 ai.parse_failed；
 * 6. 模型回复非 JSON → ai.parse_failed 且日志脱敏。
 */
import { describe, expect, it, vi } from 'vitest';
import { getErrorCopy } from '@glint/core';
import type { AiFetchLike, AiFetchResponse } from '@glint/core';

import { gradeReaderSubjectiveAnswer } from '../subjective-grading';
import type { SecretKeyValueStore } from '../ai-config-store';
import { saveAiSettings } from '../ai-config-store';
import { runLocalMigrations } from '../../db/migrations';
import type { SqliteDriver } from '../../db/driver';
import { openNodeSqliteTestDriver } from '../../db/__tests__/node-sqlite-driver';

/** 测试用密钥（假值字面量，仅用于断言不泄露）。 */
const TEST_SECRET = 'sk-live-super-secret-998877';

/** 内存密钥库。 */
function createMemorySecretStore(): SecretKeyValueStore {
  const map = new Map<string, string>();
  return {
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

/** 合法主观题评分响应（模型回复里是一段评分 JSON）。 */
function gradeResponse(payload: {
  readonly score: number;
  readonly passed: boolean;
  readonly feedback: string;
  readonly strengths: readonly string[];
  readonly gaps: readonly string[];
}): AiFetchResponse {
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
}

/** 打开一个跑过本地迁移的内存库。 */
async function openFixture(): Promise<Fixture> {
  const driver = await openNodeSqliteTestDriver(':memory:');
  await runLocalMigrations(driver);
  return { driver };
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

/** 标准合法入参。 */
function baseOptions(secretStore: SecretKeyValueStore, driver: SqliteDriver, fetch: AiFetchLike) {
  return {
    driver,
    secretStore,
    questionPrompt: '作者用「深怕自己本非美玉」想表达什么？',
    referenceAnswer: '承认平凡的勇气比逃避更可贵。',
    rubric: ['指出比喻', '联系弃官经历', '给出自己的理解'],
    evidenceQuote: '我深怕自己本非美玉，故而不敢加以刻苦琢磨。',
    userAnswer: '作者害怕自己不是美玉，所以不敢打磨，是一种自我逃避。',
    fetch,
  } as const;
}

describe('gradeReaderSubjectiveAnswer：未配置 Key 铁律', () => {
  it('未存 Key 时 fetch 严格 0 次，返回 ai.key_missing 原文案', async () => {
    const fixture = await openFixture();
    const secretStore = createMemorySecretStore();
    const fetchSpy = vi.fn();
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('key_missing');
      expect(outcome.errorCode).toBe('ai.key_missing');
      expect(outcome.copy).toEqual(getErrorCopy('ai.key_missing'));
      expect(outcome.retryable).toBe(false);
    } finally {
      await fixture.driver.close();
    }
  });

  it('只有空白 Key 时同样 0 次网络请求', async () => {
    const fixture = await openFixture();
    const secretStore = createMemorySecretStore();
    const fetchSpy = vi.fn();
    try {
      await saveAiSettings(fixture.driver, secretStore, { apiKey: '   ' });
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('key_missing');
      expect(outcome.errorCode).toBe('ai.key_missing');
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('gradeReaderSubjectiveAnswer：成功链路', () => {
  it('请求体携带题干 / 参考答案 / 全部评分细则 / 引文 / 作答，返回五字段', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return gradeResponse({
        score: 8,
        passed: true,
        feedback: '抓住自我逃避的核心，结合经历展开。',
        strengths: ['点出比喻含义'],
        gaps: ['可再引用原文一句'],
      });
    });
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({
        ok: true,
        score: 8,
        passed: true,
        feedback: '抓住自我逃避的核心，结合经历展开。',
        strengths: ['点出比喻含义'],
        gaps: ['可再引用原文一句'],
      });

      const prompt = userPrompt({ body: captured });
      expect(prompt).toContain('题目：作者用「深怕自己本非美玉」想表达什么？');
      expect(prompt).toContain('参考答案：承认平凡的勇气比逃避更可贵。');
      expect(prompt).toContain('1. 指出比喻');
      expect(prompt).toContain('2. 联系弃官经历');
      expect(prompt).toContain('3. 给出自己的理解');
      expect(prompt).toContain('原文依据：我深怕自己本非美玉，故而不敢加以刻苦琢磨。');
      expect(prompt).toContain('作答：作者害怕自己不是美玉，所以不敢打磨，是一种自我逃避。');
      // 密钥绝不能出现在提示词或请求体里。
      expect(prompt).not.toContain(TEST_SECRET);
      expect(captured).not.toContain(TEST_SECRET);
    } finally {
      await fixture.driver.close();
    }
  });

  it('空 rubric：回退为参考答案，不触发 ai.parse_failed', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return gradeResponse({
        score: 7,
        passed: true,
        feedback: '基本达意。',
        strengths: ['理解正确'],
        gaps: [],
      });
    });
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        rubric: [],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        throw new Error('unreachable');
      }
      const prompt = userPrompt({ body: captured });
      // rubric 段落里唯一条目就是参考答案原文。
      expect(prompt).toContain('评分细则：\n1. 承认平凡的勇气比逃避更可贵。');
    } finally {
      await fixture.driver.close();
    }
  });

  it('rubric 全空白条目：去空白后只剩有效条目，不产生空行', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return gradeResponse({
        score: 6,
        passed: false,
        feedback: '只点出比喻，未展开。',
        strengths: ['点出比喻'],
        gaps: ['未联系经历'],
      });
    });
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        rubric: ['  ', '  指出比喻  '],
      });
      expect(outcome.ok).toBe(true);
      const prompt = userPrompt({ body: captured });
      // 只含去空白后的条目；空白条目不会留下空行。
      expect(prompt).toContain('评分细则：\n1. 指出比喻');
      expect(prompt).toContain('1. 指出比喻\n');
      expect(prompt).not.toContain('1. \n');
      expect(prompt).not.toContain('2. ');
    } finally {
      await fixture.driver.close();
    }
  });

  it('score < 7 且 passed 一致时正常透传', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> =>
      gradeResponse({
        score: 5,
        passed: false,
        feedback: '要点不全。',
        strengths: ['有引用'],
        gaps: ['论述薄弱'],
      }),
    );
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.score).toBe(5);
      expect(outcome.passed).toBe(false);
    } finally {
      await fixture.driver.close();
    }
  });

  it('模型返回 passed 与 score >= 7 不一致 → 核心 superRefine 判 ai.parse_failed', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> =>
      gradeResponse({
        score: 5,
        passed: true,
        feedback: '要点不全。',
        strengths: ['有引用'],
        gaps: ['论述薄弱'],
      }),
    );
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.parse_failed');
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('gradeReaderSubjectiveAnswer：失败脱敏', () => {
  it('HTTP 401 → ai.auth_expired，返回值与安全日志零密钥泄露', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const logs: string[] = [];
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> => ({
      status: 401,
      async text(): Promise<string> {
        // 上游响应体刻意带 Authorization 头内容：绝不能被透传。
        return `{"error":"invalid api key Authorization: Bearer ${TEST_SECRET}"}`;
      },
    }));
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        logWarn: (message) => {
          logs.push(message);
        },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('error');
      expect(outcome.errorCode).toBe('ai.auth_expired');
      expect(outcome.copy).toEqual(getErrorCopy('ai.auth_expired'));
      expect(outcome.retryable).toBe(false);
      const serialized = JSON.stringify(outcome);
      expect(serialized).not.toContain(TEST_SECRET);
      expect(serialized).not.toContain('Bearer');
      expect(serialized).not.toContain('sk-');
      expect(serialized).not.toContain('api.openai.com');
      for (const message of logs) {
        expect(message).toMatch(/^\[ai\] provider=.* code=.* status=.* retryable=/u);
        expect(message).not.toContain(TEST_SECRET);
        expect(message).not.toContain('Bearer');
        expect(message).not.toContain('sk-');
      }
    } finally {
      await fixture.driver.close();
    }
  });

  it('底层网络异常 message 含密钥与 URL → ai.network，返回值与日志 100% 脱敏', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const leakMessage = `boom Authorization: Bearer ${TEST_SECRET}`;
    const logs: string[] = [];
    const fetchSpy = vi.fn(async () => {
      throw new Error(leakMessage);
    });
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        logWarn: (message) => {
          logs.push(message);
        },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.network');
      expect(outcome.copy).toEqual(getErrorCopy('ai.network'));
      expect(outcome.retryable).toBe(true);
      const serialized = JSON.stringify(outcome) + logs.join('\n') + outcome.copy.message;
      expect(serialized).not.toContain(TEST_SECRET);
      expect(serialized).not.toContain('Bearer');
      expect(serialized).not.toContain('sk-');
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

  it('空题干 → 前置短路 fetch 0 次，返回 ai.parse_failed', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        questionPrompt: '   ',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('error');
      expect(outcome.errorCode).toBe('ai.parse_failed');
      expect(outcome.copy).toEqual(getErrorCopy('ai.parse_failed'));
    } finally {
      await fixture.driver.close();
    }
  });

  it('空用户作答 → 前置短路 fetch 0 次，返回 ai.parse_failed', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        userAnswer: '   ',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('error');
      expect(outcome.errorCode).toBe('ai.parse_failed');
    } finally {
      await fixture.driver.close();
    }
  });

  it('模型回复非 JSON（围栏包裹坏 JSON）→ ai.parse_failed 且日志脱敏', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const logs: string[] = [];
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> => ({
      status: 200,
      async text(): Promise<string> {
        return JSON.stringify({
          choices: [{ message: { content: '```json\n{not json}\n```' } }],
        });
      },
    }));
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        logWarn: (message) => {
          logs.push(message);
        },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('error');
      expect(outcome.errorCode).toBe('ai.parse_failed');
      expect(outcome.copy).toEqual(getErrorCopy('ai.parse_failed'));
      expect(outcome.retryable).toBe(true);
      expect(logs[0]).toBe(
        '[ai] provider=openai_compatible code=ai.parse_failed status=- retryable=true',
      );
      expect(logs[0]).not.toContain(TEST_SECRET);
      expect(logs[0]).not.toContain('{not json}');
    } finally {
      await fixture.driver.close();
    }
  });

  it('参考答案为空白串：用细则首条兜底，不把空串递给核心 schema', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return gradeResponse({
        score: 7,
        passed: true,
        feedback: '覆盖到要点。',
        strengths: ['抓住了核心'],
        gaps: [],
      });
    });
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        referenceAnswer: '   ',
        rubric: ['指出比喻', '联系原书'],
      });
      expect(outcome.ok).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const prompt = userPrompt({ body: captured });
      // 参考答案行必须非空：用细则首条兜底，绝不出现「参考答案：」后面紧跟换行。
      expect(prompt).not.toMatch(/参考答案：\s*\n/);
      expect(prompt).toContain('参考答案：指出比喻');
      expect(prompt).toContain('评分细则：\n1. 指出比喻\n2. 联系原书');
    } finally {
      await fixture.driver.close();
    }
  });

  it('参考答案与 rubric 同时为空：整条兜底链生效，仍可评分', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return gradeResponse({
        score: 8,
        passed: true,
        feedback: '理解到位。',
        strengths: [],
        gaps: [],
      });
    });
    try {
      const outcome = await gradeReaderSubjectiveAnswer({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        referenceAnswer: '',
        rubric: ['  ', ''],
      });
      expect(outcome.ok).toBe(true);
      const prompt = userPrompt({ body: captured });
      // 题干非空 → 以题干作为唯一细则与参考答案兜底。
      expect(prompt).toContain('评分细则：\n1. 作者用「深怕自己本非美玉」想表达什么？');
      expect(prompt).toContain('参考答案：作者用「深怕自己本非美玉」想表达什么？');
    } finally {
      await fixture.driver.close();
    }
  });
});
