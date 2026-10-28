/**
 * Learning 模块共享错误类型。
 *
 * 独立成文件，避免 ai-client / training-unit-extractor /
 * scenario-question-generator 与 service.ts 之间形成循环依赖。
 */

export class LearningRequestError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
    this.name = 'LearningRequestError';
  }
}
