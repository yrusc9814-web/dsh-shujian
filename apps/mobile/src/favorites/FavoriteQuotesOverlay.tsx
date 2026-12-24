/**
 * 「我的收藏金句本」全屏覆盖层（VAN-247）。
 *
 * 结构：
 * - `SheetLedScreen` + `SheetBar`：左返回圆键、标题与总条数标签；
 * - 顶部横向筛选：`全部 (N)` + 每本书 `《书名》 (n)`，切换只在内存过滤，绝不重新查库；
 * - 卡片列表：每张 `WashWell` 内是眉题 / 衬线金句原文 / 我的感悟 / AI 伴读，
 *   底部两枚**并列**的独立胶囊（跳原文查阅、取消收藏），卡片本身不可点，
 *   杜绝 Pressable 嵌套；
 * - 取消收藏：`setHighlightFavorite(isFavorite: false)` 只翻收藏位（**绝不软删
 *   划线**，用户批注与 AI 伴读 100% 保留），成功后从本地 state 移除并通知宿主
 *   刷新今日页计数；失败只弹温和胶囊，不抛异常；`updated === false`（幂等无变化）
 *   同样视为成功，保证幂等；
 * - 章节改写后转入历史汇总的收藏金句（`anchored === false`）禁用「跳原文查阅」，
 *   并显示温和标记「原文已更新 · 历史收藏」，绝不跳到错位的新正文；
 * - 空 / 加载 / 读取失败三态各有独立文案，失败可原地重试。
 *
 * 视觉红线：零阴影 / 零渐变 / 零模糊；圆角只用 `radii.well` 且不跨态增删
 * `borderWidth`；用户与 AI 自由文本一律 `<SansText>`（可能含生僻字），
 * 金句原文 `<SerifText>` 且不传字重 / 字体族 / 斜体。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { ArrowLeft, BookmarkX } from 'lucide-react-native';

import {
  Chip,
  KeyCapsule,
  QuietCapsule,
  RoundKey,
  SheetBar,
  SheetLedScreen,
  WashWell,
  showPillToast,
} from '../components';
import { colors, layout, radii, SansText, SerifText } from '../theme';
import { localDateOf } from '../db/checkin-store';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import { listBookFavoriteHighlights, setHighlightFavorite } from '../db/highlight-store';
import type { FavoriteHighlightRecord } from '../db/highlight-store';
import type { SqliteDriver } from '../db/driver';
import {
  buildFavoriteBookFilters,
  canOpenFavoriteSource,
  favoriteCountLabel,
  favoriteDetachedLabel,
  favoriteEmptyCopy,
  favoriteQuoteEyebrow,
  favoriteShareLabel,
  filterFavoriteQuotes,
  splitFavoriteNotes,
} from './view-model';

/** 收藏金句本的宿主契约。 */
export interface FavoriteQuotesOverlayProps {
  readonly onClose: () => void;
  /** 打开只读原文查阅（evidence_preview）：从阅读器返回后金句本仍保持打开。 */
  readonly onOpenSource: (target: {
    readonly bookId: string;
    readonly chapterIndex: number;
    readonly paragraphIndex: number;
    readonly quote: string;
    readonly returnLabel: string;
  }) => void;
  /** 数据变化（取消收藏）后通知宿主刷新今日页计数。 */
  readonly onFavoritesChanged?: () => void;
}

type LoadStatus = 'loading' | 'ready' | 'error';

/** 取驱动：优先单例，未初始化完成则回落 `initMobileLocalDatabase()`；失败返回 null。 */
async function resolveFavoritesDriver(): Promise<SqliteDriver | null> {
  const existing = getMobileDatabase();
  if (existing !== null) {
    return existing;
  }
  const init = await initMobileLocalDatabase();
  return init.ok ? init.driver : null;
}

/** 单张金句卡的唯一键文案：供两枚操作按钮的无障碍标签复用，避免「取消收藏」重名。 */
function cardTargetLabel(item: FavoriteHighlightRecord): string {
  return `《${item.bookTitle}》第 ${item.chapterIndex + 1} 章`;
}

