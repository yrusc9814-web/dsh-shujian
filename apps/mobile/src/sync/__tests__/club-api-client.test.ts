/**
 * ClubApiClient 协议单测（T-M4-B4）：注入假 fetchImpl（返回真 Response），
 * 断言请求头 / 请求体与响应解析；绝不断言打印 Token 明文。
 */
import { describe, expect, it } from 'vitest';

import { ClubApiClient } from '../club-api-client';

const TEST_TOKEN = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const BASE = 'https://club.example.com';

/** 记录请求的假 fetch 实现。 */
interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | null;
}

function jsonInit(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** 常量应答器：按 (method, path) 匹配返回。 */
function makeFetch(
  responder: (req: { method: string; path: string; init: RequestInit }) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; requests: RecordedRequest[] } {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const base = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const headers: Record<string, string> = {};
    if (init?.headers !== undefined) {
      const raw = init.headers as Record<string, string>;
      for (const [key, value] of Object.entries(raw)) {
        headers[key.toLowerCase()] = value;
      }
    }
    const bodyText = typeof init?.body === 'string' ? init.body : null;
    requests.push({ url: base, method: init?.method ?? 'GET', headers, body: bodyText });
    const pathOnly = base.split('?')[0] ?? base;
    return responder({ method: init?.method ?? 'GET', path: pathOnly, init: init ?? {} });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

/** 有效 member 响应体。 */
function memberBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'member-1',
    displayName: '成员甲',
    role: 'admin',
    avatarHue: 120,
    status: 'active',
    ...overrides,
  };
}

