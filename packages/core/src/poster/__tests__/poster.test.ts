/**
 * 海报书封（VAN-231）单元测试：色板与 WCAG 对比度、确定性哈希、六种几何
 * 构造、变体规则、XML 安全与输入校验。
 *
 * 平台约束：只从 `../index` barrel 导入，保证对外导出面完整；所有期望值
 * 都是硬编码字面量（防漂移），不读取系统时间、不用随机数。
 */
import { describe, expect, it } from 'vitest';

import {
  POSTER_HUES,
  POSTER_HUE_NAMES,
  POSTER_INK,
  POSTER_MOTIFS,
  POSTER_PALETTES,
  POSTER_TOP_BAND_HEIGHT,
  POSTER_VIEWBOX_HEIGHT,
  POSTER_VIEWBOX_WIDTH,
  POSTER_WHITE,
  PosterCoverInputError,
  assertPosterPalette,
  computeContrastRatio,
  computeRelativeLuminance,
  escapeXmlText,
  generatePosterCoverSpec,
  hashBookId,
  mixHexColor,
  parseHexColor,
  renderPosterCoverSvg,
  resolvePosterHue,
  resolvePosterMotif,
  resolvePosterPalette,
  srgbChannelToLinear,
  shadeForBand,
  type PosterCoverInput,
  type PosterCoverPrimitive,
  type PosterHue,
  type PosterMotif,
  type PosterVariant,
} from '../index';

/** 与 POSTER_HUES 相同键序的期望 hex 表（逐字来自 DESIGN.md，防漂移）。 */
const EXPECTED_HUE_HEX: Readonly<Record<PosterHue, string>> = {
  orange: '#F2681C',
  rust: '#C9500F',
  yellow: '#F6C32C',
  cobalt: '#2457E6',
  cream: '#F4EEDD',
  pink: '#F2A7B8',
  rose: '#E8527A',
  plum: '#4B2A63',
  leaf: '#1F7A4D',
  mint: '#BFE3D0',
  night: '#12231C',
};

/** 契约固定的 field → primary / secondary / ink 配色表。 */
const EXPECTED_PALETTE_TABLE: readonly (readonly [PosterHue, string, string, string])[] = [
  ['cobalt', '#F4EEDD', '#BFE3D0', POSTER_WHITE],
  ['night', '#F2681C', '#BFE3D0', POSTER_WHITE],
  ['yellow', '#1F7A4D', '#12231C', POSTER_INK],
  ['plum', '#F6C32C', '#BFE3D0', POSTER_WHITE],
  ['mint', '#4B2A63', '#1F7A4D', POSTER_INK],
  ['cream', '#2457E6', '#1F7A4D', POSTER_INK],
  ['rust', '#F4EEDD', '#12231C', POSTER_WHITE],
  ['pink', '#4B2A63', '#12231C', POSTER_INK],
  ['leaf', '#F4EEDD', '#F6C32C', POSTER_WHITE],
  ['rose', '#12231C', '#F4EEDD', POSTER_INK],
  ['orange', '#12231C', '#4B2A63', POSTER_INK],
];

/** 固定样本（全默认）期望：book:demo-001 → hash 1865573959 → plum + arch_window。 */
const DEMO_BOOK_ID = 'book:demo-001';
const DEMO_HASH = 1865573959;
const DEMO_HUE: PosterHue = 'plum';
const DEMO_MOTIF: PosterMotif = 'arch_window';
/** plum 的 field 与 12% 变暗顶带色（mixHexColor 验算值）。 */
const DEMO_FIELD = '#4B2A63';
const DEMO_BAND = '#422557';
const DEMO_INK = POSTER_WHITE;

/** 生成 large / narrow 两个变体的公共输入。 */
function posterInput(extra: Partial<PosterCoverInput> = {}): PosterCoverInput {
  return { bookId: DEMO_BOOK_ID, variant: 'large', ...extra };
}

/** 把 primitive 上所有数值字段取出来（供有限性 / 边界断言）。 */
function numericFieldsOf(primitive: PosterCoverPrimitive): number[] {
  switch (primitive.kind) {
    case 'rect':
      return [primitive.x, primitive.y, primitive.width, primitive.height, ...(primitive.rx === undefined ? [] : [primitive.rx])];
    case 'circle':
      return [primitive.cx, primitive.cy, primitive.r];
    case 'polygon':
      return primitive.points.flat();
    case 'path':
      return [];
  }
}

