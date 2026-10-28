/**
 * 项目根目录的单一解析实现（source 与 compiled 同一语义）。
 *
 * 背景：配置默认值（.env / prisma schema / 凭据文件 / 导入目录）必须以「真实仓库根」为基准，
 * 与进程 cwd 无关；且源码 `backend/src/` 与编译产物 `dist/backend/src/` 距根目录的深度不同，
 * 不能写死 `../../` 层数。这里从本模块 import.meta.url 出发逐级向上，找「同时存在
 * package.json 与 prisma/schema.prisma」的目录，不依赖包名（package name 可能后续批次改名）。
 *
 * 安全语义：任意 cwd 启动（含在外项目/临时目录内）都解析到同一个真实仓库根，绝不误读
 * cwd 里的同名外项目。
 */
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let cachedProjectRoot: string | null = null;

/** 从 startDir（默认本模块所在目录）向上定位仓库根；找不到即抛错（fail fast，不猜 cwd）。 */
export function findProjectRoot(startDir: string = dirname(fileURLToPath(import.meta.url))): string {
  let current = startDir;
  for (;;) {
    if (existsSync(join(current, 'package.json')) && existsSync(join(current, 'prisma', 'schema.prisma'))) return current;
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(`无法从 ${startDir} 向上定位项目根（需要同时存在 package.json 与 prisma/schema.prisma）`);
    }
    current = parent;
  }
}

/** 进程内缓存的仓库根（模块位置不变，解析结果不变）。 */
export function projectRoot(): string {
  if (cachedProjectRoot === null) cachedProjectRoot = findProjectRoot();
  return cachedProjectRoot;
}
