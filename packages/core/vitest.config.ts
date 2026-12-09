import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // 显式 include 会把 copy 目录下的全部源码纳入统计（即使个别文件未被测试直接导入），
      // 因此 100% 阈值是真实的全量覆盖率要求，而不是只覆盖被测到的那部分文件。
      include: ['src/copy/**/*.ts'],
      exclude: [
        // 纯 re-export 桶文件不含可执行语句，纳入统计只会显示 0% 噪音。
        'src/copy/index.ts',
        'src/copy/**/__tests__/**',
      ],
      reporter: ['text'],
      thresholds: {
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
    },
  },
});
