/**
 * packVersion 三态升级规划（VAN-226）。
 *
 * 纯函数：不读存储、不改数据，只输出「哪些保留、哪些重练、哪些归档」。
 * 原则：
 * - 历史作答与复习进度绝不硬删（`keepAttempts` 恒为 true）；
 * - 被移除的题目 / 章节只归档，不物理删除；
 * - 章节内容变化时，划线与亲友批注一律转入「本章批注汇总」，绝不硬挂到错位段落。
 */
import type { ErrorCode } from '../copy';

/** 升级规划只需要章节的 id 与可选哈希。 */
export interface UpgradeableChapter {
  readonly id: string;
  readonly contentHash?: string;
}

/** 升级规划只需要题目的 id 与可选哈希。 */
export interface UpgradeableQuestion {
  readonly id: string;
  readonly contentHash?: string;
}

/** 结构兼容完整 `BookPack` 与最小输入（只有 packId / 版本 / 题目）。 */
export interface UpgradeableBookPack {
  readonly packId: string;
  readonly packVersion: number;
  readonly chapters?: readonly UpgradeableChapter[];
  readonly questions: readonly UpgradeableQuestion[];
}

/** 书包升级场景对应的统一文案错误码（查询 `getErrorCopy` 用）。 */
export type BookPackUpgradeErrorCode = 'pack_id_mismatch' | 'pack_version_downgrade';

/** 升级场景错误码 → `@glint/core/copy` 文案总表错误码（唯一稳定映射）。 */
export const BOOK_PACK_UPGRADE_ERROR_CODE_MAP = Object.freeze({
  pack_id_mismatch: 'import.pack_id_mismatch',
  pack_version_downgrade: 'import.pack_version_downgrade',
} as const satisfies Record<BookPackUpgradeErrorCode, ErrorCode>);

/** 升级前置校验失败（packId 不同 / 版本降级）。 */
export class BookPackUpgradeError extends Error {
  /** 向下兼容的短码：`'pack_id_mismatch' | 'pack_version_downgrade'`。 */
  readonly code: BookPackUpgradeErrorCode;
  /** 面向 UI 的文案总表错误码：可直接 `getErrorCopy(err.errorCode)`。 */
  readonly errorCode: Extract<
    ErrorCode,
    'import.pack_id_mismatch' | 'import.pack_version_downgrade'
  >;

  constructor(code: BookPackUpgradeErrorCode, message: string) {
    super(message);
    this.name = 'BookPackUpgradeError';
    this.code = code;
    this.errorCode = BOOK_PACK_UPGRADE_ERROR_CODE_MAP[code];
  }
}

export type QuestionUpgradeStatus = 'unchanged' | 'stale' | 'archived' | 'added';

export interface QuestionUpgradeEntry {
  readonly id: string;
  readonly status: QuestionUpgradeStatus;
  readonly keepAttempts: boolean;
  readonly stale: boolean;
  readonly archived: boolean;
  readonly added: boolean;
  readonly note: string;
}

export type ChapterUpgradeStatus = 'unchanged' | 'changed' | 'archived' | 'added';

export interface ChapterUpgradeEntry {
  readonly id: string;
  readonly status: ChapterUpgradeStatus;
  readonly moveHighlightsToChapterSummary: boolean;
  readonly archived: boolean;
  readonly added: boolean;
  readonly note: string;
}

export interface BookPackUpgradeSummary {
  readonly unchanged: number;
  readonly stale: number;
  readonly archived: number;
  readonly added: number;
  readonly changedChapters: number;
}

export interface BookPackUpgradePlan {
  readonly packId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly questions: readonly QuestionUpgradeEntry[];
  readonly chapters: readonly ChapterUpgradeEntry[];
  readonly summary: BookPackUpgradeSummary;
}

const QUESTION_NOTES: Record<QuestionUpgradeStatus, string> = {
  unchanged: '内容未变，保留全部历史作答与复习进度',
  stale: '此题已更新，建议重练',
  archived: '新版已移除此题，历史作答记录保留归档，不做硬删除',
  added: '新版新增题目，无历史作答记录',
};

const CHAPTER_NOTES: Record<ChapterUpgradeStatus, string> = {
  unchanged: '内容未变，划线与亲友批注原样保留',
  changed: '章节内容已更新，划线与亲友批注转入「本章批注汇总」，不硬挂到错位段落',
  archived: '新版已移除此章，历史划线与批注保留归档，不做硬删除',
  added: '新版新增章节，无历史划线与批注',
};

