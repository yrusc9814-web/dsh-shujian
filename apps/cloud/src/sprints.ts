/**
 * 周末限时 10 题冲榜赛 API（VAN-255）。
 *
 * 架构红线：
 * - 计分 / 截止时间 / 名次奖 100% 复用 `@glint/core/scoring`，本文件绝不重写公式；
 * - 冲榜赛成绩只写 `sprint_submissions`，绝不写入 `sync_events`，
 *   与日常客观题 `+2/+20` 隔离；
 * - 赛题在创建时冻结为 `questions_snapshot_json`，后续 R2 书包升级绝不影响判分；
 * - 未交卷前返回给前端的题目必须剥离判分字段；
 * - 服务端权威 `started_at_ms` + `min(window_end_ms, started_at_ms + 330s)` 截止，
 *   客户端时钟篡改无法延长。
 */
import { parseAndNormalizeBookPack } from '@glint/core/book-pack';
import {
  computeSprintDeadlineMs,
  evaluateSprintSubmission,
  getSprintRankReward,
  SPRINT_BASE_SECONDS,
  SPRINT_GRACE_SECONDS,
  SPRINT_QUESTION_COUNT,
  SPRINT_RANK_REWARDS,
  toShanghaiDate,
  toShanghaiWeekStart as weekStartOf,
} from '@glint/core/scoring';
import { Hono } from 'hono';

import { resolveBookPacksStore } from './d1-pack-store';
import { errorResponse, readJsonBody } from './http';
import type { AppEnv } from './types';

/** 上海时区固定偏移（UTC+8，零夏令时）。 */
const SHANGHAI_OFFSET_MS = 8 * 3_600_000;
/** 一天的毫秒数。 */
const MS_PER_DAY = 86_400_000;
/** 周五 18:00（上海）相对周一 00:00 的偏移：4 天 + 18 小时。 */
const FRIDAY_18_OFFSET_MS = 4 * MS_PER_DAY + 18 * 3_600_000;
/** 一周 7 天。 */
const WEEK_MS = 7 * MS_PER_DAY;
/** packId 安全校验（与 packs.ts 同口径）。 */
const PACK_ID_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
/** 冲榜赛标题最大长度。 */
const TITLE_MAX_LENGTH = 60;

/** 冻结快照中的一道客观题（single_choice / true_false）。 */
export type SprintQuestionSnapshot =
  | {
      readonly id: string;
      readonly type: 'single_choice';
      readonly prompt: string;
      readonly options: readonly string[];
      readonly correctOptionIndex: number;
      readonly referenceAnswer: string;
      readonly explanation: string;
      readonly evidenceQuote: string;
      readonly chapterIndex: number | null;
    }
  | {
      readonly id: string;
      readonly type: 'true_false';
      readonly prompt: string;
      readonly correctBoolean: boolean;
      readonly referenceAnswer: string;
      readonly explanation: string;
      readonly evidenceQuote: string;
      readonly chapterIndex: number | null;
    };

/** 与客户端一致的题目响应结构（未交卷时不含判分字段）。 */
export interface SprintQuestionView {
  readonly id: string;
  readonly type: 'single_choice' | 'true_false';
  readonly prompt: string;
  readonly options?: readonly string[];
  readonly referenceAnswer?: string;
  readonly explanation?: string;
  readonly evidenceQuote?: string;
  readonly chapterIndex?: number | null;
  readonly correctOptionIndex?: number;
  readonly correctBoolean?: boolean;
}

/** 冲榜提交的答案项。 */
export interface SprintAnswerInput {
  readonly questionId: string;
  readonly selectedOptionIndex?: number;
  readonly selectedBoolean?: boolean;
}

/** 规范化后的成员答案。 */
interface NormalizedAnswer {
  readonly questionId: string;
  readonly selectedOptionIndex?: number;
  readonly selectedBoolean?: boolean;
}

