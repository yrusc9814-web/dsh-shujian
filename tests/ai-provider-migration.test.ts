import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient, Prisma } from '@prisma/client';
import { afterEach, describe, expect, it } from 'vitest';

// B-1 专项：AiProviderProfile / AiProviderModel / AiProviderState migration 合同
// 全部只使用临时目录 + 临时 SQLite；DATABASE_URL 显式覆盖；绝不触碰正式 prisma/workbench.sqlite。

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const prismaMigrationsRoot = join(process.cwd(), 'prisma', 'migrations');
const newMigrationDirName = '20260910000000_add_ai_provider_profiles';

const NEW_MIGRATION_SEED_SQL = `
INSERT INTO "ai_provider_state" ("id", "default_profile_id", "legacy_credentials_profile_id", "created_at", "updated_at")
SELECT 'device', NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "ai_provider_state" WHERE "id" = 'device');
`;

const MINIMAL_SCHEMA = `generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "sqlite"
  url      = env("DATABASE_URL")
}
`;

const roots: string[] = [];

const makeRoot = (label: string) => {
  const root = join(tmpdir(), `sheep-b1-migration-${label}-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  return root;
};

const toFileUrl = (database: string) => `file:${database.replaceAll('\\', '/')}`;

const deployMigrations = (schemaPath: string, url: string) => {
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy', '--schema', schemaPath], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
};

const makeClient = (url: string) => new PrismaClient({ datasources: { db: { url } } });

/** fresh：用正式 schema + 正式 migrations 全量部署到临时 SQLite */
const makeFreshDatabase = (label: string) => {
  const root = makeRoot(label);
  const database = join(root, 'workbench.sqlite');
  const url = toFileUrl(database);
  deployMigrations(join(process.cwd(), 'prisma', 'schema.prisma'), url);
  return { root, url, client: makeClient(url) };
};

/** 复制 migrations 到临时目录；includeNew=false 时排除 B-1 及其之后的所有 migration（模拟 B-1 之前的旧库）。
 *  B-2 migration（20260918120000）的升级专项由 tests/ai-conversation-runtime.test.ts 覆盖。 */
const stageMigrations = (targetMigrationsDir: string, includeNew: boolean) => {
  mkdirSync(targetMigrationsDir, { recursive: true });
  writeFileSync(join(targetMigrationsDir, 'migration_lock.toml'), 'provider = "sqlite"\n');
  for (const entry of readdirSync(prismaMigrationsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!includeNew && entry.name.localeCompare(newMigrationDirName) >= 0) continue;
    cpSync(join(prismaMigrationsRoot, entry.name), join(targetMigrationsDir, entry.name), { recursive: true });
  }
};

interface UpgradeDb {
  root: string;
  url: string;
  stageSchema: string;
  stageMigrationsDir: string;
  markUpgraded: () => void;
}

/** 构造"旧库"：仅应用 B-1 之前的 migration 历史（全部在临时目录，不改正式 migration 历史） */
const makeUpgradableOldDatabase = (): UpgradeDb => {
  const root = makeRoot('upgrade');
  const database = join(root, 'workbench.sqlite');
  const url = toFileUrl(database);
  const stageMigrationsDir = join(root, 'migrations');
  const stageSchema = join(root, 'schema.prisma');
  stageMigrations(stageMigrationsDir, false);
  writeFileSync(stageSchema, MINIMAL_SCHEMA);
  deployMigrations(stageSchema, url);
  return {
    root,
    url,
    stageSchema,
    stageMigrationsDir,
    markUpgraded: () => {
      // 将 B-1 migration 注入临时迁移历史后重新 deploy（模拟 old DB upgrade）
      cpSync(join(prismaMigrationsRoot, newMigrationDirName), join(stageMigrationsDir, newMigrationDirName), {
        recursive: true,
      });
      deployMigrations(stageSchema, url);
    },
  };
};

const insertProfile = async (
  client: PrismaClient,
  data: { normalizedName: string; credentialRef?: string; enabled?: boolean; defaultModel?: string | null },
) =>
  client.aiProviderProfile.create({
    data: {
      name: data.normalizedName,
      normalizedName: data.normalizedName,
      apiUrl: 'https://api.example.invalid/v1',
      apiType: 'openai-compatible',
      credentialRef: data.credentialRef ?? `vault://${data.normalizedName}`,
      enabled: data.enabled ?? true,
      ...(data.defaultModel !== undefined ? { defaultModel: data.defaultModel } : {}),
    },
  });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('B-1 provider profile migration (fresh DB)', () => {
  it('creates profile/model/state tables and seeds the device state row', async () => {
    const db = makeFreshDatabase('fresh');
    try {
      expect(await db.client.aiProviderProfile.count()).toBe(0);
      expect(await db.client.aiProviderModel.count()).toBe(0);

      const state = await db.client.aiProviderState.findUnique({ where: { id: 'device' } });
      expect(state).not.toBeNull();
      expect(state?.id).toBe('device');
      expect(state?.defaultProfileId).toBeNull();
      expect(state?.legacyCredentialsProfileId).toBeNull();
    } finally {
      await db.client.$disconnect();
    }
  });

  it('seeds the device row idempotently (replaying the seed does not duplicate)', async () => {
    const db = makeFreshDatabase('seed-idempotent');
    try {
      await db.client.$executeRawUnsafe(NEW_MIGRATION_SEED_SQL);
      await db.client.$executeRawUnsafe(NEW_MIGRATION_SEED_SQL);
      const states = await db.client.aiProviderState.findMany();
      expect(states).toHaveLength(1);
      expect(states[0]?.id).toBe('device');
      expect(states[0]?.defaultProfileId).toBeNull();
      expect(states[0]?.legacyCredentialsProfileId).toBeNull();
    } finally {
      await db.client.$disconnect();
    }
  });

  it('supports draft profiles with nullable defaultModel and nullable catalog fields', async () => {
    const db = makeFreshDatabase('draft');
    try {
      const draft = await insertProfile(db.client, { normalizedName: 'draft-profile', defaultModel: null });
      expect(draft.defaultModel).toBeNull();
      expect(draft.catalogFetchedAt).toBeNull();
      expect(draft.catalogStale).toBe(false);
      expect(draft.enabled).toBe(true);
    } finally {
      await db.client.$disconnect();
    }
  });

  it('enforces unique normalizedName and unique credentialRef', async () => {
    const db = makeFreshDatabase('unique');
    try {
      await insertProfile(db.client, { normalizedName: 'same-name', credentialRef: 'vault://a' });
      await expect(
        insertProfile(db.client, { normalizedName: 'same-name', credentialRef: 'vault://b' }),
      ).rejects.toMatchObject({ code: 'P2002' });
      await expect(
        insertProfile(db.client, { normalizedName: 'other-name', credentialRef: 'vault://a' }),
      ).rejects.toMatchObject({ code: 'P2002' });
    } finally {
      await db.client.$disconnect();
    }
  });

  it('isolates the same modelId across profiles via the composite primary key', async () => {
    const db = makeFreshDatabase('composite-key');
    try {
      const profileA = await insertProfile(db.client, { normalizedName: 'profile-a' });
      const profileB = await insertProfile(db.client, { normalizedName: 'profile-b' });
      const now = new Date();
      await db.client.aiProviderModel.createMany({
        data: [
          { profileId: profileA.id, modelId: 'shared-model', position: 1, available: true, firstSeenAt: now, lastSeenAt: now },
          { profileId: profileB.id, modelId: 'shared-model', position: 5, available: false, firstSeenAt: now, lastSeenAt: now },
        ],
      });
      const rowsA = await db.client.aiProviderModel.findMany({ where: { profileId: profileA.id } });
      const rowsB = await db.client.aiProviderModel.findMany({ where: { profileId: profileB.id } });
      expect(rowsA).toHaveLength(1);
      expect(rowsB).toHaveLength(1);
      expect(rowsA[0]?.position).toBe(1);
      expect(rowsA[0]?.available).toBe(true);
      expect(rowsB[0]?.position).toBe(5);
      expect(rowsB[0]?.available).toBe(false);

      // 同 (profileId, modelId) 二次插入必须失败：复合主键成立
      await expect(
        db.client.aiProviderModel.create({
          data: { profileId: profileA.id, modelId: 'shared-model', position: 9, firstSeenAt: now, lastSeenAt: now },
        }),
      ).rejects.toThrow();
    } finally {
      await db.client.$disconnect();
    }
  });

  it('blocks deleting a profile that still has model catalog rows (FK Restrict)', async () => {
    const db = makeFreshDatabase('restrict');
    try {
      const profile = await insertProfile(db.client, { normalizedName: 'restrict-profile' });
      const now = new Date();
      await db.client.aiProviderModel.create({
        data: { profileId: profile.id, modelId: 'm-1', position: 0, firstSeenAt: now, lastSeenAt: now },
      });
      await expect(db.client.aiProviderProfile.delete({ where: { id: profile.id } })).rejects.toMatchObject({
        code: 'P2003',
      });
      // 目录与 Profile 都保持原样
      expect(await db.client.aiProviderProfile.count({ where: { id: profile.id } })).toBe(1);
      expect(await db.client.aiProviderModel.count({ where: { profileId: profile.id } })).toBe(1);
    } finally {
      await db.client.$disconnect();
    }
  });

  it('nulls device pointers when the referenced profile is deleted (FK SetNull)', async () => {
    const db = makeFreshDatabase('set-null');
    try {
      const profile = await insertProfile(db.client, { normalizedName: 'set-null-profile' });
      await db.client.aiProviderState.update({
        where: { id: 'device' },
        data: { defaultProfileId: profile.id, legacyCredentialsProfileId: profile.id },
      });
      await db.client.aiProviderProfile.delete({ where: { id: profile.id } });
      const state = await db.client.aiProviderState.findUnique({ where: { id: 'device' } });
      expect(state?.defaultProfileId).toBeNull();
      expect(state?.legacyCredentialsProfileId).toBeNull();
    } finally {
      await db.client.$disconnect();
    }
  });

  it('persists profile catalog and pointers across a client restart', async () => {
    const url = makeFreshDatabase('restart').url;
    const fetchedAt = new Date('2026-09-10T08:00:00.000Z');
    {
      const client = makeClient(url);
      try {
        const profile = await insertProfile(client, { normalizedName: 'restart-profile', defaultModel: 'restart-model' });
        const now = new Date();
        await client.aiProviderModel.createMany({
          data: [
            { profileId: profile.id, modelId: 'm-live', position: 0, available: true, firstSeenAt: now, lastSeenAt: now },
            { profileId: profile.id, modelId: 'm-gone', position: 1, available: false, firstSeenAt: now, lastSeenAt: now },
          ],
        });
        await client.aiProviderProfile.update({
          where: { id: profile.id },
          data: { catalogFetchedAt: fetchedAt, catalogStale: true },
        });
        await client.aiProviderState.update({
          where: { id: 'device' },
          data: { defaultProfileId: profile.id, legacyCredentialsProfileId: null },
        });
      } finally {
        await client.$disconnect();
      }
    }
    {
      const client = makeClient(url);
      try {
        const profile = await client.aiProviderProfile.findUnique({
          where: { normalizedName: 'restart-profile' },
          include: { models: { orderBy: { position: 'asc' } } },
        });
        expect(profile).not.toBeNull();
        expect(profile?.defaultModel).toBe('restart-model');
        expect(profile?.catalogStale).toBe(true);
        expect(profile?.catalogFetchedAt?.toISOString()).toBe(fetchedAt.toISOString());
        expect(profile?.models.map((m) => `${m.modelId}:${m.available ? 'live' : 'gone'}`)).toEqual([
          'm-live:live',
          'm-gone:gone',
        ]);
        const state = await client.aiProviderState.findUnique({ where: { id: 'device' } });
        expect(state?.defaultProfileId).toBe(profile?.id);
        expect(state?.legacyCredentialsProfileId).toBeNull();
      } finally {
        await client.$disconnect();
      }
    }
  });
});

