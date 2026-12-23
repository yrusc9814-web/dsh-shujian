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
import {
  SPRINT_BASE_SECONDS,
  SPRINT_GRACE_SECONDS,
  SPRINT_QUESTION_COUNT,
  toShanghaiDate,
  toShanghaiWeekStart,
} from '@glint/core';

import type {
  CloudPackManifestEntry,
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
  /** 当前是否处于「可发起新一期」的窗口（无赛事，或上一期已结束且已跨上海自然周）。 */
  readonly createWindowOpen: boolean;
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

/**
 * 冲榜倒计时展示口径（可用性修复 阻断-1 / 小问题-3）。
 *
 * 服务端 `deadlineMs` 含 30 秒宽限期（`@glint/core` 的 `SPRINT_GRACE_SECONDS`），
 * 直接展示会让 UI 从 05:15 起跳、并在「看似还有 30 秒」时已判超时。
 * 本函数把展示值扣除宽限期并钳制到答题时长上限 `baseSeconds`（300），
 * 所以刚进入显示 05:00；宽限期尾部显示 00:00 但实际剩余仍 > 0。
 *
 * 交卷 / 超时判定见 `shouldAutoSubmitSprintQuiz`（显示到 00:00 立即交卷，
 * 仍在服务端截止时间内、照常计成绩）。非法输入一律回落 0。
 */
export function computeSprintDisplayRemainingSeconds(
  deadlineMs: number,
  serverNowMs: number,
  elapsedSinceFetchMs: number,
  graceSeconds: number,
  baseSeconds: number,
): number {
  const serverRemaining = computeSprintRemainingSeconds(deadlineMs, serverNowMs, elapsedSinceFetchMs);
  if (!Number.isFinite(graceSeconds) || !Number.isFinite(baseSeconds)) {
    // 宽限 / 上限参数非法：直接按 0 处理（绝不展示无口径的倒计时）。
    return 0;
  }
  const grace = graceSeconds > 0 ? Math.floor(graceSeconds) : 0;
  const base = baseSeconds > 0 ? Math.floor(baseSeconds) : 0;
  return Math.min(base, Math.max(0, serverRemaining - grace));
}

/**
 * 冲榜赛到点自动交卷判定（T-M5-UX1-FIX-A / 问题 8）。
 *
 * 展示口径比服务端 `deadlineMs` 提前 30 秒（宽限只用于判定，不展示）：
 * 当倒计时走到 00:00（显示剩余 <= 0）时立即自动交卷——此时距离服务端截止
 * 仍有约 30 秒宽限，交卷照常落在截止时间内、照常计成绩。
 * 非法时间按到期处理，绝不把用户卡在 00:00 的答题页。
 */
export function shouldAutoSubmitSprintQuiz(
  deadlineMs: number,
  serverNowMs: number,
  elapsedSinceFetchMs: number,
): boolean {
  if (!Number.isFinite(deadlineMs) || !Number.isFinite(serverNowMs)) {
    return true;
  }
  return (
    computeSprintDisplayRemainingSeconds(
      deadlineMs,
      serverNowMs,
      elapsedSinceFetchMs,
      SPRINT_GRACE_SECONDS,
      SPRINT_BASE_SECONDS,
    ) <= 0
  );
}

/** 答题层左上返回 / 宿主物理返回的处置动作（阻断-1 确认层决策）。 */
export type SprintExitAction = 'show_confirm' | 'dismiss_confirm' | 'close';

/**
 * 冲榜赛中途离开的决策纯函数。
 *
 * - 答题中且确认层未开：打开确认（`show_confirm`）；
 * - 答题中且确认层已开：收起确认（`dismiss_confirm`）；
 * - 其余阶段（加载 / 交卷 / 结果 / 错误）：直接交给宿主关闭（`close`）。
 */
export function resolveSprintExitAction(input: {
  readonly quizActive: boolean;
  readonly confirmOpen: boolean;
}): SprintExitAction {
  if (!input.quizActive) {
    return 'close';
  }
  return input.confirmOpen ? 'dismiss_confirm' : 'show_confirm';
}

/** 冲榜赛本机答题草稿（落 `app_meta`，强杀 / 中途离开后可恢复）。 */
export interface SprintQuizAnswerDraftEntry {
  readonly questionId: string;
  readonly selectedOptionIndex?: number;
  readonly selectedBoolean?: boolean;
}

/** 冲榜赛本机答题草稿的持久化形状。 */
export interface SprintQuizDraft {
  readonly sprintId: string;
  readonly answers: readonly SprintQuizAnswerDraftEntry[];
  readonly index: number;
  readonly updatedAtMs: number;
}

/** 草稿里单条答案的最小校验（选项序号非负整数 / 布尔）。 */
function isDraftEntryValid(entry: unknown): entry is SprintQuizAnswerDraftEntry {
  if (typeof entry !== 'object' || entry === null) {
    return false;
  }
  const record = entry as Record<string, unknown>;
  if (typeof record.questionId !== 'string' || record.questionId.length === 0) {
    return false;
  }
  const option = record.selectedOptionIndex;
  const bool = record.selectedBoolean;
  if (option !== undefined && (typeof option !== 'number' || !Number.isInteger(option) || option < 0)) {
    return false;
  }
  if (bool !== undefined && typeof bool !== 'boolean') {
    return false;
  }
  if (option === undefined && bool === undefined) {
    return false;
  }
  return true;
}

/**
 * 草稿 → JSON 字符串。非法字段被安全化（不整体拒绝）；空草稿（无答案）
 * 返回空串，读取侧把空串当「无草稿」。
 */
export function serializeSprintQuizDraft(draft: SprintQuizDraft): string {
  if (typeof draft.sprintId !== 'string' || draft.sprintId.length === 0) {
    return '';
  }
  const validAnswers = draft.answers.filter(isDraftEntryValid);
  if (validAnswers.length === 0) {
    return '';
  }
  const clean: SprintQuizDraft = {
    sprintId: draft.sprintId,
    answers: validAnswers,
    index: Number.isInteger(draft.index) && draft.index >= 0 ? draft.index : 0,
    updatedAtMs: Number.isFinite(draft.updatedAtMs) ? draft.updatedAtMs : 0,
  };
  try {
    return JSON.stringify(clean);
  } catch {
    return '';
  }
}

/** 反序列化草稿；空串 / 坏 JSON / 结构不合法一律返回 null（绝不抛错打断答题）。 */
export function deserializeSprintQuizDraft(raw: string | null | undefined): SprintQuizDraft | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.sprintId !== 'string' || record.sprintId.length === 0) {
    return null;
  }
  if (!Array.isArray(record.answers)) {
    return null;
  }
  const answers = record.answers.filter(isDraftEntryValid);
  if (answers.length === 0) {
    return null;
  }
  const index =
    typeof record.index === 'number' && Number.isInteger(record.index) && record.index >= 0
      ? record.index
      : 0;
  const updatedAtMs =
    typeof record.updatedAtMs === 'number' && Number.isFinite(record.updatedAtMs)
      ? record.updatedAtMs
      : 0;
  return { sprintId: record.sprintId, answers, index, updatedAtMs };
}

