/**
 * Cloud auth API main suite (T-M4-B1).
 *
 * Every test case runs against an isolated temp DB seeded with the 0001
 * migration, so rate-limit failure counters never leak across cases.
 * Clock is an injectable mutable variable so time can be advanced freely.
 */

import { afterAll, describe, expect, it } from 'vitest';
import {
  bearer,
  bootstrapAdmin,
  createTestEnv,
  deleteJson,
  dumpAllCells,
  getJson,
  normalizeCodeLikeWorker,
  postJson,
  sha256HexWebCrypto,
} from './helpers/test-env.mjs';

const BASE = 1_700_000_000_000_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const SESSION_TTL_MS = 90 * DAY_MS;
const TRANSFER_TTL_MS = 600_000;
const INVITE_TTL_MS = 24 * HOUR_MS;

/** Global registries for the zero-plaintext sweep. */
const issuedTokens = [];
const issuedInviteCodes = [];
const issuedTransferCodes = [];

const envs = [];

/** Create a fresh env bound to the mutable clock `state.nowMs`. */
function makeEnv({ secret = 'bootstrap-secret-test', register = true } = {}) {
  const state = { nowMs: BASE };
  const envState = createTestEnv(() => state.nowMs, { bootstrapSecret: secret });
  envState.nowMs = BASE;
  envState.state = state;
  envState.advance = (ms) => {
    state.nowMs += ms;
  };
  envState.setNow = (ms) => {
    state.nowMs = ms;
  };
  if (register) envs.push(envState);
  return envState;
}

function recordCredentials({ token, inviteCode, transferCode } = {}) {
  if (token !== undefined && token !== null) issuedTokens.push(token);
  if (inviteCode !== undefined && inviteCode !== null) issuedInviteCodes.push(inviteCode);
  if (transferCode !== undefined && transferCode !== null) issuedTransferCodes.push(transferCode);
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

// ---------------------------------------------------------------------------
// Basic endpoints
// ---------------------------------------------------------------------------

describe('basic endpoints', () => {
  it('GET /health returns ok', async () => {
    const envState = makeEnv();
    const app = await envState.app();
    const res = await app.request('/health', undefined, envState.env);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.service).toBe('glint-cloud');
    expect(body.copyCatalog.errors).toBeGreaterThan(0);
    expect(body.copyCatalog.emptyStates).toBeGreaterThan(0);
  });

  it('GET /api/v1/auth/status starts uninitialized', async () => {
    const envState = makeEnv();
    const app = await envState.app();
    const res = await app.request('/api/v1/auth/status', undefined, envState.env);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, initialized: false, clubName: null });
  });
});

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

describe('bootstrap', () => {
  it('403 when secret not configured', async () => {
    const envState = makeEnv({ secret: '' });
    const app = await envState.app();
    const res = await postJson(app, '/api/v1/auth/bootstrap', {
      bootstrapSecret: 'anything',
      clubName: '书院',
      adminDisplayName: '院长',
    }, envState.env);
    expect(res.status).toBe(403);
    expect(res.json.errorCode).toBe('auth.bootstrap_forbidden');
  });

  it('403 with wrong secret', async () => {
    const envState = makeEnv({ secret: 'right-secret' });
    const app = await envState.app();
    const res = await postJson(app, '/api/v1/auth/bootstrap', {
      bootstrapSecret: 'wrong-secret',
      clubName: '书院',
      adminDisplayName: '院长',
    }, envState.env);
    expect(res.status).toBe(403);
    expect(res.json.errorCode).toBe('auth.bootstrap_forbidden');
    // nothing written
    const meta = envState.db.prepare('SELECT club_initialized FROM club_meta WHERE id = 1').first();
    expect(meta.club_initialized).toBe(0);
  });

  it('succeeds with correct secret: 90-day token, club name, initialized status', async () => {
    const envState = makeEnv();
    const app = await envState.app();
    const res = await postJson(app, '/api/v1/auth/bootstrap', {
      bootstrapSecret: 'bootstrap-secret-test',
      clubName: '测试书院',
      adminDisplayName: '院长',
      avatarHue: 300,
    }, envState.env);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.expiresAtMs).toBe(BASE + SESSION_TTL_MS);
    expect(res.json.member.role).toBe('admin');
    expect(res.json.member.displayName).toBe('院长');
    recordCredentials({ token: res.json.token });

    const status = await getJson(app, '/api/v1/auth/status', envState.env);
    expect(status.json).toEqual({ ok: true, initialized: true, clubName: '测试书院' });

    const me = await getJson(app, '/api/v1/auth/me', envState.env, bearer(res.json.token));
    expect(me.status).toBe(200);
    expect(me.json.member.role).toBe('admin');
    expect(me.json.clubName).toBe('测试书院');
    expect(me.json.session.expiresAtMs).toBe(BASE + SESSION_TTL_MS);
  });

  it('second bootstrap is 403 even with correct secret', async () => {
    const envState = makeEnv();
    await bootstrapAdmin(envState);
    const app = await envState.app();
    const res = await postJson(app, '/api/v1/auth/bootstrap', {
      bootstrapSecret: 'bootstrap-secret-test',
      clubName: '书院二',
      adminDisplayName: '院长二',
    }, envState.env);
    expect(res.status).toBe(403);
    const members = envState.db.prepare('SELECT COUNT(*) AS n FROM members').first();
    expect(members.n).toBe(1);
  });

  it('concurrent bootstrap: exactly one 200 and one 403', async () => {
    const envState = makeEnv();
    const app = await envState.app();
    const body = {
      bootstrapSecret: 'bootstrap-secret-test',
      clubName: '并发书院',
      adminDisplayName: '院长',
    };
    const [r1, r2] = await Promise.all([
      postJson(app, '/api/v1/auth/bootstrap', body, envState.env),
      postJson(app, '/api/v1/auth/bootstrap', body, envState.env),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 403]);
    const members = envState.db.prepare('SELECT COUNT(*) AS n FROM members').first();
    expect(members.n).toBe(1);
    const sessions = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions').first();
    expect(sessions.n).toBe(1);
    const winner = r1.status === 200 ? r1 : r2;
    recordCredentials({ token: winner.json?.token });
  });

  it('malformed request bodies return 4xx without crashing', async () => {
    const envState = makeEnv();
    const app = await envState.app();
    const cases = [
      ['no body', undefined],
      ['array body', [1, 2, 3]],
      ['missing fields', {}],
      ['missing secret', { clubName: '书院', adminDisplayName: '院长' }],
      ['missing clubName', { bootstrapSecret: 'bootstrap-secret-test', adminDisplayName: '院长' }],
      ['missing adminDisplayName', { bootstrapSecret: 'bootstrap-secret-test', clubName: '书院' }],
      ['empty strings', { bootstrapSecret: '', clubName: '', adminDisplayName: '' }],
      ['clubName too long', { bootstrapSecret: 'bootstrap-secret-test', clubName: '长'.repeat(41), adminDisplayName: '院长' }],
      ['bad avatarHue', { bootstrapSecret: 'bootstrap-secret-test', clubName: '书院', adminDisplayName: '院长', avatarHue: 999 }],
      ['avatarHue NaN', { bootstrapSecret: 'bootstrap-secret-test', clubName: '书院', adminDisplayName: '院长', avatarHue: 'x' }],
    ];
    for (const [name, body] of cases) {
      const res = await postJson(app, '/api/v1/auth/bootstrap', body, envState.env);
      expect([400, 403], `case: ${name}`).toContain(res.status);
    }
    // Club remains unbootstrapped and no member was created.
    const members = envState.db.prepare('SELECT COUNT(*) AS n FROM members').first();
    expect(members.n).toBe(0);
    // A valid request still works afterwards.
    const okRes = await postJson(app, '/api/v1/auth/bootstrap', {
      bootstrapSecret: 'bootstrap-secret-test',
      clubName: '书院',
      adminDisplayName: '院长',
    }, envState.env);
    expect(okRes.status).toBe(200);
    recordCredentials({ token: okRes.json.token });
  });
});

