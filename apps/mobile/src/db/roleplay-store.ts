/**
 * 情境对练持久化服务层（VAN-246）。
 *
 * 能力全景，全部只面向 `SqliteDriver`，`expo-sqlite` 与 Node `node:sqlite` 同构：
 * 1. 情境读取（`listRoleplayScenarios`）：先读活跃内置剧本（书包
 *    `roleplayScenarios`）；对「无任何活跃剧本但有活跃知识卡」的书，按知识卡
 *    确定性派生兜底情境（`source: 'card_fallback'`），保证每个有卡的书都能练。
 * 2. 3 轮终局原子落库（`completeRoleplaySession`）：前置严格校验 → 单笔
 *    `executeAtomicSyncWrite` 内「入队 roleplay_completed → 插入
 *    roleplay_summaries」；任一步抛错整体回滚，绝不出现「有复盘无事件」或反之。
 * 3. 历史复盘读取（`listRoleplaySummaries`）：离线可读、单行脏数据不阻断整页。
 *
 * 协议铁律：`roleplay_completed` 的 payload 只允许 `{ bookId, scenarioId, turns,
 * score }`（`z.strictObject`），highlight / improvement / transcript 一并塞进去
 * 会直接抛错——它们只属于本地 `roleplay_summaries`，绝不上云。
 *
 * 平台无关：零 React、零原生 API、零 Node 专属模块。
 */
import type { RoleplayMessage } from '@glint/core';

import type { SqliteDriver } from './driver';
import { executeAtomicSyncWrite } from './outbox';
import type { RoleplayScenarioItem, RoleplaySummaryItem } from '../practice/types';

/** 默认复盘卡展示条数。 */
const DEFAULT_SUMMARY_LIMIT = 20;

/** 复盘卡展示条数上限。 */
const MAX_SUMMARY_LIMIT = 100;

/** 知识卡兜底情境的 id 前缀（`card:<cardId>`）。 */
const CARD_SCENARIO_PREFIX = 'card:';

/** 知识卡兜底情境的固定目标文案（知识卡无 `actionStep` 时使用）。 */
const FALLBACK_GOAL = '结合书中观点，在三轮对话里回应对方并给出可落地的做法。';

/* ------------------------------------------------------------------ */
/* SQLite 行类型                                                       */
/* ------------------------------------------------------------------ */

interface PackScenarioRow {
  readonly book_id: string;
  readonly book_title: string;
  readonly book_updated_at_ms: number;
  readonly id: string;
  readonly sort_order: number;
  readonly title: string;
  readonly context: string;
  readonly opponent_opening: string;
  readonly goal: string;
  readonly rubric_json: string | null;
  readonly related_card_id: string | null;
}

interface FallbackCardRow {
  readonly book_id: string;
  readonly book_title: string;
  readonly book_updated_at_ms: number;
  readonly id: string;
  readonly sort_order: number;
  readonly title: string;
  readonly front_trigger: string;
  readonly back_insight: string;
  readonly common_pitfall: string | null;
  readonly action_step: string | null;
}

interface SummaryRow {
  readonly client_event_id: string;
  readonly local_seq: number;
  readonly book_id: string | null;
  readonly book_title: string | null;
  readonly scenario_id: string;
  readonly scenario_title: string | null;
  readonly turns: number;
  readonly score: number | null;
  readonly highlight_feedback: string | null;
  readonly improvement_tip: string | null;
  readonly transcript_json: string;
  readonly local_date: string;
  readonly created_at_ms: number;
}

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

/**
 * `YYYY-MM-DD` 形状 + 公历存在性（纯整数算法，不触碰宿主时间 / 时区）。
 *
 * 与 `@glint/core` 的事件协议同口径：严格 4-2-2 位 ASCII 数字、闰年规则正确。
 */
function isValidCalendarDate(value: string): boolean {
  if (value.length !== 10) {
    return false;
  }
  for (let i = 0; i < 10; i += 1) {
    const code = value.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isHyphen = i === 4 || i === 7;
    if (isHyphen ? code !== 45 : !isDigit) {
      return false;
    }
  }
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
  const maxDay = month === 2 && isLeapYear ? 29 : daysInMonth[month - 1]!;
  return day <= maxDay;
}

