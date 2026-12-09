/**
 * M0-4 冷启动计时起点。
 *
 * 该模块必须被 app/_layout.tsx 在任何其它业务模块之前 import，
 * 从而在 JS runtime 完成加载、路由树开始求值的那一刻记录时间戳。
 * 首页在首次 onLayout 时用 Date.now() 与之相减，得到
 * 「JS 加载至首帧渲染耗时」；该值包含字体加载等待，属于真实冷启动口径。
 */
export const APP_BOOT_START_MS: number = Date.now();
