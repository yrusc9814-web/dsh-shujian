/**
 * tests/ai-provider-frontend.test.mjs — Phase B-1「AI 服务」设置前端专项测试（UX 重构版 + Integration 合同）
 *
 * 被测体验（用户概念统一为「AI 服务」，不再出现 Profile/draft/Catalog 等开发术语）：
 *  - 设置页唯一 AI 入口：摘要视图（当前服务 / 状态 / 管理）+「管理」子视图（卡片列表 / 添加 / 编辑）
 *  - 添加流程：填 名称/地址/密钥 → 获取模型（连接验证 + 拉取模型列表）→ 选默认模型 → 保存 AI 服务
 *    → 询问是否设为默认服务（绝不自动设默认）
 *  - 保存编排（B-1 收口冻结合同）：保存前深验证（POST .../generation-test，真实 1-token 生成探测，
 *    失败零持久化）→ 单次原子写（新增 = POST / provider-profiles 携带 apiKey；编辑 = PATCH 携带
 *    apiKey；后端 Vault 与 DB 同一次受控写操作，失败不留半成品、不覆盖旧配置）
 *    → 持久目录 refresh（唯一持久写路径；失败如实提示「已保存但同步失败」，不回滚配置）
 *  - 编辑连续流程：改地址/协议不重输 Key → models-preview（saved Key 服务端解析，纯读零持久化）
 *  - 获取模型前端状态机：未获取/获取中/连接失败/配置已修改请重新获取；
 *    url/key/apiType 修改使旧结果立即失效，其他字段不影响
 *  - 稳定错误类别 → 中文文案映射（AUTH_FAILED/UNREACHABLE/TIMEOUT/UPSTREAM_ERROR/PROBE_FAILED）；
 *    成功当且仅当 {ok:true,code:'CONNECTED'}（CONNECTION_OK 已冻结移除）
 *  - 获取失败与连接成功分离显示，可再次点击「获取模型」重试，不抹掉连接成功；
 *    首次获取失败由后端 catalogState='failed' 持久表达，重开编辑器不误导成「从未获取」
 *  - 危险操作分层：清除密钥/停用/删除/取消默认；默认服务的阻止原因直接说明；删除二次确认
 *
 * 架构（沿用真实页面模式）：
 *  - 静态前端（端口 4196）加载真实 frontend/index.html，不 fake 任何产品逻辑
 *  - 假后端（端口 4197）按冻结合同逐字段实现；connection-test / models-preview / generation-test
 *    与模型同步均集中在假后端实现，前端侧则集中在 aiSvcTestConnectionRequest / aiSvcPreviewModels /
 *    aiSvcGenerationProbe / aiSvcFetchModelsDirect / aiSvcRefreshProfileModels 包装函数
 *  - 完整 API Key 只允许出现在 PUT .../key、connection-test、generation-test 与 legacy models 请求体里；
 *    结束时对 DOM / storage / console 做泄漏扫描
 *
 * 运行：node tests/ai-provider-frontend.test.mjs
 */
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const WEB_PORT = 4196;
const API_PORT = 4197;
const WEB_ORIGIN = `http://127.0.0.1:${WEB_PORT}`;
const WEB_BASE = `${WEB_ORIGIN}/`;
const API_BASE = `http://127.0.0.1:${API_PORT}`;

/* ================= 静态前端服务器 ================= */
const root = process.cwd();
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json' };
const staticServer = createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const safePath = normalize(urlPath).replace(/^([./\\])+/, '');
  const filePath = join(root, 'frontend', safePath === 'index.html' || safePath === '' ? 'index.html' : safePath);
  if (!filePath.startsWith(join(root, 'frontend'))) { res.writeHead(403); res.end(); return; }
  res.setHeader('Content-Type', mime[extname(filePath).toLowerCase()] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');
  createReadStream(filePath).on('error', () => { res.writeHead(404); res.end('not found'); }).pipe(res);
});
await new Promise((resolve) => staticServer.listen(WEB_PORT, '127.0.0.1', resolve));

/* ================= 假后端：冻结合同实现 ================= */
const FAKE_KEY = 'sk-b1-frontend-secret-9999';
const LEGACY_KEY = 'sk-b1-legacy-secret-4321';
const SECOND_KEY = 'sk-b1-second-key-2222';
const XSS_NAME = '<img src=x onerror="window.__b1Xss=1">同名';
const BANNED_TERMS = ['Profile', 'profile', 'draft', 'defaultModel', 'Catalog', 'catalog', 'Runtime', 'runtime', 'Provider'];

const db = {
  profiles: [],
  profileModels: new Map(), // profileId -> ModelView[]
  defaultProfileId: null,
  idCounter: 0,
};
const vault = new Map();   // credentialRef -> apiKey（只进不出，公开响应绝不回传）
const upstream = { models: ['m-alpha', 'm-beta'], modelsFail: false, modelsEmpty: false };
// 保存原子性注入：true 时 Vault 写失败（POST/PATCH 的 apiKey 路径）→ 服务/配置绝不落地
let vaultWriteFail = false;
// connection-test 失败注入：'ok'（默认成功）| 'auth' | 'unreachable' | 'timeout' | 'upstream' | 'probe' | 'raw502'
let connectionTestMode = 'ok';
const connectionTestBodies = []; // {method,path,contentType,body} 记录请求体
// 保存前深验证（generation-test）注入：'ok'（默认成功）| 'probe'（PROBE_FAILED）| 'auth'
let generationTestMode = 'ok';
const generationTestBodies = [];
const requests = [];
const unmatched = [];

/* MAJOR-1 / MAJOR-2 场景状态：
   - legacyVaultUser：非 null 表示「Key 已在服务端 Vault（legacy 投影 hasKey=true / model 有值）」；
     投影在 defaultProfileId 仍为 null 时按真实后端语义透出（legacyGetStatus 的兼容投影）。
   - legacyMigrationCalls：迁移端点被调用的记录（幂等断言用）。 */
let legacyVaultUser = null;
const LEGACY_VAULT_KEY = 'sk-b1-legacy-vault-only-7777';
const legacyMigrationCalls = [];
function setLegacyVaultUser(state) { legacyVaultUser = state; if (state) vault.set('legacy', LEGACY_VAULT_KEY); }

