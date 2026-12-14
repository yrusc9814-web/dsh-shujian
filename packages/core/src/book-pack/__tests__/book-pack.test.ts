import { describe, expect, it } from 'vitest';

import {
  BOOK_PACK_UPGRADE_ERROR_CODE_MAP,
  BookPackUpgradeError,
  computeChapterHash,
  computeQuestionHash,
  normalizeTextForHash,
  parseAndNormalizeBookPack,
  planBookPackUpgrade,
  type BookPack,
  type UpgradeableBookPack,
} from '../index';
import { getErrorCopy } from '../../copy';

const HEX_64 = /^[0-9a-f]{64}$/;

/** 文学模：完整书包，含章节、知识卡、灵感、角色扮演。 */
function literaryPackRaw(): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    packId: 'pack-literary-001',
    packVersion: 1,
    book: {
      title: '  《长夜行》  ',
      author: '沈既白',
      kind: 'literary',
      subtitle: '一部关于记忆的小说',
      summary: '在废墟上重建记忆的人。',
      cover: { hue: 'cobalt', motif: 'compass_star' },
    },
    chapters: [
      {
        id: 'ch-1',
        index: 0,
        title: '第一章 雪',
        paragraphs: ['雪落在废墟上。', '他点燃了最后一根火柴。'],
      },
      {
        id: 'ch-2',
        index: 1,
        title: '第二章 灯',
        paragraphs: ['灯亮起来的时候，天还没有黑。'],
        contentHash: 'stale-external-hash',
      },
    ],
    knowledgeCards: [
      {
        id: 'card-1',
        title: '记忆的不可靠性',
        frontTrigger: '当叙述者自相矛盾时',
        backInsight: '不可靠叙述本身就是主题。',
        commonPitfall: '把叙述者的话当成事实。',
        actionStep: '标出两处矛盾。',
        chapterIndex: 0,
        evidenceQuote: '雪落在废墟上。',
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        relatedQuestionIds: ['q-1'],
      },
    ],
    questions: [
      {
        id: 'q-1',
        type: 'single_choice',
        prompt: '叙述者第一次点灯的时间是？',
        options: ['天黑前', '天黑后'],
        correctOptionIndex: 0,
        referenceAnswer: '天黑前',
        explanation: '原文写「天还没有黑」。',
        evidenceQuote: '灯亮起来的时候，天还没有黑。',
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 0 },
      },
      {
        id: 'q-2',
        type: 'true_false',
        prompt: '火柴是最后一根。',
        correctAnswer: true,
        referenceAnswer: '是',
        explanation: '原文写「最后一根火柴」。',
        evidenceQuote: '他点燃了最后一根火柴。',
        contentHash: 'mismatched-external-hash',
      },
      {
        id: 'q-3',
        type: 'subjective',
        prompt: '雪在这部小说里意味着什么？',
        referenceAnswer: '记忆的覆盖与遗忘。',
        explanation: '雪覆盖废墟，象征遗忘。',
        evidenceQuote: '雪落在废墟上。',
        rubric: ['点出覆盖意象', '联系记忆主题'],
      },
    ],
    inspirations: [
      {
        id: 'ins-1',
        quote: '雪落在废墟上。',
        note: '开场意象。',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
    ],
    roleplayScenarios: [
      {
        id: 'rp-1',
        title: '与叙述者对质',
        context: '你怀疑他隐瞒了灯的来历。',
        opponentOpening: '你为什么关心那盏灯？',
        goal: '让他承认灯的来历。',
        rubric: ['不落入指责', '引用原文'],
        relatedCardId: 'card-1',
      },
    ],
  };
}

/** 方法论模：纯题包，省略 chapters / knowledgeCards / inspirations / roleplayScenarios。 */
function methodologyPackRaw(): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    packId: 'pack-method-001',
    packVersion: 3,
    book: {
      title: '《提问的技艺》',
      author: '林一苇',
      kind: 'methodology',
    },
    questions: [
      {
        id: 'mq-1',
        type: 'single_choice',
        prompt: '开放式提问的标志是？',
        options: ['可以用是/否回答', '无法用是/否回答'],
        correctOptionIndex: 1,
        referenceAnswer: '无法用是/否回答',
        explanation: '开放式提问要求展开。',
        evidenceQuote: '开放式提问要求对方展开。',
      },
    ],
  };
}

/** 一个只含题目的最小合法书包，便于逐条构造非法结构。 */
function minimalPackRaw(): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    packId: 'pack-min',
    packVersion: 1,
    book: { title: '书', author: '作者', kind: 'methodology' },
    questions: [
      {
        id: 'q-1',
        type: 'single_choice',
        prompt: '题干',
        options: ['甲', '乙'],
        correctOptionIndex: 0,
        referenceAnswer: '甲',
        explanation: '解析',
        evidenceQuote: '引文',
      },
    ],
  };
}

function upgradeable(
  packId: string,
  packVersion: number,
  questions: ReadonlyArray<{ id: string; contentHash?: string }>,
  chapters?: ReadonlyArray<{ id: string; contentHash?: string }>,
): UpgradeableBookPack {
  return chapters === undefined
    ? { packId, packVersion, questions }
    : { packId, packVersion, questions, chapters };
}