/** 活动行（D1 查询结构）。 */
export interface SprintEventRow {
  readonly id: string;
  readonly title: string;
  readonly pack_id: string;
  readonly pack_version: number;
  readonly book_title: string;
  readonly window_start_ms: number;
  readonly window_end_ms: number;
  readonly award_week_start: string;
  readonly questions_snapshot_json: string;
  readonly settled_at_ms: number | null;
  readonly created_by_member_id: string;
  readonly created_at_ms: number;
}

/** 提交行（D1 查询结构）。 */
export interface SprintSubmissionRow {
  readonly sprint_id: string;
  readonly member_id: string;
  readonly started_at_ms: number;
  readonly deadline_ms: number;
  readonly submitted_at_ms: number | null;
  readonly answers_json: string | null;
  readonly correct_count: number | null;
  readonly effective_elapsed_sec: number | null;
  readonly score: number | null;
  readonly eligible_for_leaderboard: number | null;
  readonly rank: number | null;
  readonly bonus_points: number;
}

/** 当日上海自然周的周五 18:00 与周日 23:59:59.999（epoch ms）。 */
export function currentWeekSprintWindow(nowMs: number): {
  readonly weekStart: string;
  readonly windowStartMs: number;
  readonly windowEndMs: number;
} {
  const shanghaiDate = toShanghaiDate(nowMs);
  const weekStart = weekStartOf(shanghaiDate);
  // weekStart 是上海周一 00:00；本地日期 -> 上海午夜的 epoch 偏移：
  // toShanghaiDate 用固定 +8h 偏移，因此上海周一 00:00 = UTC 周日 16:00。
  const [yearText = '1970', monthText = '1', dayText = '1'] = weekStart.split('-');
  const mondayStartUtcMs =
    Date.UTC(Number(yearText), Number(monthText) - 1, Number(dayText), 0, 0, 0, 0) - SHANGHAI_OFFSET_MS;
  const friday18Ms = mondayStartUtcMs + FRIDAY_18_OFFSET_MS;
  const sundayEndMs = mondayStartUtcMs + WEEK_MS - 1;
  // 若当前已过周五 18:00 且仍在周日 23:59:59 前，允许立即开赛。
  const windowStartMs = Math.min(friday18Ms, nowMs);
  return { weekStart, windowStartMs, windowEndMs: sundayEndMs };
}

/** 解析冻结快照。 */
export function parseQuestionSnapshot(rawJson: string): SprintQuestionSnapshot[] {
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return Array.isArray(parsed) ? (parsed as SprintQuestionSnapshot[]) : [];
  } catch {
    return [];
  }
}

/** 按题 id 归一化提交答案：仅保留合法数值 / 布尔形态。 */
function normalizeAnswers(raw: unknown): NormalizedAnswer[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: NormalizedAnswer[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return null;
    }
    const record = item as Record<string, unknown>;
    if (typeof record.questionId !== 'string' || record.questionId.length === 0) {
      return null;
    }
    const answer: {
      questionId: string;
      selectedOptionIndex?: number;
      selectedBoolean?: boolean;
    } = { questionId: record.questionId };
    if (record.selectedOptionIndex !== undefined) {
      if (
        typeof record.selectedOptionIndex !== 'number' ||
        !Number.isInteger(record.selectedOptionIndex) ||
        record.selectedOptionIndex < 0
      ) {
        return null;
      }
      answer.selectedOptionIndex = record.selectedOptionIndex;
    }
    if (record.selectedBoolean !== undefined) {
      if (typeof record.selectedBoolean !== 'boolean') {
        return null;
      }
      answer.selectedBoolean = record.selectedBoolean;
    }
    out.push(answer);
  }
  return out;
}

/** 判分：返回答对题数。 */
export function gradeSprintAnswers(
  snapshot: readonly SprintQuestionSnapshot[],
  answers: readonly NormalizedAnswer[],
): number {
  const byId = new Map<string, NormalizedAnswer>();
  for (const answer of answers) {
    byId.set(answer.questionId, answer);
  }
  let correct = 0;
  for (const question of snapshot) {
    const answer = byId.get(question.id);
    if (answer === undefined) {
      continue;
    }
    if (question.type === 'single_choice') {
      if (answer.selectedOptionIndex === question.correctOptionIndex) {
        correct += 1;
      }
    } else if (answer.selectedBoolean === question.correctBoolean) {
      correct += 1;
    }
  }
  return correct;
}

