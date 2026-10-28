export type ImportErrorCode =
  | 'UNSUPPORTED_FILE_TYPE'
  | 'FILE_TOO_LARGE'
  | 'IMPORT_STORAGE_FAILED'
  | 'TEXT_ENCODING_UNRECOGNIZED'
  | 'EPUB_INVALID'
  | 'EPUB_PROTECTED'
  | 'EPUB_NO_USABLE_TEXT'
  | 'IMPORT_TEXT_TOO_SHORT'
  | 'IMPORT_IN_PROGRESS'
  | 'IMPORT_NOT_RETRYABLE'
  | 'IMPORT_NOT_FOUND';

export const importErrorMessages: Record<ImportErrorCode, string> = {
  UNSUPPORTED_FILE_TYPE: '文件格式暂不支持，仅支持 TXT 和 EPUB 文件',
  FILE_TOO_LARGE: '文件过大，无法导入',
  IMPORT_STORAGE_FAILED: '文件暂存失败，无法导入，请稍后重试',
  TEXT_ENCODING_UNRECOGNIZED: '该 TXT 文件无法正确识别文字编码',
  EPUB_INVALID: 'EPUB 文件结构损坏，无法导入',
  EPUB_PROTECTED: '此 EPUB 受到保护，无法解析',
  EPUB_NO_USABLE_TEXT: 'EPUB 没有可读取的正文',
  IMPORT_TEXT_TOO_SHORT: '书籍正文过短，无法建立学习内容',
  IMPORT_IN_PROGRESS: '该导入任务正在处理中',
  IMPORT_NOT_RETRYABLE: '该导入任务无法重试，请重新选择文件',
  IMPORT_NOT_FOUND: '导入任务不存在',
};

export class BookImportError extends Error {
  constructor(readonly code: ImportErrorCode, message = importErrorMessages[code]) {
    super(message);
    this.name = 'BookImportError';
  }
}

export function userMessage(error: unknown) {
  if (error instanceof BookImportError) return error.message;
  return '本地书籍导入失败，请重新选择文件';
}
