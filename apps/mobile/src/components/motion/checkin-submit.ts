/**
 * 新建抽屉「保存打卡」的纯提交控制器（T-M5-UX3 / VAN-316）。
 *
 * 把 UX-10 / UX-01 的行为从 React 组件里抽出来，单测可直接驱动：
 * - 空串（含纯空白）：只弹「先写一句再保存」，不调用写入、不清空、不关闭；
 * - 同步单飞锁：连点只触发一次写入，提交中 `onBusyChange(true)` 驱动
 *   按钮「正在保存…」并禁用；
 * - 等待回调返回 `true` 才调用 `onSuccess`（清空输入框 + 关闭抽屉）；
 * - 返回 `false` 或抛错：保留原文、不关闭，弹失败提示，且可再次提交重试。
 *
 * 纯 TS、零 React / 零原生依赖。
 */
import {
  buildCheckinSubmitRequest,
  CHECKIN_SAVE_FAILED_TOAST,
  type CheckinShareChoice,
} from '../../library/checkin-visibility';
import { createSingleFlight } from './single-flight';

/** 一次提交的结果：空串 / 成功 / 调用方返回 false / 抛错。 */
export type CheckinSubmitOutcome = 'empty' | 'success' | 'rejected' | 'error';

/** 胶囊提示载荷（只需文案与类型，避免依赖 RN 组件）。 */
export interface CheckinSubmitToast {
  readonly message: string;
  readonly kind: 'poke';
}

/** 提交控制器依赖（由抽屉组件通过 ref 提供最新值）。 */
export interface CheckinSubmitDeps {
  /** 当前输入框原文（未 trim）。 */
  readonly getDraft: () => string;
  /** 本机是否已加入书院（决定是否显示 / 生效可见性开关）。 */
  readonly getJoinedClub: () => boolean;
  /** 「仅自己可见」是否打开（默认关 = 分享给书友）。 */
  readonly getOnlyMe: () => boolean;
  /** 实际写入：返回 true 才算成功；返回 false 或抛错都视为失败。 */
  readonly submit: (note: string, shareChoice?: CheckinShareChoice) => Promise<boolean> | boolean;
  /** 弹胶囊提示（空串 / 失败）。 */
  readonly onToast: (toast: CheckinSubmitToast) => void;
  /** 提交中状态变化（驱动按钮文案与 disabled）。 */
  readonly onBusyChange: (busy: boolean) => void;
  /** 确认成功后：清空输入框、复位开关、关闭抽屉。 */
  readonly onSuccess: () => void;
}

/** 抽屉打卡提交控制器。 */
export interface CheckinSubmitController {
  readonly isBusy: () => boolean;
  /** 触发一次保存：空串返回 'empty'；连点被单飞锁丢弃返回 null。 */
  readonly submit: () => Promise<CheckinSubmitOutcome | null>;
}

/** 创建一把独立控制器（同步单飞锁 + 空串拦截 + 成功才回调）。 */
export function createCheckinSubmitController(
  deps: CheckinSubmitDeps,
): CheckinSubmitController {
  const flight = createSingleFlight();

  return {
    isBusy: () => flight.isBusy(),
    submit: () => {
      // 连点：同一 tick 内单飞锁已同步占锁，后续点击直接丢弃。
      if (flight.isBusy()) {
        return Promise.resolve(null);
      }
      const request = buildCheckinSubmitRequest({
        draft: deps.getDraft(),
        joinedClub: deps.getJoinedClub(),
        onlyMe: deps.getOnlyMe(),
      });
      if (request.kind === 'empty') {
        // UX-10：空串不调用写入、不清空、不关闭，只弹提示。
        deps.onToast(request.toast);
        return Promise.resolve('empty');
      }

      return flight.run(async (): Promise<Exclude<CheckinSubmitOutcome, 'empty'>> => {
        deps.onBusyChange(true);
        try {
          let ok = false;
          let threw = false;
          try {
            ok = (await deps.submit(request.note, request.shareChoice)) === true;
          } catch {
            threw = true;
          }
          if (ok) {
            deps.onSuccess();
            return 'success';
          }
          // 返回 false 或抛错：保留原文与开关，不关闭抽屉，提示后可重试。
          deps.onToast({ ...CHECKIN_SAVE_FAILED_TOAST });
          return threw ? 'error' : 'rejected';
        } finally {
          deps.onBusyChange(false);
        }
      });
    },
  };
}
