/**
 * sync 模块测试（VAN-233）：
 * - 12 类同步事件 schema 与协议 schema 的正反样例；
 * - localDateSchema 真实公历校验；
 * - 阅读进度 / 续读位置 / 卡片进度纯函数合并；
 * - 端云转换桥 `bridge`（排序去重 / 计分映射 / SRS 重放映射）；
 * - SQLite 迁移校验与执行（内存 mock adapter，不引入任何 SQLite 依赖）。
 *
 * 全部测试只从 barrel（`../index`）导入，覆盖率统计与 barrel 解耦。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  SYNC_SCHEMA_VERSION,
  localDateSchema,
  syncEventSchema,
  syncPushRequestSchema,
  syncPushAckSchema,
  syncPushResponseSchema,
  syncPullEventSchema,
  syncPullResponseSchema,
  bootstrapCompleteRequestSchema,
  readingProgressFurthestPayloadSchema,
  readingProgressResumePayloadSchema,
  readingProgressResetPayloadSchema,
  quizAttemptPayloadSchema,
  reviewControlPayloadSchema,
  cardProgressPayloadSchema,
  dailyReadingPayloadSchema,
  highlightUpsertPayloadSchema,
  highlightDeletePayloadSchema,
  actionCheckinPayloadSchema,
  roleplayCompletedPayloadSchema,
  clubPokePayloadSchema,
  mergeReadingFurthest,
  mergeReadingResume,
  mergeCardProgress,
  scopeBookEntityId,
  sortSyncRecords,
  syncEventToDailyScoreEvent,
  syncRecordsToDailyScoreEvents,
  syncRecordsToReviewReplayEvents,
  validateMigrations,
  runSqliteMigrations,
  type SyncEvent,
  type SyncEventType,
  type SyncOrderedRecord,
  type SyncPushRequest,
  type SyncPushAck,
  type SyncPushResponse,
  type SyncPullEvent,
  type SyncPullResponse,
  type BootstrapCompleteRequest,
  type ReadingFurthestState,
  type ReadingResumeState,
  type CardProgressState,
  type SqliteMigration,
  type SqliteMigrationRunnerAdapter,
} from '../index';

/* ------------------------------------------------------------------ */
/* 通用样例工厂                                                         */
/* ------------------------------------------------------------------ */

/** 12 类事件各一条最小合法 payload。 */
const VALID_PAYLOADS: Record<SyncEventType, Record<string, unknown>> = {
  reading_progress_furthest: { bookId: 'book-1', chapterIndex: 1, paragraphIndex: 2, resetEpoch: 0 },
  reading_progress_resume: { bookId: 'book-1', chapterIndex: 1, paragraphIndex: 2, resetEpoch: 0 },
  reading_progress_reset: { bookId: 'book-1', resetEpoch: 3 },
  quiz_attempt: {
    questionId: 'q-1',
    questionType: 'single_choice',
    status: 'graded',
    isCorrect: true,
    aiScore: null,
    selfRatedMastered: false,
  },
  review_control: { questionId: 'q-1', action: 'pause' },
  card_progress: { cardId: 'card-1', status: 'viewed' },
  highlight_upsert: {
    highlightId: 'hl-1',
    bookId: 'book-1',
    chapterIndex: 0,
    paragraphIndex: 0,
    quote: '雪落在废墟上。',
    chapterContentHash: 'hash-1',
    sharedToClub: false,
  },
  highlight_delete: { highlightId: 'hl-1' },
  action_checkin: { actionId: 'act-1', note: '完成 30 分钟', sharedToClub: false },
  roleplay_completed: { scenarioId: 'rp-1', turns: 3 },
  daily_reading: { activeSeconds: 600 },
  club_poke: { toMemberId: 'member-1' },
};

const EVENT_TYPES = Object.keys(VALID_PAYLOADS) as SyncEventType[];

/** 构造一条合法事件的输入（historical 默认 false，不写即测默认值）。 */
function validEventInput(type: SyncEventType): Record<string, unknown> {
  return {
    clientEventId: `evt-${type}`,
    schemaVersion: SYNC_SCHEMA_VERSION,
    localDate: '2026-01-15',
    type,
    payload: { ...VALID_PAYLOADS[type] },
  };
}

/* ------------------------------------------------------------------ */
/* 1. 11 类事件合法样例 + historical 默认值                             */
/* ------------------------------------------------------------------ */

describe('同步事件 schema：12 类事件合法样例', () => {
  it.each(EVENT_TYPES)('%s：最小合法样例解析成功', (type) => {
    const result = syncEventSchema.safeParse(validEventInput(type));
    expect(result.success).toBe(true);
    if (!result.success) {
      return; // 收窄用，实际不应到达。
    }
    expect(result.data.type).toBe(type);
    expect(result.data.payload).toEqual(VALID_PAYLOADS[type]);
    expect(result.data.clientEventId).toBe(`evt-${type}`);
    expect(result.data.localDate).toBe('2026-01-15');
  });

  it('historical 未写时默认 false，显式 true 保留', () => {
    const parsedDefault = syncEventSchema.parse(validEventInput('club_poke'));
    expect(parsedDefault.historical).toBe(false);

    const parsedHistorical = syncEventSchema.parse({
      ...validEventInput('club_poke'),
      historical: true,
    });
    expect(parsedHistorical.historical).toBe(true);
  });

  it('quiz_attempt：selfRatedMastered 默认 false，aiScore 合法区间 0..10', () => {
    const parsed = syncEventSchema.parse(validEventInput('quiz_attempt'));
    if (parsed.type !== 'quiz_attempt') {
      expect.unreachable('type 应为 quiz_attempt');
    }
    expect(parsed.payload.selfRatedMastered).toBe(false);

    const withScore = quizAttemptPayloadSchema.parse({
      ...VALID_PAYLOADS.quiz_attempt,
      aiScore: 8.5,
      selfRatedMastered: true,
    });
    expect(withScore.aiScore).toBe(8.5);
    expect(withScore.selfRatedMastered).toBe(true);
  });

  it('11 个其余 payload schema 可独立解析对应合法样例', () => {
    expect(
      readingProgressFurthestPayloadSchema.parse(VALID_PAYLOADS.reading_progress_furthest),
    ).toEqual(VALID_PAYLOADS.reading_progress_furthest);
    expect(
      readingProgressResumePayloadSchema.parse(VALID_PAYLOADS.reading_progress_resume),
    ).toEqual(VALID_PAYLOADS.reading_progress_resume);
    expect(
      readingProgressResetPayloadSchema.parse(VALID_PAYLOADS.reading_progress_reset),
    ).toEqual(VALID_PAYLOADS.reading_progress_reset);
    expect(reviewControlPayloadSchema.parse(VALID_PAYLOADS.review_control)).toEqual(
      VALID_PAYLOADS.review_control,
    );
    expect(cardProgressPayloadSchema.parse(VALID_PAYLOADS.card_progress)).toEqual(
      VALID_PAYLOADS.card_progress,
    );
    expect(
      highlightUpsertPayloadSchema.parse(VALID_PAYLOADS.highlight_upsert),
    ).toEqual(VALID_PAYLOADS.highlight_upsert);
    expect(highlightDeletePayloadSchema.parse(VALID_PAYLOADS.highlight_delete)).toEqual(
      VALID_PAYLOADS.highlight_delete,
    );
    expect(actionCheckinPayloadSchema.parse(VALID_PAYLOADS.action_checkin)).toEqual(
      VALID_PAYLOADS.action_checkin,
    );
    expect(roleplayCompletedPayloadSchema.parse(VALID_PAYLOADS.roleplay_completed)).toEqual(
      VALID_PAYLOADS.roleplay_completed,
    );
    expect(dailyReadingPayloadSchema.parse(VALID_PAYLOADS.daily_reading)).toEqual(
      VALID_PAYLOADS.daily_reading,
    );
    expect(clubPokePayloadSchema.parse(VALID_PAYLOADS.club_poke)).toEqual(
      VALID_PAYLOADS.club_poke,
    );
  });

  it('quiz_attempt：aiScore 为 null 合法（客观题不评分）', () => {
    const parsed = quizAttemptPayloadSchema.parse({
      ...VALID_PAYLOADS.quiz_attempt,
      isCorrect: null,
      aiScore: null,
      status: 'insufficient_evidence',
    });
    expect(parsed.isCorrect).toBeNull();
    expect(parsed.aiScore).toBeNull();
    expect(parsed.status).toBe('insufficient_evidence');
  });
});

