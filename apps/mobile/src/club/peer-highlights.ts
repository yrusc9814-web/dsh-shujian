/**
 * 亲友共享划线版本隔离分桶（T-M4-B5a / VAN-254）。
 *
 * 纯函数，零 I/O、零全文搜索：
 * - 过滤掉本人划线与其它章节的划线；
 * - 仅当 `packId + packVersion + chapterContentHash` 与当前阅读会话完全一致，
 *   且 `paragraphIndex` 落在当前章段落数范围内时，归入 `anchoredByParagraph`
 *   （在对应段落下方温和展示亲友昵称与批注摘要）；
 * - 其余同章但异版 / 哈希变更 / 段落越界的亲友批注，全部归入 `summary`，
 *   由「本章亲友批注汇总」面板完整展示。
 */
import type { ClubPeerHighlight } from '../sync';

/** 分桶输入。 */
export interface PeerHighlightBucketInput {
  readonly selfMemberId: string;
  readonly packId: string | null;
  readonly packVersion: number | null;
  readonly chapterIndex: number;
  readonly chapterContentHash: string;
  readonly paragraphCount: number;
  readonly items: readonly ClubPeerHighlight[];
}

/** 分桶结果。 */
export interface PeerHighlightBuckets {
  /** 精确挂载：段落下标 -> 亲友批注列表（按更新时间升序）。 */
  readonly anchoredByParagraph: ReadonlyMap<number, readonly ClubPeerHighlight[]>;
  /** 本章亲友批注汇总：异版 / 哈希变更 / 段落越界。 */
  readonly summary: readonly ClubPeerHighlight[];
}

/** 按同版精确段落分桶。 */
export function bucketPeerChapterHighlights(
  input: PeerHighlightBucketInput,
): PeerHighlightBuckets {
  const anchored = new Map<number, ClubPeerHighlight[]>();
  const summary: ClubPeerHighlight[] = [];
  const seen = new Set<string>();
  const paragraphCount = Math.max(0, Math.floor(input.paragraphCount));
  for (const item of input.items) {
    if (item.memberId === input.selfMemberId) {
      continue;
    }
    if (item.chapterIndex !== input.chapterIndex) {
      continue;
    }
    if (seen.has(item.highlightId)) {
      continue;
    }
    seen.add(item.highlightId);
    const samePack =
      input.packId !== null &&
      input.packVersion !== null &&
      item.packId === input.packId &&
      item.packVersion === input.packVersion &&
      item.chapterContentHash === input.chapterContentHash;
    const inRange =
      item.paragraphIndex >= 0 && item.paragraphIndex < paragraphCount;
    if (samePack && inRange) {
      const list = anchored.get(item.paragraphIndex);
      if (list === undefined) {
        anchored.set(item.paragraphIndex, [item]);
      } else {
        list.push(item);
      }
    } else {
      summary.push(item);
    }
  }
  for (const list of anchored.values()) {
    list.sort(
      (a, b) => a.updatedAtMs - b.updatedAtMs || a.highlightId.localeCompare(b.highlightId),
    );
  }
  summary.sort(
    (a, b) =>
      a.paragraphIndex - b.paragraphIndex ||
      a.updatedAtMs - b.updatedAtMs ||
      a.highlightId.localeCompare(b.highlightId),
  );
  return { anchoredByParagraph: anchored, summary };
}

/** 亲友批注摘要文案（无批注时返回空串）。 */
export function describePeerHighlightNote(item: ClubPeerHighlight): string {
  const note = (item.userNote ?? '').trim();
  return note.length > 0 ? note : item.quote.trim();
}
