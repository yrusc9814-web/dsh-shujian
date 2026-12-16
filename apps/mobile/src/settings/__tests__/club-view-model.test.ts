/**
 * 设置页书院视图模型测试（T-M4-B4）：邀请码归一化 / 角色标签 / 同步状态一行摘要。
 *
 * 429 限流文案走 club 侧 `describeClubApiError` 的既有测试，此处不重复。
 */
import { describe, expect, it } from 'vitest';

import {
  describeClubRoleLabel,
  describeClubSyncStatusLine,
  normalizeJoinCodeInput,
} from '../view-model';

describe('normalizeJoinCodeInput', () => {
  it('去空白与连字符、转大写', () => {
    expect(normalizeJoinCodeInput('abcd-efgh')).toBe('ABCDEFGH');
    expect(normalizeJoinCodeInput(' ab cd ef gh ')).toBe('ABCDEFGH');
    expect(normalizeJoinCodeInput('ABCD EFGH')).toBe('ABCDEFGH');
  });

  it('映射易混淆字符 O→0 / I→1 / L→1', () => {
    expect(normalizeJoinCodeInput('ABCOEFGH')).toBe('ABC0EFGH');
    expect(normalizeJoinCodeInput('ABIDEFGH')).toBe('AB1DEFGH');
    expect(normalizeJoinCodeInput('ABLDEFGH')).toBe('AB1DEFGH');
  });

  it('长度不为 8 返回 null', () => {
    expect(normalizeJoinCodeInput('ABC')).toBeNull();
    expect(normalizeJoinCodeInput('ABCDEFGHI')).toBeNull();
    expect(normalizeJoinCodeInput('')).toBeNull();
  });

  it('含字母表外字符返回 null', () => {
    expect(normalizeJoinCodeInput('ABCD@FGH')).toBeNull();
    expect(normalizeJoinCodeInput('ABCDUFGH')).toBeNull();
  });

  it('非字符串输入返回 null', () => {
    expect(normalizeJoinCodeInput(null as unknown as string)).toBeNull();
    expect(normalizeJoinCodeInput(undefined as unknown as string)).toBeNull();
    expect(normalizeJoinCodeInput(12345678 as unknown as string)).toBeNull();
  });
});

describe('describeClubRoleLabel', () => {
  it('admin → 院长', () => {
    expect(describeClubRoleLabel('admin')).toBe('院长');
  });

  it('member 与未知值 → 书友', () => {
    expect(describeClubRoleLabel('member')).toBe('书友');
    expect(describeClubRoleLabel('')).toBe('书友');
    expect(describeClubRoleLabel('unknown')).toBe('书友');
  });
});

describe('describeClubSyncStatusLine', () => {
  it('已绑定 · 院长', () => {
    expect(
      describeClubSyncStatusLine({
        hasToken: true,
        pendingOutboxCount: 3,
        member: { role: 'admin' },
      }),
    ).toBe('已绑定书院 · 院长');
  });

  it('已绑定 · 书友', () => {
    expect(
      describeClubSyncStatusLine({
        hasToken: true,
        pendingOutboxCount: 0,
        member: { role: 'member' },
      }),
    ).toBe('已绑定书院 · 书友');
  });

  it('未绑定（无 Token）回落单机模式', () => {
    expect(
      describeClubSyncStatusLine({
        hasToken: false,
        pendingOutboxCount: 0,
        member: { role: 'admin' },
      }),
    ).toBe('单机离线模式');
  });

  it('未绑定（成员为 null）回落单机模式', () => {
    expect(
      describeClubSyncStatusLine({
        hasToken: true,
        pendingOutboxCount: 0,
        member: null,
      }),
    ).toBe('单机离线模式');
  });

  it('未绑定但有待同步记录时附条数', () => {
    expect(
      describeClubSyncStatusLine({
        hasToken: false,
        pendingOutboxCount: 5,
        member: null,
      }),
    ).toBe('单机离线模式 · 5 条待同步');
  });

  it('非法待同步计数回落 0', () => {
    expect(
      describeClubSyncStatusLine({
        hasToken: false,
        pendingOutboxCount: Number.NaN,
        member: null,
      }),
    ).toBe('单机离线模式');
    expect(
      describeClubSyncStatusLine({
        hasToken: false,
        pendingOutboxCount: -3,
        member: null,
      }),
    ).toBe('单机离线模式');
  });
});
