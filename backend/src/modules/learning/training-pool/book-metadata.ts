import { z } from 'zod';
import type { PrismaClient } from '@prisma/client';
import type { LearningAiClient } from '../ai-client.js';

/**
 * 书籍简介生成：一次结构化 AI 调用产出导读字段、清洗后的展示书名与固定分类。
 * 失败不抛错，也不写库：既有 metadata 必须保持原样，避免失败状态污染已有导读。
 */

export const BOOK_CATEGORY_IDS = ['communication', 'work', 'management', 'thinking', 'tech', 'other'] as const;

const bookIntroSchema = z.object({
  displayTitle: z.string().trim().min(1).max(120),
  categoryId: z.enum(BOOK_CATEGORY_IDS),
  intro: z.string().trim().min(1).max(500),
  tags: z.array(z.string().trim().min(1).max(20)).max(8),
  audience: z.string().trim().min(1).max(200),
  coreSkills: z.array(z.string().trim().min(1).max(30)).max(8),
});

export type BookIntro = z.infer<typeof bookIntroSchema>;

export async function generateBookIntro(client: LearningAiClient, book: { title: string; authors: string[] }): Promise<BookIntro> {
  const prompt = [
    '你是书籍导读助手。根据书名与作者，为这本书生成简短的读书会导读信息。只返回 JSON：',
    '{"displayTitle":"清洗后的短书名","categoryId":"六分类之一","intro":"1-3 句简介（不超过 120 字）","tags":["2-4 个主题标签"],"audience":"适合人群一句话","coreSkills":["3-5 项读者将练到的核心能力"]}',
    'displayTitle 必须去除营销词、版本/装帧符号与出版社后缀，只保留作品短书名；例如《人性的弱点（全新修订版）》应为《人性的弱点》。',
    'categoryId 只能是以下六个固定值之一，禁止自造分类：communication（沟通、谈判、关系），work（职业、效率、执行），management（领导、组织、商业管理），thinking（心理、认知、哲学、决策），tech（技术、产品、科学），other（其余或无法判断）。',
    `书名：${book.title}`,
    `作者：${book.authors.join('、') || '未知'}`,
    '若信息不足以判断具体内容，intro 使用通用引导语，不要编造书中的具体细节；categoryId 使用 other。',
  ].join('\n');
  const result = await client.generateStructured({
    prompt,
    systemPrompt: '仅返回 JSON，不要 Markdown。',
    temperature: 0.3,
    timeout: 45_000,
    kind: 'generation',
    schema: { parse: (data: unknown) => bookIntroSchema.parse(data) },
  });
  return result;
}

/**
 * 后台 fire-and-forget：只在成功时一次性更新 metadata、展示书名和分类；失败不落库。
 */
export async function enrichBookMetadata(prisma: PrismaClient, client: LearningAiClient, book: { id: string; title: string; authors: string[] }): Promise<boolean> {
  try {
    const generated = await generateBookIntro(client, book);
    const existing = await prisma.book.findUnique({ where: { id: book.id }, select: { metadata: true } });
    if (!existing) return false;
    const base = safeParseObject(existing.metadata);
    await prisma.book.update({
      where: { id: book.id },
      data: {
        displayTitle: generated.displayTitle,
        categoryId: generated.categoryId,
        metadata: JSON.stringify({ ...base, ...generated, enrichedAt: new Date().toISOString() }),
      },
    });
    return true;
  } catch {
    return false;
  }
}

function safeParseObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}
