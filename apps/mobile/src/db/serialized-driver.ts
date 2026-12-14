/**
 * 串行化 SQLite 驱动合成器（VAN-239 / M3.5-A）。
 *
 * 把宿主提供的「单次调用」原语（expo-sqlite / node:sqlite）合成为：
 * - **顶层 FIFO 串行队列**：`withTransaction` / `exec` / `run` / `getFirst` /
 *   `getAll` 一律无条件入队，按调用顺序逐个执行。单连接异步环境下，组件 B
 *   在事务 A 执行期间发起的独立写事务会安静排在 A 的 `COMMIT` / `ROLLBACK`
 *   之后独立开启，绝不串进 A 的 savepoint；组件 C 的独立只读查询同样排队，
 *   不再因「事务进行中」被打崩；
 * - **显式 savepoint 嵌套**：唯一合法的嵌套入口是 `tx.withSavepoint(...)`，
 *   事务内维护作用域栈，`RELEASE` / `ROLLBACK TO` 后弹栈；
 * - **作用域守卫**：过期 `tx`（事务已提交 / 回滚）调用任何方法（含
 *   `withSavepoint`）抛 `SqliteTransactionScopeError`；内层 savepoint 未结束
 *   前外层 `tx` 越级裸跑 SQL 同样抛错；
 * - **同一事务内 savepoint 串行**：并发调用 `tx.withSavepoint` 时按到达顺序
 *   逐个执行，栈结构始终严格嵌套。
 *
 * 平台无关：只依赖 `./driver` 的纯类型接口。
 */
import {
  SqliteTransactionScopeError,
  type SqliteBindValue,
  type SqliteDriver,
  type SqliteRawConnection,
  type SqliteRunResult,
  type SqliteTransactionExecutor,
} from './driver';

/** 事务内的一个作用域：root（顶层事务）或某个 savepoint。 */
interface ActiveScope {
  /** 事务内唯一的作用域 id（root 固定为 0）。 */
  readonly id: number;
  /** savepoint 名称；root 为 null。 */
  readonly savepointName: string | null;
  /**
   * 本作用域「子 savepoint」的串行队列尾。
   *
   * 同一父作用域上并发发起的多个 `withSavepoint` 必须逐个串行，才能保证
   * SQLite 的 savepoint 栈严格嵌套；而更深一层的 savepoint 挂在子作用域自己的
   * 队列上，因此三层嵌套不会互相等待（避免自锁）。
   */
  childTail: Promise<void>;
  /** 该作用域是否已结束（RELEASE / ROLLBACK TO 完成）。 */
  finished: boolean;
}

/** 当前活动事务：作用域栈 + 结束标记。 */
interface ActiveTransaction {
  readonly id: number;
  /** 作用域栈：下标 0 恒为 root，栈顶为当前唯一可写作用域。 */
  readonly scopes: ActiveScope[];
  /** 本事务内已分配的 savepoint 序号。 */
  savepointCounter: number;
  /** 事务已 COMMIT / ROLLBACK（或正在收尾）后置位，用于 staleTx 判定。 */
  ended: boolean;
}

/**
 * 用宿主原语构造串行化驱动。
 *
 * 约束：同一个 `SqliteRawConnection` 只应交给一个驱动实例；驱动不负责
 * PRAGMA 初始化（WAL / synchronous / foreign_keys 等由各宿主 opener 在
 * 构造前完成，并在构造前读回校验）。
 */
export function createSerializedDriver(raw: SqliteRawConnection): SqliteDriver {
  return new SerializedSqliteDriver(raw);
}

class SerializedSqliteDriver implements SqliteDriver {
  private readonly raw: SqliteRawConnection;
  /** 队列尾：永远是一个已收敛（fulfilled）的 Promise，保证后续任务继续执行。 */
  private queueTail: Promise<void> = Promise.resolve();
  /** 仅在顶层事务执行期间非 null；顶层方法不再据此拒绝或降级调用。 */
  private active: ActiveTransaction | null = null;
  private nextTransactionId = 1;
  private nextScopeId = 1;
  private closed = false;

  constructor(raw: SqliteRawConnection) {
    this.raw = raw;
  }

