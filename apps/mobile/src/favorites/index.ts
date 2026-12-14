/**
 * 收藏金句本模块统一出口（VAN-247）。
 *
 * 全部显式具名 re-export，不用 `export *`：宿主导入组件与 props 类型，
 * 测试与其它纯逻辑消费方导入视图模型。
 */
export { FavoriteQuotesOverlay } from './FavoriteQuotesOverlay';
export type { FavoriteQuotesOverlayProps } from './FavoriteQuotesOverlay';

export {
  buildFavoriteBookFilters,
  canOpenFavoriteSource,
  favoriteCountLabel,
  favoriteEmptyCopy,
  favoriteQuoteEyebrow,
  filterFavoriteQuotes,
  splitFavoriteNotes,
  truncateQuote,
} from './view-model';
export type { FavoriteBookFilter } from './view-model';
