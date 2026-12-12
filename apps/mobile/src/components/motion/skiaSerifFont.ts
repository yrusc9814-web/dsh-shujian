/**
 * Skia 衬线字体模块级单例缓存（思源宋体子集 GlintSerifSC-Regular.ttf）。
 *
 * 目的：多个 Skia 动效组件（滚轮计数器、徽章等）各自独立加载同一份
 * 约 3.25MB 的 `.ttf` 资源会重复走 `Skia.Data.fromURI` 读盘与解码，
 * 并伴随双挂载场景下成倍的 Skia 节点与内存占用。本模块把
 * `SkTypeface` 缓存为模块级单例（`cachedTypeface`），所有组件共用
 * 同一个 typeface，各自只需按自己的字号调用 `Skia.Font` 派生轻量
 * `SkFont`（在 `useCachedSkiaSerifFont` 内部完成）。
 *
 * 资源解析方式：字体模块以 `import GlintSerifSC from '...ttf'` 引入
 * Metro 资源句柄，经 `Image.resolveAssetSource(module).uri` 取出平台
 * 资源 uri（Skia 内部 `Platform.resolveAsset` 亦采用同一约定），再交给
 * `Skia.Data.fromURI(uri)` 异步读取。
 *
 * 失败安全：加载失败绝不 throw——`preloadSkiaSerifTypeface` 永远
 * resolve（成功 resolve `SkTypeface`，失败 resolve `null`），且 failed
 * 状态不反复重试读盘；`useCachedSkiaSerifFont` 在 typeface 为 null 时
 * 返回 null，组件据此回退到纯 RN 文本渲染（零 Canvas）。
 */
import { useEffect, useMemo, useState } from 'react';
import { Image } from 'react-native';
import { Skia } from '@shopify/react-native-skia';
import type { SkFont, SkTypeface } from '@shopify/react-native-skia';

import GlintSerifSC from '../../../assets/fonts/GlintSerifSC-Regular.ttf';

/** 模块级单例：已就绪的 typeface，null 表示尚未就绪。 */
let cachedTypeface: SkTypeface | null = null;
/** 进行中的加载 Promise，保证并发调用复用同一次读盘。 */
let inflightPromise: Promise<SkTypeface | null> | null = null;
/** 加载状态机：failed 后不再重试读盘。 */
let loadState: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';

/**
 * 预加载衬线 typeface：幂等、绝不 throw。
 *
 * - 已缓存：直接 resolve 同一个 typeface；
 * - 失败过（failed）：直接 resolve null，不反复重试读盘；
 * - 有在途加载：复用同一 Promise；
 * - 首次调用：发起 `Skia.Data.fromURI` → `MakeFreeTypeFaceFromData`，
 *   成功写缓存并置 ready，失败 catch 后置 failed 并 resolve null，
 *   finally 清空 inflightPromise。
 */
export function preloadSkiaSerifTypeface(): Promise<SkTypeface | null> {
  if (cachedTypeface !== null) {
    return Promise.resolve(cachedTypeface);
  }
  if (loadState === 'failed') {
    return Promise.resolve(null);
  }
  if (inflightPromise !== null) {
    return inflightPromise;
  }
  loadState = 'loading';
  inflightPromise = (async () => {
    try {
      const source = Image.resolveAssetSource(GlintSerifSC);
      const data = await Skia.Data.fromURI(source.uri);
      const typeface = Skia.Typeface.MakeFreeTypeFaceFromData(data);
      if (typeface === null) {
        loadState = 'failed';
        return null;
      }
      cachedTypeface = typeface;
      loadState = 'ready';
      return typeface;
    } catch {
      loadState = 'failed';
      return null;
    } finally {
      inflightPromise = null;
    }
  })();
  return inflightPromise;
}

/**
 * 取缓存衬线字体的 React Hook：返回按字号派生的 `SkFont`。
 *
 * typeface 尚未就绪时返回 null（组件回退 RN 文本），并在挂载后异步
 * 触发一次预加载，就绪且组件仍挂载时更新状态触发重渲染。
 */
export function useCachedSkiaSerifFont(fontSize: number): SkFont | null {
  const [typeface, setTypeface] = useState<SkTypeface | null>(() => cachedTypeface);

  useEffect(() => {
    if (cachedTypeface !== null || loadState === 'failed') {
      return;
    }
    let cancelled = false;
    void preloadSkiaSerifTypeface().then((tf) => {
      if (!cancelled && tf !== null) {
        setTypeface(tf);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return useMemo(
    () => (typeface === null ? null : Skia.Font(typeface, fontSize)),
    [typeface, fontSize],
  );
}
