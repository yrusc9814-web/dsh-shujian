/**
 * 阅读器按需 AI 伴读抽屉（VAN-243）。
 *
 * 交互结构（360×800 dp）：
 * - 顶部：章节段位眉题 + 选中段落引文（2 行省略）；
 * - 未配置 Key：单张暖米底温和引导卡（标题 / 说明 / 左对齐紧凑次级胶囊「去设置」，
 *   不用实心黑条），**零网络请求、零报错红框**；
 * - 已配置 Key：2~3 个快捷提问胶囊 + 自定义问题输入 + 「发送提问」；
 * - 请求中：安静加载态 + 「收起」取消（AbortController 断开在飞请求）；
 * - 成功后：`answer` + 可选 `keyTakeaway` + 「收藏为本章想法」（`minHeight: 48`）；
 * - 失败：`getErrorCopy(code)` 的标题 / 说明 / 动作键（可重试则「再试一次」，
 *   鉴权失效则「重新填写」走设置引导）。
 *
 * 红线：
 * - 衬线只用于引文与回答标题；正文说明走 `<SansText>`，绝不给衬线传 fontWeight；
 * - 零阴影、零渐变、零模糊；圆角视图描边宽度恒定，只换颜色；
 * - 物理返回键由宿主 `closePanel()` 统一收起（本组件不抢 BackHandler），
 *   收起时通过 `onClosed` 让宿主取消在飞请求。
 */
import BottomSheet, {
  BottomSheetBackdrop,
  BottomSheetScrollView,
  BottomSheetTextInput,
  type BottomSheetBackdropProps,
} from '@gorhom/bottom-sheet';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Keyboard, Pressable, StyleSheet, View } from 'react-native';
import { ArrowUp, Sparkles } from 'lucide-react-native';

import { getErrorCopy } from '@glint/core';

import { colors, radii, SansText, SerifText, type ReaderPaperTheme } from '../theme';
import type { AiCompanionOutcome } from '../ai/passage-companion';
import {
  COMPANION_SNAP_POINTS,
  resolveCompanionPhase,
  resolveSaveNoteLabel,
  resolveSendDisabled,
} from './ai-companion-state';
import type { CompanionPhase } from './ai-companion-state';

/** 抽屉吸附点：键盘弹起时仍保留足够高度展示输入框与主按钮。 */
const SNAP_POINTS = COMPANION_SNAP_POINTS;

/** 最小触控热区（dp）。 */
const TOUCH = 48;

/** 快捷提问胶囊。 */
export const COMPANION_QUICK_QUESTIONS = [
  '这段话的核心意思是什么？',
  '结合上下文帮我拆解一下',
  '这句话怎么用到生活里？',
] as const;

/** 抽屉当前状态机。 */
type SheetPhase = CompanionPhase;

/** 抽屉 props。 */
export interface AiCompanionSheetProps {
  readonly theme: ReaderPaperTheme;
  readonly insetsBottom: number;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quote: string;
  /** 是否已配置 AI Key（打开抽屉时读一次，零网络请求）。 */
  readonly hasApiKey: boolean | null;
  /** 发起提问；宿主负责 AbortController 生命周期。 */
  readonly onAsk: (question: string) => Promise<AiCompanionOutcome>;
  /** 当前是否有在飞请求（宿主 state，用于收起时取消）。 */
  readonly asking: boolean;
  /** 最近一次问答结果（host 持有，保证收起再开不丢）。 */
  readonly outcome: AiCompanionOutcome | null;
  /** 最近一次提问文本。 */
  readonly lastQuestion: string;
  /** 收起抽屉 / 取消在飞请求。 */
  readonly onClose: () => void;
  /** 「去设置」：宿主承接轻提示（VAN-247 将替换为真实设置页）。 */
  readonly onNavigateToSettings?: () => void;
  /** 收藏为本章想法；返回 true 表示写库成功。 */
  readonly onSaveAsNote: () => Promise<boolean>;
  /** 该段是否已有 AI 伴读批注（决定按钮文案「已收藏到本章想法」）。 */
  readonly savedAsNote: boolean;
}

