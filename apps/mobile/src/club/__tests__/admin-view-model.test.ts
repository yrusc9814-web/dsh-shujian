/**
 * 书院管理页纯逻辑单测（T-M4-B4）：错误分派、diff 准备与元信息解析。
 */
import { describe, expect, it } from 'vitest';

import { describeAdminUploadSuccess, parseAdminUploadPack, resolveAdminError } from '../admin-view-model';

describe('admin-view-model：resolveAdminError', () => {
  const NOW = 1_000_000;

  it('unauthorized 一律判为会话失效', () => {
    expect(
      resolveAdminError(
        { kind: 'unauthorized', status: 401, errorCode: 'auth.session_ended', message: 'x' },
        NOW,
      ),
    ).toEqual({ sessionInvalid: true, message: '会话已失效，请重新加入书院' });
  });

  it('HTTP 403 权限拒绝也判为会话失效', () => {
    expect(
      resolveAdminError({ kind: 'http', status: 403, errorCode: 'auth.session_ended', message: 'x' }, NOW),
    ).toEqual({ sessionInvalid: true, message: '会话已失效，请重新加入书院' });
  });

  it('errorCode auth.session_ended 也判为会话失效', () => {
    expect(
      resolveAdminError({ kind: 'http', status: 400, errorCode: 'auth.session_ended', message: 'x' }, NOW),
    ).toEqual({ sessionInvalid: true, message: '会话已失效，请重新加入书院' });
  });

  it('普通业务错误交给 describeClubApiError', () => {
    expect(
      resolveAdminError(
        { kind: 'http', status: 409, errorCode: 'import.pack_version_downgrade', message: '' },
        NOW,
      ),
    ).toEqual({ sessionInvalid: false, message: '云端已有更高版本的书包，不能降级上传' });
  });

  it('network 错误回落温和文案', () => {
    expect(
      resolveAdminError({ kind: 'network', status: null, errorCode: null, message: '' }, NOW),
    ).toEqual({ sessionInvalid: false, message: '网络未连通，请稍后重试' });
  });
});

describe('admin-view-model：parseAdminUploadPack', () => {
  const VALID_PACK = {
    schemaVersion: '1.0',
    packId: 'pack-admin-001',
    packVersion: 2,
    book: { title: '晨读手册', author: '书院', kind: 'methodology' },
    questions: [],
  };

  it('合法书包取 packId / packVersion / title', () => {
    expect(parseAdminUploadPack(VALID_PACK)).toEqual({
      packId: 'pack-admin-001',
      packVersion: 2,
      title: '晨读手册',
    });
  });

  it('非法结构返回 null', () => {
    expect(parseAdminUploadPack(null)).toBeNull();
    expect(parseAdminUploadPack({ hello: 'world' })).toBeNull();
    expect(parseAdminUploadPack({ ...VALID_PACK, packVersion: 0 })).toBeNull();
  });
});

describe('admin-view-model：describeAdminUploadSuccess', () => {
  it('生成书名与版本号文案', () => {
    expect(describeAdminUploadSuccess('晨读手册', 3)).toBe('《晨读手册》已发布到书院云端（v3）');
  });
});
