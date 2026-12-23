/**
 * T-M4-B2 Batch 2 — book pack storage suite (`/api/v1/packs`, `/api/v1/admin/packs`).
 *
 * Covers: auth gate, empty manifest, upload/upgrade with byte-exact download,
 * downgrade rejection, invalid payloads and path traversal, missing objects and
 * the unbound-bucket 503 path.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { bearer, bootstrapAdmin, createTestEnv, getJson, postJson, sha256HexWebCrypto } from './helpers/test-env.mjs';
import { R2Stub } from './helpers/r2-stub.mjs';

const SECRET = '{{SECRET_batch2_packs_secret}}';
const NOON = Date.UTC(2026, 0, 15, 4, 0, 0);

const envs = [];

function makeEnv({ withBucket = true } = {}) {
  const state = { nowMs: NOON };
  const bucket = withBucket ? new R2Stub() : undefined;
  const envState = createTestEnv(() => state.nowMs, { bootstrapSecret: SECRET, bookPacks: bucket });
  envState.nowMs = NOON;
  envState.bucket = bucket;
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

/** Valid V1.0 pack fixture (schema-complete). */
function packFixture(overrides = {}) {
  return {
    schemaVersion: '1.0',
    packId: 'pack-1',
    packVersion: 1,
    book: {
      title: '测试书',
      author: '作者',
      kind: 'literary',
      subtitle: '副标题',
      summary: '简介',
      cover: { hue: 'cobalt', motif: 'overlapping_discs' },
    },
    chapters: [
      { id: 'c1', index: 0, title: '第一章', paragraphs: ['段落一', '段落二'] },
    ],
    knowledgeCards: [
      { id: 'card-1', title: '卡', frontTrigger: '前', backInsight: '后' },
    ],
    questions: [
      {
        id: 'q-1',
        type: 'single_choice',
        prompt: '题',
        referenceAnswer: '答',
        explanation: '解释',
        evidenceQuote: '引文',
        options: ['A', 'B'],
        correctOptionIndex: 0,
      },
    ],
    ...overrides,
  };
}

