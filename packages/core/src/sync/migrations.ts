/**
 * 本地 SQLite 迁移框架（VAN-233）。
 *
 * 用途：
 * - 定义迁移条目、执行器适配器接口与校验 / 执行纯逻辑；
 * - 版本号严格从 1 起连续递增；执行时逐个迁移包一个事务，
 *   事务内先顺序执行语句、再写入 schema 版本。
 *
 * 约束：
 * - 本模块不直接依赖任何 SQLite 实现（better-sqlite3 / expo-sqlite 等），
 *   通过 `SqliteMigrationRunnerAdapter` 注入，保持平台无关；
 * - 不触碰 Node 专属 API。
 */

/** 单条迁移：目标版本、人类可读名称与顺序执行的 SQL 语句列表。 */
export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

/** SQLite 执行器适配器：由宿主平台（Node / Expo 等）提供具体实现。 */
export interface SqliteMigrationRunnerAdapter {
  /** 读取当前 user_version（必须为 >= 0 的整数）。 */
  getSchemaVersion(): Promise<number>;
  /** 在事务中执行异步工作；抛错时由实现负责回滚。 */
  transaction<T>(work: () => Promise<T>): Promise<T>;
  /** 执行一条不返回结果的语句。 */
  run(statement: string): Promise<void>;
  /** 写入 user_version。 */
  setSchemaVersion(version: number): Promise<void>;
}

/**
 * 校验迁移表：
 * - 版本必须严格为 1,2,3,... 连续（从 1 起，不跳号，不重复）；
 * - name trim 后非空；
 * - statements 必须非空数组，且每条 trim 后非空；
 * - 空数组合法（vacuous，无事可做）。
 * 任一条不满足 => 抛 Error（message 指明原因）。
 */
export function validateMigrations(migrations: readonly SqliteMigration[]): void {
  for (let i = 0; i < migrations.length; i += 1) {
    // 循环条件已保证 i 在界内。
    const migration = migrations[i]!;
    const indexSuffix = `第 ${i + 1} 个迁移`;
    if (migration.version !== i + 1) {
      throw new Error(
        `${indexSuffix}（name='${migration.name}'）版本必须是 ${i + 1}（版本必须从 1 起连续、不跳号、不重复），实际为 ${migration.version}`,
      );
    }
    if (migration.name.trim().length === 0) {
      throw new Error(`${indexSuffix}（version=${migration.version}）name trim 后不能为空`);
    }
    if (migration.statements.length === 0) {
      throw new Error(`${indexSuffix}（version=${migration.version}）statements 不能为空数组`);
    }
    for (let j = 0; j < migration.statements.length; j += 1) {
      // 循环条件已保证 j 在界内。
      if (migration.statements[j]!.trim().length === 0) {
        throw new Error(
          `${indexSuffix}（version=${migration.version}）第 ${j + 1} 条语句 trim 后不能为空`,
        );
      }
    }
  }
}

/** 迁移执行结果：起始版本、目标版本与实际应用的版本列表（升序）。 */
export interface SqliteMigrationRunResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly appliedVersions: readonly number[];
}

/**
 * 执行迁移（幂等）：
 * 1. validateMigrations；
 * 2. 读取当前版本（非整数或 < 0 => Error）；
 * 3. 降级检测：current > 最大迁移版本 => 抛 Error（拒绝运行）；
 * 4. 仅执行 version > current 的迁移，升序；每个迁移一个事务：
 *    语句顺序执行后 setSchemaVersion(version)；任一语句抛错 =>
 *    事务回滚、版本不写、错误原样抛出，后续迁移不执行；
 * 5. 无待执行迁移 => 不开启事务，appliedVersions 为空。
 */
export async function runSqliteMigrations(
  adapter: SqliteMigrationRunnerAdapter,
  migrations: readonly SqliteMigration[],
): Promise<SqliteMigrationRunResult> {
  validateMigrations(migrations);

  const current = await adapter.getSchemaVersion();
  if (!Number.isInteger(current) || current < 0) {
    throw new Error(`当前 schema 版本非法：${String(current)}（必须为 >= 0 的整数）`);
  }

  const maxVersion = migrations.length;
  if (current > maxVersion) {
    throw new Error(
      `拒绝降级：当前 schema 版本 ${current} 高于最高可用迁移版本 ${maxVersion}`,
    );
  }

  const appliedVersions: number[] = [];
  for (let i = current; i < migrations.length; i += 1) {
    const migration = migrations[i]!;
    await adapter.transaction(async () => {
      for (const statement of migration.statements) {
        await adapter.run(statement);
      }
      await adapter.setSchemaVersion(migration.version);
    });
    appliedVersions.push(migration.version);
  }

  return {
    fromVersion: current,
    toVersion: appliedVersions.length > 0 ? appliedVersions[appliedVersions.length - 1]! : current,
    appliedVersions,
  };
}
