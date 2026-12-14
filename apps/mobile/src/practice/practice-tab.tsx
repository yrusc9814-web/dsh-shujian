/**
 * 训练页接线层（VAN-244 / VAN-245 / VAN-246）。
 *
 * `app/index.tsx` 只负责：
 * - 用 `usePractice` 建一个训练场控制器，并把宿主能力（原书依据跳转、
 *   作答后刷新书架）注入进来；
 * - 把单书详情页「直接刷题」的请求（bookId + 递增 token）透传给 `PracticeScreen`。
 *
 * 所有渲染细节（卡组 / 题卡 / 主观简答双轨 / 复习队列 / 情境对练 / 小结 /
 * 空状态）都在 `src/practice/PracticeScreen`，新数据一律从 controller 取，
 * 宿主无需新增 props。VAN-246 的 `onOpenSettings` 是可选宿主能力：未传时
 * 对练「去设置」入口只弹温和胶囊提示，绝不导航。
 */
import { forwardRef, useCallback, useImperativeHandle } from 'react';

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
  /** 打开设置页（VAN-246 对练 key_missing 引导条）；未传时点按只弹胶囊提示。 */
  readonly onOpenSettings?: () => void;
}

/** 训练页命令式句柄（`forwardRef` 暴露给宿主）。 */
export interface PracticeTabHandle {
  /** 设置页返回后调用：重读 AI Key 并刷新训练场 key 状态。 */
  readonly refreshAiKeyState: () => Promise<boolean | null>;
  /**
   * 书库内容变更（导入 / 升级 / 绑定题包 / 粘贴长文）后调用：
   * 并发刷新卡组、错题复习队列与对练情境，让训练页立即看到新内容。
   */
  readonly refreshCatalog: () => Promise<void>;
}

/** 训练页接线层：控制器 + 主视图。 */
export const PracticeTab = forwardRef<PracticeTabHandle, PracticeTabProps>(
  function PracticeTab({
    onBack,
    onOpenLibrary,
    onOpenEvidence,
    onDataChanged,
    launchRequest,
    onOpenSettings,
  }, ref): React.JSX.Element {
    const handleAttemptSaved = useCallback(() => {
      onDataChanged();
    }, [onDataChanged]);

    const controller: PracticeController = usePractice({
      onAttemptSaved: handleAttemptSaved,
      initialScopeBookId: launchRequest?.bookId ?? null,
    });

    const refreshCatalog = useCallback(async (): Promise<void> => {
      await Promise.all([
        controller.refreshCards(),
        controller.refreshReviewQueue(),
        controller.refreshRoleplay(),
        // M3.5-C / R-M06：题包升级可能删题 / 改题，顺手校验当前会话避免卡在死题上。
        controller.revalidateActiveSession(),
      ]);
    }, [
      controller.refreshCards,
      controller.refreshReviewQueue,
      controller.revalidateActiveSession,
      controller.refreshRoleplay,
    ]);

    useImperativeHandle(
      ref,
      () => ({
        refreshAiKeyState: controller.refreshAiKeyState,
        refreshCatalog,
      }),
      [controller.refreshAiKeyState, refreshCatalog],
    );

    return (
      <PracticeScreen
        controller={controller}
        onBack={onBack}
        onOpenLibrary={onOpenLibrary}
        onOpenEvidence={onOpenEvidence}
        request={launchRequest}
        onOpenSettings={onOpenSettings}
      />
    );
  },
);

PracticeTab.displayName = 'PracticeTab';
