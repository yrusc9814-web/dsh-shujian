/**
 * M0-4 探针首页（Baize Folio：台呢 + 白纸）。
 *
 * 首屏一次性自检三件事，并给出三个专项探针入口：
 * 1. 冷启动耗时：模块顶层 APP_BOOT_START_MS → 本页主容器首次 onLayout；
 * 2. expo-sqlite：PRAGMA journal_mode = WAL + 建表 + 中文写入读回；
 * 3. react-native-svg：两张 1 : 1.41 扁平双色海报书封（零渐变、零文字）。
 */
import { Link } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { lockBootTiming, type BootTiming } from '../src/probe/boot-timing';
import { PROBE_COVERS } from '../src/probe/covers';
import { SERIF_FONT_FAMILY } from '../src/probe/reader-font';
import { runSqliteWalProbe, type SqliteProbeResult } from '../src/probe/sqlite';
import { round1 } from '../src/probe/stats';

const colors = {
  baize: '#0E3B2C',
  baizeDeep: '#0A2E22',
  onBaize2: '#A9C4B7',
  onBaize3: '#6E9483',
  baizeChip: 'rgba(255,255,255,0.09)',
  baizeHairline: 'rgba(255,255,255,0.13)',
  sheet: '#FFFFFF',
  wash: '#F4F2EC',
  hairline: '#E9E7E1',
  ink: '#17171A',
  ink2: '#5E6064',
  ink3: '#9A9CA1',
  key: '#1B1B1F',
  link: '#3B36D9',
  leaf: '#1F7A4D',
  rust: '#C9500F',
} as const;

const COVER_WIDTH = 88;

interface ProbeEntry {
  readonly href: '/reader-probe' | '/safe-area-probe' | '/sheet-probe';
  readonly title: string;
  readonly caption: string;
  readonly eyebrow: string;
}

const PROBE_ENTRIES: readonly ProbeEntry[] = [
  {
    href: '/reader-probe',
    title: '阅读负载与墨滴',
    caption: '2 万字中文 · 思源宋体 · Skia 快照连测',
    eyebrow: 'READER',
  },
  {
    href: '/safe-area-probe',
    title: '全面屏安全区',
    caption: 'targetSdk 36 · edge-to-edge 四向 insets',
    eyebrow: 'SAFE AREA',
  },
  {
    href: '/sheet-probe',
    title: '多档抽屉',
    caption: 'BottomSheet v5 · 键盘避让 · 返回键',
    eyebrow: 'BOTTOM SHEET',
  },
];

