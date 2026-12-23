/**
 * T-M4-B5b — 纯 D1 分块书包存储（免 R2）契约测试。
 *
 * 覆盖：
 * 1. `BOOK_PACKS_BACKEND='d1'` 且不传 `BOOK_PACKS` 绑定：
 *    - >512KB（>=3 个 256KB 分块）的合法书包上传；
 *    - 清单读取返回 entry；
 *    - 下载返回字节级精确内容、非空 etag、x-glint-pack-version；
 *    - D1 元数据表有行、分块表块数 >= 3、chunk_index 从 0 连续；
 *    - 冲榜赛从 D1 书包抽 10 题开赛且未交卷不泄露答案字段；
 * 2. 重新上传新版本（更小）时旧分块被原子替换、无残留旧分块、内容字节精确；
 * 3. 未传 `BOOK_PACKS` 且未设 `BOOK_PACKS_BACKEND` 时保持 503（不破坏既有契约）；
 * 4. 同时传入 `BOOK_PACKS` 与 `BOOK_PACKS_BACKEND='d1'` 时优先 R2（100% 兼容）。
 */

import { afterAll, describe, expect, it } from 'vitest';
import { D1BookPackStore, resolveBookPacksStore } from '../src/d1-pack-store.ts';
import { bearer, bootstrapAdmin, createTestEnv, getJson, postJson, sha256HexWebCrypto } from './helpers/test-env.mjs';
import { R2Stub } from './helpers/r2-stub.mjs';

const SECRET = '{{SECRET_b5b_d1_packs_secret}}';
const NOON = Date.UTC(2026, 0, 16, 4, 0, 0);
const FRIDAY_NOON = Date.UTC(2026, 0, 16, 4, 0, 0);
const CHUNK_SIZE = 256 * 1024;
const PACK_OBJECT_KEY = ['packs', 'd1-big-pack.glint.json'].join('/');

const envs = [];

function makeEnv(options = {}) {
  const backend = Object.hasOwn(options, 'backend') ? options.backend : 'd1';
  const bookPacks = options.bookPacks;
  const state = { nowMs: NOON };
  const envState = createTestEnv(() => state.nowMs, {
    bootstrapSecret: SECRET,
    bookPacksBackend: backend,
    bookPacks,
  });
  envState.nowMs = NOON;
  envState.setNow = (ms) => {
    state.nowMs = ms;
  };
  envs.push(envState);
  return envState;
}

afterAll(() => {
  for (const envState of envs) {
    try {
      envState.close();
    } catch {
      // already closed
    }
  }
});

async function setupClub(envState) {
  const admin = await bootstrapAdmin(envState);
  const app = await envState.app();
  const invite = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
  expect(invite.status).toBe(200);
  const redeem = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.json.code, displayName: '成员甲' }, envState.env);
  expect(redeem.status).toBe(200);
  return { admin, member: redeem.json };
}

/** 构造合法书包（12 道客观题 + 超长章节正文，用于多分块）。 */
function bigPackFixture(packId, packVersion = 1, { bigTextLength = 40000 } = {}) {
  const questions = [];
  for (let i = 0; i < 10; i += 1) {
    questions.push({
      id: `q-${i + 1}`,
      type: 'single_choice',
      prompt: `第 ${i + 1} 题：选择正确答案`,
      options: ['甲', '乙', '丙'],
      correctOptionIndex: i % 3,
      referenceAnswer: '甲',
      explanation: `第 ${i + 1} 题解析`,
      evidenceQuote: '证据引文',
      chapterIndex: 0,
    });
  }
  questions.push({
    id: 'q-11',
    type: 'true_false',
    prompt: '第 11 题：判断题',
    correctAnswer: true,
    referenceAnswer: '正确',
    explanation: '判断题解析',
    evidenceQuote: '证据引文',
    chapterIndex: 0,
  });
  questions.push({
    id: 'q-12',
    type: 'true_false',
    prompt: '第 12 题：判断题',
    correctAnswer: false,
    referenceAnswer: '错误',
    explanation: '判断题解析',
    evidenceQuote: '证据引文',
    chapterIndex: 0,
  });
  return {
    schemaVersion: '1.0',
    packId,
    packVersion,
    book: {
      title: `D1 大书包 v${packVersion}`,
      author: '作者',
      kind: 'literary',
      subtitle: '副标题',
      summary: '简介',
      cover: { hue: 'cobalt', motif: 'overlapping_discs' },
    },
    chapters: [
      {
        id: 'c1',
        index: 0,
        title: '第一章',
        paragraphs: ['长正文段落'.repeat(bigTextLength)],
      },
    ],
    knowledgeCards: [{ id: 'card-1', title: '卡', frontTrigger: '前', backInsight: '后' }],
    questions,
  };
}

