/**
 * T-M4-B5a 纯视图模型单测（VAN-254 / VAN-255）。
 *
 * 覆盖：
 * - 冲榜赛倒计时（服务端基准 + 本机单调流逝）、卡片视图态、3D 徽章条件；
 * - 亲友划线版本隔离分桶（同版精确 / 异版汇总 / 过滤本人与其它章节）；
 * - 个人打卡日历视图模型（上海自然月）；
 * - 拍一拍 409 / 换绑 auth.member_mismatch 温和错误文案。
 */
import { describe, expect, it } from 'vitest';

import { buildCalendarModel } from '../calendar-view-model';
import {
  buildSprintCardView,
  buildSprintQuestionOptions,
  computeSprintRemainingSeconds,
  countAnsweredQuestions,
  describeSprintWindow,
  formatShanghaiDateTime,
  formatSprintCountdown,
  isSprintOptionSelected,
  isSprintTimerExpired,
  readMonotonicNowMs,
  shouldShowSprintBadge,
  sprintScoreLabel,
} from '../sprint-view-model';
import { bucketPeerChapterHighlights, describePeerHighlightNote } from '../peer-highlights';
import { describeClubApiError } from '../view-model';
import type {
  ClubPeerHighlight,
  SprintCurrentResponse,
  SprintEventSummary,
  SprintSubmissionView,
} from '../../sync/club-api-client';

const SPRINT: SprintEventSummary = {
  id: 'sprint-1',
  title: '周末限时冲榜赛',
  packId: 'pack-1',
  packVersion: 1,
  bookTitle: '山月记',
  windowStartMs: Date.UTC(2026, 0, 16, 10, 0, 0),
  windowEndMs: Date.UTC(2026, 0, 18, 15, 59, 59, 999),
  awardWeekStart: '2026-01-12',
  settledAtMs: null,
  createdAtMs: Date.UTC(2026, 0, 16, 9, 0, 0),
};

const SERVER_NOW = SPRINT.windowStartMs + 60_000;