export default function ProbeHomeScreen(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const [boot, setBoot] = useState<BootTiming | null>(null);
  const [sqlite, setSqlite] = useState<SqliteProbeResult | null>(null);
  const [sqliteRunning, setSqliteRunning] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setSqliteRunning(true);
    void runSqliteWalProbe().then((result) => {
      if (cancelled) {
        return;
      }
      setSqlite(result);
      setSqliteRunning(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLayout = useCallback(() => {
    setBoot((previous) => previous ?? lockBootTiming());
  }, []);

  const bootValue = useMemo(() => {
    if (boot === null) {
      return '测量中…';
    }
    return `${round1(boot.elapsedMs)} ms`;
  }, [boot]);

  return (
    <View style={[styles.screen, { paddingTop: insets.top }]} onLayout={handleLayout}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
      >
        <View style={styles.feltHeader}>
          <Text style={styles.brand}>Glint</Text>
          <Text style={styles.tagline}>M0-4 Build Spike · 真机自检台</Text>
        </View>

        <View style={styles.sheet}>
          <Text style={styles.sheetEyebrow}>SELF CHECK</Text>
          <Text style={styles.sheetTitle}>四件套自检</Text>

          <View style={styles.readoutRow}>
            <Text style={styles.readoutLabel}>JS 加载至首帧渲染耗时</Text>
            <Text style={styles.readoutValue}>{bootValue}</Text>
          </View>
          <Text style={styles.readoutHint}>
            含字体加载等待；口径为模块顶层 Date.now() → 本容器首次 onLayout。
          </Text>

          <View style={styles.hairline} />

          <View style={styles.readoutRow}>
            <Text style={styles.readoutLabel}>expo-sqlite · journal_mode</Text>
            <Text
              style={[
                styles.readoutValue,
                sqlite === null ? null : sqlite.ok ? styles.okText : styles.badText,
              ]}
            >
              {sqliteRunning ? '探测中…' : (sqlite?.journalMode ?? 'unknown')}
            </Text>
          </View>
          <Text style={styles.readoutHint}>
            {sqliteRunning
              ? '正在打开 glint_probe.db 并执行 WAL 写入 / 读回…'
              : sqlite === null
                ? '探针未返回结果。'
                : sqlite.ok
                  ? `中文读回通过 · ${round1(sqlite.roundTripMs)} ms · ${sqlite.readBackBody ?? ''}`
                  : `失败：${sqlite.error ?? '未知原因'}`}
          </Text>

          <View style={styles.hairline} />

          <Text style={styles.sectionLabel}>react-native-svg · 海报书封</Text>
          <View style={styles.coverRow}>
            {PROBE_COVERS.map((cover) => {
              const Cover = cover.render;
              return (
                <View key={cover.key} style={styles.coverCell}>
                  <Cover width={COVER_WIDTH} accessibilityLabel={`书封：${cover.label}`} />
                  <Text style={styles.coverCaption}>
                    {cover.label} · 1:1.41
                  </Text>
                </View>
              );
            })}
            <View style={styles.coverNoteCell}>
              <Text style={styles.coverNote}>
                零渐变、零阴影、无内嵌文字；SVG 原生渲染链路可用性自检。
              </Text>
            </View>
          </View>
        </View>

        <View style={styles.entryBlock}>
          <Text style={styles.feltSectionTitle}>探针入口</Text>
          {PROBE_ENTRIES.map((entry, index) => (
            <Link key={entry.href} href={entry.href} asChild>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`打开${entry.title}`}
                style={({ pressed }) => [styles.entryCard, pressed ? styles.entryCardPressed : null]}
              >
                <View style={styles.entryTextBlock}>
                  <Text style={styles.entryEyebrow}>{entry.eyebrow}</Text>
                  <Text style={styles.entryTitle}>{entry.title}</Text>
                  <Text style={styles.entryCaption}>{entry.caption}</Text>
                </View>
                <Text style={styles.entryIndex}>{`0${index + 1}`}</Text>
              </Pressable>
            </Link>
          ))}
        </View>

        <Text style={styles.footnote}>
          M0-4 只在云端 GitHub Actions 出包；本机不执行 prebuild / Gradle。
        </Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.baize,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 16,
  },
  feltHeader: {
    paddingHorizontal: 8,
    paddingTop: 10,
    paddingBottom: 18,
  },
  brand: {
    fontFamily: SERIF_FONT_FAMILY,
    fontSize: 42,
    lineHeight: 46,
    color: colors.sheet,
  },
  tagline: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.onBaize2,
    marginTop: 4,
  },
  sheet: {
    backgroundColor: colors.sheet,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    borderRadius: 18,
    paddingHorizontal: 20,
    paddingTop: 22,
    paddingBottom: 20,
  },
  sheetEyebrow: {
    fontSize: 11,
    letterSpacing: 1.1,
    color: colors.ink3,
    marginBottom: 6,
  },
  sheetTitle: {
    fontFamily: SERIF_FONT_FAMILY,
    fontSize: 28,
    lineHeight: 34,
    color: colors.ink,
    marginBottom: 14,
  },
  readoutRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
  readoutLabel: {
    flexShrink: 1,
    fontSize: 14,
    lineHeight: 20,
    color: colors.ink2,
  },
  readoutValue: {
    fontSize: 17,
    lineHeight: 24,
    color: colors.ink,
    fontVariant: ['tabular-nums'],
  },
  okText: {
    color: colors.leaf,
  },
  badText: {
    color: colors.rust,
  },
  readoutHint: {
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.ink3,
    marginTop: 4,
  },
  hairline: {
    height: 1,
    backgroundColor: colors.hairline,
    marginVertical: 16,
  },
  sectionLabel: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.ink2,
    marginBottom: 10,
  },
  coverRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 14,
  },
  coverCell: {
    width: COVER_WIDTH,
  },
  coverCaption: {
    fontSize: 11,
    lineHeight: 15,
    color: colors.ink3,
    marginTop: 6,
  },
  coverNoteCell: {
    flex: 1,
    backgroundColor: colors.wash,
    borderRadius: 10,
    padding: 10,
  },
  coverNote: {
    fontSize: 12,
    lineHeight: 18,
    color: colors.ink2,
  },
  entryBlock: {
    marginTop: 18,
    paddingHorizontal: 8,
  },
  feltSectionTitle: {
    fontFamily: SERIF_FONT_FAMILY,
    fontSize: 23,
    lineHeight: 28,
    color: colors.sheet,
    marginBottom: 12,
  },
  entryCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: colors.baizeChip,
    borderWidth: 1,
    borderColor: colors.baizeHairline,
    borderRadius: 18,
    paddingHorizontal: 16,
    paddingVertical: 14,
    marginBottom: 10,
    minHeight: 72,
  },
  entryCardPressed: {
    opacity: 0.85,
  },
  entryTextBlock: {
    flex: 1,
    paddingRight: 12,
  },
  entryEyebrow: {
    fontSize: 10.5,
    letterSpacing: 1.1,
    color: colors.onBaize3,
  },
  entryTitle: {
    fontFamily: SERIF_FONT_FAMILY,
    fontSize: 19.5,
    lineHeight: 25,
    color: colors.sheet,
    marginTop: 2,
  },
  entryCaption: {
    fontSize: 12.5,
    lineHeight: 18,
    color: colors.onBaize2,
    marginTop: 2,
  },
  entryIndex: {
    fontFamily: SERIF_FONT_FAMILY,
    fontSize: 22,
    lineHeight: 26,
    color: colors.onBaize3,
  },
  footnote: {
    fontSize: 11.5,
    lineHeight: 17,
    color: colors.onBaize3,
    marginTop: 14,
    paddingHorizontal: 8,
  },
});
