/**
 * 周末限时冲榜赛纯视图模型（T-M4-B5a / VAN-255）。
 *
 * 零 React / RN / DB 依赖：
 * - 倒计时严格以服务端返回的 `(serverNowMs, startedAtMs, deadlineMs)` 为权威基准，
 *   结合本机单调流逝时长（由调用方传入 elapsedSinceFetchMs）计算剩余秒数；
 *   篡改本机系统日期时间无法延长截止时间；
 * - 视图态映射：未开赛 / 进行中 / 已交卷 / 已结束 / 无赛事；
 * - 文案生成与 3D 徽章展示条件。
 */
import type {
  SprintCurrentResponse,
  SprintEventSummary,
  SprintLeaderboardEntry,
  SprintMemberState,
  SprintQuestion,
  SprintSubmissionView,
} from '../sync/club-api-client';

/** 冲榜赛卡片视图态。 */
export type SprintPhase = 'none' | 'not_started' | 'in_progress' | 'submitted' | 'ended' | 'missed';

/** 冲榜赛视图模型。 */
export interface SprintCardView {
  readonly phase: SprintPhase;
  readonly phaseLabel: string;
  readonly title: string;
  readonly bookTitle: string;
  readonly statusLine: string;
  readonly windowLabel: string;
  readonly canStart: boolean;
  readonly canCreate: boolean;
  readonly showBadge: boolean;
  readonly badgeTitle: string | null;
  readonly badgeSubtitle: string | null;
  readonly mySubmission: SprintSubmissionView | null;
  readonly leaderboard: readonly SprintLeaderboardEntry[];
  readonly topRewardsLine: string;
}

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;

/** 将毫秒时间戳格式化为上海时间 `MM-DD HH:mm`（固定 +8h，与 core 口径一致）。 */
export function formatShanghaiDateTime(epochMs: number): string {
  if (!Number.isFinite(epochMs)) {
    return '';
  }
  const shifted = new Date(epochMs + 8 * MS_PER_HOUR);
  const month = `${shifted.getUTCMonth() + 1}`.padStart(2, '0');
  const day = `${shifted.getUTCDate()}`.padStart(2, '0');
  const hour = `${shifted.getUTCHours()}`.padStart(2, '0');
  const minute = `${shifted.getUTCMinutes()}`.padStart(2, '0');
  return `${month}-${day} ${hour}:${minute}`;
}

/** 窗口文案：`周五 18:00 至 周日 23:59`。 */
export function describeSprintWindow(sprint: SprintEventSummary): string {
  return `${formatShanghaiDateTime(sprint.windowStartMs)} 至 ${formatShanghaiDateTime(sprint.windowEndMs)}`;
}

/**
 * 读取本机单调时钟（毫秒）；运行时没有 `performance.now()` 时返回 `null`。
 *
 * 契约：倒计时绝不回退到 `Date.now()`（系统日期时间可被篡改）。
 * 缺少单调时钟时调用方应保持服务端锚点不前进（elapsed = 0），由服务端截止兜底。
 */
