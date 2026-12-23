/**
 * T-M5-UX3-round1（VAN-316）A 组：答题赛跨周 / 选书题量校验 / 离线刷新与空态。
 *
 * 纯视图模型直接导入断言；Hook / 页面接线只读源码，不加载 React / RN。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  buildSprintCardView,
  buildSprintPackSelection,
  resolveSprintCreatePack,
  SPRINT_NO_ELIGIBLE_PACK_COPY,
} from '../sprint-view-model';
import {
  CLUB_MANUAL_REFRESH_OFFLINE_COPY,
  CLUB_MANUAL_REFRESH_SYNCED_COPY,
  CLUB_MANUAL_REFRESH_UNAUTHORIZED_COPY,
  CLUB_OFFLINE_EMPTY_COPY,
  describeManualRefreshFeedback,
  shouldShowClubOfflineEmptyState,
} from '../view-model';
import type {
  SprintCurrentResponse,
  SprintEventSummary,
  SprintSubmissionView,
} from '../../sync/club-api-client';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

/**
 * 上一场（2026-01-14 周三 18:00 至 2026-01-16 周五 20:00，上海时间），
 * 所属上海自然周周一为 2026-01-12。
 */
const LAST_SPRINT: SprintEventSummary = {
  id: 'sprint-last-week',
  title: '周末答题赛 · 山月记',
  packId: 'pack-1',
  packVersion: 1,
  bookTitle: '山月记',
  windowStartMs: Date.UTC(2026, 0, 14, 10, 0, 0),
  windowEndMs: Date.UTC(2026, 0, 16, 12, 0, 0),
  awardWeekStart: '2026-01-12',
  settledAtMs: null,
  createdAtMs: Date.UTC(2026, 0, 14, 9, 0, 0),
};

/** 同一上海自然周（2026-01-16 周五 21:00）但赛事已结束。 */
const SAME_WEEK_AFTER_END_MS = Date.UTC(2026, 0, 16, 13, 0, 0);
/** 下一上海自然周（2026-01-19 周一 12:00）。 */
const NEXT_WEEK_MS = Date.UTC(2026, 0, 19, 4, 0, 0);

function buildCurrent(overrides: Partial<SprintCurrentResponse> = {}): SprintCurrentResponse {
  return {
    ok: true,
    serverNowMs: SAME_WEEK_AFTER_END_MS,
    sprint: LAST_SPRINT,
    memberState: 'not_started',
    submission: null,
    questions: [],
    timer: null,
    leaderboard: [],
    rewards: { first: 50, second: 30, third: 20 },
    rules: { questionCount: 10, baseSeconds: 300, graceSeconds: 30 },
    ...overrides,
  };
}

