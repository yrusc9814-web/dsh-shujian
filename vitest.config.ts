import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/.claude/worktrees/**', '**/work/**'],
    // AI 助手相关测试每个用例都建独立 temp SQLite 并跑一次 `prisma migrate deploy`（execFileSync），
    // 且每个用例各自 spawn Prisma 引擎；负载下首个用例的引擎冷启动实测可达 ~27s（OS 缓存冷 +
    // Defender 扫描），超过默认/20s 上限 → 假阴性。60s 只放宽基础设施耐心上限，不是任何断言；
    // race 正确性由 barrier 型确定性测试证明（turn-ownership / multi-conversation ×10 全绿），
    // 绝不依赖任何时长；用例内的真实超时（如 abort 竞速 <2s）仍由各自的显式 timeout/assert 约束。
    testTimeout: 60_000,
  },
});
