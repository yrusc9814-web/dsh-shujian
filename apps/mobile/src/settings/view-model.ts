/**
 * 设置页纯视图逻辑（VAN-247）。
 *
 * 全部为纯函数：无 React、无原生模块、无数据库；输入非法值一律回落安全默认，
 * 保证设置页在任意脏数据下都能渲染。绝不拼接密钥原文。
 */
import {
  AI_PROVIDERS,
  DEFAULT_AI_BASE_URLS,
  DEFAULT_AI_MODELS,
} from '@glint/core';

/** 提醒时间预设。 */
export interface ReminderPreset {
  readonly label: string;
  readonly hour: number;
  readonly minute: number;
}

/** 四档时间预设：晨读 / 午间 / 晚间 / 睡前。 */
export const REMINDER_TIME_PRESETS: readonly ReminderPreset[] = Object.freeze([
  { label: '08:00 晨读', hour: 8, minute: 0 },
  { label: '12:30 午间', hour: 12, minute: 30 },
  { label: '20:30 晚间', hour: 20, minute: 30 },
  { label: '22:00 睡前', hour: 22, minute: 0 },
]);

/** 默认时钟（与 `DEFAULT_DAILY_REMINDER_CONFIG` 对齐，避免跨模块循环依赖）。 */
const DEFAULT_HOUR = 20;
const DEFAULT_MINUTE = 30;

const MINUTES_PER_DAY = 24 * 60;

function isHour(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23;
}

function isMinute(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 59;
}

/**
 * 两位补零的 `HH:MM`。
 *
 * 任一字段非法（非整数 / 越界）都整体回落 `20:30`：半新半旧的混合时间
 * 比默认值更容易误导用户，整体回落也更符合「脏数据不展示」的口径。
 */
export function formatReminderTime(hour: number, minute: number): string {
  const valid = isHour(hour) && isMinute(minute);
  const safeHour = valid ? hour : DEFAULT_HOUR;
  const safeMinute = valid ? minute : DEFAULT_MINUTE;
  return `${String(safeHour).padStart(2, '0')}:${String(safeMinute).padStart(2, '0')}`;
}

/**
 * 按分钟平移时间，跨日 / 跨周环形回绕到 24 小时内。
 *
 * 非法输入（非整数 / 越界 / `deltaMinutes` 非有限数）整体回落 `20:30`。
 */
