/**
 * M0-4 多档抽屉探针（@gorhom/bottom-sheet v5）。
 *
 * 验证三件事：
 * 1. 三档吸附 ['25%', '55%', '88%'] 拖拽是否顺畅、档位读数是否准确；
 * 2. `BottomSheetTextInput` 在键盘弹起时的避让（keyboardBehavior=interactive、
 *    android_keyboardInputMode=adjustResize）是否可行；
 * 3. Android 物理返回键：抽屉打开时优先关闭抽屉，而不是直接退出页面。
 *
 * 视觉沿用 Baize Folio：台呢底、白纸抽屉、hairline 分隔、实心近黑胶囊键。
 */
import BottomSheet, {
  BottomSheetBackdrop,
  BottomSheetScrollView,
  BottomSheetTextInput,
  type BottomSheetBackdropProps,
} from '@gorhom/bottom-sheet';
import { Link } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { countHanCharacters, PROBE_ARTICLE } from '../src/probe/article';

const colors = {
  baize: '#0E3B2C',
  onBaize: '#FFFFFF',
  onBaize2: '#A9C4B7',
  onBaize3: '#6E9483',
  baizeHairline: 'rgba(255,255,255,0.13)',
  baizeChip: 'rgba(255,255,255,0.09)',
  sheet: '#FFFFFF',
  wash: '#F4F2EC',
  hairline: '#E9E7E1',
  ink: '#17171A',
  ink2: '#5E6064',
  ink3: '#9A9CA1',
  key: '#1B1B1F',
  rust: '#C9500F',
  leaf: '#1F7A4D',
} as const;

const SERIF = 'NotoSerifSC_400Regular';

const SNAP_POINTS = ['25%', '55%', '88%'] as const;
/** 档位描述只用于事件日志与读数，避免与吸附点混写。 */
const SNAP_LABELS = ['25% · 速览', '55% · 选章', '88% · 接近全屏'] as const;
const ARTICLE_CJK_COUNT = countHanCharacters(PROBE_ARTICLE);

/** 抽屉里的章节选择列表（用真实文章章节，避免假数据）。 */
const CHAPTERS = PROBE_ARTICLE.sections.map((section, index) => ({
  key: `chapter-${index}`,
  index,
  heading: section.heading,
}));