async function putPack(envState, token, packId, body, { raw } = {}) {
  const app = await envState.app();
  return app.request(`/api/v1/admin/packs/${packId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...(token === null ? {} : bearer(token)) },
    body: raw !== undefined ? raw : JSON.stringify(body),
  }, envState.env);
}

async function getPack(envState, token, packId) {
  const app = await envState.app();
  return app.request(`/api/v1/packs/${packId}`, {
    headers: token === null ? {} : bearer(token),
  }, envState.env);
}

// ---------------------------------------------------------------------------

describe('pack auth gate', () => {
  it('rejects anonymous reads and non-admin uploads', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);

    for (const path of ['/api/v1/packs/manifest', '/api/v1/packs/pack-1']) {
      const res = await getPack(envState, null, path.endsWith('manifest') ? 'manifest' : 'pack-1');
      expect(res.status, path).toBe(401);
      expect((await res.json()).errorCode).toBe('auth.session_ended');
    }

    const noTokenPut = await putPack(envState, null, 'pack-1', packFixture());
    expect(noTokenPut.status).toBe(401);
    expect((await noTokenPut.json()).errorCode).toBe('auth.session_ended');

    const memberPut = await putPack(envState, member.token, 'pack-1', packFixture());
    expect(memberPut.status).toBe(403);
    expect((await memberPut.json()).ok).toBe(false);
    expect(envState.bucket.dumpKeys()).toEqual([]);

    // Admin still works.
    const adminPut = await putPack(envState, admin.token, 'pack-1', packFixture());
    expect(adminPut.status).toBe(200);
  });
});

describe('pack manifest', () => {
  it('returns an empty manifest for an empty bucket', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const res = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, updatedAtMs: null, packs: [] });
  });

  it('returns 503 when the bucket binding is missing', async () => {
    const envState = makeEnv({ withBucket: false });
    const { admin } = await setupClub(envState);
    expect(envState.env.BOOK_PACKS).toBeUndefined();

    const app = await envState.app();
    const manifest = await getJson(app, '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.status).toBe(503);

    const download = await getPack(envState, admin.token, 'pack-1');
    expect(download.status).toBe(503);

    const upload = await putPack(envState, admin.token, 'pack-1', packFixture());
    expect(upload.status).toBe(503);
  });

  it('falls back to an empty manifest when manifest.json is corrupt', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    await envState.bucket.put('manifest.json', '{not json');
    const res = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, updatedAtMs: null, packs: [] });
  });
});

describe('pack upload and download', () => {
  it('uploads v1, exposes complete manifest metadata and streams identical bytes', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const fixture = packFixture();
    const rawText = JSON.stringify(fixture);

    const put = await putPack(envState, admin.token, 'pack-1', fixture);
    expect(put.status).toBe(200);
    const putBody = await put.json();
    expect(putBody.ok).toBe(true);
    const entry = putBody.entry;
    expect(entry).toEqual({
      packId: 'pack-1',
      packVersion: 1,
      title: '测试书',
      author: '作者',
      kind: 'literary',
      subtitle: '副标题',
      summary: '简介',
      cover: { hue: 'cobalt', motif: 'overlapping_discs' },
      questionCount: 1,
      objectiveQuestionCount: 1,
      chapterCount: 1,
      cardCount: 1,
      sizeBytes: Buffer.byteLength(rawText, 'utf8'),
      sha256: await sha256HexWebCrypto(rawText),
      updatedAtMs: NOON,
    });

    const manifest = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.status).toBe(200);
    expect(manifest.json.updatedAtMs).toBe(NOON);
    expect(manifest.json.packs).toHaveLength(1);
    expect(manifest.json.packs[0]).toEqual(entry);


    const download = await getPack(envState, admin.token, 'pack-1');
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toContain('application/json');
    expect(download.headers.get('x-glint-pack-id')).toBe('pack-1');
    expect(download.headers.get('x-glint-pack-version')).toBe('1');
    expect(download.headers.get('etag')).toBeTruthy();
    const downloaded = Buffer.from(await download.arrayBuffer());
    expect(downloaded.equals(Buffer.from(rawText, 'utf8'))).toBe(true);
    expect(JSON.parse(downloaded.toString('utf8'))).toEqual(fixture);

    // Stored object key + metadata.
    expect(envState.bucket.dumpKeys()).toEqual(['manifest.json', 'packs/pack-1.glint.json']);
    const head = await envState.bucket.head('packs/pack-1.glint.json');
    expect(head.customMetadata).toEqual({
      packId: 'pack-1',
      packVersion: '1',
      sha256: await sha256HexWebCrypto(rawText),
    });
    expect(head.httpMetadata.contentType).toContain('application/json');
  });

  it('records objectiveQuestionCount only for single_choice / true_false (9 objective + 2 subjective = 11 total)', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const objective = (index) => ({
      id: `q-${index}`,
      type: 'single_choice',
      prompt: `客观题 ${index}`,
      options: ['A', 'B'],
      correctOptionIndex: 0,
      referenceAnswer: 'A',
      explanation: '解析',
      evidenceQuote: '引文',
    });
    const mixed = packFixture({
      packId: 'pack-mixed',
      questions: [
        ...Array.from({ length: 9 }, (_, index) => objective(index + 1)),
        {
          id: 'q-10',
          type: 'subjective',
          prompt: '主观题一',
          referenceAnswer: '参考要点一',
          explanation: '解析',
          evidenceQuote: '引文',
        },
        {
          id: 'q-11',
          type: 'subjective',
          prompt: '主观题二',
          referenceAnswer: '参考要点二',
          explanation: '解析',
          evidenceQuote: '引文',
        },
      ],
    });

    const put = await putPack(envState, admin.token, 'pack-mixed', mixed);
    expect(put.status).toBe(200);
    const putBody = await put.json();
    expect(putBody.entry.questionCount).toBe(11);
    expect(putBody.entry.objectiveQuestionCount).toBe(9);

    const manifest = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.status).toBe(200);
    expect(manifest.json.packs[0]).toMatchObject({
      packId: 'pack-mixed',
      questionCount: 11,
      objectiveQuestionCount: 9,
    });
  });

  it('passes through legacy manifest entries without objectiveQuestionCount', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const legacyEntry = {
      packId: 'pack-legacy',
      packVersion: 1,
      title: '旧书包',
      author: '作者',
      kind: 'literary',
      subtitle: null,
      summary: null,
      cover: {},
      questionCount: 12,
      chapterCount: 1,
      cardCount: 0,
      sizeBytes: 100,
      sha256: 'ab'.repeat(32),
      updatedAtMs: NOON - 1000,
    };
    await envState.bucket.put('manifest.json', JSON.stringify({ updatedAtMs: NOON, packs: [legacyEntry] }));

    const manifest = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.status).toBe(200);
    expect(manifest.json.packs).toEqual([legacyEntry]);
    expect(manifest.json.packs[0]).not.toHaveProperty('objectiveQuestionCount');
  });

  it('upgrades to v2 in place and refreshes manifest metadata and bytes', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const v1 = packFixture();
    expect((await putPack(envState, admin.token, 'pack-1', v1)).status).toBe(200);
    const v1Text = JSON.stringify(v1);

    envState.setNow(NOON + 60_000);
    const v2 = packFixture({
      packVersion: 2,
      book: { ...packFixture().book, title: '测试书·第二版' },
    });
    const v2Text = JSON.stringify(v2);
    const putV2 = await putPack(envState, admin.token, 'pack-1', v2);
    expect(putV2.status).toBe(200);
    const entryV2 = (await putV2.json()).entry;
    expect(entryV2.packVersion).toBe(2);
    expect(entryV2.title).toBe('测试书·第二版');
    expect(entryV2.updatedAtMs).toBe(NOON + 60_000);
    expect(entryV2.sha256).toBe(await sha256HexWebCrypto(v2Text));
    expect(entryV2.sha256).not.toBe(await sha256HexWebCrypto(v1Text));
    expect(entryV2.sizeBytes).toBe(Buffer.byteLength(v2Text, 'utf8'));

    const manifest = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.json.packs).toHaveLength(1);
    expect(manifest.json.updatedAtMs).toBe(NOON + 60_000);
    expect(manifest.json.packs[0].packVersion).toBe(2);

    const download = await getPack(envState, admin.token, 'pack-1');
    expect(download.status).toBe(200);
    expect(download.headers.get('x-glint-pack-version')).toBe('2');
    const bytes = Buffer.from(await download.arrayBuffer());
    expect(bytes.equals(Buffer.from(v2Text, 'utf8'))).toBe(true);
    expect(JSON.parse(bytes.toString('utf8')).packVersion).toBe(2);
  });

  it('keeps both packs listed and sorted by updatedAtMs desc', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const packA = packFixture();
    expect((await putPack(envState, admin.token, 'pack-1', packA)).status).toBe(200);
    envState.setNow(NOON + 1_000);
    const packB = packFixture({ packId: 'pack-2' });
    expect((await putPack(envState, admin.token, 'pack-2', packB)).status).toBe(200);

    const manifest = await getJson(await envState.app(), '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.json.packs.map((entry) => entry.packId)).toEqual(['pack-2', 'pack-1']);
    expect(manifest.json.updatedAtMs).toBe(NOON + 1_000);
  });
});

describe('pack downgrade protection', () => {
  it('rejects a lower packVersion with 409 and leaves storage untouched', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const v2 = packFixture({ packVersion: 2 });
    expect((await putPack(envState, admin.token, 'pack-1', v2)).status).toBe(200);
    const bytesBefore = envState.bucket.rawBytes('packs/pack-1.glint.json').slice();
    const manifestBefore = JSON.parse(await (await envState.bucket.get('manifest.json')).text());

    envState.setNow(NOON + 120_000);
    const downgrade = await putPack(envState, admin.token, 'pack-1', packFixture({ packVersion: 1 }));
    expect(downgrade.status).toBe(409);
    const body = await downgrade.json();
    expect(body.ok).toBe(false);
    expect(body.errorCode).toBe('import.pack_version_downgrade');

    expect(envState.bucket.rawBytes('packs/pack-1.glint.json')).toEqual(bytesBefore);
    const manifestAfter = JSON.parse(await (await envState.bucket.get('manifest.json')).text());
    expect(manifestAfter).toEqual(manifestBefore);

    // Same version is allowed (idempotent re-upload) and is not a downgrade.
    const same = await putPack(envState, admin.token, 'pack-1', packFixture({ packVersion: 2 }));
    expect(same.status).toBe(200);
  });
});

describe('pack validation', () => {
  it('rejects malformed JSON, schema violations and packId mismatches', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const app = await envState.app();

    const invalidJson = await putPack(envState, admin.token, 'pack-1', null, { raw: '{not json' });
    expect(invalidJson.status).toBe(400);
    expect((await invalidJson.json()).errorCode).toBe('import.glint_json_invalid');

    const emptyBody = await putPack(envState, admin.token, 'pack-1', null, { raw: '   ' });
    expect(emptyBody.status).toBe(400);
    expect((await emptyBody.json()).errorCode).toBe('import.glint_json_invalid');

    const missingFields = packFixture();
    delete missingFields.questions;
    const missing = await putPack(envState, admin.token, 'pack-1', missingFields);
    expect(missing.status).toBe(400);
    expect((await missing.json()).errorCode).toBe('import.glint_json_invalid');

    const unknownField = await putPack(envState, admin.token, 'pack-1', packFixture({ surprise: true }));
    expect(unknownField.status).toBe(400);
    expect((await unknownField.json()).errorCode).toBe('import.glint_json_invalid');

    const unknownBookField = await putPack(
      envState,
      admin.token,
      'pack-1',
      packFixture({ book: { ...packFixture().book, publisher: '某社' } }),
    );
    expect(unknownBookField.status).toBe(400);

    const badHue = await putPack(
      envState,
      admin.token,
      'pack-1',
      packFixture({ book: { ...packFixture().book, cover: { hue: 'indigo' } } }),
    );
    expect(badHue.status).toBe(400);

    const badVersion = await putPack(envState, admin.token, 'pack-1', packFixture({ schemaVersion: '2.0' }));
    expect(badVersion.status).toBe(400);

    const mismatch = await putPack(envState, admin.token, 'pack-other', packFixture());
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json()).errorCode).toBe('import.pack_id_mismatch');

    // Nothing was persisted by any of the rejected uploads.
    expect(envState.bucket.dumpKeys()).toEqual([]);
    const manifest = await getJson(app, '/api/v1/packs/manifest', envState.env, bearer(admin.token));
    expect(manifest.json).toEqual({ ok: true, updatedAtMs: null, packs: [] });
  });

  it('rejects traversal-shaped pack ids on upload, download and highlight lookups', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const app = await envState.app();

    // Upload path: `..` inside the id is refused before touching storage.
    for (const badId of ['a..b', 'a.b..c']) {
      const res = await app.request(`/api/v1/admin/packs/${encodeURIComponent(badId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...bearer(admin.token) },
        body: JSON.stringify(packFixture({ packId: badId })),
      }, envState.env);
      expect(res.status, `upload ${badId}`).toBe(400);
      expect((await res.json()).errorCode, `upload ${badId}`).toBe('import.glint_json_invalid');
    }
    // Bare `.` / `..` are normalized away by the URL parser itself → no route.
    for (const badId of ['..', '.']) {
      const res = await app.request(`/api/v1/admin/packs/${encodeURIComponent(badId)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...bearer(admin.token) },
        body: JSON.stringify(packFixture({ packId: 'pack-1' })),
      }, envState.env);
      expect([400, 404], `upload ${badId}`).toContain(res.status);
    }
    // Whitespace / encoded slash ids are not in the whitelist either.
    for (const badId of ['bad%20id', 'a%2Fb']) {
      const res = await app.request(`/api/v1/admin/packs/${badId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', ...bearer(admin.token) },
        body: JSON.stringify(packFixture({ packId: 'pack-1' })),
      }, envState.env);
      expect([400, 404], `upload ${badId}`).toContain(res.status);
      if (res.status === 400) {
        expect((await res.json()).errorCode).toBe('import.glint_json_invalid');
      }
    }

    // Download path: same whitelist.
    for (const badId of ['a..b', 'bad%20id', 'a%2Fb']) {
      const res = await app.request(`/api/v1/packs/${badId}`, { headers: bearer(admin.token) }, envState.env);
      expect(res.status, `download ${badId}`).toBe(400);
      expect((await res.json()).errorCode, `download ${badId}`).toBe('import.glint_json_invalid');
    }
    // Bare `..` collapses during URL normalization, so it can never reach storage.
    const bareDots = await app.request('/api/v1/packs/..', { headers: bearer(admin.token) }, envState.env);
    expect(bareDots.status).toBe(404);

    // A genuine traversal attempt cannot escape the packs/ prefix.
    const traversal = await app.request('/api/v1/packs/..%2Fsecret', { headers: bearer(admin.token) }, envState.env);
    expect([400, 404]).toContain(traversal.status);
    expect(envState.bucket.dumpKeys()).toEqual([]);

    expect(envState.bucket.dumpKeys()).toEqual([]);
  });

  it('returns 404 import.corrupted_file for a missing pack', async () => {
    const envState = makeEnv();
    const { admin } = await setupClub(envState);
    const res = await getPack(envState, admin.token, 'not-found');
    expect(res.status).toBe(404);
    expect((await res.json()).errorCode).toBe('import.corrupted_file');
  });
});