describe('UX-03：跨周才可发起新一期答题赛，且保留历史结果', () => {
  it('同一上海自然周内已结束（ended）不可新建', () => {
    const view = buildSprintCardView(buildCurrent(), { isAdmin: true, hasCloudPacks: true });
    expect(view.phase).toBe('ended');
    expect(view.canCreate).toBe(false);
    expect(view.createWindowOpen).toBe(false);
  });

  it('同一自然周内 settledAtMs 非空也不可新建', () => {
    const view = buildSprintCardView(
      buildCurrent({
        serverNowMs: LAST_SPRINT.windowEndMs - 60_000,
        sprint: { ...LAST_SPRINT, settledAtMs: LAST_SPRINT.windowEndMs - 120_000 },
      }),
      { isAdmin: true, hasCloudPacks: true },
    );
    expect(view.phase).toBe('ended');
    expect(view.canCreate).toBe(false);
  });

  it('跨到下一上海自然周后，院长且有云端书包可新建，历史结果仍保留', () => {
    const submission: SprintSubmissionView = {
      answeredAtMs: LAST_SPRINT.windowEndMs - 3_600_000,
      answers: [],
      correctCount: 9,
      effectiveElapsedSec: 88,
      score: 1120,
      eligibleForLeaderboard: true,
      rank: 2,
      bonusPoints: 30,
      questions: [],
    };
    const view = buildSprintCardView(
      buildCurrent({
        serverNowMs: NEXT_WEEK_MS,
        memberState: 'submitted',
        submission,
        leaderboard: [
          {
            rank: 1,
            memberId: 'm1',
            displayName: '书友甲',
            avatarHue: 120,
            score: 1200,
            correctCount: 10,
            effectiveElapsedSec: 70,
            bonusPoints: 50,
          },
          {
            rank: 2,
            memberId: 'm2',
            displayName: '书友乙',
            avatarHue: 200,
            score: 1120,
            correctCount: 9,
            effectiveElapsedSec: 88,
            bonusPoints: 30,
          },
        ],
      }),
      { isAdmin: true, hasCloudPacks: true },
    );
    expect(view.canCreate).toBe(true);
    expect(view.createWindowOpen).toBe(true);
    // 历史结果（名次 / 徽章 / 小榜单）照常保留。
    expect(view.phase).toBe('submitted');
    expect(view.statusLine).toContain('第 2 名');
    expect(view.showBadge).toBe(true);
    expect(view.badgeTitle).toBe('周末答题赛 · 第二名');
    expect(view.leaderboard).toHaveLength(2);
  });

  it('跨周但非院长 / 无合格云端书包不可新建', () => {
    const crossWeek = buildCurrent({ serverNowMs: NEXT_WEEK_MS });
    expect(buildSprintCardView(crossWeek, { isAdmin: false, hasCloudPacks: true }).canCreate).toBe(false);
    expect(buildSprintCardView(crossWeek, { isAdmin: true, hasCloudPacks: false }).canCreate).toBe(false);
    expect(buildSprintCardView(crossWeek, { isAdmin: true, hasCloudPacks: true }).canCreate).toBe(true);
  });

  it('跨周 missed 状态也可发起新一期', () => {
    const view = buildSprintCardView(
      buildCurrent({ serverNowMs: NEXT_WEEK_MS, memberState: 'missed' }),
      { isAdmin: true, hasCloudPacks: true },
    );
    expect(view.phase).toBe('missed');
    expect(view.canCreate).toBe(true);
    expect(view.createWindowOpen).toBe(true);
  });

  it('当前周之后尚未开赛 / 进行中不可新建', () => {
    const inWindow = buildSprintCardView(
      buildCurrent({ serverNowMs: LAST_SPRINT.windowStartMs + 60_000 }),
      { isAdmin: true, hasCloudPacks: true },
    );
    expect(inWindow.canCreate).toBe(false);
    expect(inWindow.createWindowOpen).toBe(false);
  });
});

describe('答题赛成绩文案：已入榜待结算', () => {
  const baseSubmission: SprintSubmissionView = {
    answeredAtMs: 0,
    answers: [],
    correctCount: 8,
    effectiveElapsedSec: 100,
    score: 900,
    eligibleForLeaderboard: true,
    rank: null,
    bonusPoints: 0,
    questions: [],
  };

  it('eligibleForLeaderboard === true 且 rank === null → 「已入榜，待结算」', () => {
    const view = buildSprintCardView(
      buildCurrent({ memberState: 'submitted', submission: baseSubmission }),
      { isAdmin: false, hasCloudPacks: false },
    );
    expect(view.statusLine).toContain('已入榜，待结算');
    expect(view.statusLine).not.toContain('练习成绩');
  });

  it('有 rank 显示排名；非 eligible 仍为练习成绩', () => {
    const ranked = buildSprintCardView(
      buildCurrent({ memberState: 'submitted', submission: { ...baseSubmission, rank: 3 } }),
      { isAdmin: false, hasCloudPacks: false },
    );
    expect(ranked.statusLine).toContain('第 3 名');

    const ineligible = buildSprintCardView(
      buildCurrent({
        memberState: 'submitted',
        submission: { ...baseSubmission, eligibleForLeaderboard: false, rank: null },
      }),
      { isAdmin: false, hasCloudPacks: false },
    );
    expect(ineligible.statusLine).toContain('超时仅作练习不入榜');
    expect(ineligible.statusLine).not.toContain('已入榜，待结算');
  });
});