describe('schema 合法导入', () => {
  it('文学模完整书包合法，且默认值补全', () => {
    const raw = literaryPackRaw();
    delete raw['knowledgeCards'];
    delete raw['inspirations'];
    delete raw['roleplayScenarios'];

    const { pack, warnings } = parseAndNormalizeBookPack(raw);

    expect(pack.schemaVersion).toBe('1.0');
    expect(pack.book.kind).toBe('literary');
    // trim 后写回
    expect(pack.book.title).toBe('《长夜行》');
    expect(pack.book.cover?.hue).toBe('cobalt');
    expect(pack.book.cover?.motif).toBe('compass_star');
    expect(pack.knowledgeCards).toEqual([]);
    expect(pack.inspirations).toEqual([]);
    expect(pack.roleplayScenarios).toEqual([]);
    expect(pack.chapters).toHaveLength(2);
    // ch-2 与 q-2 都带了不一致的外部哈希
    expect(warnings).toHaveLength(2);
  });

  it('文学模带齐全部可选字段时原样保留', () => {
    const { pack } = parseAndNormalizeBookPack(literaryPackRaw());

    expect(pack.knowledgeCards).toHaveLength(1);
    expect(pack.knowledgeCards[0]?.evidenceLocator).toEqual({
      chapterIndex: 0,
      paragraphIndex: 0,
    });
    expect(pack.knowledgeCards[0]?.relatedQuestionIds).toEqual(['q-1']);
    expect(pack.inspirations).toHaveLength(1);
    expect(pack.roleplayScenarios).toHaveLength(1);
    expect(pack.roleplayScenarios[0]?.relatedCardId).toBe('card-1');
    expect(pack.questions).toHaveLength(3);
    expect(pack.questions[2]?.type).toBe('subjective');
  });

  it('方法论模纯题包合法：chapters 为 undefined，其余默认空数组', () => {
    const { pack, warnings } = parseAndNormalizeBookPack(methodologyPackRaw());

    expect(pack.book.kind).toBe('methodology');
    expect(pack.chapters).toBeUndefined();
    expect(pack.knowledgeCards).toEqual([]);
    expect(pack.inspirations).toEqual([]);
    expect(pack.roleplayScenarios).toEqual([]);
    expect(pack.questions).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('questions 允许为空数组', () => {
    const raw = minimalPackRaw();
    raw['questions'] = [];

    const { pack } = parseAndNormalizeBookPack(raw);

    expect(pack.questions).toEqual([]);
  });
});

describe('contentHash 一律现算', () => {
  it('缺失 contentHash 时自动现算，且与 compute*Hash 一致', () => {
    const { pack } = parseAndNormalizeBookPack(literaryPackRaw());

    const first = pack.chapters?.[0];
    expect(first?.contentHash).toMatch(HEX_64);
    expect(first?.contentHash).toBe(computeChapterHash(first?.title ?? '', first?.paragraphs ?? []));

    const single = pack.questions[0];
    expect(single?.contentHash).toMatch(HEX_64);
    expect(single?.contentHash).toBe(
      computeQuestionHash({
        prompt: single?.prompt ?? '',
        options: single?.type === 'single_choice' ? single.options : undefined,
        referenceAnswer: single?.referenceAnswer ?? '',
        // parseAndNormalizeBookPack 现在全量携带判分字段，这里对齐同一口径。
        type: single?.type,
        correctOptionIndex: single?.type === 'single_choice' ? single.correctOptionIndex : undefined,
        correctAnswer: single?.type === 'true_false' ? single.correctAnswer : undefined,
        rubric: single?.type === 'subjective' ? single.rubric : undefined,
      }),
    );

    for (const question of pack.questions) {
      expect(question.contentHash).toMatch(HEX_64);
    }
  });

  it('外部哈希不一致只告警不阻断，输出仍用现算值', () => {
    const { pack, warnings } = parseAndNormalizeBookPack(literaryPackRaw());

    expect(warnings).toHaveLength(2);

    const chapterWarning = warnings[0];
    expect(chapterWarning?.kind).toBe('chapter');
    expect(chapterWarning?.id).toBe('ch-2');
    expect(chapterWarning?.providedHash).toBe('stale-external-hash');
    expect(chapterWarning?.computedHash).toBe(pack.chapters?.[1]?.contentHash);
    expect(chapterWarning?.message).toContain('ch-2');

    const questionWarning = warnings[1];
    expect(questionWarning?.kind).toBe('question');
    expect(questionWarning?.id).toBe('q-2');
    expect(questionWarning?.providedHash).toBe('mismatched-external-hash');
    expect(questionWarning?.computedHash).toBe(pack.questions[1]?.contentHash);
    expect(questionWarning?.message).toContain('q-2');

    expect(pack.chapters?.[1]?.contentHash).toMatch(HEX_64);
    expect(pack.questions[1]?.contentHash).toMatch(HEX_64);
  });

  it('外部哈希一致时不告警', () => {
    const base = literaryPackRaw();
    const firstPass = parseAndNormalizeBookPack(base).pack;

    const raw = literaryPackRaw();
    raw['chapters'] = firstPass.chapters;
    raw['questions'] = firstPass.questions;

    const { warnings } = parseAndNormalizeBookPack(raw);

    expect(warnings).toEqual([]);
  });

  it('仅有判分字段变化（外部哈希仍为旧三元哈希）时触发 warning', () => {
    // 先用老口径（不带判分字段）算出三元哈希，模拟「旧版本书包外部哈希」。
    const base = minimalPackRaw();
    const legacyHash = computeQuestionHash({
      prompt: '题干',
      options: ['甲', '乙'],
      referenceAnswer: '甲',
    });
    (base['questions'] as Record<string, unknown>[])[0]!['contentHash'] = legacyHash;

    // 书包本身未变，但现算哈希现在携带判分字段（type + correctOptionIndex），
    // 与旧三元哈希不一致 → 告警（不阻断）。
    const firstPass = parseAndNormalizeBookPack(base);
    expect(firstPass.warnings).toHaveLength(1);
    expect(firstPass.warnings[0]?.kind).toBe('question');
    expect(firstPass.warnings[0]?.id).toBe('q-1');
    expect(firstPass.warnings[0]?.providedHash).toBe(legacyHash);

    // 用现算哈希写回后再次解析 → 不再告警（判分字段未变时哈希稳定）。
    const raw = minimalPackRaw();
    (raw['questions'] as Record<string, unknown>[])[0]!['contentHash'] =
      firstPass.pack.questions[0]?.contentHash;
    const secondPass = parseAndNormalizeBookPack(raw);
    expect(secondPass.warnings).toEqual([]);
    expect(secondPass.pack.questions[0]?.contentHash).toBe(
      firstPass.pack.questions[0]?.contentHash,
    );
  });

  it('判断题 correctAnswer / 主观题 rubric 变化时 contentHash 必然变化', () => {
    // 判断题：仅翻转 correctAnswer，contentHash 必然变化。
    const tfBase = {
      ...minimalPackRaw(),
      questions: [
        {
          id: 'q-1',
          type: 'true_false',
          prompt: '题干',
          referenceAnswer: '正确',
          explanation: '解析',
          evidenceQuote: '引文',
          correctAnswer: true,
        },
      ],
    };
    const tfTrue = parseAndNormalizeBookPack(tfBase).pack.questions[0]?.contentHash;
    (tfBase.questions as Record<string, unknown>[])[0]!['correctAnswer'] = false;
    const tfFalse = parseAndNormalizeBookPack(tfBase).pack.questions[0]?.contentHash;
    expect(tfTrue).not.toBe(tfFalse);

    // 主观题：仅改 rubric 一项，contentHash 必然变化。
    const subBase = {
      ...minimalPackRaw(),
      questions: [
        {
          id: 'q-1',
          type: 'subjective',
          prompt: '题干',
          referenceAnswer: '参考',
          explanation: '解析',
          evidenceQuote: '引文',
          rubric: ['要点一', '要点二'],
        },
      ],
    };
    const subA = parseAndNormalizeBookPack(subBase).pack.questions[0]?.contentHash;
    (subBase.questions as Record<string, unknown>[])[0]!['rubric'] = ['要点一', '要点三'];
    const subB = parseAndNormalizeBookPack(subBase).pack.questions[0]?.contentHash;
    expect(subA).not.toBe(subB);
    // rubric 顺序颠倒同样必然变化。
    (subBase.questions as Record<string, unknown>[])[0]!['rubric'] = ['要点二', '要点一'];
    const subSwapped = parseAndNormalizeBookPack(subBase).pack.questions[0]?.contentHash;
    expect(subA).not.toBe(subSwapped);
  });
});

describe('normalizeTextForHash 归一化', () => {
  it('换行统一：CRLF / CR 与 LF 等价', () => {
    expect(normalizeTextForHash('第一行\r\n第二行')).toBe('第一行\n第二行');
    expect(normalizeTextForHash('第一行\r第二行')).toBe('第一行\n第二行');
    expect(normalizeTextForHash('第一行\n第二行')).toBe('第一行\n第二行');
  });

  it('连续水平空白折叠为单个空格，换行不被折叠', () => {
    expect(normalizeTextForHash('甲  \t 乙')).toBe('甲 乙');
    expect(normalizeTextForHash('甲\u00a0\u3000乙')).toBe('甲 乙');
    expect(normalizeTextForHash('  甲\n乙  ')).toBe('甲\n乙');
  });

  it('NFKC 归一：全角字母数字与半角等价', () => {
    expect(normalizeTextForHash('ＡＢＣ１２３')).toBe('ABC123');
  });
});

describe('章节哈希', () => {
  it('同一内容拆段 / 合段，哈希必然不同', () => {
    const merged = computeChapterHash('第一章', ['雪落在废墟上。他点燃了最后一根火柴。']);
    const split = computeChapterHash('第一章', ['雪落在废墟上。', '他点燃了最后一根火柴。']);

    expect(merged).not.toBe(split);
    expect(merged).toMatch(HEX_64);
    expect(split).toMatch(HEX_64);
  });

  it('标题与段落的边界不可混淆', () => {
    const a = computeChapterHash('甲乙', ['丙']);
    const b = computeChapterHash('甲', ['乙丙']);

    expect(a).not.toBe(b);
  });

  it('标题 NFKC / 空白差异归一后哈希相同', () => {
    const plain = computeChapterHash('第一章 雪', ['雪落在废墟上。']);
    const noisy = computeChapterHash('  第一章\u3000\u3000雪  ', ['雪落在废墟上。\u00a0']);

    expect(noisy).toBe(plain);
  });

  it('CRLF 与 LF 哈希相同', () => {
    const crlf = computeChapterHash('第一章', ['第一行\r\n第二行']);
    const lf = computeChapterHash('第一章', ['第一行\n第二行']);

    expect(crlf).toBe(lf);
  });

  it('内容变化则哈希变化', () => {
    const a = computeChapterHash('第一章', ['雪落在废墟上。']);
    const b = computeChapterHash('第一章', ['雪落在废墟之下。']);

    expect(a).not.toBe(b);
  });
});

describe('题目哈希', () => {
  const base = {
    prompt: '叙述者第一次点灯的时间是？',
    options: ['天黑前', '天黑后'],
    referenceAnswer: '天黑前',
  };

  it('选项顺序变化哈希不同', () => {
    const swapped = computeQuestionHash({ ...base, options: ['天黑后', '天黑前'] });

    expect(swapped).not.toBe(computeQuestionHash(base));
  });

  it('选项内容变化哈希不同', () => {
    const changed = computeQuestionHash({ ...base, options: ['天黑前', '天亮后'] });

    expect(changed).not.toBe(computeQuestionHash(base));
  });

  it('选项缺省视为空数组，且与显式空数组一致', () => {
    const omitted = computeQuestionHash({
      prompt: '雪意味着什么？',
      referenceAnswer: '遗忘',
    });
    const explicit = computeQuestionHash({
      prompt: '雪意味着什么？',
      options: [],
      referenceAnswer: '遗忘',
    });

    expect(omitted).toBe(explicit);
    expect(omitted).toMatch(HEX_64);
  });

  it('选项与参考答案的边界不可混淆', () => {
    const a = computeQuestionHash({ prompt: 'p', options: ['甲'], referenceAnswer: '乙丙' });
    const b = computeQuestionHash({ prompt: 'p', options: ['甲乙'], referenceAnswer: '丙' });

    expect(a).not.toBe(b);
  });

  // ---- 判分字段（向后兼容扩展）----

  /**
   * 向后兼容锚点：该哈希在扩展前由旧实现（仅三元载荷）实测得出并写死，
   * 用于确保「老调用只传 prompt/options/referenceAnswer」时哈希逐字节不变。
   */
  const LEGACY_TRIPLE_HASH = '16b3bf71bcb84da9b1b0dfd15ffe919aafd6711a6624bf06cacf2ba1874f331e';

  it('老调用（仅三元载荷）哈希与改动前逐字节一致（固定真实值锚点）', () => {
    expect(computeQuestionHash(base)).toBe(LEGACY_TRIPLE_HASH);
    // options 缺省的老调用同样不漂移（判分字段判定不受影响）。
    expect(
      computeQuestionHash({ prompt: '雪意味着什么？', referenceAnswer: '遗忘' }),
    ).toBe(
      computeQuestionHash({ prompt: '雪意味着什么？', options: [], referenceAnswer: '遗忘' }),
    );
    // 显式传空判分字段集（全部 undefined）也不漂移。
    expect(
      computeQuestionHash({
        ...base,
        type: undefined,
        correctOptionIndex: undefined,
        correctAnswer: undefined,
        rubric: undefined,
      }),
    ).toBe(LEGACY_TRIPLE_HASH);
  });

  it('仅改判断题 correctAnswer（true / false）哈希必然变化', () => {
    const trueHash = computeQuestionHash({ ...base, type: 'true_false', correctAnswer: true });
    const falseHash = computeQuestionHash({ ...base, type: 'true_false', correctAnswer: false });

    expect(trueHash).not.toBe(falseHash);
    expect(trueHash).not.toBe(LEGACY_TRIPLE_HASH);
    // 真值未变时哈希稳定。
    expect(computeQuestionHash({ ...base, type: 'true_false', correctAnswer: true })).toBe(trueHash);
  });

  it('仅改单选 correctOptionIndex 哈希必然变化', () => {
    const index0 = computeQuestionHash({
      ...base,
      type: 'single_choice',
      correctOptionIndex: 0,
    });
    const index1 = computeQuestionHash({
      ...base,
      type: 'single_choice',
      correctOptionIndex: 1,
    });

    expect(index0).not.toBe(index1);
    expect(index0).not.toBe(LEGACY_TRIPLE_HASH);
    // 未变时哈希稳定。
    expect(
      computeQuestionHash({ ...base, type: 'single_choice', correctOptionIndex: 0 }),
    ).toBe(index0);
  });

  it('仅改主观题 rubric（含顺序变化）哈希必然变化；未变时稳定', () => {
    const rubricA = computeQuestionHash({
      ...base,
      type: 'subjective',
      rubric: ['要点一', '要点二'],
    });
    const rubricB = computeQuestionHash({
      ...base,
      type: 'subjective',
      rubric: ['要点一', '要点三'],
    });
    // rubric 顺序敏感：颠倒顺序哈希必然变化。
    const rubricSwapped = computeQuestionHash({
      ...base,
      type: 'subjective',
      rubric: ['要点二', '要点一'],
    });

    expect(rubricA).not.toBe(rubricB);
    expect(rubricA).not.toBe(rubricSwapped);
    expect(rubricA).not.toBe(LEGACY_TRIPLE_HASH);
    // rubric 归一化：空白 / NFKC 差异不改变哈希。
    expect(
      computeQuestionHash({
        ...base,
        type: 'subjective',
        rubric: ['  要点一\u3000', '要点二  '],
      }),
    ).toBe(rubricA);
    // 未变时哈希稳定。
    expect(
      computeQuestionHash({ ...base, type: 'subjective', rubric: ['要点一', '要点二'] }),
    ).toBe(rubricA);
  });

  it('判分字段与三元载荷的边界不可混淆（独立字段进入载荷）', () => {
    // referenceAnswer 恰好等于 JSON 化的判分段，也不可能与三元哈希撞车。
    const withType = computeQuestionHash({ ...base, type: 'true_false', correctAnswer: true });
    const tripleLookalike = computeQuestionHash({
      ...base,
      referenceAnswer: JSON.stringify([
        [normalizeTextForHash(base.prompt), base.options.map((o) => normalizeTextForHash(o)), normalizeTextForHash(base.referenceAnswer)],
        [['type', 'true_false'], ['correctAnswer', true]],
      ]),
    });

    expect(withType).not.toBe(tripleLookalike);
    // 判分字段组合不同则哈希不同。
    expect(withType).not.toBe(
      computeQuestionHash({ ...base, type: 'true_false', correctAnswer: false }),
    );
    expect(withType).not.toBe(computeQuestionHash({ ...base, type: 'subjective' }));
  });
});

describe('非法结构一律拒绝', () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly raw: unknown }> = [
    {
      name: '未知 schemaVersion',
      raw: { ...minimalPackRaw(), schemaVersion: '2.0' },
    },
    {
      name: '非法 book.kind',
      raw: {
        ...minimalPackRaw(),
        book: { title: '书', author: '作者', kind: 'poetry' },
      },
    },
    {
      name: '空 packId',
      raw: { ...minimalPackRaw(), packId: '   ' },
    },
    {
      name: 'packVersion 为 0',
      raw: { ...minimalPackRaw(), packVersion: 0 },
    },
    {
      name: 'packVersion 为 1.5',
      raw: { ...minimalPackRaw(), packVersion: 1.5 },
    },
    {
      name: 'packVersion 为字符串',
      raw: { ...minimalPackRaw(), packVersion: '1' },
    },
    {
      name: '单选题仅 1 个选项',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'single_choice',
            prompt: '题干',
            options: ['甲'],
            correctOptionIndex: 0,
            referenceAnswer: '甲',
            explanation: '解析',
            evidenceQuote: '引文',
          },
        ],
      },
    },
    {
      name: '选项为空字符串',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'single_choice',
            prompt: '题干',
            options: ['甲', '   '],
            correctOptionIndex: 0,
            referenceAnswer: '甲',
            explanation: '解析',
            evidenceQuote: '引文',
          },
        ],
      },
    },
    {
      name: 'correctOptionIndex 越界（等于 options.length）',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'single_choice',
            prompt: '题干',
            options: ['甲', '乙'],
            correctOptionIndex: 2,
            referenceAnswer: '甲',
            explanation: '解析',
            evidenceQuote: '引文',
          },
        ],
      },
    },
    {
      name: '题目缺 evidenceQuote',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'single_choice',
            prompt: '题干',
            options: ['甲', '乙'],
            correctOptionIndex: 0,
            referenceAnswer: '甲',
            explanation: '解析',
          },
        ],
      },
    },
    {
      name: 'evidenceQuote 为空串',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'single_choice',
            prompt: '题干',
            options: ['甲', '乙'],
            correctOptionIndex: 0,
            referenceAnswer: '甲',
            explanation: '解析',
            evidenceQuote: '  ',
          },
        ],
      },
    },
    {
      name: '重复 chapter.id',
      raw: {
        ...minimalPackRaw(),
        chapters: [
          { id: 'ch-1', index: 0, title: '一', paragraphs: ['甲'] },
          { id: 'ch-1', index: 1, title: '二', paragraphs: ['乙'] },
        ],
      },
    },
    {
      name: '重复 question.id',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'true_false',
            prompt: '题干',
            correctAnswer: true,
            referenceAnswer: '是',
            explanation: '解析',
            evidenceQuote: '引文',
          },
          {
            id: 'q-1',
            type: 'true_false',
            prompt: '题干二',
            correctAnswer: false,
            referenceAnswer: '否',
            explanation: '解析',
            evidenceQuote: '引文',
          },
        ],
      },
    },
    {
      name: '顶层未知字段',
      raw: { ...minimalPackRaw(), unexpectedField: true },
    },
    {
      name: 'true_false 缺 correctAnswer',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'true_false',
            prompt: '题干',
            referenceAnswer: '是',
            explanation: '解析',
            evidenceQuote: '引文',
          },
        ],
      },
    },
    {
      name: '未知题型',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'multiple_choice',
            prompt: '题干',
            referenceAnswer: '甲',
            explanation: '解析',
            evidenceQuote: '引文',
          },
        ],
      },
    },
    {
      name: '章节内未知字段',
      raw: {
        ...minimalPackRaw(),
        chapters: [{ id: 'ch-1', index: 0, title: '一', paragraphs: ['甲'], extra: 1 }],
      },
    },
    {
      name: 'packVersion 为负数',
      raw: { ...minimalPackRaw(), packVersion: -1 },
    },
    {
      name: 'chapterIndex 为负数',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'true_false',
            prompt: '题干',
            correctAnswer: true,
            referenceAnswer: '是',
            explanation: '解析',
            evidenceQuote: '引文',
            chapterIndex: -1,
          },
        ],
      },
    },
    {
      name: '封面 hue 非 Poster 枚举值（十六进制色值）',
      raw: {
        ...minimalPackRaw(),
        book: {
          title: '书',
          author: '作者',
          kind: 'methodology',
          cover: { hue: '#3A5BA0' },
        },
      },
    },
    {
      name: '封面 motif 非 Poster 枚举值',
      raw: {
        ...minimalPackRaw(),
        book: {
          title: '书',
          author: '作者',
          kind: 'methodology',
          cover: { motif: 'moon' },
        },
      },
    },
    {
      name: '封面 hue 为非字符串',
      raw: {
        ...minimalPackRaw(),
        book: {
          title: '书',
          author: '作者',
          kind: 'methodology',
          cover: { hue: 42 },
        },
      },
    },
    {
      name: '重复 chapter.index',
      raw: {
        ...minimalPackRaw(),
        chapters: [
          { id: 'ch-1', index: 0, title: '一', paragraphs: ['甲'] },
          { id: 'ch-2', index: 0, title: '二', paragraphs: ['乙'] },
        ],
      },
    },
    {
      name: '重复 knowledgeCard.id',
      raw: {
        ...minimalPackRaw(),
        knowledgeCards: [
          { id: 'card-1', title: '甲', frontTrigger: 'a', backInsight: 'b' },
          { id: 'card-1', title: '乙', frontTrigger: 'c', backInsight: 'd' },
        ],
      },
    },
    {
      name: '重复 inspiration.id',
      raw: {
        ...minimalPackRaw(),
        inspirations: [
          { id: 'ins-1', quote: '甲' },
          { id: 'ins-1', quote: '乙' },
        ],
      },
    },
    {
      name: '重复 roleplayScenario.id',
      raw: {
        ...minimalPackRaw(),
        roleplayScenarios: [
          {
            id: 'rp-1',
            title: '甲',
            context: 'a',
            opponentOpening: 'b',
            goal: 'c',
          },
          {
            id: 'rp-1',
            title: '乙',
            context: 'd',
            opponentOpening: 'e',
            goal: 'f',
          },
        ],
      },
    },
    {
      name: '主观题 rubric 为空数组',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'subjective',
            prompt: '题干',
            referenceAnswer: '答案',
            explanation: '解析',
            evidenceQuote: '引文',
            rubric: [],
          },
        ],
      },
    },
    {
      name: '主观题 rubric 含空白串',
      raw: {
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'subjective',
            prompt: '题干',
            referenceAnswer: '答案',
            explanation: '解析',
            evidenceQuote: '引文',
            rubric: ['点出意象', '   '],
          },
        ],
      },
    },
    {
      name: '角色扮演 rubric 为空数组',
      raw: {
        ...minimalPackRaw(),
        roleplayScenarios: [
          {
            id: 'rp-1',
            title: '甲',
            context: 'a',
            opponentOpening: 'b',
            goal: 'c',
            rubric: [],
          },
        ],
      },
    },
    {
      name: '角色扮演 rubric 含空串',
      raw: {
        ...minimalPackRaw(),
        roleplayScenarios: [
          {
            id: 'rp-1',
            title: '甲',
            context: 'a',
            opponentOpening: 'b',
            goal: 'c',
            rubric: [''],
          },
        ],
      },
    },
  ];

  for (const testCase of cases) {
    it(`拒绝：${testCase.name}`, () => {
      expect(() => parseAndNormalizeBookPack(testCase.raw)).toThrow();
    });
  }

  it('顶层未知字段的 issue 指向根路径', () => {
    let caught: unknown;
    try {
      parseAndNormalizeBookPack({ ...minimalPackRaw(), unexpectedField: true });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const issues = (caught as { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }> })
      .issues;
    expect(issues[0]?.path).toEqual([]);
  });

  it('correctOptionIndex 越界的 issue path 指向 correctOptionIndex', () => {
    let caught: unknown;
    try {
      parseAndNormalizeBookPack({
        ...minimalPackRaw(),
        questions: [
          {
            id: 'q-1',
            type: 'single_choice',
            prompt: '题干',
            options: ['甲', '乙'],
            correctOptionIndex: 2,
            referenceAnswer: '甲',
            explanation: '解析',
            evidenceQuote: '引文',
          },
        ],
      });
    } catch (error) {
      caught = error;
    }

    const issues = (caught as { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }> })
      .issues;
    expect(issues[0]?.path).toEqual(['questions', 0, 'correctOptionIndex']);
  });

  it('重复章节 index 的 issue path 指向 chapters[i].index', () => {
    let caught: unknown;
    try {
      parseAndNormalizeBookPack({
        ...minimalPackRaw(),
        chapters: [
          { id: 'ch-1', index: 0, title: '一', paragraphs: ['甲'] },
          { id: 'ch-2', index: 0, title: '二', paragraphs: ['乙'] },
        ],
      });
    } catch (error) {
      caught = error;
    }
    const issues = (
      caught as { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }
    ).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toEqual(['chapters', 1, 'index']);
    expect(issues[0]?.message).toContain('章节序号重复');
  });

  it('多表 id 重复的 issue path 指向各自数组下标', () => {
    let caught: unknown;
    try {
      parseAndNormalizeBookPack({
        ...minimalPackRaw(),
        knowledgeCards: [
          { id: 'card-1', title: '甲', frontTrigger: 'a', backInsight: 'b' },
          { id: 'card-1', title: '乙', frontTrigger: 'c', backInsight: 'd' },
        ],
        inspirations: [
          { id: 'ins-1', quote: '甲' },
          { id: 'ins-1', quote: '乙' },
        ],
        roleplayScenarios: [
          { id: 'rp-1', title: '甲', context: 'a', opponentOpening: 'b', goal: 'c' },
          { id: 'rp-1', title: '乙', context: 'd', opponentOpening: 'e', goal: 'f' },
        ],
      });
    } catch (error) {
      caught = error;
    }
    const issues = (
      caught as { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }
    ).issues;
    expect(issues.map((issue) => issue.path)).toEqual([
      ['knowledgeCards', 1, 'id'],
      ['inspirations', 1, 'id'],
      ['roleplayScenarios', 1, 'id'],
    ]);
    expect(issues.map((issue) => issue.message)).toEqual([
      '知识卡 id 重复：card-1',
      '灵感 id 重复：ins-1',
      '角色扮演情景 id 重复：rp-1',
    ]);
  });

  it('合法封面枚举值与合法 rubric 全部通过', () => {
    const raw = minimalPackRaw();
    raw['book'] = {
      title: '书',
      author: '作者',
      kind: 'literary',
      cover: { hue: 'night', motif: 'leaf_fan' },
    };
    raw['chapters'] = [
      { id: 'ch-1', index: 0, title: '一', paragraphs: ['甲'] },
      { id: 'ch-2', index: 1, title: '二', paragraphs: ['乙'] },
    ];
    raw['knowledgeCards'] = [
      { id: 'card-1', title: '甲', frontTrigger: 'a', backInsight: 'b' },
      { id: 'card-2', title: '乙', frontTrigger: 'c', backInsight: 'd' },
    ];
    raw['inspirations'] = [
      { id: 'ins-1', quote: '甲' },
      { id: 'ins-2', quote: '乙' },
    ];
    raw['roleplayScenarios'] = [
      {
        id: 'rp-1',
        title: '甲',
        context: 'a',
        opponentOpening: 'b',
        goal: 'c',
        rubric: ['可得分点'],
      },
    ];
    raw['questions'] = [
      {
        id: 'q-1',
        type: 'subjective',
        prompt: '题干',
        referenceAnswer: '答案',
        explanation: '解析',
        evidenceQuote: '引文',
      },
      {
        id: 'q-2',
        type: 'subjective',
        prompt: '题干二',
        referenceAnswer: '答案二',
        explanation: '解析二',
        evidenceQuote: '引文二',
        rubric: ['  可得分点  '],
      },
    ];
    const { pack } = parseAndNormalizeBookPack(raw);
    expect(pack.book.cover).toEqual({ hue: 'night', motif: 'leaf_fan' });
    expect(pack.questions[0]?.type === 'subjective' ? pack.questions[0].rubric : undefined).toBeUndefined();
    expect(pack.questions[1]?.type === 'subjective' ? pack.questions[1].rubric : undefined).toEqual([
      '可得分点',
    ]);
  });
});

