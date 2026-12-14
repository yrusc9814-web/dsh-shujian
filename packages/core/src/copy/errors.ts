/**
 * 全链路错误文案总表（VAN-225）。
 *
 * 规则：
 * - code 使用点分小写命名，category 固定为 5 大类之一；
 * - 面向亲友读者的中文文案，绝不出现任何技术黑话或敏感字段
 *   （HTTP 状态码、token、API Key、DRM、JSON、哈希等）；
 * - 每条 message 都给出清晰的下一步动作，或说明为什么不用做什么；
 * - actionLabel 是按钮文案，2-6 个中文字。
 */

export const ERROR_CODES = [
  // —— import：导入环节 ——
  'import.drm_blocked',
  'import.file_too_large',
  'import.entry_limit',
  'import.archive_guard',
  'import.corrupted_file',
  'import.txt_encoding',
  'import.unsupported_format',
  'import.glint_json_invalid',
  'import.pack_id_mismatch',
  'import.pack_version_downgrade',
  'import.cancelled',
  // —— ai：AI 能力 ——
  'ai.key_missing',
  'ai.auth_expired',
  'ai.too_busy',
  'ai.timeout',
  'ai.network',
  'ai.parse_failed',
  // —— sync：同步 ——
  'sync.offline',
  'sync.failed_retry',
  'sync.content_changed',
  'sync.migration_interrupted',
  // —— auth：邀请码与账号 ——
  'auth.invite_invalid',
  'auth.transfer_invalid',
  'auth.temp_locked',
  'auth.session_ended',
  // —— sprint：冲榜 ——
  'sprint.need_online',
  'sprint.deadline_passed',
  'sprint.window_closed',
  'sprint.submitted',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ErrorCategory = 'import' | 'ai' | 'sync' | 'auth' | 'sprint';

export interface ErrorCopyEntry {
  readonly code: ErrorCode;
  readonly category: ErrorCategory;
  readonly title: string;
  readonly message: string;
  readonly actionLabel: string;
  readonly recoverable: boolean;
}

export const ERROR_COPY_MAP: Record<ErrorCode, ErrorCopyEntry> = {
  'import.drm_blocked': {
    code: 'import.drm_blocked',
    category: 'import',
    title: '这本书有加密保护',
    message: '这本书带加密保护，暂时不能收进书房。可以换一本没有加密的书试试。',
    actionLabel: '重新选择',
    recoverable: false,
  },
  'import.file_too_large': {
    code: 'import.file_too_large',
    category: 'import',
    title: '文件太大了',
    message: '这本书超过了 25MB 的上限，先收不进来。可以拆分后再导入。',
    actionLabel: '知道了',
    recoverable: false,
  },
  'import.entry_limit': {
    code: 'import.entry_limit',
    category: 'import',
    title: '这本书太长了',
    message: '这本书的章节数超过了 5000 的上限，暂时处理不了。建议分成几部分再导入。',
    actionLabel: '知道了',
    recoverable: false,
  },
  'import.archive_guard': {
    code: 'import.archive_guard',
    category: 'import',
    title: '文件结构异常',
    message: '这个文件解压后大得出奇，为保护设备被拦下了。换一份正常的文件再试。',
    actionLabel: '重新选择',
    recoverable: false,
  },
  'import.corrupted_file': {
    code: 'import.corrupted_file',
    category: 'import',
    title: '这个文件读不出来',
    message: '文件似乎被移走或损坏了，先没能读出来。重新选一份文件就好。',
    actionLabel: '重新选择',
    recoverable: true,
  },
  'import.txt_encoding': {
    code: 'import.txt_encoding',
    category: 'import',
    title: '文字识别失败',
    message: '这份文本的编码方式没能认出来，读出来会乱码。先转存为常见编码再导入。',
    actionLabel: '再试一次',
    recoverable: true,
  },
  'import.unsupported_format': {
    code: 'import.unsupported_format',
    category: 'import',
    title: '暂不支持这种格式',
    message: '目前支持常见的电子书和纯文本文件，这个格式先收不进来。可以转换后再试。',
    actionLabel: '重新选择',
    recoverable: false,
  },
  'import.glint_json_invalid': {
    code: 'import.glint_json_invalid',
    category: 'import',
    title: '书包文件不完整',
    message: '这份书包文件不完整，暂时没法导入。确认拿到完整文件后再试一次。',
    actionLabel: '再试一次',
    recoverable: true,
  },
  'import.pack_id_mismatch': {
    code: 'import.pack_id_mismatch',
    category: 'import',
    title: '不是同一本书包',
    message: '选中的升级文件与当前这本书对不上，请确认是不是拿错了，再重新选一次。',
    actionLabel: '重新选择',
    recoverable: true,
  },
  'import.pack_version_downgrade': {
    code: 'import.pack_version_downgrade',
    category: 'import',
    title: '版本比当前更旧',
    message: '这份书包比手机里的旧一些，已经自动跳过，不会覆盖现有的学习记录。',
    actionLabel: '知道了',
    recoverable: false,
  },
  'import.cancelled': {
    code: 'import.cancelled',
    category: 'import',
    title: '导入已取消',
    message: '这次导入停下了，没有关系，书还在原处，随时可以从头再来。',
    actionLabel: '重新导入',
    recoverable: true,
  },
  'ai.key_missing': {
    code: 'ai.key_missing',
    category: 'ai',
    title: '还没有填写密钥',
    message: '不填也不影响阅读、刷题和复习，这些照常可用。想要 AI 能力，去设置页填一下就好。',
    actionLabel: '去设置',
    recoverable: true,
  },
  'ai.auth_expired': {
    code: 'ai.auth_expired',
    category: 'ai',
    title: '授权失效了',
    message: '授权好像过期了，需要重新填写一次密钥，填好就能继续用。',
    actionLabel: '重新填写',
    recoverable: true,
  },
  'ai.too_busy': {
    code: 'ai.too_busy',
    category: 'ai',
    title: '今天用得有点多',
    message: '今天用得有点多，稍后再来就好。阅读和复习不受影响，先做别的也行。',
    actionLabel: '知道了',
    recoverable: true,
  },
  'ai.timeout': {
    code: 'ai.timeout',
    category: 'ai',
    title: '等得有点久',
    message: '这次回应等得太久，没有等到结果。稍等片刻再试一次就好。',
    actionLabel: '再试一次',
    recoverable: true,
  },
  'ai.network': {
    code: 'ai.network',
    category: 'ai',
    title: '网络不太顺畅',
    message: '这会儿网络不太顺畅，请求没能送出去。等网络稳一点再试。',
    actionLabel: '再试一次',
    recoverable: true,
  },
  'ai.parse_failed': {
    code: 'ai.parse_failed',
    category: 'ai',
    title: '内容没读明白',
    message: '这次回来的内容有点看不懂，可能是临时的小故障。再试一次通常就好。',
    actionLabel: '再试一次',
    recoverable: true,
  },
  'sync.offline': {
    code: 'sync.offline',
    category: 'sync',
    title: '现在离线中',
    message: '当前没有联网，不过阅读、刷题、复习照常可用。等联网后会自动把进度同步上去。',
    actionLabel: '继续阅读',
    recoverable: true,
  },
  'sync.failed_retry': {
    code: 'sync.failed_retry',
    category: 'sync',
    title: '同步没成功',
    message: '这次同步没走完，进度都安全地记在本机。点一下再试，通常就能同步上去。',
    actionLabel: '再试一次',
    recoverable: true,
  },
  'sync.content_changed': {
    code: 'sync.content_changed',
    category: 'sync',
    title: '内容版本有变化',
    message: '这本书的内容版本变了，部分批注已转入本章汇总，变过题目建议重练一遍。',
    actionLabel: '知道了',
    recoverable: true,
  },
  'sync.migration_interrupted': {
    code: 'sync.migration_interrupted',
    category: 'sync',
    title: '上传中途停了',
    message: '历史数据往云端搬的时候停了一下。别担心，支持断点续传，而且不会重复计分。',
    actionLabel: '继续上传',
    recoverable: true,
  },
  'auth.invite_invalid': {
    code: 'auth.invite_invalid',
    category: 'auth',
    title: '邀请码不可用',
    message: '这个 8 位邀请码无效，或者已过 24 小时的有效期。请找邀请你的人要一个新的。',
    actionLabel: '重新输入',
    recoverable: true,
  },
  'auth.transfer_invalid': {
    code: 'auth.transfer_invalid',
    category: 'auth',
    title: '转移码不可用',
    message: '这个 8 位换机转移码无效，或者已过 10 分钟的有效期。请在旧设备上重新生成一个。',
    actionLabel: '重新输入',
    recoverable: true,
  },
  'auth.temp_locked': {
    code: 'auth.temp_locked',
    category: 'auth',
    title: '暂时锁定',
    message: '一小时内失败超过 20 次，账号会先锁 1 小时保护起来。着急的话，可以请管理员帮忙解锁。',
    actionLabel: '知道了',
    recoverable: true,
  },
  'auth.session_ended': {
    code: 'auth.session_ended',
    category: 'auth',
    title: '会话已结束',
    message: '你已退出登录，或被移出了书院。本机的学习数据都还在，重新加入即可继续。',
    actionLabel: '知道了',
    recoverable: true,
  },
  'sprint.need_online': {
    code: 'sprint.need_online',
    category: 'sprint',
    title: '开赛需要联网',
    message: '冲榜要在线进行才能公平计时。连上网络后再来开赛，平时练习不联网也能做。',
    actionLabel: '知道了',
    recoverable: true,
  },
  'sprint.deadline_passed': {
    code: 'sprint.deadline_passed',
    category: 'sprint',
    title: '本期已截止',
    message: '本期的作答时间连宽限都已过，这次会转为练习，不计入榜单成绩。',
    actionLabel: '转为练习',
    recoverable: false,
  },
  'sprint.window_closed': {
    code: 'sprint.window_closed',
    category: 'sprint',
    title: '不在比赛时间',
    message: '本期的冲榜窗口还没开，或者已经结束了。等下一期开始再来，练习随时可做。',
    actionLabel: '知道了',
    recoverable: false,
  },
  'sprint.submitted': {
    code: 'sprint.submitted',
    category: 'sprint',
    title: '已正式交卷',
    message: '本期你已经正式交卷，成绩正在统计。可以看看回顾，或者准备下一期。',
    actionLabel: '查看回顾',
    recoverable: false,
  },
};

export function getErrorCopy(code: ErrorCode): ErrorCopyEntry {
  return ERROR_COPY_MAP[code];
}
