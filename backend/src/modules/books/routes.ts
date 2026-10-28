import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { discoverSchema, resolveSchema, buildEvidenceSchema, evidenceQuerySchema, type BookProvider } from './schema.js';
import { buildBookEvidence, discoverBooks, getBookEvidence, getBookSources, getEvidence, resolveBooks } from './service.js';
import { createDefaultBookProvider } from './provider.js';

export function bookRoutes(app: FastifyInstance, prisma: PrismaClient, provider: BookProvider = createDefaultBookProvider()) {
  app.post('/books/discover', async (request) => {
    const input = discoverSchema.parse(request.body);
    return discoverBooks(prisma, input, provider, true);
  });

  app.post('/books/resolve', async (request) => {
    const input = resolveSchema.parse(request.body);
    return resolveBooks(prisma, input, provider, true);
  });

  app.post('/books/:id/build-evidence', async (request, reply) => {
    const params = request.params as { id: string };
    const input = buildEvidenceSchema.parse(request.body);
    try {
      return await buildBookEvidence(prisma, params.id, input);
    } catch (error) {
      if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number') {
        return reply.status(error.statusCode).send({ error: { code: error.message, message: error.message, requestId: request.id } });
      }
      throw error;
    }
  });

  app.get('/books/:id/evidence', async (request, reply) => {
    const params = request.params as { id: string };
    const filters = evidenceQuerySchema.parse(request.query);
    const result = await getBookEvidence(prisma, params.id, filters);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '书籍不存在', requestId: request.id } });
    return result;
  });

  app.get('/evidence/:id', async (request, reply) => {
    const params = request.params as { id: string };
    const result = await getEvidence(prisma, params.id);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '证据不存在', requestId: request.id } });
    return result;
  });

  app.get('/books/:id/sources', async (request, reply) => {
    const params = request.params as { id: string };
    const result = await getBookSources(prisma, params.id);
    if (!result) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '书籍不存在', requestId: request.id } });
    return result;
  });
}