function mkProfile({ id, name, apiUrl, apiType = 'chat-completions', defaultModel = null, enabled = true }) {
  const credentialRef = `ref-${id}`;
  return { id, name, normalizedName: name.toLowerCase(), apiUrl, apiType, credentialRef, defaultModel, enabled, catalogFetchedAt: null, catalogStale: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}
const catalogStateOf = (p) => (!p.catalogFetchedAt ? (p.catalogStale ? 'failed' : 'never-fetched') : (p.catalogStale ? 'stale' : 'fresh'));
const toView = (p) => ({
  id: p.id, name: p.name, apiUrl: p.apiUrl, apiType: p.apiType, defaultModel: p.defaultModel, enabled: p.enabled,
  hasKey: vault.has(p.credentialRef), keyTail: (vault.get(p.credentialRef) || '').slice(-4),
  catalogFetchedAt: p.catalogFetchedAt, catalogStale: p.catalogStale, catalogState: catalogStateOf(p),
  createdAt: p.createdAt, updatedAt: p.updatedAt,
});
const modelsOf = (id) => (db.profileModels.get(id) || []).slice().sort((a, b) => a.position - b.position);
const findProfile = (id) => db.profiles.find((p) => p.id === id) || null;
const runtimeProfile = () => (db.defaultProfileId ? findProfile(db.defaultProfileId) : null);
const ready = (p) => !!(p && p.enabled && vault.has(p.credentialRef) && String(p.defaultModel || '').trim());
let idDetailIncludesModels = true;

const apiServer = createServer(async (req, res) => {
  const url = new URL(req.url || '/', API_BASE);
  const path = url.pathname;
  const method = req.method || 'GET';
  const origin = req.headers.origin || '';
  let bodyText = '';
  for await (const chunk of req) bodyText += chunk;
  const cors = { 'Access-Control-Allow-Origin': WEB_ORIGIN, 'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
  const json = (body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(body)); };
  const fail = (status, message) => json({ error: { message } }, status);
  if (method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
  if (origin !== WEB_ORIGIN) return fail(403, '不允许的网页来源');
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const parsedBody = () => { try { return bodyText ? JSON.parse(bodyText) : null; } catch (e) { return undefined; } };
  if (method !== 'GET' && bodyText.length > 0 && contentType !== 'application/json') return fail(400, '请求格式无效');
  requests.push({ method, path, contentType, body: bodyText });

  /* ---- 页面启动只读端点 ---- */
  if (path === '/tasks' && method === 'GET') return json({ items: [] });
  if (path === '/daily-reviews' && method === 'GET') return json({ items: [] });
  if (path === '/v1/weather/status' && method === 'GET') return json({ host: '', hasKey: false, keyTail: '', city: '', locationId: '', updatedAt: '', last: null });
  if (path === '/v1/credentials' && method === 'GET') {
    const target = runtimeProfile();
    if (!target) {
      /* MAJOR-1 场景：defaultProfileId=null，但 legacy 兼容投影仍有 Key / 模型
         （真实后端 legacyGetStatus 经 legacyCredentialsProfileId 透出同样的形状）。 */
      if (legacyVaultUser) return json({ enabled: legacyVaultUser.enabled, apiUrl: legacyVaultUser.apiUrl, model: legacyVaultUser.model, apiType: 'chat-completions', hasKey: true, keyTail: LEGACY_VAULT_KEY.slice(-4) });
      return json({ enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' });
    }
    return json({ enabled: target.enabled, apiUrl: target.apiUrl, model: target.defaultModel || '', apiType: target.apiType, hasKey: vault.has(target.credentialRef), keyTail: (vault.get(target.credentialRef) || '').slice(-4) });
  }
  if (path === '/v1/credentials/models' && method === 'POST') {
    const input = parsedBody() || {};
    if (upstream.modelsFail) return fail(502, '获取模型列表失败：已保留上次成功目录并标记为过期');
    if (upstream.modelsEmpty) return json({ models: [] });
    return json({ models: [...upstream.models] });
  }

  /* ---- connection-test（新：测试连接统一端点；只读探测，绝不持久化） ---- */
  if (path === '/v1/ai/provider-profiles/connection-test' && method === 'POST') {
    connectionTestBodies.push({ contentType, body: bodyText });
    const input = parsedBody() || {};
    if (!input.profileId && !input.apiUrl) return fail(400, '请先填写 API 地址');
    if (!input.profileId && !input.apiKey) return fail(400, '请先填写 API Key');
    if (input.profileId && !findProfile(String(input.profileId))) return fail(404, 'Profile 不存在');
    if (connectionTestMode === 'auth') return json({ ok: false, code: 'AUTH_FAILED', message: '鉴权失败（HTTP 401），请检查 API Key 是否正确' });
    if (connectionTestMode === 'slow') { await new Promise((resolve) => setTimeout(resolve, 400)); return json({ ok: true, code: 'CONNECTED', message: '连接成功' }); }
    if (connectionTestMode === 'unreachable') return json({ ok: false, code: 'UNREACHABLE', message: '无法连接模型服务，请检查 API 地址与网络' });
    if (connectionTestMode === 'timeout') return json({ ok: false, code: 'TIMEOUT', message: '请求超时' });
    if (connectionTestMode === 'upstream') return json({ ok: false, code: 'UPSTREAM_ERROR', message: '连接失败（HTTP 500）' });
    if (connectionTestMode === 'probe') return json({ ok: false, code: 'PROBE_FAILED', message: '响应格式不是 OpenAI 兼容模型列表，请检查 API 地址' });
    if (connectionTestMode === 'raw502') return fail(502, '上游探测失败');
    return json({ ok: true, code: 'CONNECTED', message: '连接成功' });
  }

  /* ---- models-preview（编辑 override 的纯读临时模型预览；零持久化） ---- */
  if (path === '/v1/ai/provider-profiles/models-preview' && method === 'POST') {
    const input = parsedBody() || {};
    if (!input.profileId) return fail(400, '预览必须携带 profileId（saved Key 只在服务端解析）');
    if (!findProfile(String(input.profileId))) return fail(404, 'AI 服务不存在');
    if (upstream.modelsFail) return fail(502, '无法连接模型服务，请检查 API 地址与网络');
    if (upstream.modelsEmpty) return json({ models: [] });
    return json({ models: upstream.models.map((modelId) => ({ modelId })) });
  }

  /* ---- generation-test（保存前深验证：真实 1-token 生成探测；零持久化） ---- */
  if (path === '/v1/ai/provider-profiles/generation-test' && method === 'POST') {
    generationTestBodies.push({ contentType, body: bodyText });
    const input = parsedBody() || {};
    if (!input.profileId && !input.apiUrl) return fail(400, '请先填写 API 地址');
    if (!input.profileId && !input.apiKey) return fail(400, '请先填写 API Key');
    if (!input.model || !String(input.model).trim()) return fail(400, '请先选择默认模型');
    if (input.profileId && !findProfile(String(input.profileId))) return fail(404, 'Profile 不存在');
    if (generationTestMode === 'auth') return json({ ok: false, code: 'AUTH_FAILED', message: '鉴权失败（HTTP 401），请检查 API Key 是否正确' });
    if (generationTestMode === 'probe') return json({ ok: false, code: 'PROBE_FAILED', message: '响应格式不是 Chat Completions，请检查接口类型与 API 地址' });
    return json({ ok: true, code: 'CONNECTED', message: '连接成功' });
  }

  /* ---- Profile API（冻结合同） ---- */
  if (path === '/v1/ai/provider-profiles' && method === 'GET') return json({ profiles: db.profiles.map(toView) });
  if (path === '/v1/ai/provider-profiles' && method === 'POST') {
    const input = parsedBody() || {};
    if (!input.name || !input.apiUrl) return fail(400, '请求格式无效');
    if (db.profiles.some((p) => p.normalizedName === String(input.name).trim().toLowerCase())) return fail(409, '已存在同名 Profile');
    const profile = mkProfile({ id: `p${++db.idCounter}`, name: String(input.name).trim(), apiUrl: String(input.apiUrl).trim(), apiType: input.apiType === 'responses' ? 'responses' : 'chat-completions', defaultModel: input.defaultModel == null ? null : (String(input.defaultModel).trim() || null), enabled: input.enabled !== false });
    /* B-1 收口（保存原子性）：可选 apiKey 与创建是同一原子操作（真实后端：先 Vault 后 DB +
       DB 失败补偿删除 Key）。假后端按同序模拟：Vault 先写，失败则绝不落 DB。 */
    const inputKey = String(input.apiKey || '').trim();
    if (inputKey && vaultWriteFail) return fail(500, '保存 API 密钥失败，未创建服务');
    db.profiles.push(profile);
    if (inputKey) vault.set(profile.credentialRef, inputKey);
    return json(toView(profile));
  }
  /* ---- MAJOR-2 假后端：legacy Vault → legacy-compat 一次性幂等迁移（绝不自动设默认）。
     必须排在 /v1/ai/provider-profiles/:id 正则之前，否则会被当成 :id 命中 404。 ---- */
  if (path === '/v1/ai/provider-profiles/legacy-migration' && method === 'POST') {
    if (bodyText && bodyText.trim() !== '{}') return fail(400, '请求格式无效');
    if (!legacyVaultUser) return json({ status: 'skipped', profileId: null, reason: 'no-legacy-key' });
    if (findProfile('legacy-compat')) return json({ status: 'already-migrated', profileId: 'legacy-compat' });
    const created = mkProfile({ id: 'legacy-compat', name: 'Legacy Credentials', apiUrl: legacyVaultUser.apiUrl, apiType: legacyVaultUser.apiType || 'chat-completions', defaultModel: legacyVaultUser.model, enabled: legacyVaultUser.enabled });
    // 真实后端合同：迁移复用服务端已有 credentialRef='legacy'，不新增 Key 副本
    created.credentialRef = 'legacy';
    vault.set('legacy', LEGACY_VAULT_KEY);
    db.profiles.push(created);
    legacyMigrationCalls.push({ at: db.profiles.length });
    // 关键合同：迁移后 defaultProfileId 仍为 null（用户必须显式选择当前 AI 服务）
    return json({ status: 'migrated', profileId: created.id });
  }
  const profileMatch = /^\/v1\/ai\/provider-profiles\/([^/]+)(\/key|\/models\/refresh)?$/.exec(path);
  if (profileMatch) {
    const id = decodeURIComponent(profileMatch[1]);
    const sub = profileMatch[2] || '';
    const profile = findProfile(id);
    if (!profile) return fail(404, 'Profile 不存在');
    if (!sub && method === 'GET') {
      const view = toView(profile);
      return json(idDetailIncludesModels ? { ...view, models: modelsOf(id) } : view);
    }
    if (!sub && method === 'PATCH') {
      const patch = parsedBody() || {};
      const defineDefaultModel = Object.prototype.hasOwnProperty.call(patch, 'defaultModel');
      const nextDefaultModel = !defineDefaultModel ? profile.defaultModel : (patch.defaultModel == null ? null : (String(patch.defaultModel).trim() || null));
      if (db.defaultProfileId === id) {
        if (patch.enabled === false) return fail(409, '当前默认 Profile 禁止停用；请先切换或取消默认');
        if (defineDefaultModel && nextDefaultModel === null) return fail(409, '当前默认 Profile 禁止清空 defaultModel；请先切换或取消默认');
      }
      /* B-1 收口（保存原子性）：可选 apiKey 与字段更新是同一原子操作（真实后端：先 Vault 后 DB 事务 +
       事务失败补偿恢复旧 Key）。假后端按同序模拟：Vault 先写失败 → DB 完全未动。 */
      const inputKey = String(patch.apiKey || '').trim();
      if (inputKey && vaultWriteFail) return fail(500, '保存 API 密钥失败，原配置未改变');
      if (patch.name !== undefined) {
        if (db.profiles.some((p) => p.id !== id && p.normalizedName === String(patch.name).trim().toLowerCase())) return fail(409, '已存在同名 Profile');
        profile.name = String(patch.name).trim(); profile.normalizedName = profile.name.toLowerCase();
      }
      if (patch.apiUrl !== undefined) profile.apiUrl = String(patch.apiUrl).trim();
      if (patch.apiType !== undefined) profile.apiType = patch.apiType === 'responses' ? 'responses' : 'chat-completions';
      if (defineDefaultModel) profile.defaultModel = nextDefaultModel;
      if (patch.enabled !== undefined) profile.enabled = patch.enabled;
      if (inputKey) vault.set(profile.credentialRef, inputKey);
      profile.updatedAt = new Date().toISOString();
      return json(toView(profile));
    }
    if (!sub && method === 'DELETE') {
      if (db.defaultProfileId === id) return fail(409, '当前默认 Profile 禁止删除；请先切换或取消默认');
      vault.delete(profile.credentialRef);
      db.profileModels.delete(id);
      db.profiles = db.profiles.filter((p) => p.id !== id);
      return json({ deleted: true });
    }
    if (sub === '/key' && method === 'PUT') {
      const input = parsedBody() || {};
      const key = String(input.apiKey || '').trim();
      if (!key) return fail(400, 'API Key 不能为空');
      vault.set(profile.credentialRef, key);
      return json(toView(profile));
    }
    if (sub === '/key' && method === 'DELETE') {
      if (db.defaultProfileId === id) return fail(409, '当前默认 Profile 禁止删除 Key；请先切换或取消默认');
      vault.delete(profile.credentialRef);
      return json(toView(profile));
    }
    if (sub === '/models/refresh' && method === 'POST') {
      const input = parsedBody();
      if (!input || typeof input !== 'object' || Object.keys(input).length > 0) return fail(400, '请求格式无效');
      if (!vault.has(profile.credentialRef)) return fail(409, '该 Profile 尚未配置 API Key，无法刷新模型目录');
      if (upstream.modelsFail) {
        profile.catalogStale = true;
        return fail(502, '获取模型列表失败：已保留上次成功目录并标记为过期');
      }
      const fetchedAt = new Date().toISOString();
      const seen = new Set();
      let position = 0;
      for (const raw of upstream.models) {
        const modelId = String(raw).trim();
        if (!modelId || seen.has(modelId)) continue;
        seen.add(modelId);
        const list = db.profileModels.get(id) || [];
        const existing = list.find((m) => m.modelId === modelId);
        if (existing) { existing.position = position++; existing.available = true; existing.lastSeenAt = fetchedAt; }
        else list.push({ modelId, position: position++, available: true, firstSeenAt: fetchedAt, lastSeenAt: fetchedAt });
        db.profileModels.set(id, list);
      }
      const list = db.profileModels.get(id) || [];
      list.forEach((m) => { if (!seen.has(m.modelId)) m.available = false; });
      profile.catalogFetchedAt = fetchedAt;
      profile.catalogStale = false;
      return json({ profile: toView(profile), models: modelsOf(id) });
    }
    return fail(404, 'not found');
  }
  if (path === '/v1/ai/provider-default' && method === 'GET') return json({ defaultProfileId: db.defaultProfileId });
  if (path === '/v1/ai/provider-default' && method === 'PUT') {
    const input = parsedBody() || {};
    const profile = findProfile(String(input.profileId || ''));
    if (!profile) return fail(404, 'Profile 不存在');
    if (!ready(profile)) return fail(409, 'Profile 不满足运行条件：需要已启用、已配置 API Key 且 defaultModel 非空');
    db.defaultProfileId = profile.id;
    return json(toView(profile));
  }
  if (path === '/v1/ai/provider-default' && method === 'DELETE') {
    db.defaultProfileId = null;
    return json({ defaultProfileId: null });
  }

  unmatched.push(`${method} ${path}`);
  return fail(404, `unmocked ${method} ${path}`);
});
await new Promise((resolve) => apiServer.listen(API_PORT, '127.0.0.1', resolve));

/* ================= 浏览器 ================= */
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await context.addInitScript(() => {
  localStorage.setItem('sheep_wb_welcomed', '1');
  localStorage.setItem('sheep_practice_api_base', 'http://127.0.0.1:4197');
});
const page = await context.newPage();
const consoleTexts = [];
const pageErrors = [];
const unhandled = [];
page.on('console', (msg) => consoleTexts.push(`${msg.type()}: ${msg.text()}`));
page.on('pageerror', (err) => pageErrors.push(String(err)));
page.on('unhandledrejection', (reason) => unhandled.push(String(reason)));

await page.goto(WEB_BASE, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => document.querySelector('.p-title') && document.querySelector('#setBtn'));

/* ================= 断言与交互工具 ================= */
let passed = 0, failed = 0;
const check = (name, ok, detail = '') => { if (ok) { passed += 1; console.log('  ok - ' + name); } else { failed += 1; console.log('  FAIL: ' + name + (detail ? ' :: ' + detail : '')); } };
const profileRequests = (method, pathFragment) => requests.filter((r) => r.method === method && r.path.includes(pathFragment));
const lastProfileRequest = (method, pathFragment) => { const list = profileRequests(method, pathFragment); return list[list.length - 1] || null; };
const cardText = async (id) => page.locator(`[data-ai-svc-card="${id}"]`).innerText();
const cardCount = () => page.locator('[data-ai-svc-card]').count();
const editorOpen = () => page.evaluate(() => !!document.querySelector('[data-ai-svc-editor]'));
const waitFor = async (predicate, timeout = 10000) => {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() - started > timeout) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

async function openSettings() {
  await page.evaluate(() => { document.querySelector('#setBtn').click(); });
  await page.waitForFunction(() => document.querySelector('#setPanel')?.classList.contains('open'));
  await page.waitForTimeout(380);
}
async function closeSettings() {
  await page.evaluate(() => { document.querySelector('#setClose').click(); });
  const confirmVisible = await page.evaluate(() => document.querySelector('#mTitle')?.textContent === '放弃未保存的设置？');
  if (confirmVisible) { await page.evaluate(() => document.querySelector('#mOk').click()); }
  await page.waitForFunction(() => !document.querySelector('#setPanel')?.classList.contains('open'));
}
async function openAiTab() {
  const open = await page.evaluate(() => document.querySelector('#setPanel')?.classList.contains('open'));
  if (!open) await openSettings();
  const already = await page.evaluate(() => !document.querySelector('.set-tab[data-set-panel="ai"]')?.classList.contains('hidden'));
  if (!already) await page.evaluate(() => document.querySelector('[data-set-tab="ai"]').click());
  await page.waitForFunction(() => !document.querySelector('.set-tab[data-set-panel="ai"]')?.classList.contains('hidden'));
}
/* 点击左侧列表行打开右侧编辑器；出现 dirty 确认时确认放弃（与产品交互一致）。
   统一保存成功后弹窗保持打开，clickRow 可直接在当前弹窗内继续操作。 */
async function clickRow(id) {
  await openAiTab();
  await page.evaluate((rowId) => document.querySelector(`[data-ai-svc-card="${rowId}"]`)?.click(), id);
  const confirmShown = await waitFor(async () => await page.evaluate(() => document.querySelector('#mTitle')?.textContent === '放弃未保存的修改？'), 1500);
  if (confirmShown) await page.evaluate(() => document.querySelector('#mOk').click());
  await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-editor]'), undefined, { timeout: 5000 });
}
/* 关闭右侧编辑器：点击另一行切换；只有一行时直接关闭设置面板丢弃草稿后重开 */
async function closeEditor() {
  const hasEditor = await editorOpen();
  if (!hasEditor) return;
  const rows = await page.evaluate(() => [...document.querySelectorAll('.ai-svc-row')].map((r) => ({ id: r.getAttribute('data-ai-svc-card'), active: r.classList.contains('is-active') })));
  const other = rows.find((r) => !r.active);
  if (other) { await clickRow(other.id); return; }
  await closeSettings();
  await openAiTab();
}
const paneStateText = () => page.evaluate(() => (document.querySelector('#aiSvcEditorPane')?.textContent || '').trim());
const openAdvanced = () => page.evaluate(() => {
  const adv = document.querySelector('[data-ai-svc-advanced]');
  if (adv && !adv.open) adv.open = true;
  return !!adv;
});
const settle = () => page.waitForFunction(() => !(document.querySelector('#aiSvcStatus')?.textContent || '').includes('正在读取'), undefined, { timeout: 10000 });
const testState = () => page.evaluate(() => document.querySelector('#aiSvcFetchState')?.getAttribute('data-ai-svc-test-state') || null);
const testText = () => page.evaluate(() => (document.querySelector('#aiSvcFetchState')?.textContent || '').trim());
const syncState = () => page.evaluate(() => document.querySelector('#aiSvcFetchState')?.getAttribute('data-ai-svc-sync-state') || null);
const syncText = () => page.evaluate(() => (document.querySelector('#aiSvcFetchState')?.textContent || '').trim());
async function clickAction(action, svcId) {
  const scoped = svcId ? `[data-ai-svc-id="${svcId}"][data-ai-svc-action="${action}"]` : `[data-ai-svc-action="${action}"]`;
  const target = (await page.locator(scoped).count()) ? scoped : `[data-ai-svc-action="${action}"]`;
  await page.locator(target).first().click();
}
async function confirmDialogIfNeeded(expectedTitle) {
  await page.waitForFunction((t) => document.querySelector('#mTitle')?.textContent === t, expectedTitle, { timeout: 5000 });
  await page.evaluate(() => { document.querySelector('#mOk').click(); });
}

/* =================================================================
 * S1. 唯一 AI 入口 + 双栏布局 + 无开发术语
 * ================================================================= */
console.log('[S1] 单一入口 / 双栏 / 旧双入口移除 / 中文化');
const legacyIds = ['#aiUrl', '#aiKey', '#aiKeyState', '#aiApiType', '#aiModel', '#aiFetchModels', '#clearAiKey', '#aiModelStatus', '#aiProfilesToggle', '#aiProfilesBody', '#aiProfilesList', '#aiProfileEditor', '#aiSvcHome', '#aiSvcManage', '#aiSvcManageBtn', '#aiSvcBackBtn', '#aiSvcRowSummary'];
await openSettings();
check('S1.0 打开设置自动读取 AI 服务（页面打开自动加载）', await waitFor(() => profileRequests('GET', '/v1/ai/provider-profiles').length >= 1 && profileRequests('GET', '/v1/ai/provider-default').length >= 1));
check('S1.1 左侧导航只保留「昵称 / AI 服务」（已剥离域不再出现）', await page.evaluate(() => {
  const nav = [...document.querySelectorAll('.set-nav > .set-nav-item:not([hidden])')].map((n) => n.textContent.trim());
  return JSON.stringify(nav) === JSON.stringify(['昵称', 'AI 服务']);
}));
check('S1.2 旧双入口元素全部不存在', await page.evaluate((ids) => ids.every((sel) => !document.querySelector(sel)), legacyIds), JSON.stringify(legacyIds.filter((sel) => page.locator(sel).count())));
await openAiTab();
check('S1.3 双栏布局：左列表 + 右编辑区（空态提示添加）', await page.evaluate(() => {
  const layout = document.querySelector('.ai-svc-layout');
  const side = layout?.querySelector('.ai-svc-side')?.getBoundingClientRect();
  const main = layout?.querySelector('.ai-svc-main')?.getBoundingClientRect();
  return !!layout && side.width > 120 && main.width > 300 && Math.abs(side.top - main.top) < 6 && (document.querySelector('#aiSvcEditorPane')?.textContent || '').includes('尚未添加 AI 服务') === false && (document.querySelector('#aiSvcEditorPane')?.textContent || '').includes('添加 AI 服务');
}));
check('S1.6 空列表提示尚未添加', await page.evaluate(() => (document.querySelector('#aiSvcList')?.innerText || '').includes('尚无 AI 服务')));
check('S1.7 没有「重新读取」按钮（与同步模型不同级、不并存）', !(await page.evaluate(() => document.querySelector('.ai-svc-layout')?.innerText || '')).includes('重新读取'));
const aiBodyText = await page.evaluate(() => document.querySelector('.set-tab[data-set-panel="ai"]')?.innerText || '');
const bannedHits = BANNED_TERMS.filter((t) => aiBodyText.includes(t));
check('S1.8 AI 区不出现开发术语（Profile/draft/Catalog/Runtime 等）', bannedHits.length === 0, JSON.stringify(bannedHits));
check('S1.9 添加按钮为「+ 添加 AI 服务」', await page.evaluate(() => (document.querySelector('#aiSvcAddBtn')?.innerText || '').includes('添加 AI 服务')));

/* =================================================================
 * S2. 添加表单：字段顺序固定 + API Type 在高级设置 + 无独立保存按钮（统一保存）
 * ================================================================= */
console.log('[S2] 添加表单 / 字段顺序 / 高级设置 / 统一保存');
await page.evaluate(() => { document.querySelector('#aiSvcAddBtn').click(); });
await page.waitForFunction(() => !!document.querySelector('#aiSvcName'));
check('S2.1 主表单只有 名称/地址/密钥 + 获取模型；编辑器内无「保存 AI 服务」/「取消」按钮', await page.evaluate(() =>
  !!document.querySelector('#aiSvcName') && !!document.querySelector('#aiSvcUrl') && !!document.querySelector('#aiSvcKey') &&
  (document.querySelector('#aiSvcFetchBtn')?.innerText || '').includes('获取模型') &&
  !document.querySelector('[data-ai-svc-action="editor-save"]') &&
  !document.querySelector('[data-ai-svc-action="editor-cancel"]')));
check('S2.2 统一保存按钮 = 弹窗底部「保存设置」，且固定在内容之后', await page.evaluate(() => {
  const save = document.querySelector('#setSave');
  const cancel = document.querySelector('#setCancel');
  const form = document.querySelector('[data-ai-svc-editor]');
  return !!save && !!cancel && save.textContent.includes('保存设置') && form && (form.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}));
check('S2.2b 字段顺序：名称→地址→密钥→获取模型→高级设置（获取前模型区无选择器/按钮，旧同步按钮不存在）', await page.evaluate(() => {
  const editor = document.querySelector('[data-ai-svc-editor]');
  const order = [];
  [...editor.querySelectorAll('label,.ai-svc-sec,button,summary')].forEach((el) => {
    if (el.tagName === 'LABEL') order.push(el.textContent.trim());
    else if (el.classList.contains('ai-svc-sec') || el.tagName === 'SUMMARY') order.push('#' + el.textContent.trim());
    else if (el.tagName === 'BUTTON') { const t = el.textContent.trim(); if (t === '获取模型') order.push('[获取模型]'); }
  });
  const i = (x) => order.indexOf(x);
  return i('服务名称') < i('API 地址') && i('API 地址') < i('API 密钥') && i('API 密钥') < i('[获取模型]') &&
    (i('模型列表') === -1 || i('[获取模型]') < i('模型列表')) && i('#高级设置') > -1 &&
    !editor.innerText.includes('同步模型列表');
}));
check('S2.3 手动填写模型在高级设置（删除低价值说明文案）', await page.evaluate(() => {
  const manual = document.querySelector('#aiSvcModelManual');
  if (!manual) return false;
  const editor = document.querySelector('[data-ai-svc-editor]');
  const adv = document.querySelector('[data-ai-svc-advanced]');
  return !!adv && !!manual && !editor.innerText.includes('手动填写的模型保存前会真实验证它能否生成。');
}));
check('S2.5 高级设置默认收起；保存动作在高级设置之后（统一保存位于弹窗底部 footer）', await page.evaluate(() => {
  const editor = document.querySelector('[data-ai-svc-editor]');
  const adv = [...editor.querySelectorAll('[data-ai-svc-advanced]')][0];
  const save = document.querySelector('#setSave');
  return !!adv && !adv.open && (adv.compareDocumentPosition(save) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}));
check('S2.4 获取模型前不显示默认模型选择器', await page.evaluate(() => !document.querySelector('#aiSvcModel')));

/* =================================================================
 * S3. 获取模型流程（连接验证 + 模型列表）+ 失败映射 + 自动获取
 * ================================================================= */
console.log('[S3] 获取模型 / 连接验证 / 模型列表 / 错误映射');
await page.fill('#aiSvcName', XSS_NAME);
await page.fill('#aiSvcUrl', 'https://a.example/v1');
await page.fill('#aiSvcKey', FAKE_KEY);
connectionTestMode = 'slow';
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
check('S3.1 获取中：按钮进入获取中且禁止重复提交', await waitFor(async () => (await testState()) === 'testing' && (await testText()) === '正在获取模型……' && await page.evaluate(() => !!document.querySelector('#aiSvcFetchBtn')?.disabled), 3000));
check('S3.2 获取成功：连接验证 ok + 展示已获取列表', await waitFor(async () => (await testState()) === 'ok' && (await testText()).includes('已获取 2 个模型')));
const testReq = connectionTestBodies[connectionTestBodies.length - 1];
check('S3.3 连接验证请求携带 apiUrl/apiType/apiKey 且为 json', !!testReq && testReq.contentType === 'application/json' && (() => { const b = JSON.parse(testReq.body); return b.apiUrl === 'https://a.example/v1' && b.apiType === 'chat-completions' && b.apiKey === FAKE_KEY && !b.profileId; })(), testReq && testReq.body);
check('S3.4 连接验证成功后自动获取可用模型（POST /v1/credentials/models，带地址与密钥）', await waitFor(() => {
  const r = requests.find((r) => r.path === '/v1/credentials/models' && r.method === 'POST');
  if (!r) return false;
  const b = JSON.parse(r.body);
  return b.apiUrl === 'https://a.example/v1' && b.apiKey === FAKE_KEY;
}));
check('S3.5 获取成功：状态 ok + 已获取模型 + 模型选择器出现', await waitFor(async () => (await syncState()) === 'ok' && (await syncText()).includes('已获取') && await page.evaluate(() => !!document.querySelector('#aiSvcModel'))));
const modelOptions = await page.evaluate(() => [...(document.querySelector('#aiSvcModel')?.options || [])].map((o) => o.value));
check('S3.6 模型选择器选项来自获取结果', modelOptions.includes('m-alpha') && modelOptions.includes('m-beta'), JSON.stringify(modelOptions));
// 修改无关字段不失效（规则 4）
await page.fill('#aiSvcName', 'cat-ds');
check('S3.7 修改服务名称不使获取状态失效', (await testState()) === 'ok', await testState());
// 修改 url / key / apiType → stale
await page.fill('#aiSvcUrl', 'https://a2.example/v1');
check('S3.8 修改 API 地址 → 配置已修改请重新获取', await waitFor(async () => (await testState()) === 'stale' && (await testText()).includes('配置已修改，请重新获取模型')));
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
await waitFor(async () => (await testState()) === 'ok');
await page.fill('#aiSvcKey', FAKE_KEY + '-x');
check('S3.9 修改 API 密钥 → 旧成功失效', await waitFor(async () => (await testState()) === 'stale'));
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
await waitFor(async () => (await testState()) === 'ok');
await openAdvanced();
await page.evaluate(() => { const el = document.querySelector('#aiSvcApiType'); el.value = 'responses'; el.dispatchEvent(new Event('change', { bubbles: true })); });
check('S3.10 修改接口协议 → 旧成功失效', await waitFor(async () => (await testState()) === 'stale'), await testState());
await page.evaluate(() => { const el = document.querySelector('#aiSvcApiType'); el.value = 'chat-completions'; el.dispatchEvent(new Event('change', { bubbles: true })); });
await page.evaluate(() => { const adv = document.querySelector('[data-ai-svc-advanced]'); if (adv && adv.open) adv.open = false; });
// 失败类别映射
const cases = [['auth', 'API 密钥无效'], ['unreachable', '无法连接到 API 地址'], ['timeout', '连接超时'], ['upstream', '上游服务异常'], ['probe', 'API 地址可连接，但不是兼容的模型服务']];
for (const [mode, expected] of cases) {
  connectionTestMode = mode;
  await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
  const ok = await waitFor(async () => (await testState()) === 'fail' && (await testText()).includes(expected), 8000);
  check(`S3.11 失败映射 ${mode} → ${expected}`, ok, await testText());
  check(`S3.12 ${mode} 不向前端暴露原始 code`, !(await testText()).includes(mode.toUpperCase()));
}
connectionTestMode = 'raw502';
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
check('S3.13 非 2xx 无 code → 通用失败文案', await waitFor(async () => (await testState()) === 'fail' && (await testText()).includes('连接测试失败，请检查配置'), 8000), await testText());
connectionTestMode = 'ok';
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
await waitFor(async () => (await testState()) === 'ok');
await waitFor(async () => (await syncText()).includes('已获取')); // 等自动获取彻底结束，避免后续点击命中禁用态

/* =================================================================
 * S4. 获取模型失败与连接成功分离 + 重试（同一入口）
 * ================================================================= */
console.log('[S4] 获取失败 / 连接成功保留 / 重试');
check('S4.0 旧的「同步模型列表」按钮已删除，只保留「获取模型」', await page.evaluate(() => {
  const editor = document.querySelector('[data-ai-svc-editor]');
  return !!editor && !editor.innerText.includes('同步模型列表') && (editor.innerText.match(/获取模型/g) || []).length >= 1;
}));
upstream.modelsFail = true;
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
check('S4.1 获取失败：状态 fail + 明确失败文案', await waitFor(async () => (await syncState()) === 'fail' && (await syncText()).includes('获取模型失败')));
check('S4.2 连接验证状态不被获取失败抹掉（UI 显示获取失败，内部连接状态仍保留）', (await testState()) === 'ok' && (await syncState()) === 'fail', `${await testText()} / test=${await testState()} sync=${await syncState()}`);
upstream.modelsFail = false;
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
check('S4.4 重试（同一获取模型按钮）成功', await waitFor(async () => (await syncText()).includes('已获取') && await page.evaluate(() => !!document.querySelector('#aiSvcModel'))));
await page.waitForFunction(() => !!document.querySelector('#aiSvcModel'));

/* 统一保存后等待保存编排结束（编辑器 busy 清除 + 无在途确认弹窗）；
   保存成功后面板保持打开，不再有「关闭面板」语义。 */
async function waitSaveSettled() {
  await page.waitForFunction(() => !document.querySelector('[data-ai-svc-editor]')?.textContent?.includes('正在') && !(document.querySelector('#setSave')?.disabled), undefined, { timeout: 30000 });
  await page.waitForTimeout(150);
}
async function closeSettingsIfOpen() {
  const open = await page.evaluate(() => document.querySelector('#setPanel')?.classList.contains('open'));
  if (!open) return;
  await page.evaluate(() => document.querySelector('#setClose').click());
  const confirmVisible = await page.evaluate(() => document.querySelector('#mTitle')?.textContent === '放弃未保存的设置？');
  if (confirmVisible) await page.evaluate(() => document.querySelector('#mOk').click());
  await page.waitForFunction(() => !document.querySelector('#setPanel')?.classList.contains('open'), undefined, { timeout: 5000 });
}
/* =================================================================
 * S5. 统一保存提交新增 + 不自动设默认
 *     保存编排合同：深验证（generation-test）→ 创建 → 密钥 → 持久目录 refresh
 * ================================================================= */
console.log('[S5] 统一保存编排 / 深验证 / 持久目录 refresh / 不自动设默认');
await page.selectOption('#aiSvcModel', 'm-alpha');
await page.evaluate(() => { document.querySelector('#setSave').click(); });
// 统一保存成功 → 设置面板保持打开
await waitSaveSettled();
check('S5.0 统一保存成功后设置弹窗保持打开', await page.evaluate(() => document.querySelector('#setPanel')?.classList.contains('open')));
const createReq = requests.filter((r) => r.method === 'POST' && r.path === '/v1/ai/provider-profiles').pop() || null;
check('S5.1 创建请求一次提交 名称/地址/协议/默认模型', !!createReq && (() => { const b = JSON.parse(createReq.body); return b.name === 'cat-ds' && b.apiUrl === 'https://a2.example/v1' && b.apiType === 'chat-completions' && b.defaultModel === 'm-alpha' && b.enabled === true; })(), createReq && createReq.body);
const firstId = db.profiles[0].id;
check('S5.2 密钥随创建请求原子落库（不再有独立 PUT key 步骤）', !!createReq && (() => {
  const body = JSON.parse(createReq.body);
  return body.apiKey === FAKE_KEY + '-x' && body.apiKey !== undefined
    && profileRequests('PUT', `/provider-profiles/${firstId}/key`).length === 0
    && vault.get(db.profiles[0].credentialRef) === FAKE_KEY + '-x';
})(), createReq && createReq.body);
const genProbeReqs = () => requests.filter((r) => r.method === 'POST' && r.path === '/v1/ai/provider-profiles/generation-test');
const saveGenProbe = genProbeReqs().pop() || null;
check('S5.3 保存前深验证先行：地址+密钥+模型真实生成探测，且发生在创建之前', !!saveGenProbe && (() => {
  const b = JSON.parse(saveGenProbe.body);
  return b.apiUrl === 'https://a2.example/v1' && b.apiKey === FAKE_KEY + '-x' && b.model === 'm-alpha' && !b.profileId &&
    requests.indexOf(saveGenProbe) < requests.indexOf(createReq);
})(), saveGenProbe && saveGenProbe.body);
const refreshReqs = () => requests.filter((r) => r.method === 'POST' && r.path === `/v1/ai/provider-profiles/${firstId}/models/refresh`);
const saveRefresh = refreshReqs().pop() || null;
check('S5.4 保存成功后执行持久目录 refresh（唯一持久写路径，空对象请求体）', !!saveRefresh && saveRefresh.body === '{}' && requests.indexOf(saveRefresh) > requests.indexOf(createReq));
check('S5.5 模型目录已持久化：catalogState=fresh + 模型行落库', !!db.profiles[0].catalogFetchedAt && db.profiles[0].catalogStale === false && (db.profileModels.get(firstId) || []).length === 2);
check('S5.9 统一保存后未发出任何 PUT provider-default（绝不自动设默认）', profileRequests('PUT', '/v1/ai/provider-default').length === 0);
check('S5.10 后端默认指针保持为空', db.defaultProfileId === null, String(db.defaultProfileId));
// 重开设置查看列表行状态
await openAiTab();
check('S5.12 列表行显示 已配置 + 模型（紧凑行）', await page.evaluate((id) => {
  const row = document.querySelector(`[data-ai-svc-card="${id}"]`);
  return !!row && row.innerText.includes('已配置') && row.innerText.includes('m-alpha');
}, firstId));
check('S5.13 列表行无「当前」徽标（尚未选择默认）', await page.evaluate((id) => {
  const row = document.querySelector(`[data-ai-svc-card="${id}"]`);
  return !!row && !row.querySelector('.ai-prof-badge.is-default');
}, firstId));
// XSS：服务名按纯文本渲染
const xss = await page.evaluate(() => ({ injected: window.__b1Xss, imgInRow: !!document.querySelector('.ai-svc-side img'), svgInRow: !!document.querySelector('.ai-svc-side svg') }));
check('S5.15 恶意服务名按纯文本渲染（无元素注入）', xss.injected === undefined && !xss.imgInRow && !xss.svgInRow, JSON.stringify(xss));

/* =================================================================
 * S5B. 保存前深验证失败：不持久化任何字段（不覆盖已有可用配置）
 * + 持久目录 refresh 失败：如实「已保存但同步失败」，Profile/Key 保留，重开可重试
 * ================================================================= */
console.log('[S5B] 深验证失败阻塞保存 / refresh 失败不谎报成功 / 首次失败持久表达');
const profilesBeforeS5b = db.profiles.length;
await page.evaluate(() => { document.querySelector('#aiSvcAddBtn').click(); });
await page.waitForFunction(() => !!document.querySelector('#aiSvcName'));
await page.fill('#aiSvcName', 'cat-syncfail');
await page.fill('#aiSvcUrl', 'https://s.example/v1');
await page.fill('#aiSvcKey', SECOND_KEY);
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
await waitFor(async () => (await syncText()).includes('已获取'));
await page.selectOption('#aiSvcModel', 'm-alpha');
generationTestMode = 'probe';
await page.evaluate(() => { document.querySelector('#setSave').click(); });
check('S5B.1 深验证失败：设置面板保持打开、编辑器保持打开并给出明确失败文案', await waitFor(async () => (await page.evaluate(() => (document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || ''))).includes('保存前验证失败'), 10000), await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || ''));
check('S5B.1b 深验证失败文案中文可读且给下一步（不含技术栈术语）', await page.evaluate(() => {
  const t = document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '';
  return t.includes('不是兼容的模型服务') && t.includes('请检查接口协议与模型名称') && !/HTTP \d/.test(t) && !/PROBE_FAILED/.test(t);
}), await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || ''));
check('S5B.2 深验证失败不创建任何 Profile（零持久化）', db.profiles.length === profilesBeforeS5b, String(db.profiles.length));
check('S5B.3 深验证失败不写 Vault', ![...vault.values()].some((k) => k === SECOND_KEY));
generationTestMode = 'ok';
upstream.modelsFail = true; // 保存后段：持久目录 refresh 失败
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await waitSaveSettled();
await closeSettingsIfOpen();
const syncFailId = db.profiles.find((p) => p.name === 'cat-syncfail')?.id;
check('S5B.4 refresh 失败仍如实提示：已保存 + 同步失败警告（toast，不谎报完整成功）', await page.evaluate(() => [...document.querySelectorAll('.toast')].some((t) => (t.textContent || '').includes('模型列表同步失败'))));
check('S5B.5 refresh 失败不清回已保存的 Profile/Key', !!syncFailId && vault.has(db.profiles.find((p) => p.id === syncFailId).credentialRef) && db.profiles.find((p) => p.id === syncFailId).defaultModel === 'm-alpha');
check('S5B.6 refresh 失败后端持久标记 catalogStale（首次失败=catalogState failed）', db.profiles.find((p) => p.id === syncFailId)?.catalogStale === true && db.profiles.find((p) => p.id === syncFailId)?.catalogFetchedAt === null);
// 重开编辑器：首次获取失败必须持久表达（不是「从未获取」）
await openAiTab();
await clickRow(syncFailId);
await page.waitForFunction(() => !!document.querySelector('#aiSvcFetchState'));
check('S5B.7 重开编辑器如实显示首次获取失败（可重试）', await waitFor(async () => (await syncState()) === 'fail' && (await syncText()).includes('上次获取未成功'), 8000), await syncText());
upstream.modelsFail = false;
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
check('S5B.9 重试获取成功并持久化目录', await waitFor(async () => (await syncText()).includes('已获取') && !!db.profiles.find((p) => p.id === syncFailId)?.catalogFetchedAt && db.profiles.find((p) => p.id === syncFailId)?.catalogStale === false, 10000));
await closeEditor();

/* =================================================================
 * S6. 设为默认 + 当前状态展示 + chip
 * ================================================================= */
console.log('[S6] 显式设为默认 / 当前使用 / 编辑区状态');
await clickRow(firstId);
check('S6.0 编辑区头部提供「设为当前服务」（显式入口）', await page.evaluate((id) => !!document.querySelector(`[data-ai-svc-id="${id}"][data-ai-svc-action="set-default"]`), firstId));
await clickAction('set-default', firstId);
await page.waitForFunction((id) => !!document.querySelector(`[data-ai-svc-card="${id}"] .ai-prof-badge.is-default`), firstId, { timeout: 10000 });
check('S6.1 显式设为默认走 PUT /v1/ai/provider-default', (() => { const r = lastProfileRequest('PUT', '/v1/ai/provider-default'); return !!r && JSON.parse(r.body).profileId === firstId; })());
check('S6.2 列表行徽标为「当前」（且唯一）', await page.evaluate((id) => {
  const text = document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '';
  return text.includes('当前') && (text.match(/当前/g) || []).length === 1;
}, firstId));
check('S6.3 编辑区标题带「当前使用」徽标', await page.evaluate(() => (document.querySelector('.ai-svc-editor-title')?.innerText || '').includes('当前使用')));
check('S6.4 设备级当前模型为 Runtime SoT 的 defaultModel（助手会话层已剥离，不残留伪造投影）', (await page.evaluate(() => (typeof aiCurrentRuntimeModel === 'function' ? aiCurrentRuntimeModel() : ''))) === 'm-alpha', await page.evaluate(() => (typeof aiCurrentRuntimeModel === 'function' ? aiCurrentRuntimeModel() : '<missing>')));

/* =================================================================
 * S7. 当前模型暂不可用（列表行级状态）
 * ================================================================= */
console.log('[S7] 当前模型暂不可用');
// 先把完整目录获取进持久目录（m-alpha/m-beta 都可用），再让默认模型 m-alpha 从上游消失
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
await waitFor(async () => (await syncText()).includes('已获取'));
await closeEditor();
upstream.models = ['m-beta']; // 当前默认模型 m-alpha 从上游消失 → soft unavailable
await clickRow(firstId);
await page.waitForFunction(() => !!document.querySelector('#aiSvcFetchBtn'));
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
await waitFor(async () => (await syncText()).includes('已获取'));
await closeEditor();
check('S7.1 列表行标注当前模型暂不可用（保留原值说明）', await page.evaluate((id) => (document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '').includes('当前模型暂不可用'), firstId));
check('S7.3 保存的默认模型未被目录反向改写', db.profiles[0].defaultModel === 'm-alpha', String(db.profiles[0].defaultModel));
upstream.models = ['m-alpha', 'm-beta'];

/* =================================================================
 * S8. 编辑已有服务：override 测试不持久化 / saved Key 纯读预览 / 只 PATCH 变更字段
 * ================================================================= */
console.log('[S8] 编辑已有服务 / override 测试 / saved Key 模型预览 / PATCH 变更');
const patchBefore = profileRequests('PATCH', `/provider-profiles/${firstId}`).length;
const keyPutBefore = profileRequests('PUT', `/provider-profiles/${firstId}/key`).length;
const refreshCountBeforeS8 = refreshReqs().length;
await clickRow(firstId);
await page.waitForFunction(() => !!document.querySelector('#aiSvcUrl'));
check('S8.1 编辑器回填名称/地址；Key 不回显', await page.evaluate(() => document.querySelector('#aiSvcName')?.value === 'cat-ds' && document.querySelector('#aiSvcUrl')?.value === 'https://a2.example/v1' && document.querySelector('#aiSvcKey')?.value === '' && (document.querySelector('#aiSvcKey')?.placeholder || '').includes('留空表示不修改')));
check('S8.2 编辑已有服务：连接状态待确认，目录模型已展示', (await testState()) === 'idle' && (await syncText()).includes('已获取'), `${await testText()} / ${await syncText()}`);
await page.fill('#aiSvcUrl', 'https://override.example/v1');
await page.evaluate(() => { document.querySelector('#aiSvcFetchBtn').click(); });
await waitFor(async () => (await testState()) === 'ok' || (await testState()) === 'fail');
const overrideReq = connectionTestBodies[connectionTestBodies.length - 1];
check('S8.3 override 测试：profileId + apiUrl override，无 apiKey', !!overrideReq && (() => { const b = JSON.parse(overrideReq.body); return b.profileId === firstId && b.apiUrl === 'https://override.example/v1' && b.apiKey === undefined; })(), overrideReq && overrideReq.body);
check('S8.4 override 测试不触发任何保存（无 PUT key / PATCH / refresh）', profileRequests('PUT', `/provider-profiles/${firstId}/key`).length === keyPutBefore && profileRequests('PATCH', `/provider-profiles/${firstId}`).length === patchBefore && refreshReqs().length === refreshCountBeforeS8);
check('S8.5 改了地址未重输密钥：自动获取改走 saved Key 纯读预览并给出模型', await waitFor(async () => (await syncText()).includes('已获取'), 8000), await syncText());
const previewReq = requests.filter((r) => r.method === 'POST' && r.path === '/v1/ai/provider-profiles/models-preview').pop() || null;
check('S8.6 预览请求：profileId + apiUrl override、无 apiKey（saved Key 只在服务端解析）', !!previewReq && (() => { const b = JSON.parse(previewReq.body); return b.profileId === firstId && b.apiUrl === 'https://override.example/v1' && b.apiKey === undefined; })(), previewReq && previewReq.body);
check('S8.7 预览零持久化（无 PATCH / PUT key / refresh）', profileRequests('PUT', `/provider-profiles/${firstId}/key`).length === keyPutBefore && profileRequests('PATCH', `/provider-profiles/${firstId}`).length === patchBefore && refreshReqs().length === refreshCountBeforeS8);
// 保存：地址 override 与新选择的默认模型一起持久化（仅提交变更字段）
const refreshCountBeforeSave = refreshReqs().length;
const genProbeCountBeforeSave = genProbeReqs().length;
await page.selectOption('#aiSvcModel', 'm-beta');
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await waitSaveSettled();
await closeSettingsIfOpen();
const patchReq = lastProfileRequest('PATCH', `/provider-profiles/${firstId}`);
check('S8.8 保存只提交变更字段（apiUrl + defaultModel）', !!patchReq && (() => { const b = JSON.parse(patchReq.body); return b.defaultModel === 'm-beta' && b.apiUrl === 'https://override.example/v1' && b.name === undefined && Object.keys(b).length === 2; })(), patchReq && patchReq.body);
const saveGenProbe2 = genProbeReqs().pop() || null;
check('S8.9 深验证按编辑态解析（profileId + URL override + 模型，无 Key）且先于 PATCH', !!saveGenProbe2 && genProbeReqs().length === genProbeCountBeforeSave + 1 && (() => {
  const b = JSON.parse(saveGenProbe2.body);
  return b.profileId === firstId && b.apiUrl === 'https://override.example/v1' && b.model === 'm-beta' && b.apiKey === undefined && requests.indexOf(saveGenProbe2) < requests.indexOf(patchReq);
})(), saveGenProbe2 && saveGenProbe2.body);
check('S8.10 保存后持久 refresh：新地址生效、目录 fresh（模型列表来自新配置）', refreshReqs().length === refreshCountBeforeSave + 1 && db.profiles[0].apiUrl === 'https://override.example/v1' && !!db.profiles[0].catalogFetchedAt && db.profiles[0].catalogStale === false && (db.profileModels.get(firstId) || []).length === 2);
check('S8.11 已是默认服务：统一保存后不再出现设默认引导（prompt DOM 不存在）', !await page.evaluate(() => !!document.querySelector('[data-ai-svc-prompt]')));
check('S8.12 后端 defaultModel 已更新', db.profiles[0].defaultModel === 'm-beta', String(db.profiles[0].defaultModel));

/* =================================================================
 * S9. 危险操作分层：默认服务阻止 + 原因 + 二次确认 + 取消默认
 * ================================================================= */
console.log('[S9] 危险操作 / 默认服务阻止 / 取消默认');
await clickRow(firstId);
await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-danger]'));
check('S9.0 危险操作是高级设置的默认折叠后代', await page.evaluate(() => {
  const editor = document.querySelector('[data-ai-svc-editor]');
  const advanced = editor?.querySelector('[data-ai-svc-advanced]');
  const danger = editor?.querySelector('[data-ai-svc-danger]');
  return !!advanced && !!danger && !advanced.open && !danger.open && advanced.contains(danger);
}));
await page.evaluate(() => { const advanced = document.querySelector('[data-ai-svc-advanced]'); const danger = document.querySelector('[data-ai-svc-danger]'); if (advanced) advanced.open = true; if (danger) danger.open = true; });
check('S9.1 展开后危险操作区包含 清除密钥/停用/删除', await page.evaluate(() => {
  const d = document.querySelector('[data-ai-svc-danger]').innerText;
  return d.includes('危险操作') && d.includes('清除 API 密钥') && d.includes('停用服务') && d.includes('删除 AI 服务');
}));
check('S9.2 默认服务：清除/停用/删除被禁用且说明原因', await page.evaluate((id) => {
  const zone = document.querySelector('[data-ai-svc-danger]');
  const byText = (label) => [...zone.querySelectorAll('button')].find((b) => b.innerText === label);
  const clear = byText('清除 API 密钥'), stop = byText('停用服务'), del = byText('删除 AI 服务');
  return clear?.disabled && stop?.disabled && del?.disabled && (clear?.title || '').includes('当前默认') && zone.innerText.includes('当前默认服务');
}, firstId));
check('S9.3 默认服务显示「取消默认服务」', await page.evaluate(() => [...document.querySelector('[data-ai-svc-danger]').querySelectorAll('button')].some((b) => b.innerText === '取消默认服务')));
await page.evaluate(() => { [...document.querySelector('[data-ai-svc-danger]').querySelectorAll('button')].find((b) => b.innerText === '取消默认服务').click(); });
await page.waitForFunction(() => document.querySelector('#mTitle')?.textContent === '取消默认服务');
check('S9.4 取消默认确认文案明确后果', (await page.evaluate(() => document.querySelector('.modal')?.innerText || '')).includes('取消后，AI 助手将暂时没有当前使用的 AI 服务。'));
await page.evaluate(() => { document.querySelector('#mOk').click(); });
await waitFor(async () => profileRequests('DELETE', '/v1/ai/provider-default').length === 1);
check('S9.5 取消默认走 DELETE 且指针为空', profileRequests('DELETE', '/v1/ai/provider-default').length === 1 && db.defaultProfileId === null, String(db.defaultProfileId));
check('S9.6 取消后编辑器中不再显示取消默认按钮', await waitFor(async () => !(await page.evaluate(() => [...document.querySelectorAll('[data-ai-svc-danger] button')].some((b) => b.innerText === '取消默认服务')))));
await closeEditor();

/* =================================================================
 * S10. 保存门槛（合同一）：缺模型 / 缺密钥不允许落库；补齐后成功；清除密钥→缺失状态
 * ================================================================= */
console.log('[S10] 保存门槛 / 状态矩阵 / 停用与启用');
// 10a：只有名称+地址（无 Key 无模型）→ 统一保存必须被拦，绝不产生「配置未完成」半成品
await page.evaluate(() => { document.querySelector('#aiSvcAddBtn').click(); });
await page.waitForFunction(() => !!document.querySelector('#aiSvcName'));
await page.fill('#aiSvcName', 'cat-福利');
await page.fill('#aiSvcUrl', 'https://c.example/v1');
const profilesBeforeS10 = db.profiles.length;
await page.evaluate(() => { document.querySelector('#setSave').click(); });
check('S10.1 缺模型：保存被拦且说明缺什么（先选择/填写默认模型）', await waitFor(async () => (await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '')).includes('请先选择或手动填写默认模型')), await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || ''));
check('S10.2 缺模型不产生任何 Profile（零半成品）', db.profiles.length === profilesBeforeS10, String(db.profiles.length));
// 10b：填模型但无 Key → 仍被拦
await page.evaluate(() => { const el = document.querySelector('#aiSvcModelManual'); el.value = 'm-manual'; el.dispatchEvent(new Event('input', { bubbles: true })); });
await page.evaluate(() => { document.querySelector('#setSave').click(); });
check('S10.3 缺密钥：保存被拦且说明缺什么（先填写 API 密钥）', await waitFor(async () => (await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '')).includes('请先填写 API 密钥')), await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || ''));
check('S10.4 缺密钥不产生任何 Profile（零半成品）', db.profiles.length === profilesBeforeS10, String(db.profiles.length));
// 10c：补齐 Key → 深验证通过 → 统一保存成功（手动模型 + 密钥原子落库）
await page.fill('#aiSvcKey', SECOND_KEY);
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await waitSaveSettled();
await closeSettingsIfOpen();
const secondId = db.profiles.find((p) => p.name === 'cat-福利').id;
check('S10.5 补齐后保存成功：手动模型已保存（用户显式选择）', db.profiles.find((p) => p.id === secondId).defaultModel === 'm-manual', String(db.profiles.find((p) => p.id === secondId).defaultModel));
check('S10.6 补齐后密钥随保存原子落库', vault.has(db.profiles.find((p) => p.id === secondId).credentialRef));
// 10d：清除密钥 → 「缺少 API 密钥」如实状态（只能经显式清除动作到达，不再由保存半成品产生）
await openAiTab();
await clickRow(secondId);
await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-danger]'));
await page.evaluate(() => { const a=document.querySelector('[data-ai-svc-advanced]'); const d=document.querySelector('[data-ai-svc-danger]'); if(a)a.open=true; if(d)d.open=true; [...d.querySelectorAll('button')].find((b) => b.innerText === '清除 API 密钥').click(); });
await confirmDialogIfNeeded('清除 API 密钥');
check('S10.7 清除密钥后列表行显示缺少 API 密钥', await waitFor(async () => (await page.evaluate((id) => (document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || ''), secondId)).includes('缺少 API 密钥'), 10000) || await page.evaluate((id) => (document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '').includes('缺少 API 密钥'), secondId));
check('S10.8 后端 Key 确已清除', !vault.has(db.profiles.find((p) => p.id === secondId).credentialRef));
// 停用 → 已停用（编辑器保持打开，直接继续操作）；启用恢复
await page.evaluate(() => { const a=document.querySelector('[data-ai-svc-advanced]'); const d=document.querySelector('[data-ai-svc-danger]'); if(a)a.open=true; if(d)d.open=true; [...d.querySelectorAll('button')].find((b) => b.innerText === '停用服务').click(); });
await page.waitForFunction((id) => (document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '').includes('已停用'), secondId, { timeout: 10000 });
check('S10.9 停用后列表行显示已停用', await page.evaluate((id) => (document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '').includes('已停用'), secondId));
check('S10.10 后端 enabled=false', db.profiles.find((p) => p.id === secondId).enabled === false);
await clickRow(secondId);
await page.evaluate(() => { const a=document.querySelector('[data-ai-svc-advanced]'); const d=document.querySelector('[data-ai-svc-danger]'); if(a)a.open=true; if(d)d.open=true; });
await page.waitForFunction(() => [...document.querySelectorAll('[data-ai-svc-danger] button')].some((b) => b.innerText === '启用服务'));
await page.evaluate(() => [...document.querySelectorAll('[data-ai-svc-danger] button')].find((b) => b.innerText === '启用服务').click());
await page.waitForFunction((id) => !(document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '').includes('已停用'), secondId, { timeout: 10000 });
check('S10.11 启用恢复后已停用消失', await page.evaluate((id) => !(document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '').includes('已停用'), secondId));
await closeEditor();