describe('UX-16：发起答题赛选书与题量校验', () => {
  const packs = [
    { packId: 'pack-a', title: '小书包', questionCount: 5 },
    { packId: 'pack-b', title: '合格书包', questionCount: 12 },
    { packId: 'pack-c', title: '刚好十题', questionCount: 10 },
  ];

  it('不足 10 题标记禁用；默认选中第一本满 10 题的合格书包', () => {
    const selection = buildSprintPackSelection(packs);
    expect(selection.hasEligiblePack).toBe(true);
    expect(selection.emptyCopy).toBeNull();
    expect(selection.defaultPackId).toBe('pack-b');
    expect(selection.selectedPackId).toBe('pack-b');
    const small = selection.options.find((option) => option.packId === 'pack-a');
    expect(small?.disabled).toBe(true);
    expect(small?.label).toContain('不足 10 题');
    expect(selection.options.find((option) => option.packId === 'pack-c')?.disabled).toBe(false);
  });

  it('用户选择的合格书包生效；误选禁用书包回退默认', () => {
    expect(buildSprintPackSelection(packs, 'pack-c').selectedPackId).toBe('pack-c');
    expect(buildSprintPackSelection(packs, 'pack-a').selectedPackId).toBe('pack-b');
  });

  it('全部书包都不满 10 题时给出清晰提示', () => {
    const selection = buildSprintPackSelection([
      { packId: 'pack-x', title: '太少', questionCount: 3 },
      { packId: 'pack-y', title: '还差一题', questionCount: 9 },
    ]);
    expect(selection.hasEligiblePack).toBe(false);
    expect(selection.selectedPackId).toBeNull();
    expect(selection.emptyCopy).toBe('暂无满 10 题的云端书包，请先上传题包');
    expect(SPRINT_NO_ELIGIBLE_PACK_COPY).toBe('暂无满 10 题的云端书包，请先上传题包');
  });

  it('resolveSprintCreatePack：把所选合格书包传给创建逻辑', () => {
    expect(resolveSprintCreatePack(packs, 'pack-c')?.packId).toBe('pack-c');
    expect(resolveSprintCreatePack(packs, null)?.packId).toBe('pack-b');
    expect(resolveSprintCreatePack(packs, undefined)?.packId).toBe('pack-b');
    expect(resolveSprintCreatePack(packs, 'pack-a')).toBeNull();
    expect(resolveSprintCreatePack([], null)).toBeNull();
  });
});

describe('UX-15：手动刷新三分支提示', () => {
  it('同步与总览都在线成功 → 已与书院同步', () => {
    const feedback = describeManualRefreshFeedback({ syncStatus: 'synced', overviewFailure: 'none' });
    expect(feedback).toEqual({ message: '已与书院同步', tone: 'checkin', ok: true });
    expect(CLUB_MANUAL_REFRESH_SYNCED_COPY).toBe('已与书院同步');
  });

  it('离线 / 网络失败（任一环节）→ 当前离线，联网后会自动同步', () => {
    const expected = { message: '当前离线，联网后会自动同步', tone: 'poke', ok: false };
    expect(describeManualRefreshFeedback({ syncStatus: 'offline', overviewFailure: 'none' })).toEqual(expected);
    expect(describeManualRefreshFeedback({ syncStatus: 'synced', overviewFailure: 'offline' })).toEqual(expected);
    expect(describeManualRefreshFeedback({ syncStatus: 'offline', overviewFailure: 'offline' })).toEqual(expected);
    expect(describeManualRefreshFeedback({ syncStatus: 'not_configured', overviewFailure: 'none' })).toEqual(expected);
    expect(CLUB_MANUAL_REFRESH_OFFLINE_COPY).toBe('当前离线，联网后会自动同步');
  });

  it('登录失效 / 401 → 登录已失效，请到设置里重新加入', () => {
    const expected = { message: '登录已失效，请到设置里重新加入', tone: 'poke', ok: false };
    expect(describeManualRefreshFeedback({ syncStatus: 'unauthorized', overviewFailure: 'none' })).toEqual(expected);
    expect(describeManualRefreshFeedback({ syncStatus: 'synced', overviewFailure: 'unauthorized' })).toEqual(expected);
    expect(describeManualRefreshFeedback({ syncStatus: 'unauthorized', overviewFailure: 'offline' })).toEqual(expected);
    expect(CLUB_MANUAL_REFRESH_UNAUTHORIZED_COPY).toBe('登录已失效，请到设置里重新加入');
  });
});

