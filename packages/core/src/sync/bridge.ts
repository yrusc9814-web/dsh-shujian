/**
 * 端云转换桥（VAN-233 / M1 收官）：同步事件 → 计分事件 / SRS 重放事件。
 *
 * 单独成文件的原因：
 * - `./events.ts` 只依赖 `zod`，保持协议层零业务耦合；
 * - 本文件负责跨模块映射（`scoring` 日常积分、`srs` 复习重放），是唯一允许
 *   反向导入业务模块的 sync 文件；
 * - 判分口径直接复用 `srs/replay` 的 `isAnswerCorrect`，绝不重复写一套。
 *
 * 平台无关：只做纯数据映射与排序，无 I/O、无时钟、无宿主 API。
 */
import type { DailyScoreEvent } from '../scoring/daily';
import { isAnswerCorrect } from '../srs';
import type { ReviewReplayEvent } from '../srs';

import type { SyncEvent } from './events';

/**
 * 一条「已排序的同步记录」：事件本身 + 服务端确认序号 + 客户端本地序号 +
 * 服务端收到时间。`serverSeq === null` 表示尚未被云端确认（离线 / 待同步）。
 */
export interface SyncOrderedRecord {
  readonly event: SyncEvent;
  readonly serverSeq: number | null;
  readonly localSeq: number;
  readonly receivedAtMs: number;
}
/**
 * 把实体 id 作用域化到某本书包内：`bookId::entityId`。
 *
 * 不同书包里的 `q-1` / `card-1` 撞名是很常见的（每本书都从 1 开始编号），
 * 云端聚合多本书时必须带上 bookId 前缀。`bookId` 缺失或 trim 后为空时原样
 * 返回 `entityId`，向下兼容单书 / 老客户端调用。
 *
 * 无碰撞编码（M-20 / M3.5-C 再次收紧）：
 * - 正常业务 id（不含任何 `:` 且不以 `#` 开头）保持 `bookId::entityId` 的既有形状，
 *   与历史输出 / 现有测试 100% 一致（`shan-yue-ji` / UUID 都不含冒号）；
 * - **只要 `bookId` 含任何单个冒号或以 `#` 开头**，就改用长度前缀编码
 *   `#${bookId.length}:${bookId}::${entityId}`。仅判断 `::` 是不够的：
 *   `scopeBookEntityId('b', 'a:')`（→ `a:::b`）与
 *   `scopeBookEntityId(':b', 'a')`（→ `a:::b`）会撞成同一字符串；
 *   收紧到单字符后，任何含冒号的 bookId 都走前缀编码，边界重叠从数学上消失。
 */
export function scopeBookEntityId(entityId: string, bookId?: string): string {
  if (bookId === undefined) {
    return entityId;
  }
  const trimmedBookId = bookId.trim();
  if (trimmedBookId.length === 0) {
    return entityId;
  }
  if (trimmedBookId.includes(':') || trimmedBookId.startsWith('#')) {
    return `#${trimmedBookId.length}:${trimmedBookId}::${entityId}`;
  }
  return `${trimmedBookId}::${entityId}`;
}

