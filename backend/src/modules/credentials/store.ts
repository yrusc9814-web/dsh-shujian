import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from '../../config.js';
import { WindowsCurrentUserDpapiProtector, type CredentialProtector } from './dpapi.js';
import { CredentialVaultV2, LEGACY_CREDENTIAL_REF } from './vault.js';

export type CredentialApiType = 'chat-completions' | 'responses';

export type LearningAiPersistedConfig = {
  url: string;
  model: string;
  updatedAt: string;
};

export type CredentialRecord = {
  enabled: boolean;
  apiUrl: string;
  model: string;
  apiType: CredentialApiType;
  apiKey: string;
  keyTail: string;
  updatedAt: string;
  learning?: LearningAiPersistedConfig;
};

type PersistedCredentialRecord = Omit<CredentialRecord, 'keyTail'>;
type ProtectedCredentialFile = { format: 'windows-dpapi-current-user-v1'; protectedData: string };

export type CredentialStatus = {
  enabled: boolean;
  apiUrl: string;
  model: string;
  apiType: CredentialApiType;
  hasKey: boolean;
  keyTail: string;
  learning?: { url: string; model: string; updatedAt: string };
};

function isApiType(value: unknown): value is CredentialApiType {
  return value === 'chat-completions' || value === 'responses';
}

function isLearningConfig(value: unknown): value is LearningAiPersistedConfig {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<LearningAiPersistedConfig>;
  return typeof record.url === 'string' && typeof record.model === 'string' && typeof record.updatedAt === 'string';
}

function isPersistedRecord(value: unknown): value is PersistedCredentialRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<PersistedCredentialRecord>;
  return typeof record.enabled === 'boolean' && typeof record.apiUrl === 'string' && typeof record.model === 'string' && typeof record.apiKey === 'string' && typeof record.updatedAt === 'string' && (record.apiType === undefined || isApiType(record.apiType)) && (record.learning === undefined || isLearningConfig(record.learning));
}

function isProtectedCredentialFile(value: unknown): value is ProtectedCredentialFile {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ProtectedCredentialFile>;
  return record.format === 'windows-dpapi-current-user-v1' && typeof record.protectedData === 'string' && record.protectedData.length > 0;
}

/**
 * 按 URL 检测 AI 协议（无显式配置时的兜底）。
 * 只按 OpenAI 兼容路径判定：URL 实际指向 /responses 端点才算 responses。
 * 绝不把 anthropic 主机名当成 OpenAI responses —— Anthropic 原生 Messages 端点
 * 由 client/assistant 边界（isAnthropicMessagesEndpoint）明确拒绝，这里不静默映射。
 */
export function detectProtocolFromUrl(apiUrl: string): CredentialApiType {
  const url = apiUrl.toLowerCase();
  if (url.includes('/responses')) return 'responses';
  return 'chat-completions';
}

function toRecord(record: PersistedCredentialRecord): CredentialRecord {
  return { ...record, apiType: record.apiType ?? 'chat-completions', keyTail: record.apiKey.slice(-4), learning: record.learning };
}

export class CredentialStore {
  private record: CredentialRecord | null | undefined;
  private recordGeneration = -1;
  private writing = Promise.resolve();
  private readonly vault: CredentialVaultV2;

  constructor(private readonly filePath = config.credentialFilePath, private readonly protector: CredentialProtector = new WindowsCurrentUserDpapiProtector()) {
    this.vault = new CredentialVaultV2({ directory: join(dirname(filePath), 'vault-v2'), protector, legacyFilePath: filePath });
  }

  /**
   * 设备级凭据 Vault（唯一写队列）：
   * app.ts 生产路径把它交给 AiProviderProfileService，使 CredentialStore 与 Profile service 的
   * v1/v2 写入（含 learning 元数据写）串行在同一设备写锁上，而不是两条独立队列。
   * 仅供共享接线使用；route/handler 不得直读 key（读取一律走本 store 或 Profile service 投影）。
   */
  get deviceVault(): CredentialVaultV2 {
    return this.vault;
  }

  /**
   * 读缓存必须与设备 Vault 的变更世代一致（删除世代校验）：
   * 任何 v1/v2 写入或删除（含 Profile service 经共享 Vault 执行的 legacy DELETE）都会推进世代，
   * 旧快照随即失效 → 重新按磁盘事实加载，绝不继续提供已被删除的 Key。
   */
  private read(): CredentialRecord | null {
    if (this.record !== undefined && this.recordGeneration === this.vault.generation) return this.record;
    this.refreshCache();
    return this.record ?? null;
  }