describe('ClubApiClient 公开接口', () => {
  it('authStatus 不带 Authorization 头并解析 200', async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      jsonInit(200, { ok: true, initialized: true, clubName: '测试书院' }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.authStatus();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.initialized).toBe(true);
      expect(result.data.clubName).toBe('测试书院');
    }
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe('GET');
    expect(requests[0]?.url).toBe('/api/v1/auth/status');
    expect(requests[0]?.headers.authorization).toBeUndefined();
  });

  it('bootstrap 只发送有定义的字段并校验响应', async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      jsonInit(200, {
        ok: true,
        token: 't'.repeat(64),
        expiresAtMs: 1_800_000_000_000,
        member: memberBody(),
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.bootstrap({
      bootstrapSecret: 'secret-value',
      clubName: '测试书院',
      adminDisplayName: '院长甲',
      avatarHue: 210,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.member.role).toBe('admin');
      expect(result.data.expiresAtMs).toBe(1_800_000_000_000);
    }
    const sent = JSON.parse(requests[0]?.body ?? '{}') as Record<string, unknown>;
    expect(sent.bootstrapSecret).toBe('secret-value');
    expect(sent.clubName).toBe('测试书院');
    expect(sent.adminDisplayName).toBe('院长甲');
    expect(sent.avatarHue).toBe(210);
    expect(sent.deviceLabel).toBeUndefined();
    expect(requests[0]?.headers.authorization).toBeUndefined();
  });

  it('redeemInvite 成功；redeemTransfer 带 revokeOtherSessions', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(200, {
        ok: true,
        token: 'u'.repeat(64),
        expiresAtMs: 1_800_000_000_000,
        member: memberBody({ role: 'member' }),
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const invite = await client.redeemInvite({ code: 'ABCD-2345', displayName: '成员乙' });
    expect(invite.ok).toBe(true);
    const transfer = await client.redeemTransfer({
      code: 'ABCD-2345',
      revokeOtherSessions: true,
      deviceLabel: '手机甲',
    });
    expect(transfer.ok).toBe(true);
    if (transfer.ok) {
      expect(transfer.data.member.role).toBe('member');
    }
  });

  it('200 但结构不符 → invalid_response', async () => {
    const { fetchImpl } = makeFetch(() => jsonInit(200, { ok: true, unexpected: 1 }));
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.redeemInvite({ code: 'ABCD-2345', displayName: '成员乙' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('invalid_response');
    }
  });
});

describe('ClubApiClient 错误归一', () => {
  it('429 保留 errorCode / message / lockedUntilMs', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(429, {
        ok: false,
        errorCode: 'auth.temp_locked',
        message: '尝试次数太多，先歇一会儿。',
        lockedUntilMs: 1_800_000_000_000,
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.redeemInvite({ code: 'BAD!-CODE', displayName: '成员乙' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('http');
      expect(result.status).toBe(429);
      expect(result.errorCode).toBe('auth.temp_locked');
      expect(result.message).toBe('尝试次数太多，先歇一会儿。');
      expect(result.lockedUntilMs).toBe(1_800_000_000_000);
    }
  });

  it('非 2xx 且 message 为空 → 兜底文案', async () => {
    const { fetchImpl } = makeFetch(() => new Response('oops', { status: 502 }));
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.authStatus();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('http');
      expect(result.status).toBe(502);
      expect(result.message).toBe('请求没有成功（HTTP 502）');
    }
  });

  it('任意受鉴权接口 401 归一为 unauthorized + auth.session_ended（固定本地文案，不透传敏感 message）', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(401, {
        ok: false,
        errorCode: 'auth.session_ended',
        message: `token rejected: ${TEST_TOKEN}`,
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    for (const outcome of [
      await client.me(TEST_TOKEN),
      await client.logout(TEST_TOKEN),
      await client.logoutAll(TEST_TOKEN),
      await client.createTransferCode(TEST_TOKEN),
      await client.packsManifest(TEST_TOKEN),
      await client.adminOverview(TEST_TOKEN),
    ]) {
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.kind).toBe('unauthorized');
        expect(outcome.status).toBe(401);
        expect(outcome.errorCode).toBe('auth.session_ended');
        expect(outcome.lockedUntilMs).toBeNull();
        expect(outcome.message).toBe('会话已失效，请重新加入书院');
        expect(outcome.message).not.toContain(TEST_TOKEN);
      }
    }
  });

  it('非 2xx 错误文案剔除 Token / 邀请码 / 建院密钥 / 8 位码明文', async () => {
    const token = 'tok_sensitive_9f2a7c4e8b1d6a3f';
    const code = 'ABCD-EFGH';
    const bootstrapSecret = 'bootstrap-secret-xyz-7788';
    const { fetchImpl } = makeFetch(() =>
      jsonInit(400, {
        ok: false,
        errorCode: 'sync.failed_retry',
        message: `bad request Bearer ${token} code=${code} secret=${bootstrapSecret}`,
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });

    const withInvite = await client.redeemInvite({ code, displayName: '成员乙' });
    expect(withInvite.ok).toBe(false);
    if (!withInvite.ok) {
      // 该请求自身携带的敏感值（邀请码）必须被剔除。
      expect(withInvite.message).not.toContain(code);
      expect(withInvite.message).not.toContain('ABCDEFGH');
      // 通用凭证形态（Bearer / 长 hex）也必须被剔除。
      expect(withInvite.message).not.toContain(token);
    }

    const withBootstrap = await client.bootstrap({
      bootstrapSecret,
      clubName: '测试书院',
      adminDisplayName: '院长',
    });
    expect(withBootstrap.ok).toBe(false);
    if (!withBootstrap.ok) {
      expect(withBootstrap.message).not.toContain(bootstrapSecret);
      expect(withBootstrap.message).not.toContain(token);
      expect(withBootstrap.message).not.toContain(code);
    }

    const withToken = await client.me(token);
    expect(withToken.ok).toBe(false);
    if (!withToken.ok) {
      expect(withToken.message).not.toContain(token);
    }
  });

  it('受鉴权接口携带 Bearer 头', async () => {
    const { fetchImpl, requests } = makeFetch(() => jsonInit(200, { ok: true, member: memberBody({ createdAtMs: 1, updatedAtMs: 2 }), clubName: null, session: { id: 's1', expiresAtMs: null } }));
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.me(TEST_TOKEN);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.member.id).toBe('member-1');
      expect(result.data.session.id).toBe('s1');
      expect(result.data.session.expiresAtMs).toBeNull();
    }
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
  });

  it('网络异常归一为 network', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.authStatus();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('network');
      expect(result.message).toBe('网络未连通，请稍后重试');
      expect(result.status).toBeNull();
    }
  });

  it('AbortError 归一为 timeout（立即 reject，不慢）', async () => {
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    const fetchImpl = (async () => {
      throw abort;
    }) as typeof fetch;
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl, timeoutMs: 50 });
    const result = await client.packsManifest(TEST_TOKEN);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('timeout');
      expect(result.status).toBeNull();
    }
  });

  it('短 timeoutMs 触发真实 AbortController 超时', async () => {
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      if (signal instanceof AbortSignal) {
        if (signal.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }
      throw new TypeError('no signal');
    }) as typeof fetch;
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl, timeoutMs: 30 });
    const started = Date.now();
    const result = await client.authStatus();
    const elapsed = Date.now() - started;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('timeout');
    }
    expect(elapsed).toBeLessThan(2000);
  });

  it('baseUrl 规范化去尾斜杠；空 baseUrl 抛错', () => {
    const { fetchImpl, requests } = makeFetch(() => jsonInit(200, { ok: true, initialized: false, clubName: null }));
    const client = new ClubApiClient({ baseUrl: 'https://club.example.com///', fetchImpl });
    void client.authStatus().then(() => {
      expect(requests[0]?.url).toBe('/api/v1/auth/status');
    });
    expect(() => new ClubApiClient({ baseUrl: '   ' })).toThrow();
  });
});

