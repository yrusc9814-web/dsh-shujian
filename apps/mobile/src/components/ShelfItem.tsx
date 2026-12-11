/**
 * 书架条目：竖向一列「书封 + 书名 + 进度 + 说明」。
 *
 * 约定：
 * - 书封强制零内嵌文字（`showCoverTitle={false}`），书名只出现在封面下方；
 * - 整块条目即点击热区（宽约 72.5dp、高大于 120dp），天然满足 48dp 最小触控；
 * - 文字宽度锁死在书封列宽内，长书名两行截断、说明单行截断，不撑破书架网格；
 * - 纸面零阴影零描边，只有书封自带的 0.5dp 外沿。
 */
import { memo } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import type { StyleProp, ViewStyle } from 'react-native';
import type { PosterHue, PosterMotif } from '@glint/core';

import { PosterCover } from './PosterCover';
import { ProgressLine } from './primitives';
import { colors, SansText, SerifText } from '../theme';

/** 书封与书名之间的间距（dp）。 */
const COVER_TO_TITLE_GAP = 10;
/** 书名与进度条之间的间距（dp）。 */
const TITLE_TO_PROGRESS_GAP = 7;
/** 进度条与说明之间的间距（dp）。 */
const PROGRESS_TO_CAPTION_GAP = 6;

/** 书架条目入参。 */
export interface ShelfItemProps {
  readonly bookId: string;
  readonly title: string;
  /** 书封宽度（dp）；条目整体宽度由它决定。 */
  readonly coverWidth: number;
  /** 阅读进度，0..1。 */
  readonly progress: number;
  /** 说明文案（作者 / 最近阅读等），为空则不渲染。 */
  readonly caption?: string;
  readonly hue?: PosterHue;
  readonly motif?: PosterMotif;
  readonly onPress?: () => void;
  readonly style?: StyleProp<ViewStyle>;
}

/**
 * 书架条目：可点时整块是按钮，不可点时退化为普通容器。
 *
 * 文本块宽度固定为书封宽度，避免书名把相邻列顶开。
 */
export const ShelfItem = memo(function ShelfItem({
  bookId,
  title,
  coverWidth,
  progress,
  caption,
  hue,
  motif,
  onPress,
  style,
}: ShelfItemProps): ReactElement {
  const hasCaption = typeof caption === 'string' && caption.trim().length > 0;

  const content = (
    <>
      <PosterCover
        bookId={bookId}
        width={coverWidth}
        title={title}
        hue={hue}
        motif={motif}
        showCoverTitle={false}
        style={styles.coverSlot}
      />
      <SerifText variant="shelfTitle" numberOfLines={2} style={styles.title}>
        {title}
      </SerifText>
      <ProgressLine progress={progress} style={styles.progress} />
      {hasCaption ? (
        <SansText variant="caption" numberOfLines={1} style={styles.caption}>
          {caption}
        </SansText>
      ) : null}
    </>
  );

  if (onPress === undefined) {
    return <View style={[styles.item, style, { width: coverWidth }]}>{content}</View>;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      style={({ pressed }) => [
        styles.item,
        style,
        { width: coverWidth },
        pressed ? styles.pressed : null,
      ]}
    >
      {content}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  item: {
    alignSelf: 'flex-start',
    flexDirection: 'column',
    alignItems: 'stretch',
  },
  coverSlot: {
    alignSelf: 'flex-start',
  },
  pressed: {
    opacity: 0.85,
  },
  title: {
    marginTop: COVER_TO_TITLE_GAP,
    color: colors.ink,
  },
  progress: {
    marginTop: TITLE_TO_PROGRESS_GAP,
    alignSelf: 'stretch',
  },
  caption: {
    marginTop: PROGRESS_TO_CAPTION_GAP,
    color: colors.ink2,
  },
});