export function readMonotonicNowMs(): number | null {
  const perf = (globalThis as { readonly performance?: { now?: () => number } }).performance;
  if (perf !== undefined && typeof perf.now === 'function') {
    const value = perf.now();
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

/**
 * 剩余秒数：服务端权威基准 + 本机单调流逝时长。
 *
 * `remainingMsAtFetch = deadlineMs - serverNowMs`，再减去 `elapsedSinceFetchMs`
 * （调用方用单调时钟 `performance.now()` / `uptime` 差值给出，绝不用系统时间）。
 */
export function computeSprintRemainingSeconds(
  deadlineMs: number,
  serverNowMs: number,
  elapsedSinceFetchMs: number,
): number {
  if (!Number.isFinite(deadlineMs) || !Number.isFinite(serverNowMs)) {
    return 0;
  }
  const monotonic = Number.isFinite(elapsedSinceFetchMs) ? Math.max(0, elapsedSinceFetchMs) : 0;
  const remainingMs = deadlineMs - serverNowMs - monotonic;
  return Math.max(0, Math.ceil(remainingMs / MS_PER_SECOND));
}

/** 把剩余秒数格式化为 `mm:ss`。 */
export function formatSprintCountdown(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${`${minutes}`.padStart(2, '0')}:${`${seconds}`.padStart(2, '0')}`;
}

/** 是否展示 3D 曜石纪念徽章：完赛入榜或取得前三名。 */
export function shouldShowSprintBadge(
  submission: SprintSubmissionView | null,
  memberState: SprintMemberState | null,
): boolean {
  if (submission === null) {
    return false;
  }
  if (!submission.eligibleForLeaderboard) {
    return false;
  }
  if (submission.rank !== null && submission.rank >= 1 && submission.rank <= 3) {
    return true;
  }
  return memberState === 'submitted';
}

/** 构建冲榜赛卡片视图模型。 */
export function buildSprintCardView(
  current: SprintCurrentResponse | null,
  options: { readonly isAdmin: boolean; readonly hasCloudPacks: boolean },
): SprintCardView {
  const rewardsLine = '完赛前三名另有 +50 / +30 / +20 周榜加分';
  if (current === null || current.sprint === null) {
    return {
      phase: 'none',
      phaseLabel: '未开赛',
      title: '周末限时冲榜赛',
      bookTitle: '',
      statusLine: options.isAdmin
        ? options.hasCloudPacks
          ? '院长可从云端已装书包发起一场 10 题冲榜赛'
          : '请先在书院管理上传云端书包，再发起冲榜赛'
        : '等院长发起本周冲榜赛，周末来拼手速',
      windowLabel: '',
      canStart: false,
      canCreate: options.isAdmin && options.hasCloudPacks,
      showBadge: false,
      badgeTitle: null,
      badgeSubtitle: null,
      mySubmission: null,
      leaderboard: [],
      topRewardsLine: rewardsLine,
    };
  }
  const sprint = current.sprint;
  const submission = current.submission;
  const state = current.memberState;
  let phase: SprintPhase;
  if (state === 'submitted') {
    phase = 'submitted';
  } else if (state === 'in_progress') {
    phase = 'in_progress';
  } else if (state === 'missed') {
    phase = 'missed';
  } else if (current.serverNowMs < sprint.windowStartMs) {
    phase = 'not_started';
  } else if (current.serverNowMs > sprint.windowEndMs || sprint.settledAtMs !== null) {
    phase = 'ended';
  } else {
    phase = 'not_started';
  }
  const phaseLabels: Readonly<Record<SprintPhase, string>> = {
    none: '未开赛',
    not_started: '可参赛',
    in_progress: '进行中',
    submitted: '已交卷',
    ended: '已结算',
    missed: '已结束',
  };
  let statusLine: string;
  if (phase === 'submitted' && submission !== null) {
    const rankLabel = submission.rank !== null ? `第 ${submission.rank} 名` : '练习成绩';
    statusLine = submission.eligibleForLeaderboard
      ? `答对 ${submission.correctCount} 题 · 得分 ${submission.score} · ${rankLabel}`
      : `答对 ${submission.correctCount} 题 · 得分 ${submission.score} · 超时仅作练习不入榜`;
  } else if (phase === 'in_progress') {
    statusLine = current.timer === null
      ? '已开赛，点下方按钮继续作答'
      : `剩余 ${formatSprintCountdown(computeSprintRemainingSeconds(current.timer.deadlineMs, current.serverNowMs, 0))} · 10 题限时 5 分钟`;
  } else if (phase === 'ended') {
    statusLine = sprint.settledAtMs !== null ? '本期已结算，名次加分已计入周榜' : '本期已结束';
  } else if (phase === 'missed') {
    statusLine = '本期已结束，下一期周末再来';
  } else if (current.serverNowMs < sprint.windowStartMs) {
    statusLine = `${formatShanghaiDateTime(sprint.windowStartMs)} 开赛，10 题限时 5 分钟`;
  } else {
    statusLine = '开赛中 · 10 题限时 5 分钟，答对越多越快越高分';
  }
  const showBadge = shouldShowSprintBadge(submission, state);
  let badgeTitle: string | null = null;
  let badgeSubtitle: string | null = null;
  if (showBadge && submission !== null) {
    badgeTitle = submission.rank === 1
      ? '周末冲榜 · 第一名'
      : submission.rank === 2
        ? '周末冲榜 · 第二名'
        : submission.rank === 3
          ? '周末冲榜 · 第三名'
          : '周末冲榜 · 入榜纪念';
    badgeSubtitle = `答对 ${submission.correctCount} 题 · 用时 ${submission.effectiveElapsedSec} 秒`;
  }
  return {
    phase,
    phaseLabel: phaseLabels[phase],
    title: sprint.title,
    bookTitle: sprint.bookTitle,
    statusLine,
    windowLabel: describeSprintWindow(sprint),
    canStart: phase === 'not_started' || phase === 'in_progress',
    canCreate: false,
    showBadge,
    badgeTitle,
    badgeSubtitle,
    mySubmission: submission,
    leaderboard: current.leaderboard,
    topRewardsLine: rewardsLine,
  };
}

/** 冲榜赛题目列表 → 供答题层展示的选项结构。 */
export interface SprintQuizOptionView {
  readonly key: string;
  readonly label: string;
  readonly selectedOptionIndex?: number;
  readonly selectedBoolean?: boolean;
}

/** 取一道题的选项列表（单选转自 options，判断题固定 正确 / 错误）。 */
export function buildSprintQuestionOptions(question: SprintQuestion): readonly SprintQuizOptionView[] {
  if (question.type === 'single_choice') {
    return (question.options ?? []).map((label, index) => ({
      key: `${question.id}-opt-${index}`,
      label,
      selectedOptionIndex: index,
    }));
  }
  return [
    { key: `${question.id}-true`, label: '正确', selectedBoolean: true },
    { key: `${question.id}-false`, label: '错误', selectedBoolean: false },
  ];
}

/** 判断某选项是否已选中。 */
export function isSprintOptionSelected(
  answer: { readonly selectedOptionIndex?: number; readonly selectedBoolean?: boolean } | undefined,
  option: SprintQuizOptionView,
): boolean {
  if (answer === undefined) {
    return false;
  }
  if (option.selectedBoolean !== undefined) {
    return answer.selectedBoolean === option.selectedBoolean;
  }
  return option.selectedOptionIndex !== undefined && answer.selectedOptionIndex === option.selectedOptionIndex;
}

/** 一次完整作答是否已答完（用于交卷按钮提示）。 */
export function countAnsweredQuestions(
  answers: ReadonlyMap<string, { readonly selectedOptionIndex?: number; readonly selectedBoolean?: boolean }>,
): number {
  return answers.size;
}

/** 冲榜赛「我的总分」格式化展示（非负整数）。 */
export function sprintScoreLabel(score: number): string {
  return Number.isFinite(score) ? String(Math.max(0, Math.floor(score))) : '0';
}

/** 时间窗口是否已截止（基于服务端基准 + 本机单调流逝）。 */
export function isSprintTimerExpired(
  deadlineMs: number,
  serverNowMs: number,
  elapsedSinceFetchMs: number,
): boolean {
  return computeSprintRemainingSeconds(deadlineMs, serverNowMs, elapsedSinceFetchMs) <= 0;
}

/** 毫秒常量再导出（供测试断言）。 */
export const SPRINT_UI_MS = {
  second: MS_PER_SECOND,
  minute: MS_PER_MINUTE,
  hour: MS_PER_HOUR,
  day: MS_PER_DAY,
} as const;
