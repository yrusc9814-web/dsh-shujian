/**
 * Metro 资源模块声明。
 *
 * Metro 会把 `.ttf` 当作静态资源（assetExts 已含 ttf），运行时模块值是一个
 * 数值型 asset id，可直接交给 `expo-font` 的 `useFonts`。这里补上模块声明，
 * 让 ESM `import` 字体文件可以通过 `tsc` 检查，同时保持运行时零额外依赖。
 */
declare module '*.ttf' {
  const asset: number;
  export default asset;
}