describe('B-1 provider profile migration (old DB upgrade)', () => {
  it('upgrades a pre-B-1 database in place, keeps legacy data, and seeds the device row', async () => {
    const upgrade = makeUpgradableOldDatabase();
    // 旧库先写入既有业务数据（users 表为 Phase A 既有事实源）
    const legacyClient = makeClient(upgrade.url);
    let legacyUserId: string;
    try {
      const user = await legacyClient.user.create({
        data: { externalKey: 'b1-upgrade-legacy-user', displayName: 'B-1 升级旧用户' },
      });
      legacyUserId = user.id;
      // 升级前不应存在任何 B-1 表
      const b1Tables = await legacyClient.$queryRawUnsafe<Array<{ name: string }>>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ai_provider_profiles','ai_provider_models','ai_provider_state')",
      );
      expect(b1Tables).toHaveLength(0);
    } finally {
      await legacyClient.$disconnect();
    }

    upgrade.markUpgraded();

    const upgradedClient = makeClient(upgrade.url);
    try {
      // 旧数据保留
      const legacyUser = await upgradedClient.user.findUnique({ where: { id: legacyUserId } });
      expect(legacyUser?.externalKey).toBe('b1-upgrade-legacy-user');
      // B-1 表可用且 device 行已 seed
      const state = await upgradedClient.aiProviderState.findUnique({ where: { id: 'device' } });
      expect(state?.id).toBe('device');
      expect(state?.defaultProfileId).toBeNull();
      expect(state?.legacyCredentialsProfileId).toBeNull();
      expect(await upgradedClient.aiProviderProfile.count()).toBe(0);
      expect(await upgradedClient.aiProviderModel.count()).toBe(0);
      // 新 migration 已按顺序记录
      const applied = (await upgradedClient.$queryRawUnsafe<Array<{ migration_name: string }>>(
        'SELECT migration_name FROM "_prisma_migrations" ORDER BY "migration_name"',
      )) as Array<{ migration_name: string }>;
      expect(applied.at(-1)?.migration_name).toBe(newMigrationDirName);
    } finally {
      await upgradedClient.$disconnect();
    }
  });

  it('keeps device seed idempotent on an upgraded database', async () => {
    const upgrade = makeUpgradableOldDatabase();
    upgrade.markUpgraded();
    const client = makeClient(upgrade.url);
    try {
      await client.$executeRawUnsafe(NEW_MIGRATION_SEED_SQL);
      const states = await client.aiProviderState.findMany();
      expect(states).toHaveLength(1);
      expect(states[0]?.id).toBe('device');
    } finally {
      await client.$disconnect();
    }
  });

  it('applies the B-1 migration cleanly after the pre-B-1 history (deploy is ordered & recorded)', () => {
    const upgrade = makeUpgradableOldDatabase();
    upgrade.markUpgraded();
    // markUpgraded 内部第二次 deploy 若失败会抛出（execFileSync），走到这里即 deploy exit code = 0
    expect(existsSync(join(upgrade.root, 'workbench.sqlite'))).toBe(true);
  });
});

