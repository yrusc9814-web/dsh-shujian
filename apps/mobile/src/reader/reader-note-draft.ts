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