describe('packVersion 升级前置校验', () => {
  it('packId 不一致抛 pack_id_mismatch，message 含两个 packId', () => {
    const existing = upgradeable('pack-a', 1, [{ id: 'q-1', contentHash: 'h1' }]);
    const incoming = upgradeable('pack-b', 2, [{ id: 'q-1', contentHash: 'h1' }]);

    let caught: unknown;
    try {
      planBookPackUpgrade(existing, incoming);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BookPackUpgradeError);
    expect(caught).toBeInstanceOf(Error);
    const upgradeError = caught as BookPackUpgradeError;
    expect(upgradeError.name).toBe('BookPackUpgradeError');
    expect(upgradeError.code).toBe('pack_id_mismatch');
    expect(upgradeError.errorCode).toBe('import.pack_id_mismatch');
    expect(getErrorCopy(upgradeError.errorCode).title).toBe('不是同一本书包');
    expect(getErrorCopy(upgradeError.errorCode).recoverable).toBe(true);
    expect(upgradeError.message).toContain('pack-a');
    expect(upgradeError.message).toContain('pack-b');
  });

  it('版本降级抛 pack_version_downgrade，message 含两个版本号', () => {
    const existing = upgradeable('pack-a', 5, [{ id: 'q-1', contentHash: 'h1' }]);
    const incoming = upgradeable('pack-a', 4, [{ id: 'q-1', contentHash: 'h1' }]);

    let caught: unknown;
    try {
      planBookPackUpgrade(existing, incoming);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BookPackUpgradeError);
    const upgradeError = caught as BookPackUpgradeError;
    expect(upgradeError.code).toBe('pack_version_downgrade');
    expect(upgradeError.errorCode).toBe('import.pack_version_downgrade');
    expect(getErrorCopy(upgradeError.errorCode).title).toBe('版本比当前更旧');
    expect(getErrorCopy(upgradeError.errorCode).recoverable).toBe(false);
    expect(upgradeError.message).toContain('5');
    expect(upgradeError.message).toContain('4');
  });

  it('BOOK_PACK_UPGRADE_ERROR_CODE_MAP 与 errorCode 一一对应', () => {
    expect(BOOK_PACK_UPGRADE_ERROR_CODE_MAP).toEqual({
      pack_id_mismatch: 'import.pack_id_mismatch',
      pack_version_downgrade: 'import.pack_version_downgrade',
    });
    expect(Object.isFrozen(BOOK_PACK_UPGRADE_ERROR_CODE_MAP)).toBe(true);
  });

  it('同版本允许（幂等）', () => {
    const existing = upgradeable('pack-a', 3, [{ id: 'q-1', contentHash: 'h1' }]);
    const incoming = upgradeable('pack-a', 3, [{ id: 'q-1', contentHash: 'h1' }]);

    const plan = planBookPackUpgrade(existing, incoming);

    expect(plan.fromVersion).toBe(3);
    expect(plan.toVersion).toBe(3);
    expect(plan.packId).toBe('pack-a');
    expect(plan.summary.unchanged).toBe(1);
  });
});