/* =================================================================
 * S11. 保存失败归属与原子性：创建失败 / Vault 写失败（不产生半成品）/ 深验证失败
 * ================================================================= */
console.log('[S11] 保存失败归属与原子性');
// 11a：正常创建（深验证通过 → 创建 + 密钥原子落库）
await page.evaluate(() => { document.querySelector('#aiSvcAddBtn').click(); });
await page.waitForFunction(() => !!document.querySelector('#aiSvcName'));
await page.fill('#aiSvcName', 'cat-keyfail');
await page.fill('#aiSvcUrl', 'https://d.example/v1');
await page.fill('#aiSvcKey', SECOND_KEY);
await page.evaluate(() => { const el = document.querySelector('#aiSvcModelManual'); el.value = 'm-manual'; el.dispatchEvent(new Event('input', { bubbles: true })); });
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await waitSaveSettled();
await closeSettingsIfOpen();
const thirdId = db.profiles.find((p) => p.name === 'cat-keyfail').id;
check('S11.1 正常创建 + 密钥随创建原子落库', vault.has(db.profiles.find((p) => p.id === thirdId).credentialRef));
// 11b：同名创建失败 → 错误归属「创建 AI 服务」
await openAiTab();
await page.evaluate(() => { document.querySelector('#aiSvcAddBtn').click(); });
await page.waitForFunction(() => !!document.querySelector('#aiSvcName'));
await page.fill('#aiSvcName', 'cat-keyfail');
await page.fill('#aiSvcUrl', 'https://e.example/v1');
await page.fill('#aiSvcKey', SECOND_KEY);
await page.evaluate(() => { const el = document.querySelector('#aiSvcModelManual'); el.value = 'm-manual'; el.dispatchEvent(new Event('input', { bubbles: true })); });
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await page.waitForFunction(() => (document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '').length > 0, undefined, { timeout: 10000 });
check('S11.2 创建失败归属「创建 AI 服务」', await page.evaluate(() => (document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '').includes('创建 AI 服务失败')), await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || ''));
check('S11.3 创建失败时编辑器保持打开可重试', await page.evaluate(() => !!document.querySelector('[data-ai-svc-editor]')));
// 11c：创建时 Vault 写失败 → 不产生半成品（原子回滚）
const profilesBefore11c = db.profiles.length;
vaultWriteFail = true;
await page.fill('#aiSvcName', 'cat-vaultfail');
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await page.waitForFunction(() => (document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '').includes('创建 AI 服务失败'), undefined, { timeout: 10000 });
check('S11.4 Vault 写失败：不产生新服务（零半成品）', db.profiles.length === profilesBefore11c, `${profilesBefore11c} → ${db.profiles.length}`);
check('S11.5 Vault 写失败：编辑器保持打开可重试', await page.evaluate(() => !!document.querySelector('[data-ai-svc-editor]')));
vaultWriteFail = false;
await closeEditor();
// 11d：编辑已有服务时 Vault 写失败 → 旧 Key/配置保持可用
vaultWriteFail = true;
await clickRow(thirdId);
await page.waitForFunction(() => !!document.querySelector('#aiSvcKey'));
await page.fill('#aiSvcKey', SECOND_KEY + '-new');
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await page.waitForFunction(() => (document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '').includes('保存 AI 服务配置失败'), undefined, { timeout: 10000 });
check('S11.6 编辑失败归属「保存 AI 服务配置」', true);
check('S11.7 编辑失败旧 Key 未被覆盖', vault.get(db.profiles.find((p) => p.id === thirdId).credentialRef) === SECOND_KEY, vault.get(db.profiles.find((p) => p.id === thirdId).credentialRef));
vaultWriteFail = false;
// 11e：深验证失败归属「保存前验证」（AUTH_FAILED，中文可读）
generationTestMode = 'auth';
await page.evaluate(() => { const el = document.querySelector('#aiSvcModelManual'); el.value = 'm-alpha'; el.dispatchEvent(new Event('input', { bubbles: true })); });
await page.evaluate(() => { document.querySelector('#setSave').click(); });
await page.waitForFunction(() => (document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '').includes('保存前验证失败'), undefined, { timeout: 10000 });
check('S11.8 深验证失败归属「保存前验证」且中文提示可读', await page.evaluate(() => (document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || '').includes('API 密钥无效')), await page.evaluate(() => document.querySelector('[data-ai-svc-editor] .ai-prof-error')?.textContent || ''));
check('S11.9 深验证失败旧配置不变（model 未写坏）', db.profiles.find((p) => p.id === thirdId).defaultModel === 'm-manual', String(db.profiles.find((p) => p.id === thirdId).defaultModel));
generationTestMode = 'ok';
await closeEditor();

