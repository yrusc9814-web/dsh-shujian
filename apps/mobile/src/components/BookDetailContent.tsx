/**
 * 书籍详情内容（Baize Folio）：白卡浮在台呢上的可复用详情页主体。
 *
 * 由 TableScreen 承载桌面姿态：顶部 FeltBar 提供返回，底部固定双操作键；
 * 主体是自由白卡（封面 + 元信息 + 三列事实）与自带纸卡的试读卡。
 * M3 `/book/[id]` 路由可零改写复用本组件；本文件只从 theme / primitives /
 * PosterCover / motion 取件，不直连任何内部实现。
 */
import { StyleSheet, View } from 'react-native';
import { ArrowLeft } from 'lucide-react-native';
import type { PosterHue, PosterMotif } from '@glint/core';

import type { ReaderPaperKey } from '../theme';
import { colors, SansText, SerifText } from '../theme';
import {
  FactTrio,
  FeltBar,
  FreeCard,
  Hairline,
  KeyCapsule,
  QuietCapsule,
  RoundKey,
  TableScreen,
} from './primitives';
import { PosterCover } from './PosterCover';
import { InkDropThemeFlip } from './motion';

/** 书籍详情数据：今日 / 书房 / 详情三处共用同一份书目结构。 */
export interface BookDetailItem {
  readonly bookId: string;
  readonly title: string;
  readonly author: string;
  /** 阅读进度，0..1。 */
  readonly progress: number;
  /** 一句话状态（如「读了 86 页」）。 */
  readonly caption: string;
  readonly totalPages: number;
  readonly notesCount: number;
  /** 一句话简介。 */
  readonly intro: string;
  /** 试读节选文案。 */
  readonly excerpt: string;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
}

/** BookDetailContent 的 props。 */
export interface BookDetailContentProps {
  readonly book: BookDetailItem;
  readonly onBack: () => void;
  /** 底部主键「继续阅读」：缺省时仍展示但只做无操作。 */
  readonly onStartReading?: (book: BookDetailItem) => void;
  /** 底部次键「直接刷题」：缺省时仍展示但只做无操作。 */
  readonly onStartPractice?: (book: BookDetailItem) => void;
  /** 试读卡切纸色时回调（只影响这张试读卡的局部纸色）。 */
  readonly onPaperThemeChange?: (key: ReaderPaperKey) => void;
}

/**
 * 书籍详情内容主体。
 *
 * 约定：宿主自管状态栏（本组件不渲染 StatusBar）；详情覆盖层会盖住底栏，
 * 因此底部留白沿用默认安全区（底部胶囊绝不压系统手势条）；
 * 试读卡自带纸卡，外层绝不再包任何带纸色的容器。
 */
export function BookDetailContent({
  book,
  onBack,
  onStartReading,
  onStartPractice,
  onPaperThemeChange,
}: BookDetailContentProps): React.JSX.Element {
  return (
    <TableScreen
      statusBarStyle={null}
      bar={
        <FeltBar
          left={
            <RoundKey
              icon={ArrowLeft}
              surface="felt"
              accessibilityLabel="返回书房"
              onPress={onBack}
            />
          }
          label="书籍详情"
        />
      }
      bottomPanel={
        // KeyCapsule 是 stretch 高度，必须用纵向堆叠而非单个容器。
        <View style={styles.actions}>
          <KeyCapsule
            label="继续阅读"
            onPress={() => {
              onStartReading?.(book);
            }}
          />
          <QuietCapsule
            label="直接刷题"
            onPress={() => {
              onStartPractice?.(book);
            }}
          />
        </View>
      }
    >
      <FreeCard style={styles.heroCard}>
        <View style={styles.topRow}>
          <PosterCover
            bookId={book.bookId}
            width={84}
            hue={book.hue}
            motif={book.motif}
            showCoverTitle={false}
            accessibilityLabel={`书封：${book.title}`}
          />
          <View style={styles.topBody}>
            <SerifText variant="sectionHead" numberOfLines={2} style={styles.title}>
              {book.title}
            </SerifText>
            <SansText variant="meta" numberOfLines={1} style={styles.meta}>
              {`${book.author} · ${book.caption}`}
            </SansText>
            <SansText variant="meta" numberOfLines={3} style={styles.intro}>
              {book.intro}
            </SansText>
          </View>
        </View>
        <Hairline style={styles.cardDivider} />
        <FactTrio
          items={[
            { value: `${book.totalPages}`, label: '全书页数' },
            { value: `${Math.round(book.progress * 100)}%`, label: '当前进度' },
            { value: `${book.notesCount}`, label: '我的笔记' },
          ]}
        />
      </FreeCard>
      <FreeCard style={styles.readerCard}>
        <InkDropThemeFlip
          eyebrow="章节试读"
          chapterTitle={book.title}
          excerpt={book.excerpt}
          source={`${book.author} · 节选`}
          initialThemeKey="white"
          onThemeChange={onPaperThemeChange}
        />
      </FreeCard>
    </TableScreen>
  );
}

const styles = StyleSheet.create({
  actions: {
    rowGap: 8,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 14,
  },
  topBody: {
    flex: 1,
    rowGap: 6,
  },
  title: {
    color: colors.ink,
  },
  meta: {
    color: colors.ink2,
  },
  intro: {
    color: colors.ink3,
  },
  cardDivider: {
    marginVertical: 10,
  },
  /** 顶部书籍信息卡：收回 8dp 纵向留白，给首屏试读卡腾出空间。 */
  heroCard: {
    paddingVertical: 14,
  },
  readerCard: {
    marginTop: 10,
    paddingVertical: 14,
  },
});