/** 两个哈希是否「确定相同」：必须都有值且相等。缺失一律视为变化。 */
function isSameHash(
  existingHash: string | undefined,
  incomingHash: string | undefined,
): boolean {
  return existingHash !== undefined && incomingHash !== undefined && existingHash === incomingHash;
}

function buildQuestionEntry(id: string, status: QuestionUpgradeStatus): QuestionUpgradeEntry {
  return {
    id,
    status,
    // 历史作答与复习进度永不硬删，四种状态都保留。
    keepAttempts: true,
    stale: status === 'stale',
    archived: status === 'archived',
    added: status === 'added',
    note: QUESTION_NOTES[status],
  };
}

function buildChapterEntry(id: string, status: ChapterUpgradeStatus): ChapterUpgradeEntry {
  return {
    id,
    status,
    moveHighlightsToChapterSummary: status === 'changed',
    archived: status === 'archived',
    added: status === 'added',
    note: CHAPTER_NOTES[status],
  };
}

/**
 * 规划一次书包升级。
 *
 * @throws {BookPackUpgradeError} `packId` 不一致，或 `incoming.packVersion` 低于现有版本。
 * 同版本允许（幂等重放）。
 */
export function planBookPackUpgrade(
  existing: UpgradeableBookPack,
  incoming: UpgradeableBookPack,
): BookPackUpgradePlan {
  if (existing.packId !== incoming.packId) {
    throw new BookPackUpgradeError(
      'pack_id_mismatch',
      `packId 不一致：现有书包为「${existing.packId}」，待导入书包为「${incoming.packId}」，不能升级`,
    );
  }

  if (incoming.packVersion < existing.packVersion) {
    throw new BookPackUpgradeError(
      'pack_version_downgrade',
      `拒绝版本降级：现有书包为第 ${existing.packVersion} 版，待导入书包为第 ${incoming.packVersion} 版`,
    );
  }

  const existingQuestions = new Map<string, UpgradeableQuestion>();
  for (const question of existing.questions) {
    existingQuestions.set(question.id, question);
  }

  const questions: QuestionUpgradeEntry[] = [];
  const handledQuestionIds = new Set<string>();
  for (const question of incoming.questions) {
    handledQuestionIds.add(question.id);
    const previous = existingQuestions.get(question.id);
    if (previous === undefined) {
      questions.push(buildQuestionEntry(question.id, 'added'));
    } else if (isSameHash(previous.contentHash, question.contentHash)) {
      questions.push(buildQuestionEntry(question.id, 'unchanged'));
    } else {
      questions.push(buildQuestionEntry(question.id, 'stale'));
    }
  }
  for (const question of existing.questions) {
    if (!handledQuestionIds.has(question.id)) {
      questions.push(buildQuestionEntry(question.id, 'archived'));
    }
  }

  const existingChapters = new Map<string, UpgradeableChapter>();
  for (const chapter of existing.chapters ?? []) {
    existingChapters.set(chapter.id, chapter);
  }

  const chapters: ChapterUpgradeEntry[] = [];
  const handledChapterIds = new Set<string>();
  for (const chapter of incoming.chapters ?? []) {
    handledChapterIds.add(chapter.id);
    const previous = existingChapters.get(chapter.id);
    if (previous === undefined) {
      chapters.push(buildChapterEntry(chapter.id, 'added'));
    } else if (isSameHash(previous.contentHash, chapter.contentHash)) {
      chapters.push(buildChapterEntry(chapter.id, 'unchanged'));
    } else {
      chapters.push(buildChapterEntry(chapter.id, 'changed'));
    }
  }
  for (const chapter of existing.chapters ?? []) {
    if (!handledChapterIds.has(chapter.id)) {
      chapters.push(buildChapterEntry(chapter.id, 'archived'));
    }
  }

  const summary: BookPackUpgradeSummary = {
    unchanged: questions.filter((entry) => entry.status === 'unchanged').length,
    stale: questions.filter((entry) => entry.status === 'stale').length,
    archived: questions.filter((entry) => entry.status === 'archived').length,
    added: questions.filter((entry) => entry.status === 'added').length,
    changedChapters: chapters.filter((entry) => entry.status === 'changed').length,
  };

  return {
    packId: incoming.packId,
    fromVersion: existing.packVersion,
    toVersion: incoming.packVersion,
    questions,
    chapters,
    summary,
  };
}
