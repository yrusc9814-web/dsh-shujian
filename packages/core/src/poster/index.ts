/**
 * Baize Folio 海报书封对外的唯一真源边界（VAN-231）。
 *
 * 本 barrel 只做 re-export（palette 的色板 / WCAG 对比度纯函数 +
 * generator 的确定性 spec / SVG 渲染），不含任何可执行逻辑，也不引入
 * 任何 Node / 浏览器专有 API。平台红线与确定性保证见两个实现文件的头注释。
 */
export * from './palette';
export * from './generator';
