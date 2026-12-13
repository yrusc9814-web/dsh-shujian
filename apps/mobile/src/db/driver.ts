/**
 * 本地 SQLite 驱动抽象（VAN-239）。
 *
 * 设计目标：
 * - 纯 TypeScript、零 `expo-sqlite` 与零 Node 导入，保证 `tsc --noEmit`
 *   在 Expo 的 tsconfig 下 100% 干净，也让真机与 Node 集成测试可以运行
 *   同一套业务代码；
 * - 事务内所有 SQL 必须通过 `withTransaction` 回调传入的 `tx` 执行，
 *   驱动层用单连接串行队列 + `BEGIN IMMEDIATE` / `SAVEPOINT` 保证
 *   跨 `expo-sqlite` 与 `node:sqlite` 完全同构、且可安全嵌套；
 * - 绑定值只允许 `string | number | null`（SQLite 原生三态），布尔一律
 *   在写入前显式转成 0 / 1，避免不同驱动的布尔绑定差异。
 */

/** SQLite 可绑定标量：文本 / 数值 / NULL。 */
export type SqliteBindValue = string | number | null;

/** `INSERT` / `UPDATE` / `DELETE` 的执行结果。 */
export interface SqliteRunResult {
  readonly changes: number;
  readonly lastInsertRowId: number;
}

/**
 * 事务执行器：`withTransaction` 回调内唯一合法的 SQL 入口。
 *
 * 同一事务内多次调用共享同一条连接与同一把事务锁，绝不与其他事务交错。
 */
export interface SqliteTransactionExecutor {
  /** 执行一段（可含多条语句的）SQL；不接受绑定参数。 */
  exec(sql: string): Promise<void>;
  /** 执行单条带参数语句。 */
  run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult>;
  /** 读取首行；无结果返回 `null`。 */
  getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null>;
  /** 读取全部行；无结果返回空数组。 */
  getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]>;
}

/** 完整驱动：事务执行器 + 串行事务 + 关闭。 */
export interface SqliteDriver extends SqliteTransactionExecutor {
  /**
   * 在串行事务中执行异步工作。
   *
   * - 顶层：`BEGIN IMMEDIATE` → `work(tx)` → `COMMIT`；
   * - `work` 抛错：`ROLLBACK` 后原样重抛错误；
   * - 嵌套：自动改用 `SAVEPOINT sp_n` / `RELEASE` / `ROLLBACK TO`；
   * - 事务进行中调用驱动顶层 `run` / `getAll` 等会抛
   *   `SqliteTransactionScopeError`（避免把外部写入混进当前事务），
   *   事务内请一律使用回调参数 `tx`。
   */
  withTransaction<T>(work: (tx: SqliteTransactionExecutor) => Promise<T>): Promise<T>;
  /** 关闭连接；等待队列中已排队的操作完成。 */
  close(): Promise<void>;
}

/**
 * 底层连接原语：由宿主实现（expo 原生 / Node `node:sqlite`）。
 *
 * 驱动合成器负责串行化与事务边界；原语层只做「单次调用」。
 */
export interface SqliteRawConnection {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult>;
  getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null>;
  getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]>;
  close(): Promise<void>;
}

/** 事务作用域误用：在事务内绕过 `tx` 调用驱动顶层方法。 */
export class SqliteTransactionScopeError extends Error {
  constructor(method: string) {
    super(
      `事务进行中禁止调用 driver.${method}()：请使用 withTransaction 回调传入的 tx 执行 SQL，避免并发写入混入当前事务`,
    );
    this.name = 'SqliteTransactionScopeError';
  }
}
