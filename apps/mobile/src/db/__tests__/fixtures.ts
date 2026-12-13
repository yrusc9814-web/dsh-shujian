/**
 * 测试用书包 fixture（VAN-239）。
 *
 * 与三本示范书包无关：这里只提供最小、稳定、可覆盖三种题型的书包，
 * 供 app-meta / 驱动 / 计数类测试复用。
 */

/** 构造一个含 2 章、3 题（三种题型）、1 卡、1 灵感、1 情景的最小合法书包。 */
export function buildPackFixture(packId = 'fixture-pack'): unknown {
  return {
    schemaVersion: '1.0',
    packId,
    packVersion: 1,
    book: {
      title: '测试书包',
      author: '测试作者',
      kind: 'methodology',
      subtitle: '用于单测',
      summary: '一个最小合法书包。',
      cover: { hue: 'leaf', motif: 'stacked_bars' },
    },
    chapters: [
      {
        id: 'fx-ch-1',
        index: 0,
        title: '第一章 提问',
        paragraphs: ['先写三个问题再开始读。', '复述不顺的地方就是理解的缺口。'],
      },
      {
        id: 'fx-ch-2',
        index: 1,
        title: '第二章 卡片',
        paragraphs: ['一张卡片只写一个想法。', '卡片要配一条原文证据。'],
      },
    ],
    knowledgeCards: [
      {
        id: 'fx-card-1',
        title: '三分钟预读',
        frontTrigger: '拿起一本新书时',
        backInsight: '先写下三个问题，再开始读正文。',
        commonPitfall: '从第一页开始逐字读。',
        actionStep: '今晚选一本书写下三个问题。',
        chapterIndex: 0,
        evidenceQuote: '先写三个问题再开始读。',
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        relatedQuestionIds: ['fx-q-1'],
      },
    ],
    questions: [
      {
        id: 'fx-q-1',
        type: 'single_choice',
        prompt: '预读阶段建议写下几个问题？',
        options: ['甲', '乙'],
        correctOptionIndex: 0,
        referenceAnswer: '三个问题。',
        explanation: '原文明确写三个问题。',
        evidenceQuote: '先写三个问题再开始读。',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'fx-q-2',
        type: 'true_false',
        prompt: '复述不顺说明理解已经到位。',
        correctAnswer: false,
        referenceAnswer: '错误。复述不顺说明理解还没到位。',
        explanation: '原文写复述不顺就是理解的缺口。',
        evidenceQuote: '复述不顺的地方就是理解的缺口。',
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 1 },
      },
      {
        id: 'fx-q-3',
        type: 'subjective',
        prompt: '请说明一张卡片为什么要配原文证据。',
        rubric: ['要点'],
        referenceAnswer: '证据能指回原书，避免把情绪当洞见。',
        explanation: '证据是卡片可检验的基础。',
        evidenceQuote: '卡片要配一条原文证据。',
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 1 },
      },
    ],
    inspirations: [
      {
        id: 'fx-insp-1',
        quote: '一张卡片只写一个想法。',
        note: '卡片越小越好组合。',
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 0 },
      },
    ],
    roleplayScenarios: [
      {
        id: 'fx-rp-1',
        title: '劝自己预读',
        context: '你正准备直接翻开正文。',
        opponentOpening: '先读吧，问题读完再想。',
        goal: '三轮内让对方同意先写三个问题。',
        rubric: ['要点'],
        relatedCardId: 'fx-card-1',
      },
    ],
  };
}
