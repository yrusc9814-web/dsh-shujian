/**
 * 书籍详情内容（Baize Folio）：白卡浮在台呢上的可复用详情页主体。
 *
 * 由 TableScreen 承载桌面姿态：顶部 FeltBar 提供返回，底部固定双操作键；
 * 主体是自由白卡（84dp 紧凑封面 + 元信息 + 三列事实）、自带纸卡的试读卡，
 * 以及其下的「章节目录」与「题包与练习」两张卡（同一 ScrollView，向下滚动浏览）。
 *
 * - 首屏（360×800 dp）保持「顶部信息卡 + 章节试读卡完整可见」的精修间距，
 *   绝不把封面放大、绝不在首屏塞入目录与题包卡；
 * - 章节点击与底部双操作都保留清晰回调；缺省回调时给友好胶囊提示；
 * - 本文件只从 theme / primitives / PosterCover / motion 取件。
 */
import { useCallback } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ArrowLeft, ChevronRight, Package, Quote } from 'lucide-react-native';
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

/** 详情页章节行（与 SQLite 查询结果同构）。 */
export interface BookDetailChapter {
  readonly id: string;
  readonly chapterIndex: number;
  readonly title: string;
  readonly paragraphCount: number;
  readonly charCount: number;
}

/** 详情页题包绑定状态。 */
export interface BookDetailPack {
  readonly packId: string;
  readonly packVersion: number | null;
  readonly questionCount: number;
  readonly cardCount: number;
}

