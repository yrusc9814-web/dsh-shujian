/**
 * 金句本返回来源（高频-12：从书院进金句本，返回应回书院）。
 *
 * 纯状态 reducer，无 React 依赖；宿主在打开金句本时记录来源，
 * 关闭时用 `closeFavoritesState` 算出「金句本已关 + 要切回的页签」。
 */

/** 底栏页签（与宿主 `BaizeTabSlotKey` 同构，避免反向依赖组件类型）。 */
export type FavoritesReturnTab = 'today' | 'library' | 'practice' | 'club';

/** 打开金句本时的来源页签。 */
export type FavoritesOrigin = FavoritesReturnTab;

/** 打开金句本：返回新的来源记录。 */
export function openFavoritesState(origin: FavoritesOrigin): { readonly origin: FavoritesOrigin } {
  return { origin };
}

/** 关闭金句本后应切回的页签。 */
export function resolveFavoritesReturnTab(origin: FavoritesOrigin | null): FavoritesReturnTab {
  return origin ?? 'today';
}

/** 关闭金句本：给出关闭后的页签（来源未知时回今日）。 */
export function closeFavoritesState(origin: FavoritesOrigin | null): {
  readonly favoritesOpen: false;
  readonly activeTab: FavoritesReturnTab;
} {
  return { favoritesOpen: false, activeTab: resolveFavoritesReturnTab(origin) };
}