  /** 按当前磁盘事实重建缓存，并记录读取时的设备世代（含本次读取过程中的自愈写入）。 */
  private refreshCache(): void {
    this.record = this.loadFromDisk();
    this.recordGeneration = this.vault.generation;
  }

  /** 绕过内存缓存、按当前磁盘事实加载凭据记录（ENOENT → null；损坏/解密失败 → throw，fail-closed）。 */
  private loadFromDisk(): CredentialRecord | null {
    try {
      const raw = readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (isProtectedCredentialFile(parsed)) {
        const decrypted = JSON.parse(this.protector.unprotect(parsed.protectedData)) as unknown;
        if (!isPersistedRecord(decrypted)) throw new Error('invalid protected credential');
        return this.alignLegacyKeyWithVault(toRecord(decrypted));
      }
      if (isPersistedRecord(parsed)) {
        const legacyRecord = toRecord(parsed);
        this.writeProtected(legacyRecord);
        return this.alignLegacyKeyWithVault(legacyRecord);
      }
      throw new Error('invalid credential');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error('本地 AI 配置不可用');
    }
  }

  /**
   * legacy 单例 key 与 Vault v2 的对齐读取：
   * v2 是 legacy key 的权威读取路径（v2 优先，v1→v2 bootstrap 在 vault 内完成）；
   * v1 apiKey 为空（清除事实）时 vault 会自愈删除 v2 残留，防止已删除 key 复活。
   * bootstrap 写失败时 vault 降级返回 v1 key，v1 行为保持不变。
   */
  private alignLegacyKeyWithVault(record: CredentialRecord): CredentialRecord {
    const vaultKey = this.vault.readKey(LEGACY_CREDENTIAL_REF);
    if (record.apiKey && vaultKey && vaultKey !== record.apiKey) {
      return { ...record, apiKey: vaultKey, keyTail: vaultKey.slice(-4) };
    }
    return record;
  }

  status(): CredentialStatus {
    const record = this.read();
    return record ? { enabled: record.enabled, apiUrl: record.apiUrl, model: record.model, apiType: record.apiType, hasKey: !!record.apiKey, keyTail: record.keyTail, learning: record.learning } : { enabled: false, apiUrl: '', model: '', apiType: 'chat-completions', hasKey: false, keyTail: '' };
  }

