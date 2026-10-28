# 推理能力注册表证据（Official Reasoning Capability Registry）

本轮（2026-09-30，含收口修正）对 Registry 每一条目做的核验记录：能力来源、实测方式、结论。  
实现位置：`backend/src/modules/ai/model-capabilities.ts`（`OFFICIAL_REASONING_CAPABILITIES`）。

## 1. 能力来源优先级（固定）

```
1. 当前 Provider /models 实时声明的 capability（reasoning_effort_support_list / enable_reason）
2. Workbench Official Reasoning Capability Registry（每条有 source + verifiedAt）
3. pi-ai 当前安装目录（0.84.4）的 thinkingLevelMap
4. 参考插件 knowledge（移植；只补目录未描述的模型，不覆盖目录）
5. 全部未命中 → ['off']（fail-closed）
```

- BLOCKED 条目**对解析透明**（`lookupEvidencedReasoningCapability`）：只出现在报告里，不参与解析。
  **当前注册表没有 BLOCKED 条目**；机制保留，供未来无证据模型显式标注（宁可 BLOCKED，也不压成 off-only）。
- **默认档语义（本轮收口）**：`defaultLevel` 只能是厂商文档**明确记录**的默认档，否则为 `null`
  = **unspecified**：用户未主动选择时**不发送**任何推理参数（使用 provider 默认），
  绝不挑一个档位冒充默认。用户显式选择后，才按该档位发送。
- 显式传入但不受支持的档位仍然**向下收敛**（绝不"就高"）；非法枚举同样向下收敛。

## 2. 实时 Provider 实测（三个真实 Profile）

`POST /v1/ai/provider-profiles/:id/models/refresh`（Fastify inject，2026-09-30）：

| Profile | 端点 | 结果 |
| --- | --- | --- |
| cat-free | https://aicat.api.sumnece.com/v1 | 6 个模型（deepseek-v4.1-flash / glm-5.3 / jev-latest / mimo-v2.6-flash / mimo-v2.6-pro / step-5-preview）；**只返回 id，无能力字段** |
| zhiyin-ds | https://www.yydsapi.uno/v1 (responses) | 8 个模型（deepseek-v4-flash / -vision-exp / v4-pro / v4.1-flash / v4.1-flash-expires-on-0910 等）；**只返回 id** |

## 3. 官方资料（2026-09-30 检索）

| 厂商 | 结论 | 来源 |
| --- | --- | --- |
| OpenAI | `gpt-6-astra`：effort low/medium/high/xhigh/max，**不支持 none（400）**；**官方页未记录默认档 → unspecified** | developers.openai.com/api/docs/models/gpt-6-astra、/guides/reasoning |
| OpenAI | `gpt-6.1-sol`：low/medium(default)/high/xhigh/max，none 与 minimal 不支持 | .../models/gpt-6.1-sol |
| OpenAI | `gpt-6-luna`：none/low/medium(default)/high/xhigh/max | .../models/gpt-6-luna |
| OpenAI | `gpt-6-sol`（上一代）：none/low/medium(default)/high/xhigh/max | .../models/gpt-6-sol |
| Anthropic | `claude-fable-5-1`：五档 low/medium/high/xhigh/max，默认 high；**拒绝 thinking:disabled** | platform.claude.com/docs/en/build-with-claude/effort、/thinking |
| Anthropic | `claude-opus-5-5`：五档，默认 medium；adaptive thinking 始终开启、disabled → 400 | 同上 |
| Anthropic | `claude-sonnet-5-5`：五档，默认 high；`thinking:disabled` → 400 | platform.claude.com/docs/en/models/sonnet-5-5/whats-new-sonnet-5-5 |
| xAI | `grok-4.7`：low/medium/high(default)/xhigh；**reasoning 不可关闭** | xAI Grok 4.7 文档（含 OCI/Promptfoo 转述一致） |
| Z.ai | `glm-5.3` / `glm-5.3-flash`：`thinking.type` 强制 enabled，`reasoning_effort` low/high/max，默认 **max** | docs.z.ai/guides/llm/glm-5.3、/guides/capabilities/thinking-mode |
| Moonshot | `kimi-k3`：始终思考、无 thinking 参数；顶层 `reasoning_effort` low/high/max，默认 **max** | platform.kimi.ai/docs/guide/use-thinking-models、/docs/api/models-overview |
| DeepSeek | `deepseek-v4.1-flash`（= `deepseek-flash`）：思考默认开启、默认 effort **high**；`reasoning_effort` none/low/high/max（none 关闭思考）→ 只呈现 off/low/high/max | api-docs.deepseek.com/guides/thinking_mode、/api/create-chat-completion |
| StepFun | `step-5-preview`：low / medium / high；medium 仅为 **Default recommendation**，不能据此推定请求省略参数时的 provider 默认档；未显选不发参数 | https://platform.stepfun.ai/docs/en/guides/developer/reasoning |
| Xiaomi | `mimo-v2.6-pro` / `-flash`：Chat Completions 原生 `thinking.type=enabled/disabled` 两态；官方明确列出 flash / pro / pro-ultraspeed **default enabled**。不支持自定义强度，UI 按 toggle 呈现；provider-default 不发送显式参数 | https://mimo.mi.com/docs/en-US/api/chat/openai-api |

