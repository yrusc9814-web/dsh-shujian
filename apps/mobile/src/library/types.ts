/**
 * 书房 / 导入流程的共享视图类型（VAN-240）。
 *
 * 单独成文件的原因：`components` 与 `library` 都需要引用这些类型，
 * 放在任一侧都会形成「组件 ←→ hook」的循环引用（哪怕只是 `import type`）。
 * 这里只有类型，零运行时依赖（`import type` 不算运行时依赖）。
 */
import type { CloudPackDiffStatus, CloudPackManifestEntry } from '../sync';

/** 导入任务阶段（含读档与结束态，便于界面展示）。 */
export type ImportJobStage =
  | 'reading'
  | 'parse'
  | 'align'
  | 'write'
  | 'done'
  | 'cancelled'
  | 'failed';

/** 导入任务快照（渲染用的不可变对象）。 */
export interface ImportJob {
  readonly id: number;
  readonly kind: 'epub' | 'txt' | 'pack' | 'article';
  /** 展示用文件名（粘贴长文用标题）。 */
  readonly fileName: string;
  readonly stage: ImportJobStage;
  readonly ratio: number;
  readonly label: string;
}

/** 待导入的本地文件字节。 */
export interface ImportFilePayload {
  readonly fileName: string;
  readonly bytes: Uint8Array;
  /** 由 `expo-file-system` 预检得到的体积（可选，仅用于进度展示）。 */
  readonly size?: number;
}

/** 书房页「书院云端书包」区块的状态。 */
export type CloudPacksStatus = 'unbound' | 'loading' | 'ready' | 'error';

/**
 * 云端书包单条目视图（渲染层直接消费，无需再算 diff）。
 *
 * `status` / `localBookId` / `localPackVersion` / `versionTransitionLabel`
 * 全部来自 `diffCloudPacksWithLibrary` 的三态判定，这里只补两段可读文案，
 * 绝不臆造「已装」以外的状态。
 */
export interface CloudPackViewItem {
  readonly entry: CloudPackManifestEntry;
  readonly status: CloudPackDiffStatus;
  readonly localBookId: string | null;
  readonly localPackVersion: number | null;
  readonly versionTransitionLabel: string | null;
  /** 一行摘要，例如 `v2 · 3 章 · 12 题 · 2 MB`。 */
  readonly metaLabel: string;
  /** 操作按钮文案：`下载` / `升级 v2` / `已装 v2`。 */
  readonly actionLabel: string;
}
