/**
 * 本地文件选择与字节读取（VAN-240）。
 *
 * - 文件选择：`expo-document-picker` 的 `getDocumentAsync`（复制到缓存目录，
 *   保证 `expo-file-system` 能立即读到）；
 * - 字节读取：`expo-file-system` 现代 `File` 类 —— 先读 `file.size` 校验
 *   `<= 25MB`，再 `await file.bytes()` 直接拿 `Uint8Array`，绝不走 Base64
 *   （避免 33% 膨胀与额外解码），也不会把超大文件读进内存。
 *
 * 该模块只在真机 / 模拟器 UI 路径使用；纯数据服务层（`src/db`）不依赖它，
 * 因此 Node 集成测试无需任何原生模块。
 */
import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';

/** 与 `@glint/core` 的 25MB 红线一致。 */
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/** 可选择的文件类别。 */
export type ImportFileKind = 'epub' | 'txt' | 'pack';

/** 选择结果：取消 / 超限 / 读取失败 / 成功。 */
export type PickedImportFile =
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'too_large'; readonly fileName: string; readonly size: number }
  /**
   * 系统文件流读取失败（N-05）：文件可能已被外部删除、权限被收回或本身损坏。
   * UI 据此弹 `getErrorCopy('import.corrupted_file')` 的温和提示。
   */
  | { readonly kind: 'read_failed'; readonly fileName: string }
  | {
      readonly kind: 'picked';
      readonly fileName: string;
      readonly uri: string;
      readonly bytes: Uint8Array;
    };

/** 各类文件对应的 MIME 过滤（Android 用扩展名兜底更稳，因此两者都给）。 */
const MIME_BY_KIND: Readonly<Record<ImportFileKind, readonly string[]>> = {
  epub: ['application/epub+zip', 'application/octet-stream'],
  txt: ['text/plain', 'application/octet-stream', 'text/*'],
  pack: ['application/json', 'application/octet-stream', 'text/*'],
};

/**
 * 打开系统文件选择器，并把选中的文件读成字节。
 *
 * 取消时返回 `{ kind: 'cancelled' }`（不抛错，界面无需额外处理）；
 * 体积超限时返回 `too_large`，UI 直接 `getErrorCopy('import.file_too_large')`。
 */
export async function pickImportFile(kind: ImportFileKind): Promise<PickedImportFile> {
  let result: DocumentPicker.DocumentPickerResult;
  try {
    result = await DocumentPicker.getDocumentAsync({
      type: [...MIME_BY_KIND[kind]],
      copyToCacheDirectory: true,
      multiple: false,
    });
  } catch {
    // 系统选择器不可用（权限 / 无文件管理器）：按「取消」处理，由 UI 给胶囊提示。
    return { kind: 'cancelled' };
  }
  if (result.canceled) {
    return { kind: 'cancelled' };
  }
  const asset = result.assets[0];
  if (asset === undefined) {
    return { kind: 'cancelled' };
  }
  const fileName = asset.name.trim().length > 0 ? asset.name : `未命名.${kind}`;
  let file: File;
  try {
    file = new File(asset.uri);
  } catch {
    return { kind: 'cancelled' };
  }
  // N-05：`file.size` 与 `await file.bytes()` 都可能因系统文件流异常（文件被外部删除、
  // 权限被收回、损坏的 EPUB 容器）而抛错。这里一律收敛为 `read_failed`，
  // 让 UI 弹出温和的「文件读不出来」提示，而不是留下未捕获的 Promise 拒绝。
  try {
    const size = typeof asset.size === 'number' ? asset.size : file.size;
    if (typeof size === 'number' && size > MAX_IMPORT_BYTES) {
      return { kind: 'too_large', fileName, size };
    }
    const bytes = await file.bytes();
    if (bytes.byteLength > MAX_IMPORT_BYTES) {
      return { kind: 'too_large', fileName, size: bytes.byteLength };
    }
    return { kind: 'picked', fileName, uri: asset.uri, bytes };
  } catch {
    return { kind: 'read_failed', fileName };
  }
}
