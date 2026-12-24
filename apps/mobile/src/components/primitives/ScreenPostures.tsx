/**
 * 四种页面姿态容器（FullBaizeScreen / SheetLedScreen / SplitScreen / TableScreen）。
 *
 * 全部外包 `BaizeGround` 并显式声明浅色状态栏，保证任意露出台呢的区域
 * 都带有 Baize Lift / Baize Deep 同色大圆盘层次；
 * 全部使用 `useSafeAreaInsets()` 处理安全区；可选 `bottomGap` 若提供则作为
 * 唯一底部留白（外部已挂固定底栏时传 0），未提供时默认取 `insets.bottom`。
 */
import type { ReactElement, ReactNode } from 'react';
import { ScrollView, View, type StyleProp, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';

import { colors, radii } from '../../theme';

import { BaizeGround } from './BaizeGround';
import { FolioSheet } from './Surfaces';

/** 底部留白统一语义：提供则替代默认安全区底部。 */
export interface FullBaizeScreenProps {
  readonly children: ReactNode;
  readonly bottomGap?: number;
  /**
   * 状态栏样式：默认 'light'；传 null 时完全不渲染 StatusBar，
   * 供多页签 keep-alive 宿主在根部统一管理。
   */
  readonly statusBarStyle?: 'light' | 'dark' | null;
}

/** 全台呢页：内容不自行滚动，由调用方决定滚动容器。 */
export function FullBaizeScreen({
  children,
  bottomGap,
  statusBarStyle = 'light',
}: FullBaizeScreenProps): ReactElement {
  const insets = useSafeAreaInsets();
  return (
    <BaizeGround>
      {statusBarStyle === null ? null : <StatusBar style={statusBarStyle} />}
      <View
        style={{
          flex: 1,
          paddingTop: insets.top + 10,
          paddingBottom: bottomGap ?? insets.bottom,
        }}
      >
        {children}
      </View>
    </BaizeGround>
  );
}

/** SheetLedScreen 的 props：可选 sheetBar（自带底部 hairline）与内容内边距模式。 */
export interface SheetLedScreenProps {
  readonly children: ReactNode;
  readonly sheetBar?: ReactNode;
  readonly bottomGap?: number;
  readonly contentPadding?: 'default' | 'feed';
  /**
   * 状态栏样式：默认 'light'；传 null 时完全不渲染 StatusBar，
   * 供多页签 keep-alive 宿主在根部统一管理。
   */
  readonly statusBarStyle?: 'light' | 'dark' | null;
}

/** 台呢窄带 + 白纸（FolioSheet）页：children 自己负责滚动。 */
export function SheetLedScreen({
  children,
  sheetBar,
  bottomGap,
  contentPadding,
  statusBarStyle = 'light',
}: SheetLedScreenProps): ReactElement {
  const insets = useSafeAreaInsets();
  return (
    <BaizeGround>
      {statusBarStyle === null ? null : <StatusBar style={statusBarStyle} />}
      <View style={{ flex: 1, paddingTop: insets.top + 6 }}>
        <View
          style={{
            flex: 1,
            backgroundColor: colors.sheet,
            borderTopLeftRadius: radii.sheet,
            borderTopRightRadius: radii.sheet,
            overflow: 'hidden',
          }}
        >
          {sheetBar === undefined ? null : sheetBar}
          <FolioSheet style={{ flex: 1 }} padding={contentPadding} flushTop flushBottom>
            <View style={{ flex: 1, paddingBottom: bottomGap ?? insets.bottom }}>{children}</View>
          </FolioSheet>
        </View>
      </View>
    </BaizeGround>
  );
}

/** SplitScreen 的 props：台呢侧标题块（可选数字区）+ 白纸内容。 */
export interface SplitScreenProps {
  readonly children: ReactNode;
  readonly title: ReactNode;
  readonly figures?: ReactNode;
  readonly bottomGap?: number;
  readonly contentPadding?: 'default' | 'feed';
  /**
   * 状态栏样式：默认 'light'；传 null 时完全不渲染 StatusBar，
   * 供多页签 keep-alive 宿主在根部统一管理。
   */
  readonly statusBarStyle?: 'light' | 'dark' | null;
}

/** 上台呢标题、下白纸内容的分屏姿态。 */
export function SplitScreen({
  children,
  title,
  figures,
  bottomGap,
  contentPadding,
  statusBarStyle = 'light',
}: SplitScreenProps): ReactElement {
  const insets = useSafeAreaInsets();
  return (
    <BaizeGround>
      {statusBarStyle === null ? null : <StatusBar style={statusBarStyle} />}
      <View style={{ flex: 1, paddingTop: insets.top + 10 }}>
        {title}
        {figures === undefined ? null : <View style={{ marginTop: 14 }}>{figures}</View>}
        <View style={{ flex: 1, marginTop: 16 }}>
          <FolioSheet style={{ flex: 1 }} padding={contentPadding} flushBottom>
            <View style={{ flex: 1, paddingBottom: bottomGap ?? insets.bottom }}>{children}</View>
          </FolioSheet>
        </View>
      </View>
    </BaizeGround>
  );
}

/** TableScreen 的 props：顶部 bar、中部滚动内容、底部固定白面板。 */
export interface TableScreenProps {
  readonly children: ReactNode;
  readonly bar?: ReactNode;
  readonly bottomPanel?: ReactNode;
  readonly bottomGap?: number;
  /**
   * 状态栏样式：默认 'light'；传 null 时完全不渲染 StatusBar，
   * 供多页签 keep-alive 宿主在根部统一管理。
   */
  readonly statusBarStyle?: 'light' | 'dark' | null;
  /**
   * 滚动区内的点击是否穿透到子元素。
   *
   * 默认 `'never'`（保持既有页面行为）。带内联输入框的页面应传 `'handled'`：
   * 否则键盘弹起时第一次点按钮只会收起键盘，按钮收不到那一次点击。
   */
  readonly keyboardShouldPersistTaps?: 'always' | 'never' | 'handled';
  /**
   * 滚动区内容容器附加样式：调用方可在需要"内容撑满视口"时（如练习页知识卡组
   * 首屏垂直居中）传入 `{ flexGrow: 1 }`。缺省时不改变既有页面布局。
   */
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
}

/** 桌面姿态：顶 bar + 中部 ScrollView + 可选固定底部白面板。 */
export function TableScreen({
  children,
  bar,
  bottomPanel,
  bottomGap,
  statusBarStyle = 'light',
  keyboardShouldPersistTaps = 'never',
  contentContainerStyle,
}: TableScreenProps): ReactElement {
  const insets = useSafeAreaInsets();
  const hasBottomPanel = bottomPanel !== undefined && bottomPanel !== null;
  return (
    <BaizeGround>
      {statusBarStyle === null ? null : <StatusBar style={statusBarStyle} />}
      <View style={{ flex: 1, paddingTop: insets.top + 6 }}>
        {bar === undefined ? null : bar}
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={[
            {
              paddingTop: 12,
              paddingBottom: hasBottomPanel ? 12 : 16 + (bottomGap ?? insets.bottom),
            },
            contentContainerStyle,
          ]}
          keyboardShouldPersistTaps={keyboardShouldPersistTaps}
          showsVerticalScrollIndicator={false}
        >
          {children}
        </ScrollView>
        {hasBottomPanel ? (
          <View
            style={{
              backgroundColor: colors.sheet,
              borderTopLeftRadius: radii.sheet,
              borderTopRightRadius: radii.sheet,
              paddingHorizontal: 20,
              paddingTop: 12,
              paddingBottom: 12 + (bottomGap ?? insets.bottom),
            }}
          >
            {bottomPanel}
          </View>
        ) : null}
      </View>
    </BaizeGround>
  );
}
