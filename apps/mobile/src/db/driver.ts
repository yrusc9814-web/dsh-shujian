/**
 * 本地 SQLite 驱动抽象（VAN-239 / M3.5-A）。
 *
 * 设计目标：
 * - 纯 TypeScript、零 `expo-sqlite` 与零 Node 导入，保证 `tsc --noEmit`
 *   在 Expo 的 tsconfig 下 100% 干净，也让真机与 Node 集成测试可以运行
 *   同一套业务代码；
 * - 事务内所有 SQL 必须通过 `withTransaction` / `withSavepoint` 回调传入的
 *   `tx` 执行，驱动层用单连接 FIFO 串行队列 + `BEGIN IMMEDIATE` /
 *   `SAVEPOINT` 保证跨 `expo-sqlite` 与 `node:sqlite` 完全同构、且可安全嵌套；
 * - 顶层方法（`exec` / `run` / `getFirst` / `getAll` / `withTransaction`）
 *   **无条件**排进同一条 FIFO 队列：并发独立读写安静等待当前顶层事务
 *   `COMMIT` / `ROLLBACK` 之后执行，既不会被塞进别人的 savepoint，也不会
 *   因「事务进行中」被无故打崩；
 * - 真正的嵌套事务**只能**显式调用 `tx.withSavepoint(...)`；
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
 * 事务执行器：事务（或 savepoint）作用域内唯一合法的 SQL 入口。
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
  /**
   * 在当前事务内显式开一个 `SAVEPOINT` 子作用域（唯一合法的嵌套事务入口）。
   *
   * - 正常结束：`RELEASE`，改动并入外层事务；
   * - 抛错：`ROLLBACK TO` + `RELEASE`，只撤销本 savepoint 内的改动并原样重抛；
   * - 同一事务上并发调用多次时，按该事务内部的 FIFO 逐一串行执行；
   * - 过期 `tx`（事务已提交 / 回滚）调用会抛 `SqliteTransactionScopeError`；
   * - 内层 savepoint 尚未结束时，外层 `tx` 裸跑 SQL 会抛
   *   `SqliteTransactionScopeError`（禁止越级插队）。
   */
  withSavepoint<T>(work: (tx: SqliteTransactionExecutor) => Promise<T>): Promise<T>;
}

/** 完整驱动：事务执行器 + 串行事务 + 关闭。 */
export interface SqliteDriver extends SqliteTransactionExecutor {
  /**
   * 在串行事务中执行异步工作（永远排在同一条 FIFO 队列上）。
   *
   * - 顶层：排队 → `BEGIN IMMEDIATE` → `work(tx)` → `COMMIT`；
   * - `work` 抛错：`ROLLBACK` 后原样重抛错误；
   * - 事务进行中由别处并发调用的 `driver.withTransaction` **不会**降级成
   *   别人的 savepoint，而是安静排队，等当前事务 `COMMIT` / `ROLLBACK`
   *   之后独立开启自己的 `BEGIN IMMEDIATE`；
   * - 需要嵌套语义时请显式使用回调参数 `tx.withSavepoint(...)`。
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

/**
 * 事务作用域误用：过期 `tx` 仍在写，或外层 `tx` 越过未结束的 savepoint 插队。
 *
 * 注意：并发独立读写**不会**再触发本错误（它们排在 FIFO 队列里安静等待）；
 * 本错误只用于真正的「作用域越权」。
 */
export class SqliteTransactionScopeError extends Error {
  constructor(method: string) {
    super(
      `${method} 已超出当前事务作用域：事务已提交/回滚的 tx 不可再用；内层 savepoint 未结束前外层 tx 也不得越级执行 SQL`,
    );
    this.name = 'SqliteTransactionScopeError';
  }
}
