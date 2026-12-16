/**
 * 书院同步模块统一出口（T-M4-B3 / VAN-251 / VAN-252 / T-M4-B4）。
 */
export * from './club-config-store';
export * from './club-cache';
export * from './http-client';
export * from './pull-projector';
export * from './sync-engine';

// T-M4-B4：书院鉴权 / 成员会话 / 院长管理 / R2 云书包。
export * from './club-api-client';
export * from './club-session-service';
// 云书包类型统一从 club-api-client 导出（cloud-packs-service 只是 re-export，
// 这里显式具名导出以避免 `export *` 同名歧义）。
export type {
  CloudPackManifest,
  CloudPackManifestEntry,
} from './club-api-client';
export {
  diffCloudPacksWithLibrary,
  formatByteSize,
  formatCloudPackMeta,
  describeCloudPackApplyToast,
  fetchCloudPackManifest,
  downloadAndApplyCloudPack,
  type CloudPackLocalBook,
  type CloudPackDiffStatus,
  type CloudPackDiffItem,
  type CloudPackManifestSuccess,
  type CloudPackApplySuccess,
  type CloudPackApplyOutcome,
} from './cloud-packs-service';