  /** 追加一个串行任务；前一个任务失败不会阻断后续任务。 */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('数据库连接已关闭，不能继续执行 SQL'));
    }
    const run = this.queueTail.then(job, job);
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 作用域守卫。
   *
   * ① 事务必须仍是当前活动事务且未结束（过期 tx 一律拒绝）；
   * ② 当前执行器必须是栈顶作用域（内层 savepoint 未结束前外层不得越级）。
   */
  private assertScope(
    transaction: ActiveTransaction,
    scope: ActiveScope,
    method: string,
  ): void {
    if (this.active !== transaction || transaction.ended || scope.finished) {
      throw new SqliteTransactionScopeError(method);
    }
    const top = transaction.scopes[transaction.scopes.length - 1];
    if (top === undefined || top.id !== scope.id) {
      throw new SqliteTransactionScopeError(method);
    }
  }

  /** 为一个作用域创建执行器（tx / innerTx 都是本类型）。 */
  private createExecutor(
    transaction: ActiveTransaction,
    scope: ActiveScope,
  ): SqliteTransactionExecutor {
    const driver = this;
    return {
      async exec(sql: string): Promise<void> {
        driver.assertScope(transaction, scope, 'tx.exec');
        await driver.raw.exec(sql);
      },
      async run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
        driver.assertScope(transaction, scope, 'tx.run');
        return driver.raw.run(sql, params);
      },
      async getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null> {
        driver.assertScope(transaction, scope, 'tx.getFirst');
        return driver.raw.getFirst<T>(sql, params);
      },
      async getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]> {
        driver.assertScope(transaction, scope, 'tx.getAll');
        return driver.raw.getAll<T>(sql, params);
      },
      async withSavepoint<T>(work: (tx: SqliteTransactionExecutor) => Promise<T>): Promise<T> {
        // 入队前先同步校验 staleTx：过期句柄即使 savepoint 也能立刻拒绝。
        driver.assertScope(transaction, scope, 'tx.withSavepoint');
        return driver.runSavepoint(transaction, scope, work);
      },
    };
  }

  /**
   * 在本事务的 savepoint 串行队列上跑一个 savepoint。
   *
   * 排队保证同一事务上的多个 savepoint 严格按到达顺序嵌套；
   * 执行时再复核一次作用域（排队期间事务可能已结束 / 父作用域已释放）。
   */
  private runSavepoint<T>(
    transaction: ActiveTransaction,
    parent: ActiveScope,
    work: (tx: SqliteTransactionExecutor) => Promise<T>,
  ): Promise<T> {
    const job = async (): Promise<T> => {
      if (this.active !== transaction || transaction.ended || parent.finished) {
        throw new SqliteTransactionScopeError('tx.withSavepoint');
      }
      transaction.savepointCounter += 1;
      const name = `sp_${transaction.savepointCounter}`;
      const scope: ActiveScope = {
        id: this.nextScopeId,
        savepointName: name,
        childTail: Promise.resolve(),
        finished: false,
      };
      this.nextScopeId += 1;
      await this.raw.exec(`SAVEPOINT ${name};`);
      transaction.scopes.push(scope);
      const executor = this.createExecutor(transaction, scope);
      try {
        const result = await work(executor);
        await this.raw.exec(`RELEASE ${name};`);
        return result;
      } catch (error) {
        try {
          await this.raw.exec(`ROLLBACK TO ${name};`);
          await this.raw.exec(`RELEASE ${name};`);
        } catch {
          // 回滚失败时保留原始错误；外层事务的 catch 会再尝试整体 ROLLBACK。
        }
        throw error;
      } finally {
        scope.finished = true;
        // 栈顶必然是本作用域（守卫保证无人插队），但防御性按 id 定位移除。
        const index = transaction.scopes.lastIndexOf(scope);
        if (index >= 0) {
          transaction.scopes.splice(index, 1);
        }
      }
    };
    // 只在「同一父作用域」上串行：更深层的 savepoint 走子作用域自己的队列。
    const run = parent.childTail.then(job, job);
    parent.childTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async exec(sql: string): Promise<void> {
    await this.enqueue(() => this.raw.exec(sql));
  }

  async run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
    return this.enqueue(() => this.raw.run(sql, params));
  }

  async getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null> {
    return this.enqueue(() => this.raw.getFirst<T>(sql, params));
  }

  async getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]> {
    return this.enqueue(() => this.raw.getAll<T>(sql, params));
  }

  /**
   * 顶层驱动上的 `withSavepoint`：没有外层事务可依附，等价于开启一个新的
   * 顶层事务（与 `withTransaction` 同一 FIFO 队列、同一语义）。
   *
   * 业务代码只有在拿到 `tx` 时才应该调用 `withSavepoint`（那是真正的嵌套）；
   * 这里保留实现是为了让 `SqliteDriver` 能直接满足
   * `SqliteTransactionExecutor` 接口，绝不静默降级到别人的事务里。
   */
  async withSavepoint<T>(work: (tx: SqliteTransactionExecutor) => Promise<T>): Promise<T> {
    return this.withTransaction(work);
  }

  async withTransaction<T>(
    work: (tx: SqliteTransactionExecutor) => Promise<T>,
  ): Promise<T> {
    if (this.closed) {
      throw new Error('数据库连接已关闭，不能开启事务');
    }
    // 无条件排队：并发独立读写一律等前一个顶层事务 COMMIT / ROLLBACK 后执行。
    return this.enqueue(async () => {
      const rootScope: ActiveScope = {
        id: 0,
        savepointName: null,
        childTail: Promise.resolve(),
        finished: false,
      };
      const transaction: ActiveTransaction = {
        id: this.nextTransactionId,
        scopes: [rootScope],
        savepointCounter: 0,
        ended: false,
      };
      this.nextTransactionId += 1;
      await this.raw.exec('BEGIN IMMEDIATE;');
      this.active = transaction;
      const executor = this.createExecutor(transaction, rootScope);
      try {
        const result = await work(executor);
        await this.raw.exec('COMMIT;');
        return result;
      } catch (error) {
        try {
          await this.raw.exec('ROLLBACK;');
        } catch {
          // SQLite 可能已因严重错误自动回滚；保留原始错误向上抛。
        }
        throw error;
      } finally {
        transaction.ended = true;
        rootScope.finished = true;
        this.active = null;
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    // `queueTail` 是已收敛的 Promise（enqueue 内已吞掉失败），
    // 因此这里只需等待当前队列排空，再关闭连接。
    await this.queueTail;
    await this.raw.close();
  }
}
