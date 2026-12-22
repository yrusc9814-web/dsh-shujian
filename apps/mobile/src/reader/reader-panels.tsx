/**
 * 阅读器内两张批注面板（VAN-242）。
 *
 * - `ParagraphActionsPanel`：段落操作与想法面板（收藏 / 共享 / 写想法 / 删除 / AI 预留位），
 *   完整监听软键盘高度，把「保存想法」永远垫在输入法上方；共享开关放在保存动作之后的独立一行，
 *   键盘弹起时整块收起，不可共享时置灰并写明原因；
 * - `ChapterNotesPanel`：本章批注汇总 / 本章全部批注，逐条列出原引文、想法与删除入口。
 *
 * 工艺红线：
 * - 衬线文本一律 `<SerifText>` 且不传 fontWeight，描述文字用 `<SansText>`；
 * - 圆角卡片不设 `overflow: 'hidden'`，描边宽度恒定，只换颜色；
 * - 零阴影、零渐变、零模糊，颜色全部取自 `readerPaperThemes`。
 */
import { useCallback, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import type { ViewStyle } from 'react-native';
import { Sparkles } from 'lucide-react-native';

import { colors, radii, SansText, SerifText } from '../theme';
import type { ReaderPaperTheme } from '../theme';
import type { ChapterHighlightRecord, HighlightNoteRecord } from '../db/highlight-store';
import { SHARE_COPY, shareDisabledHint } from './share-state';
import type { ShareAvailability } from './share-state';
import {
  READER_PANEL_MIN_TOUCH,
  resolveInputHeight,
  resolvePanelBottomPadding,
} from './reader-panel-metrics';
import {
  applyNoteDraftEdit,
  initialNoteDraftState,
  resetNoteDraftForTarget,
  syncNoteDraftFromUserNote,
  type NoteDraftState,
} from './reader-note-draft';

export {
  READER_INPUT_COMPACT_HEIGHT,
  READER_INPUT_MIN_HEIGHT,
  READER_PANEL_MIN_TOUCH,
  resolveInputHeight,
  resolvePanelBottomPadding,
} from './reader-panel-metrics';

/** 面板最小触控热区。 */
const TOUCH = READER_PANEL_MIN_TOUCH;

/** 面板外壳：底部实底纸色 + 顶部大圆角 + 发丝线，底部内边距可被键盘抬高。 */
function ReaderSheet({
  theme,
  insetsBottom,
  keyboardHeight,
  maxHeight,
  children,
}: {
  readonly theme: ReaderPaperTheme;
  readonly insetsBottom: number;
  readonly keyboardHeight: number;
  readonly maxHeight: ViewStyle['maxHeight'];
  readonly children: ReactElement | readonly ReactElement[];
}): ReactElement {
  return (
    <View
      style={[
        styles.sheet,
        {
          backgroundColor: theme.paper,
          maxHeight,
          paddingBottom: resolvePanelBottomPadding(insetsBottom, keyboardHeight),
        },
      ]}
    >
      <View style={[styles.hairline, { backgroundColor: theme.hairline }]} />
      {children}
    </View>
  );
}

/** 键盘高度监听（Android 15 edge-to-edge 下必须动态垫高面板）。 */
function useKeyboardHeight(): number {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      setHeight(Math.max(0, Math.round(event.endCoordinates.height)));
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return height;
}

/** 取某来源的第一条批注正文。 */
function noteBody(notes: readonly HighlightNoteRecord[], source: HighlightNoteRecord['source']): string {
  return notes.find((note) => note.source === source)?.body ?? '';
}

/** 段落操作面板的选中目标。 */
export interface ReaderParagraphTarget {
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quote: string;
  readonly highlight: ChapterHighlightRecord | null;
}

/** 段落操作与想法面板 props。 */
export interface ParagraphActionsPanelProps {
  readonly theme: ReaderPaperTheme;
  readonly insetsBottom: number;
  readonly target: ReaderParagraphTarget;
  readonly busy: boolean;
  /**
   * 这本书现在能不能共享给书友（T-M5-UX1 / 高频-1）。
   *
   * 由宿主按「是否加入书院 + 是否云书包」算好传入；不可用时开关置灰不可点，
   * 并在旁边写明原因。缺省按最保守的「不能共享」处理。
   */
  readonly shareAvailability?: ShareAvailability;
  readonly onToggleFavorite: () => void;
  readonly onToggleShared: () => void;
  readonly onSaveNote: (note: string) => void;
  readonly onDelete: () => void;
  /** VAN-243 预留：只有宿主传入时才渲染「问 AI 伴读」。 */
  readonly onAskAiCompanion?: () => void;
}

/** 缺省的共享可用性：未传入时按最保守处理（不能共享、不解释原因以外的细节）。 */
const SHARE_UNAVAILABLE: ShareAvailability = { canShare: false, reason: 'no_club' };

/**
 * 共享开关能否响应点击：可用性允许、当前没有在途写入，且键盘已收起。
 * 已共享但当前不可用时保持置灰，文案仍是「已共享给书友」——界面状态不与本地库分叉。
 */
function canPressShare(
  availability: ShareAvailability,
  busy: boolean,
  keyboardOpen: boolean,
): boolean {
  return availability.canShare && !busy && !keyboardOpen;
}

/** 段落操作与想法面板。 */
export function ParagraphActionsPanel({
  theme,
  insetsBottom,
  target,
  busy,
  shareAvailability = SHARE_UNAVAILABLE,
  onToggleFavorite,
  onToggleShared,
  onSaveNote,
  onDelete,
  onAskAiCompanion,
}: ParagraphActionsPanelProps): ReactElement {
  const keyboardHeight = useKeyboardHeight();
  const highlight = target.highlight;
  const userNote = highlight === null ? '' : noteBody(highlight.notes, 'user');
  const aiNotes =
    highlight === null
      ? []
      : highlight.notes.filter((note) => note.source === 'ai_companion');
  /**
   * 想法输入框草稿状态（M3.5-C / R-M03）：
   * - 首屏划线异步回填有几百毫秒延迟：面板先以空想法打开、随后 `userNote` 才变真值；
   * - 用户没动过输入框 → 异步补填旧想法（否则一按保存就误清空）；
   * - 用户动过 → 绝不覆盖他的输入；
   * - 换章 / 换段 → 重置编辑标记并用新目标的想法重新初始化。
   */
  const [draft, setDraft] = useState<NoteDraftState>(() => initialNoteDraftState(userNote));
  const note = draft.note;
  const favorite = highlight?.isFavorite ?? false;
  const shared = highlight?.sharedToClub ?? false;
  const keyboardOpen = keyboardHeight > 0;
  const sharePressable = canPressShare(shareAvailability, busy, keyboardOpen);
  const shareHint = shareDisabledHint(shareAvailability.reason);
  const wellBackground =
    theme.key === 'night' ? 'rgba(234,228,215,0.08)' : colors.wash;

  // 目标段落变化（换章 / 换段）：重置编辑标记，并用当前快照重新初始化输入框。
  useEffect(() => {
    setDraft((previous) => resetNoteDraftForTarget(previous, userNote));
  }, [target.chapterIndex, target.paragraphIndex]);

  // 同一段落内 `userNote` 异步到货（首屏划线读取完成）：用户没动过就自动补填。
  useEffect(() => {
    setDraft((previous) => syncNoteDraftFromUserNote(previous, userNote));
  }, [userNote]);

  const handleNoteChange = useCallback((next: string) => {
    setDraft((previous) => applyNoteDraftEdit(previous, next));
  }, []);

  const handleSave = useCallback(() => {
    if (busy) {
      return;
    }
    onSaveNote(note);
  }, [busy, note, onSaveNote]);

  return (
    <ReaderSheet
      theme={theme}
      insetsBottom={insetsBottom}
      keyboardHeight={keyboardHeight}
      // 键盘弹起时收紧面板高度：360×800 dp 上「输入框 + 保存想法」完整露在键盘上方。
      maxHeight={keyboardHeight > 0 ? '58%' : '88%'}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.sheetContent}
      >
        <View style={styles.headRow}>
          <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>
            {`第 ${target.chapterIndex + 1} 章 · 第 ${target.paragraphIndex + 1} 段`}
          </SansText>
          <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>段落操作</SansText>
        </View>
        <SerifText
          numberOfLines={keyboardHeight > 0 ? 1 : 3}
          style={[styles.quote, { color: theme.ink }]}
        >
          {target.quote}
        </SerifText>

        {/* 键盘弹起时收起快捷动作与伴读块，把输入框和「保存想法」完整让到键盘上方。 */}
        {keyboardHeight > 0 ? null : (
          <View style={styles.quickRow}>
            <Pressable
              onPress={onToggleFavorite}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel={favorite ? '取消收藏这句金句' : '收藏这句金句'}
              accessibilityState={{ selected: favorite, disabled: busy }}
              style={({ pressed }) => [
                styles.quickKey,
                {
                  borderColor: favorite ? theme.ink : theme.hairline,
                  backgroundColor: favorite ? theme.hairline : 'transparent',
                },
                busy ? styles.disabled : null,
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText
                style={{
                  fontSize: 13,
                  lineHeight: 18,
                  fontWeight: '600',
                  color: favorite ? theme.ink : theme.ink2,
                }}
              >
                {favorite ? '已收藏' : '收藏金句'}
              </SansText>
            </Pressable>
            {onAskAiCompanion === undefined ? null : (
              <Pressable
                onPress={onAskAiCompanion}
                accessibilityRole="button"
                accessibilityLabel="问 AI 伴读"
                style={({ pressed }) => [
                  styles.quickKey,
                  { borderColor: theme.hairline },
                  pressed ? styles.pressed : null,
                ]}
              >
                <Sparkles size={13} strokeWidth={1.9} color={theme.ink2} />
                <SansText style={{ fontSize: 13, lineHeight: 18, color: theme.ink2 }}>
                  问 AI 伴读
                </SansText>
              </Pressable>
            )}
          </View>
        )}

        {aiNotes.length === 0 || keyboardHeight > 0 ? null : (
          <View style={[styles.aiBlock, { borderColor: theme.hairline }]}>
            <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>伴读回应</SansText>
            {aiNotes.map((item) => (
              <SansText key={item.id} style={[styles.aiBody, { color: theme.ink }]}>
                {item.body}
              </SansText>
            ))}
          </View>
        )}

        <SansText style={[styles.fieldLabel, { color: theme.ink2 }]}>
          写下这一段的想法
        </SansText>
        <TextInput
          value={note}
          onChangeText={handleNoteChange}
          multiline
          placeholder="留空保存会清空这段想法"
          placeholderTextColor={theme.ink2}
          accessibilityLabel="写下这一段的读书想法"
          maxFontSizeMultiplier={1}
          style={[
            styles.input,
            {
              backgroundColor: wellBackground,
              borderColor: theme.hairline,
              color: theme.ink,
              height: resolveInputHeight(keyboardHeight),
            },
          ]}
        />

        <View style={styles.actionRow}>
          <Pressable
            onPress={handleSave}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel="保存想法"
            accessibilityState={{ disabled: busy }}
            style={({ pressed }) => [
              styles.primaryKey,
              { backgroundColor: theme.ink },
              busy ? styles.disabled : null,
              pressed ? styles.pressed : null,
            ]}
          >
            <SansText style={[styles.primaryLabel, { color: theme.paper }]}>
              {busy ? '正在保存…' : '保存想法'}
            </SansText>
          </Pressable>
          {highlight === null ? null : (
            <Pressable
              onPress={onDelete}
              disabled={busy}
              accessibilityRole="button"
              accessibilityLabel="删除这条划线与想法"
              accessibilityState={{ disabled: busy }}
              style={({ pressed }) => [
                styles.deleteKey,
                busy ? styles.disabled : null,
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText style={[styles.deleteLabel, { color: colors.warning }]}>
                删除划线
              </SansText>
            </Pressable>
          )}
        </View>

        {/*
         * 共享开关（T-M5-UX1 / 高频-1 防误触）：
         * - 放在「保存想法 / 删除划线」这一行**之后**的独立一行，不再和保存按钮同处一排；
         * - 键盘弹起时整块收起，而且收起后不会在保存按钮原来的位置恢复；
         * - 与上方动作行留出明显间距，切换共享必须是一次单独的、明确的点击；
         * - 不可共享（未加入书院 / 纯本地书 / 正在写入）时置灰不可点，并写明原因。
         */}
        {keyboardOpen ? null : (
          <View style={styles.shareRow}>
            <Pressable
              onPress={onToggleShared}
              disabled={!sharePressable}
              accessibilityRole="switch"
              accessibilityLabel={SHARE_COPY.toggleOff}
              accessibilityState={{ checked: shared, disabled: !sharePressable }}
              style={({ pressed }) => [
                styles.shareKey,
                {
                  borderColor: shared ? theme.ink : theme.hairline,
                  backgroundColor: shared ? theme.hairline : 'transparent',
                },
                sharePressable ? null : styles.shareKeyDisabled,
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText
                style={{
                  fontSize: 13,
                  lineHeight: 18,
                  fontWeight: '600',
                  color: shared ? theme.ink : theme.ink2,
                }}
              >
                {shared ? SHARE_COPY.toggleOn : SHARE_COPY.toggleOff}
              </SansText>
            </Pressable>
            {/* 说明文字：不可用时写原因；可用且已共享时提示可再次点击收回。 */}
            <SansText style={[styles.shareHint, { color: theme.ink2 }]}>
              {shareHint ?? (shared ? '再点一次就收回，只有自己可见' : '想法和划线会发给书友')}
            </SansText>
          </View>
        )}
      </ScrollView>
    </ReaderSheet>
  );
}

/** 亲友共享批注汇总项（异版 / 哈希变更 / 段落越界）。 */
export interface ReaderPeerNoteItem {
  readonly highlightId: string;
  readonly displayName: string;
  readonly paragraphIndex: number;
  readonly quote: string;
  readonly userNote: string | null;
}

/** 本章批注面板 props。 */
export interface ChapterNotesPanelProps {
  readonly theme: ReaderPaperTheme;
  readonly insetsBottom: number;
  /** 面板标题（「本章批注汇总」/「本章全部批注」）。 */
  readonly title: string;
  readonly records: readonly ChapterHighlightRecord[];
  readonly readOnly: boolean;
  readonly onDelete: (highlightId: string) => void;
  /** 亲友同章批注汇总（异版 / 哈希变更 / 段落越界），只读展示。 */
  readonly peerRecords?: readonly ReaderPeerNoteItem[];
}

/** 本章批注汇总面板。 */
export function ChapterNotesPanel({
  theme,
  insetsBottom,
  title,
  records,
  readOnly,
  onDelete,
  peerRecords = [],
}: ChapterNotesPanelProps): ReactElement {
  const keyboardHeight = 0;
  const totalCount = records.length + peerRecords.length;
  return (
    <ReaderSheet
      theme={theme}
      insetsBottom={insetsBottom}
      keyboardHeight={keyboardHeight}
      maxHeight="72%"
    >
      <View style={styles.headRow}>
        <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>
          {`${totalCount} 条批注`}
        </SansText>
        <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>{title}</SansText>
      </View>
      {totalCount === 0 ? (
        <SansText style={[styles.empty, { color: theme.ink2 }]}>
          这一章还没有历史批注。
        </SansText>
      ) : (
        <ScrollView
          style={styles.notesScroll}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={styles.notesContent}
        >
          {records.map((record) => {
            const userNote = noteBody(record.notes, 'user');
            const aiNotes = record.notes.filter((item) => item.source === 'ai_companion');
            return (
              <View key={record.id} style={[styles.noteCard, { borderColor: theme.hairline }]}>
                <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>
                  {record.detachedToChapterSummary
                    ? `原第 ${record.paragraphIndex + 1} 段 · 更新前的批注`
                    : `第 ${record.paragraphIndex + 1} 段`}
                </SansText>
                <SansText style={[styles.noteQuote, { color: theme.ink }]}>
                  {record.quote}
                </SansText>
                {userNote.length === 0 ? null : (
                  <SansText style={[styles.noteBody, { color: theme.ink }]}>
                    {`我的想法：${userNote}`}
                  </SansText>
                )}
                {aiNotes.map((item) => (
                  <SansText key={item.id} style={[styles.noteBody, { color: theme.ink }]}>
                    {`伴读：${item.body}`}
                  </SansText>
                ))}
                <View style={styles.noteFoot}>
                  <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>
                    {record.isFavorite ? '已收藏' : '未收藏'}
                    {record.sharedToClub ? ` · ${SHARE_COPY.tagOn}` : ''}
                  </SansText>
                  {readOnly ? null : (
                    <Pressable
                      onPress={() => {
                        onDelete(record.id);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`删除第 ${record.paragraphIndex + 1} 段的划线与想法`}
                      hitSlop={8}
                      style={({ pressed }) => [
                        styles.noteDelete,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <SansText style={[styles.deleteLabel, { color: colors.warning }]}>
                        删除
                      </SansText>
                    </Pressable>
                  )}
                </View>
              </View>
            );
          })}
          {peerRecords.map((item) => {
            const note = (item.userNote ?? '').trim();
            return (
              <View key={`peer-${item.highlightId}`} style={[styles.noteCard, { borderColor: theme.hairline }]}>
                <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>
                  {`第 ${item.paragraphIndex + 1} 段 · ${item.displayName} 的亲友批注（旧版本）`}
                </SansText>
                <SansText style={[styles.noteQuote, { color: theme.ink }]}>
                  {item.quote}
                </SansText>
                {note.length > 0 ? (
                  <SansText style={[styles.noteBody, { color: theme.ink }]}>
                    {`书友想法：${note}`}
                  </SansText>
                ) : null}
                <View style={styles.noteFoot}>
                  <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>
                    版本不同 · 仅收进汇总
                  </SansText>
                </View>
              </View>
            );
          })}
        </ScrollView>
      )}
    </ReaderSheet>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: radii.sheet,
    borderTopRightRadius: radii.sheet,
    paddingTop: 2,
  },
  hairline: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 18,
  },
  sheetContent: {
    paddingHorizontal: 22,
    paddingTop: 14,
    paddingBottom: 8,
  },
  headRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  eyebrow: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '600',
    letterSpacing: 0.6,
  },
  quote: {
    fontSize: 15,
    lineHeight: 23,
    marginTop: 8,
    marginBottom: 14,
  },
  quickRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 8,
    rowGap: 8,
    marginBottom: 14,
  },
  quickKey: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
    paddingHorizontal: 14,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  aiBlock: {
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 14,
    rowGap: 6,
  },
  aiBody: {
    fontSize: 14,
    lineHeight: 22,
  },
  fieldLabel: {
    fontSize: 12.5,
    lineHeight: 17,
    fontWeight: '600',
    marginBottom: 8,
  },
  input: {
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 12,
    fontSize: 15,
    lineHeight: 23,
    textAlignVertical: 'top',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
    marginTop: 14,
  },
  /** 共享开关独立成行：与上方保存 / 删除动作行拉开距离，避免连点误触。 */
  shareRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 10,
    rowGap: 4,
    // 与保存按钮之间留一整段留白：连点「保存想法」时手指落点不会滑到这里。
    marginTop: 26,
    marginBottom: 6,
  },
  shareKey: {
    minHeight: TOUCH,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 6,
    paddingHorizontal: 14,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  shareKeyDisabled: {
    opacity: 0.45,
  },
  shareHint: {
    flexShrink: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  primaryKey: {
    minHeight: TOUCH,
    flexGrow: 1,
    flexBasis: 160,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  primaryLabel: {
    fontSize: 14,
    lineHeight: 19,
    fontWeight: '600',
  },
  deleteKey: {
    minHeight: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  deleteLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
  },
  empty: {
    fontSize: 13.5,
    lineHeight: 21,
    paddingHorizontal: 22,
    paddingVertical: 18,
  },
  notesScroll: {
    flexGrow: 0,
  },
  notesContent: {
    paddingHorizontal: 18,
    paddingTop: 6,
    paddingBottom: 8,
    rowGap: 10,
  },
  noteCard: {
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 14,
    paddingVertical: 12,
    rowGap: 6,
  },
  noteQuote: {
    fontSize: 14,
    lineHeight: 22,
  },
  noteBody: {
    fontSize: 13.5,
    lineHeight: 21,
  },
  noteFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    minHeight: 32,
  },
  noteDelete: {
    minHeight: 32,
    minWidth: TOUCH,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.7,
  },
});
