/**
 * 内置示范书包清单（VAN-239）。
 *
 * Metro 支持 JSON 静态导入：3 本书包直接编译进 bundle，冷启导入无需
 * 文件系统读取，断网也能秒级完成首启预置。
 *
 * 注意：这里不把 JSON 断言成 `BookPack`，而是以 `unknown` 交给
 * `upsertBookPack` 内部的 `parseAndNormalizeBookPack` 做严格校验——
 * 书包是外部输入，绝不能靠类型断言跳过运行时校验。
 */
import beiYingPack from '../../assets/demo-books/bei-ying-san-wen.glint.json';
import shanYuePack from '../../assets/demo-books/shan-yue-ji.glint.json';
import zhuDongPack from '../../assets/demo-books/zhu-dong-yue-du.glint.json';

/** 当前示范书包种子版本（内容升级时递增，触发幂等重导入）。 */
export const DEMO_BOOK_SEED_VERSION = 'v1';

/** 3 本示范书包（原始 JSON，待 `parseAndNormalizeBookPack` 校验）。 */
export const DEMO_BOOK_PACKS: readonly unknown[] = [shanYuePack, beiYingPack, zhuDongPack];

/** 示范书包的 `packId` 白名单（诊断与测试断言用）。 */
export const DEMO_BOOK_PACK_IDS = [
  'demo-shan-yue-ji',
  'demo-bei-ying',
  'demo-active-reading',
] as const;
