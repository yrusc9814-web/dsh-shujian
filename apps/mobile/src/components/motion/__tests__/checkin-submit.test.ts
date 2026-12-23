/**
 * T-M5-UX3（VAN-316）组 C：底栏「+」新建抽屉打卡与草稿保护。
 *
 * 覆盖验收点：
 * - UX-10：空串（含纯空白）点保存只弹「先写一句再保存」，不调用写入、不清空、不关闭；
 * - UX-01：提交中 busy / 单飞防连点；返回 true 才清空并关闭；false / 抛错保留原文、
 *   不关闭、提示错误且可重试；
 * - 统一共享开关：与首页共用同一组语义 / 组件，默认关 = 分享给书友、未入书院不显示、
 *   退出书院复位默认关。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  CHECKIN_EMPTY_TOAST,
  CHECKIN_ONLY_ME_LABEL,
  CHECKIN_ONLY_ME_OFF_HINT,
  CHECKIN_ONLY_ME_ON_HINT,
  CHECKIN_SAVE_FAILED_TOAST,
  buildCheckinShareChoice,
  buildCheckinSubmitRequest,
  resolveCheckinOnlyMe,
  resolveCheckinOnlyMeHint,
  shouldShowCheckinShareToggle,
  toggleCheckinOnlyMe,
} from '../../../library/checkin-visibility';
import { createCheckinSubmitController } from '../checkin-submit';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

function mobileRoot(): string {
  const url = new URL('../../../..', import.meta.url);
  return decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
}

function collectProductionSources(directory: string): string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') {
        continue;
      }
      collected.push(...collectProductionSources(fullPath));
      continue;
    }
    if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      collected.push(fullPath);
    }
  }
  return collected;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface HarnessOptions {
  readonly draft?: string;
  readonly joinedClub?: boolean;
  readonly onlyMe?: boolean;
  readonly submit?: () => Promise<boolean>;
}

function makeHarness(options: HarnessOptions = {}) {
  const state = {
    draft: options.draft ?? '记一句',
    joinedClub: options.joinedClub ?? true,
    onlyMe: options.onlyMe ?? false,
    closed: 0,
    cleared: 0,
  };
  const submit = vi.fn(options.submit ?? (async () => true));
  const onToast = vi.fn();
  const onBusyChange = vi.fn();
  const onSuccess = vi.fn(() => {
    // 模拟抽屉：只有成功回调才清空输入并关闭。
    state.draft = '';
    state.onlyMe = false;
    state.cleared += 1;
    state.closed += 1;
  });
  const controller = createCheckinSubmitController({
    getDraft: () => state.draft,
    getJoinedClub: () => state.joinedClub,
    getOnlyMe: () => state.onlyMe,
    submit,
    onToast,
    onBusyChange,
    onSuccess,
  });
  return { controller, state, submit, onToast, onBusyChange, onSuccess };
}

describe('UX-10 空串拦截对齐首页', () => {
  it.each(['', '   ', '\n\t  '])('草稿 %j 点保存：弹「先写一句再保存」，不写入、不清空、不关闭', async (draft) => {
    const h = makeHarness({ draft });
    const outcome = await h.controller.submit();

    expect(outcome).toBe('empty');
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.onSuccess).not.toHaveBeenCalled();
    expect(h.state.draft).toBe(draft);
    expect(h.state.closed).toBe(0);
    expect(h.state.cleared).toBe(0);
    expect(h.onBusyChange).not.toHaveBeenCalled();
    expect(h.onToast).toHaveBeenCalledTimes(1);
    expect(h.onToast).toHaveBeenCalledWith({ message: '先写一句再保存', kind: 'poke' });
    expect(CHECKIN_EMPTY_TOAST).toEqual({ message: '先写一句再保存', kind: 'poke' });
  });
});

describe('UX-01 异步确认 + 失败保留草稿 + 防连点', () => {
  it('提交中 busy/单飞：连点只触发一次写入，状态进行中，完成后复位', async () => {
    const gate = deferred<boolean>();
    const submit = vi.fn(() => gate.promise);
    const h = makeHarness({ draft: '记一句', submit });

    const first = h.controller.submit();
    // 占锁是同步的：同一 tick 内就进入 busy，再次点击直接丢弃。
    expect(h.controller.isBusy()).toBe(true);
    expect(h.onBusyChange).toHaveBeenNthCalledWith(1, true);

    const duplicates = [
      h.controller.submit(),
      h.controller.submit(),
      h.controller.submit(),
      h.controller.submit(),
    ];
    expect(await Promise.all(duplicates)).toEqual([null, null, null, null]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith('记一句', { sharedToClub: true });

    gate.resolve(true);
    expect(await first).toBe('success');
    expect(h.onSuccess).toHaveBeenCalledTimes(1);
    expect(h.state.draft).toBe('');
    expect(h.state.closed).toBe(1);
    expect(h.onBusyChange).toHaveBeenLastCalledWith(false);
    expect(h.controller.isBusy()).toBe(false);
  });

  it('返回 true 才清空输入框并关闭抽屉', async () => {
    const h = makeHarness({ draft: ' 记一句 ', submit: async () => true });
    const outcome = await h.controller.submit();

    expect(outcome).toBe('success');
    expect(h.submit).toHaveBeenCalledWith('记一句', { sharedToClub: true });
    expect(h.onSuccess).toHaveBeenCalledTimes(1);
    expect(h.state.cleared).toBe(1);
    expect(h.state.closed).toBe(1);
    expect(h.onToast).not.toHaveBeenCalled();
  });

  it('返回 false 保留原文、不关闭、弹错误提示，重试成功后才关闭', async () => {
    const submit = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const h = makeHarness({ draft: '留着的草稿', submit });

    expect(await h.controller.submit()).toBe('rejected');
    expect(h.onSuccess).not.toHaveBeenCalled();
    expect(h.state.draft).toBe('留着的草稿');
    expect(h.state.closed).toBe(0);
    expect(h.onToast).toHaveBeenCalledWith(CHECKIN_SAVE_FAILED_TOAST);
    expect(h.controller.isBusy()).toBe(false);

    // 用户直接重试：第二次成功才清空并关闭。
    expect(await h.controller.submit()).toBe('success');
    expect(submit).toHaveBeenCalledTimes(2);
    expect(h.onSuccess).toHaveBeenCalledTimes(1);
    expect(h.state.draft).toBe('');
    expect(h.state.closed).toBe(1);
  });

  it('抛错同样保留原文、不关闭、提示错误，且可重试', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(true);
    const h = makeHarness({ draft: '抛错也别丢', submit });

    expect(await h.controller.submit()).toBe('error');
    expect(h.onSuccess).not.toHaveBeenCalled();
    expect(h.state.draft).toBe('抛错也别丢');
    expect(h.state.closed).toBe(0);
    expect(h.onToast).toHaveBeenCalledWith(CHECKIN_SAVE_FAILED_TOAST);
    expect(h.onBusyChange).toHaveBeenLastCalledWith(false);
    expect(h.controller.isBusy()).toBe(false);

    expect(await h.controller.submit()).toBe('success');
    expect(submit).toHaveBeenCalledTimes(2);
    expect(h.onSuccess).toHaveBeenCalledTimes(1);
  });
});

describe('统一共享开关（仅自己可见）', () => {
  it('文案与首页完全一致', () => {
    expect(CHECKIN_ONLY_ME_LABEL).toBe('仅自己可见');
    expect(CHECKIN_ONLY_ME_OFF_HINT).toBe('关闭时打卡会分享给书院书友');
    expect(CHECKIN_ONLY_ME_ON_HINT).toBe('这条打卡只有自己看得到');
    expect(resolveCheckinOnlyMeHint(false)).toBe(CHECKIN_ONLY_ME_OFF_HINT);
    expect(resolveCheckinOnlyMeHint(true)).toBe(CHECKIN_ONLY_ME_ON_HINT);
  });

  it('默认关 = 分享给书友；打开 = sharedToClub false', () => {
    expect(buildCheckinShareChoice(true, false)).toEqual({ sharedToClub: true });
    expect(buildCheckinShareChoice(true, true)).toEqual({ sharedToClub: false });
    expect(buildCheckinShareChoice(false, false)).toBeUndefined();
    expect(buildCheckinShareChoice(false, true)).toBeUndefined();
  });

  it('未加入书院不显示开关；退出书院后复位为默认关', () => {
    expect(shouldShowCheckinShareToggle(false)).toBe(false);
    expect(shouldShowCheckinShareToggle(true)).toBe(true);
    // 打开状态下退出书院：立即按默认关生效，且再次加入时不会沿用上次打开的值。
    expect(resolveCheckinOnlyMe({ onlyMe: true, joinedClub: false })).toBe(false);
    expect(toggleCheckinOnlyMe({ onlyMe: true, joinedClub: false })).toBe(false);
    expect(resolveCheckinOnlyMe({ onlyMe: true, joinedClub: true })).toBe(true);
    expect(resolveCheckinOnlyMe({ onlyMe: false, joinedClub: true })).toBe(false);
  });

  it('提交请求按首页同一口径带入共享选择', () => {
    expect(buildCheckinSubmitRequest({ draft: ' 一句 ', joinedClub: true, onlyMe: false })).toEqual(
      { kind: 'save', note: '一句', shareChoice: { sharedToClub: true } },
    );
    expect(buildCheckinSubmitRequest({ draft: '一句', joinedClub: true, onlyMe: true })).toEqual({
      kind: 'save',
      note: '一句',
      shareChoice: { sharedToClub: false },
    });
    expect(buildCheckinSubmitRequest({ draft: '一句', joinedClub: false, onlyMe: false })).toEqual({
      kind: 'save',
      note: '一句',
      shareChoice: undefined,
    });
  });

  it('默认只写一句的控制器提交时分享给书友（未打开仅自己可见）', async () => {
    const h = makeHarness({ draft: '默认分享', joinedClub: true, onlyMe: false });
    await h.controller.submit();
    expect(h.submit).toHaveBeenCalledWith('默认分享', { sharedToClub: true });
  });

  it('打开仅自己可见后提交，显式传 sharedToClub: false', async () => {
    const h = makeHarness({ draft: '只给自己', joinedClub: true, onlyMe: true });
    await h.controller.submit();
    expect(h.submit).toHaveBeenCalledWith('只给自己', { sharedToClub: false });
  });
});

describe('新建抽屉 / 宿主 / 数据层接线', () => {
  const sheetSource = readSource('../MultiDetentSpringSheet.tsx');
  const indexSource = readSource('../../../../app/index.tsx');
  const librarySource = readSource('../../../library/use-library.ts');
  const todaySource = readSource('../../../today/TodayTab.tsx');
  const toggleSource = readSource('../../CheckinVisibilityToggle.tsx');
  const clubTabSource = readSource('../../../club/ClubTabView.tsx');

  it('抽屉：空串 / 单飞走共享控制器，按钮 busy 显示「正在保存…」并禁用', () => {
    expect(sheetSource).toContain('createCheckinSubmitController');
    expect(sheetSource).toContain('showPillToast(toast)');
    expect(sheetSource).toContain('saved === true');
    expect(sheetSource).toContain("label={checkinBusy ? '正在保存…' : '保存打卡'}");
    expect(sheetSource).toContain('disabled={checkinBusy}');
    expect(sheetSource).toContain('accessibilityLabel={checkinEmpty ? \'先写一句再保存\' : \'保存打卡\'}');
    // R2-01：保存打卡期间锁定输入框编辑，防止提交中改写草稿。
    const checkinInputBlock = sheetSource.slice(
      sheetSource.indexOf('value={note}'),
      sheetSource.indexOf('accessibilityLabel="读书打卡输入框"'),
    );
    expect(checkinInputBlock).toContain('editable={!checkinBusy}');
    // 只有成功回调才清空输入并关闭抽屉。
    expect(sheetSource).toContain("setNote('');");
    expect(sheetSource).toContain('resetOnlyMe();');
    expect(sheetSource).toContain('closeRef.current();');
  });

  it('抽屉：复用首页同一「仅自己可见」组件与 hook，移除旧分享 Chip', () => {
    expect(sheetSource).toContain('CheckinVisibilityToggle');
    expect(sheetSource).toContain('useCheckinOnlyMe(hasClubSession)');
    expect(sheetSource).not.toContain('同步分享到书院动态');
    expect(sheetSource).not.toContain('shareToClub');
    expect(sheetSource).toContain('=> Promise<boolean>;');
  });

  it('app/index.tsx：onCheckinNote 透传 shareChoice 并返回 Promise<boolean>', () => {
    expect(indexSource).toContain(
      'async (note: string, shareChoice?: SaveCheckinShareChoice): Promise<boolean> => {',
    );
    expect(indexSource).toContain('const saved = await library.saveCheckin(note, shareChoice);');
    expect(indexSource).toContain('return saved;');
    // T-M5-UX3-round2：存档成功同时递增今日页与书院页刷新令牌，书院页日历立即变绿。
    expect(indexSource).toMatch(
      /if \(saved\) \{\s*setTodayRefreshToken\(\(previous\) => previous \+ 1\);\s*(?:\/\/[^\n]*\n\s*)?setClubRefreshToken\(\(previous\) => previous \+ 1\);\s*\}/,
    );
  });

  it('生产代码（src 与 app）不再残留旧开关文案「同步分享到书院动态」', () => {
    expect(clubTabSource).not.toContain('同步分享到书院动态');
    const root = mobileRoot();
    const files = [
      ...collectProductionSources(join(root, 'src')),
      ...collectProductionSources(join(root, 'app')),
    ];
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((filePath) =>
      readFileSync(filePath, 'utf8').includes('同步分享到书院动态'),
    );
    expect(offenders).toEqual([]);
  });

  it('use-library：saveCheckin 成功返回 true，失败 / 空串 / 未就绪返回 false 并弹提示', () => {
    expect(librarySource).toContain(
      'readonly saveCheckin: (note: string, shareChoice?: SaveCheckinShareChoice) => Promise<boolean>;',
    );
    expect(librarySource).toContain(
      'async (note: string, shareChoice?: SaveCheckinShareChoice): Promise<boolean> => {',
    );
    expect(librarySource).toContain('showPillToast(CHECKIN_EMPTY_TOAST);');
    expect(librarySource).toContain('if (trimmed.length === 0) {');
    expect(librarySource).toContain('showPillToast(CHECKIN_SAVE_FAILED_TOAST);');
    expect(librarySource).toContain('return true;');
    expect(librarySource).toContain('return false;');
  });

  it('开关 hook：默认关、未入书院不显示、退出书院复位默认关', () => {
    expect(toggleSource).toContain('const [onlyMe, setOnlyMe] = useState(false);');
    expect(toggleSource).toMatch(/if \(!joinedClub\) \{\s*setOnlyMe\(false\);/);
    expect(toggleSource).toContain('onlyMe: resolveCheckinOnlyMe({ onlyMe, joinedClub })');
    expect(toggleSource).toContain('showShareToggle: shouldShowCheckinShareToggle(joinedClub)');
    expect(toggleSource).toContain('accessibilityRole="switch"');
    expect(toggleSource).toContain('accessibilityLabel={CHECKIN_ONLY_ME_LABEL}');
  });

  it('首页与抽屉共用同一个开关组件（不再各自维护一份开关 JSX）', () => {
    expect(todaySource).toContain('CheckinVisibilityToggle');
    expect(todaySource).toContain('useCheckinOnlyMe(joinedClub)');
    expect(todaySource).not.toContain('关闭时打卡会分享给书院书友');
    expect(todaySource).not.toContain('accessibilityLabel="仅自己可见"');
    expect(toggleSource).toContain('CHECKIN_ONLY_ME_LABEL');
    expect(toggleSource).toContain('resolveCheckinOnlyMeHint');
    expect(toggleSource).toContain('toggleCheckinOnlyMe');
  });

  it('R2-01：首页打卡保存期间锁定输入框与「仅自己可见」开关', () => {
    const composerBlock = todaySource.slice(
      todaySource.indexOf('function CheckinComposer('),
      todaySource.indexOf('export function TodayTab('),
    );
    expect(composerBlock).toContain('editable={!busy}');
    expect(composerBlock).toContain(
      '<CheckinVisibilityToggle onlyMe={onlyMe} onToggle={onToggleOnlyMe} disabled={busy} />',
    );
  });
});