describe('题目三态 + added 分类', () => {
  const existing = upgradeable(
    'pack-a',
    1,
    [
      { id: 'q-keep', contentHash: 'h-keep' },
      { id: 'q-stale', contentHash: 'h-old' },
      { id: 'q-removed', contentHash: 'h-removed' },
    ],
  );
  const incoming = upgradeable(
    'pack-a',
    2,
    [
      { id: 'q-keep', contentHash: 'h-keep' },
      { id: 'q-stale', contentHash: 'h-new' },
      { id: 'q-added', contentHash: 'h-added' },
    ],
  );

  const plan = planBookPackUpgrade(existing, incoming);

  it('先按 incoming 顺序输出，再追加 archived（existing 顺序）', () => {
    expect(plan.questions.map((entry) => entry.id)).toEqual([
      'q-keep',
      'q-stale',
      'q-added',
      'q-removed',
    ]);
  });

  it('unchanged 保留全部历史作答与复习进度', () => {
    const entry = plan.questions[0];
    expect(entry?.status).toBe('unchanged');
    expect(entry?.keepAttempts).toBe(true);
    expect(entry?.stale).toBe(false);
    expect(entry?.archived).toBe(false);
    expect(entry?.added).toBe(false);
    expect(entry?.note).toContain('保留全部历史作答与复习进度');
  });

  it('stale 标记建议重练且仍保留作答', () => {
    const entry = plan.questions[1];
    expect(entry?.status).toBe('stale');
    expect(entry?.stale).toBe(true);
    expect(entry?.keepAttempts).toBe(true);
    expect(entry?.archived).toBe(false);
    expect(entry?.added).toBe(false);
    expect(entry?.note).toBe('此题已更新，建议重练');
  });

  it('added 标记新增', () => {
    const entry = plan.questions[2];
    expect(entry?.status).toBe('added');
    expect(entry?.added).toBe(true);
    expect(entry?.keepAttempts).toBe(true);
    expect(entry?.stale).toBe(false);
    expect(entry?.archived).toBe(false);
    expect(entry?.note).toContain('新增');
  });

  it('archived 绝不硬删历史记录', () => {
    const entry = plan.questions[3];
    expect(entry?.status).toBe('archived');
    expect(entry?.archived).toBe(true);
    expect(entry?.keepAttempts).toBe(true);
    expect(entry?.stale).toBe(false);
    expect(entry?.added).toBe(false);
    expect(entry?.note).toContain('保留归档');
  });

  it('summary 统计题目各状态数量', () => {
    expect(plan.summary).toEqual({
      unchanged: 1,
      stale: 1,
      archived: 1,
      added: 1,
      changedChapters: 0,
    });
  });

  it('缺失 contentHash 一律视为变化', () => {
    const missingBoth = planBookPackUpgrade(
      upgradeable('pack-a', 1, [{ id: 'q-1' }]),
      upgradeable('pack-a', 2, [{ id: 'q-1' }]),
    );
    expect(missingBoth.questions[0]?.status).toBe('stale');

    const missingIncoming = planBookPackUpgrade(
      upgradeable('pack-a', 1, [{ id: 'q-1', contentHash: 'h' }]),
      upgradeable('pack-a', 2, [{ id: 'q-1' }]),
    );
    expect(missingIncoming.questions[0]?.status).toBe('stale');

    const missingExisting = planBookPackUpgrade(
      upgradeable('pack-a', 1, [{ id: 'q-1' }]),
      upgradeable('pack-a', 2, [{ id: 'q-1', contentHash: 'h' }]),
    );
    expect(missingExisting.questions[0]?.status).toBe('stale');
  });

  it('空题目列表输出空数组', () => {
    const empty = planBookPackUpgrade(upgradeable('pack-a', 1, []), upgradeable('pack-a', 2, []));

    expect(empty.questions).toEqual([]);
    expect(empty.summary).toEqual({
      unchanged: 0,
      stale: 0,
      archived: 0,
      added: 0,
      changedChapters: 0,
    });
  });
});

