# VAN-62 package 清理候选（Main 定向核对）

这是后续 package 批次的准备证据，尚未删除依赖。当前 HEAD `1249dd6`，天气施工中；Assistant 产品删除未完成。

对 backend/frontend/tests/scripts 内 TS/MJS/JS/JSON 的 npm import/require/dynamic-import 做定向搜索，排除 lock、node_modules、dist 和历史档案：

| 直接依赖 | 当前正式源码消费者 | 清理前置 |
|---|---|---|
| dompurify | 无 package import（frontend vendor 是自包含代码） | 最后确认 vendor 不依赖 node_modules、UI 验证后可移除 npm 依赖 |
| marked | 无 package import（frontend vendor 是自包含代码） | 同上 |
| iconv-lite | 无 package import | 最后 TXT 编码相关 tests 验证后可移除 |
| saxes | 无 package import | 最后 EPUB tests 验证后可移除 |
| ipaddr.js | `ai-assistant/tools/web.ts` | Assistant 工具与专属 tests 删除后可移除 |
| undici | `ai-assistant/tools/web.ts` | 同上；仍需确认保留共享 client 使用 Node fetch |
| @earendil-works/pi-agent-core | `ai-assistant/pi-adapter/{runtime,event-adapter,tool-adapter}.ts` | 三个聊天执行层删除后确认保留 model-backend 仅需 pi-ai；可删除直接依赖，保留 @earendil-works/pi-ai |

fastify/CORS/multipart、Prisma、zod、dotenv、htmlparser2、yauzl、pi-ai 等保留书见/共享能力；测试开发依赖只根据最终消费者确认，不机械删除。

最终依赖批次必须再次针对当前保留代码确认引用，同步 package 与 lock，`npm ci`、类型/构建和完整回归通过后才可验收。不得执行 audit fix 或扩大到升级依赖。