/**
 * 恢复前按当前题目过滤草稿：
 * - `sprintId` 不符返回 null（绝不串场）；
 * - 草稿里 questionId 不在当前题目中的条目被丢弃，`index` 钳制到当前题数内；
 * - 全部条目被过滤后返回 null。
 */
export function restoreSprintQuizDraft(
  draft: SprintQuizDraft | null,
  input: { readonly sprintId: string; readonly questions: readonly { readonly id: string }[] },
): SprintQuizDraft | null {
  if (draft === null || draft.sprintId !== input.sprintId) {
    return null;
  }
  const knownIds = new Set(input.questions.map((question) => question.id));
  const answers = draft.answers.filter((entry) => knownIds.has(entry.questionId));
  if (answers.length === 0 || input.questions.length === 0) {
    return null;
  }
  return {
    sprintId: draft.sprintId,
    answers,
    index: Math.min(Math.max(0, draft.index), input.questions.length - 1),
    updatedAtMs: draft.updatedAtMs,
  };
}

/**
 * 结果页「不计入排行」的固定文案（阻断-1 超时成绩页）：中途离开 / 超时都走这句，
 * 明确「这次不计入排行，只算练习」。一人一场规则不变，不加重考入口。
 */
export const SPRINT_INELIGIBLE_RESULT_COPY =
  '中途离开，时间到了，这次不计入排行，只算练习' as const;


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

/** 发起答题赛所需的最小题量（与后端 10 题一致）。 */
export const SPRINT_PACK_MIN_QUESTIONS = SPRINT_QUESTION_COUNT;

/** 全部云端书包都不满 10 题时的提示文案。 */
export const SPRINT_NO_ELIGIBLE_PACK_COPY = '暂无满 10 题的云端书包，请先上传题包';