// ---------------------------------------------------------------------------
// Invite codes
// ---------------------------------------------------------------------------

describe('invite codes', () => {
  it('admin issues 24h code with XXXX-XXXX format; overview hides plaintext', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    recordCredentials({ token: admin.token });
    const app = await envState.app();
    const res = await postJson(app, '/api/v1/admin/invites', { note: '给妹妹' }, envState.env, bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.json.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(res.json.expiresAtMs).toBe(BASE + INVITE_TTL_MS);
    expect(typeof res.json.id).toBe('string');
    recordCredentials({ inviteCode: res.json.code });

    // hash stored, plaintext not stored
    const row = envState.db.prepare('SELECT code_hash FROM invite_codes WHERE id = ?').bind(res.json.id).first();
    // The Worker hashes the canonical (dash-free) form at issuance, which
    // equals `normalizeCode(res.json.code)` on the redemption side.
    expect(row.code_hash).toBe(await sha256HexWebCrypto(normalizeCodeLikeWorker(res.json.code)));

    const overview = await getJson(app, '/api/v1/admin/overview', envState.env, bearer(admin.token));
    expect(overview.status).toBe(200);
    const invite = overview.json.invites.find((entry) => entry.id === res.json.id);
    expect(invite).toBeDefined();
    expect(invite.note).toBe('给妹妹');
    expect(JSON.stringify(overview.json)).not.toContain(res.json.code);
    expect(JSON.stringify(overview.json)).not.toContain(row.code_hash);
  });

  it('non-admin cannot issue invites (403)', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    // A member session is needed; create one via invite.
    const inviteRes = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
    expect(inviteRes.status).toBe(200);
    recordCredentials({ token: admin.token, inviteCode: inviteRes.json.code });
    const redeemRes = await postJson(app, '/api/v1/auth/redeem-invite', {
      code: inviteRes.json.code,
      displayName: '成员甲',
    }, envState.env);
    expect(redeemRes.status).toBe(200);
    issuedTokens.push(redeemRes.json.token);
    const res = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(redeemRes.json.token));
    expect(res.status).toBe(403);
    const inviteAttempt = await postJson(app, '/api/v1/admin/invites', {}, envState.env, {});
    expect(inviteAttempt.status).toBe(401);
  });

  it('redeem-invite creates member with working token', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const inviteRes = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token));
    const invite = inviteRes.json;
    recordCredentials({ token: admin.token, inviteCode: invite.code });

    const redeemRes = await postJson(app, '/api/v1/auth/redeem-invite', {
      code: invite.code,
      displayName: '妹妹',
      avatarHue: 10,
    }, envState.env);
    expect(redeemRes.status).toBe(200);
    expect(redeemRes.json.expiresAtMs).toBe(BASE + SESSION_TTL_MS);
    expect(redeemRes.json.member.role).toBe('member');
    expect(redeemRes.json.member.displayName).toBe('妹妹');
    recordCredentials({ token: redeemRes.json.token });

    const me = await getJson(app, '/api/v1/auth/me', envState.env, bearer(redeemRes.json.token));
    expect(me.status).toBe(200);
    expect(me.json.member.id).toBe(redeemRes.json.member.id);

    // code marked used
    const row = envState.db.prepare('SELECT used_by_member_id, used_at_ms FROM invite_codes WHERE id = ?').bind(invite.id).first();
    expect(row.used_by_member_id).toBe(redeemRes.json.member.id);
    expect(row.used_at_ms).toBe(BASE);
  });

  it('same code cannot be redeemed twice (400 auth.invite_invalid)', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    const first = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '甲' }, envState.env);
    expect(first.status).toBe(200);
    recordCredentials({ token: admin.token, inviteCode: invite.code, token2: first.json.token });
    issuedTokens.push(first.json.token);

    const second = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '乙' }, envState.env);
    expect(second.status).toBe(400);
    expect(second.json.errorCode).toBe('auth.invite_invalid');
  });

  it('accepts normalized input (lowercase, spaces, O->0, I/L->1, no dash)', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    recordCredentials({ token: admin.token, inviteCode: invite.code });

    // Build a variant of the real code: lowercase, spaces, dash removed, and
    // replace chars with confusable equivalents where possible.
    const raw = normalizeCodeLikeWorker(invite.code);
    const variantChars = [...raw].map((char) => {
      if (char === '0') return 'o';
      if (char === '1') return 'L';
      return char.toLowerCase();
    });
    const spaced = ` ${variantChars.slice(0, 2).join('')}  ${variantChars.slice(2, 4).join('')}-${variantChars.slice(4, 6).join('')} ${variantChars.slice(6).join('')} `;
    const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: spaced, displayName: '妹妹' }, envState.env);
    expect(res.status, `normalized variant: ${JSON.stringify(spaced)} vs ${invite.code}`).toBe(200);
    issuedTokens.push(res.json.token);
  });

  it('rejects illegal chars (U) and wrong length with 400', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    for (const bad of ['UUUU-UUUU', '123', '123456789', '!!!!!!!!']) {
      const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: bad, displayName: '妹妹' }, envState.env);
      expect(res.status, `code: ${bad}`).toBe(400);
      expect(res.json.errorCode, `code: ${bad}`).toBe('auth.invite_invalid');
    }
  });

  it('expired invite (24h passed) fails', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    recordCredentials({ token: admin.token, inviteCode: invite.code });
    envState.advance(INVITE_TTL_MS + 1);
    const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '妹妹' }, envState.env);
    expect(res.status).toBe(400);
    expect(res.json.errorCode).toBe('auth.invite_invalid');
  });

  it('revoked invite (DELETE admin invite) fails', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    recordCredentials({ token: admin.token, inviteCode: invite.code });
    const del = await deleteJson(app, `/api/v1/admin/invites/${invite.id}`, envState.env, bearer(admin.token));
    expect(del.status).toBe(200);
    const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '妹妹' }, envState.env);
    expect(res.status).toBe(400);
    expect(res.json.errorCode).toBe('auth.invite_invalid');
    // deleting again (or unknown id) is 404
    const del2 = await deleteJson(app, `/api/v1/admin/invites/${invite.id}`, envState.env, bearer(admin.token));
    expect(del2.status).toBe(404);
  });

  it('concurrent redeem of the same invite: exactly one 200', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    recordCredentials({ token: admin.token, inviteCode: invite.code });
    const [r1, r2] = await Promise.all([
      postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '甲' }, envState.env),
      postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '乙' }, envState.env),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 400]);
    const members = envState.db.prepare("SELECT COUNT(*) AS n FROM members WHERE role = 'member'").first();
    expect(members.n).toBe(1);
    const winner = r1.status === 200 ? r1 : r2;
    issuedTokens.push(winner.json.token);
  });
});