/** 对未交卷者脱敏：剥离 correctOptionIndex / correctBoolean。 */
function toPublicQuestion(question: SprintQuestionSnapshot): SprintQuestionView {
  if (question.type === 'single_choice') {
    return {
      id: question.id,
      type: question.type,
      prompt: question.prompt,
      options: question.options,
      chapterIndex: question.chapterIndex,
    };
  }
  return {
    id: question.id,
    type: question.type,
    prompt: question.prompt,
    chapterIndex: question.chapterIndex,
  };
}

/** 对已交卷者附完整判分详情。 */
function toGradedQuestion(question: SprintQuestionSnapshot): SprintQuestionView {
  if (question.type === 'single_choice') {
    return {
      id: question.id,
      type: question.type,
      prompt: question.prompt,
      options: question.options,
      chapterIndex: question.chapterIndex,
      correctOptionIndex: question.correctOptionIndex,
      referenceAnswer: question.referenceAnswer,
      explanation: question.explanation,
      evidenceQuote: question.evidenceQuote,
    };
  }
  return {
    id: question.id,
    type: question.type,
    prompt: question.prompt,
    chapterIndex: question.chapterIndex,
    correctBoolean: question.correctBoolean,
    referenceAnswer: question.referenceAnswer,
    explanation: question.explanation,
    evidenceQuote: question.evidenceQuote,
  };
}

/**
 * 唯一冲榜结算入口：对所有 `window_end_ms <= nowMs` 且未结算的赛事，
 * 按 `score DESC, effective_elapsed_sec ASC, submitted_at_ms ASC, member_id ASC`
 * 排定名次与 `+50 / +30 / +20` 奖励，并原子写入 `settled_at_ms = nowMs`。
 *
 * 幂等与并发安全：
 * - 同一批 `db.batch` 内先以 `WHERE settled_at_ms IS NULL` 原子认领赛事；
 * - 随后所有 `sprint_submissions` 写入都附带 `EXISTS (... settled_at_ms = ?)`
 *   条件 —— 并发失败的批次认领不到赛事，也绝不会覆盖已被成功认领批次
 *   写入的名次与奖励；
 * - 已结算赛事（`settled_at_ms IS NOT NULL`）不再触碰。
 */
export async function settleEndedSprints(db: D1Database, nowMs: number): Promise<void> {
  const ended = await db
    .prepare(
      'SELECT id FROM sprint_events WHERE settled_at_ms IS NULL AND window_end_ms <= ? ORDER BY window_end_ms ASC, id ASC',
    )
    .bind(nowMs)
    .all<{ id: string }>();
  for (const event of ended.results) {
    const submitters = await db
      .prepare(
        'SELECT s.member_id, s.score, s.effective_elapsed_sec, s.submitted_at_ms '
          + 'FROM sprint_submissions s INNER JOIN members m ON m.id = s.member_id '
          + 'WHERE s.sprint_id = ? AND s.submitted_at_ms IS NOT NULL AND s.eligible_for_leaderboard = 1 AND m.status = \'active\' '
          + 'ORDER BY s.score DESC, s.effective_elapsed_sec ASC, s.submitted_at_ms ASC, s.member_id ASC',
      )
      .bind(event.id)
      .all<{ member_id: string; score: number; effective_elapsed_sec: number; submitted_at_ms: number }>();
    const statements: D1PreparedStatement[] = [];
    // 1) 原子认领：只有本批次真正把 settled_at_ms 从 NULL 写成 nowMs 才算成功。
    statements.push(
      db
        .prepare('UPDATE sprint_events SET settled_at_ms = ? WHERE id = ? AND settled_at_ms IS NULL')
        .bind(nowMs, event.id),
    );
    // 2) 未入榜 / 未交卷行清零（受本批次认领成功条件保护）。
    statements.push(
      db
        .prepare(
          'UPDATE sprint_submissions SET rank = NULL, bonus_points = 0 WHERE sprint_id = ? '
            + 'AND EXISTS (SELECT 1 FROM sprint_events WHERE id = ? AND settled_at_ms = ?)',
        )
        .bind(event.id, event.id, nowMs),
    );
    submitters.results.forEach((row, index) => {
      const rank = index + 1;
      const bonus = getSprintRankReward(rank);
      statements.push(
        db
          .prepare(
            'UPDATE sprint_submissions SET rank = ?, bonus_points = ? WHERE sprint_id = ? AND member_id = ? '
              + 'AND EXISTS (SELECT 1 FROM sprint_events WHERE id = ? AND settled_at_ms = ?)',
          )
          .bind(rank, bonus, event.id, row.member_id, event.id, nowMs),
      );
    });
    await db.batch(statements);
  }
}

