/**
 * Tier 1 动效组件统一出口（T-236 / VAN-236）。
 *
 * 五个组件全部是「纯 Reanimated + RN 视图 + @gorhom/bottom-sheet」：
 * 零 Skia、零模糊、零渐变；系统「移除动画」或展台开关生效时，
 * 统一走 `useEffectiveReducedMotion()` 的 150ms 平稳降级。
 *
 * 只做显式具名 re-export，避免 `export *` 泄漏内部实现。
 */
export {
  REDUCED_MOTION_DURATION_MS,
  ReducedMotionOverrideProvider,
  useEffectiveReducedMotion,
} from './ReducedMotionContext';
export type { ReducedMotionOverrideProviderProps } from './ReducedMotionContext';

export { CalendarWeekMonthMorph } from './CalendarWeekMonthMorph';
export type {
  CalendarMorphMode,
  CalendarWeekMonthMorphProps,
} from './CalendarWeekMonthMorph';

export { GridToListLayoutMorph } from './GridToListLayoutMorph';
export type {
  GridToListLayoutMorphProps,
  ShelfMorphBook,
  ShelfMorphMode,
} from './GridToListLayoutMorph';

export { SharedElementCardExpand } from './SharedElementCardExpand';
export type { SharedElementCardExpandProps } from './SharedElementCardExpand';

export { DynamicPillToast, showPillToast } from './DynamicPillToast';
export type {
  DynamicPillToastProps,
  PillToastKind,
  PillToastPayload,
} from './DynamicPillToast';

export { preloadSkiaSerifTypeface, useCachedSkiaSerifFont } from './skiaSerifFont';

export { MultiDetentSpringSheet } from './MultiDetentSpringSheet';
export type {
  MultiDetentSpringSheetHandle,
  MultiDetentSpringSheetProps,
  SheetBindingCandidate,
  SheetComposeMode,
  SheetImportJob,
  SheetImportKind,
} from './MultiDetentSpringSheet';

export { ArcCardDeckFanPicker, DEFAULT_KNOWLEDGE_DECK } from './ArcCardDeckFanPicker';
export type {
  ArcCardDeckFanPickerHandle,
  ArcCardDeckFanPickerProps,
  KnowledgeCardTemplate,
  KnowledgeDeckCard,
} from './ArcCardDeckFanPicker';

export { DEFAULT_VINYL_SHELF_BOOKS, Vinyl3dPerspectiveShelf } from './Vinyl3dPerspectiveShelf';
export type {
  Vinyl3dPerspectiveShelfProps,
  VinylShelfBook,
} from './Vinyl3dPerspectiveShelf';

export {
  AnimatedLeaderboardScoreText,
  MotionBlurRollingCounter,
} from './MotionBlurRollingCounter';
export type {
  AnimatedLeaderboardScoreTextProps,
  MotionBlurRollingCounterProps,
} from './MotionBlurRollingCounter';

export { HeartParticleSprayBurst } from './HeartParticleSprayBurst';
export type { HeartParticleSprayBurstProps } from './HeartParticleSprayBurst';

export { ObsidianMilestoneBadge3D } from './ObsidianMilestoneBadge3D';
export type { ObsidianMilestoneBadge3DProps } from './ObsidianMilestoneBadge3D';

export {
  InkDropThemeFlip,
  READER_FONT_SIZE_DEFAULT,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
} from './InkDropThemeFlip';
export type { InkDropThemeFlipProps } from './InkDropThemeFlip';
