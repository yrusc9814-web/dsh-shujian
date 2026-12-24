/**
 * T-M5-UX2-round1（Linear VAN-315）C 组 + F2~F5 接线断言。
 *
 * 纯函数部分直接导入验证；UI 入口折叠 / 隐藏 / 文案接线只读源码，不加载 React / RN。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  CLUB_LOGOUT_ALL_OPTION_LABEL,
  CLUB_LOGOUT_BUTTON_LABEL,
  CLUB_LOGOUT_CANCEL_LABEL,
  CLUB_LOGOUT_CONFIRM_ACTION_LABEL,
  CLUB_LOGOUT_CONFIRM_TITLE,
  CLUB_LOGOUT_IMPACT_COPY,
  CLUB_OFFLINE_BANNER_COPY,
} from '../club/view-model';
import {
  CALENDAR_CHECKED_LEGEND_COPY,
  describeCalendarDayTap,
} from '../club/calendar-view-model';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('C1 抽屉档位收进「更多选项」', () => {
  const source = readSource('../components/motion/MultiDetentSpringSheet.tsx');

  it('保留三档位定义与默认值，默认折叠在「更多选项」里', () => {
    expect(source).toContain("const SNAP_POINTS = ['45%', '62%', '88%'] as const;");
    expect(source).toContain("const DETENT_CHIPS: readonly string[] = ['45% 速记', '62% 标准', '88% 全幅'];");
    expect(source).toContain('const [detentOptionsOpen, setDetentOptionsOpen] = useState(false);');
    expect(source).toContain('label="更多选项"');
    expect(source).toContain('detentOptionsOpen && !pasteCompact');
    expect(source).toContain('setDetentOptionsOpen((previous) => !previous)');
    // 默认 open 仍吸附到 62%。
    expect(source).toContain('const open = useCallback(\n    (index: number = 1) => {');
  });
});

describe('C2 导入里的题包收进「高级导入」', () => {
  const source = readSource('../components/motion/MultiDetentSpringSheet.tsx');

  it('高级导入默认收起，展开后才渲染题包 (.glint.json)', () => {
    expect(source).toContain('const [advancedImportOpen, setAdvancedImportOpen] = useState(false);');
    expect(source).toContain("label: '题包 (.glint.json)'");
    expect(source).toContain('const ADVANCED_IMPORT_ITEMS');
    expect(source).toContain('title="高级导入"');
    expect(source).toContain('advancedImportOpen ?');
    expect(source).toContain('setAdvancedImportOpen((previous) => !previous)');
    expect(source).toContain('handleImportPress(item)');
    // 主列表不再直接平铺题包，EPUB / TXT / 粘贴长文仍在主列表。
    const primaryBlock = source.slice(
      source.indexOf('const IMPORT_ITEMS'),
      source.indexOf('const ADVANCED_IMPORT_ITEMS'),
    );
    expect(primaryBlock).toContain("kind: 'epub'");
    expect(primaryBlock).toContain("kind: 'txt'");
    expect(primaryBlock).toContain("kind: 'article'");
    expect(primaryBlock).not.toContain("kind: 'pack'");
  });

  it('收起态「高级导入」副标题不露出题包 / .glint.json', () => {
    const toggleStart = source.indexOf('title="高级导入"');
    const expandedListStart = source.indexOf('{advancedImportOpen', toggleStart);
    expect(toggleStart).toBeGreaterThan(-1);
    expect(expandedListStart).toBeGreaterThan(toggleStart);
    const toggleBlock = source.slice(toggleStart, expandedListStart);
    expect(toggleBlock).toContain('meta="完整书包升级、绑定本地书等进阶功能"');
    expect(toggleBlock).not.toContain('题包');
    expect(toggleBlock).not.toContain('.glint.json');
  });
});

describe('C2b 建书成功提示量词统一为「本」', () => {
  const source = readSource('../library/use-library.ts');

  it('建书 toast 的 points 为 +1 本，不再出现 +1 册', () => {
    expect(source).toContain("points: '+1 本'");
    expect(source).not.toContain("points: '+1 册'");
  });
});

describe('C3 情境对练隐藏 UI 入口但保留代码', () => {
  const source = readSource('../practice/PracticeScreen.tsx');

  it('入口开关为 false，Chip 受控隐藏；RoleplayPanel 与逻辑保留', () => {
    expect(source).toContain('const ROLEPLAY_ENTRY_VISIBLE = false;');
    expect(source).toContain('{ROLEPLAY_ENTRY_VISIBLE ? (');
    expect(source).toContain('onPress={handleSelectRoleplay}');
    expect(source).toContain('function RoleplayPanel(');
    expect(source).toContain("const handleSelectRoleplay = useCallback");
    expect(source).toContain("practiceModeLabel('roleplay', dueCount)");
  });
});

describe('C4 设置页加入方式默认只露出邀请码加入', () => {
  const source = readSource('../settings/SettingsOverlay.tsx');

  it('换机码恢复 / 创建新书院收进默认收起的「更多方式」', () => {
    expect(source).toContain('const [moreJoinModesOpen, setMoreJoinModesOpen] = useState(false);');
    expect(source).toContain('label="邀请码加入"');
    expect(source).toContain('label="更多方式"');
    expect(source).toContain('label="换机码恢复"');
    expect(source).toContain('label="创建新书院"');
    const moreChipIndex = source.indexOf('label="更多方式"');
    const moreBlockStart = source.indexOf('{moreJoinModesOpen ? (', moreChipIndex);
    const transferIndex = source.indexOf('label="换机码恢复"');
    const bootstrapIndex = source.indexOf('label="创建新书院"');
    expect(moreBlockStart).toBeGreaterThan(moreChipIndex);
    expect(transferIndex).toBeGreaterThan(moreBlockStart);
    expect(bootstrapIndex).toBeGreaterThan(moreBlockStart);
    // 收起更多方式时回到邀请码加入表单。
    expect(source).toContain("setJoinMode('invite');");
  });
});

describe('C5 「退出书院」合并按钮与二次确认', () => {
  const settingsSource = readSource('../settings/SettingsOverlay.tsx');

  it('合并成单个按钮，确认框写清影响并保留两个底层接口', () => {
    expect(settingsSource).toContain('label={CLUB_LOGOUT_BUTTON_LABEL}');
    expect(settingsSource).not.toContain('label="退出本机"');
    expect(settingsSource).not.toContain('label={logoutAllLabel}');
    expect(settingsSource).toContain('logoutConfirmOpen');
    expect(settingsSource).toContain('logoutAllChoice');
    expect(settingsSource).toContain('CLUB_LOGOUT_IMPACT_COPY');
    expect(settingsSource).toContain('CLUB_LOGOUT_ALL_OPTION_LABEL');
    expect(settingsSource).toContain('CLUB_LOGOUT_CANCEL_LABEL');
    expect(settingsSource).toContain('CLUB_LOGOUT_CONFIRM_ACTION_LABEL');
    expect(settingsSource).toContain('logoutCurrentDevice(driver, expoSecureSecretStore)');
    expect(settingsSource).toContain('logoutAllMyDevices(driver, expoSecureSecretStore)');
    expect(settingsSource).toContain('registerSettingsDialogBackIntercept');
  });

  it('确认框文案与勾选项文案准确', () => {
    expect(CLUB_LOGOUT_BUTTON_LABEL).toBe('退出书院');
    expect(CLUB_LOGOUT_IMPACT_COPY).toBe(
      '本机的书和记录会保留，不再和书友同步；如需在其它手机上也退出，勾选『同时退出我所有设备』',
    );
    expect(CLUB_LOGOUT_ALL_OPTION_LABEL).toBe('同时退出我所有设备');
    expect(CLUB_LOGOUT_CONFIRM_TITLE).toBe('退出书院');
    expect(CLUB_LOGOUT_CONFIRM_ACTION_LABEL).toBe('确认退出');
    expect(CLUB_LOGOUT_CANCEL_LABEL).toBe('取消');
  });
});

describe('F2 拍一拍成功提示包含对方昵称', () => {
  const source = readSource('../club/use-club-tab.ts');

  it('成功时 toast「拍了拍 XX」，并保留已拍状态与 409 防重复逻辑', () => {
    expect(source).toContain('showPillToast({ message: `拍了拍 ${entry.displayName}`, kind: \'poke\' });');
    expect(source).toContain('if (entry.pokedTodayByMe)');
    expect(source).toContain("if (result.errorCode === 'club.poke_daily_limit')");
    expect(source).toContain('pokedTodayByMe: true');
  });
});

describe('F3 日历未打卡日期反馈与高亮说明', () => {
  const source = readSource('../club/ClubTabView.tsx');

  it('点按日期格由 onDayPress 反馈，不再改动本地打卡状态', () => {
    expect(source).toContain('onDayPress={(day, checked) => {');
    expect(source).toContain('message: describeCalendarDayTap(calendarModel.monthLabel, day, checked)');
    expect(source).not.toContain('onToggleDay={(day, checked) => {');
    expect(source).toContain('{CALENDAR_CHECKED_LEGEND_COPY}');
    expect(CALENDAR_CHECKED_LEGEND_COPY).toBe('深绿色表示已打卡');
    expect(describeCalendarDayTap('十二月', 3, false)).toBe('这天没有打卡');
    expect(describeCalendarDayTap('十二月', 3, true)).toBe('十二月3日已打卡');
  });

  it('展示型日历传入 onDayPress 时只上报、不改本地色块', () => {
    const calendarSource = readSource('../components/motion/CalendarWeekMonthMorph.tsx');
    expect(calendarSource).toContain('readonly onDayPress?: (day: number, checked: boolean) => void;');
    expect(calendarSource).toContain('if (onDayPress !== undefined) {\n        onDayPress(day, checkedDays.has(day));\n        return;\n      }');
  });
});

describe('F4 离线时书院页顶部提示', () => {
  const source = readSource('../club/use-club-tab.ts');
  const viewSource = readSource('../club/ClubTabView.tsx');

  it('仅在展示缓存数据时置离线，书院页按 offline 显示精确文案', () => {
    expect(CLUB_OFFLINE_BANNER_COPY).toBe('离线中，显示的是上次的数据');
    expect(source).toContain("setOffline(result.source === 'cache')");
    expect(source).toContain('readonly offline: boolean;');
    expect(source).toContain('offline,');
    expect(viewSource).toContain('{offline ? (');
    expect(viewSource).toContain('{CLUB_OFFLINE_BANNER_COPY}');
  });
});

describe('F5 点赞按钮点击区域 ≥ 44×44dp', () => {
  const source = readSource('../components/motion/HeartParticleSprayBurst.tsx');
  const viewSource = readSource('../club/ClubTabView.tsx');

  it('基础热区 48dp（layout.minTouchTarget）再叠加 hitSlop', () => {
    expect(source).toContain('minWidth: layout.minTouchTarget');
    expect(source).toContain('height: layout.minTouchTarget');
    expect(source).toContain('readonly hitSlop?: number;');
    expect(source).toContain('hitSlop={hitSlop > 0');
    expect(viewSource).toContain('hitSlop={8}');
  });
});
