/**
 * 段落面板「想法输入框」草稿同步纯函数（M3.5-C / R-M03）。
 *
 * 背景：刚进章节时，本章划线仍在首屏异步读取中，段落面板可能先以空想法打开；
 * 几毫秒后 `userNote` 才读到旧想法。这里用极小的状态机保证：
 * - 用户没亲手改过输入框时，异步到货的旧想法自动补填（绝不按空串误清空）；
 * - 用户一旦改过，任何异步回填都绝不覆盖他的输入；
 * - 换章 / 换段时重置编辑标记并用新目标的想法重新初始化。
 *
 * 独立成纯模块，方便 Node 单测直接覆盖（`reader-panels.tsx` 依赖原生 UI，不能进 Node 测试）。
 */

/** 段落面板想法输入框的同步状态。 */
export interface NoteDraftState {
  /** 当前输入框文本。 */
  readonly note: string;
  /** 用户是否在本段落亲手改过输入框。 */
  readonly edited: boolean;
}

/** 新打开一个段落：以当前已知的旧想法初始化，编辑标记为 false。 */
export function initialNoteDraftState(userNote: string): NoteDraftState {
  return { note: userNote, edited: false };
}

/** 切到另一个段落（换章 / 换段）：无条件重置为用户未编辑态并加载新想法。 */
export function resetNoteDraftForTarget(_previous: NoteDraftState, userNote: string): NoteDraftState {
  return { note: userNote, edited: false };
}

/** 服务端 / SQLite 的 `userNote` 异步变化：用户没动过才补填，动过绝不覆盖。 */
export function syncNoteDraftFromUserNote(state: NoteDraftState, userNote: string): NoteDraftState {
  if (state.edited || state.note === userNote) {
    return state;
  }
  return { ...state, note: userNote };
}

/** 用户亲手编辑输入框：记录文本并置脏标记。 */
export function applyNoteDraftEdit(_state: NoteDraftState, text: string): NoteDraftState {
  return { note: text, edited: true };
}

/**
 * 保存成功后把草稿与已落库值对齐（T-M5-UX1-FIX-A）：
 * - 保存期间用户没再改输入框（trim 后与已保存值一致）→ 回到未编辑态；
 * - 保存期间用户又写了新内容 → 原样保留新草稿，绝不覆盖。
 */
export function settleNoteDraftAfterSave(state: NoteDraftState, savedNote: string): NoteDraftState {
  if (state.edited && state.note.trim() !== savedNote) {
    return state;
  }
  return { note: savedNote, edited: false };
}

/** 段落当前已落库的共享 / 收藏位（未划线时为 null）。 */
export interface ParagraphHighlightFlags {
  readonly isFavorite: boolean;
  readonly sharedToClub: boolean;
}

/**
 * 切换「共享给书友」时要写进同一条 upsert 的补丁（T-M5-UX1-FIX-A）：
 * - 共享位照常翻转；
 * - 输入框里**亲手写过且非空**的未保存想法必须随共享位一起落库——绝不因为
 *   「先点共享、再点保存」把想法丢掉；
 * - 没动过输入框 / 只是空白时不传 `note`（`undefined` = 不触碰批注槽位），
 *   切共享绝不误清空已落库的旧想法。
 */
export function planParagraphShareToggle(input: {
  readonly currentlyShared: boolean;
  readonly draft: NoteDraftState;
}): { readonly sharedToClub: boolean; readonly note?: string } {
  const sharedToClub = !input.currentlyShared;
  if (!input.draft.edited) {
    return { sharedToClub };
  }
  const trimmed = input.draft.note.trim();
  if (trimmed.length === 0) {
    return { sharedToClub };
  }
  return { sharedToClub, note: trimmed };
}

/** 保存想法时一次 upsert 的完整补丁：想法内容 + 当前共享 / 收藏位一起落库、一起同步。 */
export interface ParagraphNoteSavePatch extends ParagraphHighlightFlags {
  readonly note: string;
}

/** 保存想法的判定结果：空想法且未划线只收起面板；其余一次 upsert 原子落库。 */
export type ParagraphNoteSavePlan =
  | { readonly kind: 'close-empty' }
  | { readonly kind: 'upsert'; readonly patch: ParagraphNoteSavePatch };

/**
 * 规划「保存想法」这一次写入（T-M5-UX1-FIX-A）：
 * - `note` 来自输入框当前文本（含未保存草稿），与当前 `sharedToClub` / `isFavorite`
 *   合成同一条 upsert，杜绝「想法和共享状态分两次写、各有先后」；
 * - 未划线 + 空想法：不凭空建线，只收起面板。
 */
export function planParagraphNoteSave(input: {
  readonly highlight: ParagraphHighlightFlags | null;
  readonly note: string;
}): ParagraphNoteSavePlan {
  const note = input.note.trim();
  if (input.highlight === null && note.length === 0) {
    return { kind: 'close-empty' };
  }
  return {
    kind: 'upsert',
    patch: {
      isFavorite: input.highlight?.isFavorite ?? false,
      sharedToClub: input.highlight?.sharedToClub ?? false,
      note,
    },
  };
}

/** 「段落操作面板」需要的目标字段子集（用于回填对齐纯函数）。 */
export interface ParagraphTargetLike<THighlight = unknown> {
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly highlight: THighlight | null;
}

/** 重新加载后的精确挂载行所需字段。 */
export interface AnchoredHighlightLike {
  readonly id: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
}

/**
 * 本章划线重新加载后，回填段落面板的目标划线（M3.5-C / R-B03）。
 *
 * **只从 `anchored`（精确挂载）里匹配**：改版后脱落进历史批注 `summary` 桶的
 * 旧划线绝不能挂回当前正文段落 —— 否则用户点一下新段落，旧批注就会被写到
 * 新段上（误绑脱落历史批注）。
 */
export function reconcileParagraphTargetAfterReload<
  THighlight extends { readonly id: string },
  T extends ParagraphTargetLike<THighlight>,
>(
  previous: T,
  reloaded: { readonly anchored: readonly AnchoredHighlightLike[] },
): T {
  const anchored = reloaded.anchored;
  const byId =
    previous.highlight === null
      ? undefined
      : anchored.find((row) => row.id === previous.highlight?.id);
  const matched =
    byId ??
    anchored.find(
      (row) =>
        row.chapterIndex === previous.chapterIndex &&
        row.paragraphIndex === previous.paragraphIndex,
    );
  return { ...previous, highlight: (matched ?? null) as THighlight | null };
}


