import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/__tests__/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      // 显式 include 会把 src 下全部源码纳入统计（即使个别文件未被测试直接导入），
      // 因此阈值是真实的全量覆盖率要求，而不是只覆盖被测到的那部分文件。
      include: ['src/**/*.ts'],
      exclude: [
        // 纯 re-export 桶文件不含可执行语句，纳入统计只会显示 0% 噪音。
        'src/index.ts',
        'src/copy/index.ts',
        'src/book-pack/index.ts',
        'src/evidence/index.ts',
        'src/parser/index.ts',
        // VAN-230 / VAN-233 新增的纯 re-export barrel：无可执行语句，同样排除。
        // 其背后的实现文件（replay / calendar / rules / daily / sprint / events /
        // migrations）全部纳入 100% 覆盖率红线，`src/scoring/index.ts` 也不再豁免。
        'src/srs/index.ts',
        'src/scoring/index.ts',
        'src/sync/index.ts',
        // VAN-231 新增的纯 re-export barrel：同样无可执行语句。
        // 其背后的实现文件（poster/palette、poster/generator）全部纳入 100% 覆盖率红线。
        'src/poster/index.ts',
        // VAN-232 新增的纯 re-export barrel：其背后的实现文件（ai/types、
        // ai/adapters、ai/client）全部纳入 100% 覆盖率红线。
        'src/ai/index.ts',
        'src/**/__tests__/**',
        'src/**/*.d.ts',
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
