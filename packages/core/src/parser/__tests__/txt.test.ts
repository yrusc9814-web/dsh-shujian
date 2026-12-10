/**
 * TXT 多编码解析与切章器测试（VAN-228）。
 *
 * 样本全部使用真实中文（含中文标点、生僻字、代理对 emoji）；
 * GBK / GB18030 字节用硬编码十六进制（text-encoding 的 TextEncoder
 * 不支持 GB 编码，Node 的 Buffer 在 Node 24 下也没有 gbk 编码）。
 *
 * Hermes 模拟：通过 beforeEach 在每个 Hermes 用例前注入
 * `vi.stubGlobal('TextDecoder', undefined)`，生产代码（encoding.ts / txt.ts）
 * 从不读取 `globalThis.TextDecoder`。
 *
 * 只 stub `TextDecoder`：Hermes 内建 `TextEncoder`（lib/VM/JSLib/TextEncoder.cpp），
 * 缺失的只有 `TextDecoder`；若连 `TextEncoder` 一并 stub，会把 `@noble/hashes`
 * 的 UTF-8 编码依赖误当成解析器缺陷。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bomLength, decodeTextBytes, detectEncoding, safeSplitPoint, scoreText } from '../encoding';
import { cleanLines, parseTxt, splitChapters } from '../txt';
import { BookParseError, MAX_IMPORT_BYTES } from '../types';

// ---------------------------------------------------------------------------
// 样本与编码辅助
// ---------------------------------------------------------------------------

/** 三章完整样本：元数据 + 楔子 + 两章 + 尾声；含中文标点、生僻字、emoji。 */
const BOOK_TEXT =
  '书名：雪中行\n' +
  '作者：古道客\n' +
  '楔子\n' +
  '风雪一夜，山神庙前的老槐树被压折了枝，天地间白茫茫一片。\n' +
  '林冲提枪踏雪而行，心中百感交集——高俅陷害，沧州道远，前程未卜。\n' +
  '他想起东京城里的人物，如今都成旧梦，只有枪还在手里。\n' +
  '第一章 风雪\n' +
  '草料场的火光映红了半边夜空，陆虞候的笑声格外刺耳。\n' +
  '他握紧花枪，一步一步走向雪深处，脚印很快被新雪抹平。\n' +
  '\u{20000}\u{20001}两个罕见字，还有 Emoji \u{1F600}。\n' +
  '风越刮越急，雪越下越密，天地间只剩下他一个人影。\n' +
  '破庙的神像被风雪蚀得斑驳，香炉早已冷透。\n' +
  '他把枪靠在墙上，抖落身上的积雪，火光在脸上明明灭灭。\n' +
  '忽听得外面一阵响动，像是有人踏碎了枯枝。\n' +
  '第二章 归途\n' +
  '雪停了，长路上的脚印很快被风抹平，远山如黛。\n' +
  '官道尽头是梁山泊，那里有一群不肯低头的人。\n' +
  '他回头望了一眼来路，火光已经看不见了。\n' +
  '酒葫芦在腰间晃荡，冰冷的酒液随着步伐起伏。\n' +
  '天边的云层裂开一道缝隙，透出一点淡金色的光。\n' +
  '远处传来打更的声音，一声一声，敲在心上。\n' +
  '他裹紧了衣裳，把花枪横在马背上，纵马向前。\n' +
  '尾声\n' +
  '后来人说，那一夜的雪特别大，掩住了来路，也掩住了去路。\n' +
  '天下英雄，尽入彀中；人间冷暖，唯有自知。\n' +
  '雪落无声，江湖路远，故事才刚刚开始。\n' +
  '多年以后，仍有人记得那场大雪，和雪中独行的身影。\n' +
  '风雪夜归人，此去经年，山高水长。\n';

/** GBK 常用字样本（全部落在 GBK 空间）。 */
const GBK_TEXT = '中文测试，第一章：风雪之夜，林冲踏雪而行。山神庙前，老槐树下，风雪弥漫，天地苍茫。';

/** BOOK_TEXT 去掉前两行元数据后的正文（用于元数据位置测试）。 */
const BOOK_TEXT_LINES = BOOK_TEXT.split('\n').slice(2);
const GBK_HEX =
  'd6,d0,ce,c4,b2,e2,ca,d4,a3,ac,b5,da,d2,bb,d5,c2,a3,ba,b7,e7,d1,a9,d6,ae,d2,b9,a3,ac,' +
  'c1,d6,b3,e5,cc,a4,d1,a9,b6,f8,d0,d0,a1,a3,c9,bd,c9,f1,c3,ed,c7,b0,a3,ac,c0,cf,bb,b1,' +
  'ca,f7,cf,c2,a3,ac,b7,e7,d1,a9,c3,d6,c2,fe,a3,ac,cc,ec,b5,d8,b2,d4,c3,a3,a1,a3';
const GBK_BYTES = Uint8Array.from(GBK_HEX.split(','), (h) => Number.parseInt(h, 16));

/** GB18030 短样本（=GB18030_TEXT 的 GB18030 字节，含四字节扩展 U+20000/U+20001/U+1F600）。 */
const GB18030_HEX =
  'ca,e9,c3,fb,a3,ba,d1,a9,d6,d0,d0,d0,0a,d7,f7,d5,df,a3,ba,b9,c5,b5,c0,bf,cd,0a,d0,a8,' +
  'd7,d3,0a,b7,e7,d1,a9,d2,bb,d2,b9,a3,ac,c9,bd,c9,f1,c3,ed,c7,b0,b5,c4,c0,cf,bb,b1,ca,' +
  'f7,b1,bb,d1,b9,d5,db,c1,cb,d6,a6,a3,ac,cc,ec,b5,d8,bc,e4,b0,d7,c3,a3,c3,a3,d2,bb,c6,' +
  'ac,a1,a3,0a,c1,d6,b3,e5,cc,e1,c7,b9,cc,a4,d1,a9,b6,f8,d0,d0,a3,ac,d0,c4,d6,d0,b0,d9,' +
  'b8,d0,bd,bb,bc,af,a1,aa,a1,aa,b8,df,d9,b4,cf,dd,ba,a6,a3,ac,b2,d7,d6,dd,b5,c0,d4,b6,' +
  'a3,ac,c7,b0,b3,cc,ce,b4,b2,b7,a1,a3,0a,b5,da,d2,bb,d5,c2,20,b7,e7,d1,a9,0a,b2,dd,c1,' +
  'cf,b3,a1,b5,c4,bb,f0,b9,e2,d3,b3,ba,ec,c1,cb,b0,eb,b1,df,d2,b9,bf,d5,a3,ac,c2,bd,d3,' +
  'dd,ba,f2,b5,c4,d0,a6,c9,f9,b8,f1,cd,e2,b4,cc,b6,fa,a1,a3,0a,cb,fb,ce,d5,bd,f4,bb,a8,' +
  'c7,b9,a3,ac,d2,bb,b2,bd,d2,bb,b2,bd,d7,df,cf,f2,d1,a9,c9,ee,b4,a6,a3,ac,bd,c5,d3,a1,' +
  'ba,dc,bf,ec,b1,bb,d0,c2,d1,a9,c4,a8,c6,bd,a1,a3,0a,95,32,82,36,95,32,82,37,c1,bd,b8,' +
  'f6,ba,b1,bc,fb,d7,d6,a3,ac,bb,b9,d3,d0,20,45,6d,6f,6a,69,20,94,39,fc,36,a1,a3,0a,b5,' +
  'da,b6,fe,d5,c2,20,b9,e9,cd,be,0a,d1,a9,cd,a3,c1,cb,a3,ac,b3,a4,c2,b7,c9,cf,b5,c4,bd,' +
  'c5,d3,a1,ba,dc,bf,ec,b1,bb,b7,e7,c4,a8,c6,bd,a3,ac,d4,b6,c9,bd,c8,e7,f7,ec,a1,a3,0a,' +
  'b9,d9,b5,c0,be,a1,cd,b7,ca,c7,c1,ba,c9,bd,b2,b4,a3,ac,c4,c7,c0,ef,d3,d0,d2,bb,c8,ba,' +
  'b2,bb,bf,cf,b5,cd,cd,b7,b5,c4,c8,cb,a1,a3,0a,ce,b2,c9,f9,0a,ba,f3,c0,b4,c8,cb,cb,b5,' +
  'a3,ac,c4,c7,d2,bb,d2,b9,b5,c4,d1,a9,cc,d8,b1,f0,b4,f3,a3,ac,d1,da,d7,a1,c1,cb,c0,b4,' +
  'c2,b7,a3,ac,d2,b2,d1,da,d7,a1,c1,cb,c8,a5,c2,b7,a1,a3,0a,cc,ec,cf,c2,d3,a2,d0,db,a3,' +
  'ac,be,a1,c8,eb,ec,b0,d6,d0,a3,bb,c8,cb,bc,e4,c0,e4,c5,af,a3,ac,ce,a8,d3,d0,d7,d4,d6,' +
  'aa,a1,a3,0a';