function baseCurrent(overrides: Partial<SprintCurrentResponse> = {}): SprintCurrentResponse {
  return {
    ok: true,
    serverNowMs: SERVER_NOW,
    sprint: SPRINT,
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

describe('冲榜赛倒计时：服务端权威基准 + 本机单调流逝', () => {
  it('剩余秒数 = deadline - serverNowMs - elapsed，篡改本机系统日期时间无效', () => {
    const deadline = SERVER_NOW + 330_000;
    expect(computeSprintRemainingSeconds(deadline, SERVER_NOW, 0)).toBe(330);
    // 本机流逝 30 秒 → 只剩 300 秒。
    expect(computeSprintRemainingSeconds(deadline, SERVER_NOW, 30_000)).toBe(300);
    // 流逝超过截止 → 钳制为 0。
    expect(computeSprintRemainingSeconds(deadline, SERVER_NOW, 999_000)).toBe(0);
    // 非法值安全归零。
    expect(computeSprintRemainingSeconds(Number.NaN, SERVER_NOW, 0)).toBe(0);
    expect(computeSprintRemainingSeconds(deadline, SERVER_NOW, -10_000)).toBe(330);
    expect(computeSprintRemainingSeconds(deadline, SERVER_NOW, Number.NaN)).toBe(330);
  });

  it('mm:ss 格式化与截止判定', () => {
    expect(formatSprintCountdown(330)).toBe('05:30');
    expect(formatSprintCountdown(65)).toBe('01:05');
    expect(formatSprintCountdown(0)).toBe('00:00');
    expect(formatSprintCountdown(-5)).toBe('00:00');
    expect(formatSprintCountdown(Number.NaN)).toBe('00:00');
    expect(isSprintTimerExpired(SERVER_NOW + 1000, SERVER_NOW, 2000)).toBe(true);
    expect(isSprintTimerExpired(SERVER_NOW + 5000, SERVER_NOW, 2000)).toBe(false);
  });

  it('时间窗口格式化为上海时间 MM-DD HH:mm', () => {
    // 2026-01-16 18:00 +08:00 = UTC 10:00
    expect(formatShanghaiDateTime(SPRINT.windowStartMs)).toBe('01-16 18:00');
    expect(describeSprintWindow(SPRINT)).toContain('01-16 18:00');
    expect(formatShanghaiDateTime(Number.NaN)).toBe('');
  });

  it('单调时钟读取器在可用时返回有限数、绝不以 Date.now 作为倒计时回退', () => {
    const value = readMonotonicNowMs();
    // Node / RN 测试运行时均提供 performance.now()；若缺失则必须返回 null。
    if (typeof (globalThis as { performance?: { now?: () => number } }).performance?.now === 'function') {
      expect(typeof value).toBe('number');
      expect(Number.isFinite(value as number)).toBe(true);
    } else {
      expect(value).toBeNull();
    }
  });
});

describe('冲榜赛卡片视图模型', () => {
  it('无赛事：院长可发起 / 书友等待，均不显示徽章', () => {
    const adminView = buildSprintCardView(null, { isAdmin: true, hasCloudPacks: true });
    expect(adminView.phase).toBe('none');
    expect(adminView.canCreate).toBe(true);
    expect(adminView.showBadge).toBe(false);
    const adminNoPack = buildSprintCardView(null, { isAdmin: true, hasCloudPacks: false });
    expect(adminNoPack.canCreate).toBe(false);
    const memberView = buildSprintCardView(null, { isAdmin: false, hasCloudPacks: true });
    expect(memberView.canCreate).toBe(false);
  });

  it('未开赛 / 进行中 / 已交卷入榜前三 / 超时练习四态', () => {
    const notStarted = buildSprintCardView(baseCurrent(), { isAdmin: false, hasCloudPacks: false });
    expect(notStarted.phase).toBe('not_started');
    expect(notStarted.canStart).toBe(true);
    expect(notStarted.showBadge).toBe(false);

    const inProgress = buildSprintCardView(
      baseCurrent({
        memberState: 'in_progress',
        timer: { startedAtMs: SERVER_NOW, deadlineMs: SERVER_NOW + 330_000, remainingMs: 330_000 },
      }),
      { isAdmin: false, hasCloudPacks: false },
    );
    expect(inProgress.phase).toBe('in_progress');
    expect(inProgress.statusLine).toContain('05:30');

    const topSubmission: SprintSubmissionView = {
      answeredAtMs: SERVER_NOW + 60_000,
      answers: [],
      correctCount: 10,
      effectiveElapsedSec: 60,
      score: 1240,
      eligibleForLeaderboard: true,
      rank: 1,
      bonusPoints: 50,
      questions: [],
    };
    const submitted = buildSprintCardView(
      baseCurrent({ memberState: 'submitted', submission: topSubmission }),
      { isAdmin: false, hasCloudPacks: false },
    );
    expect(submitted.phase).toBe('submitted');
    expect(submitted.showBadge).toBe(true);
    expect(submitted.badgeTitle).toBe('周末答题赛 · 第一名');
    expect(submitted.statusLine).toContain('第 1 名');

    const lateSubmission: SprintSubmissionView = {
      ...topSubmission,
      eligibleForLeaderboard: false,
      rank: null,
      bonusPoints: 0,
    };
    const late = buildSprintCardView(
      baseCurrent({ memberState: 'submitted', submission: lateSubmission }),
      { isAdmin: false, hasCloudPacks: false },
    );
    expect(late.showBadge).toBe(false);
    expect(late.statusLine).toContain('超时仅作练习不入榜');

    const ended = buildSprintCardView(
      baseCurrent({ serverNowMs: SPRINT.windowEndMs + 1000, memberState: 'missed' }),
      { isAdmin: false, hasCloudPacks: false },
    );
    expect(ended.phase).toBe('missed');
    expect(ended.canStart).toBe(false);
  });

  it('徽章条件：仅入榜且完赛 / 前三名', () => {
    const makeSub = (overrides: Partial<SprintSubmissionView>): SprintSubmissionView => ({
      answeredAtMs: 0,
      answers: [],
      correctCount: 8,
      effectiveElapsedSec: 120,
      score: 980,
      eligibleForLeaderboard: true,
      rank: 4,
      bonusPoints: 0,
      questions: [],
      ...overrides,
    });
    expect(shouldShowSprintBadge(null, null)).toBe(false);
    expect(shouldShowSprintBadge(makeSub({ eligibleForLeaderboard: false }), 'submitted')).toBe(false);
    expect(shouldShowSprintBadge(makeSub({ rank: 4 }), 'submitted')).toBe(true);
    expect(shouldShowSprintBadge(makeSub({ rank: 2 }), 'submitted')).toBe(true);
    expect(shouldShowSprintBadge(makeSub({ rank: null }), 'submitted')).toBe(true);
  });

  it('题目选项构建、选中判定与已答计数', () => {
    expect(buildSprintQuestionOptions({ id: 'q1', type: 'single_choice', prompt: 'p', options: ['甲', '乙'] })).toHaveLength(2);
    const tf = buildSprintQuestionOptions({ id: 'q2', type: 'true_false', prompt: 'p' });
    expect(tf).toHaveLength(2);
    expect(tf[0]?.label).toBe('正确');
    expect(isSprintOptionSelected({ selectedBoolean: true }, tf[0]!)).toBe(true);
    expect(isSprintOptionSelected({ selectedBoolean: false }, tf[0]!)).toBe(false);
    const sc = buildSprintQuestionOptions({ id: 'q1', type: 'single_choice', prompt: 'p', options: ['甲', '乙'] });
    expect(isSprintOptionSelected({ selectedOptionIndex: 1 }, sc[1]!)).toBe(true);
    expect(isSprintOptionSelected(undefined, sc[0]!)).toBe(false);
    const answered = new Map<string, { selectedOptionIndex?: number }>([
      ['q1', { selectedOptionIndex: 0 }],
      ['q2', { selectedOptionIndex: 1 }],
    ]);
    expect(countAnsweredQuestions(answered)).toBe(2);
    expect(sprintScoreLabel(980)).toBe('980');
    expect(sprintScoreLabel(-5)).toBe('0');
    expect(sprintScoreLabel(Number.NaN)).toBe('0');
  });
});

describe('亲友划线版本隔离分桶（VAN-254）', () => {
  const selfId = 'member-self';
  const item = (overrides: Partial<ClubPeerHighlight> = {}): ClubPeerHighlight => ({
    highlightId: 'hl-1',
    memberId: 'member-other',
    displayName: '书友甲',
    avatarHue: 120,
    packId: 'pack-1',
    packVersion: 2,
    chapterIndex: 1,
    paragraphIndex: 0,
    chapterContentHash: 'hash-a',
    quote: '段落原文',
    userNote: '我的批注',
    updatedAtMs: 100,
    ...overrides,
  });

  it('同版精确段落归入 anchored；异版 / 哈希变更 / 越界归入 summary', () => {
    const result = bucketPeerChapterHighlights({
      selfMemberId: selfId,
      packId: 'pack-1',
      packVersion: 2,
      chapterIndex: 1,
      chapterContentHash: 'hash-a',
      paragraphCount: 3,
      items: [
        item({ highlightId: 'anchored-1', paragraphIndex: 1 }),
        item({ highlightId: 'anchored-2', paragraphIndex: 1, updatedAtMs: 50 }),
        item({ highlightId: 'old-version', packVersion: 1, paragraphIndex: 0 }),
        item({ highlightId: 'hash-changed', chapterContentHash: 'hash-b', paragraphIndex: 0 }),
        item({ highlightId: 'out-of-range', paragraphIndex: 9 }),
        item({ highlightId: 'self', memberId: selfId, paragraphIndex: 0 }),
        item({ highlightId: 'other-chapter', chapterIndex: 2, paragraphIndex: 0 }),
      ],
    });
    expect(result.anchoredByParagraph.get(1)?.map((x) => x.highlightId)).toEqual([
      'anchored-2',
      'anchored-1',
    ]);
    expect(result.anchoredByParagraph.has(0)).toBe(false);
    expect(result.summary.map((x) => x.highlightId)).toEqual([
      'hash-changed',
      'old-version',
      'out-of-range',
    ]);
  });

  it('无 packId / packVersion 的本地书绝不精确落段，全部进 summary；去重 highlightId', () => {
    const local = bucketPeerChapterHighlights({
      selfMemberId: selfId,
      packId: null,
      packVersion: null,
      chapterIndex: 1,
      chapterContentHash: 'hash-a',
      paragraphCount: 2,
      items: [item({ highlightId: 'a' }), item({ highlightId: 'a' }), item({ highlightId: 'b', packVersion: null })],
    });
    expect(local.anchoredByParagraph.size).toBe(0);
    expect(local.summary.map((x) => x.highlightId)).toEqual(['a', 'b']);

    const dup = bucketPeerChapterHighlights({
      selfMemberId: selfId,
      packId: 'pack-1',
      packVersion: 2,
      chapterIndex: 1,
      chapterContentHash: 'hash-a',
      paragraphCount: 2,
      items: [item({ highlightId: 'dup' }), item({ highlightId: 'dup' })],
    });
    expect(dup.anchoredByParagraph.get(0)).toHaveLength(1);
  });

  it('批注摘要优先 userNote，缺省回落 quote', () => {
    expect(describePeerHighlightNote(item({ userNote: '  想法一  ' }))).toBe('想法一');
    expect(describePeerHighlightNote(item({ userNote: null }))).toBe('段落原文');
    expect(describePeerHighlightNote(item({ userNote: '   ' }))).toBe('段落原文');
  });
});

describe('个人打卡日历视图模型（上海自然月）', () => {
  it('按上海日期归集当月打卡日，过滤跨月日期', () => {
    // 2026-12-16 12:00 +08:00
    const nowMs = Date.UTC(2026, 11, 16, 4, 0, 0);
    const model = buildCalendarModel(
      ['2026-11-30', '2026-12-01', '2026-12-16', '2026-12-16', '2026-12-31', 'bad'],
      nowMs,
    );
    expect(model.monthLabel).toBe('十二月');
    expect(model.daysInMonth).toBe(31);
    expect(model.today).toBe(16);
    expect(model.checkedDays).toEqual([1, 16, 31]);
  });

  it('二月闰年与纯空集合', () => {
    const model = buildCalendarModel([], Date.UTC(2028, 1, 10, 4, 0, 0));
    expect(model.monthLabel).toBe('二月');
    expect(model.daysInMonth).toBe(29);
    expect(model.today).toBe(10);
    expect(model.checkedDays).toEqual([]);
  });
});

describe('温和错误文案映射', () => {
  it('拍一拍当日上限与换绑确认错误码', () => {
    expect(
      describeClubApiError(
        { kind: 'http', errorCode: 'club.poke_daily_limit', message: '' },
        Date.now(),
      ),
    ).toContain('今天已经拍过这位书友');
    expect(
      describeClubApiError(
        { kind: 'http', errorCode: 'auth.member_mismatch', message: '' },
        Date.now(),
      ),
    ).toContain('换机码');
  });
});