describe('B-1 schema Prisma guarantees', () => {
  it('keeps defaultModel nullable at the DB level (draft contract), accepting null and non-empty values', async () => {
    // DB 层不做 trim 语义（trim/409 属于 service 层合同）；此用例固化 DB 允许 null 且允许任意非空串，
    // 防止有人未来把 defaultModel 改成 NOT NULL 破坏 draft 合同。
    const db = makeFreshDatabase('db-contract');
    try {
      const draft = await insertProfile(db.client, { normalizedName: 'db-contract-draft', defaultModel: null });
      const updated = await db.client.aiProviderProfile.update({
        where: { id: draft.id },
        data: { defaultModel: 'ctx-model' },
      });
      expect(updated.defaultModel).toBe('ctx-model');
      const cleared = await db.client.aiProviderProfile.update({
        where: { id: draft.id },
        data: { defaultModel: null },
      });
      expect(cleared.defaultModel).toBeNull();
    } finally {
      await db.client.$disconnect();
    }
  });

  it('DMMF 最终无 unrelated models：聊天/喝水/任务域模型全部缺席，AI 共享面保留', () => {
    // Prisma 最终收口后（20261009000000_isolate_shujian），已剥离产品域的 model 不得再出现在客户端 DMMF 中。
    // 聊天组（AiProject/AiConversation/AiMessage/AiSoul/AiMessageAttachment）随 Assistant 产品域删除；
    // 喝水（WaterSettings/WaterDayOverride/WaterReminder/WaterRecord）与任务复盘（Task/DailyReview/WeekReview）
    // 随各自批次删除。此处是 scope guard：任何一张被删表回归都会在此失败。
    const models = Prisma.dmmf.datamodel.models.map((model) => model.name);
    const unrelated = [
      'AiProject', 'AiConversation', 'AiMessage', 'AiSoul', 'AiMessageAttachment',
      'WaterSettings', 'WaterDayOverride', 'WaterReminder', 'WaterRecord',
      'Task', 'DailyReview', 'WeekReview',
    ];
    for (const name of unrelated) {
      expect({ model: name, exists: models.includes(name) }).toEqual({ model: name, exists: false });
    }
    // AI 共享面（B-1 provider profile / model catalog / device state）必须保留。
    expect(models).toEqual(expect.arrayContaining(['AiProviderProfile', 'AiProviderModel', 'AiProviderState']));
  });

});