/** 收藏金句卡：眉题 + 原文 + 我的感悟 / AI 伴读 + 两枚并列操作。 */
function FavoriteQuoteCard({
  item,
  deleting,
  onOpen,
  onRemove,
}: {
  readonly item: FavoriteHighlightRecord;
  readonly deleting: boolean;
  readonly onOpen: (item: FavoriteHighlightRecord) => void;
  readonly onRemove: (item: FavoriteHighlightRecord) => void;
}): ReactElement {
  const notes = splitFavoriteNotes(item.notes);
  const openable = canOpenFavoriteSource(item);
  return (
    <WashWell style={styles.card}>
      <SansText variant="eyebrow" numberOfLines={1} style={styles.cardEyebrow}>
        {favoriteQuoteEyebrow(item)}
      </SansText>
      <SerifText style={styles.cardQuote}>{item.quote}</SerifText>
      {notes.user === null ? null : (
        <SansText variant="body" style={styles.noteBody}>
          <SansText variant="meta" style={styles.noteLabel}>
            我的感悟{' '}
          </SansText>
          {notes.user}
        </SansText>
      )}
      {notes.ai === null ? null : (
        <SansText variant="meta" style={styles.noteAi}>
          <SansText variant="meta" style={styles.noteLabel}>
            AI 伴读{' '}
          </SansText>
          {notes.ai}
        </SansText>
      )}
      <View style={styles.cardActions}>
        <KeyCapsule
          size="small"
          label="跳原文查阅"
          disabled={!openable}
          accessibilityLabel={
            openable ? `跳原文查阅：${cardTargetLabel(item)}` : `原文位置已失效：${cardTargetLabel(item)}`
          }
          onPress={() => {
            onOpen(item);
          }}
        />
        <Pressable
          onPress={
            deleting
              ? undefined
              : () => {
                  onRemove(item);
                }
          }
          disabled={deleting}
          accessibilityRole="button"
          accessibilityLabel={`取消收藏：${cardTargetLabel(item)}`}
          accessibilityState={{ disabled: deleting }}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={({ pressed }) => [
            styles.cancelButton,
            deleting
              ? styles.cancelButtonDisabled
              : pressed
                ? styles.cancelButtonPressed
                : null,
          ]}
        >
          <SansText style={styles.cancelButtonLabel}>取消收藏</SansText>
        </Pressable>
      </View>
      {/* 共享状态写明「仅自己可见 / 已共享给书友」：取消收藏不会收回共享，这里不让用户猜。 */}
      <SansText variant="meta" style={styles.shareTag}>
        {favoriteShareLabel(item.sharedToClub)}
      </SansText>
      {item.anchored ? null : (
        <SansText variant="meta" style={styles.detachedTag}>
          {favoriteDetachedLabel()}
        </SansText>
      )}
    </WashWell>
  );
}

