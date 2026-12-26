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

describe('U-2 设置页：瘦身与呼吸感升级（VAN-326 手风琴版）', () => {
  const source = readSource('../settings/SettingsOverlay.tsx');
  const aiSection = sliceBetween(source, '{/* 1. AI 伴读与简评 */}', '{/* 2. 每日学习提醒 */}');
  const reminderSection = sliceBetween(source, '{/* 2. 每日学习提醒 */}', '{/* 3. 书院与同步 */}');

  it('三行默认收起：单展开状态由 resolveInitialExpandedSection 初始化，默认全收起', () => {
    expect(source).toContain(
      'const [expandedSection, setExpandedSection] = useState<SettingsAccordionSection | null>(() =>\n    resolveInitialExpandedSection(initialSection),\n  );',
    );
    expect(source).toContain(
      'const toggleSection = useCallback((section: SettingsAccordionSection) => {\n    setExpandedSection((previous) => (previous === section ? null : section));\n  }, []);',
    );
    // 外部 initialSection === 'club' 时自动展开书院区。
    expect(source).toContain('const initial = resolveInitialExpandedSection(initialSection);');
    expect(source).toContain('if (initial !== null) {\n      setExpandedSection(initial);\n    }');
    // Chevron 图标用于展开 / 收起箭头。
    expect(source).toContain('ChevronDown');
    expect(source).toContain('ChevronRight');
    // 减弱动态已接入，且真正影响过渡。
    expect(source).toContain('const reduceMotion = useEffectiveReducedMotion();');
    expect(source).toContain('reducedMotion={reduceMotion}');
  });

  it('状态行按 hasApiKey 分色，API Key 前置，高级选项默认折叠且无 chevron', () => {
    expect(source).toContain(
      "import { Animated, Pressable, ScrollView, StyleSheet, Switch, TextInput, View } from 'react-native';",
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
    // 高级选项折叠按钮内部不出现 Chevron（Chevron 只用于三个手风琴行头）。
    expect(toggleBlock).not.toContain('Chevron');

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

  it('每日学习提醒保留原生 Switch，Switch 独立于 Pressable，点开关不展开手风琴', () => {
    const switchBlock = sliceBetween(reminderSection, '<Switch', '/>');
    expect(switchBlock).toContain('value={reminderEnabled}');
    expect(switchBlock).toContain('onValueChange={() => {');
    expect(switchBlock).toContain('void handleToggleReminder();');
    expect(switchBlock).toContain('disabled={reminderBusy || !reminderReady}');
    expect(switchBlock).toContain('trackColor={{ false: colors.ink3, true: colors.baize }}');
    expect(switchBlock).toContain('thumbColor={colors.sheet}');
    expect(switchBlock).toContain('accessibilityLabel="每日学习提醒开关"');
    expect(source).toContain(
      "reminderSwitchWrap: {\n    minWidth: 48,\n    minHeight: 48,\n    alignItems: 'flex-end',\n    justifyContent: 'center',\n  },",
    );
    expect(source).not.toContain("label={reminderEnabled ? '已开启' : '已关闭'}");

    // 不嵌套 Pressable：Switch 包装层紧随标题 Pressable 之后，是兄弟结构。
    const wrapIdx = reminderSection.indexOf('<View style={styles.reminderSwitchWrap}>');
    expect(wrapIdx).toBeGreaterThan(-1);
    const beforeWrap = reminderSection.slice(Math.max(0, wrapIdx - 60), wrapIdx);
    expect(beforeWrap).toContain('</Pressable>');
    expect(beforeWrap).not.toMatch(/<Pressable[^>]*>\s*$/);

    // 点击行头或箭头切换展开，二者各自是独立 Pressable。
    const rowHead = sliceBetween(
      reminderSection,
      '{/* 2. 每日学习提醒 */}',
      '<View style={styles.reminderSwitchWrap}>',
    );
    expect((rowHead.match(/<Pressable/g) ?? []).length).toBe(1);
    expect(rowHead).toContain('toggleSection(');
    expect(rowHead).toContain('style={[styles.sectionHeader, styles.reminderHeaderPress]}');
    expect(source).toContain('reminderHeaderPress: {\n    flex: 1,\n    minWidth: 0,\n  },');
    expect(source).toContain(
      "reminderRow: {\n    flexDirection: 'row',\n    alignItems: 'center',\n    columnGap: 8,\n    marginTop: 4,\n  },",
    );
    expect(source).toContain(
      "headerChevronSlot: {\n    width: 48,\n    height: 48,\n    alignItems: 'center',\n    justifyContent: 'center',\n  },",
    );
    expect((source.match(/style=\{styles\.headerChevronSlot\}/g) ?? []).length).toBe(2);
    expect(source).toContain("chevronKey: {\n    minWidth: 48,\n    minHeight: 48,");
    const chevronKey = sliceBetween(
      reminderSection,
      'accessibilityLabel={reminderExpanded',
      '</Pressable>',
    );
    expect(chevronKey).toContain('toggleSection(');
  });

  it('展开提醒区后：时间预设与 ±15 分钟由手风琴展开条件控制', () => {
    const foldIdx = reminderSection.indexOf('{reminderExpanded ? (');
    expect(foldIdx).toBeGreaterThan(-1);
    expect(reminderSection.indexOf('REMINDER_TIME_PRESETS.map')).toBeGreaterThan(foldIdx);
    expect(reminderSection.indexOf('label="-15 分钟"')).toBeGreaterThan(foldIdx);
    expect(reminderSection.indexOf('label="+15 分钟"')).toBeGreaterThan(foldIdx);
  });

  it('权限被拒引导块位于提醒折叠体外，收起态拨 Switch 也能立即看到', () => {
    const foldIdx = reminderSection.indexOf('{reminderExpanded ? (');
    const foldEndIdx = reminderSection.indexOf(') : null}', foldIdx);
    expect(foldIdx).toBeGreaterThan(-1);
    expect(foldEndIdx).toBeGreaterThan(foldIdx);
    const permissionIdx = reminderSection.indexOf('{permissionDenied ? (');
    const dividerIdx = reminderSection.indexOf('<Hairline style={styles.sectionDivider} />');
    expect(permissionIdx).toBeGreaterThan(foldEndIdx);
    expect(dividerIdx).toBeGreaterThan(permissionIdx);
    expect(reminderSection.slice(foldIdx, foldEndIdx)).not.toContain('permissionDenied');
    const block = reminderSection.slice(permissionIdx, dividerIdx);
    expect(block).toContain('permissionGuidanceCopy()');
    expect(block).toContain('label="打开系统通知设置"');
    expect(block).toContain('style={[styles.permissionKey, styles.wellCapsule]}');
  });

  it('三行行头摘要与书院行外层锚点保持原有接线', () => {
    expect(source).toContain('describeAiSectionSummary({ hasApiKey, provider })');
    expect(source).toContain(
      'describeReminderSectionSummary({\n                  enabled: reminderEnabled,\n                  hour: reminderHour,\n                  minute: reminderMinute,\n                })',
    );
    expect(source).toContain(
      'describeClubSectionSummary({ bound: clubBound, member, pendingOutboxCount: clubPending })',
    );
    expect(source).toContain('<View collapsable={false} onLayout={handleClubSectionLayout}>');
    expect(source).toContain('sectionHeadText: {\n    flex: 1,\n    minWidth: 0,\n  },');
    expect(source).toContain(
      "sectionSummaryTrailing: {\n    flexShrink: 1,\n    maxWidth: '46%',\n    color: colors.ink3,\n  },",
    );
    expect((source.match(/style=\{styles\.sectionSummaryTrailing\}/g) ?? []).length).toBe(2);
    expect(aiSection).toContain('numberOfLines={1}');
    expect(aiSection).toContain('ellipsizeMode="tail"');
    expect(aiSection).toContain('style={styles.sectionSummaryTrailing}');
    const clubSection = sliceBetween(source, '{/* 3. 书院与同步 */}', '</ScrollView>');
    expect(clubSection).toContain('numberOfLines={1}');
    expect(clubSection).toContain('ellipsizeMode="tail"');
    expect(clubSection).toContain('style={styles.sectionSummaryTrailing}');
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

describe('P1 设置页 Switch：关闭态轨道改用 ink3 提升辨识度', () => {
  const source = readSource('../settings/SettingsOverlay.tsx');

  it('关闭态轨道从 hairline 提升到 ink3，拇指仍为 sheet', () => {
    expect(source).toContain('trackColor={{ false: colors.ink3, true: colors.baize }}');
    expect(source).not.toContain('trackColor={{ false: colors.hairline, true: colors.baize }}');
    const switchBlock = sliceBetween(source, '<Switch', '/>');
    expect(switchBlock).toContain('thumbColor={colors.sheet}');
  });
});

describe('P2 暖米卡内次级按钮白底描边 + 管理页首卡呼吸距', () => {
  const admin = readSource('../club/ClubAdminOverlay.tsx');
  const settings = readSource('../settings/SettingsOverlay.tsx');

  it('ClubAdminOverlay 定义白底 hairline 描边并套用到 4 处 QuietCapsule', () => {
    expect(admin).toContain(
      'wellCapsule: {\n    backgroundColor: colors.sheet,\n    borderWidth: 1,\n    borderColor: colors.hairline,\n  },',
    );
    // 2 处「隐藏」直接引用 + 2 处与既有间距样式合并 = 4 处
    expect((admin.match(/styles\.wellCapsule/g) ?? []).length).toBe(4);
  });

  it('codeWell 与下方「书院概览」拉开到 20dp', () => {
    expect(admin).toContain('codeWell: {\n    padding: 16,\n    marginBottom: 20,\n  },');
  });

  it('SettingsOverlay permissionWell 内按钮同样叠加白底描边', () => {
    expect(settings).toContain(
      'wellCapsule: {\n    backgroundColor: colors.sheet,\n    borderWidth: 1,\n    borderColor: colors.hairline,\n  },',
    );
    expect(settings).toContain('style={[styles.permissionKey, styles.wellCapsule]}');
  });
});

describe('P3 设置页主键顶距 + 高级选项左细线缩进分组', () => {
  const source = readSource('../settings/SettingsOverlay.tsx');

  it('新增 primaryAction / advancedFields 样式并包裹展开字段', () => {
    expect(source).toContain('primaryAction: {\n    marginTop: spacing.s16,\n  },');
    expect(source).toContain(
      'advancedFields: {\n    paddingLeft: 12,\n    borderLeftWidth: 2,\n    borderLeftColor: colors.hairline,\n    marginTop: 4,\n  },',
    );
    expect(source).toContain('<View style={styles.advancedFields}>');
  });

  it('保存配置（含占位态）与书院各主键统一补顶部间距', () => {
    // 保存配置双分支 + renderUnboundClub（加入 / 恢复 / 换新恢复 / 换新创建 / 创建 / 仍要加入）+ renderBoundClub（立即同步）
    const count = (source.match(/style=\{styles\.primaryAction\}/g) ?? []).length;
    expect(count).toBeGreaterThanOrEqual(8);
    expect(source).toContain(
      'disabled={savingAi || clearingKey}\n                    style={styles.primaryAction}',
    );
    expect(source).toContain('label="保存配置" onPress={() => {}} disabled style={styles.primaryAction}');
  });
});

describe('P4 书房四列海报架未读文案去截断', () => {
  const morph = readSource('../components/motion/GridToListLayoutMorph.tsx');
  const viewModel = readSource('../library/view-model.ts');

  it('ShelfMorphBook 新增 compactCaption，isGrid 分支优先取之', () => {
    expect(morph).toContain('readonly compactCaption?: string;');
    expect(morph).toContain('caption={book.compactCaption ?? book.caption}');
  });

  it('toShelfMorphBook 未读且有正文时给「N 章 · 未读」，不改 captionFor 原值', () => {
    expect(viewModel).toContain('percent <= 0 && book.chapterCount > 0');
    expect(viewModel).toContain('`${book.chapterCount} 章 · 未读`');
    expect(viewModel).toContain('compactCaption');
    // 单书详情 / 通栏详单的完整文案保持不变
    expect(viewModel).toContain('`共 ${book.chapterCount} 章 · 尚未开读`');
  });
});

describe('P5 练习页知识卡组首屏垂直居中', () => {
  const source = readSource('../practice/PracticeScreen.tsx');

  it('isDeck 态内容容器 flexGrow + deckWrap 垂直居中且保留最小内边距', () => {
    expect(source).toContain(
      'contentContainerStyle={isDeck ? styles.deckContentContainer : undefined}',
    );
    expect(source).toContain('deckContentContainer: {\n    flexGrow: 1,\n  },');
    expect(source).toContain(
      "deckWrap: {\n    flex: 1,\n    justifyContent: 'center',\n    paddingVertical: 12,\n  },",
    );
  });
});

describe('M5-UX4c 终审补漏：剩余暖米卡内控件白底描边与去存量箭头', () => {
  it('ImportProgressCard：纸面暖米卡「取消」叠加白底 hairline 描边，台呢态不添灰边', () => {
    const source = readSource('../components/ImportProgressCard.tsx');
    const paperStyle = sliceBetween(source, 'cancelButtonPaper: {', '},');
    expect(paperStyle).toContain('backgroundColor: colors.sheet,');
    expect(paperStyle).toContain('borderWidth: 1,');
    expect(paperStyle).toContain('borderColor: colors.hairline,');

    expect(source).toContain('label="取消"');
    expect(source).toContain(
      'style={[styles.cancelButton, !felt ? styles.cancelButtonPaper : null]}',
    );
    const cancelStyle = sliceBetween(source, 'cancelButton: {', 'cancelButtonPaper: {');
    expect(cancelStyle).toContain('minHeight: 32,');
    expect(cancelStyle).not.toContain('borderWidth');
  });

  it('PracticeScreen：主观题简评失败水洼内「改用参考要点自评」叠加白底描边', () => {
    const source = readSource('../practice/PracticeScreen.tsx');
    expect(source).toContain(
      'wellCapsule: {\n    backgroundColor: colors.sheet,\n    borderWidth: 1,\n    borderColor: colors.hairline,\n  },',
    );

    const wellStart = source.lastIndexOf('<WashWell style={styles.subjectiveErrorWell}>');
    expect(wellStart).toBeGreaterThan(-1);
    const wellEnd = source.indexOf('</WashWell>', wellStart);
    expect(wellEnd).toBeGreaterThan(wellStart);
    const errorWell = source.slice(wellStart, wellEnd);

    const quietStart = errorWell.indexOf('<QuietCapsule');
    expect(quietStart).toBeGreaterThan(-1);
    const quietBlock = errorWell.slice(quietStart, errorWell.indexOf('/>', quietStart));
    expect(quietBlock).toContain('label="改用参考要点自评"');
    expect(quietBlock).toContain('style={styles.wellCapsule}');

    // 同卡主键「再试一次」保持 KeyCapsule 原样，不套白底描边
    const retryStart = errorWell.indexOf('<KeyCapsule');
    expect(retryStart).toBeGreaterThan(-1);
    const retryBlock = errorWell.slice(retryStart, errorWell.indexOf('/>', retryStart));
    expect(retryBlock).toContain('label="再试一次"');
    expect(retryBlock).not.toContain('wellCapsule');
  });

  it('ClubTabView：答题赛题包 Chip 仅在未选中态叠加白底描边，不覆盖选中态 ink 描边', () => {
    const source = readSource('../club/ClubTabView.tsx');
    expect(source).toContain(
      'wellChip: {\n    backgroundColor: colors.sheet,\n    borderWidth: 1,\n    borderColor: colors.hairline,\n  },',
    );

    const chips = sliceBetween(source, '<View style={styles.sprintPackChips}>', '</View>');
    expect(chips).toContain(
      'const isSelected = sprintPackSelection.selectedPackId === option.packId;',
    );
    expect(chips).toContain('selected={isSelected}');
    expect(chips).toContain('isSelected ? null : styles.wellChip,');
    expect(chips).toContain('option.disabled ? styles.packChipDisabled : undefined,');
    expect(chips).not.toContain('style={styles.wellChip}');
    expect((chips.match(/styles\.wellChip/g) ?? []).length).toBe(1);
  });

  it('BookDetailContent：章节目录行末不再渲染 ChevronRight，import 同步清理', () => {
    const source = readSource('../components/BookDetailContent.tsx');
    expect(source).not.toContain('ChevronRight');
    expect(source).toContain("import { ArrowLeft, Package, Quote } from 'lucide-react-native';");
  });
});
