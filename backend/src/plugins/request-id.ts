import fp from 'fastify-plugin';
import { randomUUID } from 'node:crypto';

const validRequestId = /^[A-Za-z0-9._:-]{1,128}$/;

export default fp(async (app) => {
  app.addHook('onRequest', async (request, reply) => {
    const supplied = request.headers['x-request-id'];
    const requestId = typeof supplied === 'string' && validRequestId.test(supplied) ? supplied : randomUUID();
    request.requestId = requestId;
    reply.header('x-request-id', requestId);
  });
});
