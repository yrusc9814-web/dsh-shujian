/**
 * 场景 3 端到端契约：VAN-253 云书包 v1 → v2 三态无损升级 + 延迟重放。
 *
 * 覆盖：上传 v1 → 成员下载入库 → v1 学习数据（答题 / 划线 / 进度）→
 * 上传 v2 并升级（保持题 unchanged、改题 stale、删题 archived、改章划线转 summary、
 * 未改章划线保持 anchored）→ 新设备无书拉取事件进入 deferred → 下载书包自动重放落表。
 */
import { describe, expect, it } from 'vitest';

import { listChapterHighlights, upsertParagraphHighlight } from '../../db/highlight-store';
import { listLibraryBooks } from '../../db/library-store';
import { loadOrStartPracticeSession, submitObjectiveAttempt } from '../../db/practice-store';
import { saveReaderProgress } from '../../db/reader-store';
import {
  bootstrapNewClub,
  createAdminInvite,
  generateMyTransferCode,
  joinClubWithInvite,
  recoverClubWithTransferCode,
  syncClubNow,
  uploadPackToClub,
} from '../club-session-service';
import {
  diffCloudPacksWithLibrary,
  downloadAndApplyCloudPack,
  fetchCloudPackManifest,
} from '../cloud-packs-service';
import {
  CLOUD_TEST_BOOTSTRAP_SECRET,
  CLOUD_TEST_SERVER_URL,
  countTableRows,
  createCloudTestEnv,
} from './cloud-test-harness';
import type { CloudTestDevice } from './cloud-test-harness';

const PACK_ID = 'van253-pack';
const LOCAL_DATE = '2026-12-16';

const V1_CH1_PARA_0 = '开始前先写下三个问题。';
const V1_CH1_PARA_1 = '复述不顺处就是理解的缺口。';
const V1_CH1_PARA_2 = '带着问题读正文更专注。';
const V1_CH2_PARA_0 = '一张卡片只写一个想法。';
const V1_CH2_PARA_1 = '卡片要配一条原文证据。';

const V2_CH1_PARA_0 = '开读之前，先写下三个真问题。';
const V2_CH1_PARA_1 = '复述不顺处就是理解的缺口。';
const V2_CH1_PARA_2 = '带着问题读正文更专注。';
const V2_CH1_PARA_3 = '读完后回看问题清单。';

function buildVan253V1(): unknown {
  return {
    schemaVersion: '1.0',
    packId: PACK_ID,
    packVersion: 1,
    book: {
      title: '提问式阅读',
      author: '测试作者',
      kind: 'methodology',
      subtitle: 'v1 测试包',
      summary: '用于验证三态升级的测试书包。',
      cover: { hue: 'leaf', motif: 'stacked_bars' },
    },
    chapters: [
      {
        id: 'ch-1',
        index: 0,
        title: '第一章 先问再读',
        paragraphs: [V1_CH1_PARA_0, V1_CH1_PARA_1, V1_CH1_PARA_2],
      },
      {
        id: 'ch-2',
        index: 1,
        title: '第二章 卡片',
        paragraphs: [V1_CH2_PARA_0, V1_CH2_PARA_1],
      },
    ],
    knowledgeCards: [
      {
        id: 'card-1',
        title: '三问预读',
        frontTrigger: '拿起一本新书时',
        backInsight: '先写下三个问题，再开始读正文。',
        commonPitfall: '从第一页开始逐字读。',
        actionStep: '今晚选一本书写下三个问题。',
        chapterIndex: 0,
        evidenceQuote: V1_CH1_PARA_0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        relatedQuestionIds: ['q-keep', 'q-change'],
      },
    ],
    questions: [
      {
        id: 'q-keep',
        type: 'single_choice',
        prompt: '预读阶段先写下什么？',
        options: ['三个问题', '十条笔记'],
        correctOptionIndex: 0,
        referenceAnswer: '三个问题。',
        explanation: '原文强调先写下三个问题。',
        evidenceQuote: V1_CH1_PARA_0,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'q-change',
        type: 'single_choice',
        prompt: '复述不顺说明什么？',
        options: ['已经理解', '存在理解缺口'],
        correctOptionIndex: 1,
        referenceAnswer: '存在理解缺口。',
        explanation: '复述不顺的地方就是理解的缺口。',
        evidenceQuote: V1_CH1_PARA_1,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 1 },
      },
      {
        id: 'q-drop',
        type: 'true_false',
        prompt: '一张卡片应该写满多个想法。',
        correctAnswer: false,
        referenceAnswer: '错误。一张卡片只写一个想法。',
        explanation: '原文要求一张卡片只写一个想法。',
        evidenceQuote: V1_CH2_PARA_0,
        chapterIndex: 1,
        evidenceLocator: { chapterIndex: 1, paragraphIndex: 0 },
      },
    ],
    inspirations: [],
    roleplayScenarios: [],
  };
}

