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
  return hasApiKey ? '已存入系统安全存储（SQLite 零明文）' : '尚未配置密钥';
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
  readonly modeLabel: string;
  readonly queueLabel: string;
  readonly deviceShortId: string;
}

function toNonNegativeInt(value: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** 同步状态文案：模式固定、队列按待同步条数、设备取安装 id 前 8 位。 */
export function summarizeSyncStatus(input: {
  readonly pendingOutboxCount: number;
  readonly ackedEventCount: number;
  readonly clientInstallId: string;
}): SyncStatusSummary {
  const pending = toNonNegativeInt(input.pendingOutboxCount);
  const acked = toNonNegativeInt(input.ackedEventCount);
  const installId = typeof input.clientInstallId === 'string' ? input.clientInstallId.trim() : '';
  return {
    modeLabel: '本机离线优先模式（SQLite WAL）',
    queueLabel:
      pending > 0 ? `${pending} 条本地记录待同步` : `${acked} 条记录已在本机妥善保存`,
    deviceShortId: installId.length > 0 ? installId.slice(0, 8) : '本机设备',
  };
}

/** 通知权限引导文案。 */
export function permissionGuidanceCopy(): string {
  return '通知权限尚未开启：请在系统设置中允许“书见”发送通知，再打开每日提醒。';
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
    return pending > 0 ? `单机离线模式 · ${pending} 条待同步` : '单机离线模式';
  }
  return `已绑定书院 · ${describeClubRoleLabel(status.member.role)}`;
}
