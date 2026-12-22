/**
 * 五槽位底栏（Baize Folio）：今日 / 书房 / 新建 / 训练 / 书院。
 *
 * 约定：
 * - 纸面或台呢两种底色，只有一条 hairline 上沿，零阴影零模糊零胶囊底块；
 * - 五个槽位等宽，每槽至少 58dp 高、约 72dp 宽，触控热区天然达标；
 * - 激活态只靠图标线宽与文字字重区分，不加背景块、不加指示条；
 * - 新建槽位是一条 42dp 圆环，只触发新建，不参与选中切换。
 */
import { useCallback } from 'react';
import type { ReactElement } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { BookCheck, BookOpen, Plus, Sun, Users } from 'lucide-react-native';
import type { LucideIcon } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors, layout, radii, SansText } from '../theme';

/** 底栏槽位键：新建是动作，不是可停留的页签。 */
export type BaizeTabKey = 'today' | 'library' | 'create' | 'practice' | 'club';

/** 可停留页签键：从全部槽位里去掉新建。 */
export type BaizeTabSlotKey = Exclude<BaizeTabKey, 'create'>;

/** 一条槽位定义：新建槽位没有标签。 */
interface BaizeTabDefinition {
  readonly key: BaizeTabKey;
  readonly label?: string;
  readonly icon: LucideIcon;
}

/** 固定顺序的五个槽位：今日 → 书房 → 新建 → 训练 → 书院。 */
const TABS: readonly BaizeTabDefinition[] = [
  { key: 'today', label: '今日', icon: Sun },
  { key: 'library', label: '书房', icon: BookOpen },
  { key: 'create', icon: Plus },
  { key: 'practice', label: '练习', icon: BookCheck },
  { key: 'club', label: '书院', icon: Users },
];

/** 图标尺寸（dp）。 */
const ICON_SIZE = 20;
/** 图标与标签之间的间距（dp）。 */
const ICON_TO_LABEL_GAP = 4;
/** 激活态图标线宽。 */
const ICON_STROKE_ACTIVE = 2.4;
/** 未激活图标线宽。 */
const ICON_STROKE_IDLE = 1.8;
/** 新建圆环直径（dp）。 */
const CREATE_RING_SIZE = 42;
/** 新建圆环线宽（dp）。 */
const CREATE_RING_BORDER = 1.2;
/** 新建图标尺寸（dp）。 */
const CREATE_ICON_SIZE = 18;
/** 未读圆点直径（dp）。 */
const UNREAD_DOT_SIZE = 8;
/** 未读圆点外圈宽度（dp），用于把圆点与图标底色分开。 */
const UNREAD_DOT_RING = 1.5;
/** 书院有未读时对读屏器播报的完整标签。 */
const CLUB_UNREAD_LABEL = '书院，有未读';

/** 底栏入参。 */
export interface BaizeTabBarProps {
  readonly activeTab: BaizeTabSlotKey;
  readonly onSelectTab: (tab: BaizeTabSlotKey) => void;
  readonly onPressCreate: () => void;
  /** 书院是否有未读：true 时图标右上角出现 indigo 圆点。 */
  readonly clubUnread?: boolean;
  /** 底色变体，默认纸面白底。 */
  readonly variant?: 'light' | 'dark';
  /** 覆盖安全区下内边距，便于展台模拟 48dp 三键导航。 */
  readonly bottomInsetOverride?: number;
}

/**
 * 五槽位底栏。
 *
 * 普通槽位是 `tab` 角色并按选中态暴露状态；新建槽位是 `button`，
 * 点击只上报新建动作，不改变当前选中的页签。
 */
export function BaizeTabBar({
  activeTab,
  onSelectTab,
  onPressCreate,
  clubUnread = false,
  variant = 'light',
  bottomInsetOverride,
}: BaizeTabBarProps): ReactElement {
  const insets = useSafeAreaInsets();
  const bottomInset = bottomInsetOverride ?? insets.bottom;
  const isDark = variant === 'dark';

  const activeColor = isDark ? colors.onBaize : colors.ink;
  const idleColor = isDark ? colors.onBaize3 : colors.ink3;
  const barColor = isDark ? colors.baizeDeep : colors.sheet;
  const hairlineColor = isDark ? colors.baizeHairline : colors.hairline;
  const ringColor = isDark ? colors.baizePlusRing : colors.hairline;
  const dotRingColor = isDark ? colors.baizeDeep : colors.sheet;

  const handlePressCreate = useCallback(() => {
    onPressCreate();
  }, [onPressCreate]);

  const handleSelectTab = useCallback(
    (tab: BaizeTabSlotKey) => {
      onSelectTab(tab);
    },
    [onSelectTab],
  );

  return (
    <View
      style={[
        styles.bar,
        {
          height: layout.tabBarHeight + bottomInset,
          paddingBottom: bottomInset,
          backgroundColor: barColor,
          borderTopColor: hairlineColor,
        },
      ]}
    >
      {TABS.map((tab) => {
        const key = tab.key;
        if (key === 'create') {
          return (
            <Pressable
              key={tab.key}
              accessibilityRole="button"
              accessibilityLabel="新建"
              onPress={handlePressCreate}
              style={styles.slot}
            >
              <View
                style={[
                  styles.createRing,
                  {
                    borderColor: ringColor,
                  },
                ]}
              >
                <Plus
                  size={CREATE_ICON_SIZE}
                  color={isDark ? colors.onBaize : colors.ink}
                  strokeWidth={ICON_STROKE_IDLE}
                />
              </View>
            </Pressable>
          );
        }

        const selected = key === activeTab;
        const label = tab.label ?? '';
        const tone = selected ? activeColor : idleColor;
        const isClub = key === 'club';
        const showsUnread = isClub && clubUnread;
        const Icon = tab.icon;

        return (
          <Pressable
            key={key}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            accessibilityLabel={showsUnread ? CLUB_UNREAD_LABEL : label}
            onPress={() => handleSelectTab(key)}
            style={styles.slot}
          >
            <View style={styles.iconWell}>
              <Icon
                size={ICON_SIZE}
                color={tone}
                strokeWidth={selected ? ICON_STROKE_ACTIVE : ICON_STROKE_IDLE}
              />
              {showsUnread ? (
                <View
                  style={[
                    styles.unreadDot,
                    {
                      backgroundColor: colors.link,
                      borderColor: dotRingColor,
                    },
                  ]}
                />
              ) : null}
            </View>
            <SansText
              variant="tabLabel"
              numberOfLines={1}
              style={[
                styles.label,
                {
                  color: tone,
                  fontWeight: selected ? '600' : '500',
                },
              ]}
            >
              {label}
            </SansText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  slot: {
    flex: 1,
    minHeight: layout.tabBarHeight,
    minWidth: layout.minTouchTarget,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconWell: {
    width: ICON_SIZE,
    height: ICON_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unreadDot: {
    position: 'absolute',
    top: -UNREAD_DOT_RING,
    right: -UNREAD_DOT_RING,
    width: UNREAD_DOT_SIZE,
    height: UNREAD_DOT_SIZE,
    borderRadius: radii.full,
    borderWidth: UNREAD_DOT_RING,
  },
  label: {
    marginTop: ICON_TO_LABEL_GAP,
  },
  createRing: {
    width: CREATE_RING_SIZE,
    height: CREATE_RING_SIZE,
    borderRadius: radii.full,
    borderWidth: CREATE_RING_BORDER,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