/** 解析 JSON 字符串数组；脏值一律回空数组。 */
function parseStringArray(raw: string | null): string[] {
  if (raw === null) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const result: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.length > 0) {
        result.push(entry);
      }
    }
    return result;
  } catch {
    return [];
  }
}

/** trim → 去空 → 去重保序（`Set` 天然保序）。 */
function normalizeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

/**
 * 取首句：以 。！？； 中第一个收束符结尾的片段（含标点）；无标点返回全文。
 *
 * 只用于「把常见误区压成一句自然的对手开场白」，不引入任何 UI 依赖。
 */
function firstSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return '';
  }
  const sentenceEnd = /[。！？；]/;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (sentenceEnd.test(trimmed[i] as string)) {
      return trimmed.slice(0, i + 1).trim();
    }
  }
  return trimmed;
}

/** 解析 transcript JSON；脏值一律回空数组（单行坏数据不阻断整页）。 */
function parseTranscript(raw: string): RoleplayMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const messages: RoleplayMessage[] = [];
  for (const entry of parsed) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const record = entry as { readonly role?: unknown; readonly content?: unknown };
    const role = record.role;
    const content = record.content;
    if ((role === 'user' || role === 'opponent') && typeof content === 'string') {
      messages.push({ role, content });
    }
  }
  return messages;
}

/* ------------------------------------------------------------------ */
/* 情境读取                                                            */
/* ------------------------------------------------------------------ */

/** `listRoleplayScenarios` 选项。 */
export interface ListRoleplayScenariosOptions {
  /** null / 省略 / 空串 = 全部藏书；否则只看这一本。 */
  readonly scopeBookId?: string | null;
}

/**
 * 读取可练情境（活跃内置剧本 + 知识卡兜底），按确定性口径排序。
 *
 * 兜底规则：某本书在查询范围内没有任何活跃 `roleplay_scenarios`、但有活跃
 * 知识卡时，为每张卡派生一个情境；两处都为空的知识卡直接跳过（绝不产出
 * 空开场白）。
 */
export async function listRoleplayScenarios(
  driver: SqliteDriver,
  options: ListRoleplayScenariosOptions = {},
): Promise<RoleplayScenarioItem[]> {
  const scopeBookId = options.scopeBookId?.trim() ?? '';
  const scoped = scopeBookId.length > 0;
  const params: readonly string[] = scoped ? [scopeBookId] : [];

  const packRows = await driver.getAll<PackScenarioRow>(
    `SELECT rs.book_id, b.title AS book_title, b.updated_at_ms AS book_updated_at_ms,
            rs.id, rs.sort_order, rs.title, rs.context, rs.opponent_opening, rs.goal,
            rs.rubric_json, rs.related_card_id
       FROM roleplay_scenarios rs
       JOIN books b ON b.id = rs.book_id AND b.archived = 0
      WHERE rs.archived = 0${scoped ? ' AND rs.book_id = ?' : ''}
      ORDER BY b.updated_at_ms DESC, rs.sort_order ASC, rs.book_id ASC, rs.id ASC`,
    params,
  );

  const fallbackRows = await driver.getAll<FallbackCardRow>(
    `SELECT kc.book_id, b.title AS book_title, b.updated_at_ms AS book_updated_at_ms,
            kc.id, kc.sort_order, kc.title, kc.front_trigger, kc.back_insight,
            kc.common_pitfall, kc.action_step
       FROM knowledge_cards kc
       JOIN books b ON b.id = kc.book_id AND b.archived = 0
      WHERE kc.archived = 0${scoped ? ' AND kc.book_id = ?' : ''}
        AND NOT EXISTS (
          SELECT 1 FROM roleplay_scenarios rs
           WHERE rs.book_id = kc.book_id AND rs.archived = 0
        )
      ORDER BY kc.sort_order ASC, kc.book_id ASC, kc.id ASC`,
    params,
  );

  interface OrderedItem {
    readonly bookUpdatedAtMs: number;
    readonly item: RoleplayScenarioItem;
  }
  const ordered: OrderedItem[] = [];

  for (const row of packRows) {
    ordered.push({
      bookUpdatedAtMs: row.book_updated_at_ms,
      item: {
        bookId: row.book_id,
        bookTitle: row.book_title,
        scenarioId: row.id,
        title: row.title,
        context: row.context,
        opponentOpening: row.opponent_opening,
        goal: row.goal,
        rubric: normalizeStrings(parseStringArray(row.rubric_json)),
        source: 'pack',
        relatedCardId: row.related_card_id,
        sortOrder: row.sort_order,
      },
    });
  }

  for (const row of fallbackRows) {
    const context = row.back_insight.trim() || row.front_trigger.trim();
    const pitfallOpening = firstSentence(row.common_pitfall ?? '');
    const opponentOpening =
      pitfallOpening.length > 0 ? pitfallOpening : row.front_trigger.trim();
    if (opponentOpening.length === 0) {
      // 既无常见误区也无触发面：产不出自然开场白，整张卡跳过。
      continue;
    }
    const goal = row.action_step?.trim() || FALLBACK_GOAL;
    ordered.push({
      bookUpdatedAtMs: row.book_updated_at_ms,
      item: {
        bookId: row.book_id,
        bookTitle: row.book_title,
        scenarioId: `${CARD_SCENARIO_PREFIX}${row.id}`,
        title: row.title,
        context,
        opponentOpening,
        goal,
        rubric: normalizeStrings([row.back_insight, row.action_step ?? '']),
        source: 'card_fallback',
        relatedCardId: row.id,
        sortOrder: row.sort_order,
      },
    });
  }

  ordered.sort((a, b) => {
    if (a.bookUpdatedAtMs !== b.bookUpdatedAtMs) {
      return b.bookUpdatedAtMs - a.bookUpdatedAtMs;
    }
    if (a.item.sortOrder !== b.item.sortOrder) {
      return a.item.sortOrder - b.item.sortOrder;
    }
    if (a.item.bookId !== b.item.bookId) {
      return a.item.bookId < b.item.bookId ? -1 : 1;
    }
    if (a.item.scenarioId !== b.item.scenarioId) {
      return a.item.scenarioId < b.item.scenarioId ? -1 : 1;
    }
    return 0;
  });

  return ordered.map((entry) => entry.item);
}