  resolve(apiUrl: string, model: string, enabled: boolean, temporaryKey?: string, requestedProtocol?: CredentialApiType) {
    if (!enabled) return null;
    const resolveStartedAt = Date.now();
    const cacheHit = this.record !== undefined && this.recordGeneration === this.vault.generation;
    let record: CredentialRecord | null;
    try {
      record = this.read();
    } finally {
      console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'credentials-resolve', cacheHit, resolveMs: Date.now() - resolveStartedAt }));
    }
    const apiKey = temporaryKey?.trim() || record?.apiKey;
    if (!apiKey) throw new Error('尚未配置 API Key');
    // 协议优先级：请求体显式 protocol → 凭据已保存 apiType → URL 检测
    const protocol = requestedProtocol ?? record?.apiType ?? detectProtocolFromUrl(apiUrl);
    return { url: apiUrl, model, apiKey, protocol };
  }

  /**
   * 记忆本次请求使用的 learning AI 配置（url/model）为 last-known-good。
   * 前端无感：generate-session 每次收到 ai:{url,model} 都会调用，后台任务据此补全配置。
   * 若尚未保存过任何凭据（无 apiKey），则忽略——没有凭据的后台任务也无法调用 AI。
   *
   * 只写【非敏感】learning 元数据，并且经设备 Vault 写队列串行落盘：v1 单例内只替换 learning 字段，
   * apiKey/keyTail 及其余字段沿用【写入瞬间的磁盘现值】——绝不把调用方缓存/快照里的 apiKey 写回。
   * 因此 legacy DELETE（清 v1 清除事实 + 删 v2 文件）之后到达的 learning 写不会让已删除的 Key 复活
   * （原 BLOCKER：旧快照整条记录回写 + v1→v2 bootstrap 让 Key 复活）。
   */
  async rememberLearningAi(url: string, model: string): Promise<void> {
    const trimmedUrl = url?.trim();
    const trimmedModel = model?.trim();
    if (!trimmedUrl || !trimmedModel) return;
    if (!this.read()) return;
    const learning = { url: trimmedUrl, model: trimmedModel, updatedAt: new Date().toISOString() };
    await this.vault.updateLegacyLearning(learning);
    // learning 写只改非敏感元数据，key 状态必须按当前磁盘/Vault 事实重新加载：
    // 删除前的旧 key 不得留在内存缓存里被后续 status()/resolve()/resolveLearningAi() 继续使用。
    this.refreshCache();
  }

  /**
   * 后台任务用的完整 learning AI 配置：url/model 来自记忆的 last-known-good 配置，apiKey 来自凭据库。
   * 任一缺失返回 null（调用方应让池任务进入 failed 并写明「尚未配置 AI」）。
   */
  resolveLearningAi(): { url: string; model: string; apiKey: string; protocol: CredentialApiType } | null {
    const record = this.read();
    if (!record?.learning || !record.apiKey) return null;
    return this.resolve(record.learning.url, record.learning.model, true);
  }

  async save(input: { enabled: boolean; apiUrl: string; model: string; apiType?: CredentialApiType; apiKey?: string }) {
    const existing = this.read();
    const apiUrl = input.apiUrl.trim();
    const model = input.model.trim();
    const apiType = input.apiType ?? existing?.apiType ?? 'chat-completions';
    const apiKey = input.apiKey?.trim() || existing?.apiKey;
    if (!apiKey) throw new Error('首次保存必须输入 API Key');
    const record: CredentialRecord = { enabled: input.enabled, apiUrl, model, apiType, apiKey, keyTail: apiKey.slice(-4), updatedAt: new Date().toISOString(), learning: existing?.learning };
    // legacy 双写事务：v2（新 SoT）先写，v1（兼容投影）后写；v1 失败补偿回滚 v2，整体不产生半状态。
    const next = this.writing.then(async () => {
      const previousKey = this.vault.readKey(LEGACY_CREDENTIAL_REF);
      if (apiKey !== previousKey) await this.vault.writeKey(LEGACY_CREDENTIAL_REF, apiKey);
      try {
        this.writeProtected(record);
        this.record = record;
        this.recordGeneration = this.vault.generation;
      } catch (error) {
        await this.restoreLegacyVaultKey(previousKey);
        throw error;
      }
    });
    this.writing = next.catch(() => undefined);
    await next;
    return this.status();
  }

  async removeKey() {
    const existing = this.read();
    if (!existing) return this.status();
    const cleared: CredentialRecord = { ...existing, apiKey: '', keyTail: '', updatedAt: new Date().toISOString() };
    const next = this.writing.then(async () => {
      const previousKey = this.vault.readKey(LEGACY_CREDENTIAL_REF);
      if (!previousKey && !existing.apiKey) return;
      // legacy 删除事务：先删 v2，再清 v1；v1 失败补偿把 key 写回 v2，回到删除前一致态（fail-closed，不产生“v1 空但 v2 有 key”）。
      await this.vault.deleteKey(LEGACY_CREDENTIAL_REF);
      try {
        this.writeProtected(cleared);
        this.record = cleared;
        this.recordGeneration = this.vault.generation;
      } catch (error) {
        await this.restoreLegacyVaultKey(previousKey);
        throw error;
      }
    });
    this.writing = next.catch(() => undefined);
    await next;
    return this.status();
  }

  /** v1 写失败后的 v2 补偿：恢复到 previousKey（空则删除）。补偿自身失败不掩盖原始错误，系统靠 v1→v2 bootstrap 在下次读取时自愈。 */
  private async restoreLegacyVaultKey(previousKey: string) {
    try {
      if (previousKey) await this.vault.writeKey(LEGACY_CREDENTIAL_REF, previousKey);
      else await this.vault.deleteKey(LEGACY_CREDENTIAL_REF);
    } catch (compensationError) {
      console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'credentials-vault-compensation-failed', message: compensationError instanceof Error ? compensationError.message : String(compensationError) }));
    }
  }

  private writeProtected(record: CredentialRecord) {
    const directory = dirname(this.filePath);
    mkdirSync(directory, { recursive: true });
    const temp = join(directory, `.ai-config-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
    const persisted: PersistedCredentialRecord = { enabled: record.enabled, apiUrl: record.apiUrl, model: record.model, apiType: record.apiType, apiKey: record.apiKey, updatedAt: record.updatedAt, learning: record.learning };
    try {
      const protectedFile: ProtectedCredentialFile = { format: 'windows-dpapi-current-user-v1', protectedData: this.protector.protect(JSON.stringify(persisted)) };
      writeFileSync(temp, JSON.stringify(protectedFile), { encoding: 'utf8', mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, this.filePath);
    } finally {
      try { unlinkSync(temp); } catch { /* replaced or already removed */ }
    }
  }
}
