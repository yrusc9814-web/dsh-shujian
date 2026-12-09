/**
 * M0-4 的 react-native-svg 自检组件：两张 Baize Folio 风格扁平海报书封。
 *
 * 纪律（DESIGN.md）：
 * - 严格 1 : 1.41 竖版比例，圆角取宽度的 5.5%（5–8dp）；
 * - 只用扁平海报色块 + 几何母题，零渐变、零阴影、零位图；
 * - 探针尺寸下（< 100dp）不内嵌任何文字，避免中文字号跌破 10dp；
 * - 颜色只出现在内容里，绝不用于控件。
 */
import type { ReactElement } from 'react';
import Svg, { Circle, Path, Rect } from 'react-native-svg';

export interface CoverArtProps {
  /** 书封宽度（dp）；高度自动按 1:1.41 计算。 */
  readonly width: number;
  /** 无障碍名称（书名），不渲染成文字。 */
  readonly accessibilityLabel: string;
}

const COVER_RATIO = 1.41;

function coverHeight(width: number): number {
  return width * COVER_RATIO;
}

/**
 * 书封之一「钴蓝收割」：钴蓝底 + 暖黄大圆 + 宣纸白斜带 + 深绿细折角。
 * 母题是一个被斜带切开的实心圆，与「墨滴」探针形成视觉呼应。
 */
export function CobaltHarvestCover({ width, accessibilityLabel }: CoverArtProps): ReactElement {
  const height = coverHeight(width);
  const r = width * 0.055;
  const discR = width * 0.31;
  return (
    <Svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} accessibilityLabel={accessibilityLabel}>
      <Rect x={0} y={0} width={width} height={height} rx={r} fill="#2457E6" />
      {/* 顶部折痕带：同色相压暗一档，保持零渐变 */}
      <Rect x={0} y={0} width={width} height={height * 0.085} rx={r} fill="#1B45BC" />
      <Circle cx={width * 0.5} cy={height * 0.46} r={discR} fill="#F6C32C" />
      {/* 斜向书脊白带 */}
      <Path
        d={`M ${-width * 0.1} ${height * 0.86} L ${width * 0.62} ${height * 0.2} L ${width * 0.78} ${height * 0.3} L ${width * 0.06} ${height * 0.96} Z`}
        fill="#F4EEDD"
      />
      {/* 底部实心短横：页脚配重 */}
      <Rect x={width * 0.16} y={height * 0.9} width={width * 0.52} height={width * 0.035} rx={width * 0.018} fill="#F4EEDD" />
    </Svg>
  );
}

/**
 * 书封之二「墨绿夜读」：墨绿底 + 薄荷叶形 + 暖米圆点 + 锈橙窄条。
 * 母题是四片错位叶形，扁平、无描边。
 */
export function NightLeafCover({ width, accessibilityLabel }: CoverArtProps): ReactElement {
  const height = coverHeight(width);
  const r = width * 0.055;
  const leaf = (cx: number, cy: number, size: number, fill: string): ReactElement => (
    <Path
      d={`M ${cx} ${cy - size}
          C ${cx + size * 0.85} ${cy - size * 0.35}, ${cx + size * 0.75} ${cy + size * 0.55}, ${cx} ${cy + size}
          C ${cx - size * 0.75} ${cy + size * 0.55}, ${cx - size * 0.85} ${cy - size * 0.35}, ${cx} ${cy - size} Z`}
      fill={fill}
    />
  );
  return (
    <Svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} accessibilityLabel={accessibilityLabel}>
      <Rect x={0} y={0} width={width} height={height} rx={r} fill="#12231C" />
      <Rect x={0} y={0} width={width} height={height * 0.085} rx={r} fill="#0C1814" />
      {leaf(width * 0.38, height * 0.4, width * 0.24, '#BFE3D0')}
      {leaf(width * 0.64, height * 0.52, width * 0.2, '#1F7A4D')}
      {leaf(width * 0.46, height * 0.66, width * 0.16, '#BFE3D0')}
      <Circle cx={width * 0.72} cy={height * 0.24} r={width * 0.085} fill="#F4EEDD" />
      <Rect x={width * 0.16} y={height * 0.89} width={width * 0.4} height={width * 0.045} rx={width * 0.0225} fill="#C9500F" />
    </Svg>
  );
}

/** 首页并排展示的两张书封（同一 1:1.41 比例）。 */
export const PROBE_COVERS: readonly {
  readonly key: string;
  readonly label: string;
  readonly render: (props: CoverArtProps) => ReactElement;
}[] = [
  { key: 'cobalt-harvest', label: '钴蓝收割', render: CobaltHarvestCover },
  { key: 'night-leaf', label: '墨绿夜读', render: NightLeafCover },
];
