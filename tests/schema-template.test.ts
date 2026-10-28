import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSchemaTemplate, copySchemaTemplateTo, schemaTemplateDatabase, validateSchemaTemplate } from './schema-template.js';

const roots: string[] = [];
const root = () => {
  const value = join(tmpdir(), `sheep-schema-template-test-${randomUUID()}`);
  mkdirSync(value, { recursive: true });
  roots.push(value);
  return value;
};

const migrationCli = join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js');
const databaseUrl = (path: string) => `file:${path.replaceAll('\\', '/')}`;
const pathFromDatabaseUrl = (url: string) => decodeURIComponent(url.replace(/^file:\/?/, '').replace(/^\/(?=[A-Za-z]:)/, ''));

function migrationNames(): string[] {
  return readdirSync(join(process.cwd(), 'prisma', 'migrations'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));
}

function migrationRows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare('SELECT migration_name, finished_at, rolled_back_at FROM _prisma_migrations ORDER BY migration_name').all() as Array<{ migration_name: string; finished_at: unknown; rolled_back_at: unknown }>;
  } finally {
    db.close();
  }
}

function runMigrations(path: string) {
  execFileSync(process.execPath, [migrationCli, 'migrate', 'deploy'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: databaseUrl(path) },
    stdio: 'pipe',
  });
}

