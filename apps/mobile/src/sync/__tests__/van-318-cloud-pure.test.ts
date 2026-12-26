/**
 * T-VAN-318 / D05：云端纯题包升级不归档活跃本地 EPUB 的正文，摘要报真实章节与题卡数；
 * 多候选无法自动定位时温和返回提示且不改本地数据。
 */
import { describe, expect, it } from 'vitest';

import { importEpubFromBytes, importPastedArticle } from '../../db/book-importer';
import { buildEpubBytes } from '../../db/__tests__/import-fixtures';
import { bootstrapNewClub, uploadPackToClub } from '../club-session-service';
import { downloadAndApplyCloudPack } from '../cloud-packs-service';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  createCloudTestEnv,
} from './cloud-test-harness';

const P0 =
  '云端正文第一段：风月无边山水人间烟火岁月静好，用来验证纯题包下载后的精确对齐缓存。';
const P1 =
  '云端正文第二段：春花秋月何时了往事知多少小楼昨夜又东风，用来验证题干引文精确命中。';

function buildPurePack(
  packId: string,
  packVersion: number,
  bookTitle: string,
): Record<string, unknown> {
  return {
    schemaVersion: '1.0',
    packId,
    packVersion,
    book: { title: bookTitle, author: '测试作者', kind: 'literary' },
    knowledgeCards: [
      {
        id: 'cloud-card-1',
        title: '云端卡片',
        frontTrigger: '触发',
        backInsight: '洞见',
        evidenceQuote: P0,
      },
    ],
    questions: [
      {
        id: 'cloud-q-1',
        type: 'subjective',
        prompt: '云端题目一',
        referenceAnswer: '参考',
        explanation: '解析',
        rubric: ['要点'],
        evidenceQuote: P0,
      },
      {
        id: 'cloud-q-2',
        type: 'subjective',
        prompt: '云端题目二',
        referenceAnswer: '参考',
        explanation: '解析',
        rubric: ['要点'],
        evidenceQuote: P1,
      },
    ],
    inspirations: [],
    roleplayScenarios: [],
  };
}

describe('T-VAN-318 / D05：云下载纯题包统一分流与真实摘要', () => {
  it('唯一同名活跃正文书 → bind 成功并汇报真实章节 / 题卡数；多候选无同名 → 温和失败', async () => {
    const env = await createCloudTestEnv();
    try {
      const admin = await env.createDevice('A');
      const bootstrap = await bootstrapNewClub(
        admin.driver,
        admin.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          bootstrapSecret: CLOUD_TEST_BOOTSTRAP_SECRET,
          clubName: '青藤书院',
          adminDisplayName: '院长',
        },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(bootstrap.ok).toBe(true);

      const packId = 'van318-cloud-pure-pack';
      const uploaded = await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId, rawText: JSON.stringify(buildPurePack(packId, 1, '云端纯题目标')) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(uploaded.ok).toBe(true);

      const target = await importEpubFromBytes(admin.driver, {
        fileName: 'van318-cloud.epub',
        bytes: buildEpubBytes({
          bookTitle: '云端纯题目标', creator: '作者',
          chapters: [{ title: '正文', paragraphs: [P0.repeat(7), P1.repeat(7)] }],
        }),
      }, { nowMs: 100 });
      const applied = await downloadAndApplyCloudPack(admin.driver, admin.secrets, packId, {
        fetchImpl: admin.fetchImpl,
        nowMs: env.clock.nowMs,
      });
      expect(applied.ok).toBe(true);
      if (!applied.ok) {
        throw new Error(`云下载纯题包失败：${applied.errorCode ?? applied.kind}`);
      }
      expect(applied.action).toBe('inserted');
      expect(applied.bookId).toBe(target.id);
      expect(applied.summary.chapters).toBe(1);
      expect(applied.summary.questions).toBe(2);
      expect(applied.summary.knowledgeCards).toBe(1);
      const chapters = await admin.driver.getAll('SELECT * FROM chapters WHERE book_id = ?', [target.id]);
      expect(chapters).toEqual([expect.objectContaining({ archived: 0, paragraph_count: 2 })]);
      const uploadedUpgrade = await uploadPackToClub(
        admin.driver, admin.secrets,
        { packId, rawText: JSON.stringify(buildPurePack(packId, 2, '云端纯题目标')) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(uploadedUpgrade.ok).toBe(true);
      expect(await downloadAndApplyCloudPack(admin.driver, admin.secrets, packId, {
        fetchImpl: admin.fetchImpl, nowMs: env.clock.nowMs,
      })).toMatchObject({ ok: true, action: 'upgraded', bookId: target.id, packVersion: 2 });
      expect(await admin.driver.getAll('SELECT * FROM chapters WHERE book_id = ?', [target.id])).toEqual(chapters);
      expect(await admin.driver.getFirst('SELECT source_type, archived FROM books WHERE id = ?', [target.id]))
        .toEqual({ source_type: 'epub', archived: 0 });

      // 新 packId：存在活跃正文候选但没有同名命中 → needs_binding → 温和提示。
      const packId2 = 'van318-cloud-needs-pack';
      const uploaded2 = await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId: packId2, rawText: JSON.stringify(buildPurePack(packId2, 1, '完全没有同名的题包')) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(uploaded2.ok).toBe(true);
      await importPastedArticle(
        admin.driver,
        { title: '另一本候选书', content: `${P0}\n\n${P1}` },
        { nowMs: 200 },
      );
      const needs = await downloadAndApplyCloudPack(admin.driver, admin.secrets, packId2, {
        fetchImpl: admin.fetchImpl,
        nowMs: env.clock.nowMs,
      });
      expect(needs.ok).toBe(false);
      if (needs.ok) {
        throw new Error('多候选无同名命中不应自动入库');
      }
      expect(needs.errorCode).toBe('import.pack_id_mismatch');
    } finally {
      await env.close();
    }
  });
});
