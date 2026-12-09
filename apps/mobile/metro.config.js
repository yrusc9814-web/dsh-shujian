// npm workspaces 会把依赖 hoist 到仓库根的 node_modules，
// 需要让 Metro 在仓库根解析模块，否则 apps/mobile 内的包找不到根上的传递依赖。
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(__dirname, '../..');

const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];

config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

/*
 * 刻意不开启 disableHierarchicalLookup。
 * expo-router 57 依赖的 @expo/ui 被 npm 安装在
 * node_modules/expo-router/node_modules/@expo/ui（未 hoist 到根），
 * 关闭层级查找后 Metro 会报 "Unable to resolve @expo/ui/jetpack-compose"。
 * 仓库里没有任何嵌套的 react / react-native 副本（已核对 package-lock），
 * 因此保留层级查找不会出现重复 React 实例；上面两条 nodeModulesPaths
 * 仍然保证 workspace 根依赖优先命中。
 */

module.exports = config;