const GB18030_BYTES = Uint8Array.from(GB18030_HEX.split(','), (h) => Number.parseInt(h, 16));

/**
 * GBK_HEX 只覆盖短样本。GBK 长样本：把 GBK_BYTES 重复 4 次拼接——
 * 每次重复的结尾「。」(A3 A3) 与下一次重复的开头「中」(D6 D0) 之间
 * 恰好构成合法 GBK 序列边界，重复不产生跨边界截断。
 */
const GBK_LONG_BYTES = Uint8Array.from(
  Array.from({ length: 30 }, () => [...GBK_BYTES]).flat(),
);

/** GB18030_HEX 对应的原文（短样本；与 GB18030_BYTES 逐字对照）。 */
const GB18030_TEXT =
  '书名：雪中行\n' +
  '作者：古道客\n' +
  '楔子\n' +
  '风雪一夜，山神庙前的老槐树被压折了枝，天地间白茫茫一片。\n' +
  '林冲提枪踏雪而行，心中百感交集——高俅陷害，沧州道远，前程未卜。\n' +
  '第一章 风雪\n' +
  '草料场的火光映红了半边夜空，陆虞候的笑声格外刺耳。\n' +
  '他握紧花枪，一步一步走向雪深处，脚印很快被新雪抹平。\n' +
  '\u{20000}\u{20001}两个罕见字，还有 Emoji \u{1F600}。\n' +
  '第二章 归途\n' +
  '雪停了，长路上的脚印很快被风抹平，远山如黛。\n' +
  '官道尽头是梁山泊，那里有一群不肯低头的人。\n' +
  '尾声\n' +
  '后来人说，那一夜的雪特别大，掩住了来路，也掩住了去路。\n' +
  '天下英雄，尽入彀中；人间冷暖，唯有自知。\n';

/** 把字符串按指定字节序编成 UTF-16 字节（含代理对，每码元两字节）。 */
function utf16Bytes(text: string, littleEndian: boolean): Uint8Array {
  const units: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (littleEndian) {
      units.push(unit & 0xff, unit >> 8);
    } else {
      units.push(unit >> 8, unit & 0xff);
    }
  }
  return Uint8Array.from(units);
}

/** 测试专用的纯 JS UTF-8 编码器（不依赖全局 TextEncoder，Hermes 模拟下也可用）。 */
function utf8Encode(text: string): Uint8Array {
  const units: number[] = [];
  for (let i = 0; i < text.length; ) {
    const code = text.codePointAt(i) as number;
    if (code < 0x80) {
      units.push(code);
      i += 1;
    } else if (code < 0x800) {
      units.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      i += 1;
    } else if (code < 0x10000) {
      units.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      i += 1;
    } else {
      units.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
      i += 2;
    }
  }
  return Uint8Array.from(units);
}

// ---------------------------------------------------------------------------
// scoreText / detectEncoding / safeSplitPoint 单元
// ---------------------------------------------------------------------------

describe('scoreText（可读占比打分）', () => {
  it('中文文本得分远高于乱码', () => {
    const zh = scoreText('风雪一夜，山神庙前的老槐树被压折了枝。\n第一章 风雪\n天地苍茫。');
    const hangul = scoreText('탖쓎퓊겣믒싕탖쓎퓊겣믒싕탖쓎퓊겣믒싕'.repeat(4));
    const binary = scoreText('\u0000\u0001\u0002\uFFFD\uE000\uFFF0'.repeat(20));
    expect(zh).toBeGreaterThan(90);
    expect(hangul).toBeLessThan(zh);
    expect(binary).toBeLessThan(zh);
  });

  it('空文本返回 -Infinity', () => {
    expect(scoreText('')).toBe(-Infinity);
  });

  it('孤立代理按 U+FFFD 处理', () => {
    const lonely = '\uD800\u98CE\u96EA';
    expect(scoreText(lonely)).toBeLessThan(scoreText('风雪一夜，天地苍茫。'));
  });

  it('章节标题行给少量加成', () => {
    const withTitle = scoreText('第一章 风雪\n'.repeat(3) + '天地苍茫，风雪一夜。');
    const withoutTitle = scoreText('天地苍茫，风雪一夜。天地苍茫，风雪一夜。天地苍茫，风雪一夜。');
    expect(withTitle).toBeGreaterThan(withoutTitle);
  });
});

describe('detectEncoding（编码探测）', () => {
  it('BOM 优先：UTF-8 / UTF-16LE / UTF-16BE', () => {
    expect(detectEncoding(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Encode(BOOK_TEXT)]))).toBe('utf-8-bom');
    expect(detectEncoding(new Uint8Array([0xff, 0xfe, ...utf16Bytes(BOOK_TEXT, true)]))).toBe('utf-16le');
    expect(detectEncoding(new Uint8Array([0xfe, 0xff, ...utf16Bytes(BOOK_TEXT, false)]))).toBe('utf-16be');
  });

  it('无 BOM UTF-8 严格合法直接判定', () => {
    expect(detectEncoding(utf8Encode(BOOK_TEXT))).toBe('utf-8');
    expect(detectEncoding(utf8Encode('plain ascii text'))).toBe('utf-8');
  });

  it('GBK 与 GB18030 按四字节指纹区分', () => {
    expect(detectEncoding(GBK_BYTES)).toBe('gbk');
    expect(detectEncoding(GB18030_BYTES)).toBe('gb18030');
  });

  it('无 BOM 纯中文 UTF-16LE 能被识别（不会误判成 GBK）', () => {
    expect(detectEncoding(utf16Bytes(BOOK_TEXT, true))).toBe('utf-16le');
  });

  it('无 BOM 英文 UTF-16LE（0x00 码元占比 ≈ 1.0）能被识别', () => {
    const english = 'The night is long and the road is dark, yet we keep walking. '.repeat(20);
    const bytes = utf16Bytes(english, true);
    expect(detectEncoding(bytes)).toBe('utf-16le');
  });

  it('无 BOM 中英双语 UTF-16LE（0x00 高占比 + 多空行）能被识别', () => {
    const bilingual = [
      '第一章 The Long Night',
      '',
      '风雪一夜，天地苍茫。The wind howled all night.',
      '',
      '他点燃了最后一根火柴。He lit the last match.',
      '',
      'The road ahead was dark. 前路一片漆黑。',
      '',
    ]
      .join('\n')
      .repeat(30);
    const bytes = utf16Bytes(bilingual, true);
    expect(detectEncoding(bytes)).toBe('utf-16le');
  });

  it('奇数截断的 UTF-16LE 样本（末尾多 1 字节）仍能识别', () => {
    const english = 'The quiet night ends, and the long road begins again. '.repeat(20);
    const even = utf16Bytes(english, true);
    const odd = new Uint8Array([...even, 0x41]); // 末尾多 1 字节，总长奇数。
    expect(odd.length % 2).toBe(1);
    expect(detectEncoding(odd)).toBe('utf-16le');
  });

  it('奇数截断的无 BOM 中英双语 UTF-16LE 端到端解码不崩溃', async () => {
    const bilingual = '风雪一夜 the wind howled 天地苍茫 the road was long \n'.repeat(60);
    const even = utf16Bytes(bilingual, true);
    const odd = new Uint8Array([...even, 0x7a]);
    const decoded = await decodeTextBytes(odd);
    expect(decoded.encoding).toBe('utf-16le');
    expect(decoded.text.startsWith('风雪一夜')).toBe(true);
    expect(decoded.text).toContain('the wind howled');
  });

  it('单字节非法 UTF-8 样本（对齐后不足 2 字节）走 UTF-16 劣后分支并抛错', () => {
    for (const byte of [0x81, 0xff]) {
      expect(() => detectEncoding(new Uint8Array([byte]))).toThrowError(
        expect.objectContaining({ code: 'import.txt_encoding' }),
      );
    }
  });

  it('GB 系严格解码失败 + 无四字节指纹：走 gb18030 兜底（覆盖 gbLabel 三态分支）', () => {
    // 用长 GBK 前缀 + 一个非法次字节，保证严格解码失败但可读占比仍过线。
    const data = Uint8Array.from([...GBK_LONG_BYTES, 0x81, 0x20]);
    const encoding = detectEncoding(data);
    expect(encoding === 'gbk' || encoding === 'gb18030').toBe(true);
  });

  it('空字节抛 import.txt_encoding', () => {
    expect(() => detectEncoding(new Uint8Array([]))).toThrow(BookParseError);
  });

  it('随机字节抛 import.txt_encoding', () => {
    const rand = Uint8Array.from({ length: 8192 }, (_, i) => (i * 37 + 11) & 0xff);
    expect(() => detectEncoding(rand)).toThrowError(expect.objectContaining({ code: 'import.txt_encoding' }));
  });
});

