/**
 * 可选轻量 AI HTTP 客户端 barrel（VAN-232 / T-008）。
 *
 * 纯 re-export 出口：无任何可执行语句（已被 vitest coverage exclude）。
 * 测试与 apps 一律从本出口导入，保证对外 API 完整且单一。
 */
export {
  AI_ERROR_CODES,
  AI_PROVIDERS,
  AiClientError,
  DEFAULT_AI_BASE_URLS,
  DEFAULT_AI_MODELS,
  DEFAULT_AI_TIMEOUT_MS,
  MAX_AI_TIMEOUT_MS,
  MAX_ROLEPLAY_ROUNDS,
  passageCompanionInputSchema,
  passageCompanionResultSchema,
  resolveAiConfig,
  roleplayTurnInputSchema,
  roleplayTurnResultSchema,
  subjectiveGradeInputSchema,
  subjectiveGradeResultSchema,
} from './types';
export type {
  AiAbortSignal,
  AiClientConfig,
  AiClientErrorOptions,
  AiClientPublicConfig,
  AiErrorCode,
  AiFetchLike,
  AiFetchRequestInit,
  AiFetchResponse,
  AiProvider,
  PassageCompanionInput,
  PassageCompanionResult,
  ResolvedAiConfig,
  RoleplayFinalReview,
  RoleplayMessage,
  RoleplayOngoingTurn,
  RoleplayRound,
  RoleplayTurnInput,
  RoleplayTurnResult,
  SubjectiveGradeInput,
  SubjectiveGradeResult,
} from './types';
export { buildAiRequest, extractAiResponseText, performAiRequest, resolveHostAiFetch } from './adapters';
export type { AiHttpRequest, AiPromptPair } from './adapters';
export { createAiClient, extractAiJsonPayload, formatSafeAiErrorLog } from './client';
export type { AiClient } from './client';