/** 读取某成员某上海自然周已结算的冲榜加分总和。 */
export async function sumSprintBonusForWeek(
  db: D1Database,
  memberId: string,
  weekStart: string,
): Promise<number> {
  const row = await db
    .prepare(
      'SELECT COALESCE(SUM(s.bonus_points), 0) AS total FROM sprint_submissions s '
        + 'INNER JOIN sprint_events e ON e.id = s.sprint_id '
        + 'WHERE s.member_id = ? AND e.award_week_start = ? AND e.settled_at_ms IS NOT NULL',
    )
    .bind(memberId, weekStart)
    .first<{ total: number }>();
  return row?.total ?? 0;
}

/** 活跃或最近一期赛事行。 */
async function findCurrentSprintEvent(db: D1Database, nowMs: number): Promise<SprintEventRow | null> {
  // 优先进行中（window_end_ms >= nowMs），否则最近结束的一期。
  const active = await db
    .prepare('SELECT * FROM sprint_events WHERE window_end_ms >= ? ORDER BY window_end_ms ASC, created_at_ms DESC LIMIT 1')
    .bind(nowMs)
    .first<SprintEventRow>();
  if (active !== null) {
    return active;
  }
  return db
    .prepare('SELECT * FROM sprint_events ORDER BY window_end_ms DESC, created_at_ms DESC LIMIT 1')
    .first<SprintEventRow>();
}

/** 读取某成员对某期赛事的提交行。 */
async function findSubmission(
  db: D1Database,
  sprintId: string,
  memberId: string,
): Promise<SprintSubmissionRow | null> {
  return db
    .prepare('SELECT * FROM sprint_submissions WHERE sprint_id = ? AND member_id = ?')
    .bind(sprintId, memberId)
    .first<SprintSubmissionRow>();
}

/** 成员参赛态：not_started | in_progress | submitted | missed。 */
export type SprintMemberState = 'not_started' | 'in_progress' | 'submitted' | 'missed';

/** 计算成员参赛态。 */
function resolveMemberState(
  submission: SprintSubmissionRow | null,
  event: SprintEventRow,
  nowMs: number,
): SprintMemberState {
  if (submission === null) {
    return event.window_end_ms < nowMs ? 'missed' : 'not_started';
  }
  if (submission.submitted_at_ms !== null) {
    return 'submitted';
  }
  return event.window_end_ms < nowMs || submission.deadline_ms < nowMs ? 'missed' : 'in_progress';
}

/** 构建当期排行榜（仅入榜且已交卷）。 */
async function querySprintLeaderboard(
  db: D1Database,
  sprintId: string,
): Promise<
  Array<{
    rank: number;
    memberId: string;
    displayName: string;
    avatarHue: number;
    score: number;
    correctCount: number;
    effectiveElapsedSec: number;
    bonusPoints: number;
  }>
