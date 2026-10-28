-- Phase B-1: AiProviderProfile / AiProviderModel / AiProviderState
-- - AiProviderModel 复合主键 (profile_id, model_id)：同 modelId 跨 Profile 完全隔离
-- - AiProviderModel -> Profile: ON DELETE RESTRICT（存在模型目录时禁止直接删 Profile）
-- - AiProviderState 指针 -> Profile: ON DELETE SET NULL（删除 Profile 后指针归 null，fail-closed）
-- - device 状态行 seed 幂等（fresh 与 old upgrade 均安全）

-- CreateTable
CREATE TABLE "ai_provider_profiles" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "normalized_name" TEXT NOT NULL,
    "api_url" TEXT NOT NULL,
    "api_type" TEXT NOT NULL,
    "credential_ref" TEXT NOT NULL,
    "default_model" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "catalog_fetched_at" DATETIME,
    "catalog_stale" BOOLEAN NOT NULL DEFAULT false,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "ai_provider_models" (
    "profile_id" TEXT NOT NULL,
    "model_id" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "available" BOOLEAN NOT NULL DEFAULT true,
    "first_seen_at" DATETIME NOT NULL,
    "last_seen_at" DATETIME NOT NULL,

    PRIMARY KEY ("profile_id", "model_id"),
    CONSTRAINT "ai_provider_models_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "ai_provider_profiles" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT
);

-- CreateTable
CREATE TABLE "ai_provider_state" (
    "id" TEXT NOT NULL PRIMARY KEY DEFAULT 'device',
    "default_profile_id" TEXT,
    "legacy_credentials_profile_id" TEXT,
    "created_at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" DATETIME NOT NULL,
    CONSTRAINT "ai_provider_state_default_profile_id_fkey" FOREIGN KEY ("default_profile_id") REFERENCES "ai_provider_profiles" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "ai_provider_state_legacy_credentials_profile_id_fkey" FOREIGN KEY ("legacy_credentials_profile_id") REFERENCES "ai_provider_profiles" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ai_provider_profiles_normalized_name_key" ON "ai_provider_profiles"("normalized_name");

-- CreateIndex
CREATE UNIQUE INDEX "ai_provider_profiles_credential_ref_key" ON "ai_provider_profiles"("credential_ref");

-- CreateIndex
CREATE INDEX "ai_provider_models_model_id_idx" ON "ai_provider_models"("model_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_provider_state_default_profile_id_key" ON "ai_provider_state"("default_profile_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_provider_state_legacy_credentials_profile_id_key" ON "ai_provider_state"("legacy_credentials_profile_id");

-- SeedDeviceState (idempotent)
-- AiProviderState 固定设备状态行：runtime 默认指针与 legacy 兼容指针初始均为 null。
INSERT INTO "ai_provider_state" ("id", "default_profile_id", "legacy_credentials_profile_id", "created_at", "updated_at")
SELECT 'device', NULL, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "ai_provider_state" WHERE "id" = 'device');
