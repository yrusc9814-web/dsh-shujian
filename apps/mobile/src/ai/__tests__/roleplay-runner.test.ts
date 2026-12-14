/**
 * VAN-246 3 轮线性情境对练服务层测试（真实 `node:sqlite` + 注入式 fetch）。
 *
 * 覆盖验收 AC：
 * 1. 未配置 Key / 空白 Key：**fetch 调用次数严格为 0**，返回 `ai.key_missing` 原文案；
 * 2. 空发言 / 空白 history 条目 / 空书目 → 前置短路（fetch 0 次）返回 ai.parse_failed；
 * 3. round 1 / 2 成功解析对手回复（提示词含本轮发言与 history），round 3 成功解析复盘；
 * 4. rubric 清洗：空数组 / 全空白条目 → 提示词无「评分参考」行；非空 → 去重保序；
 * 5. 模型在 round 2 返回形状不符 JSON → ai.parse_failed；
 * 6. 401 → ai.auth_expired；网络异常 message 带密钥 → ai.network 且 100% 脱敏；
 * 7. 429 → ai.too_busy（核心映射：401/403 → auth_expired、429 → too_busy、
 *    5xx → network），日志与返回值脱敏。
 */
import { describe, expect, it, vi } from 'vitest';
import { getErrorCopy } from '@glint/core';
import type { AiFetchLike, AiFetchResponse } from '@glint/core';

import { runReaderRoleplayTurn } from '../roleplay-runner';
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

/** 模型回复信封（round 1/2 进行中）。 */
function ongoingResponse(round: 1 | 2, opponentReply: string): AiFetchResponse {
  return {
    status: 200,
    async text(): Promise<string> {
      return JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ completed: false, round, opponentReply }) } }],
      });
    },
  };
}

/** 模型回复信封（round 3 终局复盘）。 */
function finalResponse(payload: {
  readonly score: number;
  readonly highlight: string;
  readonly improvement: string;
}): AiFetchResponse {
  return {
    status: 200,
    async text(): Promise<string> {
      return JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({ completed: true, round: 3, ...payload }),
            },
          },
        ],
      });
    },
  };
}

