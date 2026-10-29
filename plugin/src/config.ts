import schema from '@deepseek-ai/schemastery'

/**
 * Plugin configuration.
 *
 * `aiProvider`/`aiModel`/`aiReasoningEffort` pin the model 书见 uses. Empty
 * values mean "follow the DSH default model", so an install that never touches
 * this keeps yesterday's behaviour. The picker writes them; no provider URL or
 * credential lives here — 书见 only names a route that DSH already serves.
 */
export const Config = schema.object({
  aiDataNoticeVersion: schema.number().default(0).description('当前 Profile 已确认的书见 AI 数据外发告知版本').volatile(),
  // volatile: the picker rewrites these at runtime; a non-volatile field is
  // rejected with `Config field "..." is not volatile`.
  aiProvider: schema.string().default('').description('书见使用的模型服务（留空则跟随 DSH 默认模型）').volatile(),
  aiModel: schema.string().default('').description('书见使用的模型（留空则跟随 DSH 默认模型）').volatile(),
  aiReasoningEffort: schema.string().default('').description('书见使用的推理强度（留空则用该模型的默认档）').volatile(),
})