export function shiftReminderTime(
  hour: number,
  minute: number,
  deltaMinutes: number,
): { readonly hour: number; readonly minute: number } {
  if (!isHour(hour) || !isMinute(minute) || !Number.isFinite(deltaMinutes)) {
    return { hour: DEFAULT_HOUR, minute: DEFAULT_MINUTE };
  }
  const delta = Math.trunc(deltaMinutes);
  const shifted = hour * 60 + minute + delta;
  const normalized = ((shifted % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  return {
    hour: Math.floor(normalized / 60),
    minute: normalized % 60,
  };
}

/** 当前时间是否正好落在某个预设上。 */
export function isReminderPresetSelected(
  hour: number,
  minute: number,
  preset: ReminderPreset,
): boolean {
  return hour === preset.hour && minute === preset.minute;
}

/** 密钥状态文案：只说「存在哪里」，绝不回显任何字符。 */
export function maskStoredApiKey(hasApiKey: boolean): string {
  return hasApiKey ? '已存入系统安全存储' : '尚未配置密钥';
}

/** 厂商中文名；未知值回落「OpenAI 兼容」。 */
export function describeAiProvider(provider: string): string {
  switch (provider) {
    case 'gemini':
      return 'Google Gemini';
    case 'anthropic':
      return 'Anthropic';
    case 'openai_compatible':
    default:
      return 'OpenAI 兼容';
  }
}

/** 厂商选择 Chip（顺序与 `AI_PROVIDERS` 一致）。 */
export function buildAiProviderChips(): readonly {
  readonly value: 'openai_compatible' | 'gemini' | 'anthropic';
  readonly label: string;
}[] {
  return AI_PROVIDERS.map((provider) => ({
    value: provider,
    label: describeAiProvider(provider),
  }));
}

/** 厂商默认基址（未知厂商回落 OpenAI 兼容）。 */
export function placeholderBaseUrl(provider: string): string {
  return provider === 'gemini' || provider === 'anthropic'
    ? DEFAULT_AI_BASE_URLS[provider]
    : DEFAULT_AI_BASE_URLS.openai_compatible;
}

/** 厂商默认模型（未知厂商回落 OpenAI 兼容）。 */
export function placeholderModel(provider: string): string {
  return provider === 'gemini' || provider === 'anthropic'
    ? DEFAULT_AI_MODELS[provider]
    : DEFAULT_AI_MODELS.openai_compatible;
}

/** 同步状态三行摘要。 */
export interface SyncStatusSummary {
  readonly queueLabel: string;
}

function toNonNegativeInt(value: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** 同步状态文案：队列按待同步条数（不再展示模式与设备标识）。 */
export function summarizeSyncStatus(input: {
  readonly pendingOutboxCount: number;
  readonly ackedEventCount: number;
}): SyncStatusSummary {
  const pending = toNonNegativeInt(input.pendingOutboxCount);
  const acked = toNonNegativeInt(input.ackedEventCount);
  return {
    queueLabel:
      pending > 0 ? `${pending} 条记录等待同步` : `${acked} 条记录已在本机妥善保存`,
  };
}

/** 通知权限引导文案。 */
export function permissionGuidanceCopy(): string {
  return '通知权限尚未开启：请在系统设置中允许“书见”发送通知，再打开每日提醒。';
}

// ---------------------------------------------------------------------------
// 设置页手风琴（VAN-326）：三行默认收起、单展开
// ---------------------------------------------------------------------------

/** 设置页手风琴区块：AI 伴读与简评 / 每日学习提醒 / 书院与同步。 */
export type SettingsAccordionSection = 'ai' | 'reminder' | 'club';

/** AI 行右侧状态摘要：已配置带厂商名，未配置给温和占位。 */
export function describeAiSectionSummary(input: {
  readonly hasApiKey: boolean;
  readonly provider: string;
}): string {
  return input.hasApiKey
    ? `已配置 · ${describeAiProvider(input.provider)}`
    : '未配置';
}

/** 提醒行右侧状态摘要：开启带时间（脏时间整体回落 20:30），关闭给「未开启」。 */
export function describeReminderSectionSummary(input: {
  readonly enabled: boolean;
  readonly hour: number;
  readonly minute: number;
}): string {
  return input.enabled
    ? `每天 ${formatReminderTime(input.hour, input.minute)}`
    : '未开启';
}

/** 书院行右侧状态摘要：已绑定带昵称 / 书院名，未绑定带待同步条数（非法值归零）。 */
export function describeClubSectionSummary(input: {
  readonly bound: boolean;
  readonly member: {
    readonly displayName: string;
    readonly clubName: string | null;
  } | null;
  readonly pendingOutboxCount: number;
}): string {
  if (input.bound && input.member !== null) {
    const displayName = input.member.displayName.trim();
    const clubName = input.member.clubName?.trim() ?? '';
    return `已绑定 · ${displayName.length > 0 ? displayName : clubName.length > 0 ? clubName : '我的书院'}`;
  }
  const pending = toNonNegativeInt(input.pendingOutboxCount);
  return pending > 0 ? `未绑定 · ${pending} 条待同步` : '未绑定';
}

/**
 * 打开设置页时初始展开的手风琴区块。
 *
 * 只有 `initialSection === 'club'` 才展开书院区；其余打开方式（null / undefined /
 * 其它值）返回 null，三行全部收起，保持设置页首屏安静。
 */
export function resolveInitialExpandedSection(
  initialSection: SettingsInitialSection | null | undefined,
): SettingsAccordionSection | null {
  return initialSection === 'club' ? 'club' : null;
}

/**
 * 设置页打开时直达的区块。
 *
 * `'club'` 用于书院页「去设置页加入书院」：打开后自动滚动到「书院与同步」，
 * 不让新书友先停在顶部的 AI 伴读 API Key 配置区。
 */
export type SettingsInitialSection = 'club';

/**
 * 未加入书院时的同步提示（只渲染这一条，不重复展示状态行与待同步行）。
 *
 * - 有待同步记录：明确给出条数并说明加入后会自动同步；
 * - 无待同步记录：只说明当前没有待同步记录，不再重复「0 条已保存」等无意义文案。
 */
export function describeUnboundClubSyncLine(pendingOutboxCount: number): string {
  const pending = toNonNegativeInt(pendingOutboxCount);
  return pending > 0
    ? `${pending} 条记录待同步，加入书院后会自动同步`
    : '当前没有待同步记录，加入书院后会自动与云端对齐';
}

/**
 * 是否需要在打开设置页时滚动到书院区块。
 *
 * 只有明确传入 `initialSection === 'club'` 且书院区块已布局（y 为有限数）才返回
 * 目标滚动位置；其余打开方式返回 null（停在顶部，不强制滚动）。
 */
export function resolveInitialSectionScrollY(
  initialSection: string | null | undefined,
  sectionY: number | null,
): number | null {
  if (initialSection !== 'club' || sectionY === null) {
    return null;
  }
  if (!Number.isFinite(sectionY) || sectionY < 0) {
    return null;
  }
  return sectionY;
}

// ---------------------------------------------------------------------------
// 书院连接与同步（T-M4-B4 设置页第三节）
// ---------------------------------------------------------------------------

/** 邀请码 / 换机码草稿的展示用归一化：仅委托 club 侧纯函数语义的轻量实现。 */
export function normalizeJoinCodeInput(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const stripped = raw.replace(/[\s-]/g, '').toUpperCase();
  let normalized = '';
  for (const char of stripped) {
    const mapped = char === 'O' ? '0' : char === 'I' || char === 'L' ? '1' : char;
    normalized += mapped;
  }
  return /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{8}$/u.test(normalized) ? normalized : null;
}

/** 成员角色中文标签（与 club 侧口径一致）。 */
export function describeClubRoleLabel(role: string): '院长' | '书友' {
  return role === 'admin' ? '院长' : '书友';
}

/** 书院同步状态一行摘要：已绑定带角色，未绑定回落单机模式。 */
export function describeClubSyncStatusLine(status: {
  readonly hasToken: boolean;
  readonly pendingOutboxCount: number;
  readonly member: { readonly role: string } | null;
}): string {
  const pending = toNonNegativeInt(status.pendingOutboxCount);
  if (!status.hasToken || status.member === null) {
    return pending > 0 ? `离线使用中 · ${pending} 条记录待同步` : '离线使用中';
  }
  return `已绑定书院 · ${describeClubRoleLabel(status.member.role)}`;
}

// ---------------------------------------------------------------------------
// 加入书院表单校验与键盘适配（可用性修复 T-M5-UX1）
// ---------------------------------------------------------------------------

/** 昵称最大码点数（UI 计数与服务端校验共用同一口径）。 */
export const JOIN_NAME_MAX_CODE_POINTS = 20;

/** 同步状态区行 key（只保留待同步队列；模式与设备标识属于技术信息，不展示）。 */
export const SETTINGS_SYNC_ROW_KEYS = Object.freeze(['queue'] as const);

export type SettingsSyncRowKey = (typeof SETTINGS_SYNC_ROW_KEYS)[number];

/** 同步状态区行标签（title 全页唯一）。 */
export const SETTINGS_SYNC_ROW_TITLES: Readonly<
  Record<SettingsSyncRowKey, string>
> = Object.freeze({
  queue: '待同步记录',
});

/**
 * 构建同步状态区行：key 唯一、title 唯一。
 */
export function buildSettingsSyncRows(input: {
  readonly queueLabel: string;
}): readonly {
  readonly key: SettingsSyncRowKey;
  readonly title: string;
  readonly meta: string;
}[] {
  const metas: Readonly<Record<SettingsSyncRowKey, string>> = {
    queue: input.queueLabel,
  };
  return SETTINGS_SYNC_ROW_KEYS.map((key) => ({
    key,
    title: SETTINGS_SYNC_ROW_TITLES[key],
    meta: metas[key],
  }));
}

/** 加入书院表单输入草稿。 */
export interface JoinFormDraft {
  readonly serverUrl: string;
  readonly inviteCode: string;
  readonly name: string;
}

/** 各字段校验错误（键对应字段，值为人话文案；合法字段不出现）。 */
export interface JoinFormErrors {
  readonly serverUrl?: string;
  readonly inviteCode?: string;
  readonly name?: string;
}

/** 昵称码点数（Array.from 按 Unicode 码点计数，emoji 不算半个）。 */
export function countNameCodePoints(name: string): number {
  return typeof name === 'string' ? Array.from(name).length : 0;
}

/** 按码点上限钳制昵称，绝不截出半个 emoji（超长时从尾部丢整码点）。 */
export function clampNameToCodePointLimit(name: string, limit: number): string {
  if (typeof name !== 'string' || name.length === 0) {
    return '';
  }
  const points = Array.from(name);
  return points.length <= limit ? name : points.slice(0, limit).join('');
}

/** 昵称校验：空报「请填写昵称」，超上限报「昵称最多 20 个字」。 */
function validateNameDraft(name: string): string | undefined {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length === 0) {
    return '请填写昵称';
  }
  if (countNameCodePoints(trimmed) > JOIN_NAME_MAX_CODE_POINTS) {
    return `昵称最多 ${JOIN_NAME_MAX_CODE_POINTS} 个字`;
  }
  return undefined;
}

/** 服务地址校验：http/https + 有主机名。 */
function validateServerUrlDraft(serverUrl: string): string | undefined {
  const trimmed = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  if (trimmed.length === 0) {
    return '请填写书院服务地址';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '书院地址要以 http:// 或 https:// 开头';
    }
    if (parsed.hostname.length === 0) {
      return '书院地址缺少主机名，请核对亲友发来的地址';
    }
  } catch {
    return '书院地址格式不对，请核对亲友发来的地址';
  }
  return undefined;
}

/**
 * 加入书院表单本地校验：一次把所有错都报出来，不遇错就 return。
 *
 * - 地址要求 http/https 且有主机名；
 * - 邀请码用 `normalizeJoinCodeInput` 归一（8 位、易混淆字符已映射）；
 * - 昵称码点上限 20。
 */
export function validateJoinForm(draft: JoinFormDraft): JoinFormErrors {
  const errors: {
    serverUrl?: string;
    inviteCode?: string;
    name?: string;
  } = {};
  const serverUrlError = validateServerUrlDraft(draft.serverUrl);
  if (serverUrlError !== undefined) {
    errors.serverUrl = serverUrlError;
  }
  if (normalizeJoinCodeInput(draft.inviteCode) === null) {
    errors.inviteCode = '请输入 8 位邀请码';
  }
  const nameError = validateNameDraft(draft.name);
  if (nameError !== undefined) {
    errors.name = nameError;
  }
  return errors;
}

/**
 * 键盘弹起 / 收起时 ScrollView 底部内边距。
 *
 * - 键盘高度非法（NaN / 负数 / Infinity）一律回落安全区兜底；
 * - 键盘弹起时按「键盘高度 + 安全区底部 + 16」：
 *   RN Android 的 `endCoordinates.height` 已扣除系统导航栏（bar inset），
 *   而设置页 ScrollView 一直铺到屏幕底（bottomGap=0），必须把安全区加回来，
 *   再加 16dp 留白，加入按钮底边才真正高于键盘顶边（不被导航栏高度吃掉）。
 */
export function resolveFormBottomPadding(
  keyboardHeight: number,
  insetsBottom: number,
): number {
  const safeInsets =
    typeof insetsBottom === 'number' && Number.isFinite(insetsBottom) && insetsBottom >= 0
      ? insetsBottom
      : 0;
  if (
    typeof keyboardHeight !== 'number' ||
    !Number.isFinite(keyboardHeight) ||
    keyboardHeight <= 0
  ) {
    return safeInsets + 24;
  }
  return safeInsets + Math.round(keyboardHeight) + 16;
}
