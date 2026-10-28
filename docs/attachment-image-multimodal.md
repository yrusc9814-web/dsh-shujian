# 图片附件多模态链路（真实发送）

本文说明图片从 `＋` 选择到**真正进入 Provider 请求**的完整链路，以及其中的门控与证据。

## 1. 能力来源

图片能力**唯一来源**是 Provider `/models` 的显式声明（见 `provider-capability-evidence.md`）。
**绝不按模型名猜测**（名字里有 vision 不等于支持）。

- 声明 `enable_vision_input: true` → 允许真实发送图片；
- 声明 `false` 或**未声明** → 上传仍可（供预览），但**发送前 422 拦截**，不产生半条消息。

当前记录的实测声明支持图片且未退役模型：`step-5-preview`、`step-gui`、`step-1o-turbo-vision`。

`step-3.7-flash` 为产品退役 id，目录预览/刷新/读取与运行选择均拒绝；不能因厂商返回视觉能力而重新准入。`step-5-preview` 保留，未新增独立 `step-5`。

## 2. 真实多模态结构（不是 base64 文本）

工作台使用的是 pi-ai / pi-agent-core 的**原生多模态接口**：

- 类型：`ImageContent = { type: 'image'; data: <base64>; mimeType: <string> }`
  （`data` **不含** `data:` 前缀）；
- 传递：`agent.prompt(text, images?)` —— pi-agent-core 的 `normalizePromptInput`
  把图片作为 part 与文本放进**同一条 user 消息**；
- 转换：pi-ai 在 `openai-completions` 上转成
  `{"type":"image_url","image_url":{"url":"data:<mime>;base64,<data>"}}`；
  在 `openai-responses` 上转成 `{"type":"input_image","image_url":...}`；
- **gate**：pi-ai 仅在 `model.input.includes("image")` 时才做上述转换。
  因此工作台只有在**有证据支持图片**时，才把 Pi model 的 `input` 设为 `['text','image']`。

明确**没有**做的事：不把图片 base64 拼进任何文本 prompt，不把文件名/路径当内容发送。

## 3. 链路各环节

| 环节 | 位置 | 行为 |
| --- | --- | --- |
| 选择 | 前端 `#aiAttachAdd` → `#aiAttachInput`（`multiple`） | 一个 `＋` 同时收图片与文件，无二级菜单 |
| 上传 | `POST /ai/conversations/:id/attachments` | 扩展名白名单 + **图片字节签名校验** |
| 预览/删除 | 前端 chip（图片有缩略图，含「×」） | 发送前可移除；失败态 chip 也带移除按钮 |
| 发送前门控 | `loadDraftAttachmentsForSend` | 图片且模型无声明 → 422 `ATTACHMENT_MODEL_UNSUPPORTED`，**不写任何消息** |
| 读图 | `loadImageAttachmentsForPrompt` | 从受控目录读字节 → base64 + mimeType |
| 组装 | `runWorkbenchPiAssistant({ images })` → `buildPromptImages` | 历史图片在前、本轮在后，作为 `ImageContent` part |
| 落到 wire | pi-ai adapter | `image_url` / `input_image`（真实多模态字段） |

## 4. 历史图片不丢

`prompt` 路径把文本历史折叠成一个字符串，图片无法表达在纯文本里。
因此**历史轮次的图片**会被单独取回并按 `messageId` 对位，排在 prompt 图片之前，
保证多轮对话里模型仍能看到上一轮的图。被预算裁掉的历史图片不重新加载（不扩大上下文）。

## 5. 真实的洞：坏的「图片」会污染整条会话

**现象**（实测发现）：上传只校验扩展名（客户端 MIME 可伪造），
于是一个**改名的文本文件或截断的假 PNG** 会被当作图片入库并 linked。
此后该会话**每一轮**发送都会把它作为多模态内容送给上游 → 上游拒绝 → 该会话后续发送全部失败。
即：**一次坏上传污染整条会话**。

**修复**：在上传时（字节已在内存，零额外 IO、零新依赖）按**真实文件签名**快速失败：

- PNG：8 字节签名 **且** 紧跟 `IHDR`（长度 13 + 类型 `IHDR`）—— 只校验签名不够，
  截断成「签名 + 什么都没有」的文件同样会被上游拒绝；
- JPEG：`FF D8 FF`；
- GIF：`GIF87a`/`GIF89a` 且长度 ≥ 13；
- WebP：`RIFF` + `WEBP` 且长度 ≥ 16。

失败返回 400 `ATTACHMENT_INVALID_IMAGE`，给出「扩展名与实际内容不符，或文件已损坏」的明确文案，**绝不入库**。

## 6. 端到端证据

- 自动化（`tests/ai-image-attachments-acceptance.mjs`，自清理）：
  找一个**声明支持图片**的模型 → 上传纯红 PNG → 发送「这张纯色图片是什么颜色？」→
  断言回答含颜色词。实测 `step/step-1o-turbo-vision` 回答 **"红色"**。
- wire 级：捕获代理确认请求体含
  `{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}`，上游 200。
- 全新会话发送同样图片 → 200 且回复「红色」；
  而含历史坏图的会话会持续 502 —— 这正是第 5 节缺陷的现场证据。

> 注：`docs/attachment-502-rootcause.md` 记录的 502 是**该反代（yydsapi）**的网关限制，
> 与本轮结论并不矛盾：它说明「图片上行的可用性取决于具体 Provider」，
> 因此能力必须来自各 Provider 自己的声明，而不能全局假设。
