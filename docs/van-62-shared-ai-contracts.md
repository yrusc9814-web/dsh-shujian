# VAN-62 Assistant 删除前共享契约补充核准

独立 code-reviewer 在天气 checkpoint `c1a4654` 上定向核对新增边界，结论 **PASS（边界核准）**。没有修改、运行测试或访问原工作台。实际施工与回归仍待后续批次。

- `ai-profiles/service.ts` 删除 Conversation resolver 后，保留对 `ai-assistant/pi-adapter/model-backend.js` 的 side-effect import，确保 catalog 注册仍加载。不能因具名 lookup 无使用就删掉该模块的生产加载链。
- `ai-provider-profiles.test.ts` 的 `getRuntimeProfileState/resolveConversationRuntimeSnapshot` 两条聊天断言删除；保留已有 default runtime 的退役模型拒绝断言。
- `ai-retired-model-runtime.test.ts` 去掉 conversation view，保留真实 `callAi` 准入保护。
- `d-failure-terminals.test.ts` 的 provider wire fatal 组和 syntheticConfig 拆留，覆盖 4xx、5xx、网络拒绝、缺终态及正常对照；只删 runtime/service 聊天终态组。
- `ai-error-envelope.test.ts` 全部绑定聊天 service/stream/trace，随产品删除；共享 client error/timeout 由保留 client suites 承接。
- 附件模块的图片能力 wrapper 在共享测试中改用 provider declaration cache 的直接能力函数，保留跨 Profile、缺声明、false、无 Profile 的 fail-closed 断言。

冻结契约分成两层验收：

1. 真实 Profile resolver 接 learning/pool：已解析请求在切 default、改配置或 Key 后仍使用原配置，下一请求使用新配置。
2. `freezeReasoningCapability` 接真实 `callAi` 与 fake fetch：能力声明改变不改写已冻结请求的 wire mapping；非法显式推理档位必须拒绝，fetch 零调用。

Profile runtime snapshot 当前只包含配置，不包含冻结 reasoning capability，不可将第一层通过等同于第二层通过。会话 CAS/revision/消息快照随聊天删除，不迁入书见共享接口。保留通用 client 流式测试，按消费者判断而非文件名。
