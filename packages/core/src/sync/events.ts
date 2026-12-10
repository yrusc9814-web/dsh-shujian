/**
 * 同步事件协议 Schema（VAN-233）。
 *
 * 用途：
 * - 定义客户端与云端之间 11 类同步事件的 Zod Schema 与 TypeScript 类型；
 * - 定义 Push / Pull / Bootstrap 协议信封 Schema；
 * - 提供阅读进度与卡片进度的纯函数状态合并（CRDT 风格，幂等且单调）。
 *
 * 约束：
 * - 所有对象一律 `z.strictObject`，拒绝未知字段（协议是双方契约，宁可拒绝也不猜）；
 * - `localDateSchema` 做真实公历日历校验，纯整数算法，不触碰任何宿主时间与时区 API；
 * - 本模块与 `srs` 完全解耦，不跨模块导入；
 * - 平台无关：只依赖 `zod`，不触碰任何 Node 专属 API。
 */
import { z } from 'zod';

/** 同步协议 schema 版本（协议变更时递增，旧版本一律拒绝）。 */
export const SYNC_SCHEMA_VERSION = 1;

/**
 * 纯整数公历日历校验：仅接受 `YYYY-MM-DD`（严格 4-2-2 位、全为 ASCII 数字、
 * 无任何空白），且年月日必须构成真实存在的公历日期（闰年规则正确）。
 *
 * 不依赖任何宿主时间 / 时区 / 本地化 API，保证 100% 确定性。
 */
function isValidCalendarDate(value: string): boolean {
  if (value.length !== 10) {
    return false;
  }
  // 严格模板：'YYYY-MM-DD'，逐位校验数字与连字符（拒绝 '+1'、'٢' 等非 ASCII 数字）。
  for (let i = 0; i < 10; i += 1) {
    const code = value.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isHyphen = i === 4 || i === 7;
    if (isHyphen ? code !== 45 : !isDigit) {
      return false;
    }
  }
  // 已确认全部是 ASCII 数字，可安全 parseInt。
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  // 每月天数表（下标 0..11 对应 1..12 月）；二月按公历闰年规则（4 年一闰、百年不闰、四百年再闰）。
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
  // month 已校验在 1..12，下标必然在界内。
  const maxDay = month === 2 && isLeapYear ? 29 : daysInMonth[month - 1]!;
  return day <= maxDay;
}

/** 同步事件自带的日历日期（YYYY-MM-DD，真实公历校验）。 */
export const localDateSchema = z
  .string()
  .refine(isValidCalendarDate, '必须是合法的 YYYY-MM-DD 日期');

/** trim 后非空字符串（clientEventId / deviceId / 各类业务 id 通用）。 */
const nonEmptyString = z.string().trim().min(1);

/** 非负整数（章节 / 段落 / epoch 等索引）。 */
const nonNegativeInt = z.number().int().nonnegative();

/** 正整数（回合数等）。 */
const positiveInt = z.number().int().positive();

/* ------------------------------------------------------------------ */
/* 公共信封                                                            */
/* ------------------------------------------------------------------ */

/**
 * 11 类事件共有的信封 shape：clientEventId、schemaVersion、localDate、historical。
 * 抽成常量供各事件 member 复用（type 与 payload 各自声明）。
 */
const syncEventEnvelopeShape = {
  clientEventId: nonEmptyString,
  /** 协议版本固定为 1；旧版本 / 未知版本（含 0、2、'1'）一律拒绝。 */
  schemaVersion: z.literal(SYNC_SCHEMA_VERSION),
  /** 事件业务发生日（客户端本地日历日），YYYY-MM-DD。 */
  localDate: localDateSchema,
  /** true = 历史补录事件：不产生积分，仅用于状态重建。 */
  historical: z.boolean().default(false),
} as const;

/* ------------------------------------------------------------------ */
/* 11 类事件 payload schema                                            */
/* ------------------------------------------------------------------ */

/** 阅读进度（最远进度）：携带 resetEpoch，重开书后进度只增不减。 */
export const readingProgressFurthestPayloadSchema = z.strictObject({
  bookId: nonEmptyString,
  chapterIndex: nonNegativeInt,
  paragraphIndex: nonNegativeInt,
  resetEpoch: nonNegativeInt,
});

/** 阅读进度（续读位置）。 */
export const readingProgressResumePayloadSchema = z.strictObject({
  bookId: nonEmptyString,
  chapterIndex: nonNegativeInt,
  paragraphIndex: nonNegativeInt,
});

/** 阅读进度（重置：重开书，epoch 递增）。 */
export const readingProgressResetPayloadSchema = z.strictObject({
  bookId: nonEmptyString,
  resetEpoch: nonNegativeInt,
});

