/**
 * tests/ai-runtime-sot-frontend.test.mjs — MAJOR-1（B-1 最终 Gate）前端 Runtime SoT 合同专项测试。
 *
 * 被测合同：`defaultProfileId` 是「当前 AI 是否可用」的唯一生产事实源。
 *  - 可用性唯一判断：hasConfiguredAi → aiRuntimeReady（权威指针 + 该服务 readiness 三条件）
 *  - 当前模型显示（aiCurrentRuntimeModel —— VAN-62 批次 5 删除 Assistant 聊天层后，
 *    旧 aiRingModelName / aiStatusText / aiModeOnline 等聊天投影函数随产品移除；
 *    书见保留的共享等价入口即本测试断言的这组 Runtime SoT 函数）
 *  - Learning / 灵感 / 练习题 / 月度报告前置判断（hasConfiguredAi —— 全部经它）
 * 一律只认「已确认的权威指针 + 该 AI 服务 readiness」。legacy /v1/credentials 投影
 * （credentialStatus.hasKey / .model / .apiUrl）与 localStorage 旧 aiModel 只是兼容投影，
 * 禁止再作为可用性与当前模型的依据。
 *
 * 模式：与原 ai-ring-popover.test.mjs 同款——从 frontend/index.html 提取真实函数源码，
 * 在 vm 沙箱中运行，不复制任何产品逻辑。断言目标随批次 5 的产品剥离同步收口为
 * 当前真实存在的共享入口（见 frontend/index.html 4144-4168 Runtime SoT 块）。
 *
 * 运行：node tests/ai-runtime-sot-frontend.test.mjs（不依赖浏览器/后端，失败非零退出）
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const html = readFileSync(join(process.cwd(), 'frontend', 'index.html'), 'utf8');

/** 按「function NAME(」定位并做大括号配对，提取真实函数源码 */
function extractFn(name) {
  const marker = 'function ' + name + '(';
  const start = html.indexOf(marker);
  if (start < 0) throw new Error('function ' + name + ' not found in frontend/index.html');
  let i = html.indexOf('{', start), depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') { depth--; if (depth === 0) return html.slice(start, i + 1); }
  }
  throw new Error('unbalanced braces extracting ' + name);
}

// 当前书见前端真实存在的 Runtime SoT 共享入口（批次 5 后）。
const NAMES = [
  'aiProfileById', 'aiProfileReady', 'aiRuntimeDefaultProfile', 'aiRuntimeReady',
  'aiCurrentRuntimeModel', 'aiRuntimeActionHint', 'hasConfiguredAi',
];
// 聊天产品专属投影（aiStatusText/aiModeOnline/aiModeFallback/aiRingModelName/
// aiAssistant* / aiRuntimeKnown）已随批次 5 删除：显式断言其不再存在，
// 防止任何残留代码把它们当成可用性依据（fail-closed 合同的一半）。
const REMOVED_CHAT_PROJECTIONS = [
  'aiStatusText', 'aiModeOnline', 'aiModeFallback', 'aiRingModelName',
  'aiAssistantConversationById', 'aiAssistantRuntimeForConversation', 'aiAssistantCurrentRuntime',
  'aiRuntimeKnown',
];
const source = NAMES.map(extractFn).join('\n');

/**
 * 旧用户升级后的典型污染状态：legacy 投影看起来完全可用、localStorage 留着旧模型名，
 * 但权威指针 defaultProfileId 为空 —— 这时 Runtime 一定返回不可用，前端各判断必须与之一致。
 */
const LEGACY_PROJECTION = { enabled: true, hasKey: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-projection-model', keyTail: '4321' };

function createSandbox(state = {}) {
  const ctx = {
    credentialStatus: Object.assign({}, LEGACY_PROJECTION),
    DB: { settings: { aiModel: 'legacy-local-storage-model', aiUrl: 'https://legacy.test/v1' } },
    assistantState: { conversations: [], currentConversationId: null },
    aiProfiles: [],
    aiProfileDefaultId: null,
    aiProfileDefaultKnown: true,
    aiRuntimeProfile: null,
    assistantLastSource: '',
  };
  runInNewContext(source, ctx);
  Object.assign(ctx, state);
  const sb = { ctx, run(expr) { runInNewContext(expr, ctx); return ctx; } };
  sb.set = (expr) => runInNewContext(expr, ctx);
  return sb;
}

const READY = `{id:'p1',name:'当前服务',apiUrl:'https://runtime.test/v1',apiType:'chat-completions',defaultModel:'runtime-model',enabled:true,hasKey:true,keyTail:'1234'}`;
const USE_READY = `aiProfiles=[${READY}];aiProfileDefaultId='p1';aiProfileDefaultKnown=true;`;

let passed = 0, failed = 0;
function assertEq(actual, expected, msg) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { passed++; console.log('  ok - ' + msg); }
  else { failed++; console.error('  FAIL: ' + msg + '\n    expected: ' + JSON.stringify(expected) + '\n    actual:   ' + JSON.stringify(actual)); }
}

console.log('[结构] 共享 SoT 入口存在；聊天产品投影函数确已随批次 5 移除');
{
  for (const name of NAMES) {
    assertEq(html.includes('function ' + name + '('), true, `共享入口 ${name} 仍存在于 frontend/index.html`);
  }
  for (const name of REMOVED_CHAT_PROJECTIONS) {
    assertEq(html.includes('function ' + name + '('), false, `聊天投影 ${name} 不得再作为可用性依据（已随 Assistant 产品层移除）`);
  }
}