/* ------------------------------------------------------------------ */
/* 终局原子落库                                                        */
/* ------------------------------------------------------------------ */

/** `completeRoleplaySession` 入参。 */
export interface CompleteRoleplaySessionInput {
  readonly bookId: string;
  readonly scenarioId: string;
  /** 完成轮数；本线性对练固定 3 轮，只接受 `3`。 */
  readonly turns?: number;
  /** 终局复盘分（0..10 整数）。 */
  readonly score: number;
  /** 亮点反馈（trim 后非空）。 */
  readonly highlight: string;
  /** 改进建议（trim 后非空）。 */
  readonly improvement: string;
  /** 6 条完整往返：对手开场 + user/opponent ×2 + 收尾 user。 */
  readonly transcript: readonly RoleplayMessage[];
  /** 业务发生日（YYYY-MM-DD，合法公历）。 */
  readonly localDate: string;
  readonly nowMs?: number;
}

/** 6 条完整往返的固定角色序列（对手开场 → 三轮用户作答）。 */
const TRANSCRIPT_ROLE_SEQUENCE = ['opponent', 'user', 'opponent', 'user', 'opponent', 'user'] as const;

/** 事务前严格校验：任一不满足立即抛错（此时事务尚未开启 → 零脏数据）。 */
function validateCompleteInput(input: CompleteRoleplaySessionInput): {
  readonly bookId: string;
  readonly scenarioId: string;
  readonly turns: number;
  readonly highlight: string;
  readonly improvement: string;
  readonly transcript: RoleplayMessage[];
} {
  const bookId = input.bookId.trim();
  if (bookId.length === 0) {
    throw new Error('completeRoleplaySession：bookId 不能为空');
  }
  const scenarioId = input.scenarioId.trim();
  if (scenarioId.length === 0) {
    throw new Error('completeRoleplaySession：scenarioId 不能为空');
  }
  const highlight = input.highlight.trim();
  if (highlight.length === 0) {
    throw new Error('completeRoleplaySession：highlight 不能为空');
  }
  const improvement = input.improvement.trim();
  if (improvement.length === 0) {
    throw new Error('completeRoleplaySession：improvement 不能为空');
  }
  const turns = input.turns ?? 3;
  // 本入口只服务「3 轮线性对练」：协议允许 turns >= 3，但业务上不接受别的轮数，
  // 否则会出现「只跑 3 轮却上报 4 轮」这类与界面不符的脏数据。
  if (turns !== 3) {
    throw new Error(`completeRoleplaySession：turns 必须为 3，收到 ${String(input.turns)}`);
  }
  if (!Number.isInteger(input.score) || input.score < 0 || input.score > 10) {
    throw new Error(`completeRoleplaySession：score 必须是 0..10 的整数，收到 ${String(input.score)}`);
  }
  if (!isValidCalendarDate(input.localDate)) {
    throw new Error(
      `completeRoleplaySession：localDate 非法 ${JSON.stringify(input.localDate)}`,
    );
  }
  if (
    !Array.isArray(input.transcript) ||
    input.transcript.length !== TRANSCRIPT_ROLE_SEQUENCE.length
  ) {
    throw new Error(
      `completeRoleplaySession：transcript 必须恰好 ${TRANSCRIPT_ROLE_SEQUENCE.length} 条完整往返`,
    );
  }
  const transcript: RoleplayMessage[] = [];
  for (let i = 0; i < input.transcript.length; i += 1) {
    const message = input.transcript[i];
    if (message === undefined) {
      throw new Error(`completeRoleplaySession：transcript[${i}] 缺失`);
    }
    const role = message.role;
    if (role !== 'user' && role !== 'opponent') {
      throw new Error(`completeRoleplaySession：transcript[${i}].role 非法 ${JSON.stringify(role)}`);
    }
    const content = message.content.trim();
    if (content.length === 0) {
      throw new Error(`completeRoleplaySession：transcript[${i}].content 不能为空`);
    }
    transcript.push({ role, content });
  }
  for (let i = 0; i < TRANSCRIPT_ROLE_SEQUENCE.length; i += 1) {
    if (transcript[i]?.role !== TRANSCRIPT_ROLE_SEQUENCE[i]) {
      throw new Error(
        `completeRoleplaySession：transcript 必须为「对手开场 + user/opponent 交替」，第 ${i + 1} 条角色不符`,
      );
    }
  }
  const userCount = transcript.filter((message) => message.role === 'user').length;
  if (userCount !== 3) {
    throw new Error(
      `completeRoleplaySession：transcript 必须含 3 条 user 发言，实际 ${userCount} 条`,
    );
  }
  return { bookId, scenarioId, turns, highlight, improvement, transcript };
}