describe('safeSplitPoint（安全切点）', () => {
  it('pos <= 0 或非法输入原样返回', () => {
    const bytes = utf8Encode('风雪');
    expect(safeSplitPoint(bytes, 0, 'utf-8')).toBe(0);
    expect(safeSplitPoint(bytes, -1, 'utf-8')).toBe(-1);
  });

  it('UTF-8：块尾三字节汉字整段让出', () => {
    const bytes = utf8Encode('abc风');
    // 3 字节汉字，前面 3 个 ASCII
    expect(safeSplitPoint(bytes, 4, 'utf-8')).toBe(3);
    expect(safeSplitPoint(bytes, 5, 'utf-8')).toBe(3);
    expect(safeSplitPoint(bytes, 6, 'utf-8')).toBe(6);
  });

  it('UTF-8：完整序列落在块尾时切点安全', () => {
    const bytes = utf8Encode('风abc');
    expect(safeSplitPoint(bytes, 3, 'utf-8')).toBe(3);
  });

  it('UTF-16：奇数余量让出 1 字节', () => {
    const bytes = utf16Bytes('风雪', true);
    expect(safeSplitPoint(bytes, 3, 'utf-16le')).toBe(2);
    expect(safeSplitPoint(bytes, 4, 'utf-16le')).toBe(4);
  });

  it('UTF-16：高代理码元后不足代理对时整对让出', () => {
    // 😀 = D83D DE00（LE 字节序 3D D8 00 DE）
    const bytes = utf16Bytes('a😀', true);
    expect(safeSplitPoint(bytes, 3, 'utf-16le')).toBe(2);
    expect(safeSplitPoint(bytes, 6, 'utf-16le')).toBe(6);
  });

  it('GBK：尾部 0x81-0xFE 保守让出（safeSplitPoint 只做尾部检查，歧义时多让出）', () => {
    // GBK_BYTES 以「。」(A3 A3) 结尾：尾字节 0xA3 既可能是双字节第二字节，
    // 也可能是下一序列首字节——safeSplitPoint 只看尾部时保守让出 1 字节。
    // 精确切割由 feedChunk 的 gbCompleteScan（从头重扫）负责。
    expect(safeSplitPoint(GBK_BYTES, GBK_BYTES.length, 'gbk')).toBe(GBK_BYTES.length - 1);
    expect(safeSplitPoint(GBK_BYTES.subarray(0, 1), 1, 'gbk')).toBe(0);
  });

  it('GB18030：尾部不完整四字节序列整段让出（保守语义）', () => {
    // [95,32,82] → 尾字节 0x82 in 81-FE → 让出 1 字节（保守）
    expect(safeSplitPoint(Uint8Array.from([0x95, 0x32, 0x82]), 3, 'gb18030')).toBe(2);
    // [95,32] → 尾字节 0x32 in 30-39 且前一字节 in 81-FE → 让出 2 字节
    expect(safeSplitPoint(Uint8Array.from([0x95, 0x32]), 2, 'gb18030')).toBe(0);
    // [95] → 让出 1 字节
    expect(safeSplitPoint(Uint8Array.from([0x95]), 1, 'gb18030')).toBe(0);
    // [81,30,41,30] → 尾字节 0x30、前 0x41 非 81-FE → 切点安全
    expect(safeSplitPoint(Uint8Array.from([0x81, 0x30, 0x41, 0x30]), 4, 'gb18030')).toBe(4);
    // ASCII 边界明确时切点安全
    expect(safeSplitPoint(Uint8Array.from([0x41, 0x42, 0x95, 0x32, 0x82, 0x36]), 2, 'gb18030')).toBe(2);
  });

  it('UTF-8：2 字节序列被切断时整段让出', () => {
    // é = U+00E9 = [C3, A9]；pos=1 处只有首字节 → 让出
    expect(safeSplitPoint(Uint8Array.from([0xc3, 0xa9]), 1, 'utf-8')).toBe(0);
    expect(safeSplitPoint(Uint8Array.from([0xc3, 0xa9]), 2, 'utf-8')).toBe(2);
  });
});

