/**
 * `.glint.json` V1.0 完整 Zod Schema（VAN-226）。
 *
 * 约束：
 * - 所有对象一律 `z.strictObject`，拒绝未知字段（书包是外部输入，宁可拒绝也不猜）。
 * - 字符串非空统一用 `.trim().min(1)`，顺带把首尾空白写回 trim 后的值。
 * - 数值索引统一非负整数；`packVersion` 为正整数。
 * - 封面 `hue` / `motif` 必须取自 `../poster` 的 hue / motif 枚举（唯一真源），
 *   不允许任意字符串（`#3A5BA0` / `moon` 这类非法值一律拒绝）。
 * - 平台无关：只依赖 `zod`，不触碰任何 Node 专属 API。
 */
import { z } from 'zod';

import { POSTER_HUE_NAMES, POSTER_MOTIFS } from '../poster';
import type { PosterHue, PosterMotif } from '../poster';

/** 构造一个「trim 后非空」的字符串 schema，错误文案带字段名。 */
function nonEmpty(label: string) {
  return z.string().trim().min(1, `${label}不能为空`);
}

/** 非负整数（章节序号、段落序号、选项下标等）。 */
const nonNegativeInt = z.number().int().nonnegative();

/** 证据定位：指向书内某章某段。 */
export const evidenceLocatorSchema = z.strictObject({
  chapterIndex: nonNegativeInt,
  paragraphIndex: nonNegativeInt,
});

export type EvidenceLocator = z.infer<typeof evidenceLocatorSchema>;

/** 书本元信息。 */
export const bookPackBookSchema = z.strictObject({
  title: nonEmpty('书名'),
  author: nonEmpty('作者'),
  kind: z.enum(['literary', 'methodology']),
  subtitle: nonEmpty('副标题').optional(),
  summary: nonEmpty('简介').optional(),
  cover: z
    .strictObject({
      /** 封面主色：必须取自 `POSTER_HUE_NAMES`（DESIGN.md 的 11 个 Poster hue）。 */
      hue: z.enum(POSTER_HUE_NAMES as [PosterHue, ...PosterHue[]]).optional(),
      /** 封面纹样：必须取自 `POSTER_MOTIFS` 的 6 种几何构造。 */
      motif: z.enum(POSTER_MOTIFS as [PosterMotif, ...PosterMotif[]]).optional(),
    })
    .optional(),
});

export type BookPackBook = z.infer<typeof bookPackBookSchema>;

/** 章节正文：纯题包（方法论模）会整体省略 `chapters`。 */
export const bookPackChapterSchema = z.strictObject({
  id: nonEmpty('章节 id'),
  index: nonNegativeInt,
  title: nonEmpty('章节标题'),
  paragraphs: z.array(z.string()),
  contentHash: nonEmpty('章节 contentHash').optional(),
});

export type BookPackChapter = z.infer<typeof bookPackChapterSchema>;

/** 知识卡：正面触发 + 背面洞见。 */
export const bookPackKnowledgeCardSchema = z.strictObject({
  id: nonEmpty('知识卡 id'),
  title: nonEmpty('知识卡标题'),
  frontTrigger: nonEmpty('知识卡触发面'),
  backInsight: nonEmpty('知识卡洞见面'),
  commonPitfall: nonEmpty('知识卡常见误区').optional(),
  actionStep: nonEmpty('知识卡行动步骤').optional(),
  chapterIndex: nonNegativeInt.optional(),
  evidenceQuote: nonEmpty('知识卡证据引文').optional(),
  evidenceLocator: evidenceLocatorSchema.optional(),
  relatedQuestionIds: z.array(z.string()).optional(),
});

export type BookPackKnowledgeCard = z.infer<typeof bookPackKnowledgeCardSchema>;

/** 三种题型共有的字段。 */
const questionSharedShape = {
  id: nonEmpty('题目 id'),
  prompt: nonEmpty('题干'),
  referenceAnswer: nonEmpty('参考答案'),
  explanation: nonEmpty('解析'),
  evidenceQuote: nonEmpty('证据引文'),
  chapterIndex: nonNegativeInt.optional(),
  evidenceLocator: evidenceLocatorSchema.optional(),
  contentHash: nonEmpty('题目 contentHash').optional(),
};

const singleChoiceQuestionSchema = z.strictObject({
  ...questionSharedShape,
  type: z.literal('single_choice'),
  options: z.array(nonEmpty('选项')).min(2, '单选题至少需要 2 个选项'),
  correctOptionIndex: nonNegativeInt,
});

const trueFalseQuestionSchema = z.strictObject({
  ...questionSharedShape,
  type: z.literal('true_false'),
  correctAnswer: z.boolean(),
});

/**
 * 评分细则：省略允许（老书包），但一旦提供就必须至少 1 项且每项 trim 后非空
 * （与 `ai/types.ts` 的主观题评分输入保持一致）。
 */
