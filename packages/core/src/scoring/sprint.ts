/**
 * 冲榜赛（sprint）计时与计分（VAN-230）。
 *
 * 平台约束：纯函数、无 I/O，不读取宿主时间；截止时间与用时全部由调用方传入的
 * epoch 毫秒 / 秒数决定。冲榜分与日常分完全隔离：本模块不产生任何 `DailyScoreKind`
 * 事件，也不占用日常 20 题上限。
 */
import {
  SPRINT_BASE_SECONDS,
  SPRINT_GRACE_SECONDS,
  SPRINT_QUESTION_COUNT,
  SPRINT_RANK_REWARDS,
} from './rules';

/** 一次冲榜赛提交的原始数据。 */
export interface SprintSubmission {
  readonly startedAtMs: number;
  readonly windowEndMs: number;
  readonly submittedAtMs: number;
  readonly correctCount: number;
  readonly serverElapsedSeconds: number;
  readonly clientElapsedSeconds?: number | null;
}

/** 冲榜赛判定结果。 */
export interface SprintEvaluation {
  readonly eligibleForLeaderboard: boolean;
  readonly deadlineMs: number;
  readonly effectiveElapsedSeconds: number;
  readonly score: number;
}

/** 冲榜赛计时窗口（秒）：基准 + 宽限。 */
const SPRINT_WINDOW_SECONDS = SPRINT_BASE_SECONDS + SPRINT_GRACE_SECONDS;

/** 秒 -> 毫秒的换算系数。 */
const MS_PER_SECOND = 1000;

/**
 * 计算冲榜赛截止时间：`Math.min(windowEndMs, startedAtMs + (300 + 30) * 1000)`。
 */
export function computeSprintDeadlineMs(startedAtMs: number, windowEndMs: number): number {
  return Math.min(windowEndMs, startedAtMs + SPRINT_WINDOW_SECONDS * MS_PER_SECOND);
}

/** 把秒数归一化：非有限归 0，先 floor 再钳制到 >= 0。 */
function normalizeElapsedSeconds(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

/** 把答对题数归一化：非有限归 0，先 floor 再钳制到 [0, SPRINT_QUESTION_COUNT]。 */
function normalizeCorrectCount(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(SPRINT_QUESTION_COUNT, Math.max(0, Math.floor(value)));
}

/**
 * 计算冲榜赛得分：`correct * 100 + Math.max(0, 300 - elapsed)`。
 *
 * `correctCount` 先 floor 再钳制到 `[0, 10]`，`effectiveElapsedSeconds` 先 floor 再钳制
 * 到 `>= 0`；任一非有限值归 0。满分（10 题、0 秒）为 1300。
 */
export function computeSprintScore(
  correctCount: number,
  effectiveElapsedSeconds: number,
): number {
  const correct = normalizeCorrectCount(correctCount);
  const elapsed = normalizeElapsedSeconds(effectiveElapsedSeconds);
  return correct * 100 + Math.max(0, SPRINT_BASE_SECONDS - elapsed);
}

/**
 * 判定一次冲榜赛提交。
 *
 * - `deadlineMs = computeSprintDeadlineMs(startedAtMs, windowEndMs)`；
 * - `effectiveElapsedSeconds = max(server, client ?? 0)`，并按 `computeSprintScore` 的
 *   同一口径归一化（非有限归 0、floor、钳制 >= 0），保证结果确定性；
 * - `eligibleForLeaderboard = submittedAtMs <= deadlineMs`（恰好等于截止仍有效）；
 * - 超期提交仍返回分数，只是不入榜（转练习）。
 */
export function evaluateSprintSubmission(input: SprintSubmission): SprintEvaluation {
  const deadlineMs = computeSprintDeadlineMs(input.startedAtMs, input.windowEndMs);
  const serverElapsed = normalizeElapsedSeconds(input.serverElapsedSeconds);
  const clientElapsed = normalizeElapsedSeconds(input.clientElapsedSeconds ?? 0);
  const effectiveElapsedSeconds = Math.max(serverElapsed, clientElapsed);
  return {
    eligibleForLeaderboard: input.submittedAtMs <= deadlineMs,
    deadlineMs,
    effectiveElapsedSeconds,
    score: computeSprintScore(input.correctCount, effectiveElapsedSeconds),
  };
}

/**
 * 名次奖励：1 => 50，2 => 30，3 => 20，其余（小数 / NaN / Infinity / <= 0）=> 0。
 */
export function getSprintRankReward(rank: number): number {
  if (rank === 1) {
    return SPRINT_RANK_REWARDS[1];
  }
  if (rank === 2) {
    return SPRINT_RANK_REWARDS[2];
  }
  if (rank === 3) {
    return SPRINT_RANK_REWARDS[3];
  }
  return 0;
}