describe('章节升级分类', () => {
  const existing = upgradeable(
    'pack-a',
    1,
    [{ id: 'q-1', contentHash: 'h' }],
    [
      { id: 'ch-keep', contentHash: 'c-keep' },
      { id: 'ch-changed', contentHash: 'c-old' },
      { id: 'ch-removed', contentHash: 'c-removed' },
    ],
  );
  const incoming = upgradeable(
    'pack-a',
    2,
    [{ id: 'q-1', contentHash: 'h' }],
    [
      { id: 'ch-keep', contentHash: 'c-keep' },
      { id: 'ch-changed', contentHash: 'c-new' },
      { id: 'ch-added', contentHash: 'c-added' },
    ],
  );

  const plan = planBookPackUpgrade(existing, incoming);

  it('先按 incoming 顺序输出，再追加 archived（existing 顺序）', () => {
    expect(plan.chapters.map((entry) => entry.id)).toEqual([
      'ch-keep',
      'ch-changed',
      'ch-added',
      'ch-removed',
    ]);
  });

  it('unchanged 原样保留划线与批注', () => {
    const entry = plan.chapters[0];
    expect(entry?.status).toBe('unchanged');
    expect(entry?.moveHighlightsToChapterSummary).toBe(false);
    expect(entry?.archived).toBe(false);
    expect(entry?.added).toBe(false);
    expect(entry?.note).toContain('原样保留');
  });

  it('changed 把划线与亲友批注转入「本章批注汇总」', () => {
    const entry = plan.chapters[1];
    expect(entry?.status).toBe('changed');
    expect(entry?.moveHighlightsToChapterSummary).toBe(true);
    expect(entry?.archived).toBe(false);
    expect(entry?.added).toBe(false);
    expect(entry?.note).toContain('本章批注汇总');
  });

  it('added 标记新增章节', () => {
    const entry = plan.chapters[2];
    expect(entry?.status).toBe('added');
    expect(entry?.added).toBe(true);
    expect(entry?.moveHighlightsToChapterSummary).toBe(false);
    expect(entry?.archived).toBe(false);
    expect(entry?.note).toContain('新增章节');
  });

  it('archived 保留历史划线与批注', () => {
    const entry = plan.chapters[3];
    expect(entry?.status).toBe('archived');
    expect(entry?.archived).toBe(true);
    expect(entry?.moveHighlightsToChapterSummary).toBe(false);
    expect(entry?.added).toBe(false);
    expect(entry?.note).toContain('保留归档');
  });

  it('summary 统计章节 changed 数量', () => {
    expect(plan.summary.changedChapters).toBe(1);
  });

  it('章节缺失（两边都没有）输出空数组', () => {
    const noChapters = planBookPackUpgrade(
      upgradeable('pack-a', 1, [{ id: 'q-1', contentHash: 'h' }]),
      upgradeable('pack-a', 2, [{ id: 'q-1', contentHash: 'h' }]),
    );

    expect(noChapters.chapters).toEqual([]);
    expect(noChapters.summary.changedChapters).toBe(0);
  });

  it('章节哈希缺失一律视为变化', () => {
    const missing = planBookPackUpgrade(
      upgradeable('pack-a', 1, [{ id: 'q-1', contentHash: 'h' }], [{ id: 'ch-1' }]),
      upgradeable('pack-a', 2, [{ id: 'q-1', contentHash: 'h' }], [{ id: 'ch-1' }]),
    );

    expect(missing.chapters[0]?.status).toBe('changed');
    expect(missing.chapters[0]?.moveHighlightsToChapterSummary).toBe(true);
    expect(missing.summary.changedChapters).toBe(1);
  });
});