/** 测验作答结果。 */
export const quizAttemptPayloadSchema = z.strictObject({
  questionId: nonEmptyString,
  questionType: z.enum(['single_choice', 'true_false', 'subjective']),
  status: z.enum(['graded', 'insufficient_evidence']),
  isCorrect: z.boolean().nullable(),
  aiScore: z.number().min(0).max(10).nullable(),
  selfRatedMastered: z.boolean().default(false),
});

/** 复习控制：暂停 / 恢复某题的复习计划。 */
export const reviewControlPayloadSchema = z.strictObject({
  questionId: nonEmptyString,
  action: z.enum(['pause', 'resume']),
});

/** 知识卡浏览进度：unseen → viewed → understood 单调格。 */
export const cardProgressPayloadSchema = z.strictObject({
  cardId: nonEmptyString,
  status: z.enum(['unseen', 'viewed', 'understood']),
});

/** 画笔（划线）新增或更新。 */
export const highlightUpsertPayloadSchema = z.strictObject({
  highlightId: nonEmptyString,
  bookId: nonEmptyString,
  chapterIndex: nonNegativeInt,
  paragraphIndex: nonNegativeInt,
  quote: nonEmptyString,
  note: nonEmptyString.optional(),
});

/** 画笔（划线）删除。 */
export const highlightDeletePayloadSchema = z.strictObject({
  highlightId: nonEmptyString,
});

/** 打卡动作完成。 */
export const actionCheckinPayloadSchema = z.strictObject({
  actionId: nonEmptyString,
  note: nonEmptyString.optional(),
});

/** 角色扮演一场完成。 */
export const roleplayCompletedPayloadSchema = z.strictObject({
  scenarioId: nonEmptyString,
  turns: positiveInt,
});

/** 俱乐部戳一戳。 */
export const clubPokePayloadSchema = z.strictObject({
  toMemberId: nonEmptyString,
});

/* ------------------------------------------------------------------ */
/* 11 类事件 union                                                     */
/* ------------------------------------------------------------------ */

/** 阅读进度（最远进度）事件。 */
const readingProgressFurthestEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('reading_progress_furthest'),
  payload: readingProgressFurthestPayloadSchema,
});

/** 阅读进度（续读位置）事件。 */
const readingProgressResumeEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('reading_progress_resume'),
  payload: readingProgressResumePayloadSchema,
});

/** 阅读进度（重置）事件。 */
const readingProgressResetEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('reading_progress_reset'),
  payload: readingProgressResetPayloadSchema,
});

/** 测验作答事件。 */
const quizAttemptEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('quiz_attempt'),
  payload: quizAttemptPayloadSchema,
});

/** 复习控制事件。 */
const reviewControlEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('review_control'),
  payload: reviewControlPayloadSchema,
});

/** 知识卡进度事件。 */
const cardProgressEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('card_progress'),
  payload: cardProgressPayloadSchema,
});

/** 画笔新增 / 更新事件。 */
const highlightUpsertEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('highlight_upsert'),
  payload: highlightUpsertPayloadSchema,
});

/** 画笔删除事件。 */
const highlightDeleteEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('highlight_delete'),
  payload: highlightDeletePayloadSchema,
});

/** 打卡动作事件。 */
const actionCheckinEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('action_checkin'),
  payload: actionCheckinPayloadSchema,
});

/** 角色扮演完成事件。 */
const roleplayCompletedEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('roleplay_completed'),
  payload: roleplayCompletedPayloadSchema,
});

/** 俱乐部戳一戳事件。 */
const clubPokeEventSchema = z.strictObject({
  ...syncEventEnvelopeShape,
  type: z.literal('club_poke'),
  payload: clubPokePayloadSchema,
});

/** 全体同步事件的判别 union：未知 type 一律拒绝。 */
export const syncEventSchema = z.discriminatedUnion('type', [
  readingProgressFurthestEventSchema,
  readingProgressResumeEventSchema,
  readingProgressResetEventSchema,
  quizAttemptEventSchema,
  reviewControlEventSchema,
  cardProgressEventSchema,
  highlightUpsertEventSchema,
  highlightDeleteEventSchema,
  actionCheckinEventSchema,
  roleplayCompletedEventSchema,
  clubPokeEventSchema,
]);

/** 解析后的同步事件（historical 等带默认值的字段已就位）。 */
export type SyncEvent = z.output<typeof syncEventSchema>;

/** 同步事件的所有合法 type 名。 */
export type SyncEventType = SyncEvent['type'];

/** 事件公共信封（不含 type 与 payload）。 */
export type SyncEventEnvelope = Omit<SyncEvent, 'type' | 'payload'>;

/* ------------------------------------------------------------------ */
/* Push / Pull / Bootstrap 协议                                        */
/* ------------------------------------------------------------------ */

