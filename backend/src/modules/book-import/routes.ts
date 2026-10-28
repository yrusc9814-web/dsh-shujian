import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { practiceUser } from '../learning/service.js';
import { BookImportError } from './errors.js';
import { importIdParamsSchema, importQuerySchema } from './schema.js';
import { BookImportService, fileTypeForName } from './service.js';
import { stageUpload } from './storage.js';

function importFailure(reply: any, request: any, error: unknown) {
  if (error instanceof BookImportError) return reply.status(error.code === 'IMPORT_NOT_FOUND' ? 404 : error.code === 'IMPORT_IN_PROGRESS' ? 409 : 400).send({ error: { code: error.code, message: error.message, requestId: request.id } });
  throw error;
}

export function bookImportRoutes(app: FastifyInstance, prisma: PrismaClient, service = new BookImportService(prisma)) {
  service.startPeriodicRecovery();
  app.addHook('onClose', async () => { await service.drain(); });
  const userIdFor = async (userName: string) => (await practiceUser(prisma, userName)).id;

  app.post('/books/import', async (request, reply) => {
    const query = importQuerySchema.parse(request.query);
    const userId = await userIdFor(query.userName);
    const created: unknown[] = [];
    let fileCount = 0;
    try {
      for await (const part of request.files()) {
        if (part.type !== 'file') continue;
        fileCount += 1;
        const fileType = fileTypeForName(part.filename);
        if (!fileType) {
          part.file.resume();
          created.push({ originalFileName: part.filename, status: 'failed', error: { code: 'UNSUPPORTED_FILE_TYPE', message: '文件格式暂不支持，仅支持 TXT 和 EPUB 文件' } });
          continue;
        }
        if (fileCount > service.limits.maxFiles) {
          part.file.resume();
          created.push({ originalFileName: part.filename, status: 'failed', error: { code: 'FILE_TOO_LARGE', message: '单次导入文件数量超过限制' } });
          continue;
        }
        try {
          const maxBytes = fileType === 'txt' ? service.limits.maxTxtBytes : service.limits.maxEpubBytes;
          const stored = await stageUpload(service.storage, part.file, part.filename, maxBytes);
          created.push(await service.createTask(userId, { originalFileName: part.filename, fileType, ...stored }));
        } catch (error) {
          part.file.resume();
          const code = error instanceof Error && error.message === 'FILE_TOO_LARGE' ? 'FILE_TOO_LARGE' : 'IMPORT_STORAGE_FAILED';
          created.push({ originalFileName: part.filename, status: 'failed', error: { code, message: code === 'FILE_TOO_LARGE' ? '文件过大，无法导入' : '文件暂存失败，无法导入，请稍后重试' } });
        }
      }
      if (!fileCount) throw new BookImportError('UNSUPPORTED_FILE_TYPE', '未收到可导入的文件');
      return reply.status(202).send({ items: created });
    } catch (error) { return importFailure(reply, request, error); }
  });

  app.get('/books/imports', async (request, reply) => {
    try {
      const query = importQuerySchema.parse(request.query);
      return { items: await service.list(await userIdFor(query.userName)) };
    } catch (error) { return importFailure(reply, request, error); }
  });

  app.get('/books/imports/:id', async (request, reply) => {
    try {
      const query = importQuerySchema.parse(request.query);
      const { id } = importIdParamsSchema.parse(request.params);
      const item = await service.get(await userIdFor(query.userName), id);
      if (!item) throw new BookImportError('IMPORT_NOT_FOUND');
      return item;
    } catch (error) { return importFailure(reply, request, error); }
  });

  app.get('/books/imports/:id/cover', async (request, reply) => {
    try {
      const query = importQuerySchema.parse(request.query);
      const { id } = importIdParamsSchema.parse(request.params);
      const cover = await service.getCover(await userIdFor(query.userName), id);
      if (!cover) throw new BookImportError('IMPORT_NOT_FOUND');
      return reply.type(cover.mime).header('cache-control', 'private, max-age=3600').send(cover.bytes);
    } catch (error) { return importFailure(reply, request, error); }
  });

  app.get('/books/:id/import-details', async (request, reply) => {
    try {
      const query = importQuerySchema.parse(request.query);
      const { id } = importIdParamsSchema.parse(request.params);
      const item = await service.getBookDetails(await userIdFor(query.userName), id);
      if (!item) throw new BookImportError('IMPORT_NOT_FOUND');
      const { coverImportId, ...details } = item;
      return { ...details, coverUrl: coverImportId ? `/books/imports/${coverImportId}/cover?userName=${encodeURIComponent(query.userName)}` : null };
    } catch (error) { return importFailure(reply, request, error); }
  });

  app.post('/books/imports/:id/retry', async (request, reply) => {
    try {
      const query = importQuerySchema.parse(request.query);
      const { id } = importIdParamsSchema.parse(request.params);
      return await service.retry(await userIdFor(query.userName), id);
    } catch (error) { return importFailure(reply, request, error); }
  });

  app.delete('/books/imports/:id', async (request, reply) => {
    try {
      const query = importQuerySchema.parse(request.query);
      const { id } = importIdParamsSchema.parse(request.params);
      await service.delete(await userIdFor(query.userName), id);
      return reply.status(204).send();
    } catch (error) { return importFailure(reply, request, error); }
  });
}
