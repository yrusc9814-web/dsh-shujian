/**
 * VAN-324 训练场选书双胶囊 + 居中竖排阶梯弹出小抽屉（源码只读断言，不加载 React / RN）。
 *
 * 覆盖：
 * - PracticeScreen：双胶囊（全部藏书 / 选择藏书）、下拉指示与单行省略、抽屉挂载与回调、
 *   不再有横向长列表，且保留 AC1 / AC2 既有接线；
 * - Controls.Chip：showDropdownIndicator / singleLine 扩展与 7pt 三角；
 * - PracticeBookPickerDrawer：Modal 承载、居中纸面小抽屉尺寸、阶梯入场与关闭时长、
 *   安全区、零阴影零模糊零渐变的视觉红线。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

/** 取源码中从 startAnchor 到其后第一个 endAnchor 的区间，便于做块内断言。 */
function sliceBetween(source: string, startAnchor: string, endAnchor: string): string {
  const start = source.indexOf(startAnchor);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(endAnchor, start + startAnchor.length);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('VAN-324 PracticeScreen 选书双胶囊', () => {
  const source = readSource('../PracticeScreen.tsx');
  const scopeBlock = sliceBetween(source, 'const scopeRow = (', 'const dueCount =');

  it('顶栏不再渲染 N 本书横向长滑条，改为固定双胶囊行', () => {
    expect(source).not.toContain('scopeChips');
    expect(source).not.toContain('scopeBooks.map((book) => (');
    expect(source).toContain('{scopeRow}');
    expect(scopeBlock).toContain('<View style={styles.scopeRow}>');
    expect(scopeBlock).not.toContain('<ScrollView');
    expect(scopeBlock).not.toContain('scopeBooks.map');
  });

  it('左胶囊为「全部藏书」，点击同步关闭抽屉并只在有选中书时切回全部', () => {
    expect(scopeBlock).toContain('label="全部藏书"');
    expect(scopeBlock).toContain('selected={scopeBookId === null}');
    expect(scopeBlock).toContain('setBookPickerOpen(false);');
    expect(scopeBlock).toContain('if (scopeBookId !== null) {');
    expect(scopeBlock).toContain('handleSelectScope(null);');
  });

  it('右胶囊两态都带下拉指示与单行省略，外层限宽防窄屏溢出', () => {
    expect(scopeBlock).toContain('<View style={styles.bookPickerSlot}>');
    expect(scopeBlock).toContain('label={scopeBookId === null ? \'选择藏书\' : (scopeTitle ?? \'已选藏书\')}');
    expect(scopeBlock).toContain('selected={scopeBookId !== null}');
    expect(scopeBlock).toContain('showDropdownIndicator');
    expect(scopeBlock).toContain('singleLine');
    expect(scopeBlock).toContain('style={styles.bookPickerTrigger}');
    expect(scopeBlock).toContain('setBookPickerOpen(true);');
    expect(source).toContain('bookPickerSlot: {\n    flex: 1,\n    minWidth: 0,\n    alignItems: \'flex-start\',\n  },');
    expect(source).toContain("bookPickerTrigger: {\n    maxWidth: '100%',\n  },");
  });

  it('抽屉挂载在 TableScreen 之后并传递完整 props', () => {
    expect(source).toContain("import { PracticeBookPickerDrawer } from './PracticeBookPickerDrawer';");
    expect(source).toContain('const [bookPickerOpen, setBookPickerOpen] = useState(false);');
    expect(source).toContain('root: {\n    flex: 1,\n  },');
    const drawerBlock = sliceBetween(source, '<PracticeBookPickerDrawer', '/>');
    expect(drawerBlock).toContain('visible={bookPickerOpen}');
    expect(drawerBlock).toContain('books={scopeBooks}');
    expect(drawerBlock).toContain('selectedBookId={scopeBookId}');
    expect(drawerBlock).toContain('onSelect={(bookId) => {');
    expect(drawerBlock).toContain('setBookPickerOpen(false);');
    expect(drawerBlock).toContain('if (bookId !== scopeBookId) {');
    expect(drawerBlock).toContain('handleSelectScope(bookId);');
    expect(drawerBlock).toContain('onClose={() => {');
    expect(source.indexOf('</TableScreen>')).toBeLessThan(source.indexOf('<PracticeBookPickerDrawer'));
    expect(source.indexOf('<View style={styles.root}>')).toBeLessThan(source.indexOf('<TableScreen'));
  });

  it('保留 AC1 / AC2 既有改动，题型筛选行仍紧接选书双胶囊且仅在问答模式渲染', () => {
    expect(source).toContain('const ROLEPLAY_ENTRY_VISIBLE = true;');
    expect(source).toContain('const QUIZ_TYPE_FILTERS: readonly (PracticeQuestionType | null)[] = [');
    expect(source).toContain('{isQuiz ? (');
    expect(source).toContain('QUIZ_TYPE_FILTERS.map((filter) => (');
    expect(source).toContain('quizEmptyCopy({ scopeBookId, scopeQuestionType })');
    expect(source).toContain('const trackQuizPending = useCallback(');
    expect(source).toContain('const handleSelectQuestionType = useCallback(');
    expect(source.indexOf('{scopeRow}')).toBeLessThan(source.indexOf('QUIZ_TYPE_FILTERS.map'));
  });
});

describe('VAN-324 Chip 扩展（向后兼容）', () => {
  const source = readSource('../../components/primitives/Controls.tsx');
  const chipBlock = sliceBetween(source, 'export interface ChipProps', 'export interface CheckRingProps');

  it('新增 showDropdownIndicator / singleLine 可选 props，默认 false', () => {
    expect(chipBlock).toContain('readonly showDropdownIndicator?: boolean;');
    expect(chipBlock).toContain('readonly singleLine?: boolean;');
    expect(chipBlock).toContain('showDropdownIndicator = false,');
    expect(chipBlock).toContain('singleLine = false,');
  });

  it('单行尾部省略与 7pt 实心小三角颜色跟随文字色', () => {
    expect(chipBlock).toContain('numberOfLines={singleLine ? 1 : undefined}');
    expect(chipBlock).toContain("ellipsizeMode={singleLine ? 'tail' : undefined}");
    expect(chipBlock).toContain('flexShrink: 1,');
    expect(chipBlock).toContain('minWidth: 0,');
    expect(chipBlock).toContain("flexDirection: 'row',");
    expect(chipBlock).toContain('columnGap: 5,');
    expect(chipBlock).toContain('borderLeftWidth: 3.5,');
    expect(chipBlock).toContain('borderRightWidth: 3.5,');
    expect(chipBlock).toContain('borderTopWidth: 5,');
    expect(chipBlock).toContain('borderTopColor: textColor,');
  });

  it('保留无 onPress 的普通 View 分支与既有热区 / 样式', () => {
    expect(chipBlock).toContain('if (onPress === undefined) {');
    expect(chipBlock).toContain('hitSlop={HIT_SLOP_8}');
    expect(chipBlock).toContain('borderRadius: radii.full,');
    expect(chipBlock).toContain('paddingHorizontal: 14,');
    expect(chipBlock).toContain('colors.baizeChipText');
    expect(chipBlock).not.toContain('theme/tokens');
  });
});

describe('VAN-324 PracticeBookPickerDrawer 居中纸面小抽屉', () => {
  const source = readSource('../PracticeBookPickerDrawer.tsx');

  it('透明 Modal 承载，无系统动画并拦截物理返回键', () => {
    expect(source).toContain('<Modal');
    expect(source).toContain('transparent');
    expect(source).toContain('animationType="none"');
    expect(source).toContain('statusBarTranslucent');
    expect(source).toContain('visible={modalVisible}');
    expect(source).toContain('onRequestClose={handleRequestClose}');
  });

  it('纸面小抽屉尺寸：84% 宽、最大 340dp、高度封顶屏高 52%', () => {
    expect(source).toContain("width: '84%',");
    expect(source).toContain('maxWidth: 340,');
    expect(source).toContain('windowHeight * 0.52');
    expect(source).toContain('overflow: \'hidden\',');
  });

  it('遮罩与纸面配色只取 theme，零阴影零模糊零渐变', () => {
    expect(source).toContain('colors.baizeDeep');
    expect(source).toContain('0.48');
    expect(source).toContain('colors.sheet');
    expect(source).toContain('radii.card');
    expect(source).toContain('colors.hairline');
    expect(source).toContain('colors.done');
    expect(source).not.toContain('elevation');
    expect(source).not.toContain('shadowOpacity');
    expect(source).not.toContain('shadowRadius');
    expect(source).not.toContain('expo-blur');
    expect(source).not.toContain('expo-linear-gradient');
    expect(source).not.toContain('theme/tokens');
    expect(source).not.toContain('fontWeight');
    expect(source).not.toContain('fontStyle');
  });

  it('安全区与减弱动态接入', () => {
    expect(source).toContain("import { useEffectiveReducedMotion } from '../components/motion';");
    expect(source).toContain('const reduceMotion = useEffectiveReducedMotion();');
    expect(source).toContain('useSafeAreaInsets()');
    expect(source).toContain('paddingTop: insets.top + 16,');
    expect(source).toContain('paddingBottom: insets.bottom + 16,');
    expect(source).toContain('paddingHorizontal: 16,');
  });

  it('进入 160ms / 收起 140ms / 最大缩放 0.96 / 动画结束后卸载', () => {
    expect(source).toContain('160');
    expect(source).toContain('140');
    expect(source).toContain('0.96');
    expect(source).toContain('runOnJS(finishClose)();');
    expect(source).toContain('setOpenGeneration((generation) => generation + 1);');
  });

  it('竖排书目阶梯入场：28ms 间隔、最多 7 档、170ms 每行', () => {
    expect(source).toContain('Math.min(index, 7) * 28');
    expect(source).toContain('170');
    expect(source).toContain('(1 - rowProgress.value) * 10');
    expect(source).toContain('function AnimatedBookRow(');
    expect(source).toContain('showsVerticalScrollIndicator={false}');
  });

  it('头部标题 / 书目总数 / 关闭键与选中勾环', () => {
    expect(source).toContain('<SerifText variant="sectionHead" style={styles.drawerTitle}>');
    expect(source).toContain('共 ${books.length} 本');
    expect(source).toContain('accessibilityLabel="关闭选择藏书"');
    expect(source).toContain('<X size={16} strokeWidth={1.8} color={colors.ink3} />');
    expect(source).toContain('<Hairline />');
    expect(source).toContain('title="全部藏书"');
    expect(source).toContain('accessibilityState={{ selected }}');
    expect(source).toContain('<CheckRing checked accessibilityLabel="已选中" />');
    expect(source).toContain('void Haptics.selectionAsync().catch(() => {});');
  });
});
