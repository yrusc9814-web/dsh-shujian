/**
 * T-M4-B4：书院纯工具与视图模型单测。
 *
 * 覆盖：hue 双向映射、Crockford 码归一化、限流锁、错误文案、
 * 到期提示、院长管理视图模型与行内确认文案。
 */
import { describe, expect, it } from 'vitest';

import { POSTER_HUE_NAMES } from '@glint/core';

import {
  POSTER_HUE_CHOICES,
  degreesToPosterHue,
  posterHueToDegrees,
  describeAvatarHueLabel,
  normalizeAvatarHueDegrees,
} from '../avatar-hue';
import {
  CLUB_CODE_ALPHABET,
  CLUB_CODE_LENGTH,
  formatClubCode,
  isClubCodeComplete,
  normalizeClubCode,
} from '../invite-code';
import {
  CLUB_MEMBER_LIMIT,
  describeClubApiError,
  describeInlineConfirmLabel,
  describeJoinQueueCopy,
  describeLogoutAllLabel,
  describeMemberRole,
  describeRateLock,
  formatDeviceShortCode,
  formatInviteExpiry,
  formatTransferCodeHint,
  buildClubAdminOverviewView,
  type ClubAdminOverviewInput,
} from '../view-model';

// ---------------------------------------------------------------------------
// avatar-hue
// ---------------------------------------------------------------------------

describe('avatar-hue：hue ↔ 角度双向映射', () => {
  const allHues = POSTER_HUE_NAMES;

  it('POSTER_HUE_CHOICES 覆盖全部 11 个 hue 且标签齐全', () => {
    expect(POSTER_HUE_CHOICES).toHaveLength(11);
    expect(POSTER_HUE_CHOICES.map((choice) => choice.hue)).toEqual([...allHues]);
    for (const choice of POSTER_HUE_CHOICES) {
      expect(choice.label.length).toBeGreaterThan(0);
      expect(describeAvatarHueLabel(choice.hue)).toBe(choice.label);
    }
  });

  it('全部 hue 满足 round-trip：degreesToPosterHue(posterHueToDegrees(hue)) === hue', () => {
    for (const hue of allHues) {
      expect(degreesToPosterHue(posterHueToDegrees(hue))).toBe(hue);
    }
  });

  it('角度落在 0..360 闭区间且为整数', () => {
    for (const hue of allHues) {
      const degrees = posterHueToDegrees(hue);
      expect(Number.isInteger(degrees)).toBe(true);
      expect(degrees).toBeGreaterThanOrEqual(0);
      expect(degrees).toBeLessThanOrEqual(360);
    }
  });

  it('角度按索引确定性映射：Math.round((i * 360) / 11)', () => {
    allHues.forEach((hue, index) => {
      expect(posterHueToDegrees(hue)).toBe(Math.round((index * 360) / 11));
    });
  });

  it('任意角度归一到 0..360 后映射到最近 hue', () => {
    expect(degreesToPosterHue(0)).toBe(allHues[0]);
    expect(degreesToPosterHue(720)).toBe(allHues[0]);
    expect(degreesToPosterHue(-30)).toBe(degreesToPosterHue(330));
    expect(degreesToPosterHue(180)).toBe(degreesToPosterHue(179.6));
  });

  it('非有限角度回落 leaf', () => {
    expect(degreesToPosterHue(Number.NaN)).toBe('leaf');
    expect(degreesToPosterHue(Number.POSITIVE_INFINITY)).toBe('leaf');
    expect(degreesToPosterHue(Number.NEGATIVE_INFINITY)).toBe('leaf');
  });
});