/* =================================================================
 * S12. 删除二次确认 + 用户语言 + 非默认可删除
 * ================================================================= */
console.log('[S12] 删除二次确认 / 用户语言');
await clickRow(thirdId);
await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-danger]'));
await page.evaluate(() => { const a=document.querySelector('[data-ai-svc-advanced]'); const d=document.querySelector('[data-ai-svc-danger]'); if(a)a.open=true; if(d)d.open=true; [...d.querySelectorAll('button')].find((b) => b.innerText === '删除 AI 服务').click(); });
await page.waitForFunction(() => document.querySelector('#mTitle')?.textContent === '删除 AI 服务');
const deleteDialogText = await page.evaluate(() => document.querySelector('.modal')?.innerText || '');
check('S12.1 删除二次确认使用用户语言', deleteDialogText.includes('将删除「cat-keyfail」的配置、API 密钥和已同步模型信息') && !deleteDialogText.includes('Profile') && !deleteDialogText.includes('credentialRef') && !deleteDialogText.includes('Catalog'), deleteDialogText);
await page.evaluate(() => { document.querySelector('#mCancel').click(); });
check('S12.2 取消确认后服务仍在', (await cardCount()) >= 1 && !!db.profiles.find((p) => p.id === thirdId));
await closeEditor();
await clickRow(thirdId);
await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-danger]'));
await page.evaluate(() => { const a=document.querySelector('[data-ai-svc-advanced]'); const d=document.querySelector('[data-ai-svc-danger]'); if(a)a.open=true; if(d)d.open=true; [...d.querySelectorAll('button')].find((b) => b.innerText === '删除 AI 服务').click(); });
await confirmDialogIfNeeded('删除 AI 服务');
await page.waitForFunction((id) => !document.querySelector(`[data-ai-svc-card="${id}"]`), thirdId, { timeout: 10000 });
check('S12.3 确认后删除成功（前后端一致）', !db.profiles.some((p) => p.id === thirdId));