/**
 * Local helper: bootstrap + one member via invite (avoids duplication).
 * Returns `{ admin, invite, member }`; member = redeem response JSON.
 */
async function setupClub(envState, memberName = '成员甲') {
  const admin = await bootstrapAdmin(envState);
  const app = await envState.app();
  const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
  recordCredentials({ token: admin.token, inviteCode: invite.code });
  const redeem = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: memberName }, envState.env);
  if (redeem.status !== 200) {
    throw new Error(`invite redeem failed in setupClub: ${redeem.status} ${JSON.stringify(redeem.json)}`);
  }
  const member = redeem.json;
  issuedTokens.push(member.token);
  return { admin, invite, member };
}

// ---------------------------------------------------------------------------
// Transfer codes
// ---------------------------------------------------------------------------

describe('transfer codes', () => {
  it('member issues 10-minute transfer code; re-issue revokes the old one', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const res = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    expect(res.status).toBe(200);
    expect(res.json.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(res.json.expiresAtMs).toBe(BASE + TRANSFER_TTL_MS);
    recordCredentials({ transferCode: res.json.code });

    const second = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    expect(second.status).toBe(200);
    expect(second.json.code).not.toBe(res.json.code);
    recordCredentials({ transferCode: second.json.code });

    // old code revoked
    const oldRow = envState.db.prepare('SELECT revoked_at_ms FROM transfer_codes WHERE id = ?').bind(res.json.id).first();
    expect(oldRow.revoked_at_ms).toBe(BASE);
    const redeemOld = await postJson(app, '/api/v1/auth/redeem-transfer', { code: res.json.code }, envState.env);
    expect(redeemOld.status).toBe(400);
    expect(redeemOld.json.errorCode).toBe('auth.transfer_invalid');

    // new code still redeemable
    const redeemNew = await postJson(app, '/api/v1/auth/redeem-transfer', { code: second.json.code }, envState.env);
    expect(redeemNew.status).toBe(200);
    issuedTokens.push(redeemNew.json.token);
  });

  it('redeem-transfer returns new token; old session kept by default', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });

    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    expect(redeem.status).toBe(200);
    expect(redeem.json.member.id).toBe(member.member.id);
    expect(redeem.json.expiresAtMs).toBe(BASE + SESSION_TTL_MS);
    issuedTokens.push(redeem.json.token);

    const meNew = await getJson(app, '/api/v1/auth/me', envState.env, bearer(redeem.json.token));
    expect(meNew.status).toBe(200);
    // default: old session still valid
    const meOld = await getJson(app, '/api/v1/auth/me', envState.env, bearer(member.token));
    expect(meOld.status).toBe(200);

    const sessions = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first();
    expect(sessions.n).toBe(2);
  });

  it('revokeOtherSessions: true kills the old session (401)', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });

    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code, revokeOtherSessions: true }, envState.env);
    expect(redeem.status).toBe(200);
    issuedTokens.push(redeem.json.token);

    const meNew = await getJson(app, '/api/v1/auth/me', envState.env, bearer(redeem.json.token));
    expect(meNew.status).toBe(200);
    const meOld = await getJson(app, '/api/v1/auth/me', envState.env, bearer(member.token));
    expect(meOld.status).toBe(401);
    expect(meOld.json.errorCode).toBe('auth.session_ended');
    const sessions = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first();
    expect(sessions.n).toBe(1);
  });

  it('expired transfer code (>10 min) fails', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    envState.advance(TRANSFER_TTL_MS + 1);
    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    expect(redeem.status).toBe(400);
    expect(redeem.json.errorCode).toBe('auth.transfer_invalid');
  });

  it('admin can issue a transfer code for a member; removed member cannot', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, `/api/v1/admin/members/${member.member.id}/transfer-code`, undefined, envState.env, bearer(admin.token));
    expect(codeRes.status).toBe(200);
    expect(codeRes.json.expiresAtMs).toBe(BASE + TRANSFER_TTL_MS);
    recordCredentials({ transferCode: codeRes.json.code });

    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    expect(redeem.status).toBe(200);
    issuedTokens.push(redeem.json.token);

    // unknown member -> 404
    const missing = await postJson(app, '/api/v1/admin/members/nope-not-here/transfer-code', undefined, envState.env, bearer(admin.token));
    expect(missing.status).toBe(404);

    // remove member, then admin issue fails 404
    const del = await deleteJson(app, `/api/v1/admin/members/${member.member.id}`, envState.env, bearer(admin.token));
    expect(del.status).toBe(200);
    const afterRemoval = await postJson(app, `/api/v1/admin/members/${member.member.id}/transfer-code`, undefined, envState.env, bearer(admin.token));
    expect(afterRemoval.status).toBe(404);
  });

  it('transfer code for a removed member fails redemption', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    await deleteJson(app, `/api/v1/admin/members/${member.member.id}`, envState.env, bearer(admin.token));
    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    expect(redeem.status).toBe(400);
    expect(redeem.json.errorCode).toBe('auth.transfer_invalid');
  });

  it('unused transfer code of a member removed mid-flight cannot be redeemed and creates no session', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    // Simulate removal racing between the pre-check and consumption: keep the
    // code row unused, mark the target member removed directly.
    envState.db.prepare("UPDATE members SET status = 'removed' WHERE id = ?").bind(member.member.id).run();
    const sessionsBefore = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first().n;

    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    expect(redeem.status).toBe(400);
    expect(redeem.json.errorCode).toBe('auth.transfer_invalid');

    const codeRow = envState.db.prepare('SELECT used_at_ms FROM transfer_codes WHERE id = ?').bind(codeRes.json.id).first();
    expect(codeRow.used_at_ms).toBeNull();
    const sessionsAfter = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first().n;
    expect(sessionsAfter).toBe(sessionsBefore);
  });

  it('race: member removed between pre-check and consumption fails without consuming the code', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    const sessionsBefore = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first().n;

    // Proxy DB that flips the target member to 'removed' right after the
    // member lookup returns (i.e. after the pre-check saw it active).
    const realDb = envState.db;
    const racyDb = {
      prepare(sql) {
        const stmt = realDb.prepare(sql);
        if (!sql.startsWith('SELECT id, display_name')) return stmt;
        const wrap = (base) => ({
          bind: (...params) => wrap(base.bind(...params)),
          first: (...args) => {
            const row = base.first(...args);
            realDb.prepare("UPDATE members SET status = 'removed' WHERE id = ?").bind(member.member.id).run();
            return row;
          },
          run: () => base.run(),
          all: () => base.all(),
        });
        return wrap(stmt);
      },
      batch: (stmts) => realDb.batch(stmts),
    };

    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, { ...envState.env, DB: racyDb });
    expect(redeem.status).toBe(400);
    expect(redeem.json.errorCode).toBe('auth.transfer_invalid');

    // EXISTS guard in the consume SQL saw the removed member -> code untouched.
    const codeRow = realDb.prepare('SELECT used_at_ms FROM transfer_codes WHERE id = ?').bind(codeRes.json.id).first();
    expect(codeRow.used_at_ms).toBeNull();
    const sessionsAfter = realDb.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first().n;
    expect(sessionsAfter).toBe(sessionsBefore);
  });

  it('race: member removed after consumption yields 400 and no new session', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    const sessionsBefore = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first().n;

    // Proxy DB that flips the member to 'removed' right after the consume UPDATE.
    const realDb = envState.db;
    const racyDb = {
      prepare(sql) {
        const stmt = realDb.prepare(sql);
        if (!sql.startsWith('UPDATE transfer_codes')) return stmt;
        const wrap = (base) => ({
          bind: (...params) => wrap(base.bind(...params)),
          run: () => {
            const result = base.run();
            realDb.prepare("UPDATE members SET status = 'removed' WHERE id = ?").bind(member.member.id).run();
            return result;
          },
          first: (...args) => base.first(...args),
          all: () => base.all(),
        });
        return wrap(stmt);
      },
      batch: (stmts) => realDb.batch(stmts),
    };

    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, { ...envState.env, DB: racyDb });
    expect(redeem.status).toBe(400);
    expect(redeem.json.errorCode).toBe('auth.transfer_invalid');
    expect(redeem.json.token).toBeUndefined();
    const sessionsAfter = realDb.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first().n;
    expect(sessionsAfter).toBe(sessionsBefore);
  });

  it('concurrent redeem of the same transfer code: exactly one 200 and one new session', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });

    const results = await Promise.all(
      Array.from({ length: 4 }, () => postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env)),
    );
    const winners = results.filter((r) => r.status === 200);
    expect(winners).toHaveLength(1);
    issuedTokens.push(winners[0].json.token);
    for (const loser of results.filter((r) => r.status !== 200)) {
      expect(loser.status).toBe(400);
      expect(loser.json.errorCode).toBe('auth.transfer_invalid');
    }

    const usedRows = envState.db.prepare('SELECT COUNT(*) AS n FROM transfer_codes WHERE id = ? AND used_at_ms IS NOT NULL').bind(codeRes.json.id).first();
    expect(usedRows.n).toBe(1);
    const sessions = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first();
    // old session kept (revokeOtherSessions default false) + exactly one new session
    expect(sessions.n).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Global rate limit (shared across invite + transfer redemption)