/** 发起答题赛选书 Chip 视图。 */
export interface SprintPackOption {
  readonly packId: string;
  readonly title: string;
  readonly questionCount: number;
  /** 客观题数（服务端提供且与总题数不同时用于展示口径）。 */
  readonly objectiveQuestionCount?: number;
  /** 题数不足 10 题时为 true（UI 禁用不可选）。 */
  readonly disabled: boolean;
  readonly label: string;
}

/** 发起答题赛选书视图模型。 */
export interface SprintPackSelection {
  readonly options: readonly SprintPackOption[];
  readonly defaultPackId: string | null;
  readonly selectedPackId: string | null;
  readonly hasEligiblePack: boolean;
  readonly emptyCopy: string | null;
}

/**
 * 解析用于发起答题赛的有效题量：优先客观题数（单点题 / 判断题），
 * 服务端未提供 `objectiveQuestionCount` 时回落总题数（兼容旧书包）。
 */
export function resolveSprintPackObjectiveCount(pack: {
  readonly questionCount: number;
  readonly objectiveQuestionCount?: number;
}): number {
  const raw =
    typeof pack.objectiveQuestionCount === 'number' && Number.isFinite(pack.objectiveQuestionCount)
      ? pack.objectiveQuestionCount
      : pack.questionCount;
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
}

/** 书包题量是否满足发起答题赛（至少 10 道客观题）。 */
export function isSprintPackEligible(pack: {
  readonly questionCount: number;
  readonly objectiveQuestionCount?: number;
}): boolean {
  return resolveSprintPackObjectiveCount(pack) >= SPRINT_PACK_MIN_QUESTIONS;
}

/**
 * 构建发起答题赛的书包选择视图：标出不足 10 题的禁用项，
 * 默认选中第一本满 10 题的合格书包；全部不合格时给出清晰提示。
 *
 * 混合题包以客观题数为准；若客观题数与总题数不同，Chip 文案标明「客观 N 题」，
 * 避免出现「总数 11 题但客观题只有 9 题却可选」的误导。
 */
export function buildSprintPackSelection(
  packs: readonly Pick<CloudPackManifestEntry, 'packId' | 'title' | 'questionCount' | 'objectiveQuestionCount'>[],
  selectedPackId?: string | null,
): SprintPackSelection {
  const options: SprintPackOption[] = packs.map((pack) => {
    const count = Number.isFinite(pack.questionCount)
      ? Math.max(0, Math.floor(pack.questionCount))
      : 0;
    const hasObjective =
      typeof pack.objectiveQuestionCount === 'number' && Number.isFinite(pack.objectiveQuestionCount);
    const objectiveCount = hasObjective
      ? Math.max(0, Math.floor(pack.objectiveQuestionCount as number))
      : count;
    const differsFromTotal = hasObjective && objectiveCount !== count;
    const title = pack.title.trim().length > 0 ? pack.title.trim() : pack.packId;
    const disabled = objectiveCount < SPRINT_PACK_MIN_QUESTIONS;
    const countLabel = differsFromTotal ? `客观 ${objectiveCount} 题` : `${objectiveCount} 题`;
    return {
      packId: pack.packId,
      title,
      questionCount: count,
      ...(hasObjective ? { objectiveQuestionCount: objectiveCount } : {}),
      disabled,
      label: disabled
        ? `${title} · ${countLabel}（不足 ${SPRINT_PACK_MIN_QUESTIONS} 题）`
        : `${title} · ${countLabel}`,
    };
  });
  const defaultPackId = options.find((option) => !option.disabled)?.packId ?? null;
  const requested =
    selectedPackId !== undefined && selectedPackId !== null && selectedPackId.length > 0
      ? options.find((option) => option.packId === selectedPackId && !option.disabled) ?? null
      : null;
  const effectiveSelectedId = requested?.packId ?? defaultPackId;
  return {
    options,
    defaultPackId,
    selectedPackId: effectiveSelectedId,
    hasEligiblePack: defaultPackId !== null,
    emptyCopy: defaultPackId === null ? SPRINT_NO_ELIGIBLE_PACK_COPY : null,
  };
}

/**
 * 解析实际用于发起比赛的书包：
 * - 指定了 `requestedPackId`：必须是满 10 题的合格书包，否则返回 null；
 * - 未指定：默认取第一本满 10 题的合格书包。
 */
export function resolveSprintCreatePack<
  T extends {
    readonly packId: string;
    readonly questionCount: number;
    readonly objectiveQuestionCount?: number;
  },
>(packs: readonly T[], requestedPackId?: string | null): T | null {
  const eligible = packs.filter((pack) => isSprintPackEligible(pack));
  if (requestedPackId !== undefined && requestedPackId !== null && requestedPackId.length > 0) {
    return eligible.find((pack) => pack.packId === requestedPackId) ?? null;
  }
  return eligible[0] ?? null;
}

