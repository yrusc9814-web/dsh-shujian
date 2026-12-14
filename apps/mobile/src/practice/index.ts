/**
 * `src/practice` 统一出口（VAN-244 / VAN-245 / VAN-246）。
 *
 * UI（`app/index.tsx`）与宿主只从这里取训练场公共契约；
 * 持久化能力仍由 `src/db/practice-store` / `src/db/roleplay-store` 提供，两处不重复定义。
 */
export {
  DEFAULT_PRACTICE_LIMIT,
  TRUE_FALSE_OPTIONS,
  advanceCardProgress,
  advancePracticeSessionCursor,
  formatSubjectiveFeedback,
  gradeObjectiveAnswer,
  listPracticeCards,
  listPracticeScopeBooks,
  listReviewQueue,
  loadOrStartPracticeSession,
  loadPracticeSessionSnapshot,
  normalizeRubric,
  savePracticeDraft,
  setReviewControl,
  submitObjectiveAttempt,
  submitSubjectiveAttempt,
  summarizePracticeSession,
} from '../db/practice-store';
export type {
  AdvanceCardProgressInput,
  AdvanceCardProgressResult,
  AdvancePracticeCursorInput,
  ListReviewQueueOptions,
  LoadOrStartPracticeOptions,
  PracticeCardListOptions,
  PracticeScopeBook,
  SavePracticeDraftInput,
  SetReviewControlInput,
  SetReviewControlResult,
  SubmitObjectiveAttemptInput,
  SubmitSubjectiveAttemptInput,
} from '../db/practice-store';
export {
  completeRoleplaySession,
  listRoleplayScenarios,
  listRoleplaySummaries,
} from '../db/roleplay-store';
export type {
  CompleteRoleplaySessionInput,
  ListRoleplayScenariosOptions,
  ListRoleplaySummariesOptions,
} from '../db/roleplay-store';
export {
  PRACTICE_QUIZ_TYPES,
  ROLEPLAY_TOTAL_ROUNDS,
  parsePracticeAnswerKey,
  practiceAnswerKey,
  roleplayScenarioKey,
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
  PracticeReviewQueue,
  PracticeReviewQueueItem,
  PracticeReviewQueueSummary,
  PracticeReviewStatus,
  PracticeSession,
  PracticeSessionAnswer,
  PracticeSessionSnapshot,
  PracticeSessionSummary,
  PracticeSubmitResult,
  RoleplayFailureState,
  RoleplayScenarioItem,
  RoleplayScenarioSource,
  RoleplaySessionState,
  RoleplaySummaryItem,
  RoleplayTerminalReview,
  RoleplayTurnNumber,
} from './types';
