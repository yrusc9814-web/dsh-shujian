/**
 * 证据归一化 / 校验 / 对齐的回归测试（VAN-229）。
 *
 * 只从 `../index` 导入，确保对外出口完整。
 * 所有弯引号与特殊标点一律用 `\uXXXX` 转义书写，禁止直接粘贴智能引号。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  alignQuestionToLocalBook,
  alignQuestionsToLocalBook,
  EvidenceAlignmentAbortedError,
  hasVerifiedEvidenceQuote,
  normalizeForEvidence,
  verifyEvidenceQuote,
  type AlignableQuestion,
  type EvidenceLocator,
  type LocalBookChapter,
} from '../index';

/** 构造章节的语法糖。 */
function chapter(index: number, title: string, ...paragraphs: string[]): LocalBookChapter {
  return { index, title, paragraphs };
}

const CHAPTERS: readonly LocalBookChapter[] = [
  chapter(0, '第一章', '第一章第一段。', '第一章第二段。', '第一章第三段。'),
  chapter(1, '第二章', '第二章第一段。', '第二章第二段。', '第二章第三段。'),
];

describe('normalizeForEvidence -- 弯引号回归（旧版 no-op Bug）', () => {
  it('单弯引号 U+2018/U+2019 必须真正映射为直单引号', () => {
    expect(normalizeForEvidence('\u2018嗨\u2019')).toBe("'嗨'");
  });

  it('双弯引号 U+201C/U+201D 必须真正映射为直双引号', () => {
    expect(normalizeForEvidence('\u201C你好\u201D')).toBe('"你好"');
  });

  it('英文撇号 It\u2019s 归一为 It\'s', () => {
    expect(normalizeForEvidence('It\u2019s')).toBe("It's");
  });

  it('旧实现的 no-op 写法会留下弯引号，新实现不会', () => {
    // 旧版源码把替换目标写成了直引号自身（编码损坏），四条 replace 全部是 no-op：
    const legacyNoOp = '\u2018嗨\u2019'.replace(/'/g, "'").replace(/'/g, "'");
    expect(legacyNoOp).toContain('\u2018');
    expect(legacyNoOp).toContain('\u2019');

    // 新实现真正完成映射：
    expect(normalizeForEvidence('\u2018嗨\u2019')).not.toContain('\u2018');
    expect(normalizeForEvidence('\u2018嗨\u2019')).not.toContain('\u2019');
    expect(normalizeForEvidence('\u201C你好\u201D')).not.toContain('\u201C');
    expect(normalizeForEvidence('\u201C你好\u201D')).not.toContain('\u201D');
  });
});

describe('normalizeForEvidence -- 归一化规则', () => {
  it('NFKC：全角字母 / 数字 / 标点转半角', () => {
    expect(normalizeForEvidence('ＡＢＣ１２３')).toBe('ABC123');
    expect(normalizeForEvidence('！？：；（）')).toBe('!?:;()');
  });

  it('中文标点统一为 ASCII', () => {
    expect(normalizeForEvidence('你好，世界。')).toBe('你好,世界.');
    expect(normalizeForEvidence('甲、乙')).toBe('甲,乙');
    expect(normalizeForEvidence('甲；乙：丙？丁！')).toBe('甲;乙:丙?丁!');
    expect(normalizeForEvidence('（甲）')).toBe('(甲)');
    expect(normalizeForEvidence('【注】')).toBe('[注]');
  });

  it('书名号 / 直角引号统一为双引号', () => {
    expect(normalizeForEvidence('\u300A论语\u300B')).toBe('"论语"');
    expect(normalizeForEvidence('\u300C引\u300D')).toBe('"引"');
    expect(normalizeForEvidence('\u300E引\u300F')).toBe('"引"');
  });

  it('连字符 / 破折号族统一为 ASCII 连字符', () => {
    const mixed =
      'a\u2010b\u2011c\u2012d\u2013e\u2014f\u2015g\u2212h\uFE58i\uFE63j\uFF0Dk';
    expect(normalizeForEvidence(mixed)).toBe('a-b-c-d-e-f-g-h-i-j-k');
    expect(normalizeForEvidence('破折号\u2014\u2014结束')).toBe('破折号--结束');
  });

  it('省略号统一为三个点', () => {
    expect(normalizeForEvidence('等等\u2026')).toBe('等等...');
    expect(normalizeForEvidence('等等\u2026\u2026')).toBe('等等...');
    expect(normalizeForEvidence('等等...')).toBe('等等...');
    expect(normalizeForEvidence('等等。。')).toBe('等等...');
  });

  it('折叠全部空白（含换行 / 制表 / NBSP / 全角空格 / 窄空格）并 trim', () => {
    expect(normalizeForEvidence('  a \t\n b \u3000 c \u00A0 d \u2003 e  ')).toBe(
      'a b c d e',
    );
    expect(normalizeForEvidence('a\u202Fb\u205Fc\u1680d')).toBe('a b c d');
    expect(normalizeForEvidence('\uFEFF a')).toBe('a');
  });

  it('不删除标点，不改变字母与汉字本身', () => {
    expect(normalizeForEvidence('Hello, 世界!')).toBe('Hello, 世界!');
    expect(normalizeForEvidence('a-b')).toBe('a-b');
  });
});

describe('verifyEvidenceQuote', () => {
  it('弯引号引文与直引号原文互相命中', () => {
    const source = '他说："这是原文"，还提到 It\'s fine。';
    expect(verifyEvidenceQuote('\u201C这是原文\u201D', source).verified).toBe(true);
    expect(verifyEvidenceQuote('"这是原文"', source).verified).toBe(true);
  });

  it('直引号引文与弯引号原文互相命中', () => {
    const source = '原文说\u201C你好\u201D，还提到 It\u2019s fine。';
    expect(verifyEvidenceQuote('"你好"', source).verified).toBe(true);
    expect(verifyEvidenceQuote("It's", source).verified).toBe(true);
    expect(verifyEvidenceQuote('It\u2019s', "It's fine").verified).toBe(true);
  });

  it('命中时返回正确的 matchIndex 与 matchedText', () => {
    const result = verifyEvidenceQuote('world', 'hello world, again');
    expect(result.verified).toBe(true);
    expect(result.reason).toBe('matched');
    expect(result.normalizedQuote).toBe('world');
    expect(result.normalizedText).toBe('hello world, again');
    expect(result.matchIndex).toBe(6);
    expect(result.matchedText).toBe('world');
  });

  it('matchedText 是归一化文本中的实际片段', () => {
    const result = verifyEvidenceQuote('\u201C你好\u201D', '他说\u201C你好\u201D');
    expect(result.normalizedQuote).toBe('"你好"');
    expect(result.normalizedText).toBe('他说"你好"');
    expect(result.matchIndex).toBe(2);
    expect(result.matchedText).toBe('"你好"');
  });

  it('未命中时 reason 为 not_found', () => {
    const result = verifyEvidenceQuote('不存在', 'hello world');
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('not_found');
    expect(result.matchIndex).toBe(-1);
    expect(result.matchedText).toBeNull();
  });

  it('空引文与仅空白引文一律 empty_quote，绝不视为命中', () => {
    for (const empty of ['', '   ', '\u3000\n\t']) {
      const result = verifyEvidenceQuote(empty, 'hello world');
      expect(result.verified).toBe(false);
      expect(result.reason).toBe('empty_quote');
      expect(result.normalizedQuote).toBe('');
      expect(result.matchIndex).toBe(-1);
      expect(result.matchedText).toBeNull();
    }
  });

  it('hasVerifiedEvidenceQuote 只是命中与否的封装', () => {
    expect(hasVerifiedEvidenceQuote('world', 'hello world')).toBe(true);
    expect(hasVerifiedEvidenceQuote('world', 'hello there')).toBe(false);
    expect(hasVerifiedEvidenceQuote('', 'hello world')).toBe(false);
  });
});

describe('alignQuestionToLocalBook -- 完整包直通', () => {
  it('locator 有效且引文命中 → direct，返回原 locator 且不扫描', async () => {
    const locator: EvidenceLocator = { chapterIndex: 1, paragraphIndex: 1 };
    // 提示章是 0（扫描会先命中第一章第二段），但直通必须直接返回原 locator。
    const question: AlignableQuestion = {
      id: 'q-direct',
      evidenceQuote: '第二段',
      chapterIndex: 0,
      evidenceLocator: locator,
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result).toEqual({
      id: 'q-direct',
      status: 'direct',
      locator: { chapterIndex: 1, paragraphIndex: 1 },
      matchedParagraphSpan: 1,
    });
    expect(result.locator).toBe(locator);
  });

  it('locator 章节不存在 → 回退扫描重新定位', async () => {
    const question: AlignableQuestion = {
      id: 'q-loc-chapter',
      evidenceQuote: '第一章第二段',
      evidenceLocator: { chapterIndex: 99, paragraphIndex: 0 },
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result.status).toBe('aligned');
    expect(result.locator).toEqual({ chapterIndex: 0, paragraphIndex: 1 });
    expect(result.matchedParagraphSpan).toBe(1);
  });

  it('locator 段落越界 → 回退扫描重新定位', async () => {
    const question: AlignableQuestion = {
      id: 'q-loc-oob',
      evidenceQuote: '第一章第二段',
      chapterIndex: 0,
      evidenceLocator: { chapterIndex: 0, paragraphIndex: 99 },
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result.status).toBe('aligned');
    expect(result.locator).toEqual({ chapterIndex: 0, paragraphIndex: 1 });
    expect(result.matchedParagraphSpan).toBe(1);
  });

  it('locator 有效但引文不符 → 回退扫描重新定位', async () => {
    const question: AlignableQuestion = {
      id: 'q-loc-mismatch',
      evidenceQuote: '第二章第三段',
      chapterIndex: 0,
      evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result.status).toBe('aligned');
    expect(result.locator).toEqual({ chapterIndex: 1, paragraphIndex: 2 });
    expect(result.matchedParagraphSpan).toBe(1);
  });

  it('locator 为 null 时走扫描', async () => {
    const question: AlignableQuestion = {
      id: 'q-loc-null',
      evidenceQuote: '第二章第二段',
      chapterIndex: 1,
      evidenceLocator: null,
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result.status).toBe('aligned');
    expect(result.locator).toEqual({ chapterIndex: 1, paragraphIndex: 1 });
  });
});

describe('alignQuestionToLocalBook -- 纯题包扫描', () => {
  it('单段精确落点 → aligned + span 1', async () => {
    const question: AlignableQuestion = {
      id: 'q-single',
      evidenceQuote: '第二章第二段',
      chapterIndex: 1,
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result).toEqual({
      id: 'q-single',
      status: 'aligned',
      locator: { chapterIndex: 1, paragraphIndex: 1 },
      matchedParagraphSpan: 1,
    });
  });

  it('EPUB 拆段导致引文跨相邻两段 → span 2，落点取起始段', async () => {
    const split: readonly LocalBookChapter[] = [
      chapter(
        0,
        '拆段章',
        'The lighthouse keeper said',
        'the door was open.',
        'Unrelated paragraph.',
      ),
    ];
    const question: AlignableQuestion = {
      id: 'q-span2',
      evidenceQuote: 'The lighthouse keeper said the door was open.',
      chapterIndex: 0,
    };
    const result = await alignQuestionToLocalBook(question, split);
    expect(result).toEqual({
      id: 'q-span2',
      status: 'aligned',
      locator: { chapterIndex: 0, paragraphIndex: 0 },
      matchedParagraphSpan: 2,
    });
  });

  it('引文在提示章之后的其他章 → 跨章扫描命中', async () => {
    const question: AlignableQuestion = {
      id: 'q-cross',
      evidenceQuote: '第二章第三段',
      chapterIndex: 0,
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result.status).toBe('aligned');
    expect(result.locator).toEqual({ chapterIndex: 1, paragraphIndex: 2 });
    expect(result.matchedParagraphSpan).toBe(1);
  });

  it('提示章优先：同一引文在多章出现时命中提示章', async () => {
    const duplicated: readonly LocalBookChapter[] = [
      chapter(0, 'A', '重复引文在第一章。'),
      chapter(1, 'B', '重复引文在第二章。'),
    ];
    const question: AlignableQuestion = {
      id: 'q-hint-first',
      evidenceQuote: '重复引文',
      chapterIndex: 1,
    };
    const result = await alignQuestionToLocalBook(question, duplicated);
    expect(result.locator).toEqual({ chapterIndex: 1, paragraphIndex: 0 });
  });

  it('重复的 chapter.index 先去重（保留第一个）', async () => {
    const duplicated: readonly LocalBookChapter[] = [
      chapter(0, 'first', '无。'),
      chapter(0, 'second', '目标引文。'),
    ];
    const question: AlignableQuestion = { id: 'q-dup', evidenceQuote: '目标引文' };
    const result = await alignQuestionToLocalBook(question, duplicated);
    expect(result.status).toBe('unmatched');
    expect(result.locator).toBeNull();
  });

  it('提示章无效但引文存在 → 仍按数组顺序命中', async () => {
    const question: AlignableQuestion = {
      id: 'q-bad-hint-hit',
      evidenceQuote: '第二章第一段',
      chapterIndex: 99,
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result.status).toBe('aligned');
    expect(result.locator).toEqual({ chapterIndex: 1, paragraphIndex: 0 });
  });

  it('提示章有效但无精确命中 → chapter_fallback 且 paragraphIndex 为 0', async () => {
    const question: AlignableQuestion = {
      id: 'q-fallback',
      evidenceQuote: '完全不存在的内容',
      chapterIndex: 1,
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result).toEqual({
      id: 'q-fallback',
      status: 'chapter_fallback',
      locator: { chapterIndex: 1, paragraphIndex: 0 },
      matchedParagraphSpan: 0,
    });
  });

  it('提示章无效且无精确命中 → unmatched', async () => {
    const question: AlignableQuestion = {
      id: 'q-unmatched',
      evidenceQuote: '完全不存在的内容',
      chapterIndex: 99,
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result).toEqual({
      id: 'q-unmatched',
      status: 'unmatched',
      locator: null,
      matchedParagraphSpan: 0,
    });
  });

  it('无提示章且无精确命中 → unmatched', async () => {
    const question: AlignableQuestion = {
      id: 'q-no-hint',
      evidenceQuote: '完全不存在的内容',
    };
    const result = await alignQuestionToLocalBook(question, CHAPTERS);
    expect(result.status).toBe('unmatched');
    expect(result.locator).toBeNull();
    expect(result.matchedParagraphSpan).toBe(0);
  });

  it('空引文直接降级，不扫描任何段落', async () => {
    const exploding: readonly LocalBookChapter[] = [
      {
        index: 0,
        title: '不应被扫描',
        get paragraphs(): readonly string[] {
          throw new Error('空引文不应触发扫描');
        },
      },
    ];

    const withHint = await alignQuestionToLocalBook(
      { id: 'q-empty-hint', evidenceQuote: '   ', chapterIndex: 0 },
      exploding,
    );
    expect(withHint).toEqual({
      id: 'q-empty-hint',
      status: 'chapter_fallback',
      locator: { chapterIndex: 0, paragraphIndex: 0 },
      matchedParagraphSpan: 0,
    });

    const withoutHint = await alignQuestionToLocalBook(
      { id: 'q-empty', evidenceQuote: '' },
      exploding,
    );
    expect(withoutHint.status).toBe('unmatched');
    expect(withoutHint.locator).toBeNull();
  });

  it('不修改入参', async () => {
    const snapshot = JSON.stringify(CHAPTERS);
    await alignQuestionToLocalBook(
      { id: 'q-pure', evidenceQuote: '第二章第二段', chapterIndex: 0 },
      CHAPTERS,
    );
    expect(JSON.stringify(CHAPTERS)).toBe(snapshot);
  });
});

describe('alignQuestionToLocalBook -- 取消与参数校验', () => {
  it('signal 已 aborted 时立即 reject EvidenceAlignmentAbortedError', async () => {
    const controller = new AbortController();
    controller.abort();
    const question: AlignableQuestion = {
      id: 'q-abort',
      evidenceQuote: '第二章第二段',
      chapterIndex: 1,
    };

    await expect(
      alignQuestionToLocalBook(question, CHAPTERS, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(EvidenceAlignmentAbortedError);

    const error = await alignQuestionToLocalBook(question, CHAPTERS, {
      signal: controller.signal,
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(EvidenceAlignmentAbortedError);
    expect((error as EvidenceAlignmentAbortedError).name).toBe('AbortError');
    expect((error as EvidenceAlignmentAbortedError).message).toBe('证据对齐已取消');
  });

  it('扫描进行中（让出后）abort 也 reject', async () => {
    const controller = new AbortController();
    const big = chapter(
      0,
      '大章',
      ...Array.from({ length: 400 }, (_unused, i) => `第${i}段内容。`),
    );
    const promise = alignQuestionToLocalBook(
      { id: 'q-abort-mid', evidenceQuote: '完全不存在的引文', chapterIndex: 0 },
      [big],
      { signal: controller.signal, yieldEveryParagraphs: 1 },
    );
    // 首个 yield 已在同步阶段注册，这里注册的 abort 一定落在其后的让出点。
    setTimeout(() => {
      controller.abort();
    }, 0);

    await expect(promise).rejects.toBeInstanceOf(EvidenceAlignmentAbortedError);
  });

  it('yieldEveryParagraphs 非正整数抛 RangeError', async () => {
    const question: AlignableQuestion = {
      id: 'q-range',
      evidenceQuote: '第二章第二段',
      chapterIndex: 1,
    };
    for (const invalid of [0, -1, 1.5, Number.NaN]) {
      await expect(
        alignQuestionToLocalBook(question, CHAPTERS, { yieldEveryParagraphs: invalid }),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('宿主 setTimeout 缺失时安全退化为微任务（扫描仍正确完成）', async () => {
    // 惰性读取的意义：模块加载后置空全局定时器也必须走到退化分支。
    vi.stubGlobal('setTimeout', undefined);
    try {
      const question: AlignableQuestion = {
        id: 'q-no-timer',
        evidenceQuote: '第二章第三段',
        chapterIndex: 1,
      };
      // yieldEveryParagraphs: 1 → 每扫一段就让出一次，必然走进退化分支。
      const alignment = await alignQuestionToLocalBook(
        question,
        [
          chapter(0, '小章', '无关内容。'),
          chapter(1, '第二章', '第二章第一段。', '第二章第二段。', '第二章第三段。'),
        ],
        { yieldEveryParagraphs: 1 },
      );
      expect(alignment.status).toBe('aligned');
      expect(alignment.locator).toEqual({ chapterIndex: 1, paragraphIndex: 2 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('宿主 setTimeout 缺失时退化分支同样响应取消（让出后检查 aborted）', async () => {
    vi.stubGlobal('setTimeout', undefined);
    try {
      const big = chapter(
        0,
        '大章',
        ...Array.from({ length: 30 }, (_unused, i) => `第${i}段内容。`),
      );
      // 前几次 aborted 检查放行，让扫描真实走到「让出」这一步后再置位取消。
      let checks = 0;
      const signal = {
        get aborted() {
          checks += 1;
          return checks >= 5;
        },
      };
      const promise = alignQuestionToLocalBook(
        { id: 'q-no-timer-abort', evidenceQuote: '不存在的引文', chapterIndex: 0 },
        [big],
        { signal, yieldEveryParagraphs: 1 },
      );
      await expect(promise).rejects.toBeInstanceOf(EvidenceAlignmentAbortedError);
      expect(checks).toBeGreaterThanOrEqual(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('alignQuestionsToLocalBook -- 批量', () => {
  const questions: readonly AlignableQuestion[] = [
    {
      id: 'a',
      evidenceQuote: '第二段',
      chapterIndex: 0,
      evidenceLocator: { chapterIndex: 1, paragraphIndex: 1 },
    },
    { id: 'b', evidenceQuote: '第二章第三段', chapterIndex: 0 },
    { id: 'c', evidenceQuote: '完全不存在的内容', chapterIndex: 1 },
    { id: 'd', evidenceQuote: '完全不存在的内容', chapterIndex: 99 },
  ];

  it('返回与输入同序的结果与正确 stats', async () => {
    const result = await alignQuestionsToLocalBook(questions, CHAPTERS);
    expect(result.results.map((item) => item.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(result.results.map((item) => item.status)).toEqual([
      'direct',
      'aligned',
      'chapter_fallback',
      'unmatched',
    ]);
    expect(result.stats).toEqual({
      direct: 1,
      aligned: 1,
      chapterFallback: 1,
      unmatched: 1,
    });
  });

  it('空题包返回空结果与全零 stats', async () => {
    const result = await alignQuestionsToLocalBook([], CHAPTERS);
    expect(result.results).toEqual([]);
    expect(result.stats).toEqual({
      direct: 0,
      aligned: 0,
      chapterFallback: 0,
      unmatched: 0,
    });
  });

  it('批量中途 abort 整体中止并向上抛', async () => {
    const controller = new AbortController();
    const big = chapter(
      0,
      '大章',
      ...Array.from({ length: 400 }, (_unused, i) => `第${i}段内容。`),
    );
    const promise = alignQuestionsToLocalBook(
      [{ id: 'x', evidenceQuote: '完全不存在的引文', chapterIndex: 0 }],
      [big],
      { signal: controller.signal, yieldEveryParagraphs: 1 },
    );
    setTimeout(() => {
      controller.abort();
    }, 0);

    await expect(promise).rejects.toBeInstanceOf(EvidenceAlignmentAbortedError);
  });
});
