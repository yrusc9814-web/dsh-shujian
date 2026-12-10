/**
 * `<SerifText>` / `<SansText>` 编译期契约回归（VAN-234）。
 *
 * 本文件不参与运行时引用，只被 `tsc --noEmit` 检查：
 * - 正向用例证明合法写法可用（含 ref、StyleSheet 变量、条件数组）；
 * - 负面用例用 `@ts-expect-error` 标注，一旦类型锁被放宽，tsc 会报
 *   "Unused '@ts-expect-error' directive"，即自动失败。
 *
 * 禁止为了让本文件通过而使用 `as any` / `@ts-ignore` / 删除负面用例。
 */
import { createRef } from 'react';
import type { JSX } from 'react';
import { StyleSheet } from 'react-native';
import type { Text } from 'react-native';

import { SansText, SerifText, colors } from '../index';

// ---------------------------------------------------------------------------
// 正向用例（不得报错）
// ---------------------------------------------------------------------------

const styles = StyleSheet.create({
  plain: { color: colors.ink, fontSize: 15, lineHeight: 22 },
});

/** 条件数组里混入 `false` 也必须合法（StyleProp 允许 Falsy）。 */
const showExtra = true;

const serifRef = createRef<Text>();
const sansRef = createRef<Text>();

/** 用例 1 / 2 / 3 / 4：纯文本、variant + 颜色、StyleSheet 变量、条件数组。 */
export function PositiveSerifCases(): JSX.Element {
  return (
    <>
      <SerifText>纯文本</SerifText>
      <SerifText variant="sectionHead" style={{ color: colors.ink }}>
        标题
      </SerifText>
      <SerifText style={styles.plain}>变量样式</SerifText>
      <SerifText style={[styles.plain, showExtra && styles.plain]}>条件数组</SerifText>
    </>
  );
}

/** 用例 5 / 6：无衬线 variant + ref；衬线 ref 证明 forwardRef 可用。 */
export function PositiveSansCases(): JSX.Element {
  return (
    <>
      <SansText variant="barTitle" style={{ color: colors.ink }}>
        标签
      </SansText>
      <SerifText ref={serifRef} variant="name">
        可引用衬线
      </SerifText>
      <SansText ref={sansRef} variant="meta">
        可引用无衬线
      </SansText>
    </>
  );
}

// ---------------------------------------------------------------------------
// 负面用例（每一条都必须报错，因此都用 @ts-expect-error 包住）
// ---------------------------------------------------------------------------

/** 来自 StyleSheet 的变量样式：类型层面就带上了 fontWeight，禁止流入 SerifText。 */
const stylesWithBold = StyleSheet.create({
  bold: { fontWeight: '700' },
});

export function NegativeSerifCases(): JSX.Element {
  return (
    <>
      {/* 违规：内联字符串粗体 */}
      {/* @ts-expect-error SerifText 禁止 fontWeight */}
      <SerifText style={{ fontWeight: 'bold' }}>粗体</SerifText>
      {/* 违规：内联字符串字重 '600' */}
      {/* @ts-expect-error SerifText 禁止 fontWeight */}
      <SerifText style={{ fontWeight: '600' }}>半粗</SerifText>
      {/* 违规：内联数字字重 600 */}
      {/* @ts-expect-error SerifText 禁止 fontWeight */}
      <SerifText style={{ fontWeight: 600 }}>数字半粗</SerifText>
      {/* 违规：嵌套数组里夹带 fontWeight */}
      {/* @ts-expect-error SerifText 禁止数组内嵌套 fontWeight */}
      <SerifText style={[{ color: '#17171A' }, { fontWeight: '700' }]}>嵌套粗体</SerifText>
      {/* 违规：从 StyleSheet.create 得到的粗体样式变量 */}
      {/* @ts-expect-error SerifText 禁止 StyleSheet 变量里的 fontWeight */}
      <SerifText style={stylesWithBold.bold}>变量粗体</SerifText>
      {/* 违规：斜体 */}
      {/* @ts-expect-error SerifText 禁止 fontStyle */}
      <SerifText style={{ fontStyle: 'italic' }}>斜体</SerifText>
      {/* 违规：手写字体族（绕过封装） */}
      {/* @ts-expect-error SerifText 禁止 fontFamily */}
      <SerifText style={{ fontFamily: 'serif' }}>手写字体族</SerifText>
      {/* 违规：即便语义是常规字重，也不允许手写，统一由 SERIF_LOCK 提供 */}
      {/* @ts-expect-error SerifText 禁止手写 fontWeight:'normal' */}
      <SerifText style={{ fontWeight: 'normal' }}>手写常规字重</SerifText>
      {/* 违规：SerifVariant 只能取 serif 角色，sans 角色（body）必须报错 */}
      {/* @ts-expect-error SerifText 的 variant 不接受 sans 角色 */}
      <SerifText variant="body">错用无衬线角色</SerifText>
    </>
  );
}