/* =================================================================
 * S13. reload：权威指针恢复 / 列表持久化 / 目录恢复
 * ================================================================= */
console.log('[S13] reload 后状态恢复');
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => document.querySelector('.p-title') && document.querySelector('#setBtn'));
await openAiTab();
await settle();
check('S13.1 reload 后默认指针按后端权威恢复（当前为空）', await page.evaluate((id) => !document.querySelector(`[data-ai-svc-card="${id}"] .ai-prof-badge.is-default`), firstId));
check('S13.2 reload 后服务行仍在（后端持久化：cat-ds + cat-syncfail + cat-福利）', (await cardCount()) === 3);
check('S13.3 reload 后列表行状态为已配置（含模型）', await page.evaluate((id) => (document.querySelector(`[data-ai-svc-card="${id}"]`)?.innerText || '').includes('m-beta'), firstId));
check('S13.4 reload 后模型目录持久存在（重开编辑器直接显示已获取，不依赖前端内存）', await (async () => {
  await clickRow(syncFailId);
  await page.waitForFunction(() => !!document.querySelector('#aiSvcFetchState'));
  const ok = await waitFor(async () => (await syncState()) === 'ok', 8000);
  await closeEditor();
  return ok;
})());

/* =================================================================
 * S14. 终局：泄漏扫描 + 整体回归
 * ================================================================= */