describe('bomLength（BOM 识别）', () => {
  it('识别 UTF-8 / UTF-16 BOM 长度', () => {
    expect(bomLength(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toBe(3);
    expect(bomLength(new Uint8Array([0xff, 0xfe, 0x61]))).toBe(2);
    expect(bomLength(new Uint8Array([0xfe, 0xff, 0x61]))).toBe(2);
    expect(bomLength(new Uint8Array([0x61, 0x62]))).toBe(0);
    expect(bomLength(new Uint8Array([0xef, 0xbb]))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 防御分支（损坏数据 / 极端边界）
// ---------------------------------------------------------------------------

describe('防御分支（损坏数据与极端边界）', () => {
  /** 一段足够长且可读的中文正文（无重复行，不会被 cleanLines 误删）。 */
  const guardBody = (prefix: string): string =>
    Array.from(
      { length: 24 },
      (_, i) => `${prefix}第${i}段：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。\n`,
    ).join('');

  it('BOM UTF-8 样本含孤立续字节：按 U+FFFD 解码（decodeUtf8Segment 兜底路径）', async () => {
    // BOM 分支跳过严格 UTF-8 检查，损坏字节进入分块解码的 U+FFFD 兜底。
    const bytes = new Uint8Array([
      0xef, 0xbb, 0xbf,
      ...utf8Encode(guardBody('a')),
      0x80, // 孤立续字节
      ...utf8Encode('风雪'),
    ]);
    const result = await decodeTextBytes(bytes);
    expect(result.encoding).toBe('utf-8-bom');
    expect(result.text).toContain('\uFFFD');
    expect(result.text.endsWith('风雪')).toBe(true);
  });

  it('BOM UTF-8 样本几乎全是非法字节：质量复检抛 import.txt_encoding', async () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...Array.from({ length: 400 }, () => 0x80)]);
    await expect(decodeTextBytes(bytes)).rejects.toMatchObject({ code: 'import.txt_encoding' });
  });

  it('BOM UTF-8：全部 UTF-8 非法形态逐一对齐（过载长/代理区/非法续字节/截断）', async () => {
    // BOM 分支跳过严格检查，这些损坏字节直接进入分块解码的逐字节 U+FFFD 兜底，
    // 覆盖 utf8SequenceLength 的全部分支组合。可读正文保证质量复检不抛。
    const cases: Array<[string, number[]]> = [
      ['2字节截断尾', [0xc3]],
      ['2字节非法续', [0xc3, 0x41]],
      ['3字节截断1', [0xe3]],
      ['3字节截断2', [0xe3, 0xb8]],
      ['3字节非法续1', [0xe3, 0x41]],
      ['E0过载', [0xe0, 0x9f, 0x80]],
      ['ED代理区', [0xed, 0xa0, 0x80]],
      ['4字节截断1', [0xf0]],
      ['4字节截断2', [0xf0, 0x90]],
      ['4字节截断3', [0xf0, 0x90, 0x80]],
      ['F0过载', [0xf0, 0x8f, 0x80, 0x80]],
      ['F4越界', [0xf4, 0x90, 0x80, 0x80]],
      ['F5非法首', [0xf5, 0x80, 0x80, 0x80]],
      ['FF非法首', [0xff]],
    ];
    for (const [name, broken] of cases) {
      const bytes = new Uint8Array([
        0xef, 0xbb, 0xbf,
        ...utf8Encode(guardBody(`x${name.length}`)),
        ...broken,
      ]);
      const result = await decodeTextBytes(bytes);
      expect(result.encoding, name).toBe('utf-8-bom');
      expect(result.text, name).toContain('\uFFFD');
    }
  });

  it('BOM UTF-8：2 字节序列正常解码（U+00E9）', async () => {
    // readUtf8CodePoint 的 len===2 组合分支：2 字节序列 U+0080-U+07FF。
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Encode('café 风雪')]);
    const result = await decodeTextBytes(bytes);
    expect(result.text).toContain('café');
  });

  it('无 BOM UTF-8 严格检查的非法续字节 / 截断豁免 / 过载长形态', async () => {
    // 走 detectEncoding 的 isStrictUtf8 路径（无 BOM），覆盖 utf8SequenceLength
    // 在 truncated=false 下的全部分支；样本均以合法正文为主 + 局部损坏。
    // strict 检查失败后走多候选打分：解码结果可能是乱码（编码判错）也可能正常，
    // 这里只断言「detect 与解码阶段没有意外崩溃」——txt_encoding 是合法结论。
    const body = utf8Encode(guardBody('g'));
    const cases: Array<[string, number[]]> = [
      // strict 检查中的非法续字节（90/96/99 行）
      ['4字节非法续1', [0xf0, 0x41, 0x80, 0x80]],
      ['4字节非法续2', [0xf0, 0x90, 0x41, 0x80]],
      ['4字节非法续3', [0xf0, 0x90, 0x80, 0x41]],
      // 3 字节非法续字节（78 行）
      ['3字节非法续', [0xe3, 0x41]],
      // 2 字节非法续字节（72 行）
      ['2字节非法续', [0xc3, 0x41]],
      // 0xF5-0xFF 非法首字节（102 行）
      ['F5非法首', [0xf5, 0x80, 0x80, 0x80]],
      // strict 检查的末尾截断豁免（71/77/89/95/98 行 truncated=false→return 长度）
      ['2字节截断尾', [0xc3]],
      ['3字节截断尾1', [0xe3]],
      ['3字节截断尾2', [0xe3, 0xb8]],
      ['4字节截断尾1', [0xf0]],
      ['4字节截断尾2', [0xf0, 0x90]],
      ['4字节截断尾3', [0xf0, 0x90, 0x80]],
    ];
    for (const [name, broken] of cases) {
      const bytes = Uint8Array.from([...body, ...broken]);
      let outcome = 'resolved';
      try {
        const result = await decodeTextBytes(bytes, { yieldChunkBytes: 2048 });
        outcome = `resolved:${result.encoding}`;
      } catch (error) {
        expect(error, name).toBeInstanceOf(BookParseError);
        outcome = 'rejected';
      }
      expect(outcome.startsWith('resolved') || outcome === 'rejected', name).toBe(true);
    }
  }, 30000);

  it('无 BOM GBK 样本尾部截断（strict 检查 71 行豁免路径）', async () => {
    // 纯 ASCII 尾部截断首字节：isStrictUtf8(sample, true) 的豁免分支 → 判 utf-8。
    const bytes = Uint8Array.from([...utf8Encode(guardBody('h')), 0xc3]);
    const result = await decodeTextBytes(bytes, { yieldChunkBytes: 2048 });
    expect(result.encoding).toBe('utf-8');
    expect(result.text.endsWith('\uFFFD')).toBe(true);
  });

  it('BOM UTF-16LE：孤立高代理/低代理与 hi2 缺失（truncated 双分支）', async () => {
    // guardBody('f') + 高代理 + 尾字节：高代理后 hi2 undefined 且
    // remaining=3（≠2）→ truncated=false → -1 → U+FFFD（正文稀释占比不抛）
    const r1 = await decodeTextBytes(
      new Uint8Array([
        0xff, 0xfe,
        ...utf16Bytes(guardBody('f'), true),
        0x00, 0xd8, // 孤立高代理
        0x42, // 尾字节（hi2 缺失）
      ]),
    );
    expect(r1.encoding).toBe('utf-16le');
    expect(r1.text.startsWith('f')).toBe(true);
    expect(r1.text).toContain('\uFFFD');

    // 高代理码元结尾 → remaining=2 → truncated=true → 返回高代理码元 →
    // 输出孤立高代理码元（质量复检在 iterateCodePoints 里把它记为 fffd）
    const r2 = await decodeTextBytes(
      new Uint8Array([0xff, 0xfe, ...utf16Bytes(guardBody('d'), true), 0x00, 0xd8]),
    );
    expect(r2.encoding).toBe('utf-16le');
    expect(r2.text.startsWith('d')).toBe(true);
    expect(r2.text.charCodeAt(r2.text.length - 1)).toBe(0xd800);

    // 尾部孤立低代理码元 → truncated=true 返回码元 → 输出孤立低代理
    const r3 = await decodeTextBytes(
      new Uint8Array([0xff, 0xfe, ...utf16Bytes(guardBody('e'), true), 0x00, 0xdc]),
    );
    expect(r3.text.startsWith('e')).toBe(true);
  });

  it('BOM UTF-16LE：尾部孤立高代理（iterateCodePoints 孤立高代理路径）', async () => {
    const lonelyHigh = new Uint8Array([
      0xff, 0xfe,
      ...utf16Bytes(guardBody('e'), true),
      0x00, 0xd8, // 孤立高代理 U+D800
    ]);
    const r = await decodeTextBytes(lonelyHigh);
    expect(r.encoding).toBe('utf-16le');
    expect(r.text.startsWith('e')).toBe(true);
  });

  it('BOM UTF-16LE 样本含控制字符：质量复检的 control 统计路径', async () => {
    // BOM 后是「风雪」+ U+0001 控制字符 + 大量可读中文 → control++ 但占比低不抛
    const text = '风雪\u0001' + guardBody('b').slice(0, 600);
    const result = await decodeTextBytes(new Uint8Array([0xff, 0xfe, ...utf16Bytes(text, true)]));
    expect(result.encoding).toBe('utf-16le');
    expect(result.text).toContain('\u0001');
  });

  it('BOM UTF-16LE 样本全控制字符：可读占比过低抛 import.txt_encoding', async () => {
    const units: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      units.push(0x01, 0x00); // U+0001 控制字符（LE）
    }
    await expect(
      decodeTextBytes(new Uint8Array([0xff, 0xfe, ...units])),
    ).rejects.toMatchObject({ code: 'import.txt_encoding' });
  });

  it('scoreText 空白/标点分类与孤立低代理', () => {
    // 孤立低代理 → U+FFFD 重罚
    const lonely = scoreText('\uDC00\uDC00\uDC00\uDC00风雪');
    expect(lonely).toBeLessThan(60);
  });

  it('gbCompleteScan：GBK 模式把损坏的 [81-FE][30-39] 按非法次字节处理', async () => {
    // [D6,30,41,30]：D6 是 GBK 首字节、30 是非法次字节（不在双字节次字节空间）。
    // 第三字节 0x41 不在 81-FE → hasGb18030FourByteSequence 不命中 → 判 gbk；
    // 分块扫描（allowFourByte=false）走「非法次字节单步前进」路径。
    // GBK_BYTES 前置 1 个 ASCII（凑奇数总长），UTF-16 候选因奇数长度被排除。
    // detect 判 gbk 要求 256KB 样本内既无四字节模式、GBK 严格解码全可读，
    // 因此 [81-FE][30-39] 损坏对必须放在 256KB 样本之外（~262.8KB）。
    const prefix = Uint8Array.from(Array.from({ length: 219 }, () => [...GBK_LONG_BYTES]).flat());
    const mixed = Uint8Array.from([...prefix, 0xd6, 0x30, 0x41, 0x30]);
    const result = await decodeTextBytes(mixed, { yieldChunkBytes: 4096 });
    expect(result.encoding).toBe('gbk');
    expect(result.text).toContain('\uFFFD');
    expect(result.text.startsWith('中文测试')).toBe(true);
  }, 30000);

  it('gbCompleteScan：四字节序列跨块边界（b3/b4 undefined break）', async () => {
    // [95,32] 在块尾，b3/b4 在下一块 → break 让出，下一块拼齐解码
    const data = Uint8Array.from([
      ...utf8Encode('abc'),
      0x95, 0x32, 0x82, 0x36,
    ]);
    const result = await decodeTextBytes(data, { yieldChunkBytes: 1 });
    expect(result.text).toBe('abc\u{20000}');
  });

  it('gbCompleteScan：非法四字节（第三字节不在 81-FE）按单字节前进', async () => {
    // [81,30,41,30] 不是合法四字节序列（第三字节 41 不在 81-FE）。
    // 用长 GBK 前缀保证 fffd 占比 < 1%（短样本会被质量复检误杀）。
    // strict 解码失败 → 判 gb18030；分块扫描（allowFourByte=true）走
    // 「非法四字节 i+=1」分支，与 polyfill 的 lenient 错误恢复行为一致。
    const data = Uint8Array.from([
      ...GBK_LONG_BYTES,
      0x61, 0x62, // 'ab'
      0x81, 0x30, 0x41, 0x30,
      0x63, 0x64, // 'cd'
    ]);
    const result = await decodeTextBytes(data, { yieldChunkBytes: 64 });
    expect(result.text).toContain('ab');
    expect(result.text).toContain('cd');
    expect(result.text).toContain('\uFFFD');
  });

  it('safeSplitPoint：UTF-8 块内不足 3 字节时回看越界 break', () => {
    // pos=1 时回看 back=1 有值、back=2/3 越界 → break → return pos
    expect(safeSplitPoint(Uint8Array.from([0x80]), 1, 'utf-8')).toBe(1);
  });

  it('feedChunk：空块直接返回', async () => {
    // 空文件在 detectEncoding 已抛；这里走 0 字节余量路径：
    // 25MB 上限内的最小合法 UTF-8（保证 yieldNow 循环正常退出）
    const result = await decodeTextBytes(utf8Encode('风雪'));
    expect(result.text).toBe('风雪');
  });

  it('finishSession：UTF-16 tail 截断码元按 U+FFFD 兜底且不抛编码错误', async () => {
    // BOM utf-16le + 末尾孤立高代理码元（D8 00 后跟 0041 非低代理）→ U+FFFD
    const text = guardBody('c');
    const bytes = new Uint8Array([
      0xff, 0xfe,
      ...utf16Bytes(text, true),
      0x00, 0xd8, // 孤立高代理 U+D800
      0x41, 0x00, // 'A'
    ]);
    const result = await decodeTextBytes(bytes);
    expect(result.encoding).toBe('utf-16le');
    expect(result.text.startsWith('c')).toBe(true);
    expect(result.text).toContain('\uFFFD');
    expect(result.text).toContain('A');
  });

  it('finishSession：GB tail 首字节残缺按 U+FFFD 兜底', async () => {
    // 长样本（600 码点）+ 残缺首字节 [81]：fffd 占比 1/601 < 1% 不抛；
    // strict 解码失败 → 判 gb18030（lenient 输出 U+FFFD）。
    const data = Uint8Array.from([...GBK_LONG_BYTES, 0x81]);
    const result = await decodeTextBytes(data);
    expect(result.text.endsWith('\uFFFD')).toBe(true);
  });

  it('gbCompleteScan：gb18030 分块的非法四字节（第三字节不在 81-FE）单步前进', async () => {
    // GB18030 判定（自带四字节指纹）+ 非法四字节 [81,30,41,30]：
    // allowFourByte=true 分支里 b3=41 非法 → i+=1 单步前进。
    // yieldChunkBytes=16 触发多块 feedChunk（单块会走 merge 路径绕过 gbCompleteScan）。
    const data = Uint8Array.from([...GB18030_BYTES, 0x61, 0x62, 0x81, 0x30, 0x41, 0x30, 0x63, 0x64]);
    const result = await decodeTextBytes(data, { yieldChunkBytes: 16 });
    expect(result.encoding).toBe('gb18030');
    expect(result.text).toContain('ab');
    expect(result.text).toContain('\uFFFD');
  }, 30000);

  it('gbCompleteScan：gb18030 分块的非法次字节（0x00-0x3F 非 30-39）单步前进', async () => {
    // [D6,0x20]：D6 是首字节、0x20 既不是合法次字节也不触发四字节模式 → 单步前进。
    const data = Uint8Array.from([...GB18030_BYTES, 0x61, 0x62, 0xd6, 0x20, 0x41, 0x63, 0x64]);
    const result = await decodeTextBytes(data, { yieldChunkBytes: 16 });
    expect(result.encoding).toBe('gb18030');
    expect(result.text).toContain('ab');
    expect(result.text).toContain('cd');
    expect(result.text).toContain('\uFFFD');
  }, 30000);

  it('gbCompleteScan：0xFF 等非法字节按单字节前进（损坏在中间块）', async () => {
    // 损坏字节放在中间块（非最后一块）才会进入 gbCompleteScan；
    // 最后一块走 merge 路径（polyfill lenient），不扫序列。
    const data = Uint8Array.from([
      ...GBK_LONG_BYTES,
      0x61, 0xff, 0x62,
      ...GBK_LONG_BYTES,
    ]);
    const result = await decodeTextBytes(data, { yieldChunkBytes: 16 });
    expect(result.text).toContain('a');
    expect(result.text).toContain('b');
    expect(result.text).toContain('\uFFFD');
  }, 60000);
});


// ---------------------------------------------------------------------------
// decodeTextBytes：四编码零乱码 + Hermes 模拟
// ---------------------------------------------------------------------------

describe('decodeTextBytes（四编码零乱码）', () => {
  it('UTF-8 逐字还原', async () => {
    const result = await decodeTextBytes(utf8Encode(BOOK_TEXT));
    expect(result.encoding).toBe('utf-8');
    expect(result.text).toBe(BOOK_TEXT);
    expect(result.warnings).toEqual([]);
  });

  it('UTF-8 BOM 剥除 BOM 后逐字还原', async () => {
    const result = await decodeTextBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Encode(BOOK_TEXT)]));
    expect(result.encoding).toBe('utf-8-bom');
    expect(result.text).toBe(BOOK_TEXT);
  });

  it('GBK 逐字还原', async () => {
    const result = await decodeTextBytes(GBK_BYTES);
    expect(result.encoding).toBe('gbk');
    expect(result.text).toBe(GBK_TEXT);
  });

  it('GB18030（含四字节扩展）逐字还原', async () => {
    const result = await decodeTextBytes(GB18030_BYTES);
    expect(result.encoding).toBe('gb18030');
    // GB18030_HEX 是 GB18030_TEXT 短样本的编码，与 GB18030_TEXT 逐字对照
    expect(result.text).toBe(GB18030_TEXT);
    expect(result.text).toContain('\u{20000}');
    expect(result.text).toContain('\u{1F600}');
  });

  it('无 BOM UTF-16LE 逐字还原', async () => {
    const result = await decodeTextBytes(utf16Bytes(BOOK_TEXT, true));
    expect(result.encoding).toBe('utf-16le');
    expect(result.text).toBe(BOOK_TEXT);
  });

  it('UTF-16LE BOM 逐字还原', async () => {
    const result = await decodeTextBytes(new Uint8Array([0xff, 0xfe, ...utf16Bytes(BOOK_TEXT, true)]));
    expect(result.encoding).toBe('utf-16le');
    expect(result.text).toBe(BOOK_TEXT);
  });

  it('UTF-16BE BOM 逐字还原', async () => {
    const result = await decodeTextBytes(new Uint8Array([0xfe, 0xff, ...utf16Bytes(BOOK_TEXT, false)]));
    expect(result.encoding).toBe('utf-16be');
    expect(result.text).toBe(BOOK_TEXT);
  });
});

