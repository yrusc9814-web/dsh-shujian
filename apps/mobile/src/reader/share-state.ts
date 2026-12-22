/**
 * 阅读器共享状态的纯函数与文案（T-M5-UX1 / 高频-1、小问题-4）。
 *
 * 「能不能共享」「界面上写什么」只在这里定义一次，段落面板、阅读页气泡、
 * 本章批注卡与金句本全部复用，避免再出现「面板写已共享、云端全是 false」的分叉。
 *
 * 全文件零 React / 零 SQLite / 零原生 import，可在纯 node 测试里直接导入。
 */

/** 共享不可用的原因。 */
export type ShareUnavailableReason = 'no_club' | 'local_book';

/** 共享可用性判定结果。 */
export interface ShareAvailability {
  readonly canShare: boolean;
  /** 可共享时为 null。 */
  readonly reason: ShareUnavailableReason | null;
}

/** 共享文案常量：统一说「共享给书友」，不再出现「亲友圈」。 */
export const SHARE_COPY = {
  /** 共享开关（未共享时）。 */
  toggleOff: '共享给书友',
  /** 共享开关（已共享时）。 */
  toggleOn: '已共享给书友',
  /** 开启共享后的轻提示。 */
  toastOn: '已共享给书友',
  /** 取消共享后的轻提示。 */
  toastOff: '已取消共享，只有自己可见',
  /** 本章批注卡 / 阅读页气泡的已共享标记。 */
  tagOn: '已共享给书友',
  /** 金句本卡片：未共享。 */
  favoritePrivate: '仅自己可见',
  /** 没加入书院时开关旁的说明。 */
  disabledNoClub: '加入书院后才能共享',
  /** 纯本地导入书开关旁的说明。 */
  disabledLocalBook: '这本书只在本机，不能共享给书友',
} as const;

/** 共享不可用时的说明文字；可用时返回 null。 */
export function shareDisabledHint(reason: ShareUnavailableReason | null): string | null {
  if (reason === 'no_club') {
    return SHARE_COPY.disabledNoClub;
  }
  if (reason === 'local_book') {
    return SHARE_COPY.disabledLocalBook;
  }
  return null;
}

/**
 * 这本书现在能不能共享给书友。
 *
 * - 纯本地导入书（`packId` 为 null / 空白）永远不能共享：它没有书包，无法上行到书院；
 * - 没有书院会话（未加入书院 / 登录失效）时不能共享；
 * - 其余情况（已加入书院 + 云书包）可以共享。
 */
export function resolveShareAvailability(input: {
  readonly hasClubSession: boolean;
  readonly packId: string | null | undefined;
}): ShareAvailability {
  // 没加入书院时优先说「加入书院后才能共享」——这是用户最需要先做的动作；
  // 已加入书院后才区分「这本书只在本机」。
  if (!input.hasClubSession) {
    return { canShare: false, reason: 'no_club' };
  }
  const packId = input.packId?.trim() ?? '';
  if (packId.length === 0) {
    return { canShare: false, reason: 'local_book' };
  }
  return { canShare: true, reason: null };
}

/** `resolveShareAvailability(...).canShare` 的简写。 */
export function canShareHighlight(input: {
  readonly hasClubSession?: boolean;
  readonly packId: string | null | undefined;
}): boolean {
  return resolveShareAvailability({
    hasClubSession: input.hasClubSession ?? false,
    packId: input.packId,
  }).canShare;
}

/** 金句本卡片上的共享状态文字。 */
export function favoriteShareLabel(shared: boolean): string {
  return shared ? SHARE_COPY.toggleOn : SHARE_COPY.favoritePrivate;
}