## 4. wire 级验证

### 4.1 历史真实上游（本地捕获代理 → 真实 Provider，Authorization 全程脱敏）
以下是历史记录，不是本轮重测结论。其中 MiMo 的 reasoning_effort 抓包暴露了旧协议错误，不能作为当前原生协议正确性的证据；当前 Chat Completions 必须使用 thinking.type，见官方来源与 pi-reasoning-wire 回归。
原始记录：`.tmp-final-reasoning-rework/wire-capture.jsonl`；驱动脚本 `wire-check.mts`。

| 模型 @ Profile | 档位 | wire `reasoning_effort` | 上游 | Pi run |
| --- | --- | --- | --- | --- |
| step-5-preview @ step | low / medium / high | `low` / `medium` / `high` | 200 | completed（真实 reasoning 47 / 213 / 52 字符） |
| glm-5.3 @ cat-free | low / max | `low` / `max` | 未响应 / 200 | timeout（模型慢，非 wire 问题） |
| mimo-v2.6-flash @ cat-free | off / low | `none` / `low` | 200 / 200 | completed（`none` 时无 reasoning 返回） |
| deepseek-v4.1-flash @ cat-free | off / high | `none` / `high` | 502 / 503 | 上游服务端错误（非 wire 问题，未计通过） |

### 4.2 历史本地 stub 上游（无凭据模型）
下表保留历史观测，MiMo effort 断言已被原生 thinking.type 回归替代，不代表当前正确协议。

2026-10-03 新增 `tests/ai-client-reasoning-outbound.test.ts`：真实 callAi + 假 fetch 捕获最终 JSON，覆盖两协议、stream/nonstream、tool 消息、显式档位、默认参数缺席、不支持拒绝及 profile 隔离。没有接触真实凭据或真实 provider。
脚本：`.tmp-final-reasoning-rework/unspecified-wire-check.mts`（本地 stub 记录请求体并返回合法 SSE）。

| 模型 | 档位 | 期望 | 结果 |
| --- | --- | --- | --- |
| gpt-6-astra | **未提供（unspecified）** | **不得出现 reasoning_effort / reasoning** | ✅ 两者均缺席，run=completed |
| gpt-6-astra | 显式 high | `reasoning_effort="high"` | ✅ |
| step-5-preview | 显式 medium | `reasoning_effort="medium"` | ✅（与 4.1 真实上游互为对照） |
| mimo-v2.6-flash | off | `reasoning_effort="none"` | ✅ |
| mimo-v2.6-flash | low（开启） | `reasoning_effort="low"` | ✅ |

## 5. Step 5 语义（本轮修正）

- **Step 5 = Step 5 Preview**：官方与实时 `/models` 都不存在独立的 `step-5` API id；
  唯一合法 id 是 `step-5-preview`（显示名「Step 5 Preview」）。注册表**不保留**任何 `step-5` 条目/别名，
  该字样不会解析出任何虚构档位（fail-closed）。
- 档位 **low / medium / high**（实时 Provider 声明 + 官方文档一致）；官方 medium 文案是 **Default recommendation**（默认推荐），不是参数省略时的默认值声明。注册表 defaultLevel=null，未显选使用 provider 默认且不写推理参数。
- `step-3.7-flash` 在本产品明确退役：外部目录即使返回该 id 也不准入；旧会话/旧默认保留历史配置但不可发送，必须改选其他模型。此为产品准入决定，不是声称厂商已下线。
- 真实 wire 验证：三档全部 200 且完成（见 §4.1）。

## 6. 剩余不确定性与假设（明确标注）

| 项 | 状态 |
| --- | --- |
| `step-5`（无后缀 id） | 官方/实时均无此 id。不做条目、不猜档位（fail-closed 到 off）。 |
| MiMo-V2.6 默认开关态 | 已证实：官方 OpenAI Chat Completion API 文档 thinking.type 明确列出 flash / pro / pro-ultraspeed default enabled（2026-10-03 核实），不再作为假设；不据此扩展未登记型号的产品能力。 |
| `deepseek-v4.1-flash @ cat-free` | 上游 502/503，wire 映射正确但未取得上游成功响应。 |
| `glm-5.3 @ cat-free` | 低档未取得响应、max 上游 200 但 Pi run 超时（模型慢）。 |
| 无凭据模型（gpt-6 系 / claude 5.x / grok-4.7 / kimi-k3） | 未做真实上游调用；wire 由注册表映射 + 单元测试 + 本地 stub（astra）覆盖。 |