/** 码点字典序比较（不使用依赖 locale 的本地化比较）。 */
function compareStrings(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

/**
 * 确定性比较器，与 `srs/replay.ts` 的 `compareReviewEvents` 完全同口径：
 * 1. 已确认（serverSeq !== null）严格排在未确认之前；
 * 2. 已确认内部 serverSeq ASC → localSeq ASC → clientEventId 码点序；
 * 3. 未确认内部 localSeq ASC → clientEventId 码点序。
 */
function compareSyncRecords(a: SyncOrderedRecord, b: SyncOrderedRecord): number {
  if (a.serverSeq !== null && b.serverSeq !== null) {
    if (a.serverSeq !== b.serverSeq) {
      return a.serverSeq - b.serverSeq;
    }
    if (a.localSeq !== b.localSeq) {
      return a.localSeq - b.localSeq;
    }
    return compareStrings(a.event.clientEventId, b.event.clientEventId);
  }
  if (a.serverSeq !== null) {
    return -1;
  }
  if (b.serverSeq !== null) {
    return 1;
  }
  if (a.localSeq !== b.localSeq) {
    return a.localSeq - b.localSeq;
  }
  return compareStrings(a.event.clientEventId, b.event.clientEventId);
}

/**
 * 返回确定性排序的新数组，并按 `event.clientEventId` 幂等去重。
 *
 * 去重发生在排序之后：同一 id 只保留排序后的第一条（已确认优先），
 * 避免离线副本抢先覆盖云端已确认的权威记录。输入数组不被修改。
 */
export function sortSyncRecords(records: readonly SyncOrderedRecord[]): SyncOrderedRecord[] {
  const sorted = [...records].sort(compareSyncRecords);
  const seen = new Set<string>();
  const unique: SyncOrderedRecord[] = [];
  for (const record of sorted) {
    const { clientEventId } = record.event;
    if (seen.has(clientEventId)) {
      continue;
    }
    seen.add(clientEventId);
    unique.push(record);
  }
  return unique;
}

/**
 * 把单条同步事件映射为日常计分事件；非计分事件或未答对返回 `null`。
 *
 * - `quiz_attempt`：复用 `isAnswerCorrect`（与 SRS 完全同一判分口径），
 *   判对时主观题记 `subjective_passed`、客观题记 `objective_correct`；
 *   `questionId` 经 `scopeBookEntityId` 作用域化，防跨书包撞名；
 * - `roleplay_completed` / `action_checkin` / `daily_reading`：直接对应同名 kind；
 * - 其余事件（进度 / 划线 / 卡片 / 戳一戳）不参与日常积分。
 */
export function syncEventToDailyScoreEvent(
  event: SyncEvent,
  receivedAtMs: number,
): DailyScoreEvent | null {
  const base = {
    eventId: event.clientEventId,
    answeredLocalDate: event.localDate,
    receivedAtMs,
    historical: event.historical,
  } as const;

  switch (event.type) {
    case 'quiz_attempt': {
      if (!isAnswerCorrect(event.payload)) {
        return null;
      }
      return {
        ...base,
        kind: event.payload.questionType === 'subjective' ? 'subjective_passed' : 'objective_correct',
        questionId: scopeBookEntityId(event.payload.questionId, event.payload.bookId),
      };
    }
    case 'roleplay_completed':
      return { ...base, kind: 'roleplay_completed' };
    case 'action_checkin':
      return { ...base, kind: 'action_checkin' };
    case 'daily_reading':
      return { ...base, kind: 'daily_reading' };
    default:
      return null;
  }
}

/**
 * 批量映射为日常计分事件：先确定性排序 + 去重，再逐条过滤映射。
 * 输出顺序即计分顺序（`computeDailyScore` 按输入顺序处理）。
 */
export function syncRecordsToDailyScoreEvents(
  records: readonly SyncOrderedRecord[],
): DailyScoreEvent[] {
  const events: DailyScoreEvent[] = [];
  for (const record of sortSyncRecords(records)) {
    const mapped = syncEventToDailyScoreEvent(record.event, record.receivedAtMs);
    if (mapped !== null) {
      events.push(mapped);
    }
  }
  return events;
}

/**
 * 批量映射为 SRS 重放事件：先确定性排序 + 去重，再把 `quiz_attempt` 与
 * `review_control` 转成 `ReviewReplayEvent`（`questionId` 同样作用域化）。
 */
export function syncRecordsToReviewReplayEvents(
  records: readonly SyncOrderedRecord[],
): ReviewReplayEvent[] {
  const replay: ReviewReplayEvent[] = [];
  for (const record of sortSyncRecords(records)) {
    const { event } = record;
    const base = {
      clientEventId: event.clientEventId,
      serverSeq: record.serverSeq,
      localSeq: record.localSeq,
      localDate: event.localDate,
    } as const;

    if (event.type === 'quiz_attempt') {
      const { payload } = event;
      replay.push({
        ...base,
        type: 'quiz_attempt',
        payload: {
          questionId: scopeBookEntityId(payload.questionId, payload.bookId),
          questionType: payload.questionType,
          status: payload.status,
          isCorrect: payload.isCorrect,
          aiScore: payload.aiScore,
          selfRatedMastered: payload.selfRatedMastered,
        },
      });
      continue;
    }
    if (event.type === 'review_control') {
      const { payload } = event;
      replay.push({
        ...base,
        type: 'review_control',
        payload: {
          questionId: scopeBookEntityId(payload.questionId, payload.bookId),
          action: payload.action,
        },
      });
    }
  }
  return replay;
}