console.log('[S14] 终局泄漏扫描与整体回归');
const finalScan = await page.evaluate(() => {
  const dump = [];
  for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); dump.push(`${k}=${localStorage.getItem(k)}`); }
  for (let i = 0; i < sessionStorage.length; i += 1) { const k = sessionStorage.key(i); dump.push(`${k}=${sessionStorage.getItem(k)}`); }
  return { storage: dump.join('\n'), dom: document.documentElement.outerHTML + '\n' + document.body.innerText };
});
const finalHaystack = `${finalScan.dom}\n${finalScan.storage}\n${consoleTexts.join('\n')}\n${pageErrors.join('\n')}\n${unhandled.join('\n')}`;
check('S14.1 全程无任何完整 Key 进入 DOM/storage/console', !finalHaystack.includes(FAKE_KEY) && !finalHaystack.includes(SECOND_KEY) && !finalHaystack.includes(LEGACY_KEY));
check('S14.2 完整 Key 只出现在密钥/探测/模型同步/深验证/原子保存端点请求体', requests.filter((r) => !/\/key$/.test(r.path) && r.path !== '/v1/ai/provider-profiles/connection-test' && r.path !== '/v1/ai/provider-profiles/generation-test' && r.path !== '/v1/credentials/models' && !(r.method === 'POST' && r.path === '/v1/ai/provider-profiles') && !(r.method === 'PATCH' && /^\/v1\/ai\/provider-profiles\/[^/]+$/.test(r.path))).every((r) => !r.body.includes(FAKE_KEY) && !r.body.includes(SECOND_KEY)), JSON.stringify(requests.filter((r) => r.body.includes(FAKE_KEY) || r.body.includes(SECOND_KEY)).map((r) => r.path)));
check('S14.3 无 pageerror', pageErrors.length === 0, pageErrors.slice(0, 3).join(' | '));
check('S14.4 无 unhandled rejection', unhandled.length === 0, unhandled.slice(0, 3).join(' | '));
check('S14.5 前端未调用未实现的 AI 端点（unmatched 无 /v1/ai）', unmatched.every((u) => !u.includes('/v1/ai')), JSON.stringify(unmatched.slice(0, 5)));
check('S14.6 legacy /v1/credentials 只读投影仍在使用（运行时兼容未破坏）', profileRequests('GET', '/v1/credentials').length >= 1);
check('S14.7 助手聊天层已剥离：不存在悬浮入口/全屏面板/会话 DOM', await page.evaluate(() =>
  !document.querySelector('#robot') && !document.querySelector('#aiFull') && !document.querySelector('#chatInput') && !document.querySelector('#chatBody') && !document.querySelector('#chatSend')));