describe('avatar-hue：normalizeAvatarHueDegrees', () => {
  it('普通值取整归一', () => {
    expect(normalizeAvatarHueDegrees(120.4)).toBe(120);
    expect(normalizeAvatarHueDegrees(120.6)).toBe(121);
  });

  it('负数与超范围回绕到 0..360', () => {
    expect(normalizeAvatarHueDegrees(-30)).toBe(331);
    expect(normalizeAvatarHueDegrees(360)).toBe(360);
    expect(normalizeAvatarHueDegrees(361)).toBe(0);
    expect(normalizeAvatarHueDegrees(720)).toBe(359);
  });

  it('无效输入回落 200', () => {
    expect(normalizeAvatarHueDegrees(Number.NaN)).toBe(200);
    expect(normalizeAvatarHueDegrees(Number.POSITIVE_INFINITY)).toBe(200);
    expect(normalizeAvatarHueDegrees('120')).toBe(200);
    expect(normalizeAvatarHueDegrees(null)).toBe(200);
    expect(normalizeAvatarHueDegrees(undefined)).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// invite-code
// ---------------------------------------------------------------------------

describe('invite-code：Crockford Base32 归一化', () => {
  it('字母表不含 I / L / O / U 且长度为 8', () => {
    expect(CLUB_CODE_LENGTH).toBe(8);
    expect(CLUB_CODE_ALPHABET).not.toContain('I');
    expect(CLUB_CODE_ALPHABET).not.toContain('L');
    expect(CLUB_CODE_ALPHABET).not.toContain('O');
    expect(CLUB_CODE_ALPHABET).not.toContain('U');
  });

  it('去空白与连字符、转大写、O→0、I→1、L→1', () => {
    expect(normalizeClubCode('abcd-efgh')).toBe('ABCDEFGH');
    expect(normalizeClubCode(' OILOILOI '.toLowerCase())).toBe('01101101');
    expect(normalizeClubCode('AB CD-EF-GH')).toBe('ABCDEFGH');
    expect(normalizeClubCode('0123456789' + 'ABCDEFGHJKMNPQRSTVWXYZ'.slice(0, 0))).toBeNull();
  });

  it('非法长度返回 null', () => {
    expect(normalizeClubCode('')).toBeNull();
    expect(normalizeClubCode('ABCDEFG')).toBeNull();
    expect(normalizeClubCode('ABCDEFGHI')).toBeNull();
  });

  it('字母表外字符返回 null', () => {
    expect(normalizeClubCode('ABCDEF7U')).toBeNull();
    expect(normalizeClubCode('ABCDEFGU')).toBeNull();
    expect(normalizeClubCode('ABCDEFG!')).toBeNull();
  });

  it('formatClubCode 输出 XXXX-XXXX；失败时回落 trim + 大写', () => {
    expect(formatClubCode('abcd-efgh')).toBe('ABCD-EFGH');
    expect(formatClubCode(' oiloiloi ')).toBe('0110-1101');
    expect(formatClubCode(' short ')).toBe('SHORT');
    expect(formatClubCode(' bad!code')).toBe('BAD!CODE');
  });

  it('isClubCodeComplete 与 normalizeClubCode 一致', () => {
    expect(isClubCodeComplete('ABCDEFGH')).toBe(true);
    expect(isClubCodeComplete('abcd-efgh')).toBe(true);
    expect(isClubCodeComplete('ABCDEFG')).toBe(false);
    expect(isClubCodeComplete('ABCDEF!H')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 限流锁 / 加入文案 / 错误文案
// ---------------------------------------------------------------------------

describe('describeRateLock', () => {
  const NOW = 1_000_000;
  const MINUTE = 60_000;

  it('null / undefined / 已过期 → 未锁定', () => {
    expect(describeRateLock(null, NOW)).toEqual({
      locked: false,
      remainingMs: 0,
      remainingMinutes: 0,
      message: '',
    });
    expect(describeRateLock(undefined, NOW).locked).toBe(false);
    expect(describeRateLock(NOW - 1, NOW).locked).toBe(false);
    expect(describeRateLock(Number.NaN, NOW).locked).toBe(false);
  });

  it('剩余 1ms → 至少 1 分钟', () => {
    const view = describeRateLock(NOW + 1, NOW);
    expect(view.locked).toBe(true);
    expect(view.remainingMs).toBe(1);
    expect(view.remainingMinutes).toBe(1);
  });

  it('剩余 1 分钟 / 60 分钟', () => {
    expect(describeRateLock(NOW + MINUTE, NOW).remainingMinutes).toBe(1);
    expect(describeRateLock(NOW + 60 * MINUTE, NOW).remainingMinutes).toBe(60);
  });

  it('锁定中文案温和且包含分钟数', () => {
    const view = describeRateLock(NOW + 3 * MINUTE, NOW);
    expect(view.message).toBe(
      '兑换通道已暂时锁定，约 3 分钟后恢复，请稍后再试或联系院长',
    );
  });
});

describe('describeClubApiError', () => {
  const NOW = 1_000_000;

  function err(patch: {
    kind?: string;
    errorCode?: string | null;
    message?: string;
    lockedUntilMs?: number | null;
  }) {
    return {
      kind: patch.kind ?? 'http',
      errorCode: patch.errorCode ?? null,
      message: patch.message ?? '原始错误',
      lockedUntilMs: patch.lockedUntilMs,
    };
  }

  it('network / timeout', () => {
    expect(describeClubApiError(err({ kind: 'network' }), NOW)).toBe('网络未连通，请稍后重试');
    expect(describeClubApiError(err({ kind: 'timeout' }), NOW)).toBe('请求超时，请稍后重试');
  });

  it('auth.temp_locked：锁未过期用 describeRateLock 文案', () => {
    expect(
      describeClubApiError(err({ errorCode: 'auth.temp_locked', lockedUntilMs: NOW + 120_000 }), NOW),
    ).toBe('兑换通道已暂时锁定，约 2 分钟后恢复，请稍后再试或联系院长');
  });

  it('auth.temp_locked：锁已过期回落 message / 兜底文案', () => {
    expect(
      describeClubApiError(err({ errorCode: 'auth.temp_locked', lockedUntilMs: NOW }), NOW),
    ).toBe('原始错误');
    expect(
      describeClubApiError(err({ errorCode: 'auth.temp_locked', message: '', lockedUntilMs: NOW }), NOW),
    ).toBe('操作太频繁，请稍后再试');
  });

  it('kind=http 且 lockedUntilMs 有效 → 限流文案', () => {
    expect(
      describeClubApiError(err({ lockedUntilMs: NOW + 60_000 }), NOW),
    ).toBe('兑换通道已暂时锁定，约 1 分钟后恢复，请稍后再试或联系院长');
  });

  it('各业务错误码逐一映射', () => {
    expect(describeClubApiError(err({ errorCode: 'auth.invite_invalid' }), NOW)).toBe(
      '邀请码无效或已过期，请向院长确认',
    );
    expect(describeClubApiError(err({ errorCode: 'auth.transfer_invalid' }), NOW)).toBe(
      '换机码无效或已过期，请重新生成',
    );
    expect(describeClubApiError(err({ errorCode: 'auth.bootstrap_forbidden' }), NOW)).toBe(
      '建院密钥不正确，或书院已经创建',
    );
    expect(describeClubApiError(err({ errorCode: 'auth.session_ended' }), NOW)).toBe(
      '会话已失效，请重新加入书院',
    );
    expect(describeClubApiError(err({ kind: 'unauthorized' }), NOW)).toBe(
      '会话已失效，请重新加入书院',
    );
    expect(describeClubApiError(err({ errorCode: 'auth.not_bound' }), NOW)).toBe(
      '当前尚未加入书院',
    );
    expect(describeClubApiError(err({ kind: 'not_bound' }), NOW)).toBe('当前尚未加入书院');
    expect(describeClubApiError(err({ errorCode: 'import.pack_version_downgrade' }), NOW)).toBe(
      '云端已有更高版本的书包，不能降级上传',
    );
    expect(describeClubApiError(err({ errorCode: 'import.pack_id_mismatch' }), NOW)).toBe(
      '书包编号与目标不一致，请重新选择文件',
    );
    expect(describeClubApiError(err({ errorCode: 'import.corrupted_file' }), NOW)).toBe(
      '书架文件不完整，请重新获取',
    );
  });

  it('未知错误回落 message.trim() / 兜底文案', () => {
    expect(describeClubApiError(err({ message: '  服务开小差了  ' }), NOW)).toBe('服务开小差了');
    expect(describeClubApiError(err({ message: '   ' }), NOW)).toBe('操作没有成功，请稍后重试');
  });
});

describe('formatInviteExpiry / formatTransferCodeHint / describeJoinQueueCopy', () => {
  const NOW = 1_000_000;
  const MINUTE = 60_000;
  const HOUR = 3_600_000;

  it('邀请码到期提示', () => {
    expect(formatInviteExpiry(NOW - 1, NOW)).toBe('已过期');
    expect(formatInviteExpiry(NOW, NOW)).toBe('已过期');
    expect(formatInviteExpiry(NOW + 1, NOW)).toBe('剩余 1 分钟');
    expect(formatInviteExpiry(NOW + 59 * MINUTE, NOW)).toBe('剩余 59 分钟');
    expect(formatInviteExpiry(NOW + HOUR, NOW)).toBe('剩余 1 小时');
    expect(formatInviteExpiry(NOW + 2 * HOUR + 1, NOW)).toBe('剩余 3 小时');
  });

  it('换机码提示', () => {
    expect(formatTransferCodeHint(NOW - 1, NOW)).toBe('换机码已过期，请重新生成');
    expect(formatTransferCodeHint(NOW + 1, NOW)).toBe(
      '1 分钟内有效，请在新设备切到“换机码恢复”输入',
    );
    expect(formatTransferCodeHint(NOW + 10 * MINUTE, NOW)).toBe(
      '10 分钟内有效，请在新设备切到“换机码恢复”输入',
    );
  });

  it('待同步条数文案', () => {
    expect(describeJoinQueueCopy(3)).toBe('3 条本地学习记录已妥善保存，加入书院后自动无损同步');
    expect(describeJoinQueueCopy(0)).toBe('本机暂无待同步记录，加入书院后会自动与云端对齐');
    expect(describeJoinQueueCopy(-1)).toBe('本机暂无待同步记录，加入书院后会自动与云端对齐');
  });
});

// ---------------------------------------------------------------------------
// 院长管理视图模型
// ---------------------------------------------------------------------------

describe('buildClubAdminOverviewView', () => {
  const NOW = 1_000_000;
  const SELF_ID = 'self';

  function baseInput(): ClubAdminOverviewInput {
    return {
      members: [
        {
          id: SELF_ID,
          displayName: '我',
          role: 'admin',
          avatarHue: posterHueToDegrees('orange'),
          status: 'active',
          activeSessions: 2,
        },
        {
          id: 'm2',
          displayName: '书友乙',
          role: 'member',
          avatarHue: 1_000,
          status: 'active',
          activeSessions: 1,
        },
        {
          id: 'm3',
          displayName: '离线者',
          role: 'member',
          avatarHue: posterHueToDegrees('leaf'),
          status: 'suspended',
          activeSessions: 0,
        },
      ],
      invites: [
        {
          id: 'inv1',
          note: ' 给新同学 ',
          createdByMemberId: SELF_ID,
          expiresAtMs: NOW + 3_600_000,
          createdAtMs: NOW,
        },
        {
          id: 'inv2',
          note: null,
          createdByMemberId: 'm2',
          expiresAtMs: NOW - 1,
          createdAtMs: NOW,
        },
      ],
      rateLimit: { redeemLockedUntilMs: NOW + 120_000, windowFailureCount: 4 },
    };
  }

  it('过滤非 active 成员并生成配额文案', () => {
    const view = buildClubAdminOverviewView(baseInput(), { selfMemberId: SELF_ID, nowMs: NOW });
    expect(view.activeCount).toBe(2);
    expect(view.memberLimit).toBe(CLUB_MEMBER_LIMIT);
    expect(view.memberQuotaLabel).toBe('2 / 10');
    expect(view.activeMembers.map((member) => member.id)).toEqual([SELF_ID, 'm2']);
  });

  it('自身不可移出不可转让；普通成员可移出可转让', () => {
    const view = buildClubAdminOverviewView(baseInput(), { selfMemberId: SELF_ID, nowMs: NOW });
    const self = view.activeMembers.find((member) => member.id === SELF_ID);
    const other = view.activeMembers.find((member) => member.id === 'm2');
    expect(self?.removable).toBe(false);
    expect(self?.transferable).toBe(false);
    expect(self?.isSelf).toBe(true);
    expect(self?.isAdmin).toBe(true);
    expect(self?.roleLabel).toBe('院长');
    expect(other?.removable).toBe(true);
    expect(other?.transferable).toBe(true);
    expect(other?.roleLabel).toBe('书友');
    expect(other?.hue).toBe(degreesToPosterHue(1_000));
  });

  it('设备标签与锁状态', () => {
    const view = buildClubAdminOverviewView(baseInput(), { selfMemberId: SELF_ID, nowMs: NOW });
    expect(view.activeMembers[0]?.sessionLabel).toBe('2 台设备');
    expect(view.lock.locked).toBe(true);
    expect(view.lock.remainingMinutes).toBe(2);
    expect(view.windowFailureCount).toBe(4);
  });

  it('邀请码备注与到期标签', () => {
    const view = buildClubAdminOverviewView(baseInput(), { selfMemberId: SELF_ID, nowMs: NOW });
    expect(view.invites[0]?.noteLabel).toBe('给新同学');
    expect(view.invites[0]?.expiryLabel).toBe('剩余 1 小时');
    expect(view.invites[1]?.noteLabel).toBe('未备注');
    expect(view.invites[1]?.expiryLabel).toBe('已过期');
  });

  it('describeMemberRole', () => {
    expect(describeMemberRole('admin')).toBe('院长');
    expect(describeMemberRole('member')).toBe('书友');
    expect(describeMemberRole('')).toBe('书友');
  });
});

describe('describeInlineConfirmLabel / describeLogoutAllLabel / formatDeviceShortCode', () => {
  it('行内确认文案', () => {
    expect(describeInlineConfirmLabel('remove', false)).toBe('移出书院');
    expect(describeInlineConfirmLabel('remove', true)).toBe('确认移出？');
    expect(describeInlineConfirmLabel('transfer', false)).toBe('转让院长');
    expect(describeInlineConfirmLabel('transfer', true)).toBe('确认转让院长？');
  });

  it('退出全部设备文案', () => {
    expect(describeLogoutAllLabel(false)).toBe('退出我的全部设备');
    expect(describeLogoutAllLabel(true)).toBe('再次点击确认退出全部设备');
  });

  it('设备短码', () => {
    expect(formatDeviceShortCode('abcdefghijk')).toBe('abcdefgh');
    expect(formatDeviceShortCode('  abcd  ')).toBe('abcd');
    expect(formatDeviceShortCode('   ')).toBe('本机设备');
    expect(formatDeviceShortCode('')).toBe('本机设备');
  });
});
