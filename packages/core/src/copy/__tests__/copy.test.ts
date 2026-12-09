import { describe, expect, it } from 'vitest';

import {
  EMPTY_STATE_CODES,
  EMPTY_STATE_COPY_MAP,
  ERROR_CODES,
  ERROR_COPY_MAP,
  getEmptyStateCopy,
  getErrorCopy,
  type EmptyStateCode,
  type ErrorCategory,
  type ErrorCode,
} from '../index';

const CATEGORIES: ErrorCategory[] = ['import', 'ai', 'sync', 'auth', 'sprint'];
const AI_SENSITIVE_PATTERN =
  /Bearer|sk-|API Key:|Outbox|SQLite|Header|401|429|500|Traceback|Error:|at Object\./i;
const STATUS_CODE_PATTERN = /\b(4\d\d|5\d\d)\b/;

describe('错误码总表结构', () => {
  it('ERROR_CODES 无重复', () => {
    expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
  });

  it('ERROR_COPY_MAP 的键与 ERROR_CODES 严格一一对应', () => {
    const keys = Object.keys(ERROR_COPY_MAP) as ErrorCode[];
    expect(keys.length).toBe(ERROR_CODES.length);
    expect(new Set(keys)).toEqual(new Set(ERROR_CODES));
    for (const code of ERROR_CODES) {
      expect(code in ERROR_COPY_MAP).toBe(true);
    }
  });

  it('每个条目的 code、category、字段内容都合法', () => {
    for (const code of ERROR_CODES) {
      const entry = ERROR_COPY_MAP[code];
      expect(entry.code).toBe(code);
      expect(CATEGORIES).toContain(entry.category);
      expect(entry.title.trim().length).toBeGreaterThan(0);
      expect(entry.message.trim().length).toBeGreaterThan(0);
      expect(entry.actionLabel.trim().length).toBeGreaterThan(0);
      expect(entry.title.length).toBeLessThanOrEqual(20);
      expect(entry.message.length).toBeLessThanOrEqual(80);
      expect(entry.actionLabel.length).toBeLessThanOrEqual(6);
      expect(typeof entry.recoverable).toBe('boolean');
    }
  });

  it('5 大类每类至少 3 条', () => {
    for (const category of CATEGORIES) {
      const count = ERROR_CODES.filter((code) => ERROR_COPY_MAP[code].category === category)
        .length;
      expect(count).toBeGreaterThanOrEqual(3);
    }
  });

  it('错误码总数不少于 25 条', () => {
    expect(ERROR_CODES.length).toBeGreaterThanOrEqual(25);
  });
});

describe('脱敏红线', () => {
  it('AI 类文案绝不出现技术黑话与堆栈词', () => {
    for (const code of ERROR_CODES) {
      const entry = ERROR_COPY_MAP[code];
      if (entry.category !== 'ai') continue;
      const text = `${entry.title}${entry.message}${entry.actionLabel}`;
      expect(text).not.toMatch(AI_SENSITIVE_PATTERN);
    }
  });

  it('全部错误文案不含 HTTP 状态码数字与敏感字段', () => {
    for (const code of ERROR_CODES) {
      const entry = ERROR_COPY_MAP[code];
      const text = `${entry.title}${entry.message}${entry.actionLabel}`;
      expect(text).not.toMatch(STATUS_CODE_PATTERN);
      expect(text).not.toMatch(/Outbox|SQLite|API Key:|Bearer|sk-|DRM|JSON|哈希|token|rate limit/i);
    }
  });

  it('空状态文案同样不含敏感字段', () => {
    for (const code of EMPTY_STATE_CODES) {
      const entry = EMPTY_STATE_COPY_MAP[code];
      const text = `${entry.title}${entry.message}${entry.actionLabel}`;
      expect(text).not.toMatch(AI_SENSITIVE_PATTERN);
      expect(text).not.toMatch(STATUS_CODE_PATTERN);
    }
  });
});