describe('ClubApiClient packs 接口', () => {
  it('downloadPack 返回原始文本与 x-glint-pack-version / etag 头，不做 JSON 包装', async () => {
    const rawPack = JSON.stringify({ schemaVersion: '1.0', packId: 'pack-a', packVersion: 2 });
    const { fetchImpl, requests } = makeFetch(() =>
      new Response(rawPack, {
        status: 200,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'x-glint-pack-version': '2',
          etag: '"abc123"',
        },
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.downloadPack(TEST_TOKEN, 'pack-a');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.rawText).toBe(rawPack);
      expect(result.data.packVersionHeader).toBe('2');
      expect(result.data.etag).toBe('"abc123"');
    }
    expect(requests[0]?.url).toBe('/api/v1/packs/pack-a');
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
  });

  it('downloadPack 非 2xx JSON 错误正确归一（404 import.corrupted_file）', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(404, { ok: false, errorCode: 'import.corrupted_file', message: '书包不存在' }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.downloadPack(TEST_TOKEN, 'missing-pack');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('http');
      expect(result.status).toBe(404);
      expect(result.errorCode).toBe('import.corrupted_file');
    }
  });

  it('packsManifest 宽容解析：数字字段兜底 0', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(200, {
        ok: true,
        updatedAtMs: 1_700_000_000_000,
        packs: [
          {
            packId: 'pack-a',
            packVersion: 2,
            title: '提问的艺术',
            author: '作者甲',
            kind: 'methodology',
            subtitle: null,
            summary: null,
            cover: { hue: 'leaf' },
            questionCount: 12,
            chapterCount: 3,
            cardCount: 4,
            sizeBytes: 2048,
            sha256: 'ab'.repeat(32),
            updatedAtMs: 1_700_000_000_000,
          },
          { packId: 'pack-b' },
        ],
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.packsManifest(TEST_TOKEN);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.packs).toHaveLength(2);
      const second = result.data.packs[1];
      expect(second?.packId).toBe('pack-b');
      expect(second?.packVersion).toBe(0);
      expect(second?.questionCount).toBe(0);
      expect(second?.sizeBytes).toBe(0);
      expect(result.data.updatedAtMs).toBe(1_700_000_000_000);
    }
  });

  it('packsManifest 解析 objectiveQuestionCount：仅接受有限非负数字，缺失 / 非法保持 undefined', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(200, {
        ok: true,
        updatedAtMs: 1_700_000_000_000,
        packs: [
          {
            packId: 'pack-mixed',
            packVersion: 1,
            title: '混合题包',
            author: '作者',
            kind: 'literary',
            subtitle: null,
            summary: null,
            cover: {},
            questionCount: 11,
            objectiveQuestionCount: 9,
            chapterCount: 1,
            cardCount: 0,
            sizeBytes: 100,
            sha256: 'ab'.repeat(32),
            updatedAtMs: 1_700_000_000_000,
          },
          {
            packId: 'pack-legacy',
            questionCount: 12,
          },
          {
            packId: 'pack-bad-negative',
            questionCount: 12,
            objectiveQuestionCount: -1,
          },
          {
            packId: 'pack-bad-string',
            questionCount: 12,
            objectiveQuestionCount: '9',
          },
          {
            packId: 'pack-bad-nan',
            questionCount: 12,
            objectiveQuestionCount: null,
          },
        ],
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.packsManifest(TEST_TOKEN);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.packs[0]?.objectiveQuestionCount).toBe(9);
      expect(result.data.packs[1]?.objectiveQuestionCount).toBeUndefined();
      expect(result.data.packs[1]).not.toHaveProperty('objectiveQuestionCount');
      expect(result.data.packs[2]?.objectiveQuestionCount).toBeUndefined();
      expect(result.data.packs[3]?.objectiveQuestionCount).toBeUndefined();
      expect(result.data.packs[4]?.objectiveQuestionCount).toBeUndefined();
    }
  });

  it('packsManifest updatedAtMs 缺失 → null；packs 非数组 → invalid_response', async () => {
    const { fetchImpl } = makeFetch(() => jsonInit(200, { ok: true, packs: 'nope' }));
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const bad = await client.packsManifest(TEST_TOKEN);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.kind).toBe('invalid_response');
    }
    const { fetchImpl: fetchImpl2 } = makeFetch(() => jsonInit(200, { ok: true, packs: [] }));
    const client2 = new ClubApiClient({ baseUrl: BASE, fetchImpl: fetchImpl2 });
    const good = await client2.packsManifest(TEST_TOKEN);
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.data.updatedAtMs).toBeNull();
    }
  });
});

