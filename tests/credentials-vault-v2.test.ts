import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CredentialStore } from '../backend/src/modules/credentials/store.js';
import { CredentialVaultV2, LEGACY_CREDENTIAL_REF, normalizeCredentialRef, type VaultKeyStatus } from '../backend/src/modules/credentials/vault.js';
import type { CredentialProtector } from '../backend/src/modules/credentials/dpapi.js';

const roots: string[] = [];
const keyA = 'fixture-vault-secret-key-AAAA';
const keyB = 'fixture-vault-secret-key-BBBB';
const rotatedKey = 'fixture-vault-rotated-key-CCCC';
const legacyKey = 'fixture-vault-legacy-key-DDDD';
const ghostKey = 'fixture-vault-ghost-key-EEEE';
const allFixtureKeys = [keyA, keyB, rotatedKey, legacyKey, ghostKey];

class TestProtector implements CredentialProtector {
  protect(plaintext: string) {
    return Buffer.from(plaintext, 'utf8').toString('base64url');
  }

  unprotect(ciphertext: string) {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

class FailingProtector implements CredentialProtector {
  protect(): string {
    throw new Error('unavailable');
  }

  unprotect(): string {
    throw new Error('unavailable');
  }
}

/** 能解密（unprotect 正常）但无法加密/写盘（protect 抛错）：模拟磁盘/保护机制单侧故障。 */
class WriteFailingProtector implements CredentialProtector {
  protect(): string {
    throw new Error('unavailable');
  }

  unprotect(ciphertext: string): string {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

/** 第 N 次 protect 调用时抛错（N 为 1-based 序号），用于注入两阶段事务中间步骤失败。 */
class CountingProtector implements CredentialProtector {
  private calls = 0;

  constructor(private readonly failOnCallNumbers: readonly number[]) {}

  protect(plaintext: string) {
    this.calls += 1;
    if (this.failOnCallNumbers.includes(this.calls)) throw new Error(`unavailable (protect call ${this.calls})`);
    return Buffer.from(plaintext, 'utf8').toString('base64url');
  }

  unprotect(ciphertext: string) {
    return Buffer.from(ciphertext, 'base64url').toString('utf8');
  }
}

const protector = new TestProtector();

function createRoot() {
  const root = join(tmpdir(), `sheep-credentials-vault-v2-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
}

function vaultDir(root: string) {
  return join(root, 'vault-v2');
}

function createVault(root: string, options: { protector?: CredentialProtector; legacyFilePath?: string } = {}) {
  return new CredentialVaultV2({ directory: vaultDir(root), protector: options.protector ?? protector, legacyFilePath: options.legacyFilePath });
}

function createVaultStore(root: string, vaultProtector: CredentialProtector = protector) {
  return new CredentialStore(join(root, 'ai-config.json'), vaultProtector);
}

function writeLegacyV1ProtectedFile(root: string, apiKey: string) {
  const persisted = { enabled: true, apiUrl: 'https://legacy.test/v1/chat/completions', model: 'legacy-model', apiType: 'chat-completions', apiKey, updatedAt: '2026-01-01T00:00:00.000Z' };
  const file = { format: 'windows-dpapi-current-user-v1', protectedData: protector.protect(JSON.stringify(persisted)) };
  writeFileSync(join(root, 'ai-config.json'), JSON.stringify(file), 'utf8');
}

function collectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(path));
    else out.push(path);
  }
  return out;
}

function assertNoKeyLeak(root: string, consoleText: string) {
  let fileText = '';
  if (existsSync(root)) {
    fileText = collectFiles(root).map((path) => readFileSync(path, 'utf8')).join('\n');
  }
  const haystack = `${fileText}\n${consoleText}`;
  for (const key of allFixtureKeys) expect(haystack).not.toContain(key);
}

let consoleText = '';
let consoleSpy: ReturnType<typeof vi.spyOn> | undefined;

beforeEach(() => {
  consoleText = '';
  consoleSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    consoleText += args.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ') + '\n';
  });
});

afterEach(() => {
  consoleSpy?.mockRestore();
  assertNoKeyLeakOnCurrentRoots();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function assertNoKeyLeakOnCurrentRoots() {
  for (const root of roots) assertNoKeyLeak(root, consoleText);
}

function expectNoTempFiles(root: string) {
  const vaultNames = existsSync(vaultDir(root)) ? readdirSync(vaultDir(root)) : [];
  const rootNames = existsSync(root) ? readdirSync(root) : [];
  expect(vaultNames.filter((name) => name.includes('.tmp'))).toEqual([]);
  expect(rootNames.filter((name) => name.endsWith('.tmp'))).toEqual([]);
}

describe('normalizeCredentialRef', () => {
  it('lowercases and trims valid refs', () => {
    expect(normalizeCredentialRef('  Profile-A ')).toBe('profile-a');
  });

  it('rejects path traversal, empty, and malformed refs', () => {
    for (const bad of ['', '   ', '../evil', 'a/b', 'has space', '中文', '-abc', `a${'x'.repeat(64)}`]) {
      expect(() => normalizeCredentialRef(bad)).toThrow('无效 credentialRef');
    }
  });
});

describe('CredentialVaultV2 keyed isolation', () => {
  it('isolates two refs: each file holds its own key, statuses and listRefs are independent', async () => {
    const root = createRoot();
    const vault = createVault(root);
    const statusA = await vault.writeKey('profile-a', keyA);
    const statusB = await vault.writeKey('profile-b', keyB);
    expect(statusA).toEqual<VaultKeyStatus>({ hasKey: true, keyTail: keyA.slice(-4), updatedAt: expect.any(String) });
    expect(statusB).toEqual<VaultKeyStatus>({ hasKey: true, keyTail: keyB.slice(-4), updatedAt: expect.any(String) });
    expect(vault.readKey('profile-a')).toBe(keyA);
    expect(vault.readKey('profile-b')).toBe(keyB);
    expect(vault.readStatus('profile-a').keyTail).toBe(keyA.slice(-4));
    expect(vault.readStatus('profile-b').keyTail).toBe(keyB.slice(-4));
    expect(vault.listRefs()).toEqual(['profile-a', 'profile-b']);
    expect(existsSync(join(vaultDir(root), 'profile-a.json'))).toBe(true);
    expect(existsSync(join(vaultDir(root), 'profile-b.json'))).toBe(true);
    expectNoTempFiles(root);
  });

  it('normalizes ref casing to a single file', async () => {
    const root = createRoot();
    const vault = createVault(root);
    await vault.writeKey('Profile-A', keyA);
    expect(vault.readKey('profile-a')).toBe(keyA);
    expect(vault.listRefs()).toEqual(['profile-a']);
  });

  it('rejects invalid refs and never escapes the vault directory', async () => {
    const root = createRoot();
    const vault = createVault(root);
    for (const bad of ['../evil', '', 'a/b']) {
      await expect(vault.writeKey(bad, keyA)).rejects.toThrow('无效 credentialRef');
      expect(() => vault.readKey(bad)).toThrow('无效 credentialRef');
    }
    expect(vault.listRefs()).toEqual([]);
    expect(existsSync(vaultDir(root))).toBe(false);
  });

  it('refuses empty keys and does not create a file', async () => {
    const root = createRoot();
    const vault = createVault(root);
    await expect(vault.writeKey('profile-a', '   ')).rejects.toThrow('空 API Key');
    expect(vault.readStatus('profile-a')).toEqual<VaultKeyStatus>({ hasKey: false, keyTail: '', updatedAt: null });
    expect(existsSync(join(vaultDir(root), 'profile-a.json'))).toBe(false);
  });

  it('rotates a key by overwriting the same ref file', async () => {
    const root = createRoot();
    const vault = createVault(root);
    const first = await vault.writeKey('profile-a', keyA);
    const second = await vault.writeKey('profile-a', rotatedKey);
    expect(vault.readKey('profile-a')).toBe(rotatedKey);
    expect(vault.readStatus('profile-a').keyTail).toBe(rotatedKey.slice(-4));
    expect(new Date(second.updatedAt ?? '').getTime()).toBeGreaterThanOrEqual(new Date(first.updatedAt ?? '').getTime());
    expect(vault.listRefs()).toEqual(['profile-a']);
    expectNoTempFiles(root);
  });

  it('deletes atomically and stays idempotent; listRefs shrinks', async () => {
    const root = createRoot();
    const vault = createVault(root);
    await vault.writeKey('profile-a', keyA);
    await vault.writeKey('profile-b', keyB);
    const afterDelete = await vault.deleteKey('profile-a');
    expect(afterDelete).toEqual<VaultKeyStatus>({ hasKey: false, keyTail: '', updatedAt: null });
    expect(vault.readKey('profile-a')).toBe('');
    expect(vault.listRefs()).toEqual(['profile-b']);
    const again = await vault.deleteKey('profile-a');
    expect(again.hasKey).toBe(false);
    expectNoTempFiles(root);
  });

  it('keeps the old file intact and leaves no temp file when a write fails (FailingProtector)', async () => {
    const root = createRoot();
    const good = createVault(root);
    await good.writeKey('profile-a', keyA);
    const rawBefore = readFileSync(join(vaultDir(root), 'profile-a.json'), 'utf8');

    const failing = createVault(root, { protector: new FailingProtector() });
    await expect(failing.writeKey('profile-a', rotatedKey)).rejects.toThrow('unavailable');
    expect(readFileSync(join(vaultDir(root), 'profile-a.json'), 'utf8')).toBe(rawBefore);
    expect(good.readKey('profile-a')).toBe(keyA);
    expectNoTempFiles(root);
  });

  it('fails closed on corrupted vault files instead of silently reporting no key', async () => {
    const root = createRoot();
    const vault = createVault(root);
    await vault.writeKey('profile-a', keyA);
    writeFileSync(join(vaultDir(root), 'profile-a.json'), 'not-json-at-all', 'utf8');
    expect(() => vault.readKey('profile-a')).toThrow(/profile-a/);
    expect(() => vault.readStatus('profile-a')).toThrow(/profile-a/);
  });

  it('fails closed when a file body belongs to a different ref (copied file)', async () => {
    const root = createRoot();
    const vault = createVault(root);
    await vault.writeKey('profile-a', keyA);
    const rawA = readFileSync(join(vaultDir(root), 'profile-a.json'), 'utf8');
    writeFileSync(join(vaultDir(root), 'profile-b.json'), rawA, 'utf8');
    expect(() => vault.readKey('profile-b')).toThrow(/profile-b/);
  });

  it('fails closed when protector cannot decrypt an existing file', async () => {
    const root = createRoot();
    await createVault(root).writeKey('profile-a', keyA);
    const broken = createVault(root, { protector: new FailingProtector() });
    expect(() => broken.readKey('profile-a')).toThrow();
  });
});

describe('CredentialVaultV2 v1/v2 dual read and legacy bootstrap', () => {
  it('bootstraps legacy key from a v1 protected file into v2 and serves from v2 afterwards', () => {
    const root = createRoot();
    writeLegacyV1ProtectedFile(root, legacyKey);
    const vault = createVault(root, { legacyFilePath: join(root, 'ai-config.json') });

    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(legacyKey);
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(true);
    expect(vault.readStatus(LEGACY_CREDENTIAL_REF)).toEqual<VaultKeyStatus>({ hasKey: true, keyTail: legacyKey.slice(-4), updatedAt: expect.any(String) });

    // restart：新实例直接命中 v2，不依赖 v1 文件存在
    rmSync(join(root, 'ai-config.json'));
    const restarted = createVault(root, { legacyFilePath: join(root, 'ai-config.json') });
    expect(restarted.readKey(LEGACY_CREDENTIAL_REF)).toBe(legacyKey);
  });

  it('bootstraps from a plaintext legacy v1 file (historical format)', () => {
    const root = createRoot();
    // 该 key 仅作为“升级前遗留明文输入”存在，不属于系统写出的内容，因此不加入泄漏 gate 集合。
    const plaintextLegacyKey = 'fixture-vault-plaintext-legacy-key-XXXX';
    writeFileSync(join(root, 'ai-config.json'), JSON.stringify({ enabled: true, apiUrl: 'https://legacy.test/v1', model: 'legacy-model', apiKey: plaintextLegacyKey, updatedAt: '2026-01-01T00:00:00.000Z' }), 'utf8');
    const vault = createVault(root, { legacyFilePath: join(root, 'ai-config.json') });
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(plaintextLegacyKey);
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(true);
  });

  it('reports no key for legacy when neither v1 nor v2 exists', () => {
    const root = createRoot();
    const vault = createVault(root, { legacyFilePath: join(root, 'ai-config.json') });
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe('');
    expect(vault.readStatus(LEGACY_CREDENTIAL_REF)).toEqual<VaultKeyStatus>({ hasKey: false, keyTail: '', updatedAt: null });
  });

  it('degrades to v1 (with warning) instead of throwing when bootstrap write fails', () => {
    const root = createRoot();
    writeLegacyV1ProtectedFile(root, legacyKey);
    const vault = createVault(root, { protector: new WriteFailingProtector(), legacyFilePath: join(root, 'ai-config.json') });
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe(legacyKey);
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(false);
    expect(consoleText).toContain('vault-v2-legacy-bootstrap-failed');
  });

  it('treats an empty v1 key as deletion fact and removes v2 residue (no key resurrection)', async () => {
    const root = createRoot();
    writeLegacyV1ProtectedFile(root, legacyKey);
    const bootstrap = createVault(root, { legacyFilePath: join(root, 'ai-config.json') });
    expect(bootstrap.readKey(LEGACY_CREDENTIAL_REF)).toBe(legacyKey);

    // 模拟 legacy 已清 key（v1 元数据保留，apiKey 空），v2 残留 ghost key
    writeLegacyV1ProtectedFile(root, '');
    await createVault(root).writeKey(LEGACY_CREDENTIAL_REF, ghostKey);

    const vault = createVault(root, { legacyFilePath: join(root, 'ai-config.json') });
    expect(vault.readKey(LEGACY_CREDENTIAL_REF)).toBe('');
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(false);
  });
});

describe('CredentialStore integration with Vault v2', () => {
  it('bootstraps legacy v1 credentials on first read and keeps legacy metadata readable', () => {
    const root = createRoot();
    writeLegacyV1ProtectedFile(root, legacyKey);
    const store = createVaultStore(root);

    const status = store.status();
    expect(status.enabled).toBe(true);
    expect(status.apiUrl).toBe('https://legacy.test/v1/chat/completions');
    expect(status.model).toBe('legacy-model');
    expect(status.apiType).toBe('chat-completions');
    expect(status.hasKey).toBe(true);
    expect(status.keyTail).toBe(legacyKey.slice(-4));
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(true);

    const resolved = store.resolve(status.apiUrl, status.model, true);
    expect(resolved?.apiKey).toBe(legacyKey);
  });

  it('persists save to both v1 metadata file and vault v2, survives restart, and rotates via save', async () => {
    const root = createRoot();
    const store = createVaultStore(root);
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    expect(existsSync(join(root, 'ai-config.json'))).toBe(true);
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(true);

    const restarted = createVaultStore(root);
    expect(restarted.status()).toMatchObject({ hasKey: true, keyTail: keyA.slice(-4), enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model' });

    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: rotatedKey });
    expect(store.status().keyTail).toBe(rotatedKey.slice(-4));
    expect(createVault(root).readKey(LEGACY_CREDENTIAL_REF)).toBe(rotatedKey);
  });

  it('keeps learning metadata intact through save/removeKey (v1 metadata SoT preserved)', async () => {
    const root = createRoot();
    const store = createVaultStore(root);
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    await store.rememberLearningAi('https://learning.test/v1', 'learning-model');
    await store.removeKey();
    const status = store.status();
    expect(status.hasKey).toBe(false);
    expect(status.apiUrl).toBe('https://fixture.test/v1');
    expect(status.model).toBe('fixture-model');
    expect(status.learning).toEqual({ url: 'https://learning.test/v1', model: 'learning-model', updatedAt: expect.any(String) });
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(false);
  });

  it('removeKey is idempotent and resolve fails closed without a key', async () => {
    const root = createRoot();
    const store = createVaultStore(root);
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    await store.removeKey();
    await store.removeKey();
    expect(store.status().hasKey).toBe(false);
    expect(() => store.resolve('https://fixture.test/v1', 'fixture-model', true)).toThrow('尚未配置 API Key');
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(false);
  });

  it('compensates vault v2 when the v1 metadata write fails during save', async () => {
    const root = createRoot();
    const first = createVaultStore(root);
    await first.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    const v1Before = readFileSync(join(root, 'ai-config.json'), 'utf8');

    // save 事务内 protect 次序：#1 v2 写（成功，keyB）→ #2 v1 写（失败）→ #3 补偿恢复 v2= keyA（成功）
    const failing = createVaultStore(root, new CountingProtector([2]));
    await expect(failing.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyB })).rejects.toThrow('unavailable');

    expect(readFileSync(join(root, 'ai-config.json'), 'utf8')).toBe(v1Before);
    expect(createVault(root).readKey(LEGACY_CREDENTIAL_REF)).toBe(keyA);
    expect(failing.status().keyTail).toBe(keyA.slice(-4));
    expectNoTempFiles(root);
  });

  it('removeKey compensates v2 when the v1 clear fails, keeping key present (fail-closed)', async () => {
    const root = createRoot();
    const first = createVaultStore(root);
    await first.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    const v1Before = readFileSync(join(root, 'ai-config.json'), 'utf8');

    // removeKey 事务内 protect 次序：#1 v1 清 key（失败）→ #2 补偿写回 v2 keyA（成功）
    const failing = createVaultStore(root, new CountingProtector([1]));
    await expect(failing.removeKey()).rejects.toThrow('unavailable');

    expect(createVault(root).readKey(LEGACY_CREDENTIAL_REF)).toBe(keyA);
    expect(readFileSync(join(root, 'ai-config.json'), 'utf8')).toBe(v1Before);
    expect(failing.status().hasKey).toBe(true);
    expectNoTempFiles(root);
  });

  it('self-heals via v1 bootstrap when both v1 clear and compensation fail', async () => {
    const root = createRoot();
    const first = createVaultStore(root);
    await first.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });

    // removeKey：#1 v1 清 key（失败）→ #2 补偿（也失败）→ 结果 v2 已删、v1 仍持有 keyA
    const failing = createVaultStore(root, new CountingProtector([1, 2]));
    await expect(failing.removeKey()).rejects.toThrow('unavailable');
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(false);

    // restart：v1→v2 bootstrap 自愈，系统回到一致的“有 key”状态
    const restarted = createVaultStore(root);
    expect(restarted.status().hasKey).toBe(true);
    expect(restarted.status().keyTail).toBe(keyA.slice(-4));
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(true);
  });

  it('does not resurrect a removed key from a manually planted v2 residue', async () => {
    const root = createRoot();
    const store = createVaultStore(root);
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    await store.removeKey();

    // 外部/异常残留：直接向 v2 写入 ghost key
    await createVault(root).writeKey(LEGACY_CREDENTIAL_REF, ghostKey);

    const restarted = createVaultStore(root);
    expect(restarted.status().hasKey).toBe(false);
    expect(createVault(root).readKey(LEGACY_CREDENTIAL_REF)).toBe('');
    expect(existsSync(join(vaultDir(root), 'legacy.json'))).toBe(false);
  });

  it('fails closed when the legacy v2 file is corrupted, even if v1 is intact', async () => {
    const root = createRoot();
    const store = createVaultStore(root);
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    writeFileSync(join(vaultDir(root), 'legacy.json'), 'corrupted', 'utf8');

    const restarted = createVaultStore(root);
    expect(() => restarted.status()).toThrow('本地 AI 配置不可用');
  });

  it('keeps serving and stays consistent across repeated saves', async () => {
    const root = createRoot();
    const store = createVaultStore(root);
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    // 幂等重复 save：同 key 再保存不破坏 v1/v2 一致性
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    const restarted = createVaultStore(root);
    expect(restarted.status().hasKey).toBe(true);
    expect(restarted.status().keyTail).toBe(keyA.slice(-4));
    expect(createVault(root).readKey(LEGACY_CREDENTIAL_REF)).toBe(keyA);
    expectNoTempFiles(root);
  });
});

describe('secret leak gate across vault flows', () => {
  it('never writes the full key into temp files, vault payloads, logs, or error messages', async () => {
    const root = createRoot();
    const vault = createVault(root);
    await vault.writeKey('profile-a', keyA);
    await vault.writeKey('profile-b', keyB);
    await vault.writeKey('profile-a', rotatedKey);
    await vault.deleteKey('profile-b');
    expect(() => vault.readKey('profile-a')).not.toThrow();

    const store = createVaultStore(root);
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyA });
    await store.removeKey();
    await store.save({ enabled: true, apiUrl: 'https://fixture.test/v1', model: 'fixture-model', apiKey: keyB });

    let caught: unknown;
    try {
      await createVault(root, { protector: new FailingProtector() }).writeKey('profile-a', keyA);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(keyA);

    assertNoKeyLeak(root, consoleText);
  });
});