/** 毫秒时间戳 → 上海自然周周一（`YYYY-MM-DD`）；非法输入返回 null。 */
function shanghaiWeekStartOfMs(epochMs: number): string | null {
  if (!Number.isFinite(epochMs)) {
    return null;
  }
  try {
    return toShanghaiWeekStart(toShanghaiDate(Math.trunc(epochMs)));
  } catch {
    return null;
  }
}

/** 规范化上海自然周周一；非法输入返回 null。 */
function normalizeShanghaiWeekStart(value: string): string | null {
  if (value.trim().length === 0) {
    return null;
  }
  try {
    return toShanghaiWeekStart(value);
  } catch {
    return null;
  }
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
      title: '周末答题赛',
      bookTitle: '',
      statusLine: options.isAdmin
        ? options.hasCloudPacks
          ? '院长可从云端已装书包发起一场 10 题答题赛'
          : '请先在书院管理上传云端书包，再发起答题赛'
        : '等院长发起周末答题赛，周末来拼手速',
      windowLabel: '',
      canStart: false,
      canCreate: options.isAdmin && options.hasCloudPacks,
      createWindowOpen: true,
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
    const rankLabel =
      submission.rank !== null
        ? `第 ${submission.rank} 名`
        : submission.eligibleForLeaderboard
          ? '已入榜，待结算'
          : '练习成绩';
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
      ? '周末答题赛 · 第一名'
      : submission.rank === 2
        ? '周末答题赛 · 第二名'
        : submission.rank === 3
          ? '周末答题赛 · 第三名'
          : '周末答题赛 · 入榜纪念';
    badgeSubtitle = `答对 ${submission.correctCount} 题 · 用时 ${submission.effectiveElapsedSec} 秒`;
  }
  // UX-03：上一期已结束且已跨上海自然周，允许院长发起本周新答题赛，
  // 同时保留历史结果（名次 / 徽章 / 小榜单）展示。
  const sprintEnded =
    phase === 'ended' ||
    phase === 'missed' ||
    sprint.settledAtMs !== null ||
    current.serverNowMs > sprint.windowEndMs;
  const sprintWeekStart =
    shanghaiWeekStartOfMs(sprint.windowStartMs) ?? normalizeShanghaiWeekStart(sprint.awardWeekStart);
  const currentWeekStart = shanghaiWeekStartOfMs(current.serverNowMs);
  const crossWeekEnded =
    sprintEnded &&
    sprintWeekStart !== null &&
    currentWeekStart !== null &&
    sprintWeekStart !== currentWeekStart;
  return {
    phase,
    phaseLabel: phaseLabels[phase],
    title: sprint.title,
    bookTitle: sprint.bookTitle,
    statusLine,
    windowLabel: describeSprintWindow(sprint),
    canStart: phase === 'not_started' || phase === 'in_progress',
    canCreate: crossWeekEnded && options.isAdmin && options.hasCloudPacks,
    createWindowOpen: crossWeekEnded,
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

/**
 * 同步写入一道题的答案，返回**新 Map**（不改原 Map）。
 *
 * 答题层必须在调用 `setAnswers` 之前用它算好下一帧，再把同一份 Map 交给草稿
 * 持久化：React 的 `setState` updater 可能延后执行，若落盘时再读 ref 会漏掉
 * 用户最后一次选择（离开 / 强杀后少一题）。
 */
export function applySprintAnswer<T extends {
  readonly selectedOptionIndex?: number;
  readonly selectedBoolean?: boolean;
}>(
  answers: ReadonlyMap<string, T>,
  question: Pick<SprintQuestion, 'id' | 'type'>,
  option: { readonly selectedOptionIndex?: number; readonly selectedBoolean?: boolean },
): ReadonlyMap<string, T> {
  const next = new Map<string, T>(answers);
  if (question.type === 'single_choice') {
    next.set(question.id, { selectedOptionIndex: option.selectedOptionIndex } as T);
  } else {
    next.set(question.id, { selectedBoolean: option.selectedBoolean } as T);
  }
  return next;
}

/** 上一题 / 下一题的索引步进（钳制在 `[0, questionCount - 1]`）。 */
export function stepSprintIndex(index: number, delta: number, questionCount: number): number {
  const last = Math.max(0, questionCount - 1);
  const safeIndex = Number.isFinite(index) ? Math.floor(index) : 0;
  const safeDelta = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  return Math.min(last, Math.max(0, safeIndex + safeDelta));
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
