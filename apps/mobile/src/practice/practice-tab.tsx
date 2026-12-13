/**
 * 训练页接线层（VAN-244）。
 *
 * `app/index.tsx` 只负责：
 * - 用 `usePractice` 建一个训练场控制器，并把宿主能力（原书依据跳转、
 *   作答后刷新书架）注入进来；
 * - 把单书详情页「直接刷题」的请求（bookId + 递增 token）透传给 `PracticeScreen`。
 *
 * 所有渲染细节（卡组 / 题卡 / 小结 / 空状态）都在 `src/practice/PracticeScreen`，
 * 便于保持本文件的可读性与既有 5-Tab 结构。
 */
import { useCallback } from 'react';

import { usePractice, type PracticeController } from './use-practice';
import {
  PracticeScreen,
  type PracticeEvidenceTargetLike,
  type PracticeLaunchRequest,
} from './PracticeScreen';

export type { PracticeEvidenceTargetLike, PracticeLaunchRequest } from './PracticeScreen';

/** 训练页宿主 props。 */
export interface PracticeTabProps {
  readonly onBack: () => void;
  /** 切到书房页（空状态里的「回到书房」入口）。 */
  readonly onOpenLibrary: () => void;
  /** 打开只读查阅层（`evidence_preview`），返回后仍停在原题。 */
  readonly onOpenEvidence: (target: PracticeEvidenceTargetLike) => void;
  /** 作答 / 卡进度落库后刷新书架与单书详情（`masteredQuestionCount` 实时同步）。 */
  readonly onDataChanged: () => void;
  /** 单书详情页「直接刷题」进站请求。 */
  readonly launchRequest: PracticeLaunchRequest | null;
}

/** 训练页接线层：控制器 + 主视图。 */
export function PracticeTab({
  onBack,
  onOpenLibrary,
  onOpenEvidence,
  onDataChanged,
  launchRequest,
}: PracticeTabProps): React.JSX.Element {
  const handleAttemptSaved = useCallback(() => {
    onDataChanged();
  }, [onDataChanged]);

  const controller: PracticeController = usePractice({
    onAttemptSaved: handleAttemptSaved,
    initialScopeBookId: launchRequest?.bookId ?? null,
  });

  return (
    <PracticeScreen
      controller={controller}
      onBack={onBack}
      onOpenLibrary={onOpenLibrary}
      onOpenEvidence={onOpenEvidence}
      request={launchRequest}
    />
  );
}
