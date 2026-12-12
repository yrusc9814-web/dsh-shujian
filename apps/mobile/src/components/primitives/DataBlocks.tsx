/**
 * 数据块组件（FigureTrio / FactTrio / ProgressLine）。
 *
 * 数字一律衬线（SerifText），标签与说明一律无衬线（SansText）；
 * 进度只用 3dp 高的 done 色胶囊条，零圆环、零仪表盘、零大面积填色。
 */
import type { ReactElement } from 'react';
import { useWindowDimensions, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';

import { colors, resolveResponsiveTypography } from '../../theme';
import { SansText, SerifText } from '../../theme';

/** FigureTrio 单项：数值 + 可选单位 + 标签。 */
export interface FigureTrioItem {
  readonly value: string;
  readonly unit?: string;
  readonly label: string;
}

/** FigureTrio 的 props：最多渲染前 3 项。 */
export interface FigureTrioProps {
  readonly items: readonly FigureTrioItem[];
}

/** 台呢侧三列数字区：响应式衬线大数字 + 单位 + 单行标签，列间 1dp 竖线。 */
export function FigureTrio({ items }: FigureTrioProps): ReactElement {
  const { width } = useWindowDimensions();
  const feltFigure = resolveResponsiveTypography(width).feltFigure;
  const unitFontSize = Math.round(feltFigure.fontSize * 0.48);
  // 单位用自身自然行高，不再继承大数字的 lineHeight：否则 Android 会在
  // 33dp 的行高盒内垂直居中 14dp 字形，把单位顶到偏上、与大数字错基线。
  const unitLineHeight = Math.round(unitFontSize * 1.25);
  const shown = items.slice(0, 3);
  return (
    <View style={{ paddingHorizontal: 24 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center' }}>
        {shown.map((item, index) => (
          <View
            key={`${item.label}-${index}`}
            style={{ flex: 1, flexDirection: 'row', alignItems: 'center' }}
          >
            {index === 0 ? null : (
              <View
                style={{
                  width: 1,
                  height: 44,
                  backgroundColor: colors.baizeHairline,
                }}
              />
            )}
            <View style={{ flex: 1, paddingLeft: index === 0 ? 0 : 14 }}>
              <View style={{ flexDirection: 'row', alignItems: 'baseline' }}>
                <SerifText
                  numberOfLines={1}
                  style={{
                    fontSize: feltFigure.fontSize,
                    lineHeight: feltFigure.lineHeight,
                    color: colors.onBaize,
                    includeFontPadding: false,
                  }}
                >
                  {item.value}
                </SerifText>
                {item.unit === undefined ? null : (
                  <SerifText
                    style={{
                      marginLeft: 3,
                      fontSize: unitFontSize,
                      lineHeight: unitLineHeight,
                      color: colors.onBaize2,
                      includeFontPadding: false,
                    }}
                  >
                    {item.unit}
                  </SerifText>
                )}
              </View>
              <SansText
                numberOfLines={1}
                style={{ marginTop: 3, fontSize: 12, lineHeight: 16, color: colors.onBaize2 }}
              >
                {item.label}
              </SansText>
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}

/** FactTrio 单项：数值 + 标签。 */
export interface FactTrioItem {
  readonly value: string;
  readonly label: string;
}

/** FactTrio 的 props。 */
export interface FactTrioProps {
  readonly items: readonly FactTrioItem[];
}

/** 纸面三列事实区：衬线数字 + 下方小标签，无竖线无底块。 */
export function FactTrio({ items }: FactTrioProps): ReactElement {
  const shown = items.slice(0, 3);
  return (
    <View style={{ flexDirection: 'row' }}>
      {shown.map((item, index) => (
        <View key={`${item.label}-${index}`} style={{ flex: 1 }}>
          <SerifText variant="factFigure" style={{ color: colors.ink }}>
            {item.value}
          </SerifText>
          <SansText
            numberOfLines={1}
            style={{ marginTop: 3, fontSize: 11.5, lineHeight: 16, color: colors.ink2 }}
          >
            {item.label}
          </SansText>
        </View>
      ))}
    </View>
  );
}

/** ProgressLine 的 props。 */
export interface ProgressLineProps {
  readonly progress: number;
  readonly caption?: string;
  readonly style?: StyleProp<ViewStyle>;
}

/** 细进度条：3dp 高胶囊轨道 + done 色填充，progress 钳制到 0..1（NaN 视作 0）。 */
export function ProgressLine({ progress, caption, style }: ProgressLineProps): ReactElement {
  const safe =
    typeof progress === 'number' && Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;
  const pct = Math.round(safe * 1000) / 10;
  return (
    <View style={style}>
      <View
        style={{
          height: 3,
          borderRadius: 1.5,
          backgroundColor: colors.hairline,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            bottom: 0,
            width: `${pct}%`,
            backgroundColor: colors.done,
          }}
        />
      </View>
      {caption === undefined ? null : (
        <SansText variant="caption" style={{ marginTop: 6, color: colors.ink2 }}>
          {caption}
        </SansText>
      )}
    </View>
  );
}