function buildVan253V2(): unknown {
  return {
    schemaVersion: '1.0',
    packId: PACK_ID,
    packVersion: 2,
    book: {
      title: '提问式阅读',
      author: '测试作者',
      kind: 'methodology',
      subtitle: 'v2 测试包',
      summary: '用于验证三态升级的测试书包（第二版）。',
      cover: { hue: 'leaf', motif: 'stacked_bars' },
    },
    chapters: [
      {
        id: 'ch-1',
        index: 0,
        title: '第一章 先问再读',
        paragraphs: [V2_CH1_PARA_0, V2_CH1_PARA_1, V2_CH1_PARA_2, V2_CH1_PARA_3],
      },
      {
        id: 'ch-2',
        index: 1,
        title: '第二章 卡片',
        paragraphs: [V1_CH2_PARA_0, V1_CH2_PARA_1],
      },
    ],
    knowledgeCards: [
      {
        id: 'card-1',
        title: '三问预读',
        frontTrigger: '拿起一本新书时',
        backInsight: '先写下三个问题，再开始读正文。',
        commonPitfall: '从第一页开始逐字读。',
        actionStep: '今晚选一本书写下三个问题。',
        chapterIndex: 0,
        evidenceQuote: V2_CH1_PARA_0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
        relatedQuestionIds: ['q-keep', 'q-change'],
      },
    ],
    questions: [
      {
        id: 'q-keep',
        type: 'single_choice',
        prompt: '预读阶段先写下什么？',
        options: ['三个问题', '十条笔记'],
        correctOptionIndex: 0,
        referenceAnswer: '三个问题。',
        explanation: '原文强调先写下三个问题。',
        evidenceQuote: V1_CH1_PARA_0,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 0 },
      },
      {
        id: 'q-change',
        type: 'single_choice',
        prompt: '复述不顺的地方意味着什么？',
        options: ['已经理解', '理解的缺口'],
        correctOptionIndex: 1,
        referenceAnswer: '理解的缺口。',
        explanation: '第二版重写：复述不顺即理解缺口。',
        evidenceQuote: V1_CH1_PARA_1,
        chapterIndex: 0,
        evidenceLocator: { chapterIndex: 0, paragraphIndex: 1 },
      },
    ],
    inspirations: [],
    roleplayScenarios: [],
  };
}

async function answerQuestion(
  device: CloudTestDevice,
  questionId: string,
  nowMs: number,
  selected: { readonly selectedOptionIndex?: number; readonly selectedBoolean?: boolean },
): Promise<void> {
  const session = await loadOrStartPracticeSession(device.driver, {
    scopeBookId: PACK_ID,
    localDate: LOCAL_DATE,
    nowMs,
    forceNew: true,
    seedQuestions: [{ bookId: PACK_ID, questionId }],
  });
  expect(session).not.toBeNull();
  if (session === null) {
    throw new Error(`无法为 ${questionId} 创建微练会话`);
  }
  const submitted = await submitObjectiveAttempt(device.driver, {
    sessionId: session.snapshot.sessionId,
    bookId: PACK_ID,
    questionId,
    ...selected,
    localDate: LOCAL_DATE,
    nowMs,
  });
  expect(submitted.alreadyAnswered).toBe(false);
}