const rubricSchema = z.array(nonEmpty('评分细则')).min(1).optional();

const subjectiveQuestionSchema = z.strictObject({
  ...questionSharedShape,
  type: z.literal('subjective'),
  rubric: rubricSchema,
});

/**
 * 题目：按 `type` 判别的联合。
 *
 * `correctOptionIndex` 的越界校验只能放在联合之后（选项长度是运行期信息），
 * issue path 指向 `correctOptionIndex`，方便 UI 直接定位。
 */
export const bookPackQuestionSchema = z
  .discriminatedUnion('type', [
    singleChoiceQuestionSchema,
    trueFalseQuestionSchema,
    subjectiveQuestionSchema,
  ])
  .superRefine((question, ctx) => {
    if (
      question.type === 'single_choice' &&
      question.correctOptionIndex >= question.options.length
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['correctOptionIndex'],
        message: `correctOptionIndex 越界：当前共 ${question.options.length} 个选项`,
      });
    }
  });

export type BookPackQuestion = z.infer<typeof bookPackQuestionSchema>;
export type BookPackQuestionType = BookPackQuestion['type'];

/** 灵感摘录。 */
export const bookPackInspirationSchema = z.strictObject({
  id: nonEmpty('灵感 id'),
  quote: nonEmpty('灵感引文'),
  note: nonEmpty('灵感批注').optional(),
  chapterIndex: nonNegativeInt.optional(),
  evidenceLocator: evidenceLocatorSchema.optional(),
});

export type BookPackInspiration = z.infer<typeof bookPackInspirationSchema>;

/** 角色扮演情景。 */
export const bookPackRoleplayScenarioSchema = z.strictObject({
  id: nonEmpty('情景 id'),
  title: nonEmpty('情景标题'),
  context: nonEmpty('情景背景'),
  opponentOpening: nonEmpty('对手开场'),
  goal: nonEmpty('情景目标'),
  rubric: rubricSchema,
  relatedCardId: nonEmpty('关联知识卡 id').optional(),
});

export type BookPackRoleplayScenario = z.infer<typeof bookPackRoleplayScenarioSchema>;

/**
 * `.glint.json` 顶层 schema。
 *
 * 顶层再做一次跨项校验：
 * - 章节 id / 题目 id 在各自数组内必须唯一；
 * - 章节 `index` 必须唯一（重复会让阅读进度定位歧义）；
 * - 知识卡 / 灵感 / 角色扮演情景的 id 在各自数组内必须唯一。
 */
export const bookPackSchema = z
  .strictObject({
    schemaVersion: z.literal('1.0'),
    packId: nonEmpty('packId'),
    packVersion: z.number().int().positive(),
    book: bookPackBookSchema,
    chapters: z.array(bookPackChapterSchema).optional(),
    knowledgeCards: z.array(bookPackKnowledgeCardSchema).default([]),
    questions: z.array(bookPackQuestionSchema),
    inspirations: z.array(bookPackInspirationSchema).default([]),
    roleplayScenarios: z.array(bookPackRoleplayScenarioSchema).default([]),
  })
  .superRefine((pack, ctx) => {
    if (pack.chapters !== undefined) {
      const seenChapterIds = new Set<string>();
      const seenChapterIndexes = new Set<number>();
      pack.chapters.forEach((chapter, index) => {
        if (seenChapterIds.has(chapter.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['chapters', index, 'id'],
            message: `章节 id 重复：${chapter.id}`,
          });
        } else {
          seenChapterIds.add(chapter.id);
        }
        if (seenChapterIndexes.has(chapter.index)) {
          ctx.addIssue({
            code: 'custom',
            path: ['chapters', index, 'index'],
            message: `章节序号重复：${chapter.index}`,
          });
        } else {
          seenChapterIndexes.add(chapter.index);
        }
      });
    }

    const seenQuestionIds = new Set<string>();
    pack.questions.forEach((question, index) => {
      if (seenQuestionIds.has(question.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['questions', index, 'id'],
          message: `题目 id 重复：${question.id}`,
        });
      } else {
        seenQuestionIds.add(question.id);
      }
    });

    const assertUniqueIds = (
      items: readonly { readonly id: string }[],
      collection: 'knowledgeCards' | 'inspirations' | 'roleplayScenarios',
      label: string,
    ): void => {
      const seen = new Set<string>();
      items.forEach((item, index) => {
        if (seen.has(item.id)) {
          ctx.addIssue({
            code: 'custom',
            path: [collection, index, 'id'],
            message: `${label} id 重复：${item.id}`,
          });
        } else {
          seen.add(item.id);
        }
      });
    };
    assertUniqueIds(pack.knowledgeCards, 'knowledgeCards', '知识卡');
    assertUniqueIds(pack.inspirations, 'inspirations', '灵感');
    assertUniqueIds(pack.roleplayScenarios, 'roleplayScenarios', '角色扮演情景');
  });

export type BookPack = z.infer<typeof bookPackSchema>;
