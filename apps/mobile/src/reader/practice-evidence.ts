/**
 * 训练页「查看原书依据」的落点常量（VAN-242）。
 *
 * 为什么单独成文件：
 * - 宿主页面（`app/index.tsx`）只负责接线，落点数据必须可被单元测试直接引用；
 * - 落点指向冷启内置示范书《主动阅读与卡片笔记精要》的真实章节段落，
 *   引文与正文逐字一致（`demo-packs` 的守卫测试会校验），避免入口悄悄指错段。
 *
 * 只读查阅（`evidence_preview`）永远不改写阅读进度：这些常量只是一份定位清单。
 */

/** 内置示范书包 id（由 `db/demo-packs` 冷启导入）。 */
export const PRACTICE_BOOK_ID = 'demo-active-reading';

/** 内置示范书包书名（界面副行文案）。 */
export const PRACTICE_BOOK_TITLE = '主动阅读与卡片笔记精要';

/** 一条「原书依据」落点。 */
export interface PracticeEvidenceTarget {
  readonly bookId: string;
  readonly bookTitle: string;
  readonly chapterIndex: number;
  readonly paragraphIndex: number;
  readonly quote: string;
  readonly returnLabel: string;
}

/** 按训练题序轮换的两条依据（预读 / 卡片）。 */
export const PRACTICE_EVIDENCE_TARGETS: readonly PracticeEvidenceTarget[] = [
  {
    bookId: PRACTICE_BOOK_ID,
    bookTitle: PRACTICE_BOOK_TITLE,
    chapterIndex: 0,
    paragraphIndex: 1,
    quote:
      '阅读之前，先用三分钟做一次预读：看目录、看序言、翻一遍标题与图表，然后写下三个问题。问题不必宏大，可以是「作者为什么反对这一步」，也可以是「这一章想解决谁的麻烦」。',
    returnLabel: '返回刚才那道预读题',
  },
  {
    bookId: PRACTICE_BOOK_ID,
    bookTitle: PRACTICE_BOOK_TITLE,
    chapterIndex: 1,
    paragraphIndex: 1,
    quote:
      '一张卡片只写一个想法。想法多了就拆成两张，宁可编号细一些，也不要让一张卡片同时承担三件事。卡片越小，日后组合的可能性越大。',
    returnLabel: '返回刚才那道卡片题',
  },
];
