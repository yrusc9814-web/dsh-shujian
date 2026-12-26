/**
 * 阅读器模块统一出口（VAN-241）。
 *
 * 宿主只从这里取 `BookReaderOverlay` / `useReader` 与落点纯函数；
 * 内部实现（持久化、交叉淡化细节）不经 barrel 泄漏。
 */
export { BookReaderOverlay } from './BookReaderOverlay';
export type { BookReaderOverlayHandle, BookReaderOverlayProps } from './BookReaderOverlay';
export { ReaderBodyText, type ReaderBodyTextProps } from './ReaderBodyText';
export { AiCompanionSheet, COMPANION_QUICK_QUESTIONS } from './AiCompanionSheet';
export type { AiCompanionSheetProps } from './AiCompanionSheet';
export { useReader } from './use-reader';
export type { ReaderController, UseReaderOptions } from './use-reader';
export {
  clampChapterIndex,
  clampParagraphIndex,
  clampReaderFontSize,
  READER_FONT_DEFAULT,
  READER_FONT_MAX,
  READER_FONT_MIN,
  resolvePersistParagraphIndex,
  resolveReaderEntry,
  resolveReaderMode,
  resolveReaderProgressAnchors,
  stepReaderFontSize,
} from './reader-state';
export type {
  ReaderChapterLike,
  ReaderEntryTarget,
  ReaderOpenRequest,
  ReaderProgressAnchorInput,
  ReaderProgressAnchorPosition,
  ReaderProgressAnchors,
} from './reader-state';
