/**
 * M0-4 全面屏安全区校验页（Android targetSdk 36 edge-to-edge）。
 *
 * 目的：在真机上一眼确认
 * 1. `useSafeAreaInsets()` 的 top / bottom / left / right 与 `useWindowDimensions()`
 *    是否给出合理值（状态栏、手势条、三键导航、刘海/挖孔）；
 * 2. 内容没有被状态栏或导航栏遮挡：顶部色块严格从 inset.top 开始，
 *    底部色块严格止于 inset.bottom 之上。
 *
 * 配色沿用 Baize Folio：台呢底、白纸、hairline；校验色块用告警锈橙与数据绿，
 * 只作为数据可视化，不做控件填充。
 */
import { Link } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

const colors = {
  baize: '#0E3B2C',
  onBaize: '#FFFFFF',
  onBaize2: '#A9C4B7',
  onBaize3: '#6E9483',
  baizeHairline: 'rgba(255,255,255,0.13)',
  sheet: '#FFFFFF',
  wash: '#F4F2EC',
  hairline: '#E9E7E1',
  ink: '#17171A',
  ink2: '#5E6064',
  ink3: '#9A9CA1',
  rust: '#C9500F',
  leaf: '#1F7A4D',
  cobalt: '#2457E6',
} as const;

const SERIF = 'NotoSerifSC_400Regular';

interface InsetRow {
  readonly key: string;
  readonly label: string;
  readonly value: number;
}