describe('ClubApiClient 管理接口', () => {
  it('adminOverview 完整解析 members / invites / rateLimit', async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      jsonInit(200, {
        ok: true,
        members: [
          {
            id: 'member-1',
            displayName: '院长甲',
            role: 'admin',
            avatarHue: 120,
            status: 'active',
            createdAtMs: 1,
            updatedAtMs: 2,
            removedAtMs: null,
            activeSessions: 2,
          },
        ],
        invites: [
          {
            id: 'invite-1',
            note: '给妹妹',
            createdByMemberId: 'member-1',
            expiresAtMs: 3,
            createdAtMs: 4,
          },
        ],
        rateLimit: { redeemLockedUntilMs: 0, windowFailureCount: 3 },
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.adminOverview(TEST_TOKEN);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.members[0]?.activeSessions).toBe(2);
      expect(result.data.invites[0]?.note).toBe('给妹妹');
      expect(result.data.rateLimit.windowFailureCount).toBe(3);
    }
    expect(requests[0]?.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
  });

  it('createInvite / revokeInvite / resetRateLimit / 代发转移码 / 移除成员 / 移交院长', async () => {
    const { fetchImpl, requests } = makeFetch(({ method, path }) => {
      if (method === 'POST' && path === '/api/v1/admin/invites') {
        return jsonInit(200, { ok: true, code: 'ABCD-2345', id: 'i1', expiresAtMs: 100 });
      }
      if (method === 'DELETE' && path === '/api/v1/admin/invites/i1') {
        return jsonInit(200, { ok: true });
      }
      if (method === 'POST' && path === '/api/v1/admin/rate-limit/reset') {
        return jsonInit(200, { ok: true });
      }
      if (method === 'POST' && path === '/api/v1/admin/members/m2/transfer-code') {
        return jsonInit(200, { ok: true, code: 'EFGH-3456', id: 't1', expiresAtMs: 200 });
      }
      if (method === 'DELETE' && path === '/api/v1/admin/members/m2') {
        return jsonInit(200, { ok: true });
      }
      if (method === 'POST' && path === '/api/v1/admin/transfer-ownership') {
        return jsonInit(200, { ok: true });
      }
      return jsonInit(404, { ok: false, errorCode: 'not_found', message: '未找到路由' });
    });
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });

    const invite = await client.createInvite(TEST_TOKEN, { note: '给妹妹' });
    expect(invite.ok).toBe(true);
    if (invite.ok) {
      expect(invite.data.code).toBe('ABCD-2345');
    }
    expect(JSON.parse(requests[0]?.body ?? '{}')).toEqual({ note: '给妹妹' });

    const inviteNoNote = await client.createInvite(TEST_TOKEN);
    expect(inviteNoNote.ok).toBe(true);
    expect(JSON.parse(requests[1]?.body ?? '{}')).toEqual({});

    const revoke = await client.revokeInvite(TEST_TOKEN, 'i1');
    expect(revoke.ok).toBe(true);
    expect(requests[2]?.method).toBe('DELETE');

    const reset = await client.resetRateLimit(TEST_TOKEN, { revokeOpenInvites: true });
    expect(reset.ok).toBe(true);
    expect(JSON.parse(requests[3]?.body ?? '{}')).toEqual({ revokeOpenInvites: true });

    const code = await client.issueMemberTransferCode(TEST_TOKEN, 'm2');
    expect(code.ok).toBe(true);
    if (code.ok) {
      expect(code.data.code).toBe('EFGH-3456');
    }

    const remove = await client.removeMember(TEST_TOKEN, 'm2');
    expect(remove.ok).toBe(true);

    const ownership = await client.transferOwnership(TEST_TOKEN, 'm2');
    expect(ownership.ok).toBe(true);
    expect(JSON.parse(requests[6]?.body ?? '{}')).toEqual({ toMemberId: 'm2' });
  });

  it('uploadPack 发送 PUT、URL 编码路径、content-type 与原始 body，解析 entry', async () => {
    const rawPackText = JSON.stringify({
      schemaVersion: '1.0',
      packId: 'pack/需要编码',
      packVersion: 1,
      book: { title: '书', author: '作者', kind: 'methodology' },
      questions: [],
      knowledgeCards: [],
      inspirations: [],
      roleplayScenarios: [],
    });
    const { fetchImpl, requests } = makeFetch(({ path }) => {
      expect(path.startsWith('/api/v1/admin/packs/')).toBe(true);
      return jsonInit(200, {
        ok: true,
        entry: {
          packId: 'pack/需要编码',
          packVersion: 1,
          title: '书',
          author: '作者',
          kind: 'methodology',
          subtitle: null,
          summary: null,
          cover: {},
          questionCount: 0,
          chapterCount: 0,
          cardCount: 0,
          sizeBytes: 100,
          sha256: 'cd'.repeat(32),
          updatedAtMs: 5,
        },
      });
    });
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.uploadPack(TEST_TOKEN, 'pack/需要编码', rawPackText);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.entry.packVersion).toBe(1);
    }
    const req = requests[0];
    expect(req?.method).toBe('PUT');
    expect(req?.url).toBe(`/api/v1/admin/packs/${encodeURIComponent('pack/需要编码')}`);
    expect(req?.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(req?.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`);
    expect(req?.body).toBe(rawPackText);
  });

  it('uploadPack packId 不一致 / packVersion 非法 → invalid_response', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(200, {
        ok: true,
        entry: {
          packId: 'other-pack',
          packVersion: 1,
          title: '书',
          author: '作者',
          kind: 'methodology',
          subtitle: null,
          summary: null,
          cover: {},
          questionCount: 0,
          chapterCount: 0,
          cardCount: 0,
          sizeBytes: 100,
          sha256: 'cd'.repeat(32),
          updatedAtMs: 5,
        },
      }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.uploadPack(TEST_TOKEN, 'pack-a', '{"packId":"other-pack"}');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('invalid_response');
    }
  });

  it('非院长 403 保留 http kind 与服务端 errorCode', async () => {
    const { fetchImpl } = makeFetch(() =>
      jsonInit(403, { ok: false, errorCode: 'auth.session_ended', message: '会话已失效' }),
    );
    const client = new ClubApiClient({ baseUrl: BASE, fetchImpl });
    const result = await client.adminOverview(TEST_TOKEN);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('http');
      expect(result.status).toBe(403);
      expect(result.errorCode).toBe('auth.session_ended');
    }
  });
});
