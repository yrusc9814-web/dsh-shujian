import { describe, expect, it } from 'vitest';
import initializeCanvasKit from 'canvaskit-wasm';

import {
  CURL_MAX_AXIS_ANGLE,
  CURL_MIN_RADIUS,
  CURL_PAGE_SKSL,
  compileCurlRuntimeEffect,
  resolveCurlGeometry,
  resolveCurlPaperParameters,
} from '../curl-shader';

const touch = {
  width: 360, height: 800, direction: 1 as const, progress: 0.35,
  originX: 350, originY: 710, touchX: 220, touchY: 650,
};

function uniformValues(geometry: ReturnType<typeof resolveCurlGeometry>) {
  const paper = resolveCurlPaperParameters('night');
  return [
    touch.width, touch.height, geometry.normalX, geometry.normalY,
    geometry.axis, geometry.radius, geometry.fold, ...paper.back, ...paper.ridge,
    paper.showThrough, paper.highlight, paper.innerShadow, paper.castShadow,
  ];
}

describe('软纸角几何和纸色', () => {
  it('前翻扫出整页，反翻沿相同轨迹展开', () => {
    const start = resolveCurlGeometry({ ...touch, progress: 0 });
    const end = resolveCurlGeometry({ ...touch, progress: 1 });
    expect(start.fold).toBe(0);
    expect(end.fold).toBe(1);
    expect(start.axis).toBeGreaterThan(end.axis);
    expect(resolveCurlGeometry({ ...touch, direction: -1, progress: 0 })).toEqual(end);
    expect(resolveCurlGeometry({ ...touch, direction: -1, progress: 1 })).toEqual(start);
  });

  it('抬角与降角改变折轴方向，极端触点仍在角度限幅内', () => {
    const up = resolveCurlGeometry({ ...touch, touchY: -10000 });
    const down = resolveCurlGeometry({ ...touch, touchY: 10000 });
    expect(up.normalY).toBeCloseTo(Math.sin(CURL_MAX_AXIS_ANGLE));
    expect(down.normalY).toBeCloseTo(-Math.sin(CURL_MAX_AXIS_ANGLE));
    expect(Math.hypot(down.normalX, down.normalY)).toBeCloseTo(1);
    expect(resolveCurlGeometry({ ...touch, touchX: touch.originX }).radius)
      .toBeGreaterThan(resolveCurlGeometry(touch).radius);
  });

  it('重合、越界进度与无效尺寸产生有限值，半径始终至少 1dp', () => {
    const result = resolveCurlGeometry({ ...touch, width: 0, height: Number.NaN, progress: -1,
      touchX: touch.originX, touchY: touch.originY });
    expect(result.fold).toBe(0);
    expect(result.radius).toBe(CURL_MIN_RADIUS);
    expect(Object.values(result).every(Number.isFinite)).toBe(true);
    expect(resolveCurlGeometry({ ...touch, progress: 3 }).fold).toBe(1);
  });

  it('每档有独立色料和光照，夜读折脊仍保留墨绿色', () => {
    const white = resolveCurlPaperParameters('white');
    const warm = resolveCurlPaperParameters('warm');
    const night = resolveCurlPaperParameters('night');
    expect(new Set([white.showThrough, warm.showThrough, night.showThrough]).size).toBe(3);
    expect(new Set([white.highlight, warm.highlight, night.highlight]).size).toBe(3);
    expect(new Set([white.castShadow, warm.castShadow, night.castShadow]).size).toBe(3);
    expect(night.ridge[1]).toBeGreaterThan(night.ridge[0]);
    expect(Math.max(...night.ridge)).toBeLessThan(0.3);
  });
});

describe('SkSL 编译和输出', () => {
  it('没有原生 Skia 时安全返回 null', () => {
    expect(compileCurlRuntimeEffect()).toBeNull();
    expect(compileCurlRuntimeEffect()).toBeNull();
  });

  it('CanvasKit 可编译并渲染原页、透明终态与卷曲中间帧', async () => {
    // 复用 Skia 2.6.2 的 CanvasKit 依赖，在 Node 跑同一份运行时着色器。
    const kit = await initializeCanvasKit();
    const effect = kit.RuntimeEffect.Make(CURL_PAGE_SKSL);
    const source = kit.RuntimeEffect.Make('half4 main(float2 p) { return half4(0.75, 0.25, 0.125, 1.0); }');
    const surface = kit.MakeSurface(1, 1);
    if (effect === null || source === null || surface === null) throw new Error('CanvasKit 无法创建测试着色器或画布');
    const child = source.makeShader([]);
    const paint = new kit.Paint();
    function renderAlpha(progress: number, direction: 1 | -1, x: number): number | undefined {
      if (effect === null || surface === null) return undefined;
      const uniforms = uniformValues(resolveCurlGeometry({ ...touch, originY: 400, touchY: 400, progress, direction }));
      const shader = effect.makeShaderWithChildren(uniforms, [child]);
      const canvas = surface.getCanvas();
      canvas.clear([0, 0, 0, 0]);
      paint.setShader(shader);
      canvas.save();
      canvas.translate(-x, -400);
      canvas.drawPaint(paint);
      canvas.restore();
      const image = surface.makeImageSnapshot();
      const pixel = image.readPixels(0, 0, {
        width: 1, height: 1, colorType: kit.ColorType.RGBA_8888,
        alphaType: kit.AlphaType.Unpremul, colorSpace: kit.ColorSpace.SRGB,
      });
      image.delete();
      shader.delete();
      return pixel?.[3];
    }

    try {
      expect(renderAlpha(0, 1, 180)).toBe(255);
      expect(renderAlpha(1, 1, 180)).toBe(0);
      expect(renderAlpha(0, -1, 180)).toBe(0);
      expect(renderAlpha(1, -1, 180)).toBe(255);
      expect(renderAlpha(0.5, 1, 20)).toBe(255);
      expect(renderAlpha(0.5, 1, 350)).toBeLessThan(255);
    } finally {
      paint.delete();
      child.delete();
      surface.delete();
      source.delete();
      effect.delete();
    }
  }, 15_000);
});
