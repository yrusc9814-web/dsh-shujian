/**
 * `src/practice` 统一出口（VAN-244）。
 *
 * UI（`app/index.tsx`）与宿主只从这里取训练场公共契约；
 * 持久化能力仍由 `src/db/practice-store` 提供，两处不重复定义。
 */
export {
  DEFAULT_PRACTICE_LIMIT,
  TRUE_FALSE_OPTIONS,
  advanceCardProgress,
  advancePracticeSessionCursor,
  gradeObjectiveAnswer,
  listPracticeCards,
  listPracticeScopeBooks,
  loadOrStartPracticeSession,
  loadPracticeSessionSnapshot,
  submitObjectiveAttempt,
  summarizePracticeSession,
} from '../db/practice-store';
export type {
  AdvanceCardProgressInput,
  AdvanceCardProgressResult,
  AdvancePracticeCursorInput,
  LoadOrStartPracticeOptions,
  PracticeCardListOptions,
  PracticeScopeBook,
  SubmitObjectiveAttemptInput,
} from '../db/practice-store';
export {
  PRACTICE_QUIZ_TYPES,
  parsePracticeAnswerKey,
  practiceAnswerKey,
} from './types';
export type {
  PracticeCardItem,
  PracticeEvidenceAnchor,
  PracticeMode,
  PracticeQuestionAnswerPair,
  PracticeQuestionItem,
  PracticeQuestionKey,
  PracticeQuestionSource,
  PracticeQuestionType,
  PracticeSession,
  PracticeSessionAnswer,
  PracticeSessionSnapshot,
  PracticeSessionSummary,
  PracticeSubmitResult,
} from './types';