> {
  const rows = await db
    .prepare(
      'SELECT s.member_id, m.display_name, m.avatar_hue, s.score, s.correct_count, s.effective_elapsed_sec, s.rank, s.bonus_points '
        + 'FROM sprint_submissions s INNER JOIN members m ON m.id = s.member_id '
        + 'WHERE s.sprint_id = ? AND s.submitted_at_ms IS NOT NULL AND s.eligible_for_leaderboard = 1 AND m.status = \'active\' '
        + 'ORDER BY s.score DESC, s.effective_elapsed_sec ASC, s.submitted_at_ms ASC, s.member_id ASC',
    )
    .bind(sprintId)
    .all<{
      member_id: string;
      display_name: string;
      avatar_hue: number;
      score: number;
      correct_count: number;
      effective_elapsed_sec: number;
      rank: number | null;
      bonus_points: number;
    }>();
  return rows.results.map((row, index) => ({
    rank: row.rank ?? index + 1,
    memberId: row.member_id,
    displayName: row.display_name,
    avatarHue: row.avatar_hue,
    score: row.score,
    correctCount: row.correct_count,
    effectiveElapsedSec: row.effective_elapsed_sec,
    bonusPoints: row.bonus_points,
  }));
}

/** 把提交行转为对外视图（未交卷返回 null）。 */
function toSubmissionView(row: SprintSubmissionRow, snapshot: readonly SprintQuestionSnapshot[]) {
  if (row.submitted_at_ms === null) {
    return null;
  }
  const answers = row.answers_json === null ? [] : (JSON.parse(row.answers_json) as NormalizedAnswer[]);
  return {
    answeredAtMs: row.submitted_at_ms,
    answers,
    correctCount: row.correct_count ?? 0,
    effectiveElapsedSec: row.effective_elapsed_sec ?? 0,
    score: row.score ?? 0,
    eligibleForLeaderboard: row.eligible_for_leaderboard === 1,
    rank: row.rank,
    bonusPoints: row.bonus_points,
    questions: snapshot.map(toGradedQuestion),
  };
}

/** 冲榜赛事件对外摘要。 */
function toEventView(event: SprintEventRow) {
  return {
    id: event.id,
    title: event.title,
    packId: event.pack_id,
    packVersion: event.pack_version,
    bookTitle: event.book_title,
    windowStartMs: event.window_start_ms,
    windowEndMs: event.window_end_ms,
    awardWeekStart: event.award_week_start,
    settledAtMs: event.settled_at_ms,
    createdAtMs: event.created_at_ms,
  };
}