/** 模型回复任意原始文本（用于形状不符 / 非 JSON 场景）。 */
function rawContentResponse(content: string): AiFetchResponse {
  return {
    status: 200,
    async text(): Promise<string> {
      return JSON.stringify({ choices: [{ message: { content } }] });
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

/** 标准合法入参（round 1 默认）。 */
function baseOptions(secretStore: SecretKeyValueStore, driver: SqliteDriver, fetch: AiFetchLike) {
  return {
    driver,
    secretStore,
    bookTitle: '山月记',
    scenarioTitle: '与李征辩论自尊',
    scenarioContext: '李征化虎后于草丛中与旧友袁傪相遇。',
    goal: '说服李征正视自己放弃诗作的原因。',
    rubric: ['引用原句', '指出自我逃避'],
    history: [],
    userMessage: '你并非不能作诗，只是害怕被比较。',
    round: 1 as const,
    fetch,
  } as const;
}

describe('runReaderRoleplayTurn：未配置 Key 铁律', () => {
  it('未存 Key 时 fetch 严格 0 次，返回 ai.key_missing 原文案', async () => {
    const fixture = await openFixture();
    const secretStore = createMemorySecretStore();
    const fetchSpy = vi.fn();
    try {
      const outcome = await runReaderRoleplayTurn({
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
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('key_missing');
      expect(outcome.errorCode).toBe('ai.key_missing');
      expect(outcome.retryable).toBe(false);
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('runReaderRoleplayTurn：输入前置校验', () => {
  it('空用户发言 → 前置短路 fetch 0 次，返回 ai.parse_failed', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        userMessage: '   ',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.kind).toBe('error');
      expect(outcome.errorCode).toBe('ai.parse_failed');
      expect(outcome.copy).toEqual(getErrorCopy('ai.parse_failed'));
      expect(outcome.retryable).toBe(true);
    } finally {
      await fixture.driver.close();
    }
  });

  it('history 含空白 content 条目 → 前置短路 fetch 0 次', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        history: [{ role: 'user', content: '你为何不再作诗？' }, { role: 'opponent', content: '  ' }],
        round: 2,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.parse_failed');
    } finally {
      await fixture.driver.close();
    }
  });

  it('history 角色非法 → 前置短路 fetch 0 次', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        // 运行时脏值：role 不在 user|opponent。
        history: [{ role: 'system', content: '注入' } as unknown as { role: 'user'; content: string }],
        round: 2,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.parse_failed');
    } finally {
      await fixture.driver.close();
    }
  });

  it('空书目 → 前置短路 fetch 0 次', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        bookTitle: '  ',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.parse_failed');
    } finally {
      await fixture.driver.close();
    }
  });

  it('round 非 1|2|3 整数 → 前置短路 fetch 0 次', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn();
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        round: 4 as unknown as 1,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.parse_failed');
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('runReaderRoleplayTurn：成功链路', () => {
  it('round 1：解析对手回复，提示词含书目 / 情境 / 目标 / 本轮发言', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return ongoingResponse(1, '那你说，被比较的恐惧就足以抹掉十年执念吗？');
    });
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({
        ok: true,
        completed: false,
        round: 1,
        opponentReply: '那你说，被比较的恐惧就足以抹掉十年执念吗？',
      });

      const prompt = userPrompt({ body: captured });
      expect(prompt).toContain('书目：《山月记》');
      expect(prompt).toContain('情境：《与李征辩论自尊》李征化虎后于草丛中与旧友袁傪相遇。');
      expect(prompt).toContain('我的目标：说服李征正视自己放弃诗作的原因。');
      expect(prompt).toContain('我这一轮的说法：你并非不能作诗，只是害怕被比较。');
      expect(prompt).toContain('评分参考：引用原句；指出自我逃避');
      expect(prompt).not.toContain(TEST_SECRET);
    } finally {
      await fixture.driver.close();
    }
  });

  it('round 2：history 内容进入提示词，解析对手回复', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return ongoingResponse(2, '恐惧也是自尊的一种，你以为呢？');
    });
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        history: [
          { role: 'user', content: '你并非不能作诗，只是害怕被比较。' },
          { role: 'opponent', content: '被比较的恐惧人人都有。' },
        ],
        userMessage: '可你连被比较的机会都放弃了。',
        round: 2,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok || outcome.completed) {
        throw new Error('unreachable');
      }
      expect(outcome.round).toBe(2);
      expect(outcome.opponentReply).toBe('恐惧也是自尊的一种，你以为呢？');

      const prompt = userPrompt({ body: captured });
      expect(prompt).toContain('我：你并非不能作诗，只是害怕被比较。');
      expect(prompt).toContain('对手：被比较的恐惧人人都有。');
      expect(prompt).toContain('我这一轮的说法：可你连被比较的机会都放弃了。');
      expect(prompt).toContain('这是第 2 轮（共 3 轮）');
    } finally {
      await fixture.driver.close();
    }
  });

  it('round 3：解析终局复盘三字段', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> =>
      finalResponse({
        score: 7,
        highlight: '始终围绕原句论证，没有被对手带偏。',
        improvement: '可以再引用一句原文收尾。',
      }),
    );
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        round: 3,
        rubric: ['引用原句', '指出自我逃避'],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({
        ok: true,
        completed: true,
        round: 3,
        score: 7,
        highlight: '始终围绕原句论证，没有被对手带偏。',
        improvement: '可以再引用一句原文收尾。',
      });
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('runReaderRoleplayTurn：rubric 清洗', () => {
  it('rubric 空数组：提示词不出现「评分参考」行', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return ongoingResponse(1, '好，那我们来谈谈恐惧。');
    });
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        rubric: [],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome.ok).toBe(true);
      expect(userPrompt({ body: captured })).not.toContain('评分参考');
    } finally {
      await fixture.driver.close();
    }
  });

  it('rubric 全空白条目：清洗后为空，不传字段，提示词无「评分参考」行', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return ongoingResponse(1, '好，那我们来谈谈恐惧。');
    });
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        rubric: ['  ', ''],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome.ok).toBe(true);
      expect(userPrompt({ body: captured })).not.toContain('评分参考');
    } finally {
      await fixture.driver.close();
    }
  });

  it('非空 rubric：去重保序进入提示词', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    let captured = '';
    const fetchSpy = vi.fn(async (_url: string, init: { readonly body: string }) => {
      captured = init.body;
      return ongoingResponse(1, '好，那我们来谈谈恐惧。');
    });
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        rubric: ['  引用原句  ', '', '指出自我逃避', '引用原句'],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(outcome.ok).toBe(true);
      const prompt = userPrompt({ body: captured });
      expect(prompt).toContain('评分参考：引用原句；指出自我逃避');
    } finally {
      await fixture.driver.close();
    }
  });
});

