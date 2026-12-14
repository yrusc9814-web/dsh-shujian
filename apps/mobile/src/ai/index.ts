/**
 * AI 模块统一出口（VAN-243）。
 *
 * 分三层，宿主只从这里取能力：
 * - `ai-config-store`：非敏感元数据（SQLite `app_meta`）+ 密钥（安全存储）两段式读写；
 * - `expo-secret-store`：`expo-secure-store` 适配（唯一接触原生模块的文件）；
 * - `passage-companion`：段落伴读调用、上下文裁剪与「收藏为本章想法」正文格式化；
 * - `subjective-grading`：主观题 AI 简评调用与 rubric 兜底（VAN-245）；
 * - `roleplay-runner`：3 轮线性情境对练回合调用（进行中 / 终局复盘，VAN-246）。
 *
 * 平台红线：除 `expo-secret-store` 外，本目录其余文件保持平台无关，
 * 可在 Node Vitest 下用真实 `node:sqlite` + 注入式 fetch 完整覆盖。
 */
export {
  AI_API_KEY_SECRET,
  AI_META_KEYS,
  DEFAULT_AI_PROVIDER,
  readAiSettings,
  readPublicAiSettings,
  resolveEffectiveBaseUrl,
  resolveEffectiveModel,
  saveAiSettings,
} from './ai-config-store';
export type {
  AiSettings,
  AiSettingsPatch,
  PublicAiSettings,
  SecretKeyValueStore,
} from './ai-config-store';

export { assertSecureStoreKey } from './ai-config-store';

export { expoSecureSecretStore, isSecureStoreAvailable } from './expo-secret-store';

export {
  askReaderPassageCompanion,
  buildSurroundingContext,
  DEFAULT_SURROUNDING_CONTEXT_CHARS,
  formatCompanionNoteBody,
} from './passage-companion';
export type {
  AiCompanionFailure,
  AiCompanionOutcome,
  AiCompanionSuccess,
  AskReaderPassageCompanionOptions,
} from './passage-companion';

export {
  gradeReaderSubjectiveAnswer,
} from './subjective-grading';
export type {
  GradeReaderSubjectiveAnswerOptions,
  GradeSubjectiveFailure,
  GradeSubjectiveOutcome,
  GradeSubjectiveSuccess,
} from './subjective-grading';

export { runReaderRoleplayTurn } from './roleplay-runner';
export type {
  RoleplayFinalSuccess,
  RoleplayOngoingSuccess,
  RoleplayTurnFailure,
  RoleplayTurnOutcome,
  RoleplayTurnSuccess,
  RunReaderRoleplayTurnOptions,
} from './roleplay-runner';