export default function SheetProbeScreen(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const sheetRef = useRef<BottomSheet>(null);
  const [sheetIndex, setSheetIndex] = useState<number>(-1);
  const [note, setNote] = useState('');
  const [log, setLog] = useState<readonly string[]>([]);
  const [selectedChapter, setSelectedChapter] = useState<string | null>(null);

  const snapPoints = useMemo(() => [...SNAP_POINTS], []);
  const isOpen = sheetIndex >= 0;

  const appendLog = useCallback((message: string) => {
    setLog((previous) => {
      const stamped = `${new Date().toLocaleTimeString('zh-CN', { hour12: false })} · ${message}`;
      return [stamped, ...previous].slice(0, 8);
    });
  }, []);

  // Android 物理返回键：抽屉打开时优先关闭；否则交回系统（返回上一页）。
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (sheetIndex >= 0) {
        appendLog(`返回键拦截：关闭抽屉（原档位 index=${sheetIndex}）`);
        sheetRef.current?.close();
        return true;
      }
      return false;
    });
    return () => {
      subscription.remove();
    };
  }, [appendLog, sheetIndex]);

  const handleChange = useCallback(
    (index: number) => {
      setSheetIndex(index);
      appendLog(index < 0 ? '抽屉已关闭' : `吸附到 ${SNAP_LABELS[index] ?? SNAP_POINTS[index]}`);
    },
    [appendLog],
  );

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop {...props} appearsOnIndex={0} disappearsOnIndex={-1} opacity={0.45} pressBehavior="close" />
    ),
    [],
  );

  return (
    <View style={styles.screen}>
      <StatusBar style="light" />

      <View style={[styles.header, { paddingTop: insets.top + 10 }]}>
        <View style={styles.headerRow}>
          <Link href="/" asChild>
            <Pressable accessibilityRole="button" accessibilityLabel="返回探针首页" style={styles.backKey}>
              <Text style={styles.backGlyph}>‹</Text>
            </Pressable>
          </Link>
          <Text style={styles.headerHint}>@gorhom/bottom-sheet v5</Text>
        </View>
        <Text style={styles.title}>多档抽屉</Text>
        <Text style={styles.subtitle}>
          三档吸附 · 键盘避让 · 物理返回键优先关闭
        </Text>
      </View>

      <ScrollView
        style={styles.body}
        contentContainerStyle={[styles.bodyContent, { paddingBottom: insets.bottom + 24 }]}
      >
        <View style={styles.card}>
          <Text style={styles.eyebrow}>SNAP POINTS</Text>
          <Text style={styles.cardTitle}>当前档位：{isOpen ? (SNAP_LABELS[sheetIndex] ?? `index ${sheetIndex}`) : '已关闭'}</Text>
          <Text style={styles.cardBody}>
            {`抽屉内置 BottomSheetTextInput，键盘弹起时用 interactive 行为 + adjustResize 验证避让。`}
          </Text>
          <View style={styles.snapRow}>
            {SNAP_POINTS.map((point, index) => (
              <Pressable
                key={point}
                accessibilityRole="button"
                accessibilityLabel={`打开抽屉并吸附到 ${point}`}
                onPress={() => {
                  sheetRef.current?.snapToIndex(index);
                  appendLog(`按钮 snapToIndex(${index}) → ${point}`);
                }}
                style={({ pressed }) => [styles.snapChip, pressed ? styles.pressed : null]}
              >
                <Text style={styles.snapChipLabel}>{point}</Text>
              </Pressable>
            ))}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开抽屉并吸附到 55%"
            onPress={() => {
              sheetRef.current?.snapToIndex(1);
              appendLog('按钮 snapToIndex(1) → 55%');
            }}
            style={({ pressed }) => [styles.key, pressed ? styles.pressed : null]}
          >
            <Text style={styles.keyLabel}>打开抽屉</Text>
          </Pressable>
        </View>

        <View style={styles.card}>
          <Text style={styles.eyebrow}>EVENT LOG</Text>
          <Text style={styles.cardTitle}>交互读数</Text>
          {log.length === 0 ? (
            <Text style={styles.cardBody}>还没有交互。打开抽屉、拖档位、按返回键，这里会按时间倒序记录。</Text>
          ) : (
            log.map((line) => (
              <Text key={line} style={styles.logLine}>
                {line}
              </Text>
            ))
          )}
          <View style={styles.hairline} />
          <Text style={styles.cardBody}>
            {`已选章节：${selectedChapter ?? '未选择'} · 正文 ${ARTICLE_CJK_COUNT.toLocaleString('zh-CN')} 汉字`}
          </Text>
        </View>

        <Text style={styles.footnote}>
          抽屉为单例 BottomSheet（非 modal），挂在页面根部；返回键拦截挂在 BackHandler 上，优先级高于导航栈。
        </Text>
      </ScrollView>

      <BottomSheet
        ref={sheetRef}
        index={-1}
        snapPoints={snapPoints}
        enablePanDownToClose
        enableDynamicSizing={false}
        keyboardBehavior="interactive"
        android_keyboardInputMode="adjustResize"
        backdropComponent={renderBackdrop}
        backgroundStyle={styles.sheetBackground}
        handleIndicatorStyle={styles.handleIndicator}
        onChange={handleChange}
        onClose={() => {
          setSheetIndex(-1);
        }}
      >
        <View style={[styles.sheetContent, { paddingBottom: insets.bottom + 12 }]}>
          <Text style={styles.sheetTitle}>选择章节</Text>
          <Text style={styles.sheetCaption}>{`三档：${SNAP_POINTS.join(' / ')} · 拖动手柄或点档位`}</Text>

          <BottomSheetTextInput
            style={styles.input}
            placeholder="搜章节名（测试键盘避让）"
            placeholderTextColor={colors.ink3}
            value={note}
            onChangeText={setNote}
            accessibilityLabel="章节搜索输入框"
            returnKeyType="search"
          />

          <BottomSheetScrollView
            style={styles.chapterList}
            contentContainerStyle={styles.chapterListContent}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator
          >
            {CHAPTERS.map((chapter) => {
              const selected = selectedChapter === chapter.heading;
              return (
                <Pressable
                  key={chapter.key}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`章节 ${chapter.heading}`}
                  onPress={() => {
                    setSelectedChapter(chapter.heading);
                    appendLog(`选中章节：${chapter.heading}`);
                  }}
                  style={({ pressed }) => [
                    styles.chapterRow,
                    selected ? styles.chapterRowSelected : null,
                    pressed ? styles.pressed : null,
                  ]}
                >
                  <Text style={styles.chapterIndex}>{String(chapter.index + 1).padStart(2, '0')}</Text>
                  <Text style={styles.chapterHeading}>{chapter.heading}</Text>
                </Pressable>
              );
            })}
          </BottomSheetScrollView>
        </View>
      </BottomSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.baize,
  },
  header: {
    paddingHorizontal: 16,
    paddingBottom: 16,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  backKey: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.baizeHairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: {
    color: colors.onBaize,
    fontSize: 26,
    lineHeight: 28,
  },
  headerHint: {
    color: colors.onBaize3,
    fontSize: 11.5,
  },
  title: {
    fontFamily: SERIF,
    fontSize: 34,
    lineHeight: 40,
    color: colors.onBaize,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 19,
    color: colors.onBaize2,
    marginTop: 6,
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    paddingHorizontal: 16,
    gap: 14,
  },
  card: {
    backgroundColor: colors.sheet,
    borderRadius: 18,
    padding: 18,
    gap: 8,
  },
  eyebrow: {
    fontSize: 11,
    letterSpacing: 1.1,
    color: colors.ink3,
  },
  cardTitle: {
    fontFamily: SERIF,
    fontSize: 23,
    lineHeight: 29,
    color: colors.ink,
  },
  cardBody: {
    fontSize: 13,
    lineHeight: 20,
    color: colors.ink2,
  },
  snapRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 4,
  },
  snapChip: {
    flex: 1,
    minHeight: 46,
    borderRadius: 999,
    backgroundColor: colors.wash,
    alignItems: 'center',
    justifyContent: 'center',
  },
  snapChipLabel: {
    fontSize: 14,
    color: colors.ink,
    fontVariant: ['tabular-nums'],
  },
  key: {
    minHeight: 50,
    borderRadius: 999,
    backgroundColor: colors.key,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 6,
  },
  keyLabel: {
    color: colors.sheet,
    fontSize: 16,
    fontWeight: '600',
  },
  pressed: {
    opacity: 0.85,
  },
  logLine: {
    fontSize: 12,
    lineHeight: 18,
    color: colors.ink2,
    fontVariant: ['tabular-nums'],
  },
  hairline: {
    height: 1,
    backgroundColor: colors.hairline,
    marginVertical: 8,
  },
  footnote: {
    fontSize: 11.5,
    lineHeight: 17,
    color: colors.onBaize3,
    paddingHorizontal: 4,
  },
  sheetBackground: {
    backgroundColor: colors.sheet,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
  },
  handleIndicator: {
    backgroundColor: colors.ink3,
    width: 44,
  },
  sheetContent: {
    flex: 1,
    paddingHorizontal: 18,
    paddingTop: 4,
  },
  sheetTitle: {
    fontFamily: SERIF,
    fontSize: 23,
    lineHeight: 29,
    color: colors.ink,
  },
  sheetCaption: {
    fontSize: 12,
    lineHeight: 18,
    color: colors.ink3,
    marginTop: 2,
    marginBottom: 10,
  },
  input: {
    minHeight: 50,
    borderRadius: 12,
    backgroundColor: colors.wash,
    paddingHorizontal: 14,
    fontSize: 15,
    color: colors.ink,
  },
  chapterList: {
    flex: 1,
    marginTop: 10,
  },
  chapterListContent: {
    paddingBottom: 8,
  },
  chapterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 54,
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
    paddingHorizontal: 2,
  },
  chapterRowSelected: {
    backgroundColor: colors.wash,
  },
  chapterIndex: {
    fontSize: 12,
    color: colors.ink3,
    width: 22,
    fontVariant: ['tabular-nums'],
  },
  chapterHeading: {
    fontFamily: SERIF,
    fontSize: 18,
    lineHeight: 24,
    color: colors.ink,
    flexShrink: 1,
  },
});