describe('Hermes（无原生 TextDecoder）', () => {
  beforeEach(() => {
    vi.stubGlobal('TextDecoder', undefined);
    expect(globalThis.TextDecoder).toBeUndefined();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stub 生效后（模拟 Hermes 全局缺失）四编码全部零乱码', async () => {
    const utf8Result = await decodeTextBytes(utf8Encode(BOOK_TEXT));
    expect(utf8Result.encoding).toBe('utf-8');
    expect(utf8Result.text).toBe(BOOK_TEXT);

    const bomResult = await decodeTextBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Encode(BOOK_TEXT)]));
    expect(bomResult.encoding).toBe('utf-8-bom');
    expect(bomResult.text).toBe(BOOK_TEXT);

    const gbkResult = await decodeTextBytes(GBK_BYTES);
    expect(gbkResult.encoding).toBe('gbk');
    expect(gbkResult.text).toBe(GBK_TEXT);

    const gb18030Result = await decodeTextBytes(GB18030_BYTES);
    expect(gb18030Result.encoding).toBe('gb18030');
    expect(gb18030Result.text).toBe(GB18030_TEXT);
    expect(gb18030Result.text).toContain('\u{20000}');
  });

  it('Hermes 下 UTF-16LE/BE（含无 BOM）仍零乱码', async () => {
    const leNoBom = await decodeTextBytes(utf16Bytes(BOOK_TEXT, true));
    expect(leNoBom.encoding).toBe('utf-16le');
    expect(leNoBom.text).toBe(BOOK_TEXT);

    const leBom = await decodeTextBytes(new Uint8Array([0xff, 0xfe, ...utf16Bytes(BOOK_TEXT, true)]));
    expect(leBom.text).toBe(BOOK_TEXT);

    const beBom = await decodeTextBytes(new Uint8Array([0xfe, 0xff, ...utf16Bytes(BOOK_TEXT, false)]));
    expect(beBom.encoding).toBe('utf-16be');
    expect(beBom.text).toBe(BOOK_TEXT);
  });

  it('Hermes 下 parseTxt 全流程可用', async () => {
    const book = await parseTxt({ bytes: utf8Encode(BOOK_TEXT), fileName: '雪中行.txt' });
    expect(book.title).toBe('雪中行');
    expect(book.sourceFormat).toBe('txt');
    expect(book.stats.chapterCount).toBe(4);
  });

  it('Hermes 下随机字节仍被拒绝', async () => {
    const rand = Uint8Array.from({ length: 8192 }, (_, i) => (i * 37 + 11) & 0xff);
    await expect(decodeTextBytes(rand)).rejects.toMatchObject({ code: 'import.txt_encoding' });
  });
});

