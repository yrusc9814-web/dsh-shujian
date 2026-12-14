/**
 * 今日页公开入口（VAN-247）。
 *
 * 只做显式具名 re-export（视图 / 控制器 / 视图模型），不使用 `export *`。
 */
export { TodayTab } from './TodayTab';
export type { TodayTabProps } from './TodayTab';

export { useToday } from './use-today';
export type { TodayController, UseTodayOptions } from './use-today';

export {
  buildActionRows,
  buildCumulativeLine,
  buildFavoriteToast,
  buildFigureItems,
  buildInspirationBody,
  buildInspirationTitle,
  buildNoteToast,
  buildPrimaryCta,
  buildSecondaryCta,
  buildTodaySubtitle,
  canRotateInspiration,
  formatTodayDate,
} from './view-model';