// ---------------------------------------------------------------------------

describe('global rate limit', () => {
  /** Fresh env with admin + one open invite + one member transfer code, all recorded. */
  async function setupWithCodes() {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    // A member (via one invite) plus a second open invite, plus a member transfer code.
    const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    recordCredentials({ token: admin.token, inviteCode: invite.code });
    const redeem = await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '成员甲' }, envState.env);
    if (redeem.status !== 200) {
      throw new Error(`setupWithCodes invite redeem failed: ${redeem.status} ${JSON.stringify(redeem.json)}`);
    }
    const member = redeem.json;
    issuedTokens.push(member.token);
    const transfer = (await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token))).json;
    envState.lastMemberToken = member.token;
    const openInvite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    recordCredentials({ inviteCode2: openInvite.code, transferCode: transfer.code });
    return { envState, admin, member, invite, transfer, openInvite };
  }

  it('19 failures -> 400; 20th -> 429 with lockedUntilMs = now + 1h', async () => {
    const { envState } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 19; i++) {
      const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
      expect(res.status, `failure ${i + 1}`).toBe(400);
      expect(res.json.errorCode).toBe('auth.invite_invalid');
    }
    const twentieth = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
    expect(twentieth.status).toBe(429);
    expect(twentieth.json.errorCode).toBe('auth.temp_locked');
    expect(twentieth.json.lockedUntilMs).toBe(BASE + HOUR_MS);
  });

  it('locked state rejects even a VALID invite without consuming it; unlocks after 1h', async () => {
    const { envState, openInvite } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 20; i++) {
      const res = await postJson(app, '/api/v1/auth/redeem-transfer', { code: 'AAAA-AAAA' }, envState.env);
      if (i < 19) expect(res.status).toBe(400);
      else expect(res.status).toBe(429);
    }
    // valid invite while locked -> 429, code NOT consumed
    const blocked = await postJson(app, '/api/v1/auth/redeem-invite', { code: openInvite.code, displayName: '妹妹' }, envState.env);
    expect(blocked.status).toBe(429);
    expect(blocked.json.errorCode).toBe('auth.temp_locked');
    const row = envState.db.prepare('SELECT used_at_ms FROM invite_codes WHERE id = ?').bind(openInvite.id).first();
    expect(row.used_at_ms).toBeNull();

    // advance exactly 1h -> window failures slide out, lock expiry passed
    envState.advance(HOUR_MS + 1);
    const ok = await postJson(app, '/api/v1/auth/redeem-invite', { code: openInvite.code, displayName: '妹妹' }, envState.env);
    expect(ok.status).toBe(200);
    issuedTokens.push(ok.json.token);
  });

  it('locked state rejects any transfer redemption too; recovers after unlock', async () => {
    const { envState, transfer } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 20; i++) {
      const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
      if (i < 19) expect(res.status).toBe(400);
      else expect(res.status).toBe(429);
    }
    const blocked = await postJson(app, '/api/v1/auth/redeem-transfer', { code: transfer.code }, envState.env);
    expect(blocked.status).toBe(429);
    const row = envState.db.prepare('SELECT used_at_ms FROM transfer_codes WHERE id = ?').bind(transfer.id).first();
    expect(row.used_at_ms).toBeNull();
    // The transfer code lives only 10 minutes; keep redemption inside its
    // validity window by moving the clock just past the 1h lock, then note
    // that a 10-minute code issued at BASE is already expired. Re-issue a
    // fresh code through the member's still-valid session instead.
    envState.advance(HOUR_MS + 1);
    const fresh = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(envState.lastMemberToken));
    expect(fresh.status).toBe(200);
    recordCredentials({ transferCode: fresh.json.code });
    const ok = await postJson(app, '/api/v1/auth/redeem-transfer', { code: fresh.json.code }, envState.env);
    expect(ok.status).toBe(200);
    issuedTokens.push(ok.json.token);
  });

  it('unlocks exactly at lockedUntilMs (lock is half-open: lockedUntil > now)', async () => {
    const { envState, openInvite } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 20; i++) {
      const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
      if (i < 19) expect(res.status).toBe(400);
      else expect(res.status).toBe(429);
    }
    const meta = envState.db.prepare('SELECT redeem_locked_until_ms FROM club_meta WHERE id = 1').first();
    expect(meta.redeem_locked_until_ms).toBe(BASE + HOUR_MS);

    // now == lockedUntilMs: lock no longer applies, and the window failures slid out.
    envState.advance(HOUR_MS);
    const ok = await postJson(app, '/api/v1/auth/redeem-invite', { code: openInvite.code, displayName: '妹妹' }, envState.env);
    expect(ok.status).toBe(200);
    issuedTokens.push(ok.json.token);
  });

  it('precheck locks and rejects when the window already holds 20 failures', async () => {
    const { envState, openInvite } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 20; i++) {
      envState.db.prepare('INSERT INTO rate_limit_failures (failed_at_ms) VALUES (?)').bind(BASE).run();
    }
    const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: openInvite.code, displayName: '妹妹' }, envState.env);
    expect(res.status).toBe(429);
    expect(res.json.errorCode).toBe('auth.temp_locked');
    expect(res.json.lockedUntilMs).toBe(BASE + HOUR_MS);
    const meta = envState.db.prepare('SELECT redeem_locked_until_ms FROM club_meta WHERE id = 1').first();
    expect(meta.redeem_locked_until_ms).toBe(BASE + HOUR_MS);
    const row = envState.db.prepare('SELECT used_at_ms FROM invite_codes WHERE id = ?').bind(openInvite.id).first();
    expect(row.used_at_ms).toBeNull();
  });

  it('concurrent failures reach the 20-failure threshold atomically and lock', async () => {
    const { envState } = await setupWithCodes();
    const app = await envState.app();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env)),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.every((s) => s === 400 || s === 429)).toBe(true);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(1);
    const meta = envState.db.prepare('SELECT redeem_locked_until_ms FROM club_meta WHERE id = 1').first();
    expect(meta.redeem_locked_until_ms).toBe(BASE + HOUR_MS);
    const failures = envState.db.prepare('SELECT COUNT(*) AS n FROM rate_limit_failures').first();
    expect(failures.n).toBeLessThanOrEqual(20);
    // once locked, subsequent requests are rejected by the precheck
    const after = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
    expect(after.status).toBe(429);
  });

  it('failure window slides: failures older than 1h no longer count', async () => {
    const { envState } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 19; i++) {
      await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
    }
    // advance 30 min, 19 more failures -> total 38 within window -> lock at 20th overall
    envState.advance(HOUR_MS / 2);
    const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
    expect(res.status).toBe(429);
    expect(res.json.lockedUntilMs).toBe(BASE + HOUR_MS / 2 + HOUR_MS);
  });

  it('invite + transfer failures share the same counter (10 + 10 -> 429)', async () => {
    const { envState } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 10; i++) {
      const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
      expect(res.status).toBe(400);
    }
    for (let i = 0; i < 9; i++) {
      const res = await postJson(app, '/api/v1/auth/redeem-transfer', { code: 'AAAA-AAAA' }, envState.env);
      expect(res.status).toBe(400);
    }
    const twentieth = await postJson(app, '/api/v1/auth/redeem-transfer', { code: 'AAAA-AAAA' }, envState.env);
    expect(twentieth.status).toBe(429);
    expect(twentieth.json.errorCode).toBe('auth.temp_locked');
  });

  it('admin rate-limit/reset clears lock immediately; failures start from 0', async () => {
    const { envState, admin, openInvite } = await setupWithCodes();
    const app = await envState.app();
    for (let i = 0; i < 20; i++) {
      await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
    }
    const locked = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
    expect(locked.status).toBe(429);

    const reset = await postJson(app, '/api/v1/admin/rate-limit/reset', {}, envState.env, bearer(admin.token));
    expect(reset.status).toBe(200);
    const failures = envState.db.prepare('SELECT COUNT(*) AS n FROM rate_limit_failures').first();
    expect(failures.n).toBe(0);

    // immediately usable again; an error counts as failure #1 (not locked)
    const stillOk = await postJson(app, '/api/v1/auth/redeem-invite', { code: 'ZZZZ-ZZZZ', displayName: 'x' }, envState.env);
    expect(stillOk.status).toBe(400);
    const failuresAfter = envState.db.prepare('SELECT COUNT(*) AS n FROM rate_limit_failures').first();
    expect(failuresAfter.n).toBe(1);

    // valid invite redeemable right away
    const ok = await postJson(app, '/api/v1/auth/redeem-invite', { code: openInvite.code, displayName: '妹妹' }, envState.env);
    expect(ok.status).toBe(200);
    issuedTokens.push(ok.json.token);
  });

  it('admin rate-limit/reset with revokeOpenInvites: true revokes unused invites', async () => {
    const { envState, admin, openInvite } = await setupWithCodes();
    const app = await envState.app();
    const reset = await postJson(app, '/api/v1/admin/rate-limit/reset', { revokeOpenInvites: true }, envState.env, bearer(admin.token));
    expect(reset.status).toBe(200);
    const row = envState.db.prepare('SELECT revoked_at_ms FROM invite_codes WHERE id = ?').bind(openInvite.id).first();
    expect(row.revoked_at_ms).toBe(BASE);
    const res = await postJson(app, '/api/v1/auth/redeem-invite', { code: openInvite.code, displayName: '妹妹' }, envState.env);
    expect(res.status).toBe(400);
    expect(res.json.errorCode).toBe('auth.invite_invalid');
  });

  it('member cannot call rate-limit reset (403); invalid body values rejected', async () => {
    const { envState, admin, member } = await setupWithCodes();
    const app = await envState.app();
    const forbidden = await postJson(app, '/api/v1/admin/rate-limit/reset', {}, envState.env, bearer(member.token));
    expect(forbidden.status).toBe(403);
    // admin with an invalid body type is rejected before touching the DB
    const badBody = await postJson(app, '/api/v1/admin/rate-limit/reset', { revokeOpenInvites: 'yes' }, envState.env, bearer(admin.token));
    expect(badBody.status).toBe(400);
    const valid = await postJson(app, '/api/v1/admin/rate-limit/reset', {}, envState.env, bearer(admin.token));
    expect(valid.status).toBe(200);
  });

  it('non-admin cannot access admin endpoints (403)', async () => {
    const { envState, member } = await setupWithCodes();
    const app = await envState.app();
    const overview = await getJson(app, '/api/v1/admin/overview', envState.env, bearer(member.token));
    expect(overview.status).toBe(403);
    const invite = await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(member.token));
    expect(invite.status).toBe(403);
    const reset = await postJson(app, '/api/v1/admin/rate-limit/reset', {}, envState.env, bearer(member.token));
    expect(reset.status).toBe(403);
    const transferCode = await postJson(app, `/api/v1/admin/members/${member.member.id}/transfer-code`, undefined, envState.env, bearer(member.token));
    expect(transferCode.status).toBe(403);
    const del = await deleteJson(app, `/api/v1/admin/members/${member.member.id}`, envState.env, bearer(member.token));
    expect(del.status).toBe(403);
    const ownership = await postJson(app, '/api/v1/admin/transfer-ownership', { toMemberId: member.member.id }, envState.env, bearer(member.token));
    expect(ownership.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

describe('session lifecycle', () => {
  it('expired token -> 401 auth.session_ended', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    recordCredentials({ token: admin.token });
    const app = await envState.app();
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(admin.token))).status).toBe(200);
    envState.advance(SESSION_TTL_MS + 1);
    const res = await getJson(app, '/api/v1/auth/me', envState.env, bearer(admin.token));
    expect(res.status).toBe(401);
    expect(res.json.errorCode).toBe('auth.session_ended');
  });

  it('successful requests slide the session expiry forward', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    envState.advance(10 * DAY_MS);
    const res = await getJson(app, '/api/v1/auth/me', envState.env, bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.json.session.expiresAtMs).toBe(BASE + 10 * DAY_MS + SESSION_TTL_MS);
    const session = envState.db
      .prepare('SELECT expires_at_ms, last_seen_at_ms FROM sessions WHERE token_hash = ?')
      .bind(await sha256HexWebCrypto(admin.token))
      .first();
    expect(session.expires_at_ms).toBe(BASE + 10 * DAY_MS + SESSION_TTL_MS);
    expect(session.last_seen_at_ms).toBe(BASE + 10 * DAY_MS);
  });

  it('logout kills the current session only', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);
    const app = await envState.app();
    // give the member a second session via transfer code
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    issuedTokens.push(redeem.json.token);

    const logout = await postJson(app, '/api/v1/auth/logout', undefined, envState.env, bearer(redeem.json.token));
    expect(logout.status).toBe(200);
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(redeem.json.token))).status).toBe(401);
    // the other session of the same member survives
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(member.token))).status).toBe(200);
    // admin unaffected
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(admin.token))).status).toBe(200);
  });

  it('logout-all kills every session of the member', async () => {
    const envState = makeEnv();
    const { member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    issuedTokens.push(redeem.json.token);
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(member.token))).status).toBe(200);
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(redeem.json.token))).status).toBe(200);

    const logoutAll = await postJson(app, '/api/v1/auth/logout-all', undefined, envState.env, bearer(member.token));
    expect(logoutAll.status).toBe(200);
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(member.token))).status).toBe(401);
    expect((await getJson(app, '/api/v1/auth/me', envState.env, bearer(redeem.json.token))).status).toBe(401);
    const sessions = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first();
    expect(sessions.n).toBe(0);
  });

  it('missing / malformed tokens -> 401 auth.session_ended', async () => {
    const envState = makeEnv();
    await bootstrapAdmin(envState);
    const app = await envState.app();
    const noToken = await getJson(app, '/api/v1/auth/me', envState.env, {});
    expect(noToken.status).toBe(401);
    expect(noToken.json.errorCode).toBe('auth.session_ended');
    const junk = await getJson(app, '/api/v1/auth/me', envState.env, bearer('a'.repeat(63)));
    expect(junk.status).toBe(401);
    const tooShort = await getJson(app, '/api/v1/auth/me', envState.env, bearer('short'));
    expect(tooShort.status).toBe(401);
    const badScheme = await getJson(app, '/api/v1/auth/me', envState.env, { Authorization: 'Basic abcdefghijklmnopqrstuvwxyz012345' });
    expect(badScheme.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Member removal
// ---------------------------------------------------------------------------

describe('member removal', () => {
  it('removed member: token dead, transfer codes wiped, sessions physically deleted', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);
    const app = await envState.app();
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });

    const del = await deleteJson(app, `/api/v1/admin/members/${member.member.id}`, envState.env, bearer(admin.token));
    expect(del.status).toBe(200);

    const me = await getJson(app, '/api/v1/auth/me', envState.env, bearer(member.token));
    expect(me.status).toBe(401);
    expect(me.json.errorCode).toBe('auth.session_ended');
    expect((await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env)).status).toBe(400);
    const sessions = envState.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE member_id = ?').bind(member.member.id).first();
    expect(sessions.n).toBe(0);
    const codes = envState.db.prepare('SELECT COUNT(*) AS n FROM transfer_codes WHERE target_member_id = ? AND used_at_ms IS NULL').bind(member.member.id).first();
    expect(codes.n).toBe(0);
    const row = envState.db.prepare('SELECT status, removed_at_ms FROM members WHERE id = ?').bind(member.member.id).first();
    expect(row.status).toBe('removed');
    expect(row.removed_at_ms).toBe(BASE);
  });

  it('admin cannot delete themselves (400)', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const res = await deleteJson(app, `/api/v1/admin/members/${admin.member.id}`, envState.env, bearer(admin.token));
    expect(res.status).toBe(400);
    const row = envState.db.prepare("SELECT status FROM members WHERE id = ?").bind(admin.member.id).first();
    expect(row.status).toBe('active');
  });

  it('deleting an unknown member is 404', async () => {
    const envState = makeEnv();
    const admin = await bootstrapAdmin(envState);
    const app = await envState.app();
    const res = await deleteJson(app, '/api/v1/admin/members/ghost-member', envState.env, bearer(admin.token));
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Ownership transfer
// ---------------------------------------------------------------------------

describe('ownership transfer', () => {
  async function setup() {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState, '继任者');
    return { envState, admin, member };
  }

  it('transfers admin role: target gains admin, old admin demoted to member', async () => {
    const { envState, admin, member } = await setup();
    const app = await envState.app();
    const res = await postJson(app, '/api/v1/admin/transfer-ownership', { toMemberId: member.member.id }, envState.env, bearer(admin.token));
    expect(res.status).toBe(200);

    const overview = await getJson(app, '/api/v1/admin/overview', envState.env, bearer(member.token));
    expect(overview.status).toBe(200);
    const oldAdminOverview = await getJson(app, '/api/v1/admin/overview', envState.env, bearer(admin.token));
    expect(oldAdminOverview.status).toBe(403);

    const roles = envState.db.prepare('SELECT id, role FROM members ORDER BY created_at_ms ASC').all().results;
    const roleById = new Map(roles.map((row) => [row.id, row.role]));
    expect(roleById.get(member.member.id)).toBe('admin');
    expect(roleById.get(admin.member.id)).toBe('member');
  });

  it('rejects removed / unknown / self targets without changing roles', async () => {
    const { envState, admin, member } = await setup();
    const app = await envState.app();
    // removed member target: create + remove another member
    const invite = (await postJson(app, '/api/v1/admin/invites', {}, envState.env, bearer(admin.token))).json;
    const tempMember = (await postJson(app, '/api/v1/auth/redeem-invite', { code: invite.code, displayName: '临时' }, envState.env)).json;
    issuedTokens.push(tempMember.token);
    await deleteJson(app, `/api/v1/admin/members/${tempMember.member.id}`, envState.env, bearer(admin.token));

    const removedRes = await postJson(app, '/api/v1/admin/transfer-ownership', { toMemberId: tempMember.member.id }, envState.env, bearer(admin.token));
    expect(removedRes.status).toBe(404);
    const unknownRes = await postJson(app, '/api/v1/admin/transfer-ownership', { toMemberId: 'ghost' }, envState.env, bearer(admin.token));
    expect(unknownRes.status).toBe(404);
    const selfRes = await postJson(app, '/api/v1/admin/transfer-ownership', { toMemberId: admin.member.id }, envState.env, bearer(admin.token));
    expect(selfRes.status).toBe(400);
    const badBody = await postJson(app, '/api/v1/admin/transfer-ownership', {}, envState.env, bearer(admin.token));
    expect(badBody.status).toBe(400);

    const roles = envState.db.prepare('SELECT id, role FROM members').all().results;
    const roleById = new Map(roles.map((row) => [row.id, row.role]));
    expect(roleById.get(admin.member.id)).toBe('admin');
    expect(roleById.get(member.member.id)).toBe('member');
    expect(roleById.get(tempMember.member.id)).toBe('member');
  });
});

// ---------------------------------------------------------------------------
// Admin overview data shape
// ---------------------------------------------------------------------------

describe('admin overview', () => {
  it('member list includes activeSessions; invite metadata has no plaintext/hash; lock state exposed', async () => {
    const envState = makeEnv();
    const { admin, member } = await setupClub(envState);
    const app = await envState.app();
    // member gets 2 sessions (extra via transfer code)
    const codeRes = await postJson(app, '/api/v1/auth/transfer-codes', undefined, envState.env, bearer(member.token));
    recordCredentials({ transferCode: codeRes.json.code });
    const redeem = await postJson(app, '/api/v1/auth/redeem-transfer', { code: codeRes.json.code }, envState.env);
    issuedTokens.push(redeem.json.token);

    // open invite for metadata check
    const openInvite = (await postJson(app, '/api/v1/admin/invites', { note: '备用' }, envState.env, bearer(admin.token))).json;
    recordCredentials({ inviteCode: openInvite.code });

    const overview = await getJson(app, '/api/v1/admin/overview', envState.env, bearer(admin.token));
    expect(overview.status).toBe(200);
    const memberEntry = overview.json.members.find((m) => m.id === member.member.id);
    expect(memberEntry.activeSessions).toBe(2);
    const adminEntry = overview.json.members.find((m) => m.id === admin.member.id);
    expect(adminEntry.activeSessions).toBe(1);
    expect(adminEntry.role).toBe('admin');

    const inviteEntry = overview.json.invites.find((i) => i.id === openInvite.id);
    expect(inviteEntry).toBeDefined();
    expect(inviteEntry.note).toBe('备用');
    expect(JSON.stringify(overview.json)).not.toContain(openInvite.code);
    expect(JSON.stringify(overview.json)).not.toMatch(/[0-9a-f]{64}/);

    expect(overview.json.rateLimit).toEqual({ redeemLockedUntilMs: 0, windowFailureCount: 0 });
  });
});

// ---------------------------------------------------------------------------
// Zero-plaintext sweep
// ---------------------------------------------------------------------------

describe('zero-plaintext sweep', () => {
  it('no plaintext token/invite/transfer code exists anywhere in the database', async () => {
    expect(issuedTokens.length).toBeGreaterThan(5);
    expect(issuedInviteCodes.length).toBeGreaterThan(3);
    expect(issuedTransferCodes.length).toBeGreaterThan(3);

    for (const envState of envs) {
      const { cells, details } = dumpAllCells(envState.db.raw());
      expect(details.length, 'must have user tables').toBeGreaterThan(0);
      const loweredCells = cells.map((cell) => cell.toLowerCase());
      for (const token of issuedTokens) {
        expect(loweredCells, `token leaked in ${envState.dir}`).not.toContain(token.toLowerCase());
      }
      for (const code of issuedInviteCodes) {
        const bare = normalizeCodeLikeWorker(code);
        expect(loweredCells, `invite code leaked in ${envState.dir}`).not.toContain(code);
        expect(loweredCells).not.toContain(bare);
        // even 4-char halves must not appear verbatim
        expect(loweredCells).not.toContain(bare.slice(0, 4));
        expect(loweredCells).not.toContain(bare.slice(4));
      }
      for (const code of issuedTransferCodes) {
        const bare = normalizeCodeLikeWorker(code);
        expect(loweredCells, `transfer code leaked in ${envState.dir}`).not.toContain(code);
        expect(loweredCells).not.toContain(bare);
        expect(loweredCells).not.toContain(bare.slice(0, 4));
        expect(loweredCells).not.toContain(bare.slice(4));
      }
      // hash columns must be 64-char lowercase hex where present
      for (const { table, colNames } of details) {
        for (const col of colNames) {
          if (!/hash/i.test(col)) continue;
          const rows = envState.db.raw().prepare(`SELECT "${col}" AS v FROM "${table}"`).all();
          for (const row of rows) {
            expect(row.v, `${table}.${col}`).toMatch(/^[0-9a-f]{64}$/);
          }
        }
      }
    }
  });
});
