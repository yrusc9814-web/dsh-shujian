/**
 * Lightweight D1Database test stub (T-M4-B1).
 *
 * Built on the Node 24 built-in `node:sqlite` module (fetched at runtime via
 * `process.getBuiltinModule` so no npm dependency is required). Backed by
 * `:memory:` or a real SQLite file path (the wrangler integration test reuses
 * the local D1 database file produced by wrangler).
 *
 * Behaviour aligned with Cloudflare D1:
 * - `prepare(sql)` returns a statement supporting chained `.bind(...)`;
 *   `.bind()` returns a NEW object and never mutates the original (safe under
 *   concurrency and statement reuse);
 * - `run()` -> `{ success, meta: { changes, last_row_id, ... }, results: [] }`
 * - `all()` -> `{ success, results, meta }`; `first(colName?)` -> row or null
 * - `batch(stmts)` wraps all statements in an explicit transaction; any error
 *   rolls back and propagates; returns per-statement D1 result objects;
 * - parameter normalization: `undefined` -> null, boolean -> 1/0,
 *   BigInt -> number;
 * - `UPDATE ... RETURNING` style statements work via the row-stepping path.
 */

const WRITE_VERBS = new Set(['INSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'REPLACE', 'VACUUM', 'ANALYZE', 'REINDEX']);

function isWriteSql(sql) {
  const trimmed = sql.trim().replace(/^\(+/, '').toUpperCase();
  if (trimmed.startsWith('WITH')) return true;
  const verb = trimmed.split(/\s+/)[0] ?? '';
  return WRITE_VERBS.has(verb);
}

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') return Number(value);
  return value;
}

function normalizeRow(row) {
  if (row === null || row === undefined) return null;
  const out = {};
  for (const key of Object.keys(row)) {
    const value = row[key];
    out[key] = typeof value === 'bigint' ? Number(value) : value;
  }
  return out;
}

function collectRows(stmt) {
  // node:sqlite statements expose .all() (and .get()); there is no .step().
  const rows = stmt.all();
  return rows.map(normalizeRow);
}

function columnNamesOf(stmt) {
  try {
    const columns = stmt.columns();
    if (Array.isArray(columns) && columns.length > 0) {
      return columns.map((column) => column.name);
    }
  } catch {
    // fall through to dynamic collection
  }
  return null;
}

const ROWS_RETURNED_RE = /returns? (?:data|rows)|statement returns rows/i;

/** Single prepared statement; `.bind()` clones so the original stays clean. */
class StubStatement {
  constructor(db, sql, params = []) {
    this._db = db;
    this._sql = sql;
    this._params = params;
  }

  bind(...params) {
    return new StubStatement(this._db, this._sql, params.map(normalizeParam));
  }

  _execute() {
    const sqlite = this._db._sqlite;
    const stmt = sqlite.prepare(this._sql);
    try {
      const declaredColumns = columnNamesOf(stmt);
      const writeLike = isWriteSql(this._sql);
      let rows = [];
      let changes = 0;
      let lastInsertRowid = 0;

      if (writeLike) {
        try {
          const result = this._params.length > 0 ? stmt.run(...this._params) : stmt.run();
          changes = Number(result?.changes ?? 0);
          lastInsertRowid = Number(result?.lastInsertRowid ?? 0);
        } catch (error) {
          // UPDATE/INSERT ... RETURNING: node:sqlite refuses `.run()` on
          // statements that return rows; fall back to the read path below.
          if (ROWS_RETURNED_RE.test(String(error?.message ?? error))) {
            rows = this._params.length > 0 ? stmt.all(...this._params).map(normalizeRow) : stmt.all().map(normalizeRow);
          } else {
            throw error;
          }
        }
      }
      if (rows.length === 0 && !writeLike) {
        rows = this._params.length > 0 ? stmt.all(...this._params).map(normalizeRow) : stmt.all().map(normalizeRow);
      }
      return { rows, changes, lastInsertRowid, declaredColumns };
    } finally {
      try {
        stmt.close();
      } catch {
        // ignore double-close
      }
    }
  }

  first(columnName) {
    const { rows } = this._execute();
    if (rows.length === 0) return null;
    const row = rows[0];
    if (columnName !== undefined) {
      return row?.[columnName] ?? null;
    }
    return row;
  }

  all() {
    const { rows, changes } = this._execute();
    return {
      success: true,
      results: rows,
      meta: {
        changes,
        duration: 0,
        rows_read: rows.length,
        rows_written: 0,
        last_row_id: 0,
        size_after: 0,
      },
    };
  }

  run() {
    const { rows, changes, lastInsertRowid } = this._execute();
    return {
      success: true,
      meta: {
        changes,
        last_row_id: lastInsertRowid,
        duration: 0,
        rows_read: rows.length,
        rows_written: changes,
        size_after: 0,
      },
      results: [],
    };
  }
}

/** D1Database test stub. */
export class D1Stub {
  /**
   * @param {string} filePath SQLite file path, or ':memory:' for an in-memory DB.
   * @param {{ migrationSql?: string }} [options] schema SQL applied right after open.
   */
  constructor(filePath, options = {}) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    this._sqlite = new DatabaseSync(filePath);
    if (options.migrationSql !== undefined) {
      this._sqlite.exec(options.migrationSql);
    }
  }

  prepare(sql) {
    return new StubStatement(this, sql);
  }

  async batch(statements) {
    const stmts = [...statements];
    if (stmts.length === 0) return [];
    const sqlite = this._sqlite;
    let committed = false;
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const results = [];
      for (const statement of stmts) {
        const bound = statement instanceof StubStatement ? statement : this.prepare(String(statement));
        const executed = bound._execute();
        const single = {
          success: true,
          meta: {
            changes: executed.changes,
            last_row_id: executed.lastInsertRowid,
            duration: 0,
            rows_read: executed.rows.length,
            rows_written: executed.changes,
            size_after: 0,
          },
          results: executed.declaredColumns !== null && executed.rows.length > 0 ? executed.rows : [],
        };
        results.push(single);
      }
      sqlite.exec('COMMIT');
      committed = true;
      return results;
    } finally {
      if (!committed) {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // nothing to roll back
        }
      }
    }
  }

  /** Raw SQL access (schema setup / verification helpers). */
  exec(sql) {
    this._sqlite.exec(sql);
  }

  /** Direct node:sqlite handle for zero-plaintext assertions. */
  raw() {
    return this._sqlite;
  }

  close() {
    this._sqlite.close();
  }
}