async function putPack(envState, token, packId, body) {
  const app = await envState.app();
  return app.request(`/api/v1/admin/packs/${packId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...bearer(token) },
    body: JSON.stringify(body),
  }, envState.env);
}

async function getPack(envState, token, packId) {
  const app = await envState.app();
  return app.request(`/api/v1/packs/${packId}`, {
    headers: bearer(token),
  }, envState.env);
}

function countChunks(envState, objectKey) {
  const row = envState.db.raw().prepare('SELECT COUNT(*) AS n FROM d1_book_pack_chunks WHERE object_key = ?').get(objectKey);
  return Number(row.n);
}

function chunkIndexes(envState, objectKey) {
  return envState.db
    .raw()
    .prepare('SELECT chunk_index FROM d1_book_pack_chunks WHERE object_key = ? ORDER BY chunk_index ASC')
    .all(objectKey)
    .map((row) => Number(row.chunk_index));
}

// ---------------------------------------------------------------------------

describe('纯 D1 分块书包存储（BOOK_PACKS_BACKEND=d1，无 R2 绑定）', () => {
  it('上传多块大书包、清单可见、下载字节精确、D1 分块/元数据正确、冲榜赛可抽 10 题', async () => {
    const envState = makeEnv();
    // 确认未传 R2 绑定，仅靠 BOOK_PACKS_BACKEND='d1'。
    expect(envState.env.BOOK_PACKS).toBeUndefined();
    expect(envState.env.BOOK_PACKS_BACKEND).toBe('d1');

    const { admin } = await setupClub(envState);
    const fixture = bigPackFixture('d1-big-pack', 1);
    const rawText = JSON.stringify(fixture);
    const rawBytes = Buffer.from(rawText, 'utf8');
    expect(rawBytes.byteLength).toBeGreaterThan(512 * 1024);

    // -- 上传 -----------------------------------------------------------------
    const put = await putPack(envState, admin.token, 'd1-big-pack', fixture);
    expect(put.status).toBe(200);
    const putBody = await put.json();
    expect(putBody.ok).toBe(true);
    const entry = putBody.entry;
    const expectedSha = await sha256HexWebCrypto(rawText);
    expect(entry).toEqual({
      packId: 'd1-big-pack',
      packVersion: 1,
      title: 'D1 大书包 v1',
      author: '作者',
      kind: 'literary',
      subtitle: '副标题',
      summary: '简介',
      cover: { hue: 'cobalt', motif: 'overlapping_discs' },
      questionCount: 12,
      objectiveQuestionCount: 12,
      chapterCount: 1,
      cardCount: 1,
      sizeBytes: rawBytes.byteLength,
      sha256: expectedSha,
      updatedAtMs: NOON,
    });

    // -- D1 元数据表与分块表 ---------------------------------------------------
    const metaRow = envState.db
      .raw()
      .prepare('SELECT object_key, size_bytes, http_etag, custom_metadata_json, updated_at_ms FROM d1_book_pack_objects WHERE object_key = ?')
      .get(PACK_OBJECT_KEY);
    expect(metaRow).toBeTruthy();
    expect(Number(metaRow.size_bytes)).toBe(rawBytes.byteLength);
    expect(metaRow.http_etag).toMatch(/^"[0-9a-f]+"$/);
    expect(JSON.parse(metaRow.custom_metadata_json)).toEqual({
      packId: 'd1-big-pack',
      packVersion: '1',
      sha256: expectedSha,
    });
    expect(Number(metaRow.updated_at_ms)).toBeGreaterThan(0);

    const expectedChunkCount = Math.ceil(rawBytes.byteLength / CHUNK_SIZE);
    expect(expectedChunkCount).toBeGreaterThanOrEqual(3);
    expect(countChunks(envState, PACK_OBJECT_KEY)).toBe(expectedChunkCount);
    expect(chunkIndexes(envState, PACK_OBJECT_KEY)).toEqual(
      Array.from({ length: expectedChunkCount }, (_, index) => index),
    );

    // -- 清单读取 -------------------------------------------------------------
    const manifest = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.status).toBe(200);
    expect(manifest.json.updatedAtMs).toBe(NOON);
    expect(manifest.json.packs).toHaveLength(1);
    expect(manifest.json.packs[0]).toEqual(entry);

    // -- 下载（字节精确 + 头部）------------------------------------------------
    const download = await getPack(envState, admin.token, 'd1-big-pack');
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toContain('application/json');
    expect(download.headers.get('x-glint-pack-id')).toBe('d1-big-pack');
    expect(download.headers.get('x-glint-pack-version')).toBe('1');
    expect(download.headers.get('etag')).toBeTruthy();
    const downloaded = Buffer.from(await download.arrayBuffer());
    expect(downloaded.byteLength).toBe(rawBytes.byteLength);
    expect(downloaded.equals(rawBytes)).toBe(true);
    expect(JSON.parse(downloaded.toString('utf8'))).toEqual(fixture);

    // -- 冲榜赛从 D1 书包抽题开赛 ----------------------------------------------
    // 同一周/同一天：用周五中午附近时间以便当前周有效。
    envState.setNow(FRIDAY_NOON);
    const app = await envState.app();
    const created = await postJson(
      app,
      '/api/v1/admin/sprints',
      { packId: 'd1-big-pack', title: 'D1 冲榜赛' },
      envState.env,
      bearer(admin.token),
    );
    expect(created.status).toBe(200);
    expect(created.json.ok).toBe(true);
    expect(created.json.sprint.packId).toBe('d1-big-pack');
    expect(created.json.sprint.packVersion).toBe(1);

    const current = await getJson(app, '/api/v1/sprints/current', envState.env, bearer(admin.token));
    expect(current.status).toBe(200);
    expect(current.json.questions).toHaveLength(10);
    const rawCurrent = JSON.stringify(current.json);
    expect(rawCurrent).not.toContain('correctOptionIndex');
    expect(rawCurrent).not.toContain('correctBoolean');
    expect(rawCurrent).not.toContain('explanation');
    for (const question of current.json.questions) {
      expect(question).not.toHaveProperty('correctOptionIndex');
      expect(question).not.toHaveProperty('correctBoolean');
      expect(question).not.toHaveProperty('explanation');
    }
  });

  it('重新上传新版本（更小）时原子替换旧分块，无旧分块残留且字节精确', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);

    const v1 = bigPackFixture('d1-big-pack', 1);
    const v1Bytes = Buffer.from(JSON.stringify(v1), 'utf8');
    expect(v1Bytes.byteLength).toBeGreaterThan(512 * 1024);
    expect((await putPack(envState, admin.token, 'd1-big-pack', v1)).status).toBe(200);
    const chunksV1 = countChunks(envState, PACK_OBJECT_KEY);
    expect(chunksV1).toBeGreaterThanOrEqual(3);

    const downloadV1 = await getPack(envState, admin.token, 'd1-big-pack');
    expect(downloadV1.status).toBe(200);
    const etagV1 = downloadV1.headers.get('etag');
    expect(etagV1).toBeTruthy();

    // v2 显著变小（单分块），且内容完全不同。
    envState.setNow(NOON + 60_000);
    const v2 = bigPackFixture('d1-big-pack', 2, { bigTextLength: 10 });
    const v2Text = JSON.stringify(v2);
    const v2Bytes = Buffer.from(v2Text, 'utf8');
    expect(v2Bytes.byteLength).toBeLessThan(CHUNK_SIZE);
    const putV2 = await putPack(envState, admin.token, 'd1-big-pack', v2);
    expect(putV2.status).toBe(200);
    const entryV2 = (await putV2.json()).entry;
    expect(entryV2.packVersion).toBe(2);
    expect(entryV2.sizeBytes).toBe(v2Bytes.byteLength);
    expect(entryV2.sha256).toBe(await sha256HexWebCrypto(v2Text));
    expect(entryV2.updatedAtMs).toBe(NOON + 60_000);

    // 旧分块被原子替换：仅剩 1 块且序号为 0，无旧多余 chunk 残留。
    expect(countChunks(envState, PACK_OBJECT_KEY)).toBe(1);
    expect(chunkIndexes(envState, PACK_OBJECT_KEY)).toEqual([0]);

    const metaRow = envState.db
      .raw()
      .prepare('SELECT size_bytes, custom_metadata_json FROM d1_book_pack_objects WHERE object_key = ?')
      .get(PACK_OBJECT_KEY);
    expect(Number(metaRow.size_bytes)).toBe(v2Bytes.byteLength);
    expect(JSON.parse(metaRow.custom_metadata_json).packVersion).toBe('2');

    const manifest = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.json.packs).toHaveLength(1);
    expect(manifest.json.packs[0].packVersion).toBe(2);

    const downloadV2 = await getPack(envState, admin.token, 'd1-big-pack');
    expect(downloadV2.status).toBe(200);
    expect(downloadV2.headers.get('x-glint-pack-version')).toBe('2');
    expect(downloadV2.headers.get('etag')).toBeTruthy();
    expect(downloadV2.headers.get('etag')).not.toBe(etagV1);
    const downloaded = Buffer.from(await downloadV2.arrayBuffer());
    expect(downloaded.byteLength).toBe(v2Bytes.byteLength);
    expect(downloaded.equals(v2Bytes)).toBe(true);
    expect(JSON.parse(downloaded.toString('utf8')).packVersion).toBe(2);
  });

  it('未传 BOOK_PACKS 且未设 BOOK_PACKS_BACKEND 时书包接口与冲榜赛仍返回 503', async () => {
    const envState = makeEnv({ backend: undefined });
    expect(envState.env.BOOK_PACKS).toBeUndefined();
    expect(envState.env.BOOK_PACKS_BACKEND).toBeUndefined();
    const { admin } = await setupClub(envState);
    const app = await envState.app();

    const manifest = await getJson(app, '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.status).toBe(503);
    expect(manifest.json.errorCode).toBe('sync.failed_retry');

    const download = await getPack(envState, admin.token, 'd1-big-pack');
    expect(download.status).toBe(503);

    const upload = await putPack(envState, admin.token, 'd1-big-pack', bigPackFixture('d1-big-pack', 1, { bigTextLength: 5 }));
    expect(upload.status).toBe(503);

    const sprint = await postJson(app, '/api/v1/admin/sprints', { packId: 'd1-big-pack' }, envState.env, bearer(admin.token));
    expect(sprint.status).toBe(503);
    expect(sprint.json.errorCode).toBe('sync.failed_retry');

    // 没有任何 D1 书包数据写入。
    expect(countChunks(envState, PACK_OBJECT_KEY)).toBe(0);
  });

  it('同时传入 BOOK_PACKS 与 BOOK_PACKS_BACKEND=d1 时优先使用 BOOK_PACKS（100% 兼容）', async () => {
    const bucket = new R2Stub();
    const envState = makeEnv({ backend: 'd1', bookPacks: bucket });
    const { admin } = await setupClub(envState);
    expect(envState.env.BOOK_PACKS).toBe(bucket);

    const fixture = bigPackFixture('d1-big-pack', 1, { bigTextLength: 5 });
    const put = await putPack(envState, admin.token, 'd1-big-pack', fixture);
    expect(put.status).toBe(200);

    expect(bucket.dumpKeys()).toContain(PACK_OBJECT_KEY);
    expect(bucket.dumpKeys()).toContain('manifest.json');
    expect(countChunks(envState, PACK_OBJECT_KEY)).toBe(0);

    const download = await getPack(envState, admin.token, 'd1-big-pack');
    expect(download.status).toBe(200);
    const downloaded = Buffer.from(await download.arrayBuffer());
    expect(downloaded.equals(Buffer.from(JSON.stringify(fixture), 'utf8'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 直接针对 D1BookPackStore 的边界与损坏数据失败测试
// ---------------------------------------------------------------------------

describe('D1BookPackStore 边界与损坏数据校验', () => {
  function directStore(envState) {
    const store = resolveBookPacksStore(envState.env);
    expect(store).toBeInstanceOf(D1BookPackStore);
    return store;
  }

  async function putAndExpectRoundTrip(envState, store, key, bytes, expectedChunks) {
    await store.put(key, bytes, { customMetadata: { tag: key } });
    expect(countChunks(envState, key)).toBe(expectedChunks);
    expect(chunkIndexes(envState, key)).toEqual(Array.from({ length: expectedChunks }, (_, i) => i));

    const got = await store.get(key);
    expect(got).not.toBeNull();
    expect(got.size).toBe(bytes.byteLength);
    expect(got.key).toBe(key);
    expect(got.customMetadata).toEqual({ tag: key });
    expect(got.body).toBeInstanceOf(Uint8Array);
    expect(got.body.byteLength).toBe(bytes.byteLength);
    expect(Buffer.from(got.body).equals(Buffer.from(bytes))).toBe(true);
    const ab = Buffer.from(await got.arrayBuffer());
    expect(ab.byteLength).toBe(bytes.byteLength);
    expect(ab.equals(Buffer.from(bytes))).toBe(true);
  }

  it('空字节、恰好 256KB、恰好 512KB+1、非 UTF-8 二进制字节：分块数正确且字节精确一致', async () => {
    const envState = makeEnv();
    const store = directStore(envState);

    const cases = [
      { name: 'empty', bytes: new Uint8Array(0), chunks: 1 },
      { name: 'exact-256kb', bytes: new Uint8Array(CHUNK_SIZE).fill(0x61), chunks: 1 },
      {
        name: 'exact-512kb-plus-1',
        bytes: Uint8Array.from({ length: 2 * CHUNK_SIZE + 1 }, (_, i) => i & 0xff),
        chunks: 3,
      },
      {
        name: 'non-utf8-binary',
        bytes: Uint8Array.from({ length: 2 * CHUNK_SIZE + 257 }, (_, i) => i & 0xff),
        chunks: 3,
      },
    ];

    for (const { name, bytes, chunks } of cases) {
      await putAndExpectRoundTrip(envState, store, `direct/${name}`, bytes, chunks);
    }

    // 空对象：chunk 存在且长度为 0，text() 为空串。
    const empty = await store.get('direct/empty');
    expect(empty).not.toBeNull();
    expect(empty.size).toBe(0);
    expect(await empty.text()).toBe('');
    expect(await empty.arrayBuffer()).toEqual(new ArrayBuffer(0));
  });

  it('size_bytes 大于实际总字节时 get() 抛错', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    const key = 'direct/bad-size-larger';
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
    await store.put(key, bytes);
    envState.db.raw().prepare('UPDATE d1_book_pack_objects SET size_bytes = ? WHERE object_key = ?').run(bytes.byteLength + 1, key);
    await expect(store.get(key)).rejects.toThrow();
  });

  it('size_bytes 小于实际总字节时 get() 抛错（不静默截断）', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    const key = 'direct/bad-size-smaller';
    const bytes = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
    await store.put(key, bytes);
    envState.db.raw().prepare('UPDATE d1_book_pack_objects SET size_bytes = ? WHERE object_key = ?').run(bytes.byteLength - 1, key);
    await expect(store.get(key)).rejects.toThrow();
  });

  it('size_bytes 非有限非负整数（-1 / 1.5 / 文本）时 get() 抛错', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    const bytes = Uint8Array.from({ length: 10 }, (_, i) => i);
    for (const [name, badSize] of [['neg', -1], ['fraction', 1.5], ['text', 'abc']]) {
      const key = `direct/bad-size-${name}`;
      await store.put(key, bytes);
      envState.db.raw().prepare('UPDATE d1_book_pack_objects SET size_bytes = ? WHERE object_key = ?').run(badSize, key);
      await expect(store.get(key)).rejects.toThrow();
    }
  });

  it('删除中间分块造成序号不连续时 get() 抛错', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    const key = 'direct/missing-chunk';
    const bytes = Uint8Array.from({ length: 2 * CHUNK_SIZE + 1 }, (_, i) => i & 0xff);
    await store.put(key, bytes);
    expect(countChunks(envState, key)).toBe(3);
    envState.db.raw().prepare('DELETE FROM d1_book_pack_chunks WHERE object_key = ? AND chunk_index = ?').run(key, 1);
    expect(chunkIndexes(envState, key)).toEqual([0, 2]);
    await expect(store.get(key)).rejects.toThrow();
  });

  it('分块长度超过 256KB 时 get() 抛错', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    const key = 'direct/oversize-chunk';
    const bytes = Uint8Array.from({ length: CHUNK_SIZE + 10 }, (_, i) => i & 0xff);
    await store.put(key, bytes);
    expect(countChunks(envState, key)).toBe(2);
    const oversized = new Uint8Array(CHUNK_SIZE + 1).fill(0x7a);
    envState.db
      .raw()
      .prepare('UPDATE d1_book_pack_chunks SET data = ? WHERE object_key = ? AND chunk_index = ?')
      .run(Buffer.from(oversized), key, 0);
    await expect(store.get(key)).rejects.toThrow();
  });

  it('custom_metadata_json 为非法 JSON 时 get() 抛错', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    const key = 'direct/bad-meta-json';
    await store.put(key, Uint8Array.from([1, 2, 3]));
    envState.db
      .raw()
      .prepare('UPDATE d1_book_pack_objects SET custom_metadata_json = ? WHERE object_key = ?')
      .run('{not-json', key);
    await expect(store.get(key)).rejects.toThrow();
  });

  it('custom_metadata_json 为数组 / null / 字符串（非对象）时 get() 抛错', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    for (const badMeta of ['[]', 'null', '"str"', '123']) {
      const key = `direct/bad-meta-shape-${encodeURIComponent(badMeta)}`;
      await store.put(key, Uint8Array.from([4, 5, 6]));
      envState.db
        .raw()
        .prepare('UPDATE d1_book_pack_objects SET custom_metadata_json = ? WHERE object_key = ?')
        .run(badMeta, key);
      await expect(store.get(key)).rejects.toThrow();
    }
  });

  it('不存在的对象返回 null', async () => {
    const envState = makeEnv();
    const store = directStore(envState);
    expect(await store.get('direct/does-not-exist')).toBeNull();
  });
});