describe('场景 3：云书包 v1 → v2 三态无损升级与延迟重放', () => {
  it('上传 v1 / 下载 / v1 学习数据 / 上传 v2 / 无损升级 / 新设备自动重放', async () => {
    const env = await createCloudTestEnv();
    try {
      // ---------------------------------------------------------------
      // 1. 建院 A + 成员设备 B 加入
      // ---------------------------------------------------------------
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
      if (!bootstrap.ok) {
        throw new Error(`建院失败：${bootstrap.errorCode ?? bootstrap.kind}`);
      }

      const inviteB = await createAdminInvite(
        admin.driver,
        admin.secrets,
        { note: '给成员乙' },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(inviteB.ok).toBe(true);
      if (!inviteB.ok) {
        throw new Error('签发邀请失败');
      }
      const deviceB = await env.createDevice('B');
      const joinB = await joinClubWithInvite(
        deviceB.driver,
        deviceB.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: inviteB.data.code,
          displayName: '成员乙',
        },
        { fetchImpl: deviceB.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(joinB.ok).toBe(true);
      if (!joinB.ok) {
        throw new Error(`成员乙加入失败：${joinB.errorCode ?? joinB.kind}`);
      }

      const v1 = buildVan253V1();
      const v2 = buildVan253V2();

      // ---------------------------------------------------------------
      // 2. 院长上传 v1；B 看到清单并对比为未安装
      // ---------------------------------------------------------------
      const uploadV1 = await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId: PACK_ID, rawText: JSON.stringify(v1) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(uploadV1.ok).toBe(true);
      if (!uploadV1.ok) {
        throw new Error(`上传 v1 失败：${uploadV1.errorCode ?? uploadV1.kind}`);
      }
      const manifestV1 = await fetchCloudPackManifest(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
      });
      expect(manifestV1.ok).toBe(true);
      if (!manifestV1.ok) {
        throw new Error('拉取 v1 清单失败');
      }
      const entryV1 = manifestV1.manifest.packs.find((item) => item.packId === PACK_ID);
      expect(entryV1?.packVersion).toBe(1);

      const diffV1 = diffCloudPacksWithLibrary(
        manifestV1.manifest.packs,
        (await listLibraryBooks(deviceB.driver)).map((book) => ({
          id: book.id,
          packId: book.packId,
          packVersion: book.packVersion,
        })),
      );
      const diffItemV1 = diffV1.find((item) => item.entry.packId === PACK_ID);
      expect(diffItemV1?.status).toBe('not_installed');

      // ---------------------------------------------------------------
      // 3. B 下载 v1 入库
      // ---------------------------------------------------------------
      const applyV1 = await downloadAndApplyCloudPack(
        deviceB.driver,
        deviceB.secrets,
        PACK_ID,
        { fetchImpl: deviceB.fetchImpl, nowMs: env.clock.nowMs },
      );
      expect(applyV1.ok).toBe(true);
      if (!applyV1.ok) {
        throw new Error(`下载 v1 失败：${applyV1.errorCode ?? applyV1.kind}`);
      }
      expect(applyV1.action).toBe('inserted');
      expect(applyV1.packVersion).toBe(1);
      const booksAfterV1 = await listLibraryBooks(deviceB.driver);
      const installedV1 = booksAfterV1.find((book) => book.packId === PACK_ID);
      expect(installedV1?.packVersion).toBe(1);

      // ---------------------------------------------------------------
      // 4. B 在 v1 上产生学习数据：三题作答 + 两章划线 + 阅读进度
      // ---------------------------------------------------------------
      await answerQuestion(deviceB, 'q-keep', env.clock.nowMs, { selectedOptionIndex: 0 });
      await answerQuestion(deviceB, 'q-change', env.clock.nowMs, { selectedOptionIndex: 1 });
      await answerQuestion(deviceB, 'q-drop', env.clock.nowMs, { selectedBoolean: false });
      const attemptsBefore = await countTableRows(deviceB.driver, 'quiz_attempts');
      expect(attemptsBefore).toBeGreaterThanOrEqual(3);

      const hl1 = await upsertParagraphHighlight(deviceB.driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
        paragraphIndex: 0,
        quote: V1_CH1_PARA_0,
        note: '第一章批注',
        sharedToClub: true,
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      const hl2 = await upsertParagraphHighlight(deviceB.driver, {
        bookId: PACK_ID,
        chapterIndex: 1,
        paragraphIndex: 0,
        quote: V1_CH2_PARA_0,
        note: '第二章批注',
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      await saveReaderProgress(deviceB.driver, {
        bookId: PACK_ID,
        chapterIndex: 1,
        paragraphIndex: 1,
        localScrollOffset: 0,
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });

      const hlV1Ch1 = await listChapterHighlights(deviceB.driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
      });
      expect(hlV1Ch1.summary.length).toBe(0);
      const hl1Anchored = hlV1Ch1.anchored.find((row) => row.id === hl1.highlightId);
      expect(hl1Anchored?.detachedToChapterSummary).toBe(false);
      expect(hlV1Ch1.anchored.some((row) => row.id === hl2.highlightId)).toBe(false);

      const syncB1 = await syncClubNow(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(syncB1.status).toBe('synced');

      // ---------------------------------------------------------------
      // 5. 院长上传 v2；B 清单对比为可升级 v1 → v2
      // ---------------------------------------------------------------
      const uploadV2 = await uploadPackToClub(
        admin.driver,
        admin.secrets,
        { packId: PACK_ID, rawText: JSON.stringify(v2) },
        { fetchImpl: admin.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(uploadV2.ok).toBe(true);
      if (!uploadV2.ok) {
        throw new Error(`上传 v2 失败：${uploadV2.errorCode ?? uploadV2.kind}`);
      }
      const manifestV2 = await fetchCloudPackManifest(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
      });
      expect(manifestV2.ok).toBe(true);
      if (!manifestV2.ok) {
        throw new Error('拉取 v2 清单失败');
      }
      const diffV2 = diffCloudPacksWithLibrary(
        manifestV2.manifest.packs,
        (await listLibraryBooks(deviceB.driver)).map((book) => ({
          id: book.id,
          packId: book.packId,
          packVersion: book.packVersion,
        })),
      );
      const diffItemV2 = diffV2.find((item) => item.entry.packId === PACK_ID);
      expect(diffItemV2?.status).toBe('update_available');
      expect(diffItemV2?.versionTransitionLabel).toBe('v1 → v2');

      // ---------------------------------------------------------------
      // 6. B 下载并升级到 v2
      // ---------------------------------------------------------------
      const applyV2 = await downloadAndApplyCloudPack(
        deviceB.driver,
        deviceB.secrets,
        PACK_ID,
        { fetchImpl: deviceB.fetchImpl, nowMs: env.clock.nowMs },
      );
      expect(applyV2.ok).toBe(true);
      if (!applyV2.ok) {
        throw new Error(`下载 v2 失败：${applyV2.errorCode ?? applyV2.kind}`);
      }
      expect(applyV2.action).toBe('upgraded');
      expect(applyV2.packVersion).toBe(2);
      expect(applyV2.summary.staleQuestions).toBeGreaterThanOrEqual(1);
      expect(applyV2.summary.archivedQuestions).toBeGreaterThanOrEqual(1);
      expect(applyV2.summary.detachedHighlights).toBeGreaterThanOrEqual(1);

      // ---------------------------------------------------------------
      // 7. 严格校验升级无损
      // ---------------------------------------------------------------
      const bookRow = await deviceB.driver.getFirst<{ readonly pack_version: number | null }>(
        'SELECT pack_version FROM books WHERE pack_id = ?',
        [PACK_ID],
      );
      expect(bookRow?.pack_version).toBe(2);

      const attemptsAfter = await countTableRows(deviceB.driver, 'quiz_attempts');
      expect(attemptsAfter).toBe(attemptsBefore);
      expect(attemptsAfter).toBeGreaterThanOrEqual(3);
      for (const questionId of ['q-keep', 'q-change', 'q-drop']) {
        const countRow = await deviceB.driver.getFirst<{ readonly n: number }>(
          'SELECT COUNT(*) AS n FROM quiz_attempts WHERE book_id = ? AND question_id = ?',
          [PACK_ID, questionId],
        );
        expect(countRow?.n ?? 0, `缺 ${questionId} 的作答`).toBeGreaterThanOrEqual(1);
        const questionRow = await deviceB.driver.getFirst<{
          readonly id: string;
          readonly stale: number;
          readonly archived: number;
        }>('SELECT id, stale, archived FROM questions WHERE book_id = ? AND id = ?', [
          PACK_ID,
          questionId,
        ]);
        expect(questionRow?.id, `${questionId} 题行应保留`).toBe(questionId);
      }

      const qChangeRow = await deviceB.driver.getFirst<{
        readonly stale: number;
        readonly archived: number;
      }>('SELECT stale, archived FROM questions WHERE book_id = ? AND id = ?', [
        PACK_ID,
        'q-change',
      ]);
      expect(qChangeRow?.stale).toBe(1);
      expect(qChangeRow?.archived).toBe(0);
      const qKeepRow = await deviceB.driver.getFirst<{
        readonly stale: number;
        readonly archived: number;
      }>('SELECT stale, archived FROM questions WHERE book_id = ? AND id = ?', [
        PACK_ID,
        'q-keep',
      ]);
      expect(qKeepRow?.stale).toBe(0);
      expect(qKeepRow?.archived).toBe(0);
      const qDropRow = await deviceB.driver.getFirst<{
        readonly stale: number;
        readonly archived: number;
      }>('SELECT stale, archived FROM questions WHERE book_id = ? AND id = ?', [
        PACK_ID,
        'q-drop',
      ]);
      expect(qDropRow?.archived).toBe(1);

      // 第一章划线：转入 summary 桶且 quote 保留；第二章划线：仍在 anchored 桶。
      const hlAfterCh1 = await listChapterHighlights(deviceB.driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
      });
      const detached = hlAfterCh1.summary.find((row) => row.id === hl1.highlightId);
      expect(detached).not.toBeUndefined();
      expect(detached?.detachedToChapterSummary).toBe(true);
      expect(detached?.quote).toBe(V1_CH1_PARA_0);
      expect(hlAfterCh1.anchored.some((row) => row.id === hl1.highlightId)).toBe(false);

      const detachedDbRow = await deviceB.driver.getFirst<{
        readonly detached_to_chapter_summary: number;
      }>(
        'SELECT detached_to_chapter_summary FROM highlights WHERE id = ? AND book_id = ?',
        [hl1.highlightId, PACK_ID],
      );
      expect(detachedDbRow?.detached_to_chapter_summary).toBe(1);

      const hlAfterCh2 = await listChapterHighlights(deviceB.driver, {
        bookId: PACK_ID,
        chapterIndex: 1,
      });
      const keptCh2 = hlAfterCh2.anchored.find((row) => row.id === hl2.highlightId);
      expect(keptCh2).not.toBeUndefined();
      expect(keptCh2?.detachedToChapterSummary).toBe(false);

      const progress = await deviceB.driver.getFirst<{
        readonly resume_chapter_index: number;
        readonly resume_paragraph_index: number;
        readonly furthest_chapter_index: number;
        readonly furthest_paragraph_index: number;
      }>(
        `SELECT resume_chapter_index, resume_paragraph_index,
                furthest_chapter_index, furthest_paragraph_index
           FROM reading_progress WHERE book_id = ?`,
        [PACK_ID],
      );
      expect(progress).not.toBeNull();
      expect(progress?.resume_chapter_index).toBe(1);
      expect(progress?.resume_paragraph_index).toBe(1);
      expect(progress?.furthest_chapter_index).toBe(1);
      expect(progress?.furthest_paragraph_index).toBe(1);

      // ---------------------------------------------------------------
      // 8. 设备 D 无本地书拉取远端新划线 → deferred → 下载后自动重放落表
      // ---------------------------------------------------------------
      // B 在 v2 第 0 章新增一条共享划线并推送到云端。
      const remoteQuote = V2_CH1_PARA_1;
      const newHl = await upsertParagraphHighlight(deviceB.driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
        paragraphIndex: 1,
        quote: remoteQuote,
        note: '远端新划线',
        sharedToClub: true,
        highlightId: 'remote-hl-1',
        localDate: LOCAL_DATE,
        nowMs: env.clock.nowMs,
      });
      expect(newHl.highlightId).toBe('remote-hl-1');
      const syncB2 = await syncClubNow(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(syncB2.status).toBe('synced');

      // 设备 D 以同一成员身份（换机码恢复）在无本地书的干净设备上登录，
      // 才能拉取该成员的远端事件并触发延期落表（同步流按成员隔离）。
      const codeD = await generateMyTransferCode(deviceB.driver, deviceB.secrets, {
        fetchImpl: deviceB.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(codeD.ok).toBe(true);
      if (!codeD.ok) {
        throw new Error(`成员乙签发换机码失败：${codeD.errorCode ?? codeD.kind}`);
      }
      const deviceD = await env.createDevice('D');
      const recoverD = await recoverClubWithTransferCode(
        deviceD.driver,
        deviceD.secrets,
        {
          serverUrl: CLOUD_TEST_SERVER_URL,
          code: codeD.data.code,
        },
        { fetchImpl: deviceD.fetchImpl, now: () => env.clock.nowMs },
      );
      expect(recoverD.ok).toBe(true);
      if (!recoverD.ok) {
        throw new Error(`设备丁换机恢复失败：${recoverD.errorCode ?? recoverD.kind}`);
      }
      expect(recoverD.sync.status).toBe('synced');

      const syncD = await syncClubNow(deviceD.driver, deviceD.secrets, {
        fetchImpl: deviceD.fetchImpl,
        now: () => env.clock.nowMs,
      });
      expect(syncD.status).toBe('synced');

      const deferredForPack = await deviceD.driver.getFirst<{ readonly n: number }>(
        'SELECT COUNT(*) AS n FROM sync_deferred_book_states WHERE pack_key = ?',
        [PACK_ID],
      );
      expect(deferredForPack?.n ?? 0).toBeGreaterThan(0);
      const deferredNewHighlight = await deviceD.driver.getFirst<{
        readonly event_type: string;
        readonly payload_json: string;
      }>(
        `SELECT event_type, payload_json FROM sync_deferred_book_states
          WHERE pack_key = ? AND event_type = 'highlight_upsert'
            AND payload_json LIKE '%remote-hl-1%'`,
        [PACK_ID],
      );
      expect(deferredNewHighlight?.event_type).toBe('highlight_upsert');
      expect(deferredNewHighlight?.payload_json).toContain('远端新划线');

      const applyD = await downloadAndApplyCloudPack(
        deviceD.driver,
        deviceD.secrets,
        PACK_ID,
        { fetchImpl: deviceD.fetchImpl, nowMs: env.clock.nowMs },
      );
      expect(applyD.ok).toBe(true);
      if (!applyD.ok) {
        throw new Error(`设备 D 下载失败：${applyD.errorCode ?? applyD.kind}`);
      }
      expect(applyD.action).toBe('inserted');
      expect(applyD.packVersion).toBe(2);

      const deferredAfter = await deviceD.driver.getFirst<{ readonly n: number }>(
        'SELECT COUNT(*) AS n FROM sync_deferred_book_states WHERE pack_key = ?',
        [PACK_ID],
      );
      expect(deferredAfter?.n ?? 0).toBe(0);

      const dCh1 = await listChapterHighlights(deviceD.driver, {
        bookId: PACK_ID,
        chapterIndex: 0,
      });
      const replayed = [...dCh1.anchored, ...dCh1.summary].find(
        (row) => row.id === 'remote-hl-1' || row.quote === remoteQuote,
      );
      expect(replayed).not.toBeUndefined();
      expect(replayed?.quote).toBe(remoteQuote);
      expect(replayed?.notes.some((note) => note.body === '远端新划线')).toBe(true);
    } finally {
      await env.close();
    }
  });
});
