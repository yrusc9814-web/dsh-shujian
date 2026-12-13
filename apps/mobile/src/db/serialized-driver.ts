/**
 * 串行化 SQLite 驱动合成器（VAN-239）。
 *
 * 把宿主提供的「单次调用」原语（expo-sqlite / node:sqlite）合成为：
 * - 连接级串行队列：所有顶层操作按调用顺序逐个执行，杜绝并发事务交错；
 * - `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` 顶层事务；
 * - 嵌套事务自动降级为 `SAVEPOINT sp_n` / `RELEASE` / `ROLLBACK TO`；
 * - 事务进行中禁止绕过 `tx` 调用驱动顶层方法（`SqliteTransactionScopeError`），
 *   避免外部写入被静默混入当前事务。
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

/** 当前活动事务标记：id 用于校验 tx 作用域，savepointCounter 生成唯一名。 */
interface ActiveTransaction {
  readonly id: number;
  savepointCounter: number;
}

/**
 * 用宿主原语构造串行化驱动。
 *
 * 约束：同一个 `SqliteRawConnection` 只应交给一个驱动实例；驱动不负责
 * PRAGMA 初始化（WAL / foreign_keys 等由各宿主 opener 在构造前完成）。
 */
export function createSerializedDriver(raw: SqliteRawConnection): SqliteDriver {
  return new SerializedSqliteDriver(raw);
}

class SerializedSqliteDriver implements SqliteDriver {
  private readonly raw: SqliteRawConnection;
  /** 队列尾：永远是一个已收敛（fulfilled）的 Promise，保证后续任务继续执行。 */
  private queueTail: Promise<void> = Promise.resolve();
  private active: ActiveTransaction | null = null;
  private nextTransactionId = 1;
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

  private rejectInsideTransaction(method: string): Promise<never> {
    return Promise.reject(new SqliteTransactionScopeError(method));
  }

  private createExecutor(transactionId: number): SqliteTransactionExecutor {
    const driver = this;
    const guard = (method: string): void => {
      if (driver.active === null || driver.active.id !== transactionId) {
        throw new SqliteTransactionScopeError(method);
      }
    };
    return {
      async exec(sql: string): Promise<void> {
        guard('tx.exec');
        await driver.raw.exec(sql);
      },
      async run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
        guard('tx.run');
        return driver.raw.run(sql, params);
      },
      async getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null> {
        guard('tx.getFirst');
        return driver.raw.getFirst<T>(sql, params);
      },
      async getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]> {
        guard('tx.getAll');
        return driver.raw.getAll<T>(sql, params);
      },
    };
  }

  async exec(sql: string): Promise<void> {
    if (this.active !== null) {
      throw new SqliteTransactionScopeError('exec');
    }
    await this.enqueue(() => this.raw.exec(sql));
  }

  async run(sql: string, params?: readonly SqliteBindValue[]): Promise<SqliteRunResult> {
    if (this.active !== null) {
      return this.rejectInsideTransaction('run');
    }
    return this.enqueue(() => this.raw.run(sql, params));
  }

  async getFirst<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T | null> {
    if (this.active !== null) {
      return this.rejectInsideTransaction('getFirst');
    }
    return this.enqueue(() => this.raw.getFirst<T>(sql, params));
  }

  async getAll<T>(sql: string, params?: readonly SqliteBindValue[]): Promise<T[]> {
    if (this.active !== null) {
      return this.rejectInsideTransaction('getAll');
    }
    return this.enqueue(() => this.raw.getAll<T>(sql, params));
  }

  async withTransaction<T>(
    work: (tx: SqliteTransactionExecutor) => Promise<T>,
  ): Promise<T> {
    if (this.closed) {
      throw new Error('数据库连接已关闭，不能开启事务');
    }
    const active = this.active;
    if (active !== null) {
      // 同一连接上的嵌套调用：立即用 SAVEPOINT 在当前事务内执行。
      // 这样既不会排队自锁，也不会触发 SQLite 的
      // "cannot start a transaction within a transaction"。
      return this.withSavepoint(active, work);
    }
    return this.enqueue(async () => {
      const transaction: ActiveTransaction = {
        id: this.nextTransactionId,
        savepointCounter: 0,
      };
      this.nextTransactionId += 1;
      await this.raw.exec('BEGIN IMMEDIATE;');
      this.active = transaction;
      const executor = this.createExecutor(transaction.id);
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
        this.active = null;
      }
    });
  }

  /** 在当前事务内开一个 savepoint，失败时回滚到该点并原样重抛。 */
  private async withSavepoint<T>(
    active: ActiveTransaction,
    work: (tx: SqliteTransactionExecutor) => Promise<T>,
  ): Promise<T> {
    active.savepointCounter += 1;
    const name = `sp_${active.savepointCounter}`;
    const executor = this.createExecutor(active.id);
    await this.raw.exec(`SAVEPOINT ${name};`);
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
    }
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