describe('空状态总表结构', () => {
  it('EMPTY_STATE_CODES 与 EMPTY_STATE_COPY_MAP 严格一一对应', () => {
    const keys = Object.keys(EMPTY_STATE_COPY_MAP) as EmptyStateCode[];
    expect(keys.length).toBe(EMPTY_STATE_CODES.length);
    expect(new Set(keys)).toEqual(new Set(EMPTY_STATE_CODES));
    expect(EMPTY_STATE_CODES.length).toBeGreaterThanOrEqual(6);
  });

  it('每个空状态条目字段齐全且非空', () => {
    for (const code of EMPTY_STATE_CODES) {
      const entry = EMPTY_STATE_COPY_MAP[code];
      expect(entry.code).toBe(code);
      expect(entry.title.trim().length).toBeGreaterThan(0);
      expect(entry.message.trim().length).toBeGreaterThan(0);
      expect(entry.actionLabel.trim().length).toBeGreaterThan(0);
      expect(entry.title.length).toBeLessThanOrEqual(20);
      expect(entry.actionLabel.length).toBeLessThanOrEqual(6);
    }
  });
});

describe('取值函数', () => {
  it('getErrorCopy 对每个 code 返回 MAP 中的同一对象', () => {
    for (const code of ERROR_CODES) {
      expect(getErrorCopy(code)).toBe(ERROR_COPY_MAP[code]);
      expect(getErrorCopy(code).code).toBe(code);
    }
  });

  it('getEmptyStateCopy 对每个 code 返回 MAP 中的同一对象', () => {
    for (const code of EMPTY_STATE_CODES) {
      expect(getEmptyStateCopy(code)).toBe(EMPTY_STATE_COPY_MAP[code]);
      expect(getEmptyStateCopy(code).code).toBe(code);
    }
  });
});

describe('语义抽查', () => {
  it('不可恢复的条目确实标记为不可恢复', () => {
    for (const code of [
      'import.drm_blocked',
      'import.file_too_large',
      'import.entry_limit',
      'import.archive_guard',
      'import.unsupported_format',
    ] as ErrorCode[]) {
      expect(ERROR_COPY_MAP[code].recoverable).toBe(false);
    }
  });

  it('可恢复的条目确实标记为可恢复', () => {
    for (const code of [
      'import.cancelled',
      'ai.timeout',
      'ai.network',
      'sync.offline',
      'auth.session_ended',
    ] as ErrorCode[]) {
      expect(ERROR_COPY_MAP[code].recoverable).toBe(true);
    }
  });

  it('取消导入的文案不责怪用户', () => {
    const entry = ERROR_COPY_MAP['import.cancelled'];
    expect(entry.message).toContain('没有关系');
  });

  it('AI 密钥未配置时明确说明离线主流程不受影响', () => {
    const entry = ERROR_COPY_MAP['ai.key_missing'];
    expect(entry.message).toContain('阅读');
    expect(entry.message).toContain('照常可用');
    expect(entry.message).toContain('设置');
  });

  it('邀请码与换机码文案说明位数与各自有效期', () => {
    const invite = ERROR_COPY_MAP['auth.invite_invalid'];
    expect(invite.message).toContain('8 位');
    expect(invite.message).toContain('24 小时');

    const transfer = ERROR_COPY_MAP['auth.transfer_invalid'];
    expect(transfer.message).toContain('8 位');
    expect(transfer.message).toContain('10 分钟');
  });

  it('账号锁定文案说明触发阈值、锁定时长与解锁路径', () => {
    const entry = ERROR_COPY_MAP['auth.temp_locked'];
    expect(entry.message).toContain('20 次');
    expect(entry.message).toContain('1 小时');
    expect(entry.message).toContain('管理员');
  });

  it('离线、升云与冲榜截止文案保留关键承诺', () => {
    expect(ERROR_COPY_MAP['sync.offline'].message).toContain('自动');
    expect(ERROR_COPY_MAP['sync.migration_interrupted'].message).toContain('断点续传');
    expect(ERROR_COPY_MAP['sync.migration_interrupted'].message).toContain('不会重复计分');
    expect(ERROR_COPY_MAP['sprint.deadline_passed'].message).toContain('练习');
    expect(ERROR_COPY_MAP['sprint.deadline_passed'].message).toContain('榜单');
  });
});
