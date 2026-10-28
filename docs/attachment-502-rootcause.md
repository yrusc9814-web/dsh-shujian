# 502 根因定位（2026-09-29 实测，完整证据链）

## 结论：Provider 侧能力/网关限制，**不是**我们的实现问题。

## 证据链

### 1. 502 来自 Cloudflare 网关，不是模型返回的业务错误
```
status: 502
content-type: text/html; charset=UTF-8
server: cloudflare  |  cf-ray: a42af98cbde2e3a0-NRT
<html><title>yydsapi.uno | 502: Bad gateway</title>...
```
- 上游（`yydsapi.uno`，Cloudflare 前置）**没能把请求送到任何后端**，直接返回 CF 的 502 错误页。
- 若是我方 payload 格式错误，通常应得到上游的 **4xx JSON 错误体**（如 `invalid_request_error`），
  而不是 CF 网关层 502 HTML。

### 2. 同一模型：纯文本 200，带图必 502 —— 唯一变量是 image_url
| 变体 | 请求形状 | 耗时 | 结果 |
|---|---|---|---|
| B | 纯文本 string | 4.9s | **200**，正常返回（含 reasoning_content） |
| A | `[{type:'text'},{type:'image_url',data uri}]` | 65.1s | **502** |
| C | 同样的多模态，文本换成 `"hi"` | 67.0s | **502** |
| D | **只**有 image_url，无文本 | 64.4s | **502** |
| E | 多模态改用**公网 http 图片 URL**（非 data URI） | 59.7s | **502** |
| F | 换 `deepseek-v4-flash-vision-exp` 模型 | 0.9s | **502** |

关键推论：
- **D（只有图、无文本）与 E（http URL，非 data URI）也 502** → 排除"data URI 超长/格式不对"
  与"文本 parts 组装错"这两类实现原因。
- 502 与 `max_tokens`、文本内容无关（C 用 `"hi"` 同样 502）。
- **带图请求耗时 ~60s 才 502**，纯文本 ~5s 返回 → 网关在上游多模态路径上**长时间挂起后超时**，
  典型的"该路由没有被分配支持图片的后端"的表现。

### 3. 官方目录也不为这些反代 id 声明图片能力
- `GET https://www.yydsapi.uno/v1/models` 只返回 `{id,type,display_name,created_at}`，**无能力字段**。
- pi-ai 内置目录中，本机在用的 id（`deepseek-v4-flash` 等）**精确匹配不到**；
  匹配得到的 `deepseek-ai/DeepSeek-V4-Flash` 等也**未声明 image 输入**。
- `deepseek-v4-flash-vision-exp` 虽有 vision 字样，但连纯文本都在 429 限流，且带图 502，
  **无任何可用证据**支撑"支持图片"。

## 判定
- **Provider 能力限制**（该反代不提供支持图片输入的多模态后端）。按用户指令，转入方案 1 收口。
- 我方实现没有可修之处：相同的 payload 形状是 OpenAI 兼容多模态标准写法，
  换 URL 形式、换模型、去文本均被 502 拒绝。

## 收口方案（方案 1）
1. `＋` 统一选择图片与文件；图片显示缩略图、可移除。
2. **文本类文件**（txt/md/json/csv/log…）抽取文本后真实进入消息体 —— 所有文本模型可用，真实发送。
3. **图片**：按模型真实能力门控。当前无模型声明图片支持 → 发送时**明确提示并拦截**，绝不伪报成功。
4. Pi `input` 保持 `['text']`；不伪造 vision 能力。若将来接入真正支持图片的 provider，
   只需把该 provider 的模型加入图片能力白名单即可放开。
