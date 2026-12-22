/**
 * 今日页公开入口（VAN-247）。
 *
 * 只做显式具名 re-export（视图 / 控制器 / 视图模型），不使用 `export *`。
 */
export { TodayTab } from './TodayTab';
export type { TodayTabProps } from './TodayTab';

export { CheckinHistoryPanel } from './CheckinHistoryPanel';
export type { CheckinHistoryPanelProps } from './CheckinHistoryPanel';

export { useToday } from './use-today';
export type { TodayController, UseTodayOptions } from './use-today';

export {
  buildActionRows,
  buildCheckinHistoryRows,
  buildCheckinSubmitRequest,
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
  CHECKIN_HISTORY_DATE_FALLBACK,
  formatCheckinHistoryDate,
  formatTodayDate,
} from './view-model';
export type {
  CheckinHistoryRow,
  CheckinHistorySource,
  CheckinShareChoice,
  CheckinSubmitRequest,
} from './view-model';
