import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

const roots: string[] = [];
const clients: PrismaClient[] = [];

/** 每个用例独立的临时 SQLite + PrismaClient（正式 workbench.sqlite 零写入） */
export async function learningFixture() {
  const root = join(tmpdir(), `sheep-learning-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const file = join(root, 'learning.sqlite');
  const url = `file:${file.replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], {
    cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe',
  });
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  return { client };
}

export async function cleanupLearningFixtures() {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
