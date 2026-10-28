export type ApiEndpointKind = 'chat-completions' | 'responses' | 'models';

const SUFFIX: Record<ApiEndpointKind, string> = {
  'chat-completions': '/chat/completions',
  responses: '/responses',
  models: '/models',
};

/** 返回首个 '?' 或 '#' 之前的「权威 + pathname」部分（query/fragment 起点；'#' 只会出现在 query 之后）。 */
export function headOf(source: string): string {
  const q = source.indexOf('?');
  const h = source.indexOf('#');
  if (q === -1) return h === -1 ? source : source.slice(0, h);
  if (h === -1) return source.slice(0, q);
  return source.slice(0, Math.min(q, h));
}

/** 只对「权威 + pathname」部分去重复斜杠（协议 `://` 的双斜杠保留）并去尾部斜杠。 */
function collapsePath(head: string): string {
  return head.replace(/([^:])\/{2,}/g, '$1/').replace(/\/+$/, '');
}

/**
 * 拼接 OpenAI 兼容 API 的完整 endpoint。
 *
 * 规则（不做过度规范化，保留用户填写的根地址与自定义前缀）：
 * - suffix 只在 pathname 上拼接/去重：query（?…）与 fragment（#…）原样保留在结果尾部，
 *   绝不把 suffix 追加进 query/fragment，也不因 query 恰好含端点串而误判为已完整；
 * - pathname 若已以目标 endpoint 结尾（大小写不敏感），不再重复拼接
 *   （兼容历史配置直接填完整 /v1/chat/completions 的情况）；
 * - pathname 只去除重复斜杠（协议 `://` 的双斜杠保留）与尾部斜杠；
 * - 不擅自追加 /v1，也不改写供应商地址。
 */
export function joinApiEndpoint(base: string, kind: ApiEndpointKind): string {
  const source = (base || '').trim();
  if (!source) return '';
  const suffix = SUFFIX[kind];
  const head = headOf(source);
  const tail = source.slice(head.length);
  const collapsed = collapsePath(head);
  if (!collapsed) return source;
  if (collapsed.toLowerCase().endsWith(suffix)) return collapsed + tail;
  return collapsed + suffix + tail;
}

/**
 * 若 base 的 pathname（不含 query/fragment）已以 suffix 结尾（大小写不敏感），
 * 从 pathname 上剥离该 suffix 并返回；否则原样返回输入。
 *
 * 用途：把「完整 endpoint 形式的凭据 URL」归一化为 baseUrl —— Pi SDK 的 openai-completions
 * wire 会在 baseUrl 上再追加一次 '/chat/completions'（openai client buildURL 字符串拼接），
 * 因此完整 endpoint 必须先剥掉后缀。只在 pathname 语义上操作：query/fragment 原样保留，
 * 大小写变体（/CHAT/COMPLETIONS）与任意长度自定义路径都安全。
 */
export function stripApiEndpoint(base: string, suffix: string): string {
  const source = (base || '').trim();
  if (!source || !suffix) return source;
  const head = headOf(source);
  const tail = source.slice(head.length);
  const collapsed = collapsePath(head);
  if (!collapsed || !collapsed.toLowerCase().endsWith(suffix)) return source;
  const stripped = collapsePath(collapsed.slice(0, collapsed.length - suffix.length));
  if (!stripped) return source;
  return stripped + tail;
}

/**
 * 判断 API 地址是否指向 Anthropic 原生 Messages 端点（本应用不支持的 wire）。
 *
 * 语义边界（诚实区分「不支持」与「静默映射」）：
 * - Anthropic Messages API（POST https://api.anthropic.com/v1/messages）是 Anthropic 私有协议，
 *   本应用只实现 openai-completions / openai-responses 两种 wire，无法正确通话。命中时调用方
 *   必须抛明确 unsupported，绝不能把它静默映射成 OpenAI responses / chat-completions 请求发出。
 * - 不命中（放行）：已带 OpenAI 兼容路径的 Anthropic 端点 / 网关 —— 路径以 /responses
 *   （Anthropic OpenAI 兼容 Responses API）或 /chat/completions 结尾。
 * - 只匹配 Anthropic 官方域名（*.anthropic.com），不误伤路径里恰好含 anthropic 的自建代理。
 */
export function isAnthropicMessagesEndpoint(apiUrl: string): boolean {
  const source = (apiUrl || '').trim();
  if (!source) return false;
  let hostname: string;
  let pathname: string;
  try {
    const url = new URL(source);
    hostname = url.hostname.toLowerCase();
    pathname = url.pathname.replace(/\/+$/, '');
  } catch {
    // 无 scheme 的裸地址：本应用内 URL 均带 scheme（z.url() 约束），这里仅防崩溃。
    const lower = source.toLowerCase();
    hostname = lower.split(/[/?#]/, 1)[0] ?? '';
    pathname = lower.slice(hostname.length).replace(/[?#].*$/, '').replace(/\/+$/, '');
  }
  if (hostname !== 'anthropic.com' && !hostname.endsWith('.anthropic.com')) return false;
  const path = pathname.toLowerCase();
  if (path.endsWith('/chat/completions') || path.endsWith('/responses')) return false;
  // 原生 Anthropic Messages：裸 base（真实端点都在 /v1 下）或 /v1/messages 形路径
  return path === '' || path === '/' || path.endsWith('/messages');
}
