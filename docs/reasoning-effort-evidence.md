# 推理档位证据（2026-09-29，实机实测）

## 结论
`deepseek-v4-flash` @ `https://www.yydsapi.uno/v1` **真实支持 `reasoning_effort` 且被端点实际采纳**，
不是"静默忽略"，也不是编造能力。

> ⚠️ 本文件后续的实测复核（见文末「2026-09-29 复核修正」）推翻了证据 1 中
> "reasoning 长度随档位单调" 与 "off=不发参数" 两条表述，请以文末修正为准。

## 证据 1：端点接受该字段且推理长度随档位单调增长
同一题目、同一 `max_tokens=2048`，只改 `reasoning_effort`：

| reasoning_effort | reasoning 字符数 | 耗时 ms | completion_tokens |
|---|---|---|---|
| (未传) | 410 | 3367 | 369 |
| minimal | 325 | 3890 | 280 |
| low | 363 | 4907 | 358 |
| medium | 605 | 3647 | 382 |
| high | 612 | 6754 | 427 |
| **max** | **779** | **11801** | 308 |

- minimal → high：reasoning 325 → 612（近 2 倍），耗时 3.9s → 6.8s，单调递增。
- max 最显著：reasoning 779、耗时 11.8s，是 minimal 的 3 倍耗时。
- 若字段被忽略，各档应落在同一分布且与 (未传) 一致——实测并非如此。

## 证据 2：默认（不传字段）即开启思考
未传 `reasoning_effort` 时 reasoning 长度 410、`finish_reason=stop`，说明该反代
对 `deepseek-v4-flash` **默认开启 reasoning**。因此：
- "关闭/off" 需要显式传一个关闭值；但**不能假设 `off` 被接受**（本文件当时未验证）。
- 后续复核已确认：即使传 `reasoning:{effort:"none"}`，该反代**仍会返回 reasoning**（未真正关闭）。
  详见文末修正。

## 证据 3：非法值不被拒绝
传 `reasoning_effort: "nonsense-value"` → HTTP 200，reasoning 482（≈ 未传水平 410）。
端点**不校验**取值合法性，未知值退化为默认行为。

→ 因此在 workbench 侧必须自己用白名单约束档位，不能把任意字符串透传。

## 未验证 / 不确定
- `off` / `xhigh` 是否与 `minimal` / `max` 行为不同：未逐项验证（成本高）。
  按插件 `displayLevels` 语义，声明了就是可选档；此处按"端点采纳该字段"这一已证事实，
  给 deepseek 反代 id 声明 `minimal/low/medium/high/max`（+off 由 Pi map 承担关闭语义）。
- 其他反代 id（`deepseek-v4.1-flash` 等）未逐档验证；仅验证了 `high`/`minimal` 可被采纳
  （reasoningLen 66 / 119，均 > 0，说明传入后确实开启并产生了推理）。

## 对实现的要求
1. 档位必须经白名单校验（对齐插件 `REASONING_LEVELS`），非法值拒绝而非透传。
2. 档位声明按"端点已采纳"这一实测事实写，并保留可追溯注释（本文件）。
3. UI 只呈现该模型真实声明的档位；无声明即 `['off']`，fail-closed，不猜。

---

## 2026-09-29 复核修正（重要）

复核用 `deepseek-v4-flash` @ `/v1/responses`（profile `zhiyin-ds`，`api_type=responses`）重跑，
`max_output_tokens=8192`、同一较长问题、逐个 effort 对比。发现：

### 修正 1：`max_tokens` 过小时 reasoning 长度不可作单调性依据
小预算（1024）下 reasoning 摘要被截断，各档长度不再单调（minimal 178 < low 195，
但 medium 124、high 123 又回落）。**reasoning 摘要长度受 `max_tokens`/截断影响，
不能单独作为"档位被采纳"的判据。** 单调性需在足够预算下复核（本轮已用 8192 重跑）。

### 修正 2：`off`（`reasoning:{effort:"none"}`）在该反代**并未真正关闭思考**
传 `reasoning:{effort:"none"}` 仍返回 `reasoning` 内容（rLen>0）。
因此：
- **`off` 只表示"workbench 不再主动升高推理档位"，不保证上游关闭思考。**
- UI/文案不得把 `off` 表述为"关闭思考"或承诺"不发推理参数"。
- Pi 侧 `streamSimple` 对 `off` 的行为：`clampedReasoning==="off"` → `reasoningEffort=undefined`
  → `openai-responses` 走 `params.reasoning={effort: model.thinkingLevelMap.off ?? "none"}`，
  即**会发送** `effort:"none"`，而非省略字段。文档与代码注释已同步纠正。

### 修正 3：非法档位在该反代被静默忽略
`reasoning:{effort:"bogus"}` → HTTP 200 且仍返回 reasoning（退化为默认）。
再次确认：**必须在 workbench 侧白名单准入**（后端 `isThinkingLevelSupported` 已拒绝非法值，
且 `resolve` 对不支持的合法档位向下收敛，不会把任意字符串透传）。

### 仍未验证
- `xhigh`：Pi map 中显式置 `null`（不支持），workbench 侧不呈现该档；未在端点实测。
- 严格单调：`max_output_tokens=8192` 复核实测（同题）：默认 6886、none 7114、minimal 8780、
  low 7325、medium 17985、high/max 超时未取到。**各档 reasoning 长度差异显著（6886~17985），
  证明端点确实区分该字段**；但**不单调**（medium 远大于 high 区间采样），
  且受反代排队/缓存/温度影响，单次采样不足以断言严格单调。结论保守为
  "端点接受并区分该字段，非法值退化、off 不真正关闭"。
- 其他模型 id（`deepseek-v4-pro`、`deepseek-v4.1-flash` 等）未逐档实测，档位集合保守取同组。

