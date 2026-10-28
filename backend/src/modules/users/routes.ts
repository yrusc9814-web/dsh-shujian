import type { FastifyInstance } from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { probeIdentityUsers } from './service.js';

// 只读身份探测路由：路径、200 状态与响应 shape（{ localUsers, split }）保持书见前端身份层既有依赖。
export async function userRoutes(app: FastifyInstance, prisma: PrismaClient) {
  app.get('/users/identity-probe', async (request, reply) => {
    return reply.status(200).send(await probeIdentityUsers(prisma));
  });
}
