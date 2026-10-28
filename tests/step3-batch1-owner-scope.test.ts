import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { listShelfBooks } from '../backend/src/modules/books/service.js';
import { BookImportError } from '../backend/src/modules/book-import/errors.js';
import { BookImportService } from '../backend/src/modules/book-import/service.js';
import { createImportStorage, stageUpload } from '../backend/src/modules/book-import/storage.js';
import { Readable } from 'node:stream';

const roots: string[] = [];
const clients: PrismaClient[] = [];

async function database() {
  const root = join(tmpdir(), `shujian-batch1-${randomUUID()}`);
  mkdirSync(root, { recursive: true });
  roots.push(root);
  const file = join(root, 'scope.sqlite');
  const url = `file:${file.replaceAll('\\', '/')}`;
  execFileSync(process.execPath, [join(process.cwd(), 'node_modules', 'prisma', 'build', 'index.js'), 'migrate', 'deploy'], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: url }, stdio: 'pipe' });
  const client = new PrismaClient({ datasources: { db: { url } } });
  clients.push(client);
  return { root, client };
}

function prose(label: string) {
  return Array.from({ length: 45 }, (_, index) => `${label} 第 ${index + 1} 段用于 owner 范围验证的正文内容，具有足够长度以建立本地学习证据。`).join('\n\n');
}

async function user(client: PrismaClient, key: string, name: string) {
  return client.user.create({ data: { externalKey: key, displayName: name } });
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.$disconnect();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Step 3 batch 1 owner and storage scope', () => {
  it('keeps books and imports inside the injected owner and does not mix storage roots', async () => {
    const { root, client } = await database();
    const owner = await user(client, 'dsh-profile:owner', '书见');
    const other = await user(client, 'local:user:其他用户', '其他用户');
    const ownerStorage = createImportStorage(join(root, 'profile', 'data', 'shujian'));
    const standaloneStorage = createImportStorage(join(root, 'data', 'imports'));
    const ownerService = new BookImportService(client, { storage: ownerStorage, ownerScope: owner.id, workerId: 'owner-worker' });
    const otherService = new BookImportService(client, { storage: standaloneStorage, workerId: 'standalone-worker' });

    const ownerFile = await stageUpload(ownerStorage, Readable.from(Buffer.from(`书名：主人的书\n作者：主人\n\n${prose('主人')}`, 'utf8')), '主人的书.txt', 50 * 1024 * 1024);
    const otherFile = await stageUpload(standaloneStorage, Readable.from(Buffer.from(`书名：其他人的书\n作者：其他人\n\n${prose('其他人')}`, 'utf8')), '其他人的书.txt', 50 * 1024 * 1024);
    expect(ownerFile.relativePath.startsWith('temp/')).toBe(true);
    expect(ownerFile.absolutePath.startsWith(ownerStorage.root)).toBe(true);
    expect(otherFile.absolutePath.startsWith(standaloneStorage.root)).toBe(true);
    expect(otherFile.absolutePath.startsWith(ownerStorage.root)).toBe(false);

    const ownerTask = await ownerService.createTask(owner.id, { originalFileName: '主人的书.txt', fileType: 'txt', ...ownerFile });
    const otherTask = await otherService.createTask(other.id, { originalFileName: '其他人的书.txt', fileType: 'txt', ...otherFile });
    const settledOwner = await waitFor(ownerService, owner.id, ownerTask.id);
    const settledOther = await waitFor(otherService, other.id, otherTask.id);
    expect(settledOwner.status).toBe('completed');
    expect(settledOther.status).toBe('completed');

    const ownerShelf = await listShelfBooks(client, { userId: owner.id, ownerOnly: true });
    const standaloneShelf = await listShelfBooks(client, { userId: other.id });
    const anonymousShelf = await listShelfBooks(client, {});
    const otherShelf = await listShelfBooks(client, { userId: other.id, ownerOnly: true });
    expect(ownerShelf.map((book) => book.title)).toEqual(['主人的书']);
    expect(standaloneShelf.map((book) => book.title)).toEqual(['其他人的书']);
    expect(anonymousShelf).toEqual([]);
    expect(otherShelf.map((book) => book.title)).toEqual(['其他人的书']);

    await expect(ownerService.list(other.id)).rejects.toBeInstanceOf(BookImportError);
    await expect(ownerService.get(other.id, otherTask.id)).rejects.toMatchObject({ code: 'IMPORT_NOT_FOUND' });
    expect(await ownerService.recoverStaleTasks()).toBeUndefined();
    const claimed = await client.bookImport.findUnique({ where: { id: otherTask.id }, select: { status: true, userId: true } });
    expect(claimed).toMatchObject({ status: 'completed', userId: other.id });

    const stored = await client.bookImport.findMany({ select: { userId: true, internalFilePath: true } });
    const ownerStored = stored.find((item) => item.userId === owner.id);
    const otherStored = stored.find((item) => item.userId === other.id);
    expect(ownerStored?.internalFilePath.startsWith('originals/')).toBe(true);
    expect(otherStored?.internalFilePath.startsWith('originals/')).toBe(true);
    writeFileSync(join(ownerStorage.root, 'marker.txt'), 'owner');
    writeFileSync(join(standaloneStorage.root, 'marker.txt'), 'standalone');
  });
});

async function waitFor(service: BookImportService, userId: string, id: string) {
  for (let index = 0; index < 100; index += 1) {
    const item = await service.get(userId, id);
    if (item && ['completed', 'duplicate', 'failed'].includes(item.status)) return item;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('import did not settle');
}
