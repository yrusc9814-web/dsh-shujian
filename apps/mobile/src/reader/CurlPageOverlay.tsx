import { Canvas, Fill, ImageShader, Shader, Skia, type SkImage, type SkRuntimeEffect } from '@shopify/react-native-skia';
import { useMemo } from 'react';
import { StyleSheet } from 'react-native';
import { useDerivedValue, type SharedValue } from 'react-native-reanimated';

import type { ReaderPaperKey } from '../theme';
import { resolveCurlGeometry, resolveCurlPaperParameters } from './curl-shader';

interface CurlPageOverlayProps {
  readonly effect: SkRuntimeEffect;
  readonly image: SkImage;
  readonly width: number;
  readonly height: number;
  readonly paperMode: ReaderPaperKey;
  readonly direction: 1 | -1;
  readonly progress: Pick<SharedValue<number>, 'value'>;
  readonly originX: SharedValue<number>;
  readonly originY: SharedValue<number>;
  readonly touchX: SharedValue<number>;
  readonly touchY: SharedValue<number>;
}

export function CurlPageOverlay({
  effect, image, width, height, paperMode, direction, progress, originX, originY, touchX, touchY,
}: CurlPageOverlayProps) {
  const rect = useMemo(() => Skia.XYWHRect(0, 0, width, height), [height, width]);
  const paper = resolveCurlPaperParameters(paperMode);
  const derivedUniforms = useDerivedValue(() => {
    const geometry = resolveCurlGeometry({
      width, height, direction, progress: progress.value,
      originX: originX.value, originY: originY.value, touchX: touchX.value, touchY: touchY.value,
    });
    return {
      viewport: [width, height],
      axisNormal: [geometry.normalX, geometry.normalY],
      axis: geometry.axis,
      radius: geometry.radius,
      fold: geometry.fold,
      paperBack: [...paper.back],
      ridgeColor: [...paper.ridge],
      lighting: [paper.showThrough, paper.highlight, paper.innerShadow, paper.castShadow],
    };
  });

  return (
    <Canvas pointerEvents="none" style={[StyleSheet.absoluteFill, { width, height }]} colorSpace="srgb">
      <Fill>
        <Shader source={effect} uniforms={derivedUniforms}>
          <ImageShader image={image} fit="fill" rect={rect} tx="clamp" ty="clamp" />
        </Shader>
      </Fill>
    </Canvas>
  );
}