/* =================================================================
 * S15. MAJOR-1：已有 legacy Vault 用户升级后的真实状态
 *      （defaultProfileId=null + legacy hasKey=true + localStorage 残留旧 aiModel）
 *      → Runtime SoT 严格 fail-closed：设置页显示「尚未选择 AI 服务」，
 *        绝不把 legacy 投影 / localStorage 旧模型冒充「在线 / 当前模型」。
 *      注：助手聊天层已随本批剥离，前端不再调用 legacy→Profile 迁移端点；
 *      此处同时锁定「无聊天 DOM」与「未自动调用迁移端点」。
 * ================================================================= */
console.log('[S15] legacy Vault 用户升级：在线状态严格服从 Runtime SoT');
// 重置假后端到「旧用户刚升级」的状态：Key 在服务端 Vault，DB 无任何服务，指针为空。
db.profiles = [];
db.profileModels = new Map();
db.defaultProfileId = null;
vault.clear();
legacyMigrationCalls.length = 0;
setLegacyVaultUser({ enabled: true, apiUrl: 'https://legacy-vault.test/v1', model: 'legacy-vault-model' });
// 浏览器里留着旧 aiModel（但没有任何明文 Key 可迁移）
await page.evaluate(() => { DB.settings.aiModel = 'ghost-local-storage-model'; DB.settings.aiUrl = 'https://ghost.test/v1'; saveData(); });
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => document.querySelector('.p-title') && document.querySelector('#setBtn'));

