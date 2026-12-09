import { EMPTY_STATE_COPY_MAP } from '@glint/core';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

// 设计 token：Baize Folio（DESIGN.md 已锁定，勿改数值）
const colors = {
  baize: '#0E3B2C',
  onBaize2: '#A9C4B7',
  sheet: '#FFFFFF',
  ink: '#17171A',
  ink2: '#5E6064',
  key: '#1B1B1F',
} as const;

// 衬线只用于「命名」，且永远 Regular；描述用系统无衬线（DESIGN.md 字体规则）
const SERIF = 'ui-serif, "New York", "Times New Roman", Georgia, "Songti SC", "Noto Serif CJK SC", serif';

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.baize,
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  brand: {
    fontFamily: SERIF,
    fontSize: 42,
    fontWeight: '400',
    lineHeight: 46,
    color: colors.sheet,
  },
  tagline: {
    fontSize: 15,
    color: colors.onBaize2,
    marginTop: 6,
  },
  sheet: {
    backgroundColor: colors.sheet,
    borderRadius: 18,
    padding: 20,
    marginTop: 32,
  },
  sheetTitle: {
    fontFamily: SERIF,
    fontSize: 23,
    fontWeight: '400',
    lineHeight: 28,
    color: colors.ink,
  },
  sheetMessage: {
    fontSize: 15,
    lineHeight: 22,
    color: colors.ink2,
    marginTop: 8,
  },
  key: {
    alignSelf: 'flex-start',
    backgroundColor: colors.key,
    borderRadius: 999,
    paddingHorizontal: 20,
    paddingVertical: 12,
    marginTop: 20,
  },
  keyLabel: {
    color: colors.sheet,
    fontSize: 15,
    fontWeight: '600',
  },
});

export default function IndexScreen() {
  const insets = useSafeAreaInsets();
  const emptyLibrary = Object.values(EMPTY_STATE_COPY_MAP)[0];

  if (!emptyLibrary) {
    return null;
  }

  return (
    <View style={[styles.screen, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <Text style={styles.brand}>Glint</Text>
      <Text style={styles.tagline}>亲友共读，慢慢来。</Text>
      <View style={styles.sheet}>
        <Text style={styles.sheetTitle}>{emptyLibrary.title}</Text>
        <Text style={styles.sheetMessage}>{emptyLibrary.message}</Text>
        <Pressable style={styles.key} accessibilityRole="button">
          <Text style={styles.keyLabel}>{emptyLibrary.actionLabel}</Text>
        </Pressable>
      </View>
    </View>
  );
}
