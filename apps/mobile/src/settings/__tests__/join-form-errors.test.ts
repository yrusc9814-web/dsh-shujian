/**
 * 加入书院表单校验与错误映射测试（可用性修复 高频-6 / 高频-7 / 小问题-7）。
 *
 * 覆盖：validateJoinForm 一次全报、describeJoinError 字段归属与文案、
 * 昵称码点计数与钳制、键盘底部内边距回落、同步状态行唯一性源码断言。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import {
  JOIN_NAME_MAX_CODE_POINTS,
  SETTINGS_SYNC_ROW_KEYS,
  SETTINGS_SYNC_ROW_TITLES,
  buildSettingsSyncRows,
  clampNameToCodePointLimit,
  countNameCodePoints,
  resolveFormBottomPadding,
  validateJoinForm,
} from '../view-model';

import {
  describeClubApiError,
  describeJoinError,
} from '../../club/view-model';

describe('validateJoinForm', () => {
  it('三个都错时三个错误同时返回（不遇错就 return）', () => {
    const errors = validateJoinForm({
      serverUrl: 'ftp://x',
      inviteCode: 'ABC',
      name: '',
    });
    expect(errors.serverUrl).toBeTruthy();
    expect(errors.inviteCode).toBe('请输入 8 位邀请码');
    expect(errors.name).toBe('请填写昵称');
  });

  it('地址单错：非 http/https', () => {
    const errors = validateJoinForm({
      serverUrl: 'example.com',
      inviteCode: 'ABCDEFGH',
      name: '书友',
    });
    expect(errors.serverUrl).toBeTruthy();
    expect(errors.inviteCode).toBeUndefined();
    expect(errors.name).toBeUndefined();
  });

  it('地址单错：缺主机名', () => {
    const errors = validateJoinForm({
      serverUrl: 'https://',
      inviteCode: 'ABCDEFGH',
      name: '书友',
    });
    expect(errors.serverUrl).toBeTruthy();
    expect(errors.inviteCode).toBeUndefined();
  });

  it('邀请码单错（含易混淆字符映射失败）', () => {
    const errors = validateJoinForm({
      serverUrl: 'https://club.example.com',
      inviteCode: '12345',
      name: '书友',
    });
    expect(errors.inviteCode).toBe('请输入 8 位邀请码');
    expect(errors.serverUrl).toBeUndefined();
  });

  it('昵称单错：超长昵称报最多 20 个字', () => {
    const errors = validateJoinForm({
      serverUrl: 'https://club.example.com',
      inviteCode: 'ABCDEFGH',
      name: '字'.repeat(21),
    });
    expect(errors.name).toBe('昵称最多 20 个字');
    expect(errors.serverUrl).toBeUndefined();
    expect(errors.inviteCode).toBeUndefined();
  });

  it('空白输入（三个字段全空白）全报', () => {
    const errors = validateJoinForm({
      serverUrl: '   ',
      inviteCode: '',
      name: '   ',
    });
    expect(errors.serverUrl).toBeTruthy();
    expect(errors.inviteCode).toBe('请输入 8 位邀请码');
    expect(errors.name).toBe('请填写昵称');
  });

  it('合法输入无错误（邀请码 O/I/L 自动映射 + 20 字昵称）', () => {
    const errors = validateJoinForm({
      serverUrl: 'https://club.example.com',
      inviteCode: 'ABCD-EFGH',
      name: '字'.repeat(JOIN_NAME_MAX_CODE_POINTS),
    });
    expect(errors.serverUrl).toBeUndefined();
    expect(errors.inviteCode).toBeUndefined();
    expect(errors.name).toBeUndefined();
  });

  it('http 协议也合法', () => {
    const errors = validateJoinForm({
      serverUrl: 'http://192.168.1.2:8787',
      inviteCode: 'ABCDEFGH',
      name: '李桂芳',
    });
    expect(errors.serverUrl).toBeUndefined();
  });
});

describe('昵称码点计数与钳制', () => {
  it('countNameCodePoints：emoji 按码点计 1', () => {
    expect(countNameCodePoints('李桂芳')).toBe(3);
    // 用转义写法避免字体缺字检查把测试里的 emoji / 星体字符当成 UI 文案。
    expect(countNameCodePoints('\u{1F642}\u{1F642}')).toBe(2);
    expect(countNameCodePoints('a\u{1D54F}b')).toBe(3);
    expect(countNameCodePoints('')).toBe(0);
  });

  it('clampNameToCodePointLimit：超长丢整码点，不截出半个 emoji', () => {
    expect(clampNameToCodePointLimit('\u{1F642}\u{1F642}\u{1F642}', 2)).toBe(
      '\u{1F642}\u{1F642}',
    );
    expect(clampNameToCodePointLimit('字'.repeat(25), 20)).toHaveLength(20);
    expect(clampNameToCodePointLimit('abc', 10)).toBe('abc');
    expect(clampNameToCodePointLimit('', 20)).toBe('');
  });
});

describe('describeJoinError', () => {
  const NOW_MS = 1_700_000_000_000;

  it('auth.invite_invalid → inviteCode 字段 + 人话文案', () => {
    const view = describeJoinError(
      { kind: 'http', status: 400, errorCode: 'auth.invite_invalid', message: 'invalid' },
      NOW_MS,
    );
    expect(view.field).toBe('inviteCode');
    expect(view.message).toBe('邀请码不对或已过期，请找院长要一个新的');
  });

  it('network → general', () => {
    const view = describeJoinError(
      { kind: 'network', errorCode: null, message: 'offline' },
      NOW_MS,
    );
    expect(view.field).toBe('general');
    expect(view.message).toBe('连不上网络，请检查网络后再试');
  });

  it('timeout → general', () => {
    const view = describeJoinError(
      { kind: 'timeout', errorCode: null, message: 'timeout' },
      NOW_MS,
    );
    expect(view.field).toBe('general');
    expect(view.message).toBe('网络有点慢，请稍后再试');
  });

  it('http 404 / 405 → serverUrl（地址打不开）', () => {
    expect(
      describeJoinError({ kind: 'http', status: 404, errorCode: null, message: '' }, NOW_MS),
    ).toEqual({ field: 'serverUrl', message: '书院地址打不开，请核对亲友发来的地址' });
    expect(
      describeJoinError({ kind: 'http', status: 405, errorCode: null, message: '' }, NOW_MS),
    ).toEqual({ field: 'serverUrl', message: '书院地址打不开，请核对亲友发来的地址' });
  });

  it('http 5xx → general（服务暂时不可用）', () => {
    expect(
      describeJoinError({ kind: 'http', status: 503, errorCode: null, message: '' }, NOW_MS),
    ).toEqual({ field: 'general', message: '书院服务暂时不可用，请稍后再试' });
  });

  it('invalid_response → serverUrl', () => {
    expect(
      describeJoinError({ kind: 'invalid_response', errorCode: null, message: 'bad json' }, NOW_MS),
    ).toEqual({ field: 'serverUrl', message: '书院地址打不开，请核对亲友发来的地址' });
  });

  it('auth.member_mismatch → general + 现有二次确认文案', () => {
    const view = describeJoinError(
      { kind: 'http', status: 409, errorCode: 'auth.member_mismatch', message: 'mismatch' },
      NOW_MS,
    );
    expect(view.field).toBe('general');
    expect(view.message).toBe(
      describeClubApiError(
        { kind: 'http', status: 409, errorCode: 'auth.member_mismatch', message: 'mismatch' },
        NOW_MS,
      ),
    );
  });

  it('其他错误回落 describeClubApiError（general）', () => {
    const error = { kind: 'http', status: 418, errorCode: null, message: 'teapot' };
    const view = describeJoinError(error, NOW_MS);
    expect(view.field).toBe('general');
    expect(view.message).toBe(describeClubApiError(error, NOW_MS));
  });
});

describe('describeClubApiError：HTTP 状态兜底不再显示「HTTP xxx」', () => {
  it('404 / 405 → 地址打不开文案', () => {
    expect(
      describeClubApiError({ kind: 'http', status: 404, errorCode: null, message: '' }, 0),
    ).toBe('书院地址打不开，请核对亲友发来的地址');
    expect(
      describeClubApiError({ kind: 'http', status: 405, errorCode: null, message: '' }, 0),
    ).toBe('书院地址打不开，请核对亲友发来的地址');
  });

  it('5xx → 服务暂时不可用', () => {
    expect(
      describeClubApiError({ kind: 'http', status: 500, errorCode: null, message: '' }, 0),
    ).toBe('书院服务暂时不可用，请稍后再试');
  });

  it('其余状态 → 不再出现 HTTP xxx', () => {
    const message = describeClubApiError(
      { kind: 'http', status: 400, errorCode: null, message: '' },
      0,
    );
    expect(message).toBe('请求没有成功，请稍后再试');
    expect(message).not.toContain('HTTP');
  });

  it('保留既有 rate-limit / invite / session 分支', () => {
    expect(
      describeClubApiError(
        { kind: 'http', errorCode: 'auth.invite_invalid', message: 'x' },
        0,
      ),
    ).toBe('邀请码无效或已过期，请向院长确认');
    expect(
      describeClubApiError(
        { kind: 'unauthorized', errorCode: 'auth.session_ended', message: 'x' },
        0,
      ),
    ).toBe('会话已失效，请重新加入书院');
    expect(
      describeClubApiError(
        {
          kind: 'http',
          errorCode: 'auth.temp_locked',
          message: '',
          lockedUntilMs: 60_000,
        },
        0,
      ),
    ).toContain('兑换通道已暂时锁定');
  });
});

describe('resolveFormBottomPadding', () => {
  it('键盘弹起：键盘高度 + 安全区底部 + 16（导航栏从 endCoordinates 扣除需加回）', () => {
    expect(resolveFormBottomPadding(300, 24)).toBe(340);
    expect(resolveFormBottomPadding(680, 0)).toBe(696);
  });

  it('键盘收起：安全区 + 24 兜底', () => {
    expect(resolveFormBottomPadding(0, 24)).toBe(48);
    expect(resolveFormBottomPadding(0, 0)).toBe(24);
  });

  it('非法高度回落（NaN / 负数 / Infinity）', () => {
    expect(resolveFormBottomPadding(Number.NaN, 24)).toBe(48);
    expect(resolveFormBottomPadding(-100, 24)).toBe(48);
    expect(resolveFormBottomPadding(Number.POSITIVE_INFINITY, 24)).toBe(48);
    expect(resolveFormBottomPadding(300, Number.NaN)).toBe(316);
    expect(resolveFormBottomPadding(Number.NaN, -5)).toBe(24);
  });
});

describe('设置页同步状态行（第 10 项 m4-02：重复行去重）', () => {
  it('key 唯一且固定为 mode / queue / device', () => {
    expect(SETTINGS_SYNC_ROW_KEYS).toEqual(['mode', 'queue', 'device']);
    const rows = buildSettingsSyncRows({
      modeLabel: 'a',
      queueLabel: 'b',
      deviceShortId: 'c',
    });
    expect(rows.map((row) => row.key)).toEqual(['mode', 'queue', 'device']);
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
  });

  it('title 唯一且与组件文案一致', () => {
    const rows = buildSettingsSyncRows({
      modeLabel: 'a',
      queueLabel: 'b',
      deviceShortId: 'c',
    });
    const titles = rows.map((row) => row.title);
    expect(new Set(titles).size).toBe(titles.length);
    expect(titles).toEqual([
      SETTINGS_SYNC_ROW_TITLES.mode,
      SETTINGS_SYNC_ROW_TITLES.queue,
      SETTINGS_SYNC_ROW_TITLES.device,
    ]);
    expect(SETTINGS_SYNC_ROW_TITLES.queue).toBe('待同步队列');
    expect(SETTINGS_SYNC_ROW_TITLES.device).toBe('本机设备');
  });

  it('源码断言：SettingsOverlay 里「待同步队列」「本机设备」各只出现一次（title=）', () => {
    const overlayUrl = new URL('../SettingsOverlay.tsx', import.meta.url);
    const overlayPath = decodeURIComponent(overlayUrl.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    const source = readFileSync(overlayPath, 'utf8');
    // 同步状态区走 buildSettingsSyncRows（title 来自 SETTINGS_SYNC_ROW_TITLES）。
    expect(source).not.toContain('title="待同步队列" meta={deviceShortCode}');
    const titleFromRows = [...source.matchAll(/title=\{row\.title\}/g)];
    expect(titleFromRows).toHaveLength(1);
    // 书院卡不再出现重复行（绑定卡区域没有这两个 title 字面量）。
    expect(source).not.toContain('title="待同步队列" meta={deviceShortCode}');
  });
});