describe('升级规划与真实解析结果可衔接', () => {
  it('用 parseAndNormalizeBookPack 的现算哈希驱动升级规划', () => {
    const oldPack: BookPack = parseAndNormalizeBookPack(literaryPackRaw()).pack;
    const nextRaw = literaryPackRaw();
    const chapters = nextRaw['chapters'] as ReadonlyArray<Record<string, unknown>>;
    const nextChapters = chapters.map((chapter, index) =>
      index === 0
        ? { ...chapter, paragraphs: ['雪落在废墟上。', '他点燃了火柴。'] }
        : chapter,
    );
    nextRaw['chapters'] = nextChapters;
    nextRaw['packVersion'] = 2;
    const newPack = parseAndNormalizeBookPack(nextRaw).pack;

    const plan = planBookPackUpgrade(
      {
        packId: oldPack.packId,
        packVersion: oldPack.packVersion,
        chapters: oldPack.chapters,
        questions: oldPack.questions,
      },
      {
        packId: newPack.packId,
        packVersion: newPack.packVersion,
        chapters: newPack.chapters,
        questions: newPack.questions,
      },
    );

    expect(plan.fromVersion).toBe(1);
    expect(plan.toVersion).toBe(2);
    expect(plan.summary.unchanged).toBe(3);
    expect(plan.summary.changedChapters).toBe(1);
    expect(plan.chapters[0]?.status).toBe('changed');
    expect(plan.chapters[1]?.status).toBe('unchanged');
  });
});