/** `/api/v1/sprints/*` 路由（requireAuth 已在挂载点之上）。 */
export function createSprintRoutes() {
  const sprints = new Hono<AppEnv>();

  // -- GET /sprints/current ----------------------------------------------------
  sprints.get('/current', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.get('authMemberId');
    const db = c.env.DB;
    // 先幂等结算所有已结束赛事，保证周分口径实时一致。
    await settleEndedSprints(db, nowMs);

    const event = await findCurrentSprintEvent(db, nowMs);
    if (event === null) {
      return c.json({
        ok: true,
        serverNowMs: nowMs,
        sprint: null,
        memberState: null,
        submission: null,
        questions: [],
        leaderboard: [],
        rewards: { first: SPRINT_RANK_REWARDS[1], second: SPRINT_RANK_REWARDS[2], third: SPRINT_RANK_REWARDS[3] },
        rules: { questionCount: SPRINT_QUESTION_COUNT, baseSeconds: SPRINT_BASE_SECONDS, graceSeconds: SPRINT_GRACE_SECONDS },
      });
    }
    const snapshot = parseQuestionSnapshot(event.questions_snapshot_json);
    const submission = await findSubmission(db, event.id, memberId);
    const memberState = resolveMemberState(submission, event, nowMs);
    const submitted = submission !== null && submission.submitted_at_ms !== null;
    const leaderboard = await querySprintLeaderboard(db, event.id);
    const timer =
      submission !== null && submission.submitted_at_ms === null
        ? {
            startedAtMs: submission.started_at_ms,
            deadlineMs: submission.deadline_ms,
            remainingMs: Math.max(0, submission.deadline_ms - nowMs),
          }
        : null;

    return c.json({
      ok: true,
      serverNowMs: nowMs,
      sprint: toEventView(event),
      memberState,
      submission: submission === null ? null : toSubmissionView(submission, snapshot),
      questions: submitted ? snapshot.map(toGradedQuestion) : snapshot.map(toPublicQuestion),
      timer,
      leaderboard,
      rewards: { first: SPRINT_RANK_REWARDS[1], second: SPRINT_RANK_REWARDS[2], third: SPRINT_RANK_REWARDS[3] },
      rules: { questionCount: SPRINT_QUESTION_COUNT, baseSeconds: SPRINT_BASE_SECONDS, graceSeconds: SPRINT_GRACE_SECONDS },
    });
  });

  // -- POST /sprints/:sprintId/start --------------------------------------------
  sprints.post('/:sprintId/start', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.get('authMemberId');
    const sprintId = c.req.param('sprintId');
    const db = c.env.DB;
    const event = await db
      .prepare('SELECT * FROM sprint_events WHERE id = ?')
      .bind(sprintId)
      .first<SprintEventRow>();
    if (event === null) {
      return errorResponse(404, 'sync.failed_retry', undefined, '冲榜赛不存在。');
    }
    const snapshot = parseQuestionSnapshot(event.questions_snapshot_json);
    const existing = await findSubmission(db, sprintId, memberId);
    if (existing !== null) {
      if (existing.submitted_at_ms !== null) {
        return c.json({
          ok: true,
          alreadySubmitted: true,
          serverNowMs: nowMs,
          sprint: toEventView(event),
          startedAtMs: existing.started_at_ms,
          deadlineMs: existing.deadline_ms,
          remainingMs: 0,
          questions: [],
          submission: toSubmissionView(existing, snapshot),
        });
      }
      return c.json({
        ok: true,
        alreadySubmitted: false,
        serverNowMs: nowMs,
        sprint: toEventView(event),
        startedAtMs: existing.started_at_ms,
        deadlineMs: existing.deadline_ms,
        remainingMs: Math.max(0, existing.deadline_ms - nowMs),
        questions: snapshot.map(toPublicQuestion),
      });
    }
    if (nowMs < event.window_start_ms) {
      return Response.json(
        { ok: false, errorCode: 'sprint.not_started', message: '周末冲榜赛还没开赛，请在开赛时间后再来。' },
        { status: 409 },
      );
    }
    if (nowMs > event.window_end_ms) {
      return Response.json(
        { ok: false, errorCode: 'sprint.ended', message: '本期冲榜赛已经结束，下一期周末再来。' },
        { status: 409 },
      );
    }
    const deadlineMs = computeSprintDeadlineMs(nowMs, event.window_end_ms);
    await db
      .prepare(
        'INSERT INTO sprint_submissions (sprint_id, member_id, started_at_ms, deadline_ms, bonus_points) VALUES (?, ?, ?, ?, 0)',
      )
      .bind(sprintId, memberId, nowMs, deadlineMs)
      .run();
    return c.json({
      ok: true,
      alreadySubmitted: false,
      serverNowMs: nowMs,
      sprint: toEventView(event),
      startedAtMs: nowMs,
      deadlineMs,
      remainingMs: Math.max(0, deadlineMs - nowMs),
      questions: snapshot.map(toPublicQuestion),
    });
  });

  // -- POST /sprints/:sprintId/submit -------------------------------------------
  sprints.post('/:sprintId/submit', async (c) => {
    const nowMs = c.var.now();
    const memberId = c.get('authMemberId');
    const sprintId = c.req.param('sprintId');
    const db = c.env.DB;
    const body = await readJsonBody(c.req);
    if (body === null) {
      return errorResponse(400, 'sync.failed_retry');
    }
    const rawAnswers = body.answers;
    const normalized = normalizeAnswers(rawAnswers);
    if (normalized === null) {
      return errorResponse(400, 'sync.failed_retry');
    }
    const clientElapsedRaw = body.clientElapsedSeconds;
    let clientElapsedSeconds: number | null = null;
    if (clientElapsedRaw !== undefined && clientElapsedRaw !== null) {
      if (typeof clientElapsedRaw !== 'number' || !Number.isFinite(clientElapsedRaw) || clientElapsedRaw < 0) {
        return errorResponse(400, 'sync.failed_retry');
      }
      clientElapsedSeconds = Math.floor(clientElapsedRaw);
    }

    const event = await db
      .prepare('SELECT * FROM sprint_events WHERE id = ?')
      .bind(sprintId)
      .first<SprintEventRow>();
    if (event === null) {
      return errorResponse(404, 'sync.failed_retry', undefined, '冲榜赛不存在。');
    }
    const snapshot = parseQuestionSnapshot(event.questions_snapshot_json);
    const existing = await findSubmission(db, sprintId, memberId);
    if (existing === null) {
      return Response.json(
        { ok: false, errorCode: 'sprint.not_started', message: '请先点开始冲榜，再进行作答。' },
        { status: 409 },
      );
    }
    // 每人每期仅首次交卷有效：幂等返回首次记录，绝不覆盖。
    if (existing.submitted_at_ms !== null) {
      return c.json({
        ok: true,
        alreadySubmitted: true,
        serverNowMs: nowMs,
        sprint: toEventView(event),
        submission: toSubmissionView(existing, snapshot),
        leaderboard: await querySprintLeaderboard(db, event.id),
      });
    }

    const correctCount = gradeSprintAnswers(snapshot, normalized);
    const serverElapsedSeconds = Math.max(0, Math.floor((nowMs - existing.started_at_ms) / 1000));
    const evaluation = evaluateSprintSubmission({
      startedAtMs: existing.started_at_ms,
      windowEndMs: event.window_end_ms,
      submittedAtMs: nowMs,
      correctCount,
      serverElapsedSeconds,
      clientElapsedSeconds,
    });
    const answersJson = JSON.stringify(normalized);
    const eligible = evaluation.eligibleForLeaderboard ? 1 : 0;
    await db
      .prepare(
        'UPDATE sprint_submissions SET submitted_at_ms = ?, answers_json = ?, correct_count = ?, effective_elapsed_sec = ?, score = ?, eligible_for_leaderboard = ? '
          + 'WHERE sprint_id = ? AND member_id = ? AND submitted_at_ms IS NULL',
      )
      .bind(
        nowMs,
        answersJson,
        correctCount,
        evaluation.effectiveElapsedSeconds,
        evaluation.score,
        eligible,
        sprintId,
        memberId,
      )
      .run();
    const written = await findSubmission(db, sprintId, memberId);
    return c.json({
      ok: true,
      alreadySubmitted: false,
      serverNowMs: nowMs,
      sprint: toEventView(event),
      submission: written === null ? null : toSubmissionView(written, snapshot),
      leaderboard: await querySprintLeaderboard(db, event.id),
    });
  });

  return sprints;
}

