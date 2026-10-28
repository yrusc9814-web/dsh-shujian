import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform, type Readable } from 'node:stream';

export type ImportStorage = {
  root: string;
  tempDir: string;
  originalsDir: string;
  coversDir: string;
};

export type StoredUpload = {
  relativePath: string;
  absolutePath: string;
  fileHash: string;
  fileSize: number;
};

const safeExtension = (fileName: string) => {
  const extension = extname(basename(fileName)).toLowerCase();
  return extension === '.txt' || extension === '.epub' ? extension : '';
};

export function createImportStorage(root: string): ImportStorage {
  const safeRoot = resolve(root);
  return { root: safeRoot, tempDir: join(safeRoot, 'temp'), originalsDir: join(safeRoot, 'originals'), coversDir: join(safeRoot, 'covers') };
}

export async function ensureImportStorage(storage: ImportStorage) {
  await Promise.all([mkdir(storage.tempDir, { recursive: true }), mkdir(storage.originalsDir, { recursive: true }), mkdir(storage.coversDir, { recursive: true })]);
}

function relative(storage: ImportStorage, absolutePath: string) {
  const resolved = resolve(absolutePath);
  if (!resolved.startsWith(storage.root + sep)) throw new Error('导入存储路径无效');
  return resolved.slice(storage.root.length + 1).replaceAll('\\', '/');
}

export function absolute(storage: ImportStorage, relativePath: string) {
  const resolved = resolve(storage.root, relativePath);
  if (!resolved.startsWith(storage.root + sep)) throw new Error('导入存储路径无效');
  return resolved;
}

export async function stageUpload(storage: ImportStorage, stream: Readable, originalName: string, maxBytes: number): Promise<StoredUpload> {
  await ensureImportStorage(storage);
  const extension = safeExtension(originalName);
  const tempName = `${randomUUID()}${extension || '.bin'}`;
  const target = join(storage.tempDir, tempName);
  let fileSize = 0;
  const hash = createHash('sha256');
  const meter = new Transform({
    transform(chunk: Buffer, _: BufferEncoding, callback: (error?: Error | null, data?: Buffer) => void) {
      fileSize += chunk.length;
      if (fileSize > maxBytes) callback(new Error('FILE_TOO_LARGE'));
      else { hash.update(chunk); callback(null, chunk); }
    },
  });
  try {
    await pipeline(stream, meter, createWriteStream(target, { flags: 'wx' }));
    return { relativePath: relative(storage, target), absolutePath: target, fileHash: hash.digest('hex'), fileSize };
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
}

export async function storeCover(storage: ImportStorage, bytes: Buffer, mime: string) {
  await ensureImportStorage(storage);
  const extension = mime.toLowerCase() === 'image/png' ? 'png' : mime.toLowerCase() === 'image/gif' ? 'gif' : mime.toLowerCase() === 'image/webp' ? 'webp' : 'jpg';
  const target = join(storage.coversDir, `${randomUUID()}.${extension}`);
  await writeFile(target, bytes, { flag: 'wx' });
  return { relativePath: relative(storage, target), absolutePath: target };
}
export async function promoteOriginal(storage: ImportStorage, stagedRelativePath: string, fileHash: string, fileType: string) {
  await ensureImportStorage(storage);
  const source = absolute(storage, stagedRelativePath);
  const target = join(storage.originalsDir, `${randomUUID()}-${fileHash.slice(0, 16)}.${fileType}`);
  await rename(source, target);
  return { relativePath: relative(storage, target), absolutePath: target };
}

export async function restoreOriginal(storage: ImportStorage, finalRelativePath: string, stagedRelativePath: string) {
  const source = absolute(storage, finalRelativePath);
  const target = absolute(storage, stagedRelativePath);
  await mkdir(dirname(target), { recursive: true });
  await rename(source, target);
}

export async function deleteStored(storage: ImportStorage, relativePath: string | null | undefined) {
  if (!relativePath) return;
  await rm(absolute(storage, relativePath), { force: true });
}

export async function fileExists(storage: ImportStorage, relativePath: string) {
  try { await stat(absolute(storage, relativePath)); return true; } catch { return false; }
}

export async function copyStoredFile(storage: ImportStorage, relativePath: string, target: string) {
  await pipeline(createReadStream(absolute(storage, relativePath)), createWriteStream(target, { flags: 'wx' }));
}
