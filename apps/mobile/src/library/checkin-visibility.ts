/**
 * 读书打卡的共享语义（T-M5-UX3 / VAN-316）。
 *
 * 首页今日页打卡与底栏「+」新建抽屉共用同一套规则，禁止两处各写一套：
 * - 空串（含纯空白）不写库，统一提示「先写一句再保存」；
 * - 可见性开关「仅自己可见」默认关（= 分享给书院书友），未加入书院不显示，
 *   退出书院后复位为默认关；
 * - 已加入书院：`{ sharedToClub: !onlyMe }`；未加入书院：`undefined`
 *   （由 `saveCheckin` 按未入书院默认 `false` 处理）。
 *
 * 纯函数模块：零 React / 零原生依赖，可被单测直接执行。
 */

/** 打卡可见性开关主文案。 */
export const CHECKIN_ONLY_ME_LABEL = '仅自己可见';

/** 打开「仅自己可见」时的辅助说明。 */
export const CHECKIN_ONLY_ME_ON_HINT = '这条打卡只有自己看得到';

/** 关闭「仅自己可见」（默认）时的辅助说明。 */
export const CHECKIN_ONLY_ME_OFF_HINT = '关闭时打卡会分享给书院书友';

/** 空串（含纯空白）点保存的统一胶囊提示。 */
export const CHECKIN_EMPTY_TOAST = { message: '先写一句再保存', kind: 'poke' } as const;

/** 打卡写入失败（返回 false / 抛错）的统一胶囊提示。 */
export const CHECKIN_SAVE_FAILED_TOAST = {
  message: '这次打卡没写进去，再点一次就好',
  kind: 'poke',
} as const;

/** 打卡分享选择：与 `saveCheckin` 的选项对象结构一致。 */
export interface CheckinShareChoice {
  readonly sharedToClub: boolean;
}

/** 打卡提交判定结果。 */
export type CheckinSubmitRequest =
  | {
      readonly kind: 'empty';
      readonly toast: { readonly message: string; readonly kind: 'poke' };
    }
  | {
      readonly kind: 'save';
      readonly note: string;
      readonly shareChoice: CheckinShareChoice | undefined;
    };

/** 已加入书院才显示可见性开关；未加入书院完全不显示。 */
export function shouldShowCheckinShareToggle(joinedClub: boolean): boolean {
  return joinedClub;
}

/** 有效开关值：未加入书院时一律按默认关处理（退出书院复位为默认关）。 */
export function resolveCheckinOnlyMe(input: {
  readonly onlyMe: boolean;
  readonly joinedClub: boolean;
}): boolean {
  return input.joinedClub ? input.onlyMe : false;
}

/** 切换「仅自己可见」：未加入书院时不允许打开，保持默认关。 */
export function toggleCheckinOnlyMe(input: {
  readonly onlyMe: boolean;
  readonly joinedClub: boolean;
}): boolean {
  return input.joinedClub ? !input.onlyMe : false;
}

/** 开关辅助说明：与首页文案完全一致。 */
export function resolveCheckinOnlyMeHint(onlyMe: boolean): string {
  return onlyMe ? CHECKIN_ONLY_ME_ON_HINT : CHECKIN_ONLY_ME_OFF_HINT;
}

/** 与首页口径一致的分享选择：入书院显式传值，未入书院交给数据层默认仅自己可见。 */
export function buildCheckinShareChoice(
  joinedClub: boolean,
  onlyMe: boolean,
): CheckinShareChoice | undefined {
  return joinedClub ? { sharedToClub: !onlyMe } : undefined;
}

/**
 * 打卡提交纯判定（F6 空打卡提示 + E 组可见性，首页与抽屉共用）：
 * - 去空白后为空：不发请求，返回「先写一句再保存」提示；
 * - 已加入书院：默认共享给书友，`onlyMe` 打开时显式 `{ sharedToClub: false }`；
 * - 未加入书院：不传分享选择，由数据层默认保存为 `false`。
 */
export function buildCheckinSubmitRequest(input: {
  readonly draft: string;
  readonly joinedClub: boolean;
  readonly onlyMe: boolean;
}): CheckinSubmitRequest {
  const note = typeof input.draft === 'string' ? input.draft.trim() : '';
  if (note.length === 0) {
    return { kind: 'empty', toast: { ...CHECKIN_EMPTY_TOAST } };
  }
  return {
    kind: 'save',
    note,
    shareChoice: buildCheckinShareChoice(input.joinedClub, input.onlyMe),
  };
}