/** 书籍详情数据：今日 / 书房 / 详情三处共用同一份书目结构。 */
export interface BookDetailItem {
  readonly bookId: string;
  readonly title: string;
  readonly author: string;
  /** 阅读进度，0..1。 */
  readonly progress: number;
  /** 一句话状态（如「读了 86 页」）。 */
  readonly caption: string;
  /** 旧字段：全书页数（保留向后兼容；真实统计优先走 `stats`）。 */
  readonly totalPages?: number;
  /** 旧字段：我的笔记数（保留向后兼容）。 */
  readonly notesCount?: number;
  /** 一句话简介。 */
  readonly intro: string;
  /** 试读节选文案。 */
  readonly excerpt: string;
  readonly hue: PosterHue;
  readonly motif: PosterMotif;
  /** 真实统计（来自 SQLite 聚合）；缺省时回落到旧字段。 */
  readonly stats?: {
    /** 已读章数（当前读到第几章，0 表示尚未开始）。 */
    readonly readChapterCount: number;
    /** 活跃章节数。 */
    readonly chapterCount: number;
    /** 已掌握题数。 */
    readonly masteredQuestionCount: number;
    /** 活跃题目数。 */
    readonly questionCount: number;
    /** 划线数。 */
    readonly highlightCount: number;
  };
  /** 章节目录（缺省或空数组时显示温和空状态）。 */
  readonly chapters?: readonly BookDetailChapter[];
  /** 题包绑定状态；null 表示尚未绑定。 */
  readonly pack?: BookDetailPack | null;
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
  /** 点击章节目录：交给阅读器（VAN-241）打开指定章。 */
  readonly onSelectChapter?: (book: BookDetailItem, chapterIndex: number) => void;
  /** 点击「绑定题包 / 更新题包」：调起 `.glint.json` 选择。 */
  readonly onRequestPack?: (book: BookDetailItem) => void;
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
  onSelectChapter,
  onRequestPack,
}: BookDetailContentProps): React.JSX.Element {
  const stats = book.stats;
  const readChapterCount = stats?.readChapterCount ?? 0;
  const chapterCount = stats?.chapterCount ?? 0;
  const mastered = stats?.masteredQuestionCount ?? 0;
  const questionCount = stats?.questionCount ?? 0;
  const highlights = stats?.highlightCount ?? book.notesCount ?? 0;
  const chapters = book.chapters ?? [];
  const pack = book.pack ?? null;

  /** 章节点击：缺省回调时只给胶囊提示，绝不让点击无响应。 */
  const handleSelectChapter = useCallback(
    (chapterIndex: number) => {
      onSelectChapter?.(book, chapterIndex);
    },
    [book, onSelectChapter],
  );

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
            {
              value: `${readChapterCount} / ${chapterCount}`,
              label: '已读章数',
            },
            {
              value: `${mastered} / ${questionCount}`,
              label: '已掌握题',
            },
            { value: `${highlights}`, label: '划线数' },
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

      {/* 首屏之外：同一 ScrollView 继续向下是章节目录与题包卡。 */}
      <FreeCard style={styles.listCard}>
        <View style={styles.cardHead}>
          <SerifText variant="sectionHead" style={styles.cardTitle}>
            章节目录
          </SerifText>
          <SansText variant="caption" style={styles.cardCaption}>
            {chapters.length === 0 ? '暂无正文' : `${chapters.length} 章`}
          </SansText>
        </View>
        <Hairline style={styles.listDivider} />
        {chapters.length === 0 ? (
          <SansText variant="meta" style={styles.emptyText}>
            这册是练习书，没有正文目录。翻到下方绑定题包，就能直接开练。
          </SansText>
        ) : (
          chapters.map((chapter, index) => (
            <View key={chapter.id}>
              {index === 0 ? null : <Hairline />}
              <Pressable
                onPress={() => {
                  handleSelectChapter(chapter.chapterIndex);
                }}
                accessibilityRole="button"
                accessibilityLabel={`第${chapter.chapterIndex + 1}章 ${chapter.title}`}
                style={({ pressed }) => [
                  styles.chapterRow,
                  pressed ? styles.pressed : null,
                ]}
              >
                <View style={styles.chapterBody}>
                  <SerifText variant="name" numberOfLines={1} style={styles.chapterTitle}>
                    {chapter.title}
                  </SerifText>
                  <SansText variant="caption" numberOfLines={1} style={styles.chapterMeta}>
                    {`${chapter.paragraphCount} 段 · ${chapter.charCount} 字`}
                  </SansText>
                </View>
                <ChevronRight size={16} strokeWidth={1.8} color={colors.ink3} />
              </Pressable>
            </View>
          ))
        )}
      </FreeCard>

      <FreeCard style={styles.packCard}>
        <View style={styles.cardHead}>
          <View style={styles.packTitleRow}>
            <Package size={16} strokeWidth={1.8} color={colors.ink} />
            <SerifText variant="sectionHead" style={styles.cardTitle}>
              题包与练习
            </SerifText>
          </View>
          <SansText variant="caption" style={styles.cardCaption}>
            {pack === null ? '未绑定' : `第 ${pack.packVersion ?? 1} 版`}
          </SansText>
        </View>
        <Hairline style={styles.listDivider} />
        {pack === null ? (
          <SansText variant="meta" style={styles.packHint}>
            尚未绑定练习题包 · 可绑定外部 `.glint.json` 自动对齐原文段落
          </SansText>
        ) : (
          <View style={styles.packStatsRow}>
            <View style={styles.packStat}>
              <SerifText variant="factFigure" style={styles.packFigure}>
                {`${pack.questionCount}`}
              </SerifText>
              <SansText variant="caption" style={styles.packStatLabel}>
                道题
              </SansText>
            </View>
            <View style={styles.packStat}>
              <SerifText variant="factFigure" style={styles.packFigure}>
                {`${pack.cardCount}`}
              </SerifText>
              <SansText variant="caption" style={styles.packStatLabel}>
                张知识卡
              </SansText>
            </View>
          </View>
        )}
        <View style={styles.packActionRow}>
          <QuietCapsule
            size="small"
            label={pack === null ? '绑定题包' : '更新题包'}
            accessibilityLabel={pack === null ? '绑定题包' : '更新题包'}
            onPress={() => {
              onRequestPack?.(book);
            }}
          />
          {pack === null ? (
            <Quote size={15} strokeWidth={1.8} color={colors.ink3} />
          ) : null}
        </View>
      </FreeCard>

      {/* 底部内容与固定双胶囊之间留出安全呼吸位（不压末行）。 */}
      <View style={styles.tailGap} />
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
  listCard: {
    marginTop: 10,
    paddingVertical: 14,
  },
  packCard: {
    marginTop: 10,
    paddingVertical: 14,
  },
  cardHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
  },
  packTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 8,
  },
  cardTitle: {
    color: colors.ink,
  },
  cardCaption: {
    color: colors.ink3,
  },
  listDivider: {
    marginVertical: 10,
  },
  emptyText: {
    color: colors.ink2,
  },
  chapterRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    paddingVertical: 8,
  },
  chapterBody: {
    flex: 1,
  },
  chapterTitle: {
    color: colors.ink,
  },
  chapterMeta: {
    marginTop: 2,
    color: colors.ink3,
  },
  pressed: {
    opacity: 0.7,
  },
  packHint: {
    color: colors.ink2,
  },
  packStatsRow: {
    flexDirection: 'row',
    columnGap: 28,
  },
  packStat: {
    minWidth: 64,
  },
  packFigure: {
    color: colors.ink,
  },
  packStatLabel: {
    marginTop: 2,
    color: colors.ink3,
  },
  packActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 12,
  },
  tailGap: {
    height: 8,
  },
});
