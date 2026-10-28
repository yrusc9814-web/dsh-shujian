import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { CredentialProtector } from './dpapi.js';

/**
 * Vault v2：按 credentialRef 隔离的 DPAPI key 存储。
 *
 * 职责边界（Phase B-1 Wave 1，Agent B）：
 * - 只保存敏感 API Key（credentialRef + apiKey + updatedAt），不保存任何
 *   Profile 元数据（URL/model/apiType/enabled 等），v2 Vault 不是非敏感元数据的 SoT。
 * - 每个 credentialRef 一个独立文件，互不干扰；文件名即 ref。
 * - legacy ref（'legacy'）双读：v2 优先；v2 缺失时从 v1 单例文件 bootstrap；
 *   v1 的 apiKey 空值具有仲裁权（清除事实），阻止已删除 key 从 v2 残留复活。
 * - legacy ref 的写入/清除是跨 v1+v2 的事务（B-1 Wave 3 修复，2026-09-11）：
 *   * 写入（writeKey）镜像：v1 可读时把 key 同步写入 v1 单例（只改 apiKey/keyTail，
 *     其余元数据原样保留），否则 v1 的空 apiKey 会在下一次读取时把【刚写入的 v2 key】
 *     当成残留清除 —— 即“清 Key 后重新保存 Key 会静默丢失”。v1 镜像写失败 → 回滚 v2 → 抛错。
 *   * 清除（deleteKey）双删：先删 v2，再原子写入 v1 清除事实（apiKey/keyTail 清空，
 *     enabled/apiUrl/model/apiType/learning/updatedAt 保留）；v1 写失败 → 用快照回滚 v2 → 抛错。
 *     顺序与补偿镜像 CredentialStore.removeKey 既有事务（先 v2 后 v1，protect 调用序一致）。
 *   * v1 存在但不可读且 v2 有文件时拒绝清除（fail-closed）：无法持久化清除事实时不删 v2，
 *     避免 v1 之后变回可读而让已删 key 复活；此时不修改任何文件。
 * - 非敏感 learning 元数据写（updateLegacyLearning）同样在本写队列内：写入瞬间从磁盘重读 v1，
 *   apiKey 沿用磁盘现值，绝不接受调用方快照里的 key ⇒ DELETE 之后到达的 learning 写不会复活 Key。
 * - 所有写入：同目录临时文件 + rename 原子替换；失败时清理临时文件、旧文件不动。
 * - fail-closed：文件存在但损坏/解密失败/ref 不一致时 throw，绝不静默当作“无 key”。
 * - 不泄漏：错误消息与日志只含 ref / purpose / hasKey / keyTail，绝不含完整 key。
 */

export const LEGACY_CREDENTIAL_REF = 'legacy';

const V2_FORMAT = 'windows-dpapi-current-user-v2';
const LEGACY_V1_FORMAT = 'windows-dpapi-current-user-v1';

export type VaultKeyStatus = { hasKey: boolean; keyTail: string; updatedAt: string | null };

/** legacy v1 单例承载的非敏感 learning 元数据（url/model/updatedAt）；v2 key 存储不持有它。 */
export type LegacyLearningMetadata = { url: string; model: string; updatedAt: string };

type VaultV2Payload = { credentialRef: string; apiKey: string; updatedAt: string };
type VaultV2File = { format: string; version: number; credentialRef: string; protectedData: string };

/** legacy 单例 v1 文件中可仲裁的字段子集（只读，用于双读与 bootstrap）。 */
type LegacyV1Arbitration = { state: 'absent' | 'usable' | 'unreadable'; apiKey: string; updatedAt: string | null };

/**
 * legacy 单例 v1 文件的写事务快照：
 * - absent：文件不存在（无需清除事实，也无复活源）
 * - unreadable：文件存在但无法读/解析（清除时必须 fail-closed，写入时跳过镜像）
 * - readable：可保留元数据地改写；payload 即被保护/明文的凭据记录对象
 */