/** 客户端 → 云端：批量推送请求（至少 1 条事件）。 */
export const syncPushRequestSchema = z.strictObject({
  schemaVersion: z.literal(SYNC_SCHEMA_VERSION),
  deviceId: nonEmptyString,
  events: z.array(syncEventSchema).min(1),
});

/** 单条推送回执：服务端为事件分配的序号与计分日。 */
export const syncPushAckSchema = z.strictObject({
  clientEventId: nonEmptyString,
  serverSeq: z.number().int().positive(),
  scoringDate: localDateSchema,
});

/** 云端 → 客户端：推送响应。 */
export const syncPushResponseSchema = z.strictObject({
  schemaVersion: z.literal(SYNC_SCHEMA_VERSION),
  acks: z.array(syncPushAckSchema),
  latestServerSeq: z.number().int().nonnegative(),
});

/** 云端下发的单条事件（带服务端序号）。 */
export const syncPullEventSchema = z.strictObject({
  serverSeq: z.number().int().positive(),
  event: syncEventSchema,
});

/** 云端 → 客户端：拉取响应。 */
export const syncPullResponseSchema = z.strictObject({
  schemaVersion: z.literal(SYNC_SCHEMA_VERSION),
  events: z.array(syncPullEventSchema),
  latestServerSeq: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

/** 客户端 → 云端：引导（bootstrap）完成通知。 */
export const bootstrapCompleteRequestSchema = z.strictObject({
  schemaVersion: z.literal(SYNC_SCHEMA_VERSION),
  deviceId: nonEmptyString,
  completedAtMs: z.number().int().nonnegative(),
});

/** Push 请求类型。 */
export type SyncPushRequest = z.output<typeof syncPushRequestSchema>;
/** Push 单条回执类型。 */
export type SyncPushAck = z.output<typeof syncPushAckSchema>;
/** Push 响应类型。 */
export type SyncPushResponse = z.output<typeof syncPushResponseSchema>;
/** Pull 单条事件类型。 */
export type SyncPullEvent = z.output<typeof syncPullEventSchema>;
/** Pull 响应类型。 */
export type SyncPullResponse = z.output<typeof syncPullResponseSchema>;
/** Bootstrap 完成请求类型。 */
export type BootstrapCompleteRequest = z.output<typeof bootstrapCompleteRequestSchema>;

/* ------------------------------------------------------------------ */
/* 状态合并纯函数                                                      */
/* ------------------------------------------------------------------ */

/** 阅读最远进度状态。 */
export interface ReadingFurthestState {
  readonly resetEpoch: number;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
}

/**
 * 阅读最远进度合并：按 (resetEpoch, chapterIndex, paragraphIndex) 字典序取最大。
 * 相等也返回新对象副本；不修改入参。
 */
export function mergeReadingFurthest(
  a: ReadingFurthestState,
  b: ReadingFurthestState,
): ReadingFurthestState {
  if (a.resetEpoch !== b.resetEpoch) {
    return a.resetEpoch > b.resetEpoch ? { ...a } : { ...b };
  }
  if (a.chapterIndex !== b.chapterIndex) {
    return a.chapterIndex > b.chapterIndex ? { ...a } : { ...b };
  }
  if (a.paragraphIndex !== b.paragraphIndex) {
    return a.paragraphIndex > b.paragraphIndex ? { ...a } : { ...b };
  }
  // 完全相等：仍返回副本，保证调用方拿到的永远是新对象。
  return { ...a };
}

/** 知识卡进度状态。 */
export type CardProgressStatus = 'unseen' | 'viewed' | 'understood';

/** 知识卡进度状态格：unseen(0) < viewed(1) < understood(2)。 */
const CARD_PROGRESS_RANK: Readonly<Record<CardProgressStatus, number>> = Object.freeze({
  unseen: 0,
  viewed: 1,
  understood: 2,
});

/** 知识卡进度状态。 */
export interface CardProgressState {
  readonly cardId: string;
  readonly status: CardProgressStatus;
}

/**
 * 知识卡进度合并：状态格单调取大，绝不降级。
 * cardId 不同直接抛 Error（调用方 bug，静默合并会写脏数据）。
 * 相等返回新对象副本；不修改入参。
 */
export function mergeCardProgress(a: CardProgressState, b: CardProgressState): CardProgressState {
  if (a.cardId !== b.cardId) {
    throw new Error(`cardId 不一致，无法合并卡片进度：'${a.cardId}' vs '${b.cardId}'`);
  }
  const rankA = CARD_PROGRESS_RANK[a.status];
  const rankB = CARD_PROGRESS_RANK[b.status];
  return rankA >= rankB ? { ...a } : { ...b };
}
