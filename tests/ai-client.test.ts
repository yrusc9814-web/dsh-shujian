import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { callAi, detectProtocol, extractJson } from '../backend/src/modules/learning/ai-http-client.js';
import { LearningRequestError } from '../backend/src/modules/learning/errors.js';
import type { ResolvedAiConfig } from '../backend/src/modules/settings/schema.js';

describe('AI Client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('extractJson', () => {
    it('should extract JSON from plain text', () => {
      const json = extractJson('{"key": "value"}');
      expect(json).toEqual({ key: 'value' });
    });

    it('should extract JSON from markdown code block', () => {
      const text = '```json\n{"key": "value"}\n```';
      const json = extractJson(text);
      expect(json).toEqual({ key: 'value' });
    });

    it('should extract JSON from markdown code block without language', () => {
      const text = '```\n{"key": "value"}\n```';
      const json = extractJson(text);
      expect(json).toEqual({ key: 'value' });
    });

    it('should handle extra whitespace', () => {
      const text = '  \n\n  ```json\n{"key": "value"}  \n  ```  \n  ';
      const json = extractJson(text);
      expect(json).toEqual({ key: 'value' });
    });
  });

  describe('callAi - protocol detection', () => {
    it('should detect responses protocol only from /responses endpoint paths', () => {
      // OpenAI 兼容 Responses API（含 Anthropic 的 OpenAI 兼容端点）→ responses
      expect(detectProtocol({ url: 'https://api.openai.com/v1/responses', model: 'gpt-4', apiKey: 'test-key' })).toBe('responses');
      expect(detectProtocol({ url: 'https://api.anthropic.com/v1/responses', model: 'claude-3-opus-20240229', apiKey: 'test-key' })).toBe('responses');
      // 裸 /v1 base（端点在 dispatch 时追加）→ chat-completions
      expect(detectProtocol({ url: 'https://api.anthropic.com/v1', model: 'claude-3-opus-20240229', apiKey: 'test-key' })).toBe('chat-completions');
    });

    it('should NOT classify an Anthropic native Messages URL as responses', () => {
      // 旧启发把含 anthropic 的 URL 一律判 responses → 静默把 /v1/messages 当 OpenAI responses 请求发出。
      const config: ResolvedAiConfig = {
        url: 'https://api.anthropic.com/v1/messages',
        model: 'claude-3-opus-20240229',
        apiKey: 'test-key',
      };
      expect(detectProtocol(config)).toBe('chat-completions');
    });

    it('should detect chat-completions as default', () => {
      const config: ResolvedAiConfig = {
        url: 'https://api.openai.com/v1',
        model: 'gpt-4',
        apiKey: 'test-key',
      };

      expect(config.url).not.toContain('responses');
      expect(detectProtocol(config)).toBe('chat-completions');
    });

    it('should respect explicit protocol', () => {
      const config: ResolvedAiConfig = {
        url: 'https://api.example.com/v1',
        model: 'test-model',
        apiKey: 'test-key',
        protocol: 'responses',
      };

      expect(config.protocol).toBe('responses');
      expect(detectProtocol(config)).toBe('responses');
    });
  });

  describe('callAi - 错误映射契约（与主 AI client 同一契约）', () => {
    const baseConfig: ResolvedAiConfig = { url: 'https://learning-fixture.invalid/v1', model: 'fixture-model', apiKey: 'fixture-key' };

    /** 返回固定 HTTP 状态与 body 的 fetch mock */
    function statusFetch(status: number) {
      return vi.fn(async () => new Response('mock error', { status, headers: { 'content-type': 'application/json' } }));
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('HTTP 400/422（请求方问题）→ LearningRequestError 422，文案可行动，不伪装成上游不可达', async () => {
      for (const protocol of ['chat-completions', 'responses'] as const) {
        for (const upstreamStatus of [400, 422] as const) {
          vi.stubGlobal('fetch', statusFetch(upstreamStatus));
          const error = await callAi({ config: { ...baseConfig, protocol }, prompt: 'test', timeout: 5000 }).then(() => null, (err: unknown) => err);
          expect(error).toBeInstanceOf(LearningRequestError);
          expect((error as LearningRequestError).statusCode).toBe(422);
          // 请求方问题的文案可行动，绝不再是笼统「请求失败」/「上游不可达」
          expect((error as LearningRequestError).message).toContain('请检查 AI 设置');
        }
      }
    });

    it('HTTP 500 → LearningRequestError 502（服务端问题语义不变）', async () => {
      vi.stubGlobal('fetch', statusFetch(500));
      const error = await callAi({ config: baseConfig, prompt: 'test', timeout: 5000 }).then(() => null, (err: unknown) => err);
      expect(error).toBeInstanceOf(LearningRequestError);
      expect((error as LearningRequestError).statusCode).toBe(502);
    });
  });
});