/**
 * 一场 3 轮对练完成后的终局原子落库。
 *
 * 单笔 `executeAtomicSyncWrite` 内先入队 `roleplay_completed`（payload 只含
 * `bookId / scenarioId / turns / score`），再插入 `roleplay_summaries`
 * （含 highlight / improvement / 完整 transcript）。任一步失败整体回滚：
 * 复盘卡与 outbox 同时 0 新增。
 */
export async function completeRoleplaySession(
  driver: SqliteDriver,
  input: CompleteRoleplaySessionInput,
): Promise<RoleplaySummaryItem> {
  const validated = validateCompleteInput(input);
  return executeAtomicSyncWrite(
    driver,
    async ({ tx, enqueueSyncEvent, nowMs }) => {
      const { event, localSeq } = await enqueueSyncEvent({
        type: 'roleplay_completed',
        localDate: input.localDate,
        payload: {
          bookId: validated.bookId,
          scenarioId: validated.scenarioId,
          turns: validated.turns,
          score: input.score,
        },
      });
      await tx.run(
        `INSERT INTO roleplay_summaries (
           client_event_id, local_seq, server_seq, book_id, scenario_id, turns, score,
           highlight_feedback, improvement_tip, transcript_json, local_date, scoring_date,
           historical, created_at_ms
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
        [
          event.clientEventId,
          localSeq,
          validated.bookId,
          validated.scenarioId,
          validated.turns,
          input.score,
          validated.highlight,
          validated.improvement,
          JSON.stringify(validated.transcript),
          input.localDate,
          nowMs,
        ],
      );

      const bookRow = await tx.getFirst<{ title: string }>(
        'SELECT title FROM books WHERE id = ?',
        [validated.bookId],
      );
      // 标题解析口径与 `listRoleplaySummaries` 完全一致：先看剧本，再看知识卡，
      // 这样即时复盘卡与历史复盘卡不会对同一条记录给出不同标题。
      const scenarioRow = await tx.getFirst<{ title: string }>(
        `SELECT COALESCE(rp.title, kc.title) AS title
           FROM (SELECT ? AS book_id, ? AS scenario_id) AS target
           LEFT JOIN roleplay_scenarios rp
                  ON rp.book_id = target.book_id AND rp.id = target.scenario_id
           LEFT JOIN knowledge_cards kc
                  ON kc.book_id = target.book_id AND target.scenario_id = 'card:' || kc.id`,
        [validated.bookId, validated.scenarioId],
      );

      return {
        clientEventId: event.clientEventId,
        localSeq,
        bookId: validated.bookId,
        bookTitle: bookRow?.title ?? null,
        scenarioId: validated.scenarioId,
        scenarioTitle: scenarioRow?.title ?? null,
        turns: validated.turns,
        score: input.score,
        highlight: validated.highlight,
        improvement: validated.improvement,
        transcript: validated.transcript,
        localDate: input.localDate,
        createdAtMs: nowMs,
      } satisfies RoleplaySummaryItem;
    },
    input.nowMs === undefined ? {} : { nowMs: input.nowMs },
  );
}

/* ------------------------------------------------------------------ */
/* 历史复盘读取                                                        */
/* ------------------------------------------------------------------ */

/** `listRoleplaySummaries` 选项。 */
export interface ListRoleplaySummariesOptions {
  /** null / 省略 / 空串 = 全部藏书；否则只看这一本。 */
  readonly scopeBookId?: string | null;
  /** 正整数，默认 20，上限 100；非法值静默回落到 20。 */
  readonly limit?: number;
}

/**
 * 读取历史复盘卡（离线可读，含原书 / 剧本事后归档仍保留展示）。
 *
 * `transcript_json` 解析失败时该行回空数组，绝不 throw、不阻断其他行。
 */
export async function listRoleplaySummaries(
  driver: SqliteDriver,
  options: ListRoleplaySummariesOptions = {},
): Promise<RoleplaySummaryItem[]> {
  const scopeBookId = options.scopeBookId?.trim() ?? '';
  const scoped = scopeBookId.length > 0;
  const requestedLimit = options.limit;
  const limit =
    typeof requestedLimit === 'number' &&
    Number.isSafeInteger(requestedLimit) &&
    requestedLimit > 0
      ? Math.min(requestedLimit, MAX_SUMMARY_LIMIT)
      : DEFAULT_SUMMARY_LIMIT;

  const params: readonly (string | number)[] = scoped
    ? [scopeBookId, limit]
    : [limit];
  const rows = await driver.getAll<SummaryRow>(
    `SELECT rs.client_event_id, rs.local_seq, rs.book_id, b.title AS book_title,
            rs.scenario_id, COALESCE(rp.title, kc.title) AS scenario_title,
            rs.turns, rs.score, rs.highlight_feedback, rs.improvement_tip,
            rs.transcript_json, rs.local_date, rs.created_at_ms
       FROM roleplay_summaries rs
       LEFT JOIN books b ON b.id = rs.book_id
       LEFT JOIN roleplay_scenarios rp
              ON rp.book_id = rs.book_id AND rp.id = rs.scenario_id
       LEFT JOIN knowledge_cards kc
              ON kc.book_id = rs.book_id AND rs.scenario_id = 'card:' || kc.id
      WHERE 1 = 1${scoped ? ' AND rs.book_id = ?' : ''}
      ORDER BY rs.created_at_ms DESC, rs.local_seq DESC
      LIMIT ?`,
    params,
  );

  return rows.map((row) => ({
    clientEventId: row.client_event_id,
    localSeq: row.local_seq,
    bookId: row.book_id,
    bookTitle: row.book_title,
    scenarioId: row.scenario_id,
    scenarioTitle: row.scenario_title,
    turns: row.turns,
    score: typeof row.score === 'number' ? row.score : null,
    highlight: row.highlight_feedback ?? '',
    improvement: row.improvement_tip ?? '',
    transcript: parseTranscript(row.transcript_json),
    localDate: row.local_date,
    createdAtMs: row.created_at_ms,
  }));
}
