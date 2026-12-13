import type { ExpoConfig } from 'expo/config';

const config: ExpoConfig = {
  name: 'Glint',
  slug: 'glint',
  version: '0.1.0',
  scheme: 'glint',
  orientation: 'portrait',
  userInterfaceStyle: 'light',
  icon: './assets/icon.png',
  /* newArchEnabled 在 Expo SDK 57 中已默认启用，ExpoConfig 类型不再接受该字段（TS2353），故移除。 */
  ios: {
    supportsTablet: false,
  },
  android: {
    package: 'com.glint.reading',
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon-foreground.png',
      backgroundColor: '#F7F4EC',
    },
    /*
    edgeToEdgeEnabled 不存在于 Expo SDK 57 的 Android.ExpoConfig 类型（TS2353），
    故按类型检查结果移除该字段；Edge-to-Edge 在 SDK 57 上为默认行为。
    */
    predictiveBackGestureEnabled: false,
  },
  plugins: [
    'expo-router',
    [
      'expo-splash-screen',
      {
        image: './assets/splash-icon.png',
        backgroundColor: '#F7F4EC',
        imageWidth: 200,
      },
    ],
    /*
    expo-font 无 props 时是 no-op。移动端的思源宋体走运行时 useFonts 加载
    （构建期裁剪的 assets/fonts/GlintSerifSC-Regular.ttf 作为 Metro asset 打进 APK，
    约 3 MB；原 14.8 MB 全量字库包已从依赖中移除），
    因此这里只需要让插件参与 prebuild 顺序，不嵌入额外原生字体。
    */
    'expo-font',
    /*
    expo-document-picker 的 config plugin 只声明 iOS 文档类型（iCloud / Files 可见性），
    Android 侧为空操作；预先挂上可保证将来云端双 ABI 构建时文件选择器行为一致。
    */
    'expo-document-picker',
  ],
  experiments: {
    typedRoutes: true,
  },
};

export default config;
