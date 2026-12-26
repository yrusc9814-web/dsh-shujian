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
import { useCallback, useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { ArrowLeft, Package, Quote } from 'lucide-react-native';
import type { PosterHue, PosterMotif } from '@glint/core';

import type { BookRemovalPreview } from '../library/types';
import type { ReaderPaperKey } from '../theme';
import { colors, radii, SansText, SerifText } from '../theme';
import {
  CheckRing,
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
  /** 点击移除入口：读取移除预览（永久删除 / 从本机移除、划线计数）。 */
  readonly onPreviewBookRemoval?: () => Promise<BookRemovalPreview | null>;
  /**
   * 二次确认后执行移除：`true` 表示成功（宿主负责关闭详情并 toast）；
   * 返回 `false` 或抛异常时留在详情页，由本组件给出失败提示。
   */
  readonly onDeleteBook?: (options: { unshareClubHighlights?: boolean }) => Promise<boolean>;
}

/**
 * 详情页移除二次确认文案（标题 / 正文 / 主键 / 可选的取消书院共享开关）。
 *
 * 由 DB 预览的 `mode` 分流：
 * - `permanent`（纯本地内容书）：明确清除正文、进度与划线，历史打卡 / 对练 / 积分不受影响；
 * - `remove_local`（题包 / 书包）：只清本机正文与复用空间，保留已同步进度、划线与书院共享，
 *   以后重新下载即可恢复；
 * - 仅当 `sharedHighlightCount > 0` 时给出默认关闭的「同时取消书院共享」选项。
 */
export interface BookRemovalConfirmCopy {
  readonly title: string;
  readonly body: string;
  /** 确认主键在非进行态的文案。 */
  readonly confirmLabel: string;
  /** 「同时取消书院共享」选项文案；没有共享划线时为 null（不渲染）。 */
  readonly sharedToggleLabel: string | null;
}

/** 按 DB 移除预览生成二次确认文案（纯函数）。 */
export function buildBookRemovalConfirmCopy(
  preview: BookRemovalPreview,
): BookRemovalConfirmCopy {
  const permanent = preview.mode === 'permanent';
  const normalizeCount = (value: number): number =>
    Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const highlightCount = normalizeCount(preview.highlightCount);
  const sharedCount = normalizeCount(preview.sharedHighlightCount);
  const sharedToggleLabel =
    sharedCount > 0
      ? `同时取消书院共享（共 ${sharedCount} 条，保留个人私人批注）`
      : null;
  if (permanent) {
    return {
      title: `永久删除《${preview.title}》？`,
      body: `将清除本书正文、阅读进度及 ${highlightCount} 条划线与想法，释放可复用空间。历史打卡、对练复盘与已获积分不受影响。`,
      confirmLabel: '永久删除',
      sharedToggleLabel,
    };
  }
  return {
    title: `从本机移除《${preview.title}》？`,
    body: '将清空本机正文，释放可复用空间。本书会从书架、训练场与金句本移除。已同步的阅读进度、划线与书院共享会保留，日后重新下载即可恢复。',
    confirmLabel: '从本机移除',
    sharedToggleLabel,
  };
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
  onPreviewBookRemoval,
  onDeleteBook,
}: BookDetailContentProps): React.JSX.Element {
  const stats = book.stats;
  const readChapterCount = stats?.readChapterCount ?? 0;
  const chapterCount = stats?.chapterCount ?? 0;
  const mastered = stats?.masteredQuestionCount ?? 0;
  const questionCount = stats?.questionCount ?? 0;
  const highlights = stats?.highlightCount ?? book.notesCount ?? 0;
  const chapters = book.chapters ?? [];
  const pack = book.pack ?? null;

  /** 移除二次确认：仅在本页题包卡下方原地展开，不弹新层、不嵌套 Pressable。 */
  const [removalPreview, setRemovalPreview] = useState<BookRemovalPreview | null>(null);
  const [removalLoading, setRemovalLoading] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [unshareClubHighlights, setUnshareClubHighlights] = useState(false);
  const [removalMessage, setRemovalMessage] = useState<string | null>(null);
  /** 同步占位：双击确认 / 连点入口在重渲染前就能拦住（防重复）。 */
  const removalLoadingRef = useRef(false);
  const removingRef = useRef(false);
  const previewRequestRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切换详情书时复位移除确认态，避免把上一本书的预览 / 勾选带到新书。
  useEffect(() => {
    previewRequestRef.current += 1;
    removalLoadingRef.current = false;
    removingRef.current = false;
    setRemovalPreview(null);
    setRemovalLoading(false);
    setRemoving(false);
    setUnshareClubHighlights(false);
    setRemovalMessage(null);
  }, [book.bookId]);

  /** 点移除入口：读取预览后原地展开二次确认；已展开时再点收起。 */
  const handleRequestRemoval = useCallback(async () => {
    if (removalLoadingRef.current || removingRef.current) {
      return;
    }
    if (removalPreview !== null) {
      setRemovalPreview(null);
      setUnshareClubHighlights(false);
      setRemovalMessage(null);
      return;
    }
    if (onPreviewBookRemoval === undefined) {
      setRemovalMessage('当前暂时无法移除这本书，请稍后再试');
      return;
    }
    removalLoadingRef.current = true;
    setRemovalLoading(true);
    setRemovalMessage(null);
    const requestId = previewRequestRef.current + 1;
    previewRequestRef.current = requestId;
    try {
      const preview = await onPreviewBookRemoval();
      if (!mountedRef.current || previewRequestRef.current !== requestId) {
        return;
      }
      if (preview === null || preview.bookId !== book.bookId) {
        setRemovalPreview(null);
        setRemovalMessage('暂时无法读取这本书的移除信息，请稍后再试');
        return;
      }
      setRemovalPreview(preview);
      setUnshareClubHighlights(false);
    } catch {
      if (!mountedRef.current || previewRequestRef.current !== requestId) {
        return;
      }
      setRemovalPreview(null);
      setRemovalMessage('暂时无法读取这本书的移除信息，请稍后再试');
    } finally {
      if (previewRequestRef.current === requestId) {
        removalLoadingRef.current = false;
        if (mountedRef.current) {
          setRemovalLoading(false);
        }
      }
    }
  }, [book.bookId, onPreviewBookRemoval, removalPreview]);

  /** 二次确认：防重复提交；失败（false / 异常）留详情并给可读提示。 */
  const handleConfirmRemoval = useCallback(async () => {
    if (removingRef.current || removalPreview === null) {
      return;
    }
    if (onDeleteBook === undefined) {
      setRemovalMessage('当前暂时无法移除这本书，请稍后再试');
      return;
    }
    removingRef.current = true;
    setRemoving(true);
    setRemovalMessage(null);
    try {
      const deleted = await onDeleteBook({ unshareClubHighlights });
      if (!mountedRef.current) {
        return;
      }
      if (deleted) {
        // 成功由宿主关闭详情并 toast；若宿主仍保留页面，收起确认区防止重复提交。
        setRemovalPreview(null);
        setUnshareClubHighlights(false);
        return;
      }
      setRemovalMessage('这本书没有移除成功，请稍后再试');
    } catch {
      if (!mountedRef.current) {
        return;
      }
      setRemovalMessage('这本书没有移除成功，请稍后再试');
    } finally {
      removingRef.current = false;
      if (mountedRef.current) {
        setRemoving(false);
      }
    }
  }, [onDeleteBook, removalPreview, unshareClubHighlights]);

  const removalCopy =
    removalPreview === null ? null : buildBookRemovalConfirmCopy(removalPreview);
  const removalConfirmDisabled = removing || onDeleteBook === undefined;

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
            <SansText variant="body" numberOfLines={2} style={styles.intro}>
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
            尚未绑定练习题包 · 绑定后即可开启这本书的知识卡与小测。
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

      {/* 题包卡下方尾部留白之前：唯一的移除入口 + 原地展开的二次确认（卡片为兄弟节点，无嵌套 Pressable）。 */}
      <View style={styles.removalSection}>
        <Pressable
          onPress={() => {
            void handleRequestRemoval();
          }}
          disabled={removalLoading || removing}
          accessibilityRole="button"
          accessibilityLabel="移除这本书"
          accessibilityState={{ disabled: removalLoading || removing }}
          style={({ pressed }) => [
            styles.removalEntry,
            pressed ? styles.pressed : null,
            removalLoading || removing ? styles.removalEntryDisabled : null,
          ]}
        >
          <SansText variant="body" style={styles.removalEntryLabel}>
            {removalLoading ? '正在读取移除信息…' : '移除这本书…'}
          </SansText>
        </Pressable>
        {removalMessage !== null && removalCopy === null ? (
          <SansText variant="body" style={styles.removalEntryHint}>
            {removalMessage}
          </SansText>
        ) : null}
      </View>

      {removalPreview !== null && removalCopy !== null ? (
        <FreeCard style={styles.removalCard}>
          <SerifText variant="sectionHead" style={styles.removalTitle}>
            {removalCopy.title}
          </SerifText>
          <SansText variant="body" style={styles.removalBody}>
            {removalCopy.body}
          </SansText>
          {removalCopy.sharedToggleLabel !== null ? (
            <Pressable
              onPress={() => {
                setUnshareClubHighlights((previous) => !previous);
              }}
              disabled={removing}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: unshareClubHighlights, disabled: removing }}
              accessibilityLabel={removalCopy.sharedToggleLabel}
              style={({ pressed }) => [
                styles.removalOption,
                pressed ? styles.pressed : null,
              ]}
            >
              <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                <CheckRing
                  checked={unshareClubHighlights}
                  accessibilityLabel={removalCopy.sharedToggleLabel}
                  disabled={removing}
                />
              </View>
              <SansText variant="meta" style={styles.removalOptionText}>
                {removalCopy.sharedToggleLabel}
              </SansText>
            </Pressable>
          ) : null}
          {removalMessage !== null ? (
            <SansText variant="body" style={styles.removalHint}>
              {removalMessage}
            </SansText>
          ) : null}
          <View style={styles.removalActions}>
            <QuietCapsule
              size="small"
              style={styles.removalButton}
              label="先不移除"
              onPress={() => {
                if (removingRef.current) {
                  return;
                }
                setRemovalPreview(null);
                setUnshareClubHighlights(false);
                setRemovalMessage(null);
              }}
              disabled={removing}
            />
            <Pressable
              onPress={() => {
                void handleConfirmRemoval();
              }}
              disabled={removalConfirmDisabled}
              accessibilityRole="button"
              accessibilityState={{ disabled: removalConfirmDisabled }}
              style={({ pressed }) => [
                styles.removalConfirmButton,
                pressed ? styles.pressed : null,
                removalConfirmDisabled ? styles.removalConfirmDisabled : null,
              ]}
            >
              <SansText variant="meta" style={styles.removalConfirmLabel}>
                {removing ? '正在处理…' : removalCopy.confirmLabel}
              </SansText>
            </Pressable>
          </View>
        </FreeCard>
      ) : null}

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
    rowGap: 4,
  },
  title: {
    color: colors.ink,
  },
  meta: {
    color: colors.ink2,
  },
  intro: {
    color: colors.ink2,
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
  removalSection: {
    marginTop: 10,
    marginHorizontal: 16,
    alignItems: 'center',
  },
  removalEntry: {
    minHeight: 48,
    alignSelf: 'stretch',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  removalEntryLabel: {
    color: colors.onBaize2,
  },
  removalEntryHint: {
    marginTop: 8,
    fontWeight: '500',
    color: colors.onBaize,
  },
  removalEntryDisabled: {
    opacity: 0.5,
  },
  removalCard: {
    marginTop: 10,
    paddingVertical: 14,
  },
  removalTitle: {
    color: colors.ink,
  },
  removalBody: {
    marginTop: 8,
    color: colors.ink2,
  },
  removalOption: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    columnGap: 10,
    marginTop: 10,
  },
  removalOptionText: {
    flex: 1,
    color: colors.ink,
  },
  removalHint: {
    marginTop: 8,
    fontWeight: '500',
    color: colors.warning,
  },
  removalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    columnGap: 10,
    marginTop: 14,
  },
  removalButton: {
    minHeight: 48,
  },
  removalConfirmButton: {
    minHeight: 48,
    paddingHorizontal: 18,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radii.full,
    borderWidth: 1,
    borderColor: colors.warning,
    backgroundColor: colors.sheet,
  },
  removalConfirmLabel: {
    color: colors.warning,
    fontWeight: '600',
  },
  removalConfirmDisabled: {
    opacity: 0.5,
  },
  tailGap: {
    height: 8,
  },
});
