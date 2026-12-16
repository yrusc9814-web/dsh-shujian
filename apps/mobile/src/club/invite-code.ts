/**
 * 书院邀请码 / 换机码工具（T-M4-B4，纯函数，零依赖）。
 *
 * 与云端一致：Crockford Base32 8 位码，字母表无 I / L / O / U，
 * 归一化时把易混淆字符映射回字母表内（O→0、I→1、L→1）。
 */

/** Crockford Base32 字母表（无 I / L / O / U）。 */
export const CLUB_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 邀请码 / 换机码固定长度。 */
export const CLUB_CODE_LENGTH = 8;

const ALLOWED_CHARS = new Set(CLUB_CODE_ALPHABET.split(''));

/** 易混淆字符 → 字母表内字符。 */
const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  O: '0',
  I: '1',
  L: '1',
};

/**
 * 归一化邀请码 / 换机码：去空白与连字符、转大写、映射易混淆字符。
 *
 * 长度不为 8 或仍含字母表外字符时返回 null。
 */
export function normalizeClubCode(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const stripped = raw.replace(/[\s-]/g, '').toUpperCase();
  let normalized = '';
  for (const char of stripped) {
    const mapped = CONFUSABLE_MAP[char] ?? char;
    if (!ALLOWED_CHARS.has(mapped)) {
      return null;
    }
    normalized += mapped;
  }
  return normalized.length === CLUB_CODE_LENGTH ? normalized : null;
}

/**
 * 展示用格式化：能归一化时输出 `XXXX-XXXX`；
 * 不能归一化时返回 `raw.trim().toUpperCase()`（交给输入框自行校验报错）。
 */
export function formatClubCode(raw: string): string {
  const normalized = normalizeClubCode(raw);
  if (normalized !== null) {
    return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
  }
  return raw.trim().toUpperCase();
}

/** 码是否已经完整可提交。 */
export function isClubCodeComplete(raw: string): boolean {
  return normalizeClubCode(raw) !== null;
}
