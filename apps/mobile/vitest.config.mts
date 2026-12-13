import { defineConfig } from 'vitest/config';

/**
 * `@glint/mobile` 集成测试配置（VAN-239）。
 *
 * - 只匹配 `src/**\/__tests__/**\/*.test.ts`：Metro 打包不会包含任何测试文件；
 * - `node:sqlite` 由测试内的 `node-sqlite-driver.ts` 通过
 *   `process.getBuiltinModule` 动态取用，因此 `apps/mobile/tsconfig.json`
 *   无需引入 `@types/node`。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/db/**/*.ts'],
      exclude: ['src/db/**/__tests__/**', 'src/db/index.ts'],
      reporter: ['text'],
    },
  },
});
