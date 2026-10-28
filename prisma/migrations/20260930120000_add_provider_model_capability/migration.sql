-- Provider `/models` 声明的真实能力（图片输入 / 推理档位 / 最大输入）。
-- 全部可空：null = Provider 未声明（未知）→ 调用方 fail-closed，绝不当作支持。
ALTER TABLE "ai_provider_models" ADD COLUMN "supports_image_input" BOOLEAN;
ALTER TABLE "ai_provider_models" ADD COLUMN "reasoning_efforts" TEXT;
ALTER TABLE "ai_provider_models" ADD COLUMN "supports_reasoning" BOOLEAN;
ALTER TABLE "ai_provider_models" ADD COLUMN "max_input_tokens" INTEGER;