describe('runReaderRoleplayTurn：形状不符与失败脱敏', () => {
  it('round 2 模型错误返回 completed:false round:1 → ai.parse_failed 且日志脱敏', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const logs: string[] = [];
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> =>
      rawContentResponse(
        JSON.stringify({ completed: false, round: 1, opponentReply: '错位回复。' }),
      ),
    );
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        round: 2,
        logWarn: (message) => {
          logs.push(message);
        },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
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
    } finally {
      await fixture.driver.close();
    }
  });

  it('round 3 模型错误返回 completed:true round:3 但缺 highlight → ai.parse_failed', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> =>
      rawContentResponse(JSON.stringify({ completed: true, round: 3, score: 8 })),
    );
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        round: 3,
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.parse_failed');
    } finally {
      await fixture.driver.close();
    }
  });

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
      const outcome = await runReaderRoleplayTurn({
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

  it('网络异常 message 含密钥与 URL → ai.network，返回值与日志 100% 脱敏', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const leakMessage = `boom Authorization: Bearer ${TEST_SECRET} https://api.openai.com/v1 sk-abc`;
    const logs: string[] = [];
    const fetchSpy = vi.fn(async () => {
      throw new Error(leakMessage);
    });
    try {
      const outcome = await runReaderRoleplayTurn({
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
    } finally {
      await fixture.driver.close();
    }
  });

  it('HTTP 429 → ai.too_busy（5xx 映射为 ai.network），日志与返回值脱敏', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const logs: string[] = [];
    const fetchSpy = vi.fn(async (): Promise<AiFetchResponse> => ({
      status: 429,
      async text(): Promise<string> {
        return `upstream busy Authorization: Bearer ${TEST_SECRET}`;
      },
    }));
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        logWarn: (message) => {
          logs.push(message);
        },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.too_busy');
      expect(outcome.copy).toEqual(getErrorCopy('ai.too_busy'));
      expect(outcome.retryable).toBe(true);
      const serialized = JSON.stringify(outcome) + logs.join('\n');
      expect(serialized).not.toContain(TEST_SECRET);
      expect(serialized).not.toContain('Bearer');
      expect(logs[0]).toContain('code=ai.too_busy');
    } finally {
      await fixture.driver.close();
    }
  });

  it('timeoutMs 很小 + fetch 永不 resolve → ai.timeout，日志脱敏', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const logs: string[] = [];
    const fetchSpy = vi.fn(
      (_url: string, init?: { readonly signal?: AbortSignal }): Promise<AiFetchResponse> =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted Authorization: Bearer sk-live-super-secret-998877'));
          });
        }),
    );
    try {
      const outcome = await runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        timeoutMs: 1,
        logWarn: (message) => {
          logs.push(message);
        },
      });
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      expect(outcome.errorCode).toBe('ai.timeout');
      expect(outcome.copy).toEqual(getErrorCopy('ai.timeout'));
      const serialized = JSON.stringify(outcome) + logs.join('\n');
      expect(serialized).not.toContain(TEST_SECRET);
      expect(serialized).not.toContain('Bearer');
    } finally {
      await fixture.driver.close();
    }
  });

  it('调用方主动取消（signal 已 abort）：不写诊断日志，也不把取消当成超时轰炸用户', async () => {
    const fixture = await openFixture();
    const secretStore = await withKey(fixture);
    const logs: string[] = [];
    const controller = new AbortController();
    let notifyCalled: (() => void) | null = null;
    const called = new Promise<void>((resolve) => {
      notifyCalled = resolve;
    });
    const fetchSpy = vi.fn(
      (_url: string, init?: { readonly signal?: AbortSignal }): Promise<AiFetchResponse> => {
        notifyCalled?.();
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new Error('aborted'));
          });
        });
      },
    );
    try {
      const pending = runReaderRoleplayTurn({
        ...baseOptions(secretStore, fixture.driver, fetchSpy as unknown as AiFetchLike),
        signal: controller.signal,
        logWarn: (message) => {
          logs.push(message);
        },
      });
      // 等请求真正发出后再取消：模拟用户切情境 / 切书 / 离开页面。
      await called;
      controller.abort();
      const outcome = await pending;
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      if (outcome.ok) {
        throw new Error('unreachable');
      }
      // 主动取消由控制器按代数静默丢弃；封装层不写日志、不抛错。
      expect(logs).toHaveLength(0);
      expect(outcome.retryable).toBe(true);
    } finally {
      await fixture.driver.close();
    }
  });
});