export default function SafeAreaProbeScreen(): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const { width, height, scale, fontScale } = useWindowDimensions();

  const rows: readonly InsetRow[] = [
    { key: 'top', label: '顶部 top（状态栏 / 刘海 / 挖孔）', value: insets.top },
    { key: 'bottom', label: '底部 bottom（手势条 / 三键导航）', value: insets.bottom },
    { key: 'left', label: '左侧 left（横屏刘海 / 圆角）', value: insets.left },
    { key: 'right', label: '右侧 right（横屏刘海 / 圆角）', value: insets.right },
  ];

  return (
    <View style={[styles.screen, { backgroundColor: colors.baize }]}>
      <StatusBar style="light" />

      {/* 顶部未受保护区：从屏幕物理顶端到 inset.top，用锈橙标出，真机上一眼可辨。 */}
      <View style={[styles.blockedBand, { height: insets.top, backgroundColor: colors.rust }]}>
        <Text style={styles.blockedLabel} numberOfLines={1}>
          {`状态栏占用 ${insets.top}dp`}
        </Text>
      </View>

      {/* 安全内容区：严格落在 top/bottom insets 之间。 */}
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator
      >
        <View style={styles.headerRow}>
          <Link href="/" asChild>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="返回探针首页"
              style={styles.backKey}
            >
              <Text style={styles.backGlyph}>‹</Text>
            </Pressable>
          </Link>
          <Text style={styles.headerHint}>targetSdk 36 · edge-to-edge</Text>
        </View>

        <Text style={styles.title}>安全区校验</Text>
        <Text style={styles.subtitle}>
          {`窗口 ${Math.round(width)}×${Math.round(height)} dp · scale ${scale.toFixed(2)} · fontScale ${fontScale.toFixed(2)}`}
        </Text>

        <View style={styles.sheet}>
          <Text style={styles.eyebrow}>SAFE AREA INSETS</Text>
          <View style={styles.tableHeaderRow}>
            <Text style={[styles.tableHeadCell, styles.tableFlex]}>方向</Text>
            <Text style={[styles.tableHeadCell, styles.tableValueCell]}>实测 dp</Text>
            <Text style={[styles.tableHeadCell, styles.tablePxCell]}>≈ px</Text>
          </View>
          {rows.map((row) => (
            <View key={row.key} style={styles.tableRow}>
              <Text style={[styles.tableCell, styles.tableFlex]}>{row.label}</Text>
              <Text
                style={[
                  styles.tableValue,
                  styles.tableValueCell,
                  row.value > 0 ? styles.okValue : styles.zeroValue,
                ]}
              >
                {`${row.value}`}
              </Text>
              <Text style={[styles.tablePx, styles.tablePxCell]}>
                {`${Math.round(row.value * scale)}`}
              </Text>
            </View>
          ))}

          <View style={styles.hairline} />

          <Text style={styles.notesTitle}>判定提示</Text>
          <Text style={styles.note}>
            {`顶部 ${insets.top}dp → 屏幕内容从此处开始，状态栏完整可见、未被绘制内容覆盖。`}
          </Text>
          <Text style={styles.note}>
            {`底部 ${insets.bottom}dp → 手势条/三键导航留白；本页最底部的绿色安全条即止于此。`}
          </Text>
          <Text style={styles.note}>
            {insets.top === 0 || insets.bottom === 0
              ? '警告：某向 inset 为 0。请确认 edge-to-edge 生效且未启用 windowTranslucentStatus 等旧式全屏开关。'
              : '四向读数均非 0（或该向本应为 0 的平板/折叠形态），符合 targetSdk 36 edge-to-edge 预期。'}
          </Text>
        </View>

        <View style={styles.diagramBlock}>
          <Text style={styles.diagramTitle}>防遮挡可视化</Text>
          <View style={styles.diagramFrame}>
            <View style={[styles.diagramBar, { height: Math.max(insets.top, 6), backgroundColor: colors.rust }]}>
              <Text style={styles.diagramBarText}>top</Text>
            </View>
            <View style={styles.diagramBody}>
              <View style={[styles.diagramSide, { width: Math.max(insets.left, 4), backgroundColor: colors.cobalt }]} />
              <View style={styles.diagramCenter}>
                <Text style={styles.diagramCenterText}>安全内容区</Text>
              </View>
              <View style={[styles.diagramSide, { width: Math.max(insets.right, 4), backgroundColor: colors.cobalt }]} />
            </View>
            <View style={[styles.diagramBar, { height: Math.max(insets.bottom, 6), backgroundColor: colors.leaf }]}>
              <Text style={styles.diagramBarText}>bottom</Text>
            </View>
          </View>
          <Text style={styles.diagramHint}>
            锈橙 = 状态栏占用；钴蓝 = 左右 inset；叶绿 = 导航栏 / 手势条占用。三步都在 inset 之外绘制即为通过。
          </Text>
        </View>
      </ScrollView>

      {/* 底部未受保护区：紧贴物理底边，用叶绿标出。 */}
      <View style={[styles.blockedBand, styles.bottomBand, { height: insets.bottom, backgroundColor: colors.leaf }]}>
        <Text style={styles.blockedLabel} numberOfLines={1}>
          {insets.bottom === 0 ? '导航栏 inset 为 0' : `导航栏占用 ${insets.bottom}dp`}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  blockedBand: {
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  bottomBand: {
    justifyContent: 'center',
  },
  blockedLabel: {
    color: colors.onBaize,
    fontSize: 10.5,
    lineHeight: 14,
  },
  scroll: {
    flex: 1,
    backgroundColor: colors.baize,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 20,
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
    marginBottom: 18,
    fontVariant: ['tabular-nums'],
  },
  sheet: {
    backgroundColor: colors.sheet,
    borderRadius: 18,
    padding: 18,
  },
  eyebrow: {
    fontSize: 11,
    letterSpacing: 1.1,
    color: colors.ink3,
    marginBottom: 10,
  },
  tableHeaderRow: {
    flexDirection: 'row',
    paddingBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
  },
  tableHeadCell: {
    fontSize: 11,
    color: colors.ink3,
  },
  tableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 46,
    borderBottomWidth: 1,
    borderBottomColor: colors.hairline,
  },
  tableCell: {
    fontSize: 13,
    lineHeight: 19,
    color: colors.ink2,
    paddingRight: 8,
  },
  tableFlex: {
    flex: 1,
  },
  tableValueCell: {
    width: 64,
    textAlign: 'right',
  },
  tablePxCell: {
    width: 64,
    textAlign: 'right',
  },
  tableValue: {
    fontSize: 17,
    lineHeight: 22,
    fontVariant: ['tabular-nums'],
  },
  tablePx: {
    fontSize: 12,
    lineHeight: 18,
    color: colors.ink3,
    fontVariant: ['tabular-nums'],
  },
  okValue: {
    color: colors.leaf,
  },
  zeroValue: {
    color: colors.rust,
  },
  hairline: {
    height: 1,
    backgroundColor: colors.hairline,
    marginVertical: 14,
  },
  notesTitle: {
    fontFamily: SERIF,
    fontSize: 19.5,
    lineHeight: 25,
    color: colors.ink,
    marginBottom: 8,
  },
  note: {
    fontSize: 12.5,
    lineHeight: 19,
    color: colors.ink2,
    marginBottom: 8,
    fontVariant: ['tabular-nums'],
  },
  diagramBlock: {
    marginTop: 20,
  },
  diagramTitle: {
    fontFamily: SERIF,
    fontSize: 23,
    lineHeight: 28,
    color: colors.onBaize,
    marginBottom: 10,
  },
  diagramFrame: {
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: colors.wash,
  },
  diagramBar: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  diagramBarText: {
    color: colors.onBaize,
    fontSize: 9.5,
    letterSpacing: 0.8,
  },
  diagramBody: {
    flexDirection: 'row',
    height: 160,
  },
  diagramSide: {
    height: '100%',
  },
  diagramCenter: {
    flex: 1,
    backgroundColor: colors.sheet,
    alignItems: 'center',
    justifyContent: 'center',
  },
  diagramCenterText: {
    fontSize: 12,
    color: colors.ink3,
  },
  diagramHint: {
    fontSize: 11.5,
    lineHeight: 17,
    color: colors.onBaize3,
    marginTop: 8,
  },
});
