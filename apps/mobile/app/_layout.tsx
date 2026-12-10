/**
 * Glint V1 根布局（M0-4 探针阶段）。
 *
 * 责任：
 * 1. 在任何业务模块之前记录冷启动起点（./src/probe/boot）；
 * 2. 包好 GestureHandlerRootView → SafeAreaProvider → BottomSheetModalProvider；
 * 3. 用 expo-font 加载构建期裁剪的思源宋体 Regular 子集
 *    （assets/fonts/GlintSerifSC-Regular.ttf，约 3 MB），并保证 SplashScreen
 *    必定收起（字体失败 / 超时都走兜底，绝不卡死在启动页）；
 * 4. 台呢底色 #0E3B2C 铺满全屏，状态栏图标用浅色。
 */
import 'react-native-gesture-handler';
// 冷启动时间戳必须最先求值，因此紧随 polyfill 之后（ESM 按 import 顺序求值）。
import '../src/probe/boot';

// 字体以 Metro 资源方式引入：只把这一个 ~3 MB 子集 TTF 打进包。
// 严禁改回 @expo-google-fonts/noto-serif-sc（14.8 MB 全量字库）。
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import { useFonts } from 'expo-font';
import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import GlintSerifSC from '../assets/fonts/GlintSerifSC-Regular.ttf';
import { SERIF_FONT_FAMILY } from '../src/probe/reader-font';

/** 字体加载兜底：即使字体模块异常，也会在此时长后强制收起启动页。 */
const SPLASH_FAILSAFE_MS = 4000;

// 必须在模块顶层调用（组件内调用可能晚于原生启动页自动隐藏）。
void SplashScreen.preventAutoHideAsync().catch(() => {
  // 原生模块不可用（如 Web 预览）时忽略：下面的兜底仍会尝试隐藏。
});

export default function RootLayout(): React.JSX.Element {
  const [fontsLoaded, fontError] = useFonts({
    [SERIF_FONT_FAMILY]: GlintSerifSC,
  });
  const [failsafeElapsed, setFailsafeElapsed] = useState(false);
  const hiddenRef = useRef(false);

  useEffect(() => {
    const timer = setTimeout(() => {
      setFailsafeElapsed(true);
    }, SPLASH_FAILSAFE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);

  const hideSplashOnce = useCallback(() => {
    if (hiddenRef.current) {
      return;
    }
    hiddenRef.current = true;
    void SplashScreen.hideAsync().catch(() => {
      // 隐藏失败不阻断渲染；原生侧会在下一帧自行处理。
    });
  }, []);

  // 字体就绪、字体报错、或兜底超时，三者任一发生即收起启动页。
  const shouldHide = fontsLoaded || fontError !== null || failsafeElapsed;
  useEffect(() => {
    if (shouldHide) {
      hideSplashOnce();
    }
  }, [shouldHide, hideSplashOnce]);

  // 极端情况下（JS 主线程被长任务占满）再挂一道 6s 的强制收起。
  useEffect(() => {
    const hardTimer = setTimeout(hideSplashOnce, 6000);
    return () => {
      clearTimeout(hardTimer);
    };
  }, [hideSplashOnce]);

  if (!shouldHide) {
    // 启动页仍在屏幕上；返回同底色空容器，避免闪出未上字体的标题。
    return <View style={styles.root} />;
  }

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <BottomSheetModalProvider>
          <StatusBar style="light" />
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: styles.root,
              animation: 'fade',
            }}
          >
            <Stack.Screen name="index" />
            <Stack.Screen name="reader-probe" />
            <Stack.Screen name="safe-area-probe" />
            <Stack.Screen name="sheet-probe" />
          </Stack>
        </BottomSheetModalProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#0E3B2C',
  },
});