/* ------------------------------------------------------------------ */
/* 2. 每类事件至少一条非法样例                                          */
/* ------------------------------------------------------------------ */

describe('同步事件 schema：非法样例', () => {
  /** 在合法 payload 基础上做一次破坏，断言 safeParse 失败。 */
  function expectPayloadReject(type: SyncEventType, mutate: (p: Record<string, unknown>) => void): void {
    const payload = { ...VALID_PAYLOADS[type] };
    mutate(payload);
    const input = { ...validEventInput(type), payload };
    expect(syncEventSchema.safeParse(input).success).toBe(false);
  }

  it('reading_progress_furthest：缺字段 / 负数索引 / NaN / 错类型均失败', () => {
    expectPayloadReject('reading_progress_furthest', (p) => {
      delete p.resetEpoch;
    });
    expectPayloadReject('reading_progress_furthest', (p) => {
      p.chapterIndex = -1;
    });
    expectPayloadReject('reading_progress_furthest', (p) => {
      p.paragraphIndex = Number.NaN;
    });
    expectPayloadReject('reading_progress_furthest', (p) => {
      p.bookId = 42;
    });
  });

  it('reading_progress_resume：缺 resetEpoch / 小数索引 / 负 epoch 失败', () => {
    expectPayloadReject('reading_progress_resume', (p) => {
      delete p.paragraphIndex;
    });
    expectPayloadReject('reading_progress_resume', (p) => {
      p.chapterIndex = 1.5;
    });
    expectPayloadReject('reading_progress_resume', (p) => {
      delete p.resetEpoch;
    });
    expectPayloadReject('reading_progress_resume', (p) => {
      p.resetEpoch = -1;
    });
  });

  it('reading_progress_reset：缺 resetEpoch / 负 resetEpoch / 空 bookId 失败', () => {
    expectPayloadReject('reading_progress_reset', (p) => {
      delete p.resetEpoch;
    });
    expectPayloadReject('reading_progress_reset', (p) => {
      p.resetEpoch = -1;
    });
    expectPayloadReject('reading_progress_reset', (p) => {
      p.bookId = '  ';
    });
  });

  it('quiz_attempt：缺字段 / aiScore 越界 / questionType 非法 / isCorrect 非布尔失败', () => {
    expectPayloadReject('quiz_attempt', (p) => {
      delete p.status;
    });
    expectPayloadReject('quiz_attempt', (p) => {
      p.aiScore = 10.5;
    });
    expectPayloadReject('quiz_attempt', (p) => {
      p.aiScore = -0.5;
    });
    expectPayloadReject('quiz_attempt', (p) => {
      p.questionType = 'fill_blank';
    });
    expectPayloadReject('quiz_attempt', (p) => {
      p.isCorrect = 'yes';
    });
    expectPayloadReject('quiz_attempt', (p) => {
      p.selfRatedMastered = 'no';
    });
  });

  it('review_control：action 非法 / 空 questionId / 缺字段失败', () => {
    expectPayloadReject('review_control', (p) => {
      p.action = 'skip';
    });
    expectPayloadReject('review_control', (p) => {
      p.questionId = '';
    });
    expectPayloadReject('review_control', (p) => {
      delete p.action;
    });
  });

  it('card_progress：status 非法 / 空 cardId 失败', () => {
    expectPayloadReject('card_progress', (p) => {
      p.status = 'mastered';
    });
    expectPayloadReject('card_progress', (p) => {
      p.cardId = '';
    });
  });

  it('highlight_upsert：空 quote / 缺字段 / note 空白 / 缺 chapterContentHash 失败', () => {
    expectPayloadReject('highlight_upsert', (p) => {
      p.quote = '';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.quote = '   ';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      delete p.bookId;
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.note = '  ';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      delete p.chapterContentHash;
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.chapterContentHash = '';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.packVersion = 0;
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.packId = '  ';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.sharedToClub = 'yes';
    });
  });

  it('highlight_upsert：packId / packVersion / sharedToClub 可选且默认为 false', () => {
    const parsed = highlightUpsertPayloadSchema.parse(VALID_PAYLOADS.highlight_upsert);
    expect(parsed.sharedToClub).toBe(false);
    expect(parsed.packId).toBeUndefined();
    expect(parsed.packVersion).toBeUndefined();

    const full = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      packId: 'pack-1',
      packVersion: 3,
      sharedToClub: true,
    });
    expect(full.packId).toBe('pack-1');
    expect(full.packVersion).toBe(3);
    expect(full.sharedToClub).toBe(true);
  });

  it('highlight_upsert：isFavorite true / false 合法，非布尔拒绝', () => {
    const favorite = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      isFavorite: true,
    });
    expect(favorite.isFavorite).toBe(true);

    const unfavorited = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      isFavorite: false,
    });
    expect(unfavorited.isFavorite).toBe(false);

    // 老载荷不带 isFavorite → undefined。
    const legacy = highlightUpsertPayloadSchema.parse(VALID_PAYLOADS.highlight_upsert);
    expect(legacy.isFavorite).toBeUndefined();

    // 非布尔一律拒绝。
    expectPayloadReject('highlight_upsert', (p) => {
      p.isFavorite = 'yes';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.isFavorite = 1;
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.isFavorite = null;
    });
  });

  it('highlight_upsert：userNote 三态（string / null / 缺省），空串与空白拒绝，数字拒绝', () => {
    const withNote = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      userNote: 'abc',
    });
    expect(withNote.userNote).toBe('abc');

    const cleared = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      userNote: null,
    });
    expect(cleared.userNote).toBeNull();

    // 老载荷缺省 → undefined（未表达）。
    const legacy = highlightUpsertPayloadSchema.parse(VALID_PAYLOADS.highlight_upsert);
    expect(legacy.userNote).toBeUndefined();

    // trim 后非空才合法（首尾空白会被 trim 掉）。
    expect(highlightUpsertPayloadSchema.parse({ ...VALID_PAYLOADS.highlight_upsert, userNote: '  感悟  ' }).userNote).toBe('感悟');

    // 空串 / 纯空白 / 数字 / 布尔一律拒绝。
    expectPayloadReject('highlight_upsert', (p) => {
      p.userNote = '';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.userNote = '   ';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.userNote = 42;
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.userNote = true;
    });
  });

  it('highlight_upsert：aiCompanionNote 三态（string / null / 缺省），空串与空白拒绝，数字拒绝', () => {
    const withNote = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      aiCompanionNote: 'AI 伴读笔记正文',
    });
    expect(withNote.aiCompanionNote).toBe('AI 伴读笔记正文');

    const cleared = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      aiCompanionNote: null,
    });
    expect(cleared.aiCompanionNote).toBeNull();

    // 老载荷缺省 → undefined（未表达）。
    const legacy = highlightUpsertPayloadSchema.parse(VALID_PAYLOADS.highlight_upsert);
    expect(legacy.aiCompanionNote).toBeUndefined();

    expectPayloadReject('highlight_upsert', (p) => {
      p.aiCompanionNote = '';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.aiCompanionNote = '   ';
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.aiCompanionNote = 7;
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.aiCompanionNote = false;
    });
  });

  it('highlight_upsert：三个新字段与原有 note 并存也能解析；老载荷不含新键', () => {
    const all = highlightUpsertPayloadSchema.parse({
      ...VALID_PAYLOADS.highlight_upsert,
      note: '书院动态摘要',
      isFavorite: true,
      userNote: '我的感悟',
      aiCompanionNote: 'AI 伴读',
    });
    expect(all.note).toBe('书院动态摘要');
    expect(all.isFavorite).toBe(true);
    expect(all.userNote).toBe('我的感悟');
    expect(all.aiCompanionNote).toBe('AI 伴读');

    // 老载荷完全不带三个新字段：解析成功，且解析结果不含新键。
    const legacy = highlightUpsertPayloadSchema.parse(VALID_PAYLOADS.highlight_upsert);
    expect(Object.prototype.hasOwnProperty.call(legacy, 'isFavorite')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(legacy, 'userNote')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(legacy, 'aiCompanionNote')).toBe(false);
    expect('isFavorite' in legacy).toBe(false);
    expect('userNote' in legacy).toBe(false);
    expect('aiCompanionNote' in legacy).toBe(false);
  });

  it('highlight_upsert：strictObject 仍拒绝未知字段（含新字段拼写错误）', () => {
    expectPayloadReject('highlight_upsert', (p) => {
      p.unknownField = 1;
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.isFavourite = true; // 拼写错误的收藏字段
    });
    expectPayloadReject('highlight_upsert', (p) => {
      p.userNotes = 'x'; // 拼写错误的用户笔记字段
    });
  });

  it('action_checkin：bookId / title / sharedToClub 可选，sharedToClub 默认 false', () => {
    const parsed = actionCheckinPayloadSchema.parse(VALID_PAYLOADS.action_checkin);
    expect(parsed.sharedToClub).toBe(false);
    expect(parsed.bookId).toBeUndefined();
    expect(parsed.title).toBeUndefined();

    const full = actionCheckinPayloadSchema.parse({
      actionId: 'act-1',
      bookId: 'book-1',
      title: '晨读',
      sharedToClub: true,
    });
    expect(full.bookId).toBe('book-1');
    expect(full.title).toBe('晨读');
    expect(full.sharedToClub).toBe(true);
  });

  it('highlight_delete：缺 highlightId / 空 highlightId 失败', () => {
    expectPayloadReject('highlight_delete', (p) => {
      delete p.highlightId;
    });
    expectPayloadReject('highlight_delete', (p) => {
      p.highlightId = '';
    });
  });

  it('action_checkin：缺 actionId / note 空白字符串失败', () => {
    expectPayloadReject('action_checkin', (p) => {
      delete p.actionId;
    });
    expectPayloadReject('action_checkin', (p) => {
      p.note = '';
    });
  });

  it('roleplay_completed：turns 少于 3 轮 / 小数 / 错类型失败；score 越界失败', () => {
    expectPayloadReject('roleplay_completed', (p) => {
      p.turns = 0;
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.turns = 2;
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.turns = -2;
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.turns = 3.5;
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.turns = 'three';
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.score = 11;
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.score = -1;
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.score = 7.5;
    });
    expectPayloadReject('roleplay_completed', (p) => {
      p.bookId = '  ';
    });
  });

  it('roleplay_completed：3 轮 + bookId + score 合法', () => {
    const parsed = roleplayCompletedPayloadSchema.parse({
      scenarioId: 'rp-1',
      turns: 3,
      bookId: 'book-1',
      score: 8,
    });
    expect(parsed.turns).toBe(3);
    expect(parsed.bookId).toBe('book-1');
    expect(parsed.score).toBe(8);
  });

  it('daily_reading：activeSeconds 必须为 ≥180 的整数；bookId 可选', () => {
    expectPayloadReject('daily_reading', (p) => {
      p.activeSeconds = 179;
    });
    expectPayloadReject('daily_reading', (p) => {
      p.activeSeconds = 180.5;
    });
    expectPayloadReject('daily_reading', (p) => {
      p.activeSeconds = '600';
    });
    expectPayloadReject('daily_reading', (p) => {
      delete p.activeSeconds;
    });
    expectPayloadReject('daily_reading', (p) => {
      p.bookId = '';
    });
    expect(dailyReadingPayloadSchema.parse({ activeSeconds: 180, bookId: 'book-1' })).toEqual({
      activeSeconds: 180,
      bookId: 'book-1',
    });
  });

  it('书籍关联字段：quiz_attempt / review_control / card_progress 的 bookId 可省略或非空', () => {
    const quiz = quizAttemptPayloadSchema.parse({
      ...VALID_PAYLOADS.quiz_attempt,
      bookId: 'book-1',
    });
    expect(quiz.bookId).toBe('book-1');
    const review = reviewControlPayloadSchema.parse({
      ...VALID_PAYLOADS.review_control,
      bookId: 'book-1',
    });
    expect(review.bookId).toBe('book-1');
    const card = cardProgressPayloadSchema.parse({
      ...VALID_PAYLOADS.card_progress,
      bookId: 'book-1',
    });
    expect(card.bookId).toBe('book-1');

    expectPayloadReject('quiz_attempt', (p) => {
      p.bookId = ' ';
    });
    expectPayloadReject('review_control', (p) => {
      p.bookId = '';
    });
    expectPayloadReject('card_progress', (p) => {
      p.bookId = '   ';
    });
  });

  it('club_poke：空 toMemberId / 缺字段失败', () => {
    expectPayloadReject('club_poke', (p) => {
      p.toMemberId = '';
    });
    expectPayloadReject('club_poke', (p) => {
      delete p.toMemberId;
    });
  });

  it('信封层面：缺 clientEventId / localDate 非法 / payload 缺失均失败', () => {
    const noClientEventId = validEventInput('card_progress');
    delete noClientEventId.clientEventId;
    expect(syncEventSchema.safeParse(noClientEventId).success).toBe(false);

    const badDate = { ...validEventInput('card_progress'), localDate: '2026-02-30' };
    expect(syncEventSchema.safeParse(badDate).success).toBe(false);

    const noPayload = validEventInput('card_progress');
    delete noPayload.payload;
    expect(syncEventSchema.safeParse(noPayload).success).toBe(false);
  });

  it('信封层面：未知多余字段失败（strictObject 拒绝）', () => {
    const extra = { ...validEventInput('card_progress'), extra: 1 };
    expect(syncEventSchema.safeParse(extra).success).toBe(false);
  });

  it('payload 内未知字段失败（strictObject 拒绝）', () => {
    const input = validEventInput('card_progress');
    const payload = { ...(input.payload as Record<string, unknown>), version: 2 };
    expect(syncEventSchema.safeParse({ ...input, payload }).success).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 3. 未知 schemaVersion / 未知 type                                    */
/* ------------------------------------------------------------------ */

describe('同步事件 schema：版本与类型守卫', () => {
  it.each([0, 2, '1', undefined])('schemaVersion=%s 的事件解析失败', (version) => {
    const input = { ...validEventInput('quiz_attempt') };
    if (version === undefined) {
      delete input.schemaVersion;
    } else {
      input.schemaVersion = version;
    }
    expect(syncEventSchema.safeParse(input).success).toBe(false);
  });

  it.each([0, 2, '1', undefined])('schemaVersion=%s 的 push 请求解析失败', (version) => {
    const input: Record<string, unknown> = {
      schemaVersion: version,
      deviceId: 'device-1',
      events: [validEventInput('quiz_attempt')],
    };
    if (version === undefined) {
      delete input.schemaVersion;
    }
    expect(syncPushRequestSchema.safeParse(input).success).toBe(false);
    expect(syncPullResponseSchema.safeParse(input).success).toBe(false);
    expect(syncPushResponseSchema.safeParse(input).success).toBe(false);
    expect(bootstrapCompleteRequestSchema.safeParse(input).success).toBe(false);
  });

  it('未知 type 解析失败', () => {
    const input = { ...validEventInput('quiz_attempt'), type: 'mystery_event' };
    expect(syncEventSchema.safeParse(input).success).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 4. localDateSchema：真实日历校验                                     */
/* ------------------------------------------------------------------ */

describe('localDateSchema：真实公历日历校验', () => {
  it.each([
    '2026-02-30',
    '2026-13-01',
    '2026-00-10',
    '2026-04-31',
    '2026-1-1',
    ' 2026-01-01',
    '2026-01-01 ',
    '',
    '2026/01/01',
    'abcd-ef-gh',
    '2026-01-0a',
    '20260101',
  ])('非法日期 %j 被拒绝', (value) => {
    expect(localDateSchema.safeParse(value).success).toBe(false);
  });

  it.each(['2024-02-29', '2026-12-31', '2000-02-29'])('合法日期 %j 被接受', (value) => {
    expect(localDateSchema.safeParse(value).success).toBe(true);
  });

  it('非 4 位年份与平年 2 月 29 被拒绝', () => {
    expect(localDateSchema.safeParse('999-01-01').success).toBe(false); // 长度不足 10
    expect(localDateSchema.safeParse('2023-02-29').success).toBe(false); // 平年
    expect(localDateSchema.safeParse('2100-02-29').success).toBe(false); // 百年不闰
  });

  it('非字符串输入被拒绝', () => {
    expect(localDateSchema.safeParse(20260101).success).toBe(false);
    expect(localDateSchema.safeParse(null).success).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 5. Push / Pull / Bootstrap 协议                                      */
/* ------------------------------------------------------------------ */

describe('同步协议 schema', () => {
  /** 一条合法事件（用于组装请求）。 */
  function oneEvent(): SyncEvent {
    return syncEventSchema.parse(validEventInput('card_progress'));
  }

  it('push 请求：合法成功；空 events 失败', () => {
    const request: SyncPushRequest = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      deviceId: 'device-1',
      events: [oneEvent()],
    };
    expect(syncPushRequestSchema.parse(request).events).toHaveLength(1);

    const empty = { ...request, events: [] };
    expect(syncPushRequestSchema.safeParse(empty).success).toBe(false);
  });

  it('push ack：合法成功；receivedAtMs 负数 / 小数失败；scoringDate 非法失败', () => {
    const ack: SyncPushAck = {
      clientEventId: 'evt-1',
      serverSeq: 1,
      scoringDate: '2026-01-15',
      receivedAtMs: 1_767_225_600_000,
    };
    expect(syncPushAckSchema.parse(ack).serverSeq).toBe(1);
    expect(syncPushAckSchema.parse(ack).receivedAtMs).toBe(1_767_225_600_000);

    expect(syncPushAckSchema.safeParse({ ...ack, serverSeq: 0 }).success).toBe(false);
    expect(syncPushAckSchema.safeParse({ ...ack, serverSeq: -1 }).success).toBe(false);
    expect(syncPushAckSchema.safeParse({ ...ack, serverSeq: 1.5 }).success).toBe(false);
    expect(syncPushAckSchema.safeParse({ ...ack, scoringDate: '2026-02-30' }).success).toBe(false);
    expect(syncPushAckSchema.safeParse({ ...ack, receivedAtMs: -1 }).success).toBe(false);
    expect(syncPushAckSchema.safeParse({ ...ack, receivedAtMs: 1.5 }).success).toBe(false);
    const missingReceivedAt = { ...ack } as Record<string, unknown>;
    delete missingReceivedAt.receivedAtMs;
    expect(syncPushAckSchema.safeParse(missingReceivedAt).success).toBe(false);
  });

  it('push 响应：合法成功；latestServerSeq 负数 / 小数失败', () => {
    const response: SyncPushResponse = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      acks: [],
      latestServerSeq: 0,
    };
    expect(syncPushResponseSchema.parse(response).latestServerSeq).toBe(0);

    expect(syncPushResponseSchema.safeParse({ ...response, latestServerSeq: -1 }).success).toBe(false);
    expect(syncPushResponseSchema.safeParse({ ...response, latestServerSeq: 2.5 }).success).toBe(false);
  });

  it('pull 单条事件：合法成功；非正 serverSeq / 缺权威归日字段失败', () => {
    const pullEvent: SyncPullEvent = {
      serverSeq: 7,
      event: oneEvent(),
      scoringDate: '2026-01-15',
      receivedAtMs: 1_767_225_600_000,
    };
    expect(syncPullEventSchema.parse(pullEvent).serverSeq).toBe(7);
    expect(syncPullEventSchema.parse(pullEvent).scoringDate).toBe('2026-01-15');
    expect(syncPullEventSchema.parse(pullEvent).receivedAtMs).toBe(1_767_225_600_000);
    expect(syncPullEventSchema.parse(pullEvent).memberId).toBeUndefined();

    const withMember = { ...pullEvent, memberId: 'member-1' };
    expect(syncPullEventSchema.parse(withMember).memberId).toBe('member-1');

    expect(syncPullEventSchema.safeParse({ ...pullEvent, serverSeq: 0 }).success).toBe(false);
    expect(syncPullEventSchema.safeParse({ ...pullEvent, serverSeq: -3 }).success).toBe(false);
    expect(syncPullEventSchema.safeParse({ ...pullEvent, scoringDate: '2026-02-30' }).success).toBe(
      false,
    );
    expect(syncPullEventSchema.safeParse({ ...pullEvent, receivedAtMs: -1 }).success).toBe(false);
    expect(syncPullEventSchema.safeParse({ ...pullEvent, memberId: '  ' }).success).toBe(false);

    const missingScoringDate = { ...pullEvent } as Record<string, unknown>;
    delete missingScoringDate.scoringDate;
    expect(syncPullEventSchema.safeParse(missingScoringDate).success).toBe(false);
  });

  it('pull 响应：合法成功（含空 events）；latestServerSeq 负数 / hasMore 非布尔失败', () => {
    const response: SyncPullResponse = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      events: [],
      latestServerSeq: 5,
      hasMore: false,
    };
    expect(syncPullResponseSchema.parse(response).hasMore).toBe(false);

    const withEvents = {
      ...response,
      events: [
        {
          serverSeq: 7,
          event: oneEvent(),
          scoringDate: '2026-01-15',
          receivedAtMs: 1_767_225_600_000,
        },
      ],
    };
    expect(syncPullResponseSchema.parse(withEvents).events).toHaveLength(1);

    expect(syncPullResponseSchema.safeParse({ ...response, latestServerSeq: -1 }).success).toBe(false);
    expect(syncPullResponseSchema.safeParse({ ...response, hasMore: 'no' }).success).toBe(false);
    expect(syncPullResponseSchema.safeParse({ ...response, hasMore: 1 }).success).toBe(false);
  });

  it('bootstrap 完成请求：合法成功；completedAtMs 负数 / 小数失败', () => {
    const request: BootstrapCompleteRequest = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      deviceId: 'device-1',
      completedAtMs: 1_767_225_600_000,
    };
    expect(bootstrapCompleteRequestSchema.parse(request).completedAtMs).toBeGreaterThan(0);

    expect(bootstrapCompleteRequestSchema.safeParse({ ...request, completedAtMs: -1 }).success).toBe(false);
    expect(bootstrapCompleteRequestSchema.safeParse({ ...request, completedAtMs: 1.5 }).success).toBe(false);
  });

  it('协议信封未知字段失败（strictObject 拒绝）', () => {
    const request: SyncPushRequest = {
      schemaVersion: SYNC_SCHEMA_VERSION,
      deviceId: 'device-1',
      events: [oneEvent()],
    };
    expect(syncPushRequestSchema.safeParse({ ...request, extra: true }).success).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 6. mergeReadingFurthest                                             */
/* ------------------------------------------------------------------ */

describe('mergeReadingFurthest：阅读最远进度合并', () => {
  /** 快速构造状态。 */
  function state(resetEpoch: number, chapterIndex: number, paragraphIndex: number): ReadingFurthestState {
    return { resetEpoch, chapterIndex, paragraphIndex };
  }

  it('a 字典序更大时返回 a 的内容', () => {
    const merged = mergeReadingFurthest(state(0, 3, 10), state(0, 2, 99));
    expect(merged).toEqual({ resetEpoch: 0, chapterIndex: 3, paragraphIndex: 10 });
  });

  it('b 字典序更大时返回 b 的内容', () => {
    const merged = mergeReadingFurthest(state(0, 2, 10), state(0, 3, 0));
    expect(merged).toEqual({ resetEpoch: 0, chapterIndex: 3, paragraphIndex: 0 });
  });

  it('resetEpoch 优先于 chapterIndex（更高 epoch 旧进度也获胜）', () => {
    const merged = mergeReadingFurthest(state(1, 0, 0), state(0, 99, 99));
    expect(merged).toEqual({ resetEpoch: 1, chapterIndex: 0, paragraphIndex: 0 });
  });

  it('b 的 resetEpoch 更高时返回 b（双向覆盖）', () => {
    const merged = mergeReadingFurthest(state(0, 99, 99), state(1, 0, 0));
    expect(merged).toEqual({ resetEpoch: 1, chapterIndex: 0, paragraphIndex: 0 });
  });

  it('同章同 epoch 不同段落：取段落更大者（双向）', () => {
    expect(mergeReadingFurthest(state(0, 3, 10), state(0, 3, 4))).toEqual({
      resetEpoch: 0,
      chapterIndex: 3,
      paragraphIndex: 10,
    });
    expect(mergeReadingFurthest(state(0, 3, 4), state(0, 3, 10))).toEqual({
      resetEpoch: 0,
      chapterIndex: 3,
      paragraphIndex: 10,
    });
  });

  it('相等时返回内容相同的新对象', () => {
    const a = state(2, 4, 5);
    const merged = mergeReadingFurthest(a, state(2, 4, 5));
    expect(merged).toEqual(a);
    expect(merged).not.toBe(a);
  });

  it('返回新对象且不修改任何入参', () => {
    const a = state(0, 1, 1);
    const b = state(0, 5, 5);
    const aSnapshot = { ...a };
    const bSnapshot = { ...b };
    const merged = mergeReadingFurthest(a, b);
    expect(merged).toEqual(bSnapshot);
    expect(merged).not.toBe(a);
    expect(merged).not.toBe(b);
    expect(a).toEqual(aSnapshot);
    expect(b).toEqual(bSnapshot);
  });
});

/* ------------------------------------------------------------------ */
/* 7. mergeCardProgress                                                */
/* ------------------------------------------------------------------ */

describe('mergeCardProgress：卡片进度合并', () => {
  /** 快速构造状态。 */
  function card(cardId: string, status: CardProgressState['status']): CardProgressState {
    return { cardId, status };
  }

  it('单调升级：viewed 胜 unseen，understood 胜 viewed', () => {
    expect(mergeCardProgress(card('c1', 'unseen'), card('c1', 'viewed')).status).toBe('viewed');
    expect(mergeCardProgress(card('c1', 'viewed'), card('c1', 'understood')).status).toBe('understood');
    expect(mergeCardProgress(card('c1', 'understood'), card('c1', 'unseen')).status).toBe('understood');
  });

  it('降级请求不生效（绝不降级）', () => {
    const understood = card('c1', 'understood');
    expect(mergeCardProgress(understood, card('c1', 'viewed')).status).toBe('understood');
    expect(mergeCardProgress(understood, card('c1', 'unseen')).status).toBe('understood');
    expect(mergeCardProgress(card('c1', 'viewed'), card('c1', 'unseen')).status).toBe('viewed');
  });

  it('相等时返回内容相同的新对象', () => {
    const a = card('c1', 'viewed');
    const merged = mergeCardProgress(a, card('c1', 'viewed'));
    expect(merged).toEqual(a);
    expect(merged).not.toBe(a);
  });

  it('cardId 不同抛 Error', () => {
    expect(() => mergeCardProgress(card('c1', 'viewed'), card('c2', 'unseen'))).toThrow(Error);
    expect(() => mergeCardProgress(card('c1', 'viewed'), card('c2', 'unseen'))).toThrow(
      /cardId 不一致/,
    );
  });

  it('返回新对象且不修改任何入参', () => {
    const a = card('c1', 'viewed');
    const b = card('c1', 'understood');
    const merged = mergeCardProgress(a, b);
    expect(merged).toEqual(b);
    expect(merged).not.toBe(a);
    expect(merged).not.toBe(b);
    expect(a.status).toBe('viewed');
    expect(b.status).toBe('understood');
  });
});

/* ------------------------------------------------------------------ */
/* 7.5 mergeReadingResume（resetEpoch 防旧轮次覆盖）                   */
/* ------------------------------------------------------------------ */

describe('mergeReadingResume：续读位置合并', () => {
  /** 快速构造续读状态。 */
  function resume(resetEpoch: number, chapterIndex: number, paragraphIndex: number): ReadingResumeState {
    return { resetEpoch, chapterIndex, paragraphIndex };
  }

  it('current 为 null：直接采纳 incoming 并返回副本', () => {
    const incoming = resume(0, 3, 7);
    const merged = mergeReadingResume(null, incoming);
    expect(merged).toEqual(incoming);
    expect(merged).not.toBe(incoming);
  });

  it('旧 epoch 绝不覆盖新轮次', () => {
    const current = resume(2, 5, 9);
    const merged = mergeReadingResume(current, resume(1, 9, 99));
    expect(merged).toEqual(current);
    expect(merged).not.toBe(current);
  });

  it('新 epoch 接受（含同一轮次内回翻）', () => {
    const current = resume(1, 5, 9);
    expect(mergeReadingResume(current, resume(2, 0, 0))).toEqual(resume(2, 0, 0));
    expect(mergeReadingResume(current, resume(1, 2, 1))).toEqual(resume(1, 2, 1));
  });

  it('同 epoch 同位置：仍返回新对象', () => {
    const current = resume(1, 2, 3);
    const merged = mergeReadingResume(current, resume(1, 2, 3));
    expect(merged).toEqual(current);
    expect(merged).not.toBe(current);
  });

  it('不修改任何入参', () => {
    const current = resume(1, 2, 3);
    const incoming = resume(1, 2, 1);
    const currentSnapshot = { ...current };
    const incomingSnapshot = { ...incoming };
    mergeReadingResume(current, incoming);
    expect(current).toEqual(currentSnapshot);
    expect(incoming).toEqual(incomingSnapshot);
  });
});

/* ------------------------------------------------------------------ */
/* 7.6 bridge：端云转换桥                                              */
/* ------------------------------------------------------------------ */

/** 构造一条已解析的同步事件（`type` + payload 覆盖）。 */
function makeEvent(type: SyncEventType, payload: Record<string, unknown>, date = '2026-01-15'): SyncEvent {
  return syncEventSchema.parse({
    clientEventId: `evt-${type}`,
    schemaVersion: SYNC_SCHEMA_VERSION,
    localDate: date,
    type,
    payload,
  });
}

/** 构造一条排序记录。 */
function makeRecord(
  event: SyncEvent,
  serverSeq: number | null,
  localSeq: number,
  receivedAtMs = 1_767_225_600_000,
): SyncOrderedRecord {
  return { event, serverSeq, localSeq, receivedAtMs };
}

describe('scopeBookEntityId：实体 id 书包作用域化', () => {
  it('bookId 非空时加前缀；缺失 / 空白原样返回', () => {
    expect(scopeBookEntityId('q-1', 'book-1')).toBe('book-1::q-1');
    expect(scopeBookEntityId('q-1', '  book-1  ')).toBe('book-1::q-1');
    expect(scopeBookEntityId('q-1')).toBe('q-1');
    expect(scopeBookEntityId('q-1', '   ')).toBe('q-1');
  });

  it('含 :: 或以 # 开头的 bookId 使用长度前缀编码（M-20）', () => {
    expect(scopeBookEntityId('a::b', 'c')).toBe('c::a::b');
    expect(scopeBookEntityId('a', 'b::c')).toBe('#4:b::c::a');
    expect(scopeBookEntityId('q-1', '#4:a')).toBe('#4:#4:a::q-1');
    expect(scopeBookEntityId('q-1', '  b::c  ')).toBe('#4:b::c::q-1');
  });

  it('长度前缀编码从数学上消除潜在碰撞', () => {
    // 朴素拼接会让这两种输入都得到 `c::a::b`。
    expect(scopeBookEntityId('a::b', 'c')).not.toBe(scopeBookEntityId('a', 'b::c'));
    expect(scopeBookEntityId('a::b', 'c')).toBe('c::a::b');
    expect(scopeBookEntityId('a', 'b::c')).toBe('#4:b::c::a');
    // 伪造 `#4:a` 前缀的 bookId 同样被再次转义，无法与正常输出相等。
    expect(scopeBookEntityId('q-1', '#4:a')).not.toBe(scopeBookEntityId('q-1', '4:a'));
    expect(scopeBookEntityId('q-1', '#4:a')).toBe('#4:#4:a::q-1');
    expect(scopeBookEntityId('q-1', '4:a')).toBe('#3:4:a::q-1');
    // 正常业务 id 的输出形状与历史完全一致（100% 向下兼容）。
    expect(scopeBookEntityId('q-1', 'book-1')).toBe('book-1::q-1');
    expect(scopeBookEntityId('card-1', 'book-1')).toBe('book-1::card-1');
  });

  it('单字符冒号边界也绝不重叠（M3.5-C / R-M09）', () => {
    // 仅判断 `::` 时，这两种输入都会朴素拼成 `a:::b`：
    // `'a:'` + `'b'` → `a:::b`；`'a'` + `':b'` → `a:::b`。
    expect(scopeBookEntityId('b', 'a:')).not.toBe(scopeBookEntityId(':b', 'a'));
    // 含任何冒号的 bookId 一律走长度前缀编码（输出可被前缀唯一解码）。
    expect(scopeBookEntityId('b', 'a:')).toBe('#2:a:::b');
    // `':b'` 作为实体 id 时拼接结果仍是 `a:::b`，与上一行绝不相等。
    expect(scopeBookEntityId(':b', 'a')).toBe('a:::b');
    // 尾随 / 内嵌冒号同样被转义。
    expect(scopeBookEntityId('q-1', 'book:1')).toBe('#6:book:1::q-1');
    expect(scopeBookEntityId('q-1', 'a:b:c')).toBe('#5:a:b:c::q-1');
  });
});

describe('sortSyncRecords：确定性排序 + 幂等去重', () => {
  it('已确认优先；已确认内部 serverSeq → localSeq → clientEventId', () => {
    const e5 = makeEvent('card_progress', VALID_PAYLOADS.card_progress);
    const records: SyncOrderedRecord[] = [
      makeRecord({ ...e5, clientEventId: 'b' }, 2, 9),
      makeRecord({ ...e5, clientEventId: 'a' }, 1, 9),
      makeRecord({ ...e5, clientEventId: 'c' }, 2, 1),
      makeRecord({ ...e5, clientEventId: 'd' }, null, 0),
    ];
    const sorted = sortSyncRecords(records);
    expect(sorted.map((r) => r.event.clientEventId)).toEqual(['a', 'c', 'b', 'd']);
  });

  it('未确认内部 localSeq 升序，同 localSeq 按 clientEventId 码点序', () => {
    const e5 = makeEvent('card_progress', VALID_PAYLOADS.card_progress);
    const records: SyncOrderedRecord[] = [
      makeRecord({ ...e5, clientEventId: 'z' }, null, 1),
      makeRecord({ ...e5, clientEventId: 'y' }, null, 1),
      makeRecord({ ...e5, clientEventId: 'x' }, null, 0),
    ];
    expect(sortSyncRecords(records).map((r) => r.event.clientEventId)).toEqual(['x', 'y', 'z']);
  });

  it('按 clientEventId 去重（保留排序后第一条），不改动输入', () => {
    const e5 = makeEvent('card_progress', VALID_PAYLOADS.card_progress);
    const offline = makeRecord(e5, null, 0);
    const confirmed = makeRecord(e5, 3, 0);
    const records = [offline, confirmed];
    const sorted = sortSyncRecords(records);
    expect(sorted).toHaveLength(1);
    expect(sorted[0]?.serverSeq).toBe(3);
    expect(records).toHaveLength(2);
    expect(records[0]).toBe(offline);
  });

  it('same ids / sequenced ties take the 0 branch', () => {
    const e5 = makeEvent('card_progress', VALID_PAYLOADS.card_progress);
    const sameA = makeRecord(e5, 1, 1);
    const sameB = makeRecord(e5, 1, 1);
    expect(sortSyncRecords([sameA, sameB])).toHaveLength(1);

    const unsorted = sortSyncRecords([makeRecord(e5, null, 2), makeRecord(e5, null, 2)]);
    expect(unsorted).toHaveLength(1);
  });

  it('同 serverSeq / localSeq 时按 clientEventId 码点升序（覆盖 a > b 分支）', () => {
    const e5 = makeEvent('card_progress', VALID_PAYLOADS.card_progress);
    const later = { ...e5, clientEventId: 'zz' };
    const earlier = { ...e5, clientEventId: 'aa' };
    // 传入顺序为 [aa, zz]：TimSort 会以 compare(zz, aa) 触发「a > b」分支。
    const sortedConfirmed = sortSyncRecords([makeRecord(earlier, 1, 1), makeRecord(later, 1, 1)]);
    expect(sortedConfirmed.map((record) => record.event.clientEventId)).toEqual(['aa', 'zz']);

    const sortedOffline = sortSyncRecords([
      makeRecord(earlier, null, 1),
      makeRecord(later, null, 1),
    ]);
    expect(sortedOffline.map((record) => record.event.clientEventId)).toEqual(['aa', 'zz']);
  });
});

describe('syncEventToDailyScoreEvent：同步事件 → 日常计分事件', () => {
  it('quiz_attempt 客观题答对 → objective_correct，questionId 作用域化', () => {
    const event = makeEvent('quiz_attempt', { ...VALID_PAYLOADS.quiz_attempt, bookId: 'book-1' });
    const mapped = syncEventToDailyScoreEvent(event, 123);
    expect(mapped).toEqual({
      eventId: 'evt-quiz_attempt',
      kind: 'objective_correct',
      questionId: 'book-1::q-1',
      answeredLocalDate: '2026-01-15',
      receivedAtMs: 123,
      historical: false,
    });
  });

  it('quiz_attempt 主观题通过 → subjective_passed；未带 bookId 不作用域化', () => {
    const event = makeEvent('quiz_attempt', {
      ...VALID_PAYLOADS.quiz_attempt,
      questionType: 'subjective',
      isCorrect: null,
      aiScore: 8,
    });
    const mapped = syncEventToDailyScoreEvent(event, 0);
    expect(mapped?.kind).toBe('subjective_passed');
    expect(mapped?.questionId).toBe('q-1');
  });

  it('quiz_attempt 主观题自评掌握 / 答错 / 证据不足 → null', () => {
    const selfRated = makeEvent('quiz_attempt', {
      ...VALID_PAYLOADS.quiz_attempt,
      questionType: 'subjective',
      isCorrect: null,
      selfRatedMastered: true,
    });
    expect(syncEventToDailyScoreEvent(selfRated, 0)?.kind).toBe('subjective_passed');

    const wrong = makeEvent('quiz_attempt', { ...VALID_PAYLOADS.quiz_attempt, isCorrect: false });
    expect(syncEventToDailyScoreEvent(wrong, 0)).toBeNull();

    const insufficient = makeEvent('quiz_attempt', {
      ...VALID_PAYLOADS.quiz_attempt,
      status: 'insufficient_evidence',
    });
    expect(syncEventToDailyScoreEvent(insufficient, 0)).toBeNull();
  });

  it('roleplay_completed / action_checkin / daily_reading → 同名 kind，historical 透传', () => {
    const roleplay = syncEventToDailyScoreEvent(
      makeEvent('roleplay_completed', VALID_PAYLOADS.roleplay_completed),
      5,
    );
    expect(roleplay?.kind).toBe('roleplay_completed');
    expect(roleplay?.historical).toBe(false);

    const checkinEvent = makeEvent('action_checkin', VALID_PAYLOADS.action_checkin);
    const checkin = syncEventToDailyScoreEvent({ ...checkinEvent, historical: true }, 5);
    expect(checkin?.kind).toBe('action_checkin');
    expect(checkin?.historical).toBe(true);

    const reading = syncEventToDailyScoreEvent(
      makeEvent('daily_reading', VALID_PAYLOADS.daily_reading),
      5,
    );
    expect(reading?.kind).toBe('daily_reading');
    expect(reading?.questionId).toBeUndefined();
  });

  it('非计分事件（进度 / 划线 / 卡片 / 戳一戳）→ null', () => {
    for (const type of [
      'reading_progress_furthest',
      'reading_progress_resume',
      'reading_progress_reset',
      'review_control',
      'card_progress',
      'highlight_upsert',
      'highlight_delete',
      'club_poke',
    ] as const) {
      expect(syncEventToDailyScoreEvent(makeEvent(type, VALID_PAYLOADS[type]), 0)).toBeNull();
    }
  });
});

describe('syncRecordsToDailyScoreEvents / syncRecordsToReviewReplayEvents', () => {
  it('计分映射先排序去重再过滤，保持计分顺序', () => {
    const correct = makeEvent('quiz_attempt', { ...VALID_PAYLOADS.quiz_attempt, bookId: 'book-1' });
    const checkin = makeEvent('action_checkin', VALID_PAYLOADS.action_checkin);
    const card = makeEvent('card_progress', VALID_PAYLOADS.card_progress);
    const records: SyncOrderedRecord[] = [
      makeRecord(checkin, 2, 2),
      makeRecord(card, null, 9),
      makeRecord(correct, 1, 1),
      makeRecord(correct, null, 0), // 同一 id 的离线副本，应被去重丢弃。
    ];
    const mapped = syncRecordsToDailyScoreEvents(records);
    expect(mapped.map((event) => event.kind)).toEqual(['objective_correct', 'action_checkin']);
    expect(mapped.map((event) => event.eventId)).toEqual(['evt-quiz_attempt', 'evt-action_checkin']);
    expect(records).toHaveLength(4);
  });

  it('SRS 重放映射只保留 quiz_attempt / review_control，questionId 作用域化', () => {
    const quiz = makeEvent('quiz_attempt', { ...VALID_PAYLOADS.quiz_attempt, bookId: 'book-1' });
    const review = makeEvent('review_control', { ...VALID_PAYLOADS.review_control, bookId: 'book-1' });
    const reading = makeEvent('daily_reading', VALID_PAYLOADS.daily_reading);
    const records: SyncOrderedRecord[] = [
      makeRecord(review, 2, 2),
      makeRecord(reading, 1, 1),
      makeRecord(quiz, 3, 3),
    ];
    const replay = syncRecordsToReviewReplayEvents(records);
    expect(replay.map((event) => event.type)).toEqual(['review_control', 'quiz_attempt']);
    expect(replay[0]?.payload.questionId).toBe('book-1::q-1');
    expect(replay[1]?.payload.questionId).toBe('book-1::q-1');
    expect(replay[0]?.serverSeq).toBe(2);
    expect(replay[0]?.localSeq).toBe(2);
    expect(replay[1]?.serverSeq).toBe(3);
  });

  it('空输入 → 空数组（两条批量路径）', () => {
    expect(syncRecordsToDailyScoreEvents([])).toEqual([]);
    expect(syncRecordsToReviewReplayEvents([])).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* 8. validateMigrations                                               */
/* ------------------------------------------------------------------ */

describe('validateMigrations：迁移表校验', () => {
  /** 快速构造迁移条目。 */
  function migration(version: number, name = `mig-${version}`, statements?: readonly string[]): SqliteMigration {
    return { version, name, statements: statements ?? [`CREATE TABLE t_${version} (id);`] };
  }

  it('合法连续 1..3 通过', () => {
    expect(() => validateMigrations([migration(1), migration(2), migration(3)])).not.toThrow();
  });

  it('空数组合法（vacuous）', () => {
    expect(() => validateMigrations([])).not.toThrow();
  });

  it('跳号（1,3）抛错', () => {
    expect(() => validateMigrations([migration(1), migration(3)])).toThrow(/版本必须是 2/);
  });

  it('不从 1 起（2,3）抛错', () => {
    expect(() => validateMigrations([migration(2), migration(3)])).toThrow(/版本必须是 1/);
  });

  it('重复版本（1,1）抛错', () => {
    expect(() => validateMigrations([migration(1), migration(1)])).toThrow(/版本必须是 2/);
  });

  it('非整数 / 负数版本抛错', () => {
    const negative: SqliteMigration = { version: -1, name: 'mig-neg', statements: ['SELECT 1;'] };
    expect(() => validateMigrations([negative])).toThrow(/版本必须是 1/);
    const fractional: SqliteMigration = { version: 1.5, name: 'mig-frac', statements: ['SELECT 1;'] };
    expect(() => validateMigrations([fractional])).toThrow(/版本必须是 1/);
  });

  it('name 空白抛错', () => {
    expect(() => validateMigrations([migration(1, '   ')])).toThrow(/name/);
    expect(() => validateMigrations([migration(1, '')])).toThrow(/name/);
  });

  it('statements 空数组抛错', () => {
    expect(() => validateMigrations([migration(1, 'mig-1', [])])).toThrow(/statements 不能为空数组/);
  });

  it('statements 含空白语句抛错', () => {
    expect(() => validateMigrations([migration(1, 'mig-1', ['SELECT 1;', '   '])])).toThrow(
      /语句 trim 后不能为空/,
    );
    expect(() => validateMigrations([migration(1, 'mig-1', [''])])).toThrow(/语句 trim 后不能为空/);
  });
});

/* ------------------------------------------------------------------ */
/* 9. runSqliteMigrations（内存 mock adapter）                          */
/* ------------------------------------------------------------------ */

/** 记录调用轨迹的内存 mock adapter。 */
class MockAdapter implements SqliteMigrationRunnerAdapter {
  /** getSchemaVersion 的返回值序列：每次调用弹出队首。 */
  private readonly versionQueue: number[];
  /** 事务内按顺序执行过的语句。 */
  readonly executedStatements: string[] = [];
  /** 每个事务结束时成功写入的版本（setSchemaVersion 调用记录）。 */
  readonly committedVersions: number[] = [];
  /** 开启的事务计数。 */
  transactionCount = 0;
  /** work 抛错（用于模拟回滚）的计数。 */
  rollbackCount = 0;
  /** 可选的语句注入错误：key 为 `${migrationIndex}:${statementIndex}`。 */
  private readonly errorAt: ReadonlyMap<string, Error>;

  constructor(options?: {
    versionQueue?: readonly number[];
    errorAt?: ReadonlyMap<string, Error>;
  }) {
    this.versionQueue = [...(options?.versionQueue ?? [0])];
    this.errorAt = options?.errorAt ?? new Map();
  }

  async getSchemaVersion(): Promise<number> {
    const next = this.versionQueue.shift();
    if (next === undefined) {
      throw new Error('MockAdapter：versionQueue 已耗尽');
    }
    return next;
  }

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    this.transactionCount += 1;
    const statementsBefore = this.executedStatements.length;
    try {
      const result = await work();
      return result;
    } catch (error) {
      this.rollbackCount += 1;
      // 模拟真库回滚：撤销本事务内已执行语句的效果。
      this.executedStatements.length = statementsBefore;
      throw error;
    }
  }

  async run(statement: string): Promise<void> {
    const key = `${this.executedStatements.length}`;
    const injected = this.errorAt.get(key);
    if (injected) {
      throw injected;
    }
    this.executedStatements.push(statement);
  }

  async setSchemaVersion(version: number): Promise<void> {
    this.committedVersions.push(version);
  }
}

/** 构造 n 个迁移，第 v 个的语句为 `-- v<version> stmt<k>`（便于断言顺序）。 */
function buildMigrations(count: number): SqliteMigration[] {
  const migrations: SqliteMigration[] = [];
  for (let version = 1; version <= count; version += 1) {
    migrations.push({
      version,
      name: `mig-${version}`,
      statements: [`v${version}-stmt-1`, `v${version}-stmt-2`],
    });
  }
  return migrations;
}

describe('runSqliteMigrations：内存 mock adapter 执行', () => {
  it('从 0 跑 3 个迁移：事务 3 次、语句顺序、版本依次 1/2/3、返回 from 0 to 3', async () => {
    const adapter = new MockAdapter({ versionQueue: [0] });
    const migrations = buildMigrations(3);
    const result = await runSqliteMigrations(adapter, migrations);

    expect(result.fromVersion).toBe(0);
    expect(result.toVersion).toBe(3);
    expect(result.appliedVersions).toEqual([1, 2, 3]);
    expect(adapter.transactionCount).toBe(3);
    expect(adapter.committedVersions).toEqual([1, 2, 3]);
    expect(adapter.executedStatements).toEqual([
      'v1-stmt-1',
      'v1-stmt-2',
      'v2-stmt-1',
      'v2-stmt-2',
      'v3-stmt-1',
      'v3-stmt-2',
    ]);
  });

  it('从 2 开始只跑版本 3', async () => {
    const adapter = new MockAdapter({ versionQueue: [2] });
    const result = await runSqliteMigrations(adapter, buildMigrations(3));

    expect(result).toEqual({ fromVersion: 2, toVersion: 3, appliedVersions: [3] });
    expect(adapter.transactionCount).toBe(1);
    expect(adapter.committedVersions).toEqual([3]);
    expect(adapter.executedStatements).toEqual(['v3-stmt-1', 'v3-stmt-2']);
  });

  it('从 3 重跑幂等：零变更且不开事务', async () => {
    const adapter = new MockAdapter({ versionQueue: [3] });
    const result = await runSqliteMigrations(adapter, buildMigrations(3));

    expect(result).toEqual({ fromVersion: 3, toVersion: 3, appliedVersions: [] });
    expect(adapter.transactionCount).toBe(0);
    expect(adapter.committedVersions).toEqual([]);
    expect(adapter.executedStatements).toEqual([]);
  });

  it('降级（current=4 > 最高版本 3）抛错且不执行任何语句', async () => {
    const adapter = new MockAdapter({ versionQueue: [4] });
    await expect(runSqliteMigrations(adapter, buildMigrations(3))).rejects.toThrow(
      /拒绝降级/,
    );
    expect(adapter.transactionCount).toBe(0);
    expect(adapter.committedVersions).toEqual([]);
    expect(adapter.executedStatements).toEqual([]);
  });

  it('第 2 个迁移第 2 条语句抛错：回滚、版本不写、后续不执行、错误原样抛出', async () => {
    const injected = new Error('disk I/O error');
    const adapter = new MockAdapter({
      versionQueue: [0],
      errorAt: new Map([['3', injected]]), // 全局语句下标 3 = 迁移 2 的第 2 条。
    });
    const migrations = buildMigrations(3);

    await expect(runSqliteMigrations(adapter, migrations)).rejects.toBe(injected);
    expect(adapter.rollbackCount).toBe(1);
    // 迁移 2 的版本没有提交；迁移 3 完全没有开始。
    expect(adapter.committedVersions).toEqual([1]);
    expect(adapter.transactionCount).toBe(2);
    // 回滚后：只剩迁移 1 的两条语句。
    expect(adapter.executedStatements).toEqual(['v1-stmt-1', 'v1-stmt-2']);
  });

  it.each([
    { label: '负数', value: -1 },
    { label: '小数', value: 1.5 },
    { label: 'NaN', value: Number.NaN },
  ])('getSchemaVersion 返回$label：抛错且不执行', async ({ value }) => {
    const adapter = new MockAdapter({ versionQueue: [value] });
    await expect(runSqliteMigrations(adapter, buildMigrations(2))).rejects.toThrow(
      /schema 版本非法/,
    );
    expect(adapter.transactionCount).toBe(0);
    expect(adapter.committedVersions).toEqual([]);
  });

  it('空迁移数组 + current 0：幂等零变更且不开事务', async () => {
    const adapter = new MockAdapter({ versionQueue: [0] });
    const result = await runSqliteMigrations(adapter, []);

    expect(result).toEqual({ fromVersion: 0, toVersion: 0, appliedVersions: [] });
    expect(adapter.transactionCount).toBe(0);
    expect(adapter.committedVersions).toEqual([]);
  });

  it('非法迁移表在读取版本前就抛错（先 validate）', async () => {
    const adapter = new MockAdapter({ versionQueue: [0] });
    await expect(runSqliteMigrations(adapter, [buildMigrations(2)[1]!])).rejects.toThrow(
      /版本必须是 1/,
    );
    expect(adapter.transactionCount).toBe(0);
  });

  it('setSchemaVersion 失败视为事务失败：错误原样抛出', async () => {
    const adapter = new MockAdapter({ versionQueue: [0] });
    const failure = new Error('set version failed');
    vi.spyOn(adapter, 'setSchemaVersion').mockRejectedValueOnce(failure);

    await expect(runSqliteMigrations(adapter, buildMigrations(1))).rejects.toBe(failure);
    expect(adapter.rollbackCount).toBe(1);
  });
});