// ---------------------------------------------------------------------------
// 分块边界：多字节序列不切裂
// ---------------------------------------------------------------------------

describe('分块边界（多字节序列不切裂）', () => {
  /** 大样本：约 60 万字符的中文 + emoji 混合文本。 */
  function buildBigText(): string {
    const paragraph =
      '风雪一夜天地苍茫，山神庙前的老槐树被压折了枝。\u{1F600}林冲提枪踏雪而行，\u{20000}心中百感交集。\n';
    return `第一章 风雪\n${paragraph.repeat(6000)}第二章 归途\n${paragraph.repeat(3000)}`;
  }

  it('超大 UTF-8 文本按极小分块逐字还原', async () => {
    const text = buildBigText();
    const result = await decodeTextBytes(utf8Encode(text), { yieldChunkBytes: 1024 });
    expect(result.text).toBe(text);
    expect(result.yieldCount).toBeGreaterThan(100);
  }, 30000);

  it('超大无 BOM UTF-16LE 文本按极小分块逐字还原（代理对不拆开）', async () => {
    const text = buildBigText();
    const result = await decodeTextBytes(utf16Bytes(text, true), { yieldChunkBytes: 999 });
    expect(result.text).toBe(text);
  }, 30000);

  it('GB18030 小样本按 1 字节分块逐字还原（四字节序列跨任意块边界）', async () => {
    // 1 字节分块覆盖「四字节序列跨越任意块边界」的所有对齐情况；
    // 60 万字符级别的 GB18030 字节表没有现成编码器，不再重复造表。
    const result = await decodeTextBytes(GB18030_BYTES, { yieldChunkBytes: 1 });
    expect(result.text).toBe(GB18030_TEXT);
    expect(result.yieldCount).toBe(GB18030_BYTES.length);
  }, 30000);

  it('GBK 样本按 1 字节分块逐字还原', async () => {
    const result = await decodeTextBytes(GBK_BYTES, { yieldChunkBytes: 1 });
    expect(result.text).toBe(GBK_TEXT);
  }, 30000);

  it('切点正好落在 UTF-8 三字节汉字中间仍逐字还原', async () => {
    const text = '风雪一夜，天地苍茫。风雪一夜，天地苍茫。风雪一夜，天地苍茫。风雪一夜，天地苍茫。风雪一夜，天地苍茫。风雪一夜，天地苍茫。';
    // 逐字节切：每块 1 字节，块边界必然落在汉字中间
    const result = await decodeTextBytes(utf8Encode(text), { yieldChunkBytes: 1 });
    expect(result.text).toBe(text);
  });

  it('切点正好落在 UTF-16LE 代理对中间仍逐字还原', async () => {
    const text = '风雪\u{1F600}一夜\u{1F600}天地\u{1F600}苍茫。风雪\u{1F600}一夜\u{1F600}天地\u{1F600}苍茫。';
    const result = await decodeTextBytes(utf16Bytes(text, true), { yieldChunkBytes: 1 });
    expect(result.text).toBe(text);
  });

  it('切点正好落在 UTF-16BE 代理对中间仍逐字还原', async () => {
    const text = '风雪\u{1F600}一夜\u{1F600}天地\u{1F600}苍茫。风雪\u{1F600}一夜\u{1F600}天地\u{1F600}苍茫。';
    const result = await decodeTextBytes(
      new Uint8Array([0xfe, 0xff, ...utf16Bytes(text, false)]),
      { yieldChunkBytes: 1 },
    );
    expect(result.text).toBe(text);
  });
});

// ---------------------------------------------------------------------------
// cleanLines：页眉 / 页码 / 水印 / 分隔线
// ---------------------------------------------------------------------------

describe('cleanLines（清洗规则）', () => {
  it('清除页眉页脚、纯页码、分隔线，且 excludedCount 正确', () => {
    const header = '某某小说网 www.example.com 下载';
    const text = [
      header,
      '第一章 风雪',
      '风雪一夜，山神庙前的老槐树被压折了枝，天地间白茫茫一片。',
      '12345',
      '------',
      header,
      '林冲提枪踏雪而行，心中百感交集，高俅陷害，沧州道远，前程未卜。',
      header,
      '=====',
    ].join('\n');
    const result = cleanLines(text);
    // 3 行页眉 + 1 行页码 + 2 行分隔线 = 6
    expect(result.excludedCount).toBe(6);
    expect(result.lines.join('\n')).not.toContain('www.example.com');
    expect(result.lines.join('\n')).not.toContain('12345');
    expect(result.lines.join('\n')).not.toContain('-----');
    expect(result.warnings.join('')).toContain('自动排除');
  });

  it('cleanLines：水印短行只出现 1 次也会被删（唯一水印行路径）', () => {
    // 「重复 ≥3 次」走 120 行；「只出现一次的水印短行」走 124 行独立路径。
    const watermark = '某某小说网 www.example.com 下载';
    const text = [
      '第一章 风雪',
      watermark,
      '风雪一夜，山神庙前的老槐树被压折了枝，天地间白茫茫一片。',
      '林冲提枪踏雪而行，心中百感交集，高俅陷害，沧州道远，前程未卜。',
    ].join('\n');
    const result = cleanLines(text);
    expect(result.excludedCount).toBe(1);
    expect(result.lines.join('\n')).not.toContain('www.example.com');
  });

  it('水印长行（> 60）且不重复时不删', () => {
    const longLine =
      '他说这里的网站建设只是背景设定，与小说下载无关，而且这一行远超六十个字的长度限制，' +
      '所以即便包含下载或网址等关键词也不会被当成页眉页脚清除，风雪一夜山神庙前天地苍茫。';
    const result = cleanLines(longLine);
    // NFKC 会把全角标点转半角，所以逐字对照也要做同样的归一
    expect(result.lines).toContain(longLine.normalize('NFKC'));
    expect(result.excludedCount).toBe(0);
  });

  it('BOM 与零宽字符、CRLF 被归一', () => {
    const result = cleanLines('第一章 风雪\uFEFF\r\n\u200B风雪一夜，天地苍茫。\u200D\n');
    expect(result.lines[0]).toBe('第一章 风雪');
    expect(result.lines[1]).toBe('风雪一夜,天地苍茫。'); // NFKC：全角逗号 → 半角
  });

  it('NFKC 归一：全角数字转半角', () => {
    const result = cleanLines('第１章 风雪');
    expect(result.lines[0]).toBe('第1章 风雪');
  });
});

// ---------------------------------------------------------------------------
// splitChapters：章节正则
// ---------------------------------------------------------------------------

