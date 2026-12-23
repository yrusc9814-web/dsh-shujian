/**
 * UI 组件统一出口（VAN-235）。
 *
 * 原语在 ./primitives 下，书封与底栏在本目录；业务代码只从这个入口取组件，
 * 不直连内部文件，避免路径散落。全部显式具名 re-export，不用 `export *`。
 */
export {
  BaizeGround,
  FullBaizeScreen,
  SheetLedScreen,
  SplitScreen,
  TableScreen,
  FolioSheet,
  FreeCard,
  WashWell,
  DateTile,
  GlyphTile,
  Hairline,
  SectionHead,
  FeltTitleBlock,
  FeltBar,
  SheetBar,
  FigureTrio,
  FactTrio,
  ProgressLine,
  KeyCapsule,
  QuietCapsule,
  TextLink,
  RoundKey,
  Chip,
  CheckRing,
  Portrait,
  StateRow,
  ItemRow,
} from './primitives';
export type {
  BaizeGroundProps,
  FullBaizeScreenProps,
  SheetLedScreenProps,
  SplitScreenProps,
  TableScreenProps,
  FolioSheetProps,
  FreeCardProps,
  WashWellProps,
  DateTileProps,
  GlyphTileProps,
  HairlineProps,
  SectionHeadProps,
  FeltTitleBlockProps,
  FeltBarProps,
  SheetBarProps,
  FigureTrioItem,
  FigureTrioProps,
  FactTrioItem,
  FactTrioProps,
  ProgressLineProps,
  KeyCapsuleProps,
  QuietCapsuleProps,
  TextLinkProps,
  RoundKeyProps,
  ChipProps,
  CheckRingProps,
  PortraitProps,
  StateRowProps,
} from './primitives';

export { CheckinVisibilityToggle, useCheckinOnlyMe } from './CheckinVisibilityToggle';
export type {
  CheckinOnlyMeState,
  CheckinVisibilityToggleProps,
} from './CheckinVisibilityToggle';

export { PosterCover, InsetCover } from './PosterCover';
export type { PosterCoverProps, InsetCoverProps } from './PosterCover';

export { BookDetailContent } from './BookDetailContent';
export type {
  BookDetailContentProps,
  BookDetailItem,
  BookDetailChapter,
  BookDetailPack,
} from './BookDetailContent';

export { ShelfItem } from './ShelfItem';
export type { ShelfItemProps } from './ShelfItem';

export { BaizeTabBar } from './BaizeTabBar';
export type { BaizeTabBarProps, BaizeTabKey, BaizeTabSlotKey } from './BaizeTabBar';

export {
  REDUCED_MOTION_DURATION_MS,
  ReducedMotionOverrideProvider,
  useEffectiveReducedMotion,
  CalendarWeekMonthMorph,
  GridToListLayoutMorph,
  SharedElementCardExpand,
  DynamicPillToast,
  showPillToast,
  MultiDetentSpringSheet,
  ArcCardDeckFanPicker,
  DEFAULT_KNOWLEDGE_DECK,
  DEFAULT_VINYL_SHELF_BOOKS,
  Vinyl3dPerspectiveShelf,
  AnimatedLeaderboardScoreText,
  MotionBlurRollingCounter,
  HeartParticleSprayBurst,
  ObsidianMilestoneBadge3D,
  InkDropThemeFlip,
  READER_FONT_SIZE_DEFAULT,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
  preloadSkiaSerifTypeface,
} from './motion';
export type {
  ReducedMotionOverrideProviderProps,
  CalendarMorphMode,
  CalendarWeekMonthMorphProps,
  GridToListLayoutMorphProps,
  ShelfMorphBook,
  ShelfMorphMode,
  SharedElementCardExpandProps,
  DynamicPillToastProps,
  PillToastKind,
  PillToastPayload,
  MultiDetentSpringSheetHandle,
  MultiDetentSpringSheetProps,
  SheetBindingCandidate,
  SheetComposeMode,
  SheetImportJob,
  SheetImportKind,
  ArcCardDeckFanPickerHandle,
  ArcCardDeckFanPickerProps,
  KnowledgeCardTemplate,
  KnowledgeDeckCard,
  Vinyl3dPerspectiveShelfProps,
  VinylShelfBook,
  AnimatedLeaderboardScoreTextProps,
  MotionBlurRollingCounterProps,
  HeartParticleSprayBurstProps,
  ObsidianMilestoneBadge3DProps,
  InkDropThemeFlipProps,
} from './motion';

export { ImportProgressCard } from './ImportProgressCard';
export type { ImportProgressCardProps } from './ImportProgressCard';
