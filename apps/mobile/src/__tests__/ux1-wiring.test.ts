/**
 * T-M5-UX1 宿主接线源码断言（VAN-313）。
 *
 * 纯函数单测已经覆盖各项决策；这里专门钉住「宿主真的接上了」：
 * - 冲榜赛物理返回走答题层 requestClose（答题中先弹确认）；
 * - 阅读器拿到真实 hasClubSession，共享开关不会默认灰掉；
 * - 金句本按来源页签返回；
 * - 抽屉关闭前收键盘、keyboardBlurBehavior 不再 restore；
 * - 成功提示停留 ≥ 3 秒；
 * - 展台调试区两处都被 __DEV__ gate 包住。
 *
 * 只读源码，不加载 React / RN。
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  const url = new URL(relativePath, import.meta.url);
  const filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  return readFileSync(filePath, 'utf8');
}

describe('app/index.tsx 宿主接线', () => {
  const source = readSource('../../app/index.tsx');

  it('冲榜赛物理返回走答题层 requestClose，而不是直接 setSprintQuizId(null)', () => {
    expect(source).toContain('const sprintQuizRef = useRef<SprintQuizOverlayHandle>(null)');
    expect(source).toContain('handle.requestClose()');
    expect(source).toContain('ref={sprintQuizRef}');
    // back-priority 的两个入口都必须走 requestClose。
    expect(source).toContain('requestCloseSprintQuiz();');
    expect(source).not.toContain('if (sprintQuizId !== null) {\n          setSprintQuizId(null);');
  });

  it('阅读器拿到真实书院会话状态', () => {
    expect(source).toContain('hasClubSession={library.hasClubSession}');
  });

  it('金句本记录来源页签，关闭时原路返回', () => {
    expect(source).toContain("handleOpenFavoritesFrom('today')");
    expect(source).toContain("handleOpenFavoritesFrom('club')");
    expect(source).toContain('closeFavoritesState(favoritesOriginRef.current)');
    expect(source).toContain('onClose={handleCloseFavorites}');
  });

  it('成功提示停留 3200ms（≥ 3 秒），并保留抽屉关闭后的点击保护', () => {
    expect(source).toContain('stayDurationMs={3200}');
    expect(source).toContain('shouldIgnoreCreatePress');
  });
});

describe('新建抽屉接线', () => {
  const source = readSource('../components/motion/MultiDetentSpringSheet.tsx');

  it('关闭前先收键盘，keyboardBlurBehavior 不再 restore 回弹', () => {
    expect(source).toContain('Keyboard.dismiss()');
    expect(source).toContain('keyboardBlurBehavior="none"');
    // 注释里可以解释旧值，但 JSX 属性不能还是 restore。
    expect(source).not.toMatch(/^\s*keyboardBlurBehavior="restore"/m);
  });

  it('粘贴长文用同步单飞锁、内联错误与草稿', () => {
    expect(source).toContain('createSingleFlight');
    expect(source).toContain('pasteError');
    expect(source).toContain('readPasteDraft');
    expect(source).toContain('writePasteDraft');
    expect(source).toContain('已恢复上次没保存的内容');
  });
});

describe('书院页接线', () => {
  const source = readSource('../club/ClubTabView.tsx');

  it('展台调试与探针两处都走 __DEV__ gate', () => {
    const gates = [...source.matchAll(/shouldRenderDevProbe\(__DEV__\)/g)];
    expect(gates).toHaveLength(2);
  });

  it('进行中卡片使用统一文案函数，旧「继续 5 分钟限时冲榜」已移除', () => {
    expect(source).toContain('buildSprintInProgressCopy(sprintRemainingSeconds)');
    expect(source).not.toContain('继续 5 分钟限时冲榜');
  });
});

describe('设置页加入表单接线', () => {
  const source = readSource('../settings/SettingsOverlay.tsx');

  it('DB 未就绪时不再静默 return，按钮显示「正在准备…」并给出可见错误', () => {
    expect(source).toContain('本机还在准备，请稍等一秒再点');
    expect(source).toContain("'正在准备…'");
    expect(source).toContain('disabled={clubBusy || driver === null}');
  });

  it('本地校验一次全报、错误写进字段、昵称按码点计数', () => {
    expect(source).toContain('validateJoinForm');
    expect(source).toContain('joinFormErrors');
    expect(source).toContain('joinGeneralError');
    expect(source).toContain('countNameCodePoints');
    expect(source).toContain('error={joinFormErrors.inviteCode ?? null}');
    expect(source).toContain('error={joinFormErrors.name ?? null}');
  });
});

describe('阅读器共享接线', () => {
  const source = readSource('../reader/BookReaderOverlay.tsx');

  it('共享可用性从 hasClubSession + packId 统一计算，并传给段落面板', () => {
    expect(source).toContain('hasClubSession = false');
    expect(source).toContain('resolveShareAvailability({ hasClubSession, packId: session.packId })');
    expect(source).toContain('shareAvailability={shareAvailability}');
  });
});