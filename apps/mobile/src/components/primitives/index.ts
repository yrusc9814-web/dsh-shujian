/**
 * Baize Folio UI 原语统一出口。
 *
 * 只做显式具名 re-export，避免 `export *` 泄漏内部实现；
 * 同名 symbol 只从一处导出（StateRow / ItemRow 仅来自 Rows.tsx）。
 */
export { BaizeGround } from './BaizeGround';
export type { BaizeGroundProps } from './BaizeGround';

export {
  FullBaizeScreen,
  SheetLedScreen,
  SplitScreen,
  TableScreen,
} from './ScreenPostures';
export type {
  FullBaizeScreenProps,
  SheetLedScreenProps,
  SplitScreenProps,
  TableScreenProps,
} from './ScreenPostures';

export {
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
} from './Surfaces';
export type {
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
} from './Surfaces';

export { FigureTrio, FactTrio, ProgressLine } from './DataBlocks';
export type {
  FigureTrioItem,
  FigureTrioProps,
  FactTrioItem,
  FactTrioProps,
  ProgressLineProps,
} from './DataBlocks';

export {
  KeyCapsule,
  QuietCapsule,
  TextLink,
  RoundKey,
  Chip,
  CheckRing,
  Portrait,
} from './Controls';
export type {
  KeyCapsuleProps,
  QuietCapsuleProps,
  TextLinkProps,
  RoundKeyProps,
  ChipProps,
  CheckRingProps,
  PortraitProps,
} from './Controls';

export { StateRow, ItemRow } from './Rows';
export type { StateRowProps } from './Rows';