/** `/api/v1/admin/sprints` 路由（requireAuth + requireAdmin 已在挂载点之上）。 */
export function createAdminSprintRoutes() {
  const adminSprints = new Hono<AppEnv>();

  // -- POST /admin/sprints -------------------------------------------------------
  adminSprints.post('/', async (c) => {
    const nowMs = c.var.now();
    const creatorMemberId = c.get('authMemberId');
    const db = c.env.DB;
    const bucket = resolveBookPacksStore(c.env);
    if (bucket === undefined) {
      return Response.json({ ok: false, errorCode: 'sync.failed_retry', message: '书包存储未配置。' }, { status: 503 });
    }
    const body = await readJsonBody(c.req);
    if (
      body === null ||
      typeof body.packId !== 'string' ||
      !PACK_ID_PATTERN.test(body.packId) ||
      body.packId.includes('..')
    ) {
      return errorResponse(400, 'import.glint_json_invalid');
    }
    const packId = body.packId;
    let title: string;
    if (body.title === undefined) {
      title = '周末限时冲榜赛';
    } else if (typeof body.title === 'string' && body.title.trim().length > 0 && body.title.length <= TITLE_MAX_LENGTH) {
      title = body.title.trim();
    } else {
      return errorResponse(400, 'sync.failed_retry');
    }

    const defaultWindow = currentWeekSprintWindow(nowMs);
    let windowStartMs = defaultWindow.windowStartMs;
    let windowEndMs = defaultWindow.windowEndMs;
    if (body.windowStartMs !== undefined || body.windowEndMs !== undefined) {
      if (
        typeof body.windowStartMs !== 'number' ||
        typeof body.windowEndMs !== 'number' ||
        !Number.isInteger(body.windowStartMs) ||
        !Number.isInteger(body.windowEndMs) ||
        body.windowEndMs <= body.windowStartMs
      ) {
        return errorResponse(400, 'sync.failed_retry');
      }
      windowStartMs = body.windowStartMs;
      windowEndMs = body.windowEndMs;
    }
    const awardWeekStart = weekStartOf(toShanghaiDate(windowEndMs));

    // 同一 award_week_start 仅允许 1 场名次奖（PRD 2.2.E）。
    const duplicate = await db
      .prepare('SELECT id FROM sprint_events WHERE award_week_start = ? LIMIT 1')
      .bind(awardWeekStart)
      .first<{ id: string }>();
    if (duplicate !== null) {
      return Response.json(
        { ok: false, errorCode: 'sprint.week_duplicate', message: '本周已经有一场冲榜赛了，下周再来发起吧。' },
        { status: 409 },
      );
    }

    // 从书包存储（R2 或 D1 分块）读取书包并解析。
    const object = await bucket.get('packs/' + packId + '.glint.json');
    if (object === null) {
      return errorResponse(404, 'import.corrupted_file');
    }
    let pack;
    try {
      const rawJson: unknown = JSON.parse(await object.text());
      pack = parseAndNormalizeBookPack(rawJson).pack;
    } catch {
      return errorResponse(400, 'import.glint_json_invalid');
    }

    const objective = pack.questions.filter(
      (question) => question.type === 'single_choice' || question.type === 'true_false',
    );
    let requestedIds: readonly string[] | undefined;
    if (body.questionIds !== undefined) {
      if (!Array.isArray(body.questionIds) || body.questionIds.some((id) => typeof id !== 'string')) {
        return errorResponse(400, 'sync.failed_retry');
      }
      requestedIds = body.questionIds as string[];
    }
    const candidates = requestedIds === undefined
      ? objective
      : objective.filter((question) => requestedIds!.includes(question.id));
    if (candidates.length < SPRINT_QUESTION_COUNT) {
      return Response.json(
        { ok: false, errorCode: 'sprint.not_enough_questions', message: '客观题不足 10 道，换一本书发起冲榜赛吧。' },
        { status: 400 },
      );
    }
    const snapshot: SprintQuestionSnapshot[] = candidates.slice(0, SPRINT_QUESTION_COUNT).map((question) => {
      if (question.type === 'single_choice') {
        return {
          id: question.id,
          type: 'single_choice',
          prompt: question.prompt,
          options: question.options,
          correctOptionIndex: question.correctOptionIndex,
          referenceAnswer: question.referenceAnswer,
          explanation: question.explanation,
          evidenceQuote: question.evidenceQuote,
          chapterIndex: question.chapterIndex ?? null,
        };
      }
      return {
        id: question.id,
        type: 'true_false',
        prompt: question.prompt,
        correctBoolean: question.correctAnswer,
        referenceAnswer: question.referenceAnswer,
        explanation: question.explanation,
        evidenceQuote: question.evidenceQuote,
        chapterIndex: question.chapterIndex ?? null,
      };
    });

    const sprintId = crypto.randomUUID();
    await db
      .prepare(
        'INSERT INTO sprint_events (id, title, pack_id, pack_version, book_title, window_start_ms, window_end_ms, award_week_start, questions_snapshot_json, settled_at_ms, created_by_member_id, created_at_ms) '
          + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)',
      )
      .bind(
        sprintId,
        title,
        packId,
        pack.packVersion,
        pack.book.title,
        windowStartMs,
        windowEndMs,
        awardWeekStart,
        JSON.stringify(snapshot),
        creatorMemberId,
        nowMs,
      )
      .run();
    const created = await db
      .prepare('SELECT * FROM sprint_events WHERE id = ?')
      .bind(sprintId)
      .first<SprintEventRow>();
    return c.json({ ok: true, sprint: created === null ? null : toEventView(created) });
  });

  return adminSprints;
}
