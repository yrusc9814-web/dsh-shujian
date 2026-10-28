import schema from '@deepseek-ai/schemastery'

export const Config = schema.object({
  aiDataNoticeVersion: schema.number().default(0).description('当前 Profile 已确认的书见 AI 数据外发告知版本').volatile(),
})
