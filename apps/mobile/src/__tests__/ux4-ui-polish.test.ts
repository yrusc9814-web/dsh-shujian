/**
 * M5-UX4 视觉工艺与信息层级回归（U-1 ~ U-9）。
 *
 * 纯源码 / 静态结构断言：不加载 React / RN，零慢 I/O。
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

describe('U-1 今日页：打卡独立区块 + 小号暖米次键', () => {
  const source = readSource('../today/TodayTab.tsx');
  const composer = sliceBetween(source, 'function CheckinComposer(', 'export function TodayTab(');

  it('打卡输入独立暖米水洼，提交键改为小号 QuietCapsule', () => {
    expect(composer).toContain('<WashWell style={{ paddingHorizontal: 12, paddingVertical: 10 }}>');
    expect(composer).toContain('</WashWell>');
    expect(composer).toContain('label="保存打卡"');
    expect(composer).toContain('<QuietCapsule');
    expect(composer).not.toContain('<KeyCapsule');
    const washEnd = composer.indexOf('</WashWell>');
    expect(composer.indexOf('<QuietCapsule')).toBeGreaterThan(washEnd);
  });

  it('继续读直接铺在纯白纸面，打卡拆成独立 SectionHead + TextLink 历史入口', () => {
    expect(source).toContain('{/* b. 继续读：直接铺在纯白纸面上，实心主键只留「开始读」 */}');
    expect(source).not.toContain(
      '<WashWell style={{ marginTop: 10, paddingHorizontal: 16, paddingVertical: 16 }}>',
    );
    expect(source).toContain('{/* 读书打卡：独立区块；输入框暖米水洼，提交键为白纸上的小号暖米次键 */}');
    expect(source).toContain('title="读书打卡"');
    expect(source).toContain("label={historyOpen ? '收起我的打卡' : '我的打卡'}");
  });
});

describe('U-2 设置页：瘦身与呼吸感升级', () => {
  const source = readSource('../settings/SettingsOverlay.tsx');
  const aiSection = sliceBetween(source, '{/* 1. AI 伴读与简评 */}', '{/* 2. 每日学习提醒 */}');
  const reminderSection = sliceBetween(source, '{/* 2. 每日学习提醒 */}', '{/* 3. 书院与同步 */}');

  it('状态行按 hasApiKey 分色，API Key 前置，高级选项默认折叠且无 chevron', () => {
    expect(source).toContain(
      "import { Pressable, ScrollView, StyleSheet, Switch, TextInput, View } from 'react-native';",
    );
    expect(source).toContain('const [aiAdvancedOpen, setAiAdvancedOpen] = useState(false);');
    expect(source).toContain('const aiAdvancedTouchedRef = useRef(false);');
    expect(source).toContain('style={[styles.statusLine, hasApiKey ? null : styles.statusLineIdle]}');
    expect(source).toContain('statusLineIdle: {\n    color: colors.ink3,\n  },');

    const keyField = aiSection.indexOf('label="API Key"');
    const toggleIdx = aiSection.indexOf('高级选项（自定义地址与模型）');
    const baseUrl = aiSection.indexOf('label="Base URL"');
    const model = aiSection.indexOf('label="模型"');
    expect(keyField).toBeGreaterThan(-1);
    expect(toggleIdx).toBeGreaterThan(keyField);
    expect(baseUrl).toBeGreaterThan(toggleIdx);
    expect(model).toBeGreaterThan(toggleIdx);

    const toggleStart = aiSection.lastIndexOf('<Pressable', toggleIdx);
    const toggleBlock = aiSection.slice(toggleStart, aiSection.indexOf('</Pressable>', toggleStart));
    expect(toggleBlock).toContain('accessibilityRole="button"');
    expect(toggleBlock).toContain('aiAdvancedTouchedRef.current = true;');
    expect(toggleBlock).toContain('setAiAdvancedOpen((previous) => !previous);');
    expect(toggleBlock).toContain("{aiAdvancedOpen ? '收起' : '展开'}");
    expect(toggleBlock).not.toContain('Chevron');
    expect(source).not.toContain('ChevronRight');
    expect(source).not.toContain('ChevronDown');

    const toggleStyle = sliceBetween(source, 'advancedToggle: {', 'advancedToggleLabel: {');
    expect(toggleStyle).toContain('minHeight: 48,');
  });

  it('回填自定义地址 / 模型后自动展开高级选项，但尊重用户手动点过开关', () => {
    expect(source).toContain('!aiAdvancedTouchedRef.current &&');
    expect(source).toContain(
      '(settings.baseUrl.trim().length > 0 || settings.model.trim().length > 0)',
    );
    expect(source).toContain('setAiAdvancedOpen(true);');
  });

  it('清除密钥仅在已存密钥时渲染，占位态不显示无效清除键', () => {
    expect(source.match(/label="清除密钥"/g)).toHaveLength(1);
    const clearIdx = aiSection.indexOf('label="清除密钥"');
    expect(aiSection.lastIndexOf('{hasApiKey ? (', clearIdx)).toBeGreaterThan(-1);
    const placeholderBranch = sliceBetween(
      aiSection,
      "driverReady ? '数据正在准备，请稍后再试' : '正在准备…'",
      '</>',
    );
    expect(placeholderBranch).not.toContain('清除密钥');
    expect(source).toContain('clearKey: {\n    marginTop: spacing.s16,');
  });

  it('每日学习提醒改用原生 Switch，关闭态折叠时间预设与 ±15 分钟行', () => {
    const switchBlock = sliceBetween(reminderSection, '<Switch', '/>');
    expect(switchBlock).toContain('value={reminderEnabled}');
    expect(switchBlock).toContain('onValueChange={() => {');
    expect(switchBlock).toContain('void handleToggleReminder();');
    expect(switchBlock).toContain('disabled={reminderBusy || !reminderReady}');
    expect(switchBlock).toContain('trackColor={{ false: colors.hairline, true: colors.baize }}');
    expect(switchBlock).toContain('thumbColor={colors.sheet}');
    expect(switchBlock).toContain('accessibilityLabel="每日学习提醒开关"');
    expect(source).toContain(
      "reminderSwitchWrap: {\n    minWidth: 48,\n    minHeight: 48,\n    alignItems: 'flex-end',\n    justifyContent: 'center',\n  },",
    );
    expect(source).not.toContain("label={reminderEnabled ? '已开启' : '已关闭'}");

    const foldIdx = reminderSection.indexOf('{reminderEnabled ? (');
    expect(foldIdx).toBeGreaterThan(-1);
    expect(reminderSection.indexOf('REMINDER_TIME_PRESETS.map')).toBeGreaterThan(foldIdx);
    expect(reminderSection.indexOf('label="-15 分钟"')).toBeGreaterThan(foldIdx);
    expect(reminderSection.indexOf('label="+15 分钟"')).toBeGreaterThan(foldIdx);
    // 权限引导块仍保留在折叠之外
    expect(reminderSection.indexOf('{permissionDenied ? (')).toBeGreaterThan(
      reminderSection.indexOf('label="+15 分钟"'),
    );
  });
});