afterEach(() => {
  for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('schema template cache', () => {
  it('creates a healthy template on first use and can reuse it', () => {
    const first = schemaTemplateDatabase();
    expect(validateSchemaTemplate(first)).toBe(true);
    expect(migrationRows(first).map((row) => row.migration_name)).toEqual(migrationNames());

    const copied = join(root(), 'copied.sqlite');
    copySchemaTemplateTo(copied);
    expect(validateSchemaTemplate(copied)).toBe(true);
  });

  it('rebuilds an existing invalid template instead of reusing it', () => {
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    writeFileSync(finalPath, 'not a sqlite database');

    const rebuilt = buildSchemaTemplate(finalPath);
    expect(rebuilt).toBe(finalPath);
    expect(validateSchemaTemplate(rebuilt)).toBe(true);
    expect(readFileSync(rebuilt).subarray(0, 16).toString('ascii')).toBe('SQLite format 3\u0000');
  });

  it('rejects a SQLite template with incomplete migration metadata', () => {
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    runMigrations(finalPath);
    const db = new DatabaseSync(finalPath);
    try {
      db.prepare('UPDATE _prisma_migrations SET rolled_back_at = ? WHERE migration_name = ?').run(new Date().toISOString(), migrationNames()[0]);
    } finally {
      db.close();
    }
    expect(validateSchemaTemplate(finalPath)).toBe(false);
    const repaired = new DatabaseSync(finalPath);
    try {
      repaired.prepare('UPDATE _prisma_migrations SET rolled_back_at = NULL WHERE migration_name = ?').run(migrationNames()[0]);
      repaired.prepare('DELETE FROM _prisma_migrations WHERE migration_name = ?').run(migrationNames()[0]);
    } finally {
      repaired.close();
    }
    expect(validateSchemaTemplate(finalPath)).toBe(false);
    const rebuilt = buildSchemaTemplate(finalPath);
    expect(validateSchemaTemplate(rebuilt)).toBe(true);
    expect(migrationRows(rebuilt)).toHaveLength(migrationNames().length);
  });

  it('removes staging and SQLite sidecars when migration creation fails', () => {
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    let staging = '';
    expect(() => buildSchemaTemplate(finalPath, {
      runMigrations: (_file, _args, options) => {
        staging = pathFromDatabaseUrl(options.env.DATABASE_URL!);
        writeFileSync(`${staging}-journal`, 'journal');
        writeFileSync(`${staging}-wal`, 'wal');
        writeFileSync(`${staging}-shm`, 'shm');
        throw new Error('migration failed');
      },
    })).toThrow('migration failed');
    expect(existsSync(finalPath)).toBe(false);
    expect(staging).not.toBe('');
    expect(existsSync(staging)).toBe(false);
    expect(existsSync(`${staging}-journal`)).toBe(false);
    expect(existsSync(`${staging}-wal`)).toBe(false);
    expect(existsSync(`${staging}-shm`)).toBe(false);
    expect(readdirSync(workspace)).toEqual([]);
  });

  it('reuses a healthy final after a rename collision and removes this process staging', async () => {
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    const existing = join(workspace, 'existing.sqlite');
    runMigrations(existing);
    const stagedPaths: string[] = [];
    const result = buildSchemaTemplate(finalPath, {
      runMigrations: (_file, _args, options) => {
        const staged = pathFromDatabaseUrl(options.env.DATABASE_URL!);
        stagedPaths.push(staged);
        runMigrations(staged);
        writeFileSync(finalPath, readFileSync(existing));
      },
      renameFile: () => {
        const error = new Error('destination exists') as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      },
    });
    expect(result).toBe(finalPath);
    expect(validateSchemaTemplate(finalPath)).toBe(true);
    expect(stagedPaths).toHaveLength(1);
    expect(existsSync(stagedPaths[0])).toBe(false);
  });

  it('propagates non-collision rename errors and still removes staging', () => {
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    const stagedPaths: string[] = [];
    expect(() => buildSchemaTemplate(finalPath, {
      runMigrations: (_file, _args, options) => {
        const staged = pathFromDatabaseUrl(options.env.DATABASE_URL!);
        stagedPaths.push(staged);
        runMigrations(staged);
      },
      renameFile: () => {
        const error = new Error('permission denied') as NodeJS.ErrnoException;
        error.code = 'EACCES';
        throw error;
      },
    })).toThrow('permission denied');
    expect(existsSync(finalPath)).toBe(false);
    expect(stagedPaths).toHaveLength(1);
    expect(existsSync(stagedPaths[0])).toBe(false);
  });

  it('rejects malformed finished_at and rebuilds such a template', () => {
    // MINOR-1：只判断 finished_at != null 时，损坏的时间值会被当成健康模板。
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    runMigrations(finalPath);
    const first = migrationNames()[0];

    const broken = new DatabaseSync(finalPath);
    try {
      broken.prepare('UPDATE _prisma_migrations SET finished_at = ? WHERE migration_name = ?').run('not-a-valid-timestamp', first);
    } finally {
      broken.close();
    }
    expect(validateSchemaTemplate(finalPath)).toBe(false);

    // 时间列的其他非法形状同样无效（0 / 未来时间 / 非时间字符串）。
    const invalidValues: unknown[] = [0, Date.now() + 30 * 24 * 60 * 60 * 1000, 'yesterday-ish', '', null];
    for (const value of invalidValues) {
      const db = new DatabaseSync(finalPath);
      try {
        db.prepare('UPDATE _prisma_migrations SET finished_at = ? WHERE migration_name = ?').run(value as never, first);
      } finally {
        db.close();
      }
      expect(validateSchemaTemplate(finalPath)).toBe(false);
    }

    // 合法但不同形状的真实时间点仍然有效（epoch 整数 / ISO 字符串），不做过度收紧。
    for (const value of [Date.now() - 60_000, new Date(Date.now() - 60_000).toISOString()]) {
      const db = new DatabaseSync(finalPath);
      try {
        db.prepare('UPDATE _prisma_migrations SET finished_at = ? WHERE migration_name = ?').run(value as never, first);
      } finally {
        db.close();
      }
      expect(validateSchemaTemplate(finalPath)).toBe(true);
    }

    // 损坏时间值的模板必须被重建（而不是复用），重建后所有 finished_at 有效。
    const corrupted = new DatabaseSync(finalPath);
    try {
      corrupted.prepare('UPDATE _prisma_migrations SET finished_at = ? WHERE migration_name = ?').run('not-a-valid-timestamp', first);
    } finally {
      corrupted.close();
    }
    const rebuilt = buildSchemaTemplate(finalPath);
    expect(validateSchemaTemplate(rebuilt)).toBe(true);
    expect(migrationRows(rebuilt).every((row) => Number.isFinite(Number(row.finished_at)) && Number(row.finished_at) > 0)).toBe(true);
  });

  it('keeps the core failure when staging cleanup fails with EPERM, and still tries every sidecar', () => {
    // MINOR-2：cleanup 异常不得覆盖核心异常（Windows 短暂锁定 → EPERM 是真实可复现场景）。
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    const attempted: string[] = [];
    let staged = '';
    const coreFailure = new Error('CORE_MIGRATION_FAILURE');
    let thrown: unknown = null;
    try {
      buildSchemaTemplate(finalPath, {
        runMigrations: (_file, _args, options) => {
          staged = pathFromDatabaseUrl(options.env.DATABASE_URL!);
          writeFileSync(staged, 'partial sqlite');
          writeFileSync(`${staged}-wal`, 'wal');
          throw coreFailure;
        },
        rmFile: (path) => {
          attempted.push(String(path));
          const error = new Error(`EPERM: operation not permitted, unlink '${path}'`) as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(coreFailure);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('CORE_MIGRATION_FAILURE');
    expect((thrown as Error & { schemaTemplateStagingCleanup?: Array<{ code: string }> }).schemaTemplateStagingCleanup)
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: 'EPERM' })]));
    // best-effort：主库与 journal/wal/shm 四个路径都尝试过，绝不因首个失败提前退出。
    expect(attempted.map((path) => path.replaceAll('\\', '/'))).toEqual([
      staged,
      `${staged}-journal`,
      `${staged}-wal`,
      `${staged}-shm`,
    ]);
    expect(existsSync(finalPath)).toBe(false);
  });

  it('still returns the template when only the already-renamed staging removal fails', () => {
    // rename 成功后 staging 主库已不存在（真实 rmSync 清理 wal/shm 残留）：
    // 清理失败不得让一次实际成功的构建变成异常。
    const workspace = root();
    const finalPath = join(workspace, 'template.sqlite');
    const existing = join(workspace, 'existing.sqlite');
    runMigrations(existing);
    const result = buildSchemaTemplate(finalPath, {
      runMigrations: (_file, _args, options) => {
        const staged = pathFromDatabaseUrl(options.env.DATABASE_URL!);
        runMigrations(staged);
        writeFileSync(`${staged}-shm`, 'shm residue');
        writeFileSync(finalPath, readFileSync(existing));
      },
      renameFile: () => {
        const error = new Error('destination exists') as NodeJS.ErrnoException;
        error.code = 'EEXIST';
        throw error;
      },
      rmFile: (path, options) => {
        if (String(path).endsWith('-shm')) {
          const error = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
          error.code = 'EPERM';
          throw error;
        }
        rmSync(String(path), options);
      },
    });
    expect(result).toBe(finalPath);
    expect(validateSchemaTemplate(finalPath)).toBe(true);
  });
});

it('rebuilds a corrupt cached template in a separate process', () => {
  const temp = root();
  const script = `import { schemaTemplateDatabase, validateSchemaTemplate } from './tests/schema-template.ts'; const path = schemaTemplateDatabase(); if (!validateSchemaTemplate(path)) throw new Error('template is invalid'); process.stdout.write(path);`;
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  const first = execFileSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', script], { cwd: process.cwd(), env, encoding: 'utf8' }).trim();
  writeFileSync(first, 'truncated');
  const second = execFileSync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', script], { cwd: process.cwd(), env, encoding: 'utf8' }).trim();
  expect(second).toBe(first);
  expect(validateSchemaTemplate(second)).toBe(true);
});