console.log('[MAJOR-1 核心] defaultProfileId=null + legacy hasKey=true → 前端一律判定不可用');
{
  const sb = createSandbox();
  assertEq(sb.ctx.hasConfiguredAi(), false, 'hasConfiguredAi()（Learning / Assistant 前置判断）为 false');
  assertEq(sb.ctx.aiRuntimeReady(), false, 'aiRuntimeReady()（运行时 readiness 唯一判断）为 false');
  assertEq(sb.ctx.aiCurrentRuntimeModel(), '', '当前模型显示为空（legacy 投影 model 与 localStorage aiModel 都不采信）');
  assertEq(sb.ctx.aiRuntimeActionHint().includes('选择当前 AI 服务'), true, '提示文案指向「选择当前 AI 服务」');
}

console.log('[MAJOR-1] legacy 投影存在但指针未确认（读取失败）→ 不可用，且绝不凭列表内容宣称可用');
{
  const sb = createSandbox();
  sb.set('aiProfileDefaultKnown=false;aiProfileDefaultId="p1";aiProfiles=[' + READY + '];');
  assertEq(sb.ctx.hasConfiguredAi(), false, '指针未确认时不得凭列表内容推断可用');
  assertEq(sb.ctx.aiRuntimeReady(), false, 'readiness 同样为 false（原 aiStatusText 待确认语义的判定入口）');
  assertEq(sb.ctx.aiCurrentRuntimeModel(), '', '指针未确认时不显示当前模型');
}

console.log('[MAJOR-1] 指针指向不存在 / 未纳入列表的服务：可经启动期只读投影判定，但 readiness 不成立即为不可用');
{
  const missing = createSandbox();
  missing.set('aiProfileDefaultId="ghost";aiProfileDefaultKnown=true;');
  assertEq(missing.ctx.hasConfiguredAi(), false, '指针指向未知服务 → 不可用（fail-closed）');
  assertEq(missing.ctx.aiRuntimeReady(), false, '未知服务 readiness 为 false（原「未选择 AI 服务」语义的判定入口）');

  const viaRuntimeProfile = createSandbox();
  viaRuntimeProfile.set('aiRuntimeProfile=' + READY + ';aiProfileDefaultId="p1";aiProfileDefaultKnown=true;');
  assertEq(viaRuntimeProfile.ctx.hasConfiguredAi(), true, '列表未加载时，按权威指针读到的服务投影即为依据');
  assertEq(viaRuntimeProfile.ctx.aiRuntimeReady(), true, 'readiness 成立（原「在线 AI」状态的判定入口）');
  assertEq(viaRuntimeProfile.ctx.aiCurrentRuntimeModel(), 'runtime-model', '当前模型显示 Runtime SoT 的 defaultModel');
}

console.log('[MAJOR-1] readiness 三种破坏形态（draft / 停用 / 无 Key）都不得显示在线或有当前模型');
{
  for (const [label, patch] of [['defaultModel 为空的 draft', { defaultModel: null }], ['已停用', { enabled: false }], ['未配置 Key', { hasKey: false }]]) {
    const sb = createSandbox();
    sb.set(`aiProfiles=[Object.assign({},${READY},${JSON.stringify(patch)})];aiProfileDefaultId='p1';aiProfileDefaultKnown=true;`);
    assertEq(sb.ctx.hasConfiguredAi(), false, `${label}：hasConfiguredAi() 为 false`);
    assertEq(sb.ctx.aiRuntimeReady(), false, `${label}：aiRuntimeReady() 为 false`);
    assertEq(sb.ctx.aiCurrentRuntimeModel(), '', `${label}：不显示当前模型`);
  }
}

console.log('[MAJOR-1] 可用服务的正常状态语义保持不变（可用 / 取消默认后立即失效）');
{
  const online = createSandbox();
  online.set(USE_READY);
  assertEq(online.ctx.hasConfiguredAi(), true, 'readiness 成立 → 可用');
  assertEq(online.ctx.aiRuntimeReady(), true, 'aiRuntimeReady() 为 true');
  assertEq(online.ctx.aiCurrentRuntimeModel(), 'runtime-model', '显示当前模型');

  const offlineButLegacyLooksReady = createSandbox();
  offlineButLegacyLooksReady.set(USE_READY + 'aiProfileDefaultId=null;');
  assertEq(offlineButLegacyLooksReady.ctx.aiCurrentRuntimeModel(), '', '取消默认后即使列表里仍有可用服务，也不显示当前模型');
  assertEq(offlineButLegacyLooksReady.ctx.hasConfiguredAi(), false, '取消默认后 AI 功能前置判断必须为不可用');
}

console.log('[MAJOR-1] 当前模型名只可能来自 Runtime SoT，绝不来自 legacy / localStorage');
{
  const sb = createSandbox();
  sb.set(USE_READY);
  const legacyLeaks = ['legacy-projection-model', 'legacy-local-storage-model'];
  const shown = sb.ctx.aiCurrentRuntimeModel();
  assertEq(legacyLeaks.some((value) => shown.includes(value)), false, '显示的模型名不含任何 legacy / localStorage 值');
  assertEq(shown, 'runtime-model', '显示设备级 Runtime SoT 的 defaultModel');
}

console.log('\n通过 ' + passed + ' 项，失败 ' + failed + ' 项');
process.exit(failed ? 1 : 0);
