import { buildApp } from './app.js';
import { config } from './config.js';

// 启用训练池：导入完成后台自动生成书籍简介 + 训练池题目。
const app = buildApp({ trainingPoolEnabled: true });

try {
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

const shutdown = async () => {
  await app.close();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