/** 从 SVG 的 path `d` 属性里提取所有数字（供有限性 / 边界断言）。 */
function numbersInPathD(d: string): number[] {
  return [...d.matchAll(/-?\d+(?:\.\d+)?/g)].map((match) => Number.parseFloat(match[0]));
}

/**
 * 是否含孤立代理码元（合法代理对不算）。
 *
 * 正则 `[\uD800-\uDFFF]` 会同时命中合法代理对的两半，因此必须按码元成对判定。
 */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      i += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('海报色板与 WCAG 对比度', () => {
  it('11 个 hue 键与 hex 逐字等于 DESIGN.md', () => {
    expect(Object.keys(POSTER_HUES).sort()).toEqual(Object.keys(EXPECTED_HUE_HEX).sort());
    for (const hue of POSTER_HUE_NAMES) {
      expect(POSTER_HUES[hue]).toBe(EXPECTED_HUE_HEX[hue]);
    }
    expect(POSTER_HUE_NAMES).toHaveLength(11);
  });

  it('POSTER_INK 与 DESIGN.md 的 ink 逐字一致', () => {
    expect(POSTER_INK).toBe('#17171A');
    expect(POSTER_WHITE).toBe('#FFFFFF');
  });

  it('POSTER_PALETTES 覆盖全部 11 个 hue 且配色与契约表逐字一致', () => {
    expect(POSTER_PALETTES).toHaveLength(11);
    expect(new Set(POSTER_PALETTES.map((palette) => palette.hue))).toEqual(new Set(POSTER_HUE_NAMES));
    expect(new Set(POSTER_PALETTES.map((palette) => palette.field))).toEqual(new Set(Object.values(POSTER_HUES)));
    for (const [hue, field, primary, secondary, ink] of EXPECTED_PALETTE_TABLE.map(
      ([hue, primary, secondary, ink]) => [hue, POSTER_HUES[hue], primary, secondary, ink] as const,
    )) {
      const palette = resolvePosterPalette(hue);
      expect(palette.hue).toBe(hue);
      expect(palette.field).toBe(field);
      expect(palette.primary).toBe(primary);
      expect(palette.secondary).toBe(secondary);
      expect(palette.ink).toBe(ink);
    }
  });

  it('每组配色满足图形对比度 >= 3.0 与墨色对比度 >= 4.5', () => {
    for (const palette of POSTER_PALETTES) {
      expect(computeContrastRatio(palette.field, palette.primary)).toBeGreaterThanOrEqual(3);
      expect(computeContrastRatio(palette.field, palette.secondary)).toBeGreaterThanOrEqual(3);
      expect(computeContrastRatio(palette.field, palette.ink)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('墨色按纯函数推导与契约表一致（rust→white，rose→ink）', () => {
    expect(resolvePosterPalette('rust').ink).toBe(POSTER_WHITE);
    expect(resolvePosterPalette('rose').ink).toBe(POSTER_INK);
    for (const palette of POSTER_PALETTES) {
      const expected =
        computeContrastRatio(palette.field, POSTER_WHITE) >= computeContrastRatio(palette.field, POSTER_INK)
          ? POSTER_WHITE
          : POSTER_INK;
      expect(palette.ink).toBe(expected);
    }
  });

  it('相对亮度端点与 WCAG 已知对（cobalt on cream ≈ 5.06）', () => {
    expect(computeRelativeLuminance('#FFFFFF')).toBeCloseTo(1, 6);
    expect(computeRelativeLuminance('#000000')).toBeCloseTo(0, 6);
    expect(computeContrastRatio('#2457E6', '#F4EEDD')).toBeCloseTo(5.06, 2);
  });

  it('对比度恒等 / 对称且 >= 1', () => {
    expect(computeContrastRatio('#F2681C', '#F2681C')).toBe(1);
    expect(computeContrastRatio('#F2681C', '#12231C')).toBe(computeContrastRatio('#12231C', '#F2681C'));
    expect(computeContrastRatio('#F2681C', '#12231C')).toBeGreaterThanOrEqual(1);
  });

  it('parseHexColor 支持大小写并给出 0..255 通道', () => {
    expect(parseHexColor('#F2681C')).toEqual({ r: 242, g: 104, b: 28 });
    expect(parseHexColor('#f2681c')).toEqual({ r: 242, g: 104, b: 28 });
    expect(parseHexColor('#Ff681C')).toEqual({ r: 255, g: 104, b: 28 });
  });

  it('parseHexColor 对非法输入抛 PosterCoverInputError', () => {
    for (const bad of ['#FFF', 'red', '#GGGGGG', '#12345', '#1234567', 'F2681C', '', '#F2681C ']) {
      expect(() => parseHexColor(bad)).toThrow(PosterCoverInputError);
    }
  });

  it('srgbChannelToLinear 覆盖 0.03928 两侧分支与端点', () => {
    expect(srgbChannelToLinear(0)).toBe(0);
    expect(srgbChannelToLinear(1)).toBe(1);
    expect(srgbChannelToLinear(0.03928)).toBeCloseTo(0.03928 / 12.92, 12);
    expect(srgbChannelToLinear(0.03929)).toBeGreaterThan(0.03928 / 12.92);
    expect(srgbChannelToLinear(0.5)).toBeCloseTo(Math.pow(0.555 / 1.055, 2.4), 12);
  });

  it('srgbChannelToLinear 对越界输入抛 PosterCoverInputError', () => {
    expect(() => srgbChannelToLinear(-0.1)).toThrow(PosterCoverInputError);
    expect(() => srgbChannelToLinear(1.1)).toThrow(PosterCoverInputError);
    expect(() => srgbChannelToLinear(Number.NaN)).toThrow(PosterCoverInputError);
  });

  it('mixHexColor 在 0 / 0.5 / 1 端点正确且输出大写', () => {
    expect(mixHexColor('#F2681C', '#000000', 0)).toBe('#F2681C');
    expect(mixHexColor('#F2681C', '#000000', 1)).toBe('#000000');
    expect(mixHexColor('#F2681C', '#000000', 0.5)).toBe('#79340E');
    expect(mixHexColor('#F2681C', '#FFFFFF', 0.5)).toBe('#F9B48E');
  });

  it('mixHexColor 对越界 amount 抛 PosterCoverInputError', () => {
    expect(() => mixHexColor('#F2681C', '#000000', -0.1)).toThrow(PosterCoverInputError);
    expect(() => mixHexColor('#F2681C', '#000000', 1.1)).toThrow(PosterCoverInputError);
    expect(() => mixHexColor('#F2681C', '#000000', Number.POSITIVE_INFINITY)).toThrow(PosterCoverInputError);
  });

  it('shadeForBand 是 12% 变暗且亮度严格低于原色（全部 hue）', () => {
    for (const hue of POSTER_HUE_NAMES) {
      const field = POSTER_HUES[hue];
      const band = shadeForBand(field);
      expect(band).toBe(mixHexColor(field, '#000000', 0.12));
      expect(computeRelativeLuminance(band)).toBeLessThan(computeRelativeLuminance(field));
    }
    expect(shadeForBand('#4B2A63')).toBe('#422557');
  });

  it('resolvePosterPalette 对非法 hue 抛 PosterCoverInputError', () => {
    expect(() => resolvePosterPalette('gold' as PosterHue)).toThrow(PosterCoverInputError);
    expect(() => resolvePosterPalette(undefined as unknown as PosterHue)).toThrow(PosterCoverInputError);
  });

  it('assertPosterPalette 对比度守卫对坏数据抛错（真实覆盖 throw 分支）', () => {
    const base = POSTER_PALETTES[0] as (typeof POSTER_PALETTES)[number];
    // 图形对比度不足：primary 换成与 field 过近的 mint。
    expect(() =>
      assertPosterPalette({ ...base, primary: '#BFE3D0', secondary: '#12231C', ink: POSTER_WHITE }),
    ).toThrow(/纹样对比度不足/);
    // secondary 对比度不足：cream 对 cobalt 只有 2.95:1。
    expect(() =>
      assertPosterPalette({ ...base, primary: '#F4EEDD', secondary: '#2457E6', ink: POSTER_WHITE }),
    ).toThrow(/纹样对比度不足/);
    // 墨色对比度不足：cream 色板本身合格，仅把墨色换成 white（约 1.16:1）。
    const creamPalette = resolvePosterPalette('cream');
    expect(() => assertPosterPalette({ ...creamPalette, ink: POSTER_WHITE })).toThrow(/墨色对比度不足/);
  });

  it('assertPosterPalette 对合格数据原样返回', () => {
    const palette = resolvePosterPalette('night');
    expect(assertPosterPalette(palette)).toBe(palette);
  });
});

describe('确定性与 FNV-1a 哈希', () => {
  it('固定样本 book:demo-001 全默认 → 锁定 hue / motif / field / band', () => {
    const spec = generatePosterCoverSpec(posterInput());
    expect(spec.hue).toBe(DEMO_HUE);
    expect(spec.motif).toBe(DEMO_MOTIF);
    expect(spec.palette.field).toBe(DEMO_FIELD);
    expect(spec.background.field).toBe(DEMO_FIELD);
    expect(spec.background.band).toBe(DEMO_BAND);
    expect(spec.background.bandHeight).toBe(POSTER_TOP_BAND_HEIGHT);
    expect(spec.palette.ink).toBe(DEMO_INK);
    expect(hashBookId(DEMO_BOOK_ID)).toBe(DEMO_HASH);
    expect(resolvePosterHue(DEMO_BOOK_ID)).toBe(DEMO_HUE);
    expect(resolvePosterMotif(DEMO_BOOK_ID)).toBe(DEMO_MOTIF);
  });

  it('同一输入连续两次调用输出深度相等 / 字符串全等', () => {
    const input = posterInput({ hue: 'night', motif: 'compass_star', title: '夜航书简' });
    expect(generatePosterCoverSpec(input)).toEqual(generatePosterCoverSpec(input));
    expect(renderPosterCoverSvg(input)).toBe(renderPosterCoverSvg(input));
    const svg = renderPosterCoverSvg(input);
    expect(svg).toContain('fill="#F2681C"');
    expect(svg).toContain('viewBox="0 0 100 141"');
  });

  it('hashBookId 空串返回 FNV-1a offset basis 且输出为 32 位无符号整数', () => {
    expect(hashBookId('')).toBe(2166136261);
    expect(hashBookId('foobar')).toBe(3214735720);
    for (const value of [hashBookId('a'), hashBookId('b')]) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(0xffffffff);
    }
    expect(hashBookId('a')).not.toBe(hashBookId('b'));
  });

  it('200 个 book:<i> 样本覆盖全部 11 hue 与 6 motif', () => {
    const hues = new Set<PosterHue>();
    const motifs = new Set<PosterMotif>();
    for (let i = 0; i < 200; i += 1) {
      hues.add(resolvePosterHue(`book:${i}`));
      motifs.add(resolvePosterMotif(`book:${i}`));
    }
    expect(hues.size).toBe(11);
    expect(motifs.size).toBe(6);
  });

  it('显式 hue / motif 优先于哈希推导', () => {
    const spec = generatePosterCoverSpec(posterInput({ hue: 'night', motif: 'compass_star' }));
    expect(spec.hue).toBe('night');
    expect(spec.motif).toBe('compass_star');
  });

  it('POSTER_MOTIFS 固定顺序 6 项且去重后仍为 6', () => {
    expect(POSTER_MOTIFS).toHaveLength(6);
    expect(new Set(POSTER_MOTIFS).size).toBe(6);
    expect([...POSTER_MOTIFS]).toEqual([
      'overlapping_discs',
      'leaf_fan',
      'stacked_bars',
      'compass_star',
      'arch_window',
      'diagonal_ribbon',
    ]);
  });
});

describe('六种纹样构造真正不同', () => {
  const MOTIF_CHARACTERISTICS: readonly (readonly [PosterMotif, (shapes: readonly PosterCoverPrimitive[]) => boolean])[] = [
    ['overlapping_discs', (shapes) => shapes.filter((shape) => shape.kind === 'circle').length >= 3],
    ['leaf_fan', (shapes) => shapes.filter((shape) => shape.kind === 'path').length >= 5],
    ['stacked_bars', (shapes) => shapes.filter((shape) => shape.kind === 'rect' && shape.rx !== undefined).length >= 5],
    ['compass_star', (shapes) => shapes.some((shape) => shape.kind === 'polygon')],
    ['arch_window', (shapes) => shapes.some((shape) => shape.kind === 'path' && shape.d.includes('A'))],
    ['diagonal_ribbon', (shapes) => shapes.filter((shape) => shape.kind === 'polygon').length >= 3],
  ];

  function buildShapes(variant: PosterVariant): Map<PosterMotif, readonly PosterCoverPrimitive[]> {
    return new Map(
      POSTER_MOTIFS.map((motif) => [
        motif,
        generatePosterCoverSpec(posterInput({ hue: 'cream', motif, variant })).shapes,
      ]),
    );
  }

  it('6 个 motif 的 kind 序列 + 数量签名两两不同', () => {
    for (const variant of ['narrow', 'large'] as const) {
      const shapesByMotif = buildShapes(variant);
      const signatures = new Set(
        POSTER_MOTIFS.map((motif) =>
          (shapesByMotif.get(motif) as readonly PosterCoverPrimitive[])
            .map((shape) => shape.kind)
            .join(','),
        ),
      );
      expect(signatures.size).toBe(6);
    }
  });

  it('每个 motif 都恰好包含它应有的几何特征', () => {
    const shapesByMotif = buildShapes('large');
    for (const [motif, predicate] of MOTIF_CHARACTERISTICS) {
      const shapes = shapesByMotif.get(motif) as readonly PosterCoverPrimitive[];
      expect(shapes.length, motif).toBeGreaterThanOrEqual(3);
      expect(predicate(shapes), motif).toBe(true);
    }
    // discs：3 个圆且至少 1 个 opacity 变化；bars：5 根 rect；ribbon：3 条 polygon。
    const discs = shapesByMotif.get('overlapping_discs') as readonly PosterCoverPrimitive[];
    expect(discs.filter((shape) => shape.kind === 'circle')).toHaveLength(3);
    expect(discs.some((shape) => shape.opacity !== undefined && shape.opacity !== 1)).toBe(true);
    const bars = shapesByMotif.get('stacked_bars') as readonly PosterCoverPrimitive[];
    expect(bars.filter((shape) => shape.kind === 'rect' && shape.rx !== undefined)).toHaveLength(5);
    const ribbons = shapesByMotif.get('diagonal_ribbon') as readonly PosterCoverPrimitive[];
    expect(ribbons.filter((shape) => shape.kind === 'polygon')).toHaveLength(3);
  });

  it('narrow 变体让纹样纵向更饱满：全部 6 个 motif 包围盒高度 ≥ 1.15 倍', () => {
    const shapeBboxHeight = (shapes: readonly PosterCoverPrimitive[]): number => {
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      const add = (y: number): void => {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      };
      for (const shape of shapes) {
        if (shape.kind === 'circle') {
          add(shape.cy - shape.r);
          add(shape.cy + shape.r);
        } else if (shape.kind === 'rect') {
          // 顶带下沿细线（满宽）不属于纹样本体。
          if (shape.width >= 90) continue;
          add(shape.y);
          add(shape.y + shape.height);
        } else if (shape.kind === 'polygon') {
          for (const [, py] of shape.points) add(py);
        } else {
          // path：逐个命令数值成对解析（A 取端点与半圆拱顶）。
          const tokens = shape.d.match(/[MLAQZ]|-?\d*\.?\d+/g) ?? [];
          let cursorY = 0;
          let startY = 0;
          let i = 0;
          while (i < tokens.length) {
            const command = tokens[i];
            if (command === 'Z') {
              i += 1;
            } else if (command === 'M' || command === 'L') {
              cursorY = Number(tokens[i + 2]);
              startY = cursorY;
              add(cursorY);
              i += 3;
            } else if (command === 'Q') {
              add(Number(tokens[i + 2]));
              add(Number(tokens[i + 4]));
              cursorY = Number(tokens[i + 4]);
              i += 5;
            } else if (command === 'A') {
              const radius = Number(tokens[i + 1]);
              const endY = Number(tokens[i + 7]);
              add(Math.min(startY, endY) - radius);
              add(endY);
              cursorY = endY;
              startY = endY;
              i += 8;
            } else {
              i += 1;
            }
          }
        }
      }
      return maxY - minY;
    };

    for (const motif of POSTER_MOTIFS) {
      const largeHeight = shapeBboxHeight(
        generatePosterCoverSpec(posterInput({ motif, variant: 'large' })).shapes,
      );
      const narrowHeight = shapeBboxHeight(
        generatePosterCoverSpec(posterInput({ motif, variant: 'narrow' })).shapes,
      );
      expect(narrowHeight / largeHeight, motif).toBeGreaterThanOrEqual(1.15);
      // 窄架纹样也不得越过 viewBox 下沿。
      expect(narrowHeight, motif).toBeLessThanOrEqual(141);
    }
  });

  it('stacked_bars 宽度严格递减、颜色主次交替', () => {
    const shapes = generatePosterCoverSpec(posterInput({ hue: 'cream', motif: 'stacked_bars' })).shapes;
    const bars = shapes.filter(
      (shape) => shape.kind === 'rect' && shape.rx !== undefined,
    ) as Extract<PosterCoverPrimitive, { kind: 'rect' }>[];
    expect(bars).toHaveLength(5);
    for (let i = 1; i < bars.length; i += 1) {
      expect(bars[i]!.width).toBeLessThan(bars[i - 1]!.width);
    }
    const palette = resolvePosterPalette('cream');
    expect(bars[0]!.fill).toBe(palette.primary);
    expect(bars[1]!.fill).toBe(palette.secondary);
  });

  it('leaf_fan 的 path `d` 全部数字有限且在 viewBox 内', () => {
    const shapes = generatePosterCoverSpec(posterInput({ hue: 'cream', motif: 'leaf_fan' })).shapes;
    for (const shape of shapes) {
      if (shape.kind === 'path') {
        const numbers = numbersInPathD(shape.d);
        expect(numbers.length).toBeGreaterThan(0);
        for (const value of numbers) {
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(Math.max(POSTER_VIEWBOX_WIDTH, POSTER_VIEWBOX_HEIGHT));
        }
      }
    }
  });

  it('全部图元数值字段有限且落在纹样区 / viewBox 内', () => {
    for (const motif of POSTER_MOTIFS) {
      for (const variant of ['narrow', 'large'] as const) {
        const spec = generatePosterCoverSpec(posterInput({ hue: 'cream', motif, variant }));
        for (const shape of spec.shapes) {
          for (const value of numericFieldsOf(shape)) {
            expect(Number.isFinite(value), `${motif}/${variant}`).toBe(true);
            expect(value).toBeGreaterThanOrEqual(0);
            expect(value).toBeLessThanOrEqual(POSTER_VIEWBOX_HEIGHT);
          }
          if (shape.kind === 'polygon') {
            for (const [px, py] of shape.points) {
              expect(px).toBeGreaterThanOrEqual(0);
              expect(px).toBeLessThanOrEqual(POSTER_VIEWBOX_WIDTH);
              expect(py).toBeGreaterThanOrEqual(0);
              expect(py).toBeLessThanOrEqual(POSTER_VIEWBOX_HEIGHT);
            }
          }
        }
      }
    }
  });

  it('6×11×2 全组合渲染成功且 SVG 结构完整', () => {
    let count = 0;
    for (const motif of POSTER_MOTIFS) {
      for (const hue of POSTER_HUE_NAMES) {
        for (const variant of ['narrow', 'large'] as const) {
          const svg = renderPosterCoverSvg({ bookId: DEMO_BOOK_ID, variant, hue, motif });
          expect(svg.startsWith('<svg')).toBe(true);
          expect(svg.endsWith('</svg>')).toBe(true);
          expect(svg).toContain('viewBox="0 0 100 141"');
          count += 1;
        }
      }
    }
    expect(count).toBe(132);
  });

  it('SVG 不含渐变 / filter / image / emoji', () => {
    for (const motif of POSTER_MOTIFS) {
      const svg = renderPosterCoverSvg({ bookId: DEMO_BOOK_ID, variant: 'large', hue: 'night', motif, title: '夜航书简' });
      expect(svg).not.toContain('linearGradient');
      expect(svg).not.toContain('radialGradient');
      expect(svg).not.toContain('<filter');
      expect(svg).not.toContain('<image');
      expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(svg)).toBe(false);
    }
  });
});

describe('变体规则与 XML 安全', () => {
  it('narrow 变体绝对零 <text>（恶意 title 也被忽略）', () => {
    for (const title of [undefined, '', '   ', '<script>alert(1)</script>', '正常书名']) {
      const spec = generatePosterCoverSpec(posterInput({ variant: 'narrow', title }));
      expect(spec.text).toBeNull();
      const svg = renderPosterCoverSvg(posterInput({ variant: 'narrow', title }));
      expect(svg.includes('<text')).toBe(false);
    }
  });

  it('narrow 纹样纵向占比大于 large（下界 132 vs 116）', () => {
    const narrowShapes = generatePosterCoverSpec(posterInput({ variant: 'narrow', motif: 'stacked_bars' })).shapes;
    const largeShapes = generatePosterCoverSpec(posterInput({ variant: 'large', motif: 'stacked_bars' })).shapes;
    const barYRange = (shapes: readonly PosterCoverPrimitive[]): [number, number] => {
      const bars = shapes.filter(
        (shape) => shape.kind === 'rect' && shape.rx !== undefined,
      ) as Extract<PosterCoverPrimitive, { kind: 'rect' }>[];
      return [Math.min(...bars.map((bar) => bar.y)), Math.max(...bars.map((bar) => bar.y + bar.height))];
    };
    const [narrowTop, narrowBottom] = barYRange(narrowShapes);
    const [largeTop, largeBottom] = barYRange(largeShapes);
    expect(narrowTop).toBeLessThanOrEqual(largeTop);
    expect(narrowBottom).toBeGreaterThan(largeBottom);
    expect(narrowBottom - narrowTop).toBeGreaterThan(largeBottom - largeTop);
  });

  it('large + 非空 title 输出 1 个 <text>：400 字重 / 居中 / x=50', () => {
    const spec = generatePosterCoverSpec(posterInput({ title: '夜航书简' }));
    expect(spec.text).not.toBeNull();
    expect(spec.text?.fontWeight).toBe(400);
    expect(spec.text?.textAnchor).toBe('middle');
    expect(spec.text?.x).toBe(50);
    expect(spec.text?.y).toBe(130);
    expect(spec.text?.fontSize).toBe(9.5);
    const svg = renderPosterCoverSvg(posterInput({ title: '夜航书简' }));
    expect(svg.match(/<text/g)).toHaveLength(1);
    expect(svg).toContain('font-weight="400"');
    expect(svg).not.toContain('font-weight="bold"');
    expect(svg).toContain('text-anchor="middle"');
    expect(svg).toContain('x="50"');
    expect(svg).toContain(`fill="${DEMO_INK}"`);
  });

  it('XML 转义：& < > " \' 全部安全', () => {
    expect(escapeXmlText('A & B <C> "D" \'E\'')).toBe('A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;');
    const svg = renderPosterCoverSvg(posterInput({ title: 'A & B <C> "D" \'E\'' }));
    expect(svg).toContain('A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;');
    expect(svg).not.toContain('A & B');
    const textStart = svg.indexOf('<text');
    const textEnd = svg.indexOf('</text>');
    expect(textStart).toBeGreaterThanOrEqual(0);
    expect(textEnd).toBeGreaterThan(textStart);
    expect(svg.slice(textStart, textEnd).indexOf('<', 1)).toBe(-1);
  });

  it('超长 title 截断到 18 字符 + …（截断发生在转义之前）', () => {    const longTitle = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸';
    expect(longTitle.length).toBe(20);
    const spec = generatePosterCoverSpec(posterInput({ title: longTitle }));
    expect(spec.text?.content).toBe('一二三四五六七八九十甲乙丙丁戊己庚辛…');
    expect([...(spec.text?.content ?? '')]).toHaveLength(19);
    expect(spec.text?.content.endsWith('…')).toBe(true);
  });

  it('18 字符 title 不追加省略号', () => {
    const title = '一二三四五六七八九十甲乙丙丁戊己庚辛';
    expect(title.length).toBe(18);
    const spec = generatePosterCoverSpec(posterInput({ title }));
    expect(spec.text?.content).toBe(title);
  });

  it('按 Unicode 码点截断：第 18 位为双码元汉字时绝不切裂代理对', () => {
    // `𠮷`（U+20BB7）占 2 个 UTF-16 码元，是第 18 个「字符」。
    const title = '一二三四五六七八九十甲乙丙丁戊己庚\u{20BB7}末';
    expect([...title]).toHaveLength(19);
    expect(title.length).toBe(20); // UTF-16 码元数比码点数多 1。
    const spec = generatePosterCoverSpec(posterInput({ title }));
    const content = spec.text?.content ?? '';
    expect(content).toBe('一二三四五六七八九十甲乙丙丁戊己庚\u{20BB7}…');
    // 无孤立代理码元（合法代理对必须保留），且码点完整。
    expect(hasLoneSurrogate(content)).toBe(false);
    expect([...content]).toHaveLength(19);
    expect([...content][17]).toBe('\u{20BB7}');
    // 渲染出的 SVG 同样不含孤立代理。
    const svg = renderPosterCoverSvg(posterInput({ title }));
    expect(hasLoneSurrogate(svg)).toBe(false);
  });

  it('恰好 18 个码点但含双码元汉字：不截断、不追加省略号', () => {
    const title = '一二三四五六七八九十甲乙丙丁戊己\u{20BB7}庚';
    expect([...title]).toHaveLength(18);
    expect(title.length).toBe(19);
    const spec = generatePosterCoverSpec(posterInput({ title }));
    expect(spec.text?.content).toBe(title);
    expect(hasLoneSurrogate(spec.text?.content ?? '')).toBe(false);
  });

  it('空白 title 的 large 不输出 <text>', () => {
    const spec = generatePosterCoverSpec(posterInput({ title: '   ' }));
    expect(spec.text).toBeNull();
    const svg = renderPosterCoverSvg(posterInput({ title: '   ' }));
    expect(svg.includes('<text')).toBe(false);
  });

  it('title 首尾空白被 trim', () => {
    const spec = generatePosterCoverSpec(posterInput({ title: '  夜航书简  ' }));
    expect(spec.text?.content).toBe('夜航书简');
  });

  it('SVG 含 xmlns / 顶带 / 内框 opacity=0.32，且无裸 &', () => {
    const svg = renderPosterCoverSvg(posterInput({ hue: 'cobalt', title: '书' }));
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('preserveAspectRatio="xMidYMid meet"');
    expect(svg).toContain(`height="${POSTER_TOP_BAND_HEIGHT}"`);
    expect(svg).toContain(shadeForBand(POSTER_HUES.cobalt));
    expect(svg).toContain('opacity="0.32"');
    expect(svg).toContain('fill="none" stroke="#FFFFFF" stroke-width="0.6"');
    expect(svg.indexOf('&', svg.indexOf('<text'))).toBe(-1);
  });
});

describe('输入校验快速失败', () => {
  it('空 / 空白 / 全空白 bookId 抛 PosterCoverInputError', () => {
    for (const bookId of ['', '   ', '\t\n ']) {
      expect(() => generatePosterCoverSpec({ bookId, variant: 'large' })).toThrow(PosterCoverInputError);
      expect(() => renderPosterCoverSvg({ bookId, variant: 'narrow' })).toThrow(PosterCoverInputError);
    }
  });

  it('运行时坏 variant 抛 PosterCoverInputError', () => {
    const badVariant = 'huge' as unknown as PosterVariant;
    expect(() => generatePosterCoverSpec({ bookId: DEMO_BOOK_ID, variant: badVariant })).toThrow(
      PosterCoverInputError,
    );
    expect(() => renderPosterCoverSvg({ bookId: DEMO_BOOK_ID, variant: undefined as unknown as PosterVariant })).toThrow(
      PosterCoverInputError,
    );
  });

  it('运行时坏 hue 抛 PosterCoverInputError', () => {
    expect(() => generatePosterCoverSpec({ bookId: DEMO_BOOK_ID, variant: 'large', hue: 'gold' as PosterHue })).toThrow(
      PosterCoverInputError,
    );
    expect(() =>
      renderPosterCoverSvg({ bookId: DEMO_BOOK_ID, variant: 'large', hue: 42 as unknown as PosterHue }),
    ).toThrow(PosterCoverInputError);
  });

  it('运行时坏 motif 抛 PosterCoverInputError', () => {
    expect(() =>
      generatePosterCoverSpec({ bookId: DEMO_BOOK_ID, variant: 'large', motif: 'zigzag' as PosterMotif }),
    ).toThrow(PosterCoverInputError);
    expect(() =>
      renderPosterCoverSvg({ bookId: DEMO_BOOK_ID, variant: 'large', motif: 7 as unknown as PosterMotif }),
    ).toThrow(PosterCoverInputError);
  });

  it('PosterCoverInputError 的 name 与原型链正确', () => {
    const error = new PosterCoverInputError('测试');
    expect(error.name).toBe('PosterCoverInputError');
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('测试');
  });
});