type LegacyV1Snapshot =
  | { state: 'absent' }
  | { state: 'unreadable' }
  | { state: 'readable'; protectedFile: boolean; envelope: Record<string, unknown>; payload: Record<string, unknown> };

/** v2 文件快照（仅用于失败回滚；不把完整 key 暴露给调用方以外）。 */
type LegacyV2Snapshot =
  | { state: 'absent' }
  | { state: 'unreadable' }
  | { state: 'readable'; apiKey: string; updatedAt: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function pickUpdatedAt(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** v1 单例中可仲裁的 key（与 readLegacyV1Arbitration 同口径：非字符串/空白即视为“无 key”）。 */
function legacyApiKeyOf(payload: Record<string, unknown>): string {
  return typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
}

/**
 * 把改写后的 v1 单例载荷序列化回文件内容：文件形状（protected/明文）保持不变。
 */
function renderLegacyV1Payload(protector: CredentialProtector, snapshot: { protectedFile: boolean; envelope: Record<string, unknown> }, payload: Record<string, unknown>): string {
  const body = JSON.stringify(payload);
  if (!snapshot.protectedFile) return body;
  return JSON.stringify({ ...snapshot.envelope, protectedData: protector.protect(body) });
}

/**
 * 生成改写后的 v1 单例文件内容：只替换 apiKey（并在原文件已有 keyTail 字段时同步 keyTail），
 * enabled/apiUrl/model/apiType/learning/updatedAt 等全部原样保留；文件形状（protected/明文）不变。
 */
function renderLegacyV1File(protector: CredentialProtector, snapshot: { protectedFile: boolean; envelope: Record<string, unknown>; payload: Record<string, unknown> }, nextApiKey: string): string {
  const payload: Record<string, unknown> = { ...snapshot.payload, apiKey: nextApiKey };
  if (typeof payload.keyTail === 'string') payload.keyTail = nextApiKey ? nextApiKey.slice(-4) : '';
  return renderLegacyV1Payload(protector, snapshot, payload);
}

export function normalizeCredentialRef(credentialRef: string): string {
  const ref = typeof credentialRef === 'string' ? credentialRef.trim().toLowerCase() : '';
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(ref)) throw new Error('无效 credentialRef');
  return ref;
}

function isVaultV2File(value: unknown): value is VaultV2File {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<VaultV2File>;
  return record.format === V2_FORMAT && record.version === 2 && typeof record.credentialRef === 'string' && record.credentialRef.length > 0 && typeof record.protectedData === 'string' && record.protectedData.length > 0;
}

function isVaultV2Payload(value: unknown): value is VaultV2Payload {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<VaultV2Payload>;
  return typeof record.credentialRef === 'string' && record.credentialRef.length > 0 && typeof record.apiKey === 'string' && record.apiKey.length > 0 && typeof record.updatedAt === 'string';
}

export class CredentialVaultV2 {
  private readonly directory: string;
  private readonly protector: CredentialProtector;
  private readonly legacyFilePath?: string;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(options: { directory: string; protector: CredentialProtector; legacyFilePath?: string }) {
    this.directory = options.directory;
    this.protector = options.protector;
    this.legacyFilePath = options.legacyFilePath;
  }

  /**
   * 已提交的设备凭据文件变更世代号（进程内单调递增）：v1/v2 的写入、删除、自愈（bootstrap/残留清理）
   * 都会 +1。供上层做「缓存/快照 vs 删除世代」校验：世代变化即丢弃内存快照并重新按磁盘事实读取。
   */
  private generationCount = 0;

  get generation(): number {
    return this.generationCount;
  }

  /**
   * 读取 ref 对应的 key。'' 表示无 key（合法状态）；
   * 文件存在但损坏 / 解密失败 / ref 不一致 → throw（fail-closed）。
   * legacy ref：v2 优先；v2 缺失时从 v1 bootstrap（迁移写入 v2，失败则降级继续以 v1 为准并告警）；
   * v1 apiKey 为空（清除事实）时删除 v2 残留并返回 ''。
   */
  readKey(credentialRef: string): string {
    return this.readLegacyAware(credentialRef).apiKey;
  }

  readStatus(credentialRef: string): VaultKeyStatus {
    const read = this.readLegacyAware(credentialRef);
    return { hasKey: !!read.apiKey, keyTail: read.apiKey.slice(-4), updatedAt: read.updatedAt };
  }

  /** 写入 / 轮换（同 ref 覆盖即 rotation）。空 key 拒绝，清除请用 deleteKey。 */
  async writeKey(credentialRef: string, apiKey: string): Promise<VaultKeyStatus> {
    const ref = normalizeCredentialRef(credentialRef);
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!key) throw new Error('Vault v2 拒绝写入空 API Key');
    const updatedAt = new Date().toISOString();
    const next = this.writing.then(() => {
      if (ref !== LEGACY_CREDENTIAL_REF || !this.legacyFilePath) {
        this.writeV2FileSync(ref, key, updatedAt);
        return { hasKey: true, keyTail: key.slice(-4), updatedAt } satisfies VaultKeyStatus;
      }
      // legacy ref：v1 清除事实必须随 v2 写入同步（见类注释“写入镜像”）；否则下一次读取
      // 会把刚写入的 v2 key 当残留清除，导致“清 Key 后重新保存 Key”静默失败。
      const previousV2 = this.snapshotV2(ref);
      const legacy = this.snapshotLegacyV1();
      this.writeV2FileSync(ref, key, updatedAt);
      if (legacy.state === 'readable' && legacyApiKeyOf(legacy.payload) !== key) {
        try {
          this.writeLegacyV1FileSync(renderLegacyV1File(this.protector, legacy, key));
        } catch (error) {
          // v1 镜像失败 → 回滚 v2，保持“写入前”一致态（fail-closed），原样抛出。
          this.restoreV2FileSync(ref, previousV2);
          throw error;
        }
      }
      return { hasKey: true, keyTail: key.slice(-4), updatedAt } satisfies VaultKeyStatus;
    });
    this.writing = next.catch(() => undefined);
    return next;
  }

  /**
   * 删除（幂等：文件不存在也是成功）。文件级原子 unlink。
   * legacy ref 额外清除 v1 单例的 Key（保留元数据），见 deleteLegacyKeySync。
   */
  async deleteKey(credentialRef: string): Promise<VaultKeyStatus> {
    const ref = normalizeCredentialRef(credentialRef);
    const next = this.writing.then(() => {
      if (ref !== LEGACY_CREDENTIAL_REF || !this.legacyFilePath) {
        this.deleteV2FileSync(ref);
        return { hasKey: false, keyTail: '', updatedAt: null } satisfies VaultKeyStatus;
      }
      return this.deleteLegacyKeySync();
    });
    this.writing = next.catch(() => undefined);
    return next;
  }

  /**
   * legacy ref 清除事务：v2 删除 + v1 清除事实（跨 v1/v2 的 fail-closed 补偿）。
   *
   * 1) 快照 v2（回滚用）与 v1（元数据保留用）。v1 存在但不可读 + v2 文件存在 → 拒绝清除并抛错：
   *    无法持久化“清除事实”时不删 v2，避免 v1 之后恢复可读而让已删 key 复活。
   * 2) 删除 v2 文件（失败：v1 尚未改动，整体原状抛出）。
   * 3) v1 有 key 时原子写入清除事实（apiKey/keyTail 清空，其余元数据原样保留）。
   *    失败 → 用快照回滚 v2。回滚失败只记结构化日志（此时 v1 仍持有 key，
   *    下一次读取走 v1→v2 bootstrap 自愈，绝不进入“v1 空而 v2 有 key”的复活态）。
   *
   * 顺序（先 v2 后 v1）与 CredentialStore.removeKey 既有事务及 protect 调用序一致，
   * 保证注入式故障测试的补偿语义不回归。
   */
  private deleteLegacyKeySync(): VaultKeyStatus {
    const ref = LEGACY_CREDENTIAL_REF;
    const previousV2 = this.snapshotV2(ref);
    const legacy = this.snapshotLegacyV1();
    if (legacy.state === 'unreadable' && previousV2.state !== 'absent') {
      throw new Error('legacy 凭据文件不可读，拒绝清除 Key（fail-closed，未修改任何文件）');
    }
    this.deleteV2FileSync(ref);
    if (legacy.state === 'readable' && legacyApiKeyOf(legacy.payload) !== '') {
      try {
        this.writeLegacyV1FileSync(renderLegacyV1File(this.protector, legacy, ''));
      } catch (error) {
        this.restoreV2FileSync(ref, previousV2);
        throw error;
      }
    }
    return { hasKey: false, keyTail: '', updatedAt: null } satisfies VaultKeyStatus;
  }

  /**
   * 只更新 legacy v1 单例的【非敏感】learning 元数据（url/model/updatedAt），在 Vault 写队列内串行执行。
   *
   * 关键不变量（原 BLOCKER 修复，2026-09-11）：
   * - 写入瞬间从磁盘重读 v1 载荷，apiKey/keyTail 及其余字段一律沿用【磁盘现值】，
   *   绝不接受调用方传入的 key 或凭据记录快照 ⇒ legacy DELETE（v1 写清除事实 + 删 v2 文件）
   *   之后到达的 learning 写不可能让已删除的 Key 复活；learning 从不参与 key 的权威读取。
   * - v1 文件不存在/不可读 → 不创建、不改写、返回 false（learning 只是附属元数据，
   *   绝不因为一次记忆写入而让凭据文件重新出现或变成新的凭据来源）。
   * - learning 路径不得被视为可信数据源：本方法不校验也不回写任何敏感字段。
   */
  async updateLegacyLearning(learning: LegacyLearningMetadata): Promise<boolean> {
    const next = this.writing.then(() => this.updateLegacyLearningSync(learning));
    this.writing = next.catch(() => undefined);
    return next;
  }

  private updateLegacyLearningSync(learning: LegacyLearningMetadata): boolean {
    const snapshot = this.snapshotLegacyV1();
    if (snapshot.state !== 'readable') return false;
    this.writeLegacyV1FileSync(renderLegacyV1Payload(this.protector, snapshot, { ...snapshot.payload, learning }));
    return true;
  }

  /** 诊断/审计用：v2 目录中现存 ref 列表（仅 ref 名，不含任何 key 材料）。 */
  listRefs(): string[] {
    let entries: string[];
    try {
      entries = readdirSync(this.directory);
    } catch {
      return [];
    }
    return entries.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length)).sort();
  }

  private readLegacyAware(credentialRef: string): { apiKey: string; updatedAt: string | null } {
    const ref = normalizeCredentialRef(credentialRef);
    const v2 = this.readV2Payload(ref);
    if (ref !== LEGACY_CREDENTIAL_REF) {
      return v2 ? { apiKey: v2.apiKey, updatedAt: v2.updatedAt } : { apiKey: '', updatedAt: null };
    }
    const legacy = this.readLegacyV1Arbitration();
    if (v2) {
      if (legacy.state === 'usable' && !legacy.apiKey) {
        // v1 已清除 key（清除事实在 v1），v2 残留必须消失，防止已删除 key 复活。
        try {
          this.deleteV2FileSync(ref);
        } catch (error) {
          console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'vault-v2-legacy-residue-cleanup-failed', message: error instanceof Error ? error.message : String(error) }));
        }
        return { apiKey: '', updatedAt: null };
      }
      // v2 是 legacy key 的权威读取路径（rotation 后 v1 短暂滞后属正常窗口；v1 损坏不阻塞 v2）。
      if (legacy.state === 'unreadable') {
        console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'vault-v2-legacy-v1-unreadable', action: 'serve-from-v2' }));
      }
      return { apiKey: v2.apiKey, updatedAt: v2.updatedAt };
    }
    if (legacy.state === 'usable' && legacy.apiKey) {
      // v1→v2 bootstrap：把 legacy key 迁移进 v2。迁移失败不阻断读取（降级为 v1 仍为源，下次重试）。
      try {
        this.writeV2FileSync(ref, legacy.apiKey, legacy.updatedAt ?? new Date().toISOString());
      } catch (error) {
        console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'vault-v2-legacy-bootstrap-failed', message: error instanceof Error ? error.message : String(error) }));
      }
      return { apiKey: legacy.apiKey, updatedAt: legacy.updatedAt };
    }
    return { apiKey: '', updatedAt: null };
  }

  private readV2Payload(ref: string): VaultV2Payload | null {
    let raw: string;
    try {
      raw = readFileSync(this.filePathFor(ref), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`Vault v2 凭据不可用（${ref}）`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`Vault v2 凭据已损坏（${ref}）`);
    }
    if (!isVaultV2File(parsed) || normalizeCredentialRef(parsed.credentialRef) !== ref) throw new Error(`Vault v2 凭据已损坏（${ref}）`);
    let payload: unknown;
    try {
      payload = JSON.parse(this.protector.unprotect(parsed.protectedData)) as unknown;
    } catch {
      throw new Error(`Vault v2 凭据解密失败（${ref}）`);
    }
    if (!isVaultV2Payload(payload) || normalizeCredentialRef(payload.credentialRef) !== ref) throw new Error(`Vault v2 凭据已损坏（${ref}）`);
    return payload;
  }

  private readLegacyV1Arbitration(): LegacyV1Arbitration {
    if (!this.legacyFilePath) return { state: 'absent', apiKey: '', updatedAt: null };
    let raw: string;
    try {
      raw = readFileSync(this.legacyFilePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent', apiKey: '', updatedAt: null };
      return { state: 'unreadable', apiKey: '', updatedAt: null };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { state: 'unreadable', apiKey: '', updatedAt: null };
    }
    if (!parsed || typeof parsed !== 'object') return { state: 'unreadable', apiKey: '', updatedAt: null };
    const record = parsed as { format?: unknown; protectedData?: unknown };
    let apiKey = '';
    let updatedAt: string | null = null;
    if (typeof record.format === 'string' && record.format === 'windows-dpapi-current-user-v1' && typeof record.protectedData === 'string') {
      try {
        const decrypted = JSON.parse(this.protector.unprotect(record.protectedData)) as unknown;
        const persisted = decrypted as { apiKey?: unknown; updatedAt?: unknown };
        apiKey = typeof persisted.apiKey === 'string' ? persisted.apiKey : '';
        updatedAt = pickUpdatedAt(persisted.updatedAt);
      } catch {
        return { state: 'unreadable', apiKey: '', updatedAt: null };
      }
    } else {
      // v1 明文遗留格式（升级前历史文件）
      const persisted = record as { apiKey?: unknown; updatedAt?: unknown };
      apiKey = typeof persisted.apiKey === 'string' ? persisted.apiKey : '';
      updatedAt = pickUpdatedAt(persisted.updatedAt);
    }
    return { state: 'usable', apiKey: apiKey.trim(), updatedAt };
  }

  private filePathFor(ref: string): string {
    return join(this.directory, `${ref}.json`);
  }

  /** v2 文件快照：只判定“能否原样回滚”，不抛错（清除路径必须先删掉损坏文件的能力保留）。 */
  private snapshotV2(ref: string): LegacyV2Snapshot {
    let raw: string;
    try {
      raw = readFileSync(this.filePathFor(ref), 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable' };
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isVaultV2File(parsed) || normalizeCredentialRef(parsed.credentialRef) !== ref) return { state: 'unreadable' };
      const payload = JSON.parse(this.protector.unprotect(parsed.protectedData)) as unknown;
      if (!isVaultV2Payload(payload) || normalizeCredentialRef(payload.credentialRef) !== ref) return { state: 'unreadable' };
      return { state: 'readable', apiKey: payload.apiKey, updatedAt: payload.updatedAt };
    } catch {
      return { state: 'unreadable' };
    }
  }

  /** v1 单例快照：与 readLegacyV1Arbitration 同口径判定可读性（不可读 = 无法保留元数据地改写）。 */
  private snapshotLegacyV1(): LegacyV1Snapshot {
    const filePath = this.legacyFilePath;
    if (!filePath) return { state: 'absent' };
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'absent' } : { state: 'unreadable' };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return { state: 'unreadable' };
    }
    if (!isRecord(parsed)) return { state: 'unreadable' };
    if (parsed.format === LEGACY_V1_FORMAT && typeof parsed.protectedData === 'string') {
      let decrypted: unknown;
      try {
        decrypted = JSON.parse(this.protector.unprotect(parsed.protectedData)) as unknown;
      } catch {
        return { state: 'unreadable' };
      }
      // 非对象载荷无法保留元数据（v1 元数据即载荷字段），按不可读处理：清除时 fail-closed。
      if (!isRecord(decrypted)) return { state: 'unreadable' };
      return { state: 'readable', protectedFile: true, envelope: parsed, payload: decrypted };
    }
    // 明文遗留格式：文件本体即凭据记录。
    return { state: 'readable', protectedFile: false, envelope: parsed, payload: parsed };
  }

  /** v2 回滚（v1 写失败/镜像失败的补偿）：恢复快照；快照不可恢复或补偿自身失败只记结构化日志。 */
  private restoreV2FileSync(ref: string, previous: LegacyV2Snapshot): void {
    try {
      if (previous.state === 'readable') this.writeV2FileSync(ref, previous.apiKey, previous.updatedAt);
      else if (previous.state === 'absent') this.deleteV2FileSync(ref);
      else console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'vault-v2-legacy-compensation-skipped', credentialRef: ref, reason: 'snapshot-unreadable' }));
    } catch (error) {
      console.log(JSON.stringify({ ts: new Date().toISOString(), purpose: 'vault-v2-legacy-compensation-failed', credentialRef: ref, message: error instanceof Error ? error.message : String(error) }));
    }
  }

  /** 原子改写 v1 单例（同目录临时文件 + rename；失败清理临时文件，旧文件不动）。 */
  private writeLegacyV1FileSync(raw: string): void {
    const filePath = this.legacyFilePath;
    if (!filePath) throw new Error('legacy 凭据文件路径未配置');
    const directory = dirname(filePath);
    mkdirSync(directory, { recursive: true });
    const temp = join(directory, `.ai-config-legacy-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
    try {
      writeFileSync(temp, raw, { encoding: 'utf8', mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, filePath);
    } finally {
      try { unlinkSync(temp); } catch { /* replaced or already removed */ }
    }
    this.generationCount += 1;
  }

  private writeV2FileSync(ref: string, apiKey: string, updatedAt: string): void {
    mkdirSync(this.directory, { recursive: true });
    const temp = join(this.directory, `.tmp-${ref}-${process.pid}-${randomBytes(8).toString('hex')}`);
    const payload: VaultV2Payload = { credentialRef: ref, apiKey, updatedAt };
    const file: VaultV2File = { format: V2_FORMAT, version: 2, credentialRef: ref, protectedData: this.protector.protect(JSON.stringify(payload)) };
    try {
      writeFileSync(temp, JSON.stringify(file), { encoding: 'utf8', mode: 0o600 });
      chmodSync(temp, 0o600);
      renameSync(temp, this.filePathFor(ref));
    } finally {
      try { unlinkSync(temp); } catch { /* replaced or already removed */ }
    }
    this.generationCount += 1;
  }

  private deleteV2FileSync(ref: string): void {
    try {
      unlinkSync(this.filePathFor(ref));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return;
    }
    this.generationCount += 1;
  }
}
