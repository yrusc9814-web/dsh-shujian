import type { SkRuntimeEffect } from '@shopify/react-native-skia';

import type { ReaderPaperKey } from '../theme';

type Rgb = readonly [number, number, number];

interface CurlPaperParameters {
  readonly back: Rgb;
  readonly ridge: Rgb;
  readonly showThrough: number;
  readonly highlight: number;
  readonly innerShadow: number;
  readonly castShadow: number;
}

export const CURL_PAPER_PARAMETERS = {
  white: { back: [0.98, 0.975, 0.961], ridge: [1, 1, 1], showThrough: 0.11, highlight: 0.4, innerShadow: 0.31, castShadow: 0.24 },
  warm: { back: [0.944, 0.912, 0.841], ridge: [1, 0.978, 0.903], showThrough: 0.09, highlight: 0.36, innerShadow: 0.29, castShadow: 0.21 },
  night: { back: [0.065, 0.125, 0.101], ridge: [0.144, 0.237, 0.183], showThrough: 0.035, highlight: 0.28, innerShadow: 0.36, castShadow: 0.31 },
} as const satisfies Record<ReaderPaperKey, CurlPaperParameters>;

export const CURL_MAX_AXIS_ANGLE = Math.PI / 7;
export const CURL_MIN_RADIUS = 1;
const CURL_AXIS_EPSILON = 1e-4;
const CURL_TAPER = 0.08;

interface CurlGeometryInput {
  readonly width: number;
  readonly height: number;
  readonly direction: 1 | -1;
  readonly progress: number;
  readonly originX: number;
  readonly originY: number;
  readonly touchX: number;
  readonly touchY: number;
}

/** 折轴法线朝页内，正反翻沿同一张纸的圆柱轨迹反向运行。坐标均为 dp。 */
export function resolveCurlGeometry(input: CurlGeometryInput) {
  'worklet';
  const width = Number.isFinite(input.width) ? Math.max(input.width, 1) : 1;
  const height = Number.isFinite(input.height) ? Math.max(input.height, 1) : 1;
  const progress = Number.isFinite(input.progress) ? Math.max(0, Math.min(input.progress, 1)) : 0;
  const fold = input.direction === -1 ? 1 - progress : progress;
  const dx = input.touchX - input.originX;
  // 抬起下角时让下缘先进入折区，拉动上角时则由上缘先进入。
  const dy = input.originY - input.touchY;
  const travel = Number.isFinite(dx) ? Math.abs(dx) : 0;
  const lift = Number.isFinite(dy) ? dy : 0;
  const angle = Math.max(-CURL_MAX_AXIS_ANGLE, Math.min(CURL_MAX_AXIS_ANGLE,
    Math.atan2(lift, Math.max(travel, width * 0.18, CURL_AXIS_EPSILON))));
  const normalX = Math.cos(angle);
  const normalY = Math.sin(angle);
  const anchorY = Number.isFinite(input.originY) ? Math.max(0, Math.min(height, input.originY)) : height / 2;
  const lowest = Math.min(0, normalY * height);
  const highest = normalX * width + Math.max(0, normalY * height);
  const radius = Math.max(CURL_MIN_RADIUS, Math.min(width, height) *
    (0.065 + CURL_TAPER * Math.sin(Math.PI * fold)) * (1 - 0.18 * Math.min(1, travel / width)));
  // 起点以触点的页高为基准，从角上掀起，随后扫出另一侧并为软影留出余量。
  const start = normalX * width + normalY * anchorY + radius * 0.25;
  const end = lowest - radius * 1.65;
  const axis = start + (end - start) * fold +
    Math.max(0, highest - start) * Math.pow(1 - fold, 8);
  return { fold, normalX, normalY, axis, radius };
}

export function resolveCurlPaperParameters(mode: ReaderPaperKey): CurlPaperParameters {
  return CURL_PAPER_PARAMETERS[mode];
}

/** 图像子着色器的采样位置和圆柱几何使用同一套逻辑坐标。 */
export const CURL_PAGE_SKSL = `
uniform shader page;
uniform float2 viewport;
uniform float2 axisNormal;
uniform float axis;
uniform float radius;
uniform float fold;
uniform float3 paperBack;
uniform float3 ridgeColor;
uniform float4 lighting;

half4 main(float2 xy) {
  if (fold <= 0.0) { return page.eval(xy); }
  if (fold >= 1.0) { return half4(0.0); }

  float2 normal = axisNormal / max(length(axisNormal), 1e-4);
  float r = max(radius, 1.0);
  float distance = dot(xy, normal) - axis;
  float theta = asin(clamp(distance / r, 0.0, 1.0));
  float pi = 3.14159265;
  float2 nearPoint = xy + normal * (r * theta - distance);
  float2 farPoint = xy + normal * (r * (pi - theta) - distance);
  bool farOnPaper = all(greaterThanEqual(farPoint, float2(0.0))) && all(lessThanEqual(farPoint, viewport));
  bool nearOnPaper = all(greaterThanEqual(nearPoint, float2(0.0))) && all(lessThanEqual(nearPoint, viewport));

  if (distance <= 0.0) {
    return page.eval(xy);
  }
  if (distance < r && (farOnPaper || nearOnPaper)) {
    half ridge = half(smoothstep(0.66, 0.99, distance / r) * lighting.y);
    half shade = half((1.0 - smoothstep(0.07, 0.86, distance / r)) * lighting.z);
    if (farOnPaper) {
      // 远侧纸面在折脊之后朝外，沿着折轴法线反向采样纸背透出的字迹。
      half3 ink = page.eval(farPoint).rgb;
      half3 back = mix(half3(paperBack), ink, half(lighting.x));
      return half4(mix(back * (1.0 - shade), half3(ridgeColor), ridge), 1.0);
    }
    half3 front = page.eval(nearPoint).rgb;
    return half4(mix(front * (1.0 - shade * 0.55), half3(ridgeColor), ridge), 1.0);
  }

  float shadow = 1.0 - smoothstep(0.0, r * 1.6, distance);
  half alpha = half(shadow * shadow * lighting.w * smoothstep(0.0, 0.12, fold));
  return half4(half3(0.015, 0.022, 0.018) * alpha, alpha);
}
`;

let cachedEffect: SkRuntimeEffect | null | undefined;

export function compileCurlRuntimeEffect(): SkRuntimeEffect | null {
  if (cachedEffect === undefined) {
    try {
      const { Skia } = require('@shopify/react-native-skia') as typeof import('@shopify/react-native-skia');
      cachedEffect = Skia.RuntimeEffect.Make(CURL_PAGE_SKSL) ?? null;
    } catch {
      cachedEffect = null;
    }
  }
  return cachedEffect;
}
