# 收尾第 4 段追加验收摘要

验收时间：2026-08-03 22:09（本地时间）

本轮使用临时 SQLite、临时导入目录、临时凭据文件、隔离 Chromium profile、静态服务进程、独立后端进程和本地 fake Provider；未使用真实 Provider、真实 API Key 或正式 SQLite 写入。

已实际通过：

- 隔离浏览器关闭/重启及静态前端服务重启后 localStorage 保留。
- 后端重启后 API 配置保留，状态只返回 `hasKey` 和尾部 `ONLY`。
- TXT 导入完成，跨后端重启读取书籍、章节和 2 条 evidence。
- KnowledgePoint 绑定已有 evidence。
- 5 题练习分布为 comprehension 2、scenario 2、application 1。
- 客观答题 200，主观评分 200/8 分，错题 200，灵感 200，月报 200。
- malformed EPUB 失败码 `EPUB_INVALID`，空 TXT 失败码 `IMPORT_TEXT_TOO_SHORT`，均未创建书籍。
- 非法 Origin 返回 403；8 路并发 learning config 写入均返回 201。
- EPUB 解析专项测试 3/3 通过，覆盖有效 EPUB、损坏 ZIP、加密 EPUB。
- 正式工作区唯一伪造 Key 全范围扫描 0 命中；正式 SQLite SHA-256 与基线一致；无 WAL/SHM。

尚未独立执行：真实 Provider 超时/取消、不可写权限矩阵、导入中途强制进程中断恢复、正常 EPUB HTTP 上传。前三项受当前禁止联网或 Windows 权限/时点控制约束影响；正常 EPUB 已有本地解析专项通过。上述项目不得写成通过。