/** 全屏覆盖层：挂载时读一次全库收藏，之后只在内存里筛选 / 移除。 */
export function FavoriteQuotesOverlay({
  onClose,
  onOpenSource,
  onFavoritesChanged,
}: FavoriteQuotesOverlayProps): ReactElement {
  const [items, setItems] = useState<readonly FavoriteHighlightRecord[]>([]);
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);
  /** 在途软删的卡片 id：只禁用它自己的按钮，其它卡片照常可点。 */
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());

  const mountedRef = useRef(true);
  const loadTokenRef = useRef(0);
  /** 取消收藏权锁（按 id）：同一张卡连点只发一笔状态切换，`updated === false` 也视为成功。 */
  const deleteInFlightRef = useRef<Set<string>>(new Set());
  const favoritesChangedRef = useRef(onFavoritesChanged);

  useEffect(() => {
    favoritesChangedRef.current = onFavoritesChanged;
  }, [onFavoritesChanged]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const token = loadTokenRef.current + 1;
    loadTokenRef.current = token;
    setStatus('loading');
    try {
      const driver = await resolveFavoritesDriver();
      if (!mountedRef.current || token !== loadTokenRef.current) {
        return;
      }
      if (driver === null) {
        setStatus('error');
        return;
      }
      const list = await listBookFavoriteHighlights(driver);
      if (!mountedRef.current || token !== loadTokenRef.current) {
        return;
      }
      setItems(list);
      setStatus('ready');
    } catch {
      if (!mountedRef.current || token !== loadTokenRef.current) {
        return;
      }
      setStatus('error');
    }
  }, []);

  // 挂载时读一次；筛选切换绝不重新查库。
  useEffect(() => {
    void load();
  }, [load]);

  const filters = useMemo(() => buildFavoriteBookFilters(items), [items]);
  // 选中书被删空时自然回落「全部」：派生选中态，不额外 setState。
  const activeBookId =
    selectedBookId !== null && filters.some((filter) => filter.bookId === selectedBookId)
      ? selectedBookId
      : null;
  const visibleItems = useMemo(
    () => filterFavoriteQuotes(items, activeBookId),
    [items, activeBookId],
  );

  const handleOpen = useCallback(
    (item: FavoriteHighlightRecord): void => {
      if (!canOpenFavoriteSource(item)) {
        return;
      }
      onOpenSource({
        bookId: item.bookId,
        chapterIndex: item.chapterIndex,
        paragraphIndex: item.paragraphIndex,
        quote: item.quote,
        returnLabel: '返回我的金句',
      });
    },
    [onOpenSource],
  );

  const handleRemove = useCallback((item: FavoriteHighlightRecord): void => {
    if (deleteInFlightRef.current.has(item.id)) {
      return;
    }
    deleteInFlightRef.current.add(item.id);
    setDeletingIds((previous) => new Set(previous).add(item.id));
    void (async (): Promise<void> => {
      try {
        const driver = await resolveFavoritesDriver();
        if (driver === null) {
          throw new Error('local database unavailable');
        }
        // 乐观更新：等待事务结果再改本地 state；`updated === false`（幂等无变化）也视为成功。
        await setHighlightFavorite(driver, {
          highlightId: item.id,
          isFavorite: false,
          localDate: localDateOf(),
        });
        if (!mountedRef.current) {
          return;
        }
        setItems((previous) => previous.filter((entry) => entry.id !== item.id));
        favoritesChangedRef.current?.();
      } catch {
        if (mountedRef.current) {
          showPillToast({ message: '没能取消收藏，请稍后再试', kind: 'poke' });
        }
      } finally {
        deleteInFlightRef.current.delete(item.id);
        if (mountedRef.current) {
          setDeletingIds((previous) => {
            const next = new Set(previous);
            next.delete(item.id);
            return next;
          });
        }
      }
    })();
  }, []);

  const total = items.length;

  return (
    <SheetLedScreen
      statusBarStyle={null}
      sheetBar={
        <SheetBar
          title="我的金句"
          mark={<RoundKey icon={ArrowLeft} accessibilityLabel="关闭我的金句" onPress={onClose} />}
          trailing={<SansText variant="meta">{favoriteCountLabel(total)}</SansText>}
        />
      }
    >
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={
          status === 'ready' && items.length > 0
            ? styles.scrollBody
            : [styles.scrollBody, styles.centeredContent]
        }
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {status === 'loading' ? (
          <SansText variant="meta" style={styles.centeredText}>
            正在读取我的金句…
          </SansText>
        ) : status === 'error' ? (
          <View style={styles.centeredBlock}>
            <SansText variant="meta" style={styles.centeredText}>
              我的金句暂时读不出来，稍后再试
            </SansText>
            <QuietCapsule
              size="small"
              label="重试"
              style={styles.retry}
              onPress={() => {
                void load();
              }}
            />
          </View>
        ) : items.length === 0 ? (
          <View style={styles.centeredBlock}>
            <BookmarkX size={30} strokeWidth={1.6} color={colors.ink3} />
            <SansText variant="meta" style={[styles.centeredText, styles.emptyCopy]}>
              {favoriteEmptyCopy()}
            </SansText>
          </View>
        ) : (
          <>
            <View style={styles.filterRow}>
              <ScrollView
                horizontal
                keyboardShouldPersistTaps="handled"
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.filterContent}
              >
                <Chip
                  label={`全部 (${total})`}
                  selected={activeBookId === null}
                  onPress={() => {
                    setSelectedBookId(null);
                  }}
                />
                {filters.map((filter) => (
                  <Chip
                    key={filter.bookId}
                    label={`《${filter.title}》 (${filter.count})`}
                    selected={activeBookId === filter.bookId}
                    onPress={() => {
                      setSelectedBookId(filter.bookId);
                    }}
                  />
                ))}
              </ScrollView>
            </View>

            {visibleItems.map((item) => (
              <FavoriteQuoteCard
                key={item.id}
                item={item}
                // 只禁用自身在途的卡片：软删是逐条事务，别的卡片仍可立即取消收藏。
                deleting={deletingIds.has(item.id)}
                onOpen={handleOpen}
                onRemove={handleRemove}
              />
            ))}
          </>
        )}
      </ScrollView>
    </SheetLedScreen>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  scrollBody: {
    paddingBottom: 24,
  },
  filterRow: {
    marginBottom: 14,
  },
  filterContent: {
    columnGap: 8,
  },
  card: {
    marginBottom: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  cardEyebrow: {
    color: colors.ink3,
  },
  cardQuote: {
    marginTop: 6,
    fontSize: 17,
    lineHeight: 24,
    color: colors.ink,
  },
  noteLabel: {
    color: colors.ink3,
  },
  noteBody: {
    marginTop: 10,
    color: colors.ink2,
  },
  noteAi: {
    marginTop: 8,
    color: colors.ink2,
  },
  cardActions: {
    marginTop: 12,
    flexDirection: 'row',
    columnGap: 10,
  },
  cancelButton: {
    height: layout.smallCapsuleHeight,
    minWidth: 48,
    paddingHorizontal: 17,
    borderRadius: radii.full,
    backgroundColor: colors.sheet,
    borderWidth: 1,
    borderColor: colors.hairline,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancelButtonPressed: {
    opacity: 0.7,
  },
  cancelButtonDisabled: {
    opacity: 0.4,
  },
  cancelButtonLabel: {
    fontSize: 13.5,
    lineHeight: 18,
    fontWeight: '600',
    color: colors.ink2,
  },
  shareTag: {
    marginTop: 8,
    color: colors.ink3,
  },
  detachedTag: {
    marginTop: 8,
    color: colors.ink3,
  },
  centeredContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  centeredBlock: {
    alignItems: 'center',
  },
  centeredText: {
    color: colors.ink2,
    textAlign: 'center',
  },
  emptyCopy: {
    marginTop: 10,
  },
  retry: {
    marginTop: 12,
  },
});