describe('UX-19：新绑定无缓存离线空态', () => {
  it('无总览且离线才展示离线空态', () => {
    expect(CLUB_OFFLINE_EMPTY_COPY).toBe('离线中，暂无缓存数据');
    expect(shouldShowClubOfflineEmptyState({ hasOverview: false, offline: true })).toBe(true);
    expect(shouldShowClubOfflineEmptyState({ hasOverview: true, offline: true })).toBe(false);
    expect(shouldShowClubOfflineEmptyState({ hasOverview: false, offline: false })).toBe(false);
  });
});

describe('接线断言（源码只读）', () => {
  const useClubTabSource = readSource('../use-club-tab.ts');
  const viewSource = readSource('../ClubTabView.tsx');
  const settingsSource = readSource('../../settings/SettingsOverlay.tsx');

  it('ClubTabView：离线空态展示文案 + 重试，且隐藏 0 人 / 0 分与空动态墙', () => {
    expect(viewSource).toContain('CLUB_OFFLINE_EMPTY_COPY');
    expect(viewSource).toContain("overviewLoading ? '重试中…' : '重试'");
    expect(viewSource).toContain('void handleManualRefresh();');
    expect(viewSource).toContain('const offlineEmpty = offline && overview === null;');
    expect(viewSource).toContain('offlineEmpty\n        ? {}\n        : {\n            figures:');
    expect(viewSource).toContain('{!offlineEmpty ? (');
  });

  it('ClubTabView：发起区选书 Chip + 禁用不足 10 题 + 发起本周答题赛入口', () => {
    expect(viewSource).toContain('sprintPackSelection.options.map');
    expect(viewSource).toContain('option.disabled ? styles.packChipDisabled : undefined');
    expect(viewSource).toContain('SPRINT_NO_ELIGIBLE_PACK_COPY');
    expect(viewSource).toContain("'发起本周答题赛'");
    expect(viewSource).toContain('handleCreateSprint(sprintPackSelection.selectedPackId ?? undefined)');
  });

  it('use-club-tab：手动刷新按真实结果提示，不假报已同步', () => {
    expect(useClubTabSource).toContain('describeManualRefreshFeedback');
    expect(useClubTabSource).toContain('syncResult.status');
    expect(useClubTabSource).toContain('refreshOutcome.failure');
    expect(useClubTabSource).not.toContain("{ message: '已与书院同步', kind: 'checkin' }");
  });

  it('use-club-tab：发起比赛使用所选书包并校验题量', () => {
    expect(useClubTabSource).toContain('resolveSprintCreatePack');
    expect(useClubTabSource).toContain('requestedPackId ?? sprintPackSelection.selectedPackId');
    expect(useClubTabSource).toContain('packId: targetPack.packId');
    expect(useClubTabSource).not.toContain('const firstPack = manifest.manifest.packs[0];');
  });

  it('use-club-tab：总览同步最新 role 并刷新 selfRole / 云端书包', () => {
    expect(useClubTabSource).toContain('result.selfRole');
    expect(useClubTabSource).toContain('setSelfRole(latestRole)');
    expect(useClubTabSource).toContain('setCloudPacks([])');
  });

  it('SettingsOverlay：进入设置 / 同步时核对 /auth/me 最新角色', () => {
    expect(settingsSource).toContain('refreshClubSelfRole');
    expect(settingsSource).toContain('refreshClubRoleFromServer');
    expect(settingsSource).toContain('await refreshClubRoleFromServer();');
    expect(settingsSource).toContain('clubAdminVersion, clubHasBoundToken');
  });
});