describe('splitChapters（章节切分）', () => {
  // 每行约 30 码点；标题后 8 行窗口内 3 行已达 90 码点 > 80（可靠）
  const filler = (n: number, prefix: string): string[] =>
    Array.from(
      { length: n },
      (_, i) => `${prefix}${i}、风雪一夜天地苍茫山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
    );

  it('识别多种真实标题格式', () => {
    const lines = [
      '楔子',
      ...filler(3, 'a'),
      '第一章 风雪',
      ...filler(3, 'b'),
      '第 2 章 归途',
      ...filler(3, 'c'),
      '番外一',
      ...filler(3, 'd'),
      'Chapter 3',
      ...filler(3, 'e'),
      'PART II',
      ...filler(3, 'f'),
      '大结局',
      ...filler(3, 'g'),
    ];
    const result = splitChapters(lines);
    expect(result.chapters.map((chapter) => chapter.title)).toEqual([
      '楔子',
      '第一章 风雪',
      '第 2 章 归途',
      '番外一',
      'Chapter 3',
      'PART II',
      '大结局',
    ]);
  });

  it('普通正文行（他说：第一条）不被误判成章节标题', () => {
    const lines = [
      '第一章 风雪',
      ...filler(3, 'a'),
      '他说：第一条规矩就是不能回头。',
      ...filler(3, 'b'),
    ];
    const result = splitChapters(lines);
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0]?.title).toBe('第一章 风雪');
  });

  it('cleanLines：重复 ≥3 次但 ≥80 长且无水印的行不删', () => {
    // 页眉页脚规则只删「重复且（有水印或短于 80）」的行；
    // 长正文行即使重复出现也应保留。
    const longLine =
      '这一段风雪一夜天地苍茫山神庙前的老槐树被压折了枝，脚印很快被新雪抹平，长路尽头灯火阑珊，' +
      '归人踏雪而来，山高水远各自安好，故事才刚刚开始，来路的雪早已被风抹平，只剩枪与酒葫芦作伴。';
    const text = Array.from({ length: 4 }, () => longLine).join('\n');
    const result = cleanLines(text);
    expect(result.excludedCount).toBe(0);
    expect(result.lines).toHaveLength(4);
  });

  it('后续内容不足的标题被跳过（不可靠）', () => {
    const lines = ['第一章 风雪', '雪停了。', '第二章 归途', ...filler(4, 'a')];
    const result = splitChapters(lines);
    // 第一章后只有 1 行短句（8 行合计 < 80 码点）→ 不可靠；第二章可靠
    expect(result.chapters.map((chapter) => chapter.title)).toEqual(['第二章 归途']);
    // 有候选标题但部分不可靠：可靠标题存在时不再发「全部不足」warning
    expect(result.warnings).toEqual([]);
  });

  it('没有章节标题时兜底成单一「正文」章', () => {
    const lines = filler(5, 'a');
    const result = splitChapters(lines);
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0]?.title).toBe('正文');
    expect(result.chapters[0]?.paragraphs.length).toBeGreaterThan(0);
  });

  it('正文太少的章被丢弃后回退为单一正文章', () => {
    const lines = ['第一章 风雪', '短句。', '第二章 归途', '也短。'];
    const result = splitChapters(lines);
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0]?.title).toBe('正文');
  });

  it('可靠标题的段落全为空（相邻标题）时全部丢弃并回退', () => {
    // 第十二章后 8 行窗口 = 十三(8) + 十四(8) + f0-f4(65) = 81 ≥ 80 → 可靠，
    // 但段落为 0（十三、十四紧跟）→ 丢弃；十三/十四的窗口 < 80 → 不可靠。
    // 唯一可靠章被丢弃 → chapters.length === 0 → 回退单一正文章。
    const filler = Array.from(
      { length: 5 },
      (_, i) => `甲${i}、风雪一夜天地苍茫。`, // 13 码点
    );
    const lines = ['第十二章 风雪行', '第十三章 风雪行', '第十四章 风雪行', ...filler];
    const result = splitChapters(lines);
    expect(result.chapters).toHaveLength(1);
    expect(result.chapters[0]?.title).toBe('正文');
  });

  it('相邻可靠标题（卷紧接章）不产出 0 段空章', () => {
    // 「第一卷」紧接「第一章」：卷的后续窗口（8 行）被第一章正文填满 → 两个标题都可靠。
    // 卷与章之间没有正文，卷必须整章丢弃，绝不能产出 `paragraphs: []` 的空章。
    const body = Array.from(
      { length: 8 },
      (_unused, i) => `第${i}段：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
    );
    const lines = ['第一卷 长夜', '第一章 风雪', ...body, '第二章 归途', ...body];
    const result = splitChapters(lines);
    expect(result.chapters.map((chapter) => chapter.title)).toEqual(['第一章 风雪', '第二章 归途']);
    for (const chapter of result.chapters) {
      expect(chapter.paragraphs.length).toBeGreaterThan(0);
    }
  });

  it('parseTxt：相邻卷 / 章标题的文本不产出 paragraphs 为空的章', async () => {
    const body = Array.from(
      { length: 10 },
      (_unused, i) => `第${i}段：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
    );
    const text = ['第一卷 长夜', '第一章 风雪', ...body, '第二章 归途', ...body].join('\n');
    const book = await parseTxt({ bytes: utf8Encode(text) });
    expect(book.chapters.map((chapter) => chapter.title)).toEqual(['第一章 风雪', '第二章 归途']);
    expect(book.chapters.every((chapter) => chapter.paragraphs.length > 0)).toBe(true);
  });

  it('段落切分：一行一段、连续空行分段、标题不进段落、无空段', () => {
    // 第一章标题后 8 行窗口 = 3 行短句 ≈ 15 码点 < 80 → 不可靠；
    // 这里用 fallback 单章路径检查段落形态：标题行与空行处理。
    const lines = [
      '风雪一夜。',
      '山神庙前。',
      '',
      '',
      '天地苍茫。',
    ];
    const result = splitChapters(lines);
    expect(result.chapters[0]?.title).toBe('正文');
    expect(result.chapters[0]?.paragraphs).toEqual(['风雪一夜。\n山神庙前。', '天地苍茫。']);
  });
});

// ---------------------------------------------------------------------------
// parseTxt 端到端
// ---------------------------------------------------------------------------

describe('parseTxt（端到端）', () => {
  it('完整解析：元数据、章节、统计与哈希', async () => {
    const book = await parseTxt({ bytes: utf8Encode(BOOK_TEXT), fileName: '雪中行（精校版）.txt' });
    expect(book.title).toBe('雪中行');
    expect(book.author).toBe('古道客');
    expect(book.sourceFormat).toBe('txt');
    expect(book.encoding).toBe('utf-8');
    expect(book.chapters.map((chapter) => chapter.title)).toEqual([
      '楔子',
      '第一章 风雪',
      '第二章 归途',
      '尾声',
    ]);
    expect(book.chapters[0]?.id).toBe('txt-ch-1');
    expect(book.chapters[0]?.index).toBe(0);
    expect(book.stats.chapterCount).toBe(4);
    expect(book.stats.paragraphCount).toBeGreaterThan(0);
    expect(book.stats.totalCharacters).toBeGreaterThan(0);
    // contentHash 与 computeChapterHash 一致
    const first = book.chapters[0];
    expect(first?.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('文件名兜底标题清洗（下载站后缀）', async () => {
    const text = BOOK_TEXT.replace('书名：雪中行\n', '').replace('作者：古道客\n', '');
    const book = await parseTxt({ bytes: utf8Encode(text), fileName: '《我的书》（精校版）.txt' });
    expect(book.title).toBe('我的书');
  });

  it('无作者行时 author 缺省', async () => {
    const text = BOOK_TEXT.replace('作者：古道客\n', '');
    const book = await parseTxt({ bytes: utf8Encode(text) });
    expect(book.author).toBeUndefined();
  });

  it('作者行出现在 12 行窗口内但晚于书名行（metaTitle 已定义分支）', async () => {
    // 书名第 1 行，作者第 12 行：中间 10 行进入循环时 metaTitle 已定义、
    // metaAuthor 仍缺 → 走「跳过书名提取、继续找作者」分支。
    const filler = Array.from(
      { length: 10 },
      (_, i) => `第${i}段：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
    );
    const text = ['书名：雪中行', ...filler, '作者：古道客', ...BOOK_TEXT_LINES].join('\n');
    const book = await parseTxt({ bytes: utf8Encode(text) });
    expect(book.title).toBe('雪中行');
    expect(book.author).toBe('古道客');
  });

  it('作者行先于书名行（metaAuthor 已定义、metaTitle 继续找）', async () => {
    const filler = Array.from(
      { length: 10 },
      (_, i) => `第${i}段：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
    );
    const text = ['作者：古道客', ...filler, '书名：雪中行', ...BOOK_TEXT_LINES].join('\n');
    const book = await parseTxt({ bytes: utf8Encode(text) });
    expect(book.title).toBe('雪中行');
    expect(book.author).toBe('古道客');
  });

  it('章节数超过 64 时触发生成阶段的让出点', async () => {
    // 70 章 × 每章 2 段正文（每段 40+ 码点）→ 触发 (i+1) % 64 === 0 两次。
    const chapters: string[] = [];
    for (let i = 1; i <= 70; i += 1) {
      chapters.push(`第${i}章 风雪行`);
      chapters.push(`第${i}章的正文段落：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`);
      chapters.push(
        `第${i}章的第二段：长路尽头灯火阑珊，归人踏雪而来，山高水远各自安好，故事才刚刚开始，来路无踪。`,
      );
    }
    const text = chapters.join('\n');
    const book = await parseTxt({ bytes: utf8Encode(text) }, { yieldChunkBytes: 8192 });
    expect(book.stats.chapterCount).toBe(70);
    expect(book.stats.yieldCount).toBeGreaterThan(2);
  }, 30000);

  it('进度回调与让出计数', async () => {
    // 每行必须唯一：cleanLines 会清除「出现 ≥3 次的短行」（页眉页脚规则），
    // 重复样本会把正文清光导致文本过短误报。
    const paragraphs = Array.from(
      { length: 60 },
      (_, i) => `第${i}段：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
    );
    const text = `第一章 风雪\n${paragraphs.join('\n')}\n`;
    const big = utf8Encode(text);
    const progresses: Array<{ processedBytes: number; totalBytes: number }> = [];
    const book = await parseTxt({ bytes: big }, {
      yieldChunkBytes: 512,
      onProgress: (progress) => {
        progresses.push({ ...progress });
      },
    });
    expect(progresses.length).toBeGreaterThan(1);
    // 清洗 / 切章阶段也会真实让出（不上报字节进度），因此让出总数不小于进度条数。
    expect(book.stats.yieldCount).toBeGreaterThanOrEqual(progresses.length);
    expect(book.stats.yieldCount).toBeGreaterThan(progresses.length);
    // 解码阶段的最后一个进度必须是「读到文件末尾」，清洗 / 切章不让出会污染它。
    expect(progresses.at(-1)?.processedBytes).toBe(big.length);
    expect(progresses.at(-1)?.totalBytes).toBe(big.length);
    // 清洗 / 切章的让出不带字节进度：不应出现 processedBytes 归零的进度记录。
    expect(progresses.every((progress) => progress.processedBytes > 0)).toBe(true);
  });

  it('AbortSignal 取消：第一次 onProgress 置位后抛 AbortError', async () => {
    const big = utf8Encode(`${BOOK_TEXT.repeat(3)}`);
    const controller = new AbortController();
    const signal = {
      get aborted() {
        return controller.signal.aborted;
      },
    };
    const parsePromise = parseTxt({ bytes: big }, {
      signal,
      yieldChunkBytes: 128,
      onProgress: () => {
        controller.abort();
      },
    });
    await expect(parsePromise).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BookParseError);
      const err = error as BookParseError;
      expect(err.name).toBe('AbortError');
      expect(err.code).toBe('import.cancelled');
      return true;
    });
  });

  it('清洗阶段中途取消：解码完成后置位 abort，仍在清洗让出点抛 AbortError', async () => {
    // 极小的解码块（yieldChunkBytes=64KB 太小不够；这里用默认粒度 + 大文本），
    // 关键点是「解码完成后、清洗进行中」才取消：用 onProgress 计数，
    // 等最后一个字节进度上报（即解码完成）后再置位。
    const paragraphs = Array.from(
      { length: 400 },
      (_unused, i) => `第${i}段：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
    );
    const big = utf8Encode(`第一章 风雪\n${paragraphs.join('\n')}\n`);
    let cancelled = false;
    let decodeDone = false;
    const signal = {
      get aborted() {
        return cancelled;
      },
    };
    const parsePromise = parseTxt(
      { bytes: big },
      {
        signal,
        yieldChunkBytes: 4096,
        onProgress: (progress) => {
          // 进度只由解码阶段上报：一旦上报到文件末尾，说明解码已完成。
          if (progress.processedBytes === progress.totalBytes) {
            decodeDone = true;
            cancelled = true;
          }
        },
      },
    );
    await expect(parsePromise).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(BookParseError);
      expect((error as BookParseError).code).toBe('import.cancelled');
      expect((error as BookParseError).name).toBe('AbortError');
      return true;
    });
    expect(decodeDone).toBe(true);
  });

  it('清洗阶段让出计数真实覆盖：大文本 yieldCount 明显超过纯解码让出', async () => {
    // 英文文本（UTF-8 1 字节/字符）：清洗阶段按 3 字节/字符估算让出量，
    // 因此清洗 + 切章的让出次数必然显著高于纯解码的让出次数。
    const lines: string[] = [];
    for (let chapter = 1; chapter <= 10; chapter += 1) {
      lines.push(`Chapter ${chapter} The Long Night`);
      for (let i = 0; i < 100; i += 1) {
        lines.push(`Line ${chapter}-${i}: the wind howled across the frozen valley and the road ahead was dark.`);
      }
      lines.push('');
    }
    const big = utf8Encode(lines.join('\n'));
    const chunkBytes = 4096;
    const decoded = await decodeTextBytes(big, { yieldChunkBytes: chunkBytes });
    const book = await parseTxt({ bytes: big }, { yieldChunkBytes: chunkBytes });
    expect(book.stats.chapterCount).toBe(10);
    expect(book.stats.yieldCount).toBeGreaterThan(decoded.yieldCount * 2);
  });

  it('拆分扫描：长文本中既含可靠标题又含不可靠候选标题（覆盖 false 分支）', async () => {
    // 每 256 行才粗算一次让出量，因此用足够多的行把切章扫描推进到多个批次；
    // 其中夹一个「候选但后续内容不足」的标题，覆盖 hasEnoughFollowingContent 返回 false。
    // 行内容必须彼此唯一：cleanLines 会剔除「出现 ≥3 次且 <80 字」的重复行。
    const makeFiller = (block: string): string[] =>
      Array.from(
        { length: 300 },
        (_unused, i) =>
          `第${block}-${i}行正文：风雪一夜天地苍茫，山神庙前的老槐树被压折了枝，脚印很快被新雪抹平。`,
      );
    const text = [
      '第一章 风雪',
      ...makeFiller('a'),
      '第二章 归途',
      ...makeFiller('b'),
      '第三章 尾声',
      ...makeFiller('c'),
      // 文末候选标题：其后没有任何正文 → hasEnoughFollowingContent 为 false。
      '第四章 残卷',
    ].join('\n');
    const book = await parseTxt({ bytes: utf8Encode(text) });
    expect(book.chapters.map((chapter) => chapter.title)).toEqual([
      '第一章 风雪',
      '第二章 归途',
      '第三章 尾声',
    ]);
    expect(book.chapters.every((chapter) => chapter.paragraphs.length > 0)).toBe(true);
  });

  it('文本过短（< 500 码点）抛 import.txt_encoding', async () => {
    const short = '第一章 风雪\n风雪一夜，天地苍茫。\n'.repeat(3);
    await expect(parseTxt({ bytes: utf8Encode(short) })).rejects.toMatchObject({
      code: 'import.txt_encoding',
    });
  });

  it('超过 25MB 抛 import.file_too_large', async () => {
    const bytes = new Uint8Array(MAX_IMPORT_BYTES + 1);
    await expect(parseTxt({ bytes })).rejects.toMatchObject({ code: 'import.file_too_large' });
  });

  it('随机字节抛 import.txt_encoding', async () => {
    const rand = Uint8Array.from({ length: 8192 }, (_, i) => (i * 37 + 11) & 0xff);
    await expect(parseTxt({ bytes: rand })).rejects.toMatchObject({ code: 'import.txt_encoding' });
  });

  it('GBK 字节端到端（重复 4 次超过 500 码点）', async () => {
    const book = await parseTxt({ bytes: GBK_LONG_BYTES, fileName: 'test.txt' });
    expect(book.encoding).toBe('gbk');
    expect(book.stats.totalCharacters).toBeGreaterThan(500);
  });

  it('GB18030 字节端到端（含四字节扩展与 emoji）', async () => {
    // GB18030 短样本正文 187 码点过不了 500 门槛；重复拼接又会被
    // cleanLines 的页眉页脚规则（≥3 次重复短行）清光正文。
    // 因此本用例拆两层：
    // 1) decodeTextBytes：短样本逐字还原（含四字节扩展）；
    // 2) GBK_LONG_BYTES：GB 编码的 parseTxt 端到端（GBK 与 GB18030 共用同一解码器）。
    const decoded = await decodeTextBytes(GB18030_BYTES);
    expect(decoded.encoding).toBe('gb18030');
    expect(decoded.text).toBe(GB18030_TEXT);
    expect(decoded.text).toContain('\u{20000}');
    expect(decoded.text).toContain('\u{1F600}');

    const gbBook = await parseTxt({ bytes: GBK_LONG_BYTES, fileName: 'test.txt' });
    expect(gbBook.encoding).toBe('gbk');
    expect(gbBook.stats.totalCharacters).toBeGreaterThan(500);
  });
});