describe('U-3 新建「+」抽屉：首档 45% 消除底部大白板', () => {
  const indexSource = readSource('../../app/index.tsx');
  const sheetSource = readSource('../components/motion/MultiDetentSpringSheet.tsx');

  it('底栏 + 直接吸附首档（open(0)）', () => {
    const createHandler = sliceBetween(
      indexSource,
      'const handlePressCreate = useCallback(',
      'const handleSelectTab = useCallback(',
    );
    expect(createHandler).toContain('sheetRef.current?.open(0);');
    expect(createHandler).not.toContain('sheetRef.current?.open(1);');
  });

  it('三档位首档 45%，Chip 文案同步且无 42% 残留', () => {
    expect(sheetSource).toContain("const SNAP_POINTS = ['45%', '62%', '88%'] as const;");
    expect(sheetSource).toContain(
      "const DETENT_CHIPS: readonly string[] = ['45% 速记', '62% 标准', '88% 全幅'];",
    );
    expect(sheetSource).not.toContain('42%');
  });
});

describe('U-4 收藏金句：取消收藏改为白底描边胶囊', () => {
  const source = readSource('../favorites/FavoriteQuotesOverlay.tsx');

  it('48dp 热区描边键 + 8dp hitSlop，与跳原文查阅视觉对等', () => {
    expect(source).toContain(
      "import { Pressable, ScrollView, StyleSheet, View } from 'react-native';",
    );
    expect(source).toContain('<SansText style={styles.cancelButtonLabel}>取消收藏</SansText>');
    expect(source).toContain('hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}');
    const buttonStyle = sliceBetween(source, 'cancelButton: {', 'cancelButtonPressed: {');
    expect(buttonStyle).toContain('height: layout.smallCapsuleHeight,');
    expect(buttonStyle).toContain('minWidth: 48,');
    expect(buttonStyle).toContain('backgroundColor: colors.sheet,');
    expect(buttonStyle).toContain('borderWidth: 1,');
    expect(buttonStyle).toContain('borderColor: colors.hairline,');
    expect(source).toContain("fontWeight: '600',\n    color: colors.ink2,");
    expect(source).not.toContain('label="取消收藏"');
  });
});

describe('U-5 练习：解析纵条与暖米证据键', () => {
  const source = readSource('../practice/PracticeScreen.tsx');

  it('解析水洼按对错着色竖条，错题提示升为 ink2', () => {
    expect(source).toContain('<View style={styles.explainLayout}>');
    expect(source).toContain('styles.explainBar,');
    expect(source).toContain('{ backgroundColor: answer.isCorrect ? colors.done : colors.warning },');
    expect(source).toContain('feedbackMistakeNote: {\n    marginTop: 4,\n    color: colors.ink2,\n  },');
    expect(source).not.toContain('feedbackMistakeNote: {\n    marginTop: 4,\n    color: colors.ink3,');
  });

  it('查看原书依据改为暖米底墨字，不再用实心墨键', () => {
    const capsule = sliceBetween(
      source,
      '/** 「查看原书依据」紧凑胶囊',
      'const styles = StyleSheet.create({',
    );
    expect(capsule).toContain('color={colors.ink}');
    expect(capsule).not.toContain('colors.onBaize');

    const keyStyle = sliceBetween(source, 'evidenceKey: {', 'evidenceKeyPressed: {');
    expect(keyStyle).toContain('minHeight: 48,');
    expect(keyStyle).toContain('backgroundColor: colors.wash,');
    expect(keyStyle).not.toContain('backgroundColor: colors.ink,');
    expect(source).toContain(
      "evidenceKeyLabel: {\n    fontSize: 13,\n    lineHeight: 18,\n    fontWeight: '600',\n    color: colors.ink,\n  },",
    );
  });
});