check('S15.1 助手聊天层已剥离（无悬浮入口/全屏面板/会话 DOM），迁移端点不再由前端自动调用', legacyMigrationCalls.length === 0 && await page.evaluate(() => !document.querySelector('#robot') && !document.querySelector('#aiFull') && !document.querySelector('#chatInput')));
check('S15.2 后端默认指针保持为空（未自动设默认）', db.defaultProfileId === null, String(db.defaultProfileId));
check('S15.3 legacy 投影确实可用（hasKey=true 且 model 有值）——这正是旧 Bug 会误判在线的组合', await page.evaluate(async () => {
  const status = await (await fetch('http://127.0.0.1:4197/v1/credentials', { headers: { origin: location.origin } })).json();
  return !!status.hasKey && !!status.model;
}));
check('S15.4 Runtime SoT fail-closed：hasConfiguredAi() 为 false、当前模型为空（localStorage 旧 aiModel 不采信）', await page.evaluate(() => hasConfiguredAi() === false && aiCurrentRuntimeModel() === ''));
check('S15.5 页面上不出现任何 ghost / legacy 模型名冒充当前模型', await page.evaluate(() => {
  const text = document.body.innerText || '';
  return !text.includes('ghost-local-storage-model') && !text.includes('legacy-vault-model');
}), await page.evaluate(() => document.body.innerText.slice(0, 200)));

await openSettings();
await settle();
check('S15.6 设置 AI 区明确提示尚未选择当前 AI 服务（编辑区空态）', (await paneStateText()).includes('尚未选择 AI 服务'), await paneStateText());
await openAiTab();
check('S15.7 列表为空且未把 legacy 投影伪装成可管理服务', (await cardCount()) === 0, String(await cardCount()));

/* 用户显式添加可用服务并设为默认 → 指针翻转，UI 才宣称可用（迁移 ≠ 自动设默认）。 */
db.profiles.push(mkProfile({ id: 'p-live', name: 'Runtime Live', apiUrl: 'https://live.example/v1', defaultModel: 'm-alpha', enabled: true }));
vault.set('ref-p-live', SECOND_KEY);
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => document.querySelector('.p-title') && document.querySelector('#setBtn'));
await openAiTab();
await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-card="p-live"]'));
check('S15.8 服务列表可见但未选默认时 hasConfiguredAi() 仍为 false', await page.evaluate(() => hasConfiguredAi() === false));
await clickRow('p-live');
// 基线必须在点击前记录：点击后的 waitFor 若把它读成「包含本动作」就会假通过。
const putBaselineS15 = profileRequests('PUT', '/v1/ai/provider-default').length;
const setDefaultClicked = await page.evaluate(() => {
  const button = document.querySelector('[data-ai-svc-id="p-live"][data-ai-svc-action="set-default"]');
  if (!button) return false;
  button.click();
  return true;
});
check('S15.8b 编辑区提供「设为当前服务」入口（用户可用显式动作完成选择）', setDefaultClicked);
// 三个条件必须同时为真（相对基线 +1 / 后端指针 / 前端判定），waitFor 返回布尔并显式断言。
const s15Synced = await waitFor(async () => profileRequests('PUT', '/v1/ai/provider-default').length === putBaselineS15 + 1
  && db.defaultProfileId === 'p-live'
  && (await page.evaluate(() => hasConfiguredAi() === true)));
check('S15.9 显式设为默认后：PUT 基线 +1、后端指针翻转、前端判定同步可用', s15Synced && db.defaultProfileId === 'p-live' && (await page.evaluate(() => hasConfiguredAi() === true)), JSON.stringify({ baseline: putBaselineS15, now: profileRequests('PUT', '/v1/ai/provider-default').length, pointer: db.defaultProfileId }));

/* 再次 reload：指针按后端权威恢复（在线状态不依赖任何内存态）。 */
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => document.querySelector('.p-title') && document.querySelector('#setBtn'));
await waitFor(() => page.evaluate(() => hasConfiguredAi() === true));
check('S15.10 reload 后按后端权威指针恢复可用状态', await page.evaluate(() => hasConfiguredAi() === true && aiCurrentRuntimeModel() === 'm-alpha'));
// Node 作用域常量必须作为参数传入浏览器闭包（page.evaluate 序列化，不跨作用域读 Node 变量）。
check('S15.11 reload 后完整 Key 从未出现在 DOM', await page.evaluate((key) => !(document.documentElement.outerHTML + document.body.innerText).includes(key), SECOND_KEY));

/* =================================================================
 * S16. 取消默认（设置侧）：取消 global default 只影响设备级状态，UI 立即同步。
 * ================================================================= */
console.log('[S16] 取消默认立即同步');
await openAiTab();
await settle();
await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-card="p-live"]'));
check('S16.1 取消默认前列表行显示当前（唯一徽标）', await page.evaluate(() => {
  const row = document.querySelector('[data-ai-svc-card="p-live"]');
  return !!row && (row.innerText || '').includes('当前') && (row.innerText.match(/当前/g) || []).length === 1;
}));
await clickRow('p-live');
await page.waitForFunction(() => !!document.querySelector('[data-ai-svc-danger]'));
// 记录本段 DELETE 基线：S9 已发过一次 DELETE，只有相对增量 +1 才是本动作的真实证据。
const deleteBaselineS16 = profileRequests('DELETE', '/v1/ai/provider-default').length;
await page.evaluate(() => { const a=document.querySelector('[data-ai-svc-advanced]'); const d=document.querySelector('[data-ai-svc-danger]'); if(a)a.open=true; if(d)d.open=true; [...d.querySelectorAll('button')].find((b) => b.innerText === '取消默认服务').click(); });
await confirmDialogIfNeeded('取消默认服务');
const cardCleared = await waitFor(async () => !(await page.evaluate(() => document.querySelector('[data-ai-svc-card="p-live"]')?.innerText || '')).includes('当前'));
check('S16.2 取消默认成功后列表行立即不再显示当前（无需刷新）', cardCleared);
await waitFor(async () => profileRequests('DELETE', '/v1/ai/provider-default').length === deleteBaselineS16 + 1 && db.defaultProfileId === null);
check('S16.3 取消默认走 DELETE（相对基线 +1）且后端指针为空', profileRequests('DELETE', '/v1/ai/provider-default').length === deleteBaselineS16 + 1 && db.defaultProfileId === null, JSON.stringify({ baseline: deleteBaselineS16, now: profileRequests('DELETE', '/v1/ai/provider-default').length, pointer: db.defaultProfileId }));
check('S16.4 取消默认后前端判定立即回到不可用', await waitFor(async () => (await page.evaluate(() => hasConfiguredAi() === false))));
check('S16.5 取消默认后编辑区空态提示未选择', await waitFor(async () => {
  await openAiTab();
  return (await paneStateText()).includes('尚未选择 AI 服务') || await page.evaluate(() => !document.querySelector('[data-ai-svc-card="p-live"] .ai-prof-badge.is-default'));
}), await paneStateText());
await closeSettings();

/* ================= 收尾 ================= */
try { await browser.close(); } catch (e) {}
try { await staticServer.close(); } catch (e) {}
try { await apiServer.close(); } catch (e) {}

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  console.log('（诊断）AI 请求：\n' + JSON.stringify(requests, null, 1));
  console.log('（诊断）unmatched：' + JSON.stringify(unmatched));
  console.log('（诊断）console：\n' + consoleTexts.slice(-20).join('\n'));
  console.log('（诊断）pageerror：\n' + pageErrors.slice(0, 5).join('\n'));
}
process.exit(failed ? 1 : 0);
