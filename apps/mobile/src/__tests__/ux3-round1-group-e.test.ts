/**
 * T-M5-UX3 round1（VAN-316）组 E：
 * UX-06 邀请码完整地址与系统分享 / UX-07 设置页直达书院 /
 * 设置页未入书院同步提示压简 / UX-20 + UX-21 对比度 ≥ 4.5:1。
 *
 * 纯函数直接导入断言；组件接线只读源码，不加载 React / RN。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/* eslint-disable glint/no-serif-font-import -- 单测需要直接读取原始色值做 WCAG 对比度计算，不加载 RN 组件 */
import { colors, readerPaperThemes } from '../theme/tokens';
/* eslint-enable glint/no-serif-font-import */

import { buildAdminInviteShareMessage } from '../club/admin-view-model';
import {
  buildSettingsSyncRows,
  describeUnboundClubSyncLine,
  resolveInitialSectionScrollY,
} from '../settings/view-model';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

function hexToRgb(hex: string): readonly [number, number, number] {
  const normalized = hex.replace('#', '');
  const value = Number.parseInt(normalized, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function linearizeChannel(channel: number): number {
  const unit = channel / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.1 相对亮度。 */
function relativeLuminance(hex: string): number {
  const [red, green, blue] = hexToRgb(hex);
  return (
    0.2126 * linearizeChannel(red) +
    0.7152 * linearizeChannel(green) +
    0.0722 * linearizeChannel(blue)
  );
}

/** WCAG 2.1 对比度（1~21）。 */
function contrastRatio(foreground: string, background: string): number {
  const foregroundL = relativeLuminance(foreground);
  const backgroundL = relativeLuminance(background);
  const lighter = Math.max(foregroundL, backgroundL);
  const darker = Math.min(foregroundL, backgroundL);
  return (lighter + 0.05) / (darker + 0.05);
}

/** 半透明叠加色（把 foreground 以 alpha 叠在 background 上）。 */
function compositeOver(foreground: string, background: string, alpha: number): string {
  const fg = hexToRgb(foreground);
  const bg = hexToRgb(background);
  const mixed = fg.map((channel, index) =>
    Math.round(channel * alpha + (bg[index] ?? 0) * (1 - alpha)),
  );
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

const MIN_CONTRAST = 4.5;

describe('UX-06 邀请信息与系统分享', () => {
  const NOW = 1_700_000_000_000;

  it('邀请信息包含完整书院地址、8 位邀请码与有效期', () => {
    const message = buildAdminInviteShareMessage({
      serverUrl: 'https://club.example.com/',
      code: 'abcdefgh',
      expiresAtMs: NOW + 3_600_000,
      nowMs: NOW,
    });
    expect(message).toContain('https://club.example.com');
    expect(message).not.toContain('https://club.example.com/');
    expect(message).toContain('ABCD-EFGH');
    expect(message).toContain('有效期：剩余 1 小时');
  });

  it('本地地址缺失时仍输出明确兜底与码 / 有效期，不生成空白消息', () => {
    const message = buildAdminInviteShareMessage({
      serverUrl: null,
      code: 'ABCDEFGH',
      expiresAtMs: NOW + 60_000,
      nowMs: NOW,
    });
    expect(message).toContain('书院地址：请向院长确认');
    expect(message).toContain('ABCD-EFGH');
    expect(message).toContain('有效期：剩余 1 分钟');
  });

  it('ClubAdminOverlay：从本地配置读地址、展示 selectable 文本并调用内置 Share.share', () => {
    const source = readSource('../club/ClubAdminOverlay.tsx');
    expect(source).toContain(
      "import { Keyboard, ScrollView, Share, StyleSheet, TextInput, View } from 'react-native';",
    );
    expect(source).toContain('readClubServerUrl(activeDriver)');
    expect(source).toContain('buildAdminInviteShareMessage({');
    expect(source).toContain('serverUrl: issuedCode.serverUrl');
    expect(source).toContain('<SansText selectable style={styles.inviteShareBlock}>');
    expect(source).toContain('label="分享邀请信息"');
    expect(source).toContain('void handleShareInvite();');
    expect(source).toContain('await Share.share({ message });');
    expect(source).not.toContain('expo-sharing');
  });
});

describe('UX-07 设置页直达「书院与同步」', () => {
  it('只有 initialSection === club 且已布局时才返回滚动目标', () => {
    expect(resolveInitialSectionScrollY('club', 420)).toBe(420);
    expect(resolveInitialSectionScrollY('club', 0)).toBe(0);
    expect(resolveInitialSectionScrollY('club', null)).toBeNull();
    expect(resolveInitialSectionScrollY('club', Number.NaN)).toBeNull();
    expect(resolveInitialSectionScrollY(null, 420)).toBeNull();
    expect(resolveInitialSectionScrollY(undefined, 420)).toBeNull();
    expect(resolveInitialSectionScrollY('other', 420)).toBeNull();
  });

  it('app/index：书院页与欢迎态入口传 club 定位，其余设置入口不强制滚动', () => {
    const appSource = readSource('../../app/index.tsx');
    expect(appSource).toContain('useState<SettingsInitialSection | null>(null)');
    expect(appSource.match(/setSettingsInitialSection\('club'\);/g)?.length ?? 0).toBe(2);
    expect(appSource).toContain('const handleOpenSettingsForClubJoin = useCallback(() => {');
    expect(appSource).toContain('onOpenSettings={handleOpenSettingsForClubJoin}');
    expect(appSource).toContain('onOpenSettings={handleOpenSettingsFromWelcome}');
    expect(appSource).toContain('initialSection={settingsInitialSection}');
    // 书院页「去设置页加入书院」与欢迎态「加入书院」都直达「书院与同步」区块。
    expect(appSource).toMatch(
      /const handleOpenSettingsForClubJoin = useCallback\(\(\) => \{\s*setSettingsInitialSection\('club'\);\s*setSettingsOpen\(true\);\s*\}, \[\]\);/,
    );
    expect(appSource).toMatch(
      /const handleOpenSettingsFromWelcome = useCallback\(\(\) => \{\s*setClubWelcome\(false\);\s*setSettingsInitialSection\('club'\);\s*setSettingsOpen\(true\);\s*\}, \[\]\);/,
    );
    // 普通打开入口 / 关闭设置页时清空，避免上次的 club 定位残留。
    expect(appSource.match(/setSettingsInitialSection\(null\);/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(appSource).toMatch(
      /const handleOpenSettings = useCallback\(\(\) => \{\s*setSettingsInitialSection\(null\);\s*setSettingsOpen\(true\);\s*\}, \[\]\);/,
    );
    expect(appSource).toMatch(
      /const handleNavigateToAiSettings = useCallback\(\(\) => \{\s*setSettingsInitialSection\(null\);\s*setSettingsOpen\(true\);\s*\}, \[\]\);/,
    );

    const clubTabSource = readSource('../club/ClubTabView.tsx');
    expect(clubTabSource).toContain('label="去设置页加入书院" onPress={onOpenSettings}');
  });

  it('SettingsOverlay：记录书院区 onLayout，并按定位标识量表滚动', () => {
    const source = readSource('../settings/SettingsOverlay.tsx');
    expect(source).toContain('readonly initialSection?: SettingsInitialSection | null;');
    expect(source).toContain('initialSection = null,');
    expect(source).toContain('<View collapsable={false} onLayout={handleClubSectionLayout}>');
    expect(source).toContain('const targetY = resolveInitialSectionScrollY(initialSection, clubSectionY);');
    expect(source).toContain('scrollRef.current?.scrollTo({ y: targetY, animated: false });');
    expect(source).toContain('}, [aiHydrated, clubSectionY, driverReady, initialSection, scrollRef]);');
  });
});

describe('设置页压简未入书院的同步提示', () => {
  it('有待同步记录提示一次条数，无记录不重复 0 条已保存', () => {
    expect(describeUnboundClubSyncLine(3)).toBe('3 条记录待同步，加入书院后会自动同步');
    expect(describeUnboundClubSyncLine(0)).toBe(
      '当前没有待同步记录，加入书院后会自动与云端对齐',
    );
    expect(describeUnboundClubSyncLine(Number.NaN)).toBe(
      '当前没有待同步记录，加入书院后会自动与云端对齐',
    );
  });

  it('SettingsOverlay：未绑定只渲染 join 表单内一处提示，状态行与同步行仅在绑定后展示', () => {
    const source = readSource('../settings/SettingsOverlay.tsx');
    expect(source).toContain('const queueCopy = describeUnboundClubSyncLine(clubPending);');
    expect(source.match(/\{queueCopy\}/g)).toHaveLength(1);
    expect(source).not.toContain('describeJoinQueueCopy');
    expect(source).toContain('const clubSyncStatusLine = clubBound');
    expect(source).toContain('const syncRows = clubBound');
    expect(source).toContain('buildSettingsSyncRows({ queueLabel: syncSummary.queueLabel })');
    expect(source).toContain('{clubSyncStatusLine !== null ? (');
    expect(source).toContain('{syncRows.map((row) => (');
  });

  it('已绑定仍保留唯一一行待同步记录标题', () => {
    const rows = buildSettingsSyncRows({ queueLabel: '3 条记录等待同步' });
    expect(rows.map((row) => row.title)).toEqual(['待同步记录']);
  });
});

describe('UX-20 + UX-21 文字对比度 ≥ 4.5:1', () => {
  it('书详情简介 / 今日每日一句出处的 colors.ink2 在白纸与暖灰纸上达标', () => {
    const ratioOnSheet = contrastRatio(colors.ink2, colors.sheet);
    const ratioOnWash = contrastRatio(colors.ink2, colors.wash);
    expect(ratioOnSheet).toBeGreaterThanOrEqual(MIN_CONTRAST);
    expect(ratioOnWash).toBeGreaterThanOrEqual(MIN_CONTRAST);

    const bookDetailSource = readSource('../components/BookDetailContent.tsx');
    expect(bookDetailSource).toContain('intro: {\n    color: colors.ink2,\n  },');

    const todaySource = readSource('../today/TodayTab.tsx');
    const quoteIndex = todaySource.indexOf('摘自《');
    expect(quoteIndex).toBeGreaterThan(0);
    const quoteBlock = todaySource.slice(Math.max(0, quoteIndex - 300), quoteIndex + 40);
    expect(quoteBlock).toContain('color: colors.ink2');
    expect(quoteBlock).not.toContain('color: colors.ink3');
  });

  it('夜读「原书依据」高亮字色在夜读高亮底上达标，橙色竖线保留', () => {
    const nightPaper = readerPaperThemes.night.paper;
    const nightWell = compositeOver(
      readerPaperThemes.night.ink,
      nightPaper,
      0.08,
    );
    expect(
      contrastRatio(readerPaperThemes.night.evidenceInk, nightWell),
    ).toBeGreaterThanOrEqual(MIN_CONTRAST);
    expect(
      contrastRatio(readerPaperThemes.night.evidenceInk, nightPaper),
    ).toBeGreaterThanOrEqual(MIN_CONTRAST);
    expect(
      contrastRatio(readerPaperThemes.white.evidenceInk, colors.wash),
    ).toBeGreaterThanOrEqual(MIN_CONTRAST);
    expect(
      contrastRatio(readerPaperThemes.warm.evidenceInk, colors.wash),
    ).toBeGreaterThanOrEqual(MIN_CONTRAST);

    const readerSource = readSource('../reader/BookReaderOverlay.tsx');
    expect(readerSource).toContain(
      'styles.evidenceLabel, { color: paperTheme.evidenceInk }',
    );
    expect(readerSource).toContain(
      'backgroundColor: isEvidenceTarget ? colors.warning : markerColor',
    );
  });
});