describe('U-6 答题赛：台呢表面与成绩徽章统一', () => {
  const source = readSource('../club/SprintQuizOverlay.tsx');

  it('返回键 / 主操作键 / 重试键统一 felt', () => {
    const roundKey = sliceBetween(source, '<RoundKey', "accessibilityLabel={phase === 'quiz'");
    expect(roundKey).toContain('surface="felt"');
    expect(source).toContain('<KeyCapsule label="重试" surface="felt"');
    const nextKey = sliceBetween(
      source,
      "label={isLast ? '交卷看成绩' : '下一题'}",
      'onPress={handleNext}',
    );
    expect(nextKey).toContain('surface="felt"');
    expect(source.match(/<KeyCapsule label="返回书院" surface="felt" onPress=\{onClose\} \/>/g)).toHaveLength(2);
    expect(source).not.toContain('<KeyCapsule label="返回书院" onPress={onClose} />');
  });

  it('成绩徽章在台呢上不再传纸面色，确认层「先离开」不再误标 felt', () => {
    const badge = sliceBetween(source, '<ObsidianMilestoneBadge3D', '/>');
    expect(badge).toContain('surface="felt"');
    expect(badge).not.toContain('surface="paper"');
    expect(badge).not.toContain('titleColor');
    expect(badge).not.toContain('subtitleColor');

    const leave = sliceBetween(source, 'label="先离开"', 'style={styles.confirmButton}');
    expect(leave).not.toContain('surface="felt"');
  });
});

describe('U-7 AI 伴读：未配置 Key 温和引导卡', () => {
  const source = readSource('../reader/AiCompanionSheet.tsx');
  const card = sliceBetween(
    source,
    "{phase.kind === 'key_missing' ? (",
    '{/* 已配置 Key：快捷提问',
  );

  it('暖米底替代描边，操作键为左对齐描边次级胶囊', () => {
    expect(card).toContain('styles.keyMissingCard, { backgroundColor: wellBackground }');
    expect(card).toContain('styles.guideTitle, styles.keyMissingTitle, { color: theme.ink }');
    expect(card).toContain('styles.keyMissingAction,');
    expect(card).toContain('{ backgroundColor: theme.paper, borderColor: theme.hairline }');
    expect(card).toContain('styles.primaryLabel, { color: theme.ink }');
    expect(card).not.toContain('backgroundColor: theme.ink');

    const cardStyle = sliceBetween(source, 'keyMissingCard: {', 'guideTitle: {');
    expect(cardStyle).toContain('borderRadius: radii.well,');
    expect(cardStyle).not.toContain('borderWidth');
    expect(cardStyle).not.toContain('borderColor');
    expect(source).toContain("keyMissingTitle: {\n    fontWeight: '500',\n  },");

    const actionStyle = sliceBetween(source, 'keyMissingAction: {', 'guideBody: {');
    expect(actionStyle).toContain("alignSelf: 'flex-start',");
    expect(actionStyle).toContain('minHeight: TOUCH,');
    expect(actionStyle).toContain('borderWidth: 1,');
  });
});

describe('U-8 书详情简介收束与管理页提示色', () => {
  it('书详情简介改 body 两行，顶部信息间距收紧到 4', () => {
    const book = readSource('../components/BookDetailContent.tsx');
    expect(book).toContain('<SansText variant="body" numberOfLines={2} style={styles.intro}>');
    expect(book).toContain('topBody: {\n    flex: 1,\n    rowGap: 4,\n  },');
    expect(book).not.toContain('numberOfLines={3} style={styles.intro}');
  });

  it('书院管理提示文字改用 warning 色提升对比度', () => {
    const admin = readSource('../club/ClubAdminOverlay.tsx');
    expect(admin).toContain('wellHint: {\n    marginTop: 6,\n    color: colors.warning,\n  },');
  });
});

describe('U-9 黑胶展台：控制条间距呼吸感', () => {
  it('controlsMeta 间距从 s8 提升到 s16', () => {
    const shelf = readSource('../components/motion/Vinyl3dPerspectiveShelf.tsx');
    const controlsMeta = sliceBetween(shelf, 'controlsMeta: {', '},');
    expect(controlsMeta).toContain('columnGap: spacing.s16,');
    expect(controlsMeta).not.toContain('spacing.s8');
  });
});
