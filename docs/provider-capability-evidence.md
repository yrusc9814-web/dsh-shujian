# Provider 声明能力证据（图片输入 / 推理档位）

本文记录**能力从哪来、凭什么**。所有结论都是 2026-09-30 对**真实 Profile** 的实测，
不是按模型名猜测。

## 1. 能力来源：Provider 自己的 `/models`

关键事实：**Step 官方 API 在 `/models` 响应里直接返回能力字段**。

`GET https://api.stepfun.com/v1/models`（Bearer 鉴权）实测返回（节选）：

| model id | enable_vision_input | enable_reason | reasoning_effort_support_list | max_input_tokens |
| --- | --- | --- | --- | --- |
| **step-5-preview** | **true** | true | ["low","medium","high"] | 1024000 |
| step-3.5-flash | false | true | ["low","medium","high"] | 262144 |
| step-3.5-flash-2603 | false | true | ["low","medium","high"] | 262144 |
| step-gui | true | true | （无该字段） | 262144 |
| step-1o-turbo-vision | true | false | （无该字段） | 32000 |
| step-router-v1 | false | true | （无该字段） | 262144 |

另外两个在用 Profile **不返回**能力字段（只有 id），因此其模型能力保持「未知」→ fail-closed：

- `GET https://aicat.api.sumnece.com/v1/models`（cat-free）：`{id, object, created, owned_by, type, display_name}`
- `GET https://www.yydsapi.uno/v1/models`（zhiyin-ds）：`{id, type, display_name, created_at}`

> 设计选择：**只解析 `/models` 已经返回的字段**，不额外发探测请求。
> 这样不增加上游负载、不引入新的失败面，也不需要猜测。

## 2. 落库与投影

- `refreshProfileModels` 用 `detailedModelCatalogFetcher`（与 `defaultModelCatalogFetcher`
  同一请求、同一超时、同一报错文案，只多做一次**纯本地解析**）拿到 `Map<modelId, declaration>`，
  在既有事务内写入 `ai_provider_models` 的三个可空列：
  `supports_image_input` / `reasoning_efforts`（JSON 字符串）/ `supports_reasoning` / `max_input_tokens`。
- **声明缺失一律写 null**，绝不沿用上一次的旧值 —— 避免 Provider 撤回能力后库里残留过期的「支持」。
- 刷新成功后把这些行全量投影进 `provider-declaration-cache`（同步缓存），
  供同步路径（Runtime 投影 / 图片门控 / Pi model 构造）读取。
- 启动时 `buildApp` 也会预热一次；预热失败只导致「未知 → fail-closed」，不影响启动。

## 3. 档位解析优先级（修正后）

```
1. Workbench 显式 capability（model-capabilities.ts）
2. Provider 声明（reasoning_effort_support_list / enable_reason）
3. pi-ai 内置目录 thinkingLevelMap
4. 知识库（移植自参考插件；只为目录未描述的模型补档）
5. 全部未命中 → ['off']（fail-closed）
```

**为什么知识库排在目录之后**：参考插件 `src/index.ts` 与 `docs/effort-mapping.md` 明确规定
「内置目录的数据被信任，插件绝不覆盖」。因此当目录对某 id 有明确定义时，知识库不得抢先改写。
（上一轮把知识库排在目录之前，会让手写条目覆盖目录真值 —— 已纠正。）

## 4. 严格模式：未声明的档位显式钉死

`providerReasoningLevelsMap` 把 Provider 声明的列表转成 thinkingLevelMap 时，
**未声明的档位写 `null`**，而不是留 `undefined`。
否则「未显式置 null 即视为支持」的规则会补出 `off`/`minimal` 等 Provider 根本没声明的档位
（等于替 Provider 发明能力）。

例：Step 声明 `["low","medium","high"]` →
`{off:null, minimal:null, low:"low", medium:"medium", high:"high", xhigh:null, max:null}`
→ 滑杆恰好三档。

## 5. 实测请求一致性（滑杆 → Runtime → wire）

用本地捕获代理把 Pi 的请求原样转发到**真实上游**，记录发给上游的 JSON：

| 请求档位 | wire `reasoning_effort` | 上游 |
| --- | --- | --- |
| step-5-preview · low | `low` | 200 |
| step-5-preview · medium | `medium` | 200 |
| step-5-preview · high | `high` | 200 |
| deepseek-v4-flash · off | （省略，无该字段） | 200 |
| deepseek-v4-flash · high | `high` | 200 |

三处完全一致。

## 6. 本轮修正的两个真实缺陷（均由实测暴露）

1. **UI 与实际请求不一致**：`selection.thinkingLevel` 曾返回 **DB 存储原值**，
   而发送路径会把它规范化到模型支持集合内。于是模型切到只支持 `low/medium/high` 后，
   若 DB 仍留着历史 `off`，界面显示「最低」而实际请求发 `low`。
   现由 `runtimeSelectionOf` 用**与发送路径同一个** resolve 函数投影，三处同源。
2. **虚假「支持推理」**：Provider 声明了档位，但 Pi model 的 `reasoning` 标志仍为 false，
   thinking 参数根本不会接线（档位等于白声明）。现以 Provider 声明作为依据置 true。

## 7. 产品准入与官方默认证据（2026-10-03）

- `step-3.7-flash` 明确产品退役：preview/refresh/list catalog 过滤，目录选择/手动 probe/运行冻结拒绝。旧默认与旧会话不自动替换、不删除历史，安全返回不可用并要求改选。未知模型仍走原有 probe 合同；`step-5-preview` 保留。
- [Step 官方 reasoning guide](https://platform.stepfun.ai/docs/en/guides/developer/reasoning) 将 medium 写为 **Default recommendation**，这仅是推荐值，不证明 provider 省略参数时默认 medium。Step5 supported=low/medium/high，未显选不发送推理参数。
- [MiMo 官方 OpenAI API](https://mimo.mi.com/docs/en-US/api/chat/openai-api) 的 thinking.type 明确声明 mimo-v2.6-flash/pro/pro-ultraspeed **default enabled**；不再将 V2.6 默认开启写成假设。原生 Chat 参数为 thinking.type，不是 reasoning_effort。

## 8. 未知与边界（诚实标注）

- cat-free / zhiyin-ds 两个 Profile 的模型：Provider **不返回**能力字段 →
  档位与图片能力均为未知，按 fail-closed 处理（DeepSeek 系因此只显示目录/知识库给出的档位）。
- `enable_reason=true` 但没有 `reasoning_effort_support_list` 的模型（如 step-gui）：
  视为「支持推理，但未声明可选档位」→ 不发明档位。
- 目录中的 `deepseek-v4-flash` 与 `deepseek-v4-pro-0813` 有精确条目，
  其档位即目录声明值（`off/low/high/max` 与 `off/high/max`）。