/** 收藏正文：由宿主统一用 `formatCompanionNoteBody` 生成，这里只负责展示。 */
export function AiCompanionSheet({
  theme,
  insetsBottom,
  chapterIndex,
  paragraphIndex,
  quote,
  hasApiKey,
  onAsk,
  asking,
  outcome,
  lastQuestion,
  onClose,
  onNavigateToSettings,
  onSaveAsNote,
  savedAsNote,
}: AiCompanionSheetProps): ReactElement {
  const [question, setQuestion] = useState('');
  const [saving, setSaving] = useState(false);
  /** 软键盘高度：仅在 Android 上由系统给出（iOS 不触发，恒为 0）。 */
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const sheetRef = useRef<BottomSheet>(null);

  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      const height = Math.max(0, Math.round(event.endCoordinates.height));
      setKeyboardHeight(height);
      // 键盘弹起时抬到最高吸附点，正文与固定输入行都让在键盘上方。
      if (height > 0) {
        sheetRef.current?.snapToIndex(1);
      }
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setKeyboardHeight(0);
      sheetRef.current?.snapToIndex(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  const wellBackground = theme.key === 'night' ? 'rgba(234,228,215,0.08)' : colors.wash;
  const primaryText = theme.paper;

  const phase: SheetPhase = useMemo(
    () =>
      resolveCompanionPhase({
        hasApiKey,
        asking,
        outcome,
        lastQuestion,
      }),
    [asking, hasApiKey, lastQuestion, outcome],
  );

  const sendDisabled = resolveSendDisabled(question, asking);

  const submit = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (trimmed.length === 0 || asking) {
        return;
      }
      setQuestion(trimmed);
      void onAsk(trimmed);
    },
    [asking, onAsk],
  );

  const handleSave = useCallback(() => {
    if (saving || phase.kind !== 'answer') {
      return;
    }
    setSaving(true);
    void onSaveAsNote().finally(() => {
      setSaving(false);
    });
  }, [onSaveAsNote, phase.kind, saving]);

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        appearsOnIndex={0}
        disappearsOnIndex={-1}
        opacity={0.2}
        pressBehavior="close"
      />
    ),
    [],
  );

  return (
    <BottomSheet
      ref={sheetRef}
      index={0}
      snapPoints={[...SNAP_POINTS]}
      enableDynamicSizing={false}
      enablePanDownToClose
      enableOverDrag={false}
      // extend：键盘弹起时把抽屉抬到最高吸附点，再由下方 dock 的 paddingBottom
      // 精确垫出键盘高度，保证输入行与「发送提问」完整露在输入法上方。
      keyboardBehavior="extend"
      keyboardBlurBehavior="restore"
      android_keyboardInputMode="adjustPan"
      backdropComponent={renderBackdrop}
      backgroundStyle={{ backgroundColor: theme.paper }}
      handleIndicatorStyle={{ backgroundColor: theme.ink2, width: 40 }}
      onClose={onClose}
    >
      {/*
        结构：可滚动正文 + 固定输入行（仅已配置 Key 时出现）。
        extend + dock 自垫键盘高度 = 360×800 dp 上输入行永不被输入法遮挡。
      */}
      <View style={styles.sheetBody}>
        <BottomSheetScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={styles.scroll}
          contentContainerStyle={[styles.content, { paddingBottom: 16 }]}
        >
        {/* 眉题 + 选中段落引文 */}
        <View style={styles.eyebrowRow}>
          <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>
            {`第 ${chapterIndex + 1} 章 · 第 ${paragraphIndex + 1} 段`}
          </SansText>
          <View style={styles.eyebrowBadge}>
            <Sparkles size={12} strokeWidth={1.9} color={theme.ink2} />
            <SansText style={[styles.eyebrow, { color: theme.ink2 }]}>AI 伴读</SansText>
          </View>
        </View>
        <SerifText numberOfLines={2} style={[styles.quote, { color: theme.ink }]}>
          {quote}
        </SerifText>

        {phase.kind === 'checking' ? (
          <SansText style={[styles.hint, { color: theme.ink2 }]}>正在读取伴读设置…</SansText>
        ) : null}

        {/* 未配置 Key：安静引导卡（不是报错） */}
        {phase.kind === 'key_missing' ? (
          <View style={[styles.keyMissingCard, { backgroundColor: wellBackground }]}>
            <SansText style={[styles.guideTitle, styles.keyMissingTitle, { color: theme.ink }]}>
              {getErrorCopy('ai.key_missing').title}
            </SansText>
            <SansText style={[styles.guideBody, { color: theme.ink2 }]}>
              {getErrorCopy('ai.key_missing').message}
            </SansText>
            <Pressable
              onPress={onNavigateToSettings ?? onClose}
              accessibilityRole="button"
              accessibilityLabel={getErrorCopy('ai.key_missing').actionLabel}
              style={({ pressed }) => [
                styles.keyMissingAction,
                { backgroundColor: theme.paper, borderColor: theme.hairline },
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText style={[styles.primaryLabel, { color: theme.ink }]}>
                {getErrorCopy('ai.key_missing').actionLabel}
              </SansText>
            </Pressable>
          </View>
        ) : null}

        {/* 已配置 Key：快捷提问（输入行固定在抽屉底部，见下方 docked 区） */}
        {hasApiKey === true ? (
          <View style={styles.quickRow}>
            {COMPANION_QUICK_QUESTIONS.map((item) => (
              <Pressable
                key={item}
                onPress={() => {
                  submit(item);
                }}
                disabled={asking}
                accessibilityRole="button"
                accessibilityLabel={item}
                accessibilityState={{ disabled: asking }}
                style={({ pressed }) => [
                  styles.quickKey,
                  { borderColor: theme.hairline },
                  asking ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <SansText style={[styles.quickLabel, { color: theme.ink2 }]}>{item}</SansText>
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* 请求中：安静加载 + 收起取消 */}
        {phase.kind === 'asking' ? (
          <View style={[styles.statusCard, { borderColor: theme.hairline }]}>
            <SansText style={[styles.statusText, { color: theme.ink2 }]}>
              正在陪你把这一段读慢一点…
            </SansText>
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="收起伴读并取消这次提问"
              style={({ pressed }) => [styles.quietKey, pressed ? styles.pressed : null]}
            >
              <SansText style={[styles.quietLabel, { color: theme.ink2 }]}>收起</SansText>
            </Pressable>
          </View>
        ) : null}

        {/* 成功：回答 + 关键收获 + 收藏 */}
        {phase.kind === 'answer' ? (
          <>
            <View style={[styles.answerCard, { borderColor: theme.hairline }]}>
              {phase.question.length > 0 ? (
                <SansText style={[styles.answerQuestion, { color: theme.ink2 }]}>
                  {`问：${phase.question}`}
                </SansText>
              ) : null}
              {/* AI 回答是任意中文：用系统无衬线，绝不触发子集字体缺字；
                  引文仍用衬线，与段落操作面板保持一致。 */}
              <SansText style={[styles.answerBody, { color: theme.ink }]}>
                {phase.outcome.answer}
              </SansText>
              {phase.outcome.keyTakeaway === undefined ||
              phase.outcome.keyTakeaway.trim().length === 0 ? null : (
                <View style={[styles.takeaway, { backgroundColor: wellBackground }]}>
                  <SansText style={[styles.takeawayEyebrow, { color: theme.ink2 }]}>
                    关键收获
                  </SansText>
                  <SansText style={[styles.takeawayBody, { color: theme.ink }]}>
                    {phase.outcome.keyTakeaway}
                  </SansText>
                </View>
              )}
            </View>
            <Pressable
              onPress={handleSave}
              disabled={saving || savedAsNote}
              accessibilityRole="button"
              accessibilityLabel={savedAsNote ? '已收藏到本章想法' : '收藏为本章想法'}
              accessibilityState={{ disabled: saving || savedAsNote }}
              style={({ pressed }) => [
                styles.primaryKey,
                { backgroundColor: theme.ink },
                saving || savedAsNote ? styles.disabled : null,
                pressed ? styles.pressed : null,
              ]}
            >
              <SansText style={[styles.primaryLabel, { color: primaryText }]}>
                {resolveSaveNoteLabel({ saved: savedAsNote, saving })}
              </SansText>
            </Pressable>
          </>
        ) : null}

        {/* 失败：脱敏文案 + 动作键 */}
        {phase.kind === 'error' ? (
          <View style={[styles.guideCard, { borderColor: theme.hairline }]}>
            <SansText style={[styles.guideTitle, { color: theme.ink }]}>
              {phase.copy.title}
            </SansText>
            <SansText style={[styles.guideBody, { color: theme.ink2 }]}>
              {phase.copy.message}
            </SansText>
            {phase.retryable ? (
              <Pressable
                onPress={() => {
                  submit(phase.question);
                }}
                accessibilityRole="button"
                accessibilityLabel={phase.copy.actionLabel}
                style={({ pressed }) => [
                  styles.primaryKey,
                  { backgroundColor: theme.ink },
                  pressed ? styles.pressed : null,
                ]}
              >
                <SansText style={[styles.primaryLabel, { color: primaryText }]}>
                  {phase.copy.actionLabel}
                </SansText>
              </Pressable>
            ) : (
              <Pressable
                onPress={onNavigateToSettings ?? onClose}
                accessibilityRole="button"
                accessibilityLabel={phase.copy.actionLabel}
                style={({ pressed }) => [
                  styles.primaryKey,
                  { backgroundColor: theme.ink },
                  pressed ? styles.pressed : null,
                ]}
              >
                <SansText style={[styles.primaryLabel, { color: primaryText }]}>
                  {phase.copy.actionLabel}
                </SansText>
              </Pressable>
            )}
          </View>
        ) : null}
      </BottomSheetScrollView>

        {/* 固定输入行：只在已配置 Key 时出现，永远贴在抽屉底部。
            键盘弹起时由 `keyboardHeight` 精确垫高，输入行与发送键完整露在输入法上方。 */}
        {hasApiKey === true ? (
          <View
            style={[
              styles.dock,
              {
                borderTopColor: theme.hairline,
                backgroundColor: theme.paper,
                paddingBottom: Math.max(12, insetsBottom, keyboardHeight + 8),
              },
            ]}
          >
            <View style={styles.inputRow}>
              <BottomSheetTextInput
                value={question}
                onChangeText={setQuestion}
                placeholder="换个问法，问问这一段"
                placeholderTextColor={theme.ink2}
                accessibilityLabel="向 AI 伴读提问"
                maxFontSizeMultiplier={1}
                multiline
                style={[
                  styles.input,
                  {
                    backgroundColor: wellBackground,
                    borderColor: theme.hairline,
                    color: theme.ink,
                  },
                ]}
              />
              <Pressable
                onPress={() => {
                  submit(question);
                }}
                disabled={sendDisabled}
                accessibilityRole="button"
                accessibilityLabel="发送提问"
                accessibilityState={{ disabled: sendDisabled }}
                style={({ pressed }) => [
                  styles.sendKey,
                  { backgroundColor: theme.ink },
                  sendDisabled ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <ArrowUp size={18} strokeWidth={2} color={primaryText} />
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetBody: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  dock: {
    borderTopWidth: 1,
    paddingHorizontal: 22,
    paddingTop: 10,
  },
  content: {
    paddingHorizontal: 22,
    paddingTop: 6,
    rowGap: 14,
  },
  eyebrowRow: {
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
  eyebrowBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 4,
  },
  quote: {
    fontSize: 15,
    lineHeight: 23,
  },
  hint: {
    fontSize: 13,
    lineHeight: 20,
  },
  guideCard: {
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 16,
    paddingVertical: 14,
    rowGap: 8,
  },
  /** 未配置 Key 的温和引导卡：暖米底替代描边，无 borderWidth / borderColor。 */
  keyMissingCard: {
    borderRadius: radii.well,
    paddingHorizontal: 16,
    paddingVertical: 14,
    rowGap: 8,
  },
  guideTitle: {
    fontSize: 15,
    lineHeight: 21,
    fontWeight: '600',
  },
  keyMissingTitle: {
    fontWeight: '500',
  },
  /** 左对齐紧凑次级胶囊：描边而非实心黑条，热区 ≥ 48dp。 */
  keyMissingAction: {
    alignSelf: 'flex-start',
    minHeight: TOUCH,
    paddingHorizontal: 18,
    borderRadius: radii.full,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  guideBody: {
    fontSize: 13,
    lineHeight: 20,
  },
  quickRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 8,
    rowGap: 8,
  },
  quickKey: {
    minHeight: TOUCH,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderRadius: radii.full,
    borderWidth: 1,
  },
  quickLabel: {
    fontSize: 13,
    lineHeight: 18,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    columnGap: 10,
  },
  input: {
    flex: 1,
    minHeight: 52,
    maxHeight: 110,
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 12,
    fontSize: 15,
    lineHeight: 22,
    textAlignVertical: 'top',
  },
  sendKey: {
    width: TOUCH,
    height: TOUCH,
    borderRadius: radii.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusCard: {
    minHeight: TOUCH,
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 12,
  },
  statusText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
  },
  quietKey: {
    minHeight: 36,
    minWidth: TOUCH,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quietLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '600',
  },
  answerCard: {
    borderWidth: 1,
    borderRadius: radii.well,
    paddingHorizontal: 16,
    paddingVertical: 14,
    rowGap: 10,
  },
  answerQuestion: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  answerBody: {
    fontSize: 15,
    lineHeight: 24,
  },
  takeaway: {
    borderRadius: radii.well,
    paddingHorizontal: 12,
    paddingVertical: 10,
    rowGap: 4,
  },
  takeawayEyebrow: {
    fontSize: 11,
    lineHeight: 15,
    fontWeight: '600',
    letterSpacing: 0.5,
  },
  takeawayBody: {
    fontSize: 13,
    lineHeight: 20,
  },
  primaryKey: {
    minHeight: TOUCH,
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
  disabled: {
    opacity: 0.4,
  },
  pressed: {
    opacity: 0.7,
  },
});
