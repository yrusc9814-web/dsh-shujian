/**
 * 海报书封（Baize Folio）：把 `@glint/core` 的确定性几何规格映射为原生图元。
 *
 * 约定：
 * - 尺寸恒为 1 : 1.41，圆角随宽度收敛，外侧只允许 0.5dp 的 coverEdge 细线；
 * - 窄封面（小于 100dp）绝对零文字；大封面可选叠印单行书名（衬线 Regular）；
 * - 只渲染 rect / circle / polygon / path 四类图元，零渐变、零滤镜、零图片；
 * - `InsetCover` 是唯一允许投影的形态：白纸外框 + 2.5dp 内缩，包住同一书封。
 */
import { memo, useMemo } from 'react';
import type { ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import Svg, { Circle, Path, Polygon, Rect } from 'react-native-svg';
import {
  generatePosterCoverSpec,
  POSTER_VIEWBOX_HEIGHT,
  POSTER_VIEWBOX_WIDTH,
} from '@glint/core';
import type { PosterCoverPrimitive, PosterHue, PosterMotif } from '@glint/core';

import { colors, insetCoverShadow, layout, resolveCoverRadius, SerifText } from '../theme';

/** 封面标题最多保留的 Unicode 码点数（超出截断并追加省略号）。 */
const COVER_TITLE_MAX_CODE_POINTS = 18;
/** 封面标题截断时使用的省略号。 */
const COVER_TITLE_ELLIPSIS = '…';
/** 大封面标题的最小字号（dp）。 */
const COVER_TITLE_MIN_FONT_SIZE = 10;
/** 大封面标题的字号上界（dp），防止超宽封面把标题撑得过大。 */
const COVER_TITLE_MAX_FONT_SIZE = 15;
/** 标题字号相对封面宽度的比例。 */
const COVER_TITLE_FONT_RATIO = 0.098;
/** 标题行高相对字号的比例。 */
const COVER_TITLE_LINE_HEIGHT_RATIO = 1.18;
/**
 * 标题距封面底边的基础留白比例。
 *
 * 内框底线距底 `width * 0.05`（viewBox y = 136/141），图案底界距底 `width * 0.25`
 * （y = 116/141）；标题必须落在两者之间的留白带里，绝不能压在框线上。
 */
const COVER_TITLE_BOTTOM_RATIO = 0.09;
/** 留白带中线的比例：`width * 0.15` 再减去半个行高，恰好让文字居中且不贴线。 */
const COVER_TITLE_BAND_RATIO = 0.15;
/** 极窄封面的圆角（dp）：小于等于该宽度时不再按比例放大。 */
const TINY_COVER_WIDTH = 36;
/** 极窄封面使用的固定圆角（dp）。 */
const TINY_COVER_RADIUS = 3;

/** 书封组件入参。 */
export interface PosterCoverProps {
  readonly bookId: string;
  /** 封面本体宽度（dp）；高度按 1 : 1.41 推导。 */
  readonly width: number;
  /** 书名：窄封面下完全忽略，大封面下可能叠印。 */
  readonly title?: string;
  readonly hue?: PosterHue;
  readonly motif?: PosterMotif;
  /** 是否叠印书名；缺省按宽度自动判定（大于等于 100dp 才叠印）。 */
  readonly showCoverTitle?: boolean;
  readonly style?: StyleProp<ViewStyle>;
  readonly accessibilityLabel?: string;
}

/** 内缩书封（白纸外框 + 投影）的入参。 */
export interface InsetCoverProps extends PosterCoverProps {
  /** 轻微倾斜角度（度），0 表示不倾斜。 */
  readonly tiltDeg?: number;
}

/** 按宽度解析封面圆角：极窄时固定 3dp，否则按比例收敛。 */
function resolveRadius(width: number): number {
  return width <= TINY_COVER_WIDTH ? TINY_COVER_RADIUS : resolveCoverRadius(width);
}

/**
 * 按 Unicode 码点截断书名，最多 18 个码点，超出追加省略号。
 *
 * 用 `Array.from` 而非 `slice`，避免把代理对（CJK 扩展汉字）劈成孤立码元。
 */
function clampCoverTitle(title: string): string {
  const codePoints = Array.from(title.trim());
  if (codePoints.length <= COVER_TITLE_MAX_CODE_POINTS) {
    return codePoints.join('');
  }
  return `${codePoints.slice(0, COVER_TITLE_MAX_CODE_POINTS).join('')}${COVER_TITLE_ELLIPSIS}`;
}

/** 把一条几何图元映射为对应的 SVG 原生组件。 */
function renderPrimitive(shape: PosterCoverPrimitive, index: number): ReactElement {
  const key = `${index}-${shape.kind}`;
  switch (shape.kind) {
    case 'rect':
      return (
        <Rect
          key={key}
          x={shape.x}
          y={shape.y}
          width={shape.width}
          height={shape.height}
          rx={shape.rx}
          fill={shape.fill}
          opacity={shape.opacity}
        />
      );
    case 'circle':
      return (
        <Circle
          key={key}
          cx={shape.cx}
          cy={shape.cy}
          r={shape.r}
          fill={shape.fill}
          opacity={shape.opacity}
        />
      );
    case 'polygon':
      return (
        <Polygon
          key={key}
          points={shape.points.map((point) => `${point[0]},${point[1]}`).join(' ')}
          fill={shape.fill}
          opacity={shape.opacity}
        />
      );
    case 'path':
      return <Path key={key} d={shape.d} fill={shape.fill} opacity={shape.opacity} />;
  }
}

/**
 * 海报书封：单张 1 : 1.41 的扁平几何封面。
 *
 * 文字决策严格分三支：宽度小于 100dp 强制零文字；大封面且允许标题并有书名时
 * 叠印单行书名；其余一律走零文字的窄变体。
 */
export const PosterCover = memo(function PosterCover({
  bookId,
  width,
  title,
  hue,
  motif,
  showCoverTitle,
  style,
  accessibilityLabel,
}: PosterCoverProps): ReactElement {
  const height = width * layout.coverAspectRatio;
  const radius = resolveRadius(width);

  const trimmedTitle = useMemo(() => (title ?? '').trim(), [title]);
  const resolvedTitle = useMemo(() => clampCoverTitle(trimmedTitle), [trimmedTitle]);
  const hasTitle = resolvedTitle.length > 0;
  const wantsTitle = showCoverTitle ?? width >= 100;
  const useLarge = width >= 100 && wantsTitle && hasTitle;
  const variant = useLarge ? 'large' : 'narrow';

  // 调用生成器时绝不传 title：spec.text 恒为 null，SVG 永不产出 text 节点。
  const spec = useMemo(
    () => generatePosterCoverSpec({ bookId, variant, hue, motif }),
    [bookId, variant, hue, motif],
  );

  const label = accessibilityLabel ?? (hasTitle ? `书封：${trimmedTitle}` : `书封：${bookId}`);
  const frameWidth = POSTER_VIEWBOX_WIDTH - spec.frame.inset * 2;
  const frameHeight = POSTER_VIEWBOX_HEIGHT - spec.frame.inset * 2;
  const fontSize = Math.min(
    COVER_TITLE_MAX_FONT_SIZE,
    Math.max(COVER_TITLE_MIN_FONT_SIZE, width * COVER_TITLE_FONT_RATIO),
  );
  const lineHeight = fontSize * COVER_TITLE_LINE_HEIGHT_RATIO;
  // 标题基线：在「图案底界」与「内框底线」之间的留白带正中央，
  // 上下留白匀称，绝不压住 116/141 处图案或 136/141 处内框线。
  const titleBottom = Math.max(
    width * COVER_TITLE_BOTTOM_RATIO,
    Math.round(width * COVER_TITLE_BAND_RATIO - lineHeight / 2),
  );

  return (
    <View style={[styles.cover, style, { width, height, borderRadius: radius }]}>
      <Svg
        width={width}
        height={height}
        viewBox={spec.viewBox}
        accessibilityLabel={label}
      >
        <Rect
          x={0}
          y={0}
          width={POSTER_VIEWBOX_WIDTH}
          height={POSTER_VIEWBOX_HEIGHT}
          fill={spec.background.field}
        />
        <Rect
          x={0}
          y={0}
          width={POSTER_VIEWBOX_WIDTH}
          height={spec.background.bandHeight}
          fill={spec.background.band}
        />
        <Rect
          x={spec.frame.inset}
          y={spec.frame.inset}
          width={frameWidth}
          height={frameHeight}
          fill="none"
          stroke={spec.frame.stroke}
          strokeWidth={spec.frame.strokeWidth}
          opacity={spec.frame.opacity}
        />
        {spec.shapes.map(renderPrimitive)}
      </Svg>
      {useLarge ? (
        <SerifText
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[
            styles.coverTitle,
            {
              left: width * 0.1,
              right: width * 0.1,
              bottom: titleBottom,
              fontSize,
              lineHeight,
              color: spec.palette.ink,
            },
          ]}
        >
          {resolvedTitle}
        </SerifText>
      ) : null}
      {/* 0.5dp 外沿叠在最上层：SVG 铺满内容盒，边框必须单独覆盖才不会被盖住。 */}
      <View pointerEvents="none" style={[styles.edge, { borderRadius: radius }]} />
    </View>
  );
});

/**
 * 内缩书封：白纸外框把书封压在纸面上，是全局唯一允许投影的形态。
 *
 * 外框只做白底 + 内缩 + 圆角，不再加任何自己的描边；倾斜通过旋转外层实现。
 */
export const InsetCover = memo(function InsetCover({
  tiltDeg = 0,
  style,
  ...coverProps
}: InsetCoverProps): ReactElement {
  const radius = resolveRadius(coverProps.width) + layout.insetRimWidth;
  return (
    <View
      style={[
        styles.insetFrame,
        { borderRadius: radius },
        tiltDeg === 0 ? null : { transform: [{ rotate: `${tiltDeg}deg` }] },
        style,
      ]}
    >
      <PosterCover {...coverProps} />
    </View>
  );
});

const styles = StyleSheet.create({
  cover: {
    overflow: 'hidden',
  },
  edge: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    borderWidth: 0.5,
    borderColor: colors.coverEdge,
  },
  coverTitle: {
    position: 'absolute',
    textAlign: 'center',
    includeFontPadding: false,
  },
  insetFrame: {
    alignSelf: 'flex-start',
    backgroundColor: colors.sheet,
    padding: layout.insetRimWidth,
    ...insetCoverShadow,
  },
});
