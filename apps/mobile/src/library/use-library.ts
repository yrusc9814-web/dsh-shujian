/**
 * 书房数据与统一导入编排（VAN-240）。
 *
 * 责任边界：
 * - 数据库就绪（`initMobileLocalDatabase`）后加载真实藏书，每次导入 / 绑定 /
 *   打卡完成后刷新；
 * - 统一非阻塞导入任务：EPUB / TXT / `.glint.json` / 粘贴长文共用一条
 *   `importJob` 状态（文件名、阶段、百分比、「取消」）；
 * - 取消：单个 `AbortController`，用户点「取消」后立即 `abort()`，解析器与
 *   对齐器逐让出点检查，1 秒内停止且数据库 0 脏记录；
 * - 纯题包需要选择绑定目标时，把候选列表与原始 JSON 交给抽屉展示，用户在
 *   抽屉里点一本书即完成绑定；
 * - 所有用户可见反馈统一走 `DynamicPillToast`（中文可读文案，绝不外露堆栈）。
 *
 * 本文件不直接写 SQL，也不依赖任何原生模块：文件读取由 UI 层
 * （`src/library/file-picker.ts`）完成，这里只消费 `Uint8Array`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getErrorCopy, type ErrorCode } from '@glint/core';

import { expoSecureSecretStore, type SecretKeyValueStore } from '../ai';
import { showPillToast } from '../components';
import { describeClubApiError } from '../club';
import {
  bindQuestionPackToLocalBook,
  importEpubFromBytes,
  importGlintJsonPack,
  importPastedArticle,
  importTxtFromBytes,
  parseGlintJsonBytes,
  toImportFlowError,
  ImportFlowError,
  type GlintJsonImportOutcome,
  type ImportProgress,
  type PackNeedsBindingOutcome,
} from '../db/book-importer';
import { localDateOf, writeBookActionCheckin } from '../db/checkin-store';
import { deleteBookFromLibrary, previewBookRemoval as previewBookRemovalFromDb } from '../db/book-delete';
import type { SqliteDriver } from '../db/driver';
import { getMobileDatabase, initMobileLocalDatabase } from '../db/init';
import {
  getBookDetail,
  listLibraryBooks,
  type LibraryBookDetail,
  type LibraryBookSummary,
} from '../db/library-store';
import {
  describeCloudPackApplyToast,
  downloadAndApplyCloudPack,
  fetchCloudPackManifest,
  readClubServerUrl,
  readClubSessionToken,
  readClubSyncStatus,
  syncClubNow,
  type CloudPackLocalBook,
} from '../sync';
import { CHECKIN_EMPTY_TOAST, CHECKIN_SAVE_FAILED_TOAST } from './checkin-visibility';
import { buildCloudPackViewItems } from './view-model';
import type {
  BookRemovalPreview,
  CloudPackViewItem,
  CloudPacksStatus,
  DeleteBookOptions,
  DeleteBookResult,
  ImportFilePayload,
  ImportJob,
  ImportJobStage,
} from './types';

export type {
  BookRemovalPreview,
  CloudPackViewItem,
  CloudPacksStatus,
  DeleteBookOptions,
  DeleteBookResult,
  ImportFilePayload,
  ImportJob,
  ImportJobStage,
} from './types';

/** 待选择绑定目标的纯题包。 */
export interface PendingPackBinding {
  readonly outcome: PackNeedsBindingOutcome;
  /** 已读入的原始题包 JSON（选择目标后直接绑定，无需再选文件）。 */
  readonly rawPack: unknown;
  readonly fileName: string;
}

/** `useLibrary` 选项。 */
export interface UseLibraryOptions {
  /**
   * 书库内容变更（导入 / 升级 / 绑定题包 / 粘贴长文成功）后回调。
   *
   * 宿主用它让今日页与训练页立即重读（M-15 跨页实时联动）：
   * 新书 / 新题包不该等到下次手动下拉才出现。
   */
  readonly onCatalogChanged?: () => void;
}

/** 数据库就绪状态。 */
export type LibraryStatus = 'loading' | 'ready' | 'error';

/**
 * `saveCheckin` 打卡分享选项（T-M5-UX2）。
 *
 * 第二个参数同时兼容旧的 `boolean` 形式与新的选项对象，并可省略：
 * - 已加入书院：省略时默认 `sharedToClub = true`；
 * - 未加入书院：省略时默认 `sharedToClub = false`（不会因以后入院而自动公开）；
 * - 显式传入 `sharedToClub` 时一律按传入值保存。
 */
export interface SaveCheckinOptions {
  readonly sharedToClub?: boolean;
}

/** `saveCheckin` 第二个参数：旧布尔形式或选项对象。 */
export type SaveCheckinShareChoice = boolean | SaveCheckinOptions;

/** 解析本次打卡是否分享到书院动态（纯函数，便于单测）。 */
export function resolveCheckinSharedToClub(
  choice: SaveCheckinShareChoice | undefined,
  isClubMember: boolean,
): boolean {
  if (typeof choice === 'boolean') {
    return choice;
  }
  if (choice !== undefined && typeof choice.sharedToClub === 'boolean') {
    return choice.sharedToClub;
  }
  return isClubMember;
}

/**
 * 本机当前是否已加入书院（与书院页 `use-club-tab` 口径一致）：
 * 已配置服务地址与成员资料，且安全存储里持有会话 Token。
 *
 * 读取失败一律按「未加入」处理，避免误把打卡默认公开。
 */
export async function hasJoinedClub(
  driver: SqliteDriver,
  secretStore: SecretKeyValueStore,
): Promise<boolean> {
  try {
    const status = await readClubSyncStatus(driver, secretStore);
    return status.configured && status.hasToken && status.member !== null;
  } catch {
    return false;
  }
}

/** hook 返回值。 */
export interface LibraryController {
  readonly status: LibraryStatus;
  readonly errorMessage: string | null;
  readonly books: readonly LibraryBookSummary[];
  readonly importJob: ImportJob | null;
  readonly pendingBinding: PendingPackBinding | null;
  /** 重新加载藏书（导入 / 绑定 / 打卡后调用）。 */
  readonly refresh: () => Promise<void>;
  readonly importEpubBytes: (payload: ImportFilePayload) => Promise<void>;
  readonly importTxtBytes: (payload: ImportFilePayload) => Promise<void>;
  readonly importPackBytes: (payload: ImportFilePayload) => Promise<void>;
  /** 单书详情页「绑定 / 更新题包」：直接绑定到指定本地书。 */
  readonly importPackBytesForBook: (
    bookId: string,
    payload: ImportFilePayload,
  ) => Promise<void>;
  /** 读取单书完整详情（章节 + 题包状态）。 */
  readonly readBookDetail: (bookId: string) => Promise<LibraryBookDetail | null>;
  readonly importArticle: (input: {
    readonly title: string;
    readonly content: string;
  }) => Promise<boolean>;
  /** 取消当前导入任务。 */
  readonly cancelImport: () => void;
  /** 为纯题包选择绑定目标。 */
  readonly bindPendingPackTo: (bookId: string) => Promise<void>;
  /** 放弃本次绑定选择。 */
  readonly dismissPendingBinding: () => void;
  /**
   * 保存一次「书见于行」打卡（原子写 `action_checkins` + `sync_outbox`）。
   * 省略分享选择时按是否已加入书院取默认值；成功返回 `true`，失败返回 `false`
   * （失败提示已由本函数弹出，调用方据此决定是否清空草稿 / 关闭抽屉）。
   */
  readonly saveCheckin: (note: string, shareChoice?: SaveCheckinShareChoice) => Promise<boolean>;
  /** 书院云端书包三态条目（未绑定书院时为空数组）。 */
  readonly cloudPacks: readonly CloudPackViewItem[];
  readonly cloudPacksStatus: CloudPacksStatus;
  /** 温和错误文案（离线 / 超时 / 服务端异常）；`unbound` 与成功时为 null。 */
  readonly cloudPacksError: string | null;
  /** 正在下载的 packId（按钮据此禁用 / 显示进度）。 */
  readonly downloadingPackId: string | null;
  /** 本机是否已绑定书院（有服务地址且有 Token）；未绑定不打扰单机体验。 */
  readonly hasClubSession: boolean;
  /** 拉取云端书包清单并重算三态（静默，不弹错误）。 */
  readonly refreshCloudPacks: () => Promise<void>;
  /** 下载并应用单个云端书包（三态升级，历史进度与批注无损）。 */
  readonly downloadCloudPack: (packId: string) => Promise<void>;
  /**
   * 详情页移除预览（永久删除 / 仅移除本机、划线数等）；找不到或读取失败返回 null。
   */
  readonly previewBookRemoval: (bookId: string) => Promise<BookRemovalPreview | null>;
  /**
   * 详情页确认移除：返回 `{ deleted }`；失败抛异常（含与云端下载互斥冲突）。
   *
   * 成功后会刷新本地 books、立即用最新 books 对已有云清单重算（离线可下载）、
   * 作废旧刷新、异步触发 `refreshCloudPacks` 并调用 `onCatalogChanged`。
   */
  readonly deleteBook: (
    bookId: string,
    options?: DeleteBookOptions,
  ) => Promise<DeleteBookResult>;
}

/** 失败时展示错误文案的标准方式。 */
function notifyImportFailure(code: ErrorCode): void {
  const copy = getErrorCopy(code);
  showPillToast({ message: `${copy.title}：${copy.message}`, kind: 'poke' });
}

/** 阶段文案。 */
function stageLabel(stage: ImportJobStage, fallback: string): string {
  switch (stage) {
    case 'reading':
      return '正在读取文件';
    case 'parse':
      return fallback.length > 0 ? fallback : '正在解析文件';
    case 'align':
      return '正在对齐原文段落';
    case 'write':
      return '正在写入本地书房';
    case 'done':
      return '已收入书房';
    case 'cancelled':
      return '已取消导入';
    case 'failed':
      return '导入失败';
    default:
      return fallback;
  }
}

/** 去掉扩展名后的书名（提示文案用）。 */
function baseName(fileName: string): string {
  const base = fileName.replace(/\.[^.]+$/, '').trim();
  return base.length > 0 ? base : fileName;
}

/** 本地藏书汇总 → 云书包 diff 所需的最小字段。 */
function toCloudPackLocalBook(book: LibraryBookSummary): CloudPackLocalBook {
  return { id: book.id, packId: book.packId, packVersion: book.packVersion };
}

/** 本机书架未就绪时的温和提示（下载 / 刷新共用）。 */
const LOCAL_SHELF_NOT_READY_MESSAGE = '本机书架还没准备好，稍后再试一次';

/** 会话失效时的安抚文案：强调本地数据零丢失。 */
const CLUB_SESSION_EXPIRED_MESSAGE = '登录状态已失效，原有书籍与学习记录完整保留';

/**
 * 书房控制器：数据库加载 + 四源导入 + 取消 + 绑定选择 + 打卡。
 *
 * 所有异步任务都做「组件卸载后不再 setState」保护（`mountedRef`）。
 *
 * M-15：`options.onCatalogChanged` 在导入 / 升级 / 绑定题包 / 粘贴长文成功后
 * 回调一次，宿主据此立即刷新今日页与训练页目录（跨页实时联动）。
 */
export function useLibrary(options: UseLibraryOptions = {}): LibraryController {
  const mountedRef = useRef(true);
  const driverRef = useRef<SqliteDriver | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** 被新任务接管的旧任务 id：接管导致的 abort 不该弹「已取消」误导用户。 */
  const supersededJobIdsRef = useRef<Set<number>>(new Set());
  const jobIdRef = useRef(0);
  const onCatalogChangedRef = useRef(options.onCatalogChanged);
  const [status, setStatus] = useState<LibraryStatus>('loading');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [books, setBooks] = useState<readonly LibraryBookSummary[]>([]);
  const [importJob, setImportJob] = useState<ImportJob | null>(null);
  const [pendingBinding, setPendingBinding] = useState<PendingPackBinding | null>(null);
  /** `books` 的最新镜像：异步流程里读缓存时不受闭包快照影响。 */
  const booksRef = useRef<readonly LibraryBookSummary[]>(books);
  const [cloudPacks, setCloudPacks] = useState<readonly CloudPackViewItem[]>([]);
  const [cloudPacksStatus, setCloudPacksStatus] = useState<CloudPacksStatus>('unbound');
  const [cloudPacksError, setCloudPacksError] = useState<string | null>(null);
  const [hasClubSession, setHasClubSession] = useState(false);
  const [downloadingPackId, setDownloadingPackId] = useState<string | null>(null);
  /** `downloadingPackId` 的镜像：双击竞态下同步判重，不等下一次渲染。 */
  const downloadingPackIdRef = useRef<string | null>(null);
  /** 并发刷新保护：只采纳最新一次请求的结果，旧响应直接丢弃。 */
  const cloudPacksRequestIdRef = useRef(0);
  /** 正在移除的书（同步占位，首个 await 前写入）：与云下载互斥并阻止重入（防 TOCTOU）。 */
  const activeRemovalRef = useRef<{
    readonly bookId: string;
    readonly packId: string | null;
  } | null>(null);
  /** 本地书架读取版本：删除成功后递增，屏蔽旧 `refresh` / `loadBooks` 的迟到结果。 */
  const booksRequestIdRef = useRef(0);
  /** 云端清单条目镜像：删除成功后离线立即重算，不依赖网络。 */
  const cloudPacksRef = useRef<readonly CloudPackViewItem[]>(cloudPacks);

  booksRef.current = books;
  cloudPacksRef.current = cloudPacks;

  useEffect(() => {
    onCatalogChangedRef.current = options.onCatalogChanged;
  }, [options.onCatalogChanged]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  /** 书库内容真的变了：通知宿主立即刷新今日页 / 训练页目录。 */
  const notifyCatalogChanged = useCallback((): void => {
    onCatalogChangedRef.current?.();
  }, []);

  /** 同步更新云端书包视图与镜像（仅调用方确认 mounted 后调用）。 */
  const updateCloudPacks = useCallback((next: readonly CloudPackViewItem[]): void => {
    cloudPacksRef.current = next;
    setCloudPacks(next);
  }, []);

  /** 拉取真实藏书；数据库尚未就绪时先等初始化（绝不阻塞首帧）。 */
  const loadBooks = useCallback(async (): Promise<void> => {
    booksRequestIdRef.current += 1;
    const requestId = booksRequestIdRef.current;
    const init = await initMobileLocalDatabase();
    if (!mountedRef.current || booksRequestIdRef.current !== requestId) {
      return;
    }
    if (!init.ok) {
      setStatus('error');
      setErrorMessage('本地书房暂时打不开，重启后会再试一次。');
      return;
    }
    driverRef.current = init.driver;
    try {
      const list = await listLibraryBooks(init.driver);
      if (!mountedRef.current || booksRequestIdRef.current !== requestId) {
        return;
      }
      booksRef.current = list;
      setBooks(list);
      setStatus('ready');
      setErrorMessage(null);
    } catch {
      if (!mountedRef.current || booksRequestIdRef.current !== requestId) {
        return;
      }
      setStatus('error');
      setErrorMessage('本地书房读取失败，请稍后再试。');
    }
  }, []);

  useEffect(() => {
    void loadBooks();
  }, [loadBooks]);

  /**
   * 静默拉取云端书包清单并重算三态（T-M4-B4）。
   *
   * - 未绑定书院（缺服务地址或 Token）→ `unbound`，不打扰单机体验；
   * - 会话失效（401 / `auth.not_bound`）→ 回落 `unbound`，Token 已由服务层
   *   清理，本地 SQLite 学习数据零改动；
   * - 离线 / 超时 / 服务端异常 → `error` + 温和文案，保留上一帧清单，不崩页；
   * - 并发刷新只采纳最新一次结果（`cloudPacksRequestIdRef`），卸载后不 setState。
   */
  const refreshCloudPacks = useCallback(async (): Promise<void> => {
    cloudPacksRequestIdRef.current += 1;
    const requestId = cloudPacksRequestIdRef.current;
    /** 本地书架读取版本快照：若期间有更新的 refresh / 删除，则本轮的本地书列表不回写。 */
    const booksRequestId = booksRequestIdRef.current;
    const isCurrent = (): boolean =>
      mountedRef.current && cloudPacksRequestIdRef.current === requestId;

    let driver: SqliteDriver | null = driverRef.current ?? getMobileDatabase();
    if (driver === null) {
      try {
        const init = await initMobileLocalDatabase();
        driver = init.ok ? init.driver : null;
        if (driver !== null) {
          driverRef.current = driver;
        }
      } catch {
        driver = null;
      }
    }
    if (!isCurrent()) {
      return;
    }
    if (driver === null) {
      setCloudPacksStatus('error');
      setCloudPacksError(LOCAL_SHELF_NOT_READY_MESSAGE);
      return;
    }

    let serverUrl: string | null;
    let token: string | null;
    try {
      serverUrl = await readClubServerUrl(driver);
      token = await readClubSessionToken(expoSecureSecretStore);
    } catch {
      if (!isCurrent()) {
        return;
      }
      setCloudPacksStatus('error');
      setCloudPacksError(LOCAL_SHELF_NOT_READY_MESSAGE);
      return;
    }
    if (!isCurrent()) {
      return;
    }
    if (serverUrl === null || token === null) {
      setHasClubSession(false);
      updateCloudPacks([]);
      setCloudPacksStatus('unbound');
      setCloudPacksError(null);
      return;
    }

    setHasClubSession(true);
    setCloudPacksStatus('loading');
    setCloudPacksError(null);

    // 本地书列表优先取最新真实数据；失败则退回缓存，绝不因对比失败而清空书架。
    let localBooks: readonly CloudPackLocalBook[];
    try {
      const list = await listLibraryBooks(driver);
      localBooks = list.map(toCloudPackLocalBook);
      if (isCurrent() && booksRequestIdRef.current === booksRequestId) {
        booksRef.current = list;
        setBooks(list);
      }
    } catch {
      localBooks = booksRef.current.map(toCloudPackLocalBook);
    }
    if (!isCurrent()) {
      return;
    }

    const result = await fetchCloudPackManifest(driver, expoSecureSecretStore);
    if (!isCurrent()) {
      return;
    }
    if (result.ok) {
      const currentLocalBooks = booksRequestIdRef.current === booksRequestId
        ? localBooks
        : booksRef.current.map(toCloudPackLocalBook);
      updateCloudPacks(buildCloudPackViewItems(result.manifest.packs, currentLocalBooks));
      setCloudPacksStatus('ready');
      setCloudPacksError(null);
      return;
    }
    if (result.kind === 'unauthorized' || result.errorCode === 'auth.not_bound') {
      // 服务层已清 Token：这里只回落展示态，绝不弹错误、绝不动本地数据。
      setHasClubSession(false);
      updateCloudPacks([]);
      setCloudPacksStatus('unbound');
      setCloudPacksError(null);
      return;
    }
    // 离线 / 超时 / http：保留上一帧清单，只温和标注错误；会话仍视为已绑定。
    setCloudPacksStatus('error');
    setCloudPacksError(describeClubApiError(result, Date.now()));
  }, [updateCloudPacks]);

  useEffect(() => {
    void loadBooks().then(
      () => {
        // 首屏书架就绪后静默探测一次书院绑定态，未绑定不会打扰单机体验。
        void refreshCloudPacks();
      },
      () => {
        // 首屏加载失败已由 `loadBooks` 内部收敛为错误态，这里不重复报错。
      },
    );
  }, [loadBooks, refreshCloudPacks]);

  const refresh = useCallback(async (): Promise<void> => {
    const driver = driverRef.current ?? getMobileDatabase();
    if (driver === null) {
      await loadBooks();
      // 云书包三态跟随本地书架：数据库刚就绪时也补一次静默探测。
      void refreshCloudPacks();
      return;
    }
    booksRequestIdRef.current += 1;
    const requestId = booksRequestIdRef.current;
    try {
      const list = await listLibraryBooks(driver);
      if (mountedRef.current && booksRequestIdRef.current === requestId) {
        booksRef.current = list;
        setBooks(list);
        setStatus('ready');
      }
    } catch {
      // 刷新失败不清空已有列表：宁可展示上一帧真实数据，也不闪白。
    }
    if (booksRequestIdRef.current !== requestId) {
      // 被更新的刷新或删除操作接管：不再发起可能过时的云清单对比。
      return;
    }
    // 本地书架变了，云端三态（已装 / 可升级）可能同步变化；不 await、不阻塞刷新。
    void refreshCloudPacks();
  }, [loadBooks, refreshCloudPacks]);

  /** 更新任务快照（卸载后丢弃）。 */
  const updateJob = useCallback((patch: Partial<ImportJob> & { readonly id: number }): void => {
    if (!mountedRef.current) {
      return;
    }
    setImportJob((previous) => {
      if (previous === null || previous.id !== patch.id) {
        return previous;
      }
      return { ...previous, ...patch };
    });
  }, []);

  /** 开始一次导入：创建 AbortController 与任务快照。 */
  const beginJob = useCallback(
    (kind: ImportJob['kind'], fileName: string): { readonly id: number; readonly controller: AbortController } => {
      const previousController = abortRef.current;
      if (previousController !== null) {
        // 单任务语义：新任务接管旧的进行中任务，旧的静默结束（不弹「已取消」）。
        supersededJobIdsRef.current.add(jobIdRef.current);
        previousController.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      jobIdRef.current += 1;
      const id = jobIdRef.current;
      if (mountedRef.current) {
        setImportJob({
          id,
          kind,
          fileName,
          stage: 'reading',
          ratio: 0.02,
          label: stageLabel('reading', ''),
        });
      }
      return { id, controller };
    },
    [],
  );

  /** 结束态：done 停留 900ms 后收起，cancelled / failed 同理。 */
  const finishJob = useCallback((id: number, stage: ImportJobStage, label?: string): void => {
    supersededJobIdsRef.current.delete(id);
    if (!mountedRef.current) {
      return;
    }
    setImportJob((previous) => {
      if (previous === null || previous.id !== id) {
        return previous;
      }
      return {
        ...previous,
        stage,
        ratio: stage === 'done' ? 1 : previous.ratio,
        label: label ?? stageLabel(stage, previous.label),
      };
    });
    setTimeout(() => {
      if (!mountedRef.current) {
        return;
      }
      setImportJob((previous) => (previous !== null && previous.id === id ? null : previous));
    }, 900);
  }, []);

  /** 服务层进度 → 界面任务。 */
  const makeProgressHandler = useCallback(
    (id: number, fileName: string) => (progress: ImportProgress): void => {
      if (progress.stage === 'parse') {
        updateJob({
          id,
          stage: 'parse',
          ratio: Math.max(0.03, progress.ratio),
          label: `${stageLabel('parse', progress.label)} · ${Math.round(progress.ratio * 100)}%`,
        });
        return;
      }
      if (progress.stage === 'align') {
        updateJob({ id, stage: 'align', ratio: 0.35, label: stageLabel('align', progress.label) });
        return;
      }
      if (progress.stage === 'write') {
        updateJob({ id, stage: 'write', ratio: 0.92, label: stageLabel('write', progress.label) });
        return;
      }
      updateJob({
        id,
        stage: 'done',
        ratio: 1,
        label: `${baseName(fileName)} ${stageLabel('done', '')}`,
      });
    },
    [updateJob],
  );

  /** 统一收尾：错误映射 + 胶囊反馈。 */
  const handleImportError = useCallback(
    (error: unknown, id: number): void => {
      const flow = toImportFlowError(error);
      if (flow.code === 'import.cancelled') {
        const superseded = supersededJobIdsRef.current.delete(id);
        if (superseded) {
          // 被新任务接管：静默清理旧任务，不打扰用户。
          if (mountedRef.current) {
            setImportJob((previous) => (previous !== null && previous.id === id ? null : previous));
          }
          return;
        }
        finishJob(id, 'cancelled', '已取消这次导入');
        showPillToast({ message: getErrorCopy('import.cancelled').message, kind: 'poke' });
        return;
      }
      supersededJobIdsRef.current.delete(id);
      finishJob(id, 'failed', getErrorCopy(flow.code).title);
      notifyImportFailure(flow.code);
    },
    [finishJob],
  );

  const resolveDriver = useCallback(async (): Promise<SqliteDriver> => {
    const existing = driverRef.current ?? getMobileDatabase();
    if (existing !== null) {
      return existing;
    }
    const init = await initMobileLocalDatabase();
    if (!init.ok) {
      throw new ImportFlowError(
        'import.unsupported_format',
        '本地书房还没准备好，稍等片刻再试一次。',
      );
    }
    driverRef.current = init.driver;
    return init.driver;
  }, []);

  /** 通用文件导入（EPUB / TXT）。 */
  const runFileImport = useCallback(
    async (kind: 'epub' | 'txt', payload: ImportFilePayload): Promise<void> => {
      const { id, controller } = beginJob(kind, payload.fileName);
      try {
        const driver = await resolveDriver();
        updateJob({
          id,
          stage: 'parse',
          ratio: 0.02,
          label: `${kind === 'epub' ? '正在解析电子书' : '正在解析纯文本'} · 准备中`,
        });
        const onProgress = makeProgressHandler(id, payload.fileName);
        const input = { bytes: payload.bytes, fileName: payload.fileName };
        if (kind === 'epub') {
          await importEpubFromBytes(
            driver,
            input,
            { signal: controller.signal, onProgress },
          );
        } else {
          await importTxtFromBytes(
            driver,
            input,
            { signal: controller.signal, onProgress },
          );
        }
        finishJob(id, 'done', `${baseName(payload.fileName)} 已收入书房`);
        showPillToast({
          message: `《${baseName(payload.fileName)}》已收入书房`,
          kind: 'checkin',
          points: '+1 本',
        });
        await refresh();
        notifyCatalogChanged();
      } catch (error) {
        handleImportError(error, id);
      }
    },
    [
      beginJob,
      finishJob,
      handleImportError,
      makeProgressHandler,
      notifyCatalogChanged,
      refresh,
      resolveDriver,
      updateJob,
    ],
  );

  const importEpubBytes = useCallback(
    (payload: ImportFilePayload) => runFileImport('epub', payload),
    [runFileImport],
  );
  const importTxtBytes = useCallback(
    (payload: ImportFilePayload) => runFileImport('txt', payload),
    [runFileImport],
  );

  /** `.glint.json`：完整书包 / 升级 / 纯题包绑定。 */
  const importPackBytes = useCallback(
    async (payload: ImportFilePayload): Promise<void> => {
      const { id, controller } = beginJob('pack', payload.fileName);
      try {
        const driver = await resolveDriver();
        updateJob({ id, stage: 'align', ratio: 0.15, label: '正在校验题包' });
        let rawPack: unknown;
        try {
          rawPack = parseGlintJsonBytes(payload.bytes);
        } catch (error) {
          handleImportError(error, id);
          return;
        }
        const outcome: GlintJsonImportOutcome = await importGlintJsonPack(driver, rawPack, {
          signal: controller.signal,
          onProgress: makeProgressHandler(id, payload.fileName),
        });
        if (outcome.kind === 'needs_binding') {
          // 需要用户选书：任务正常结束，改为抽屉里的绑定列表。
          finishJob(id, 'done', '题包已读入，请选择要绑定的本地书');
          if (mountedRef.current) {
            setPendingBinding({ outcome, rawPack, fileName: payload.fileName });
          }
          showPillToast({ message: '这份题包还没选定本地书，点一本书即可绑定', kind: 'score' });
          return;
        }
        finishJob(id, 'done', `${baseName(payload.fileName)} 已处理`);
        if (outcome.kind === 'bound') {
          const { exact, chapterFallback, unmatched } = outcome.binding.alignment;
          showPillToast({
            message: `题包已绑定 · 精确对齐 ${exact} 题，章号兜底 ${chapterFallback} 题，未命中 ${unmatched} 题`,
            kind: 'checkin',
            points: '+1 包',
          });
        } else if (outcome.action === 'upgraded') {
          showPillToast({ message: '题包已升级，历史作答与划线都保留着', kind: 'checkin' });
        } else if (outcome.action === 'unchanged') {
          showPillToast({ message: '这份题包与本地一致，无需重复导入', kind: 'score' });
        } else {
          showPillToast({
            message: `《${baseName(payload.fileName)}》题包已收入书房`,
            kind: 'checkin',
          });
        }
        await refresh();
        // M-15：题包导入成功（含 unchanged 的无内容变更场景）都让宿主重读，
        // 升级 / 新增题目会立即出现在训练页与今日页。
        notifyCatalogChanged();
      } catch (error) {
        handleImportError(error, id);
      }
    },
    [
      beginJob,
      finishJob,
      handleImportError,
      makeProgressHandler,
      notifyCatalogChanged,
      refresh,
      resolveDriver,
      updateJob,
    ],
  );

  /** 单书详情页：把题包直接绑定到指定本地书（跳过书名匹配）。 */
  const importPackBytesForBook = useCallback(
    async (bookId: string, payload: ImportFilePayload): Promise<void> => {
      const { id, controller } = beginJob('pack', payload.fileName);
      try {
        const driver = await resolveDriver();
        updateJob({ id, stage: 'align', ratio: 0.15, label: '正在校验题包' });
        const rawPack = parseGlintJsonBytes(payload.bytes);
        const binding = await bindQuestionPackToLocalBook(driver, bookId, rawPack, {
          signal: controller.signal,
          onProgress: makeProgressHandler(id, payload.fileName),
        });
        finishJob(id, 'done', '题包已绑定');
        const { exact, chapterFallback, unmatched } = binding.alignment;
        showPillToast({
          message: `题包已绑定 · 精确对齐 ${exact} 题，章号兜底 ${chapterFallback} 题，未命中 ${unmatched} 题`,
          kind: 'checkin',
        });
        await refresh();
        notifyCatalogChanged();
      } catch (error) {
        handleImportError(error, id);
      }
    },
    [
      beginJob,
      finishJob,
      handleImportError,
      makeProgressHandler,
      notifyCatalogChanged,
      refresh,
      resolveDriver,
      updateJob,
    ],
  );

  /** 读取单书完整详情；数据库未就绪时返回 null（界面保留汇总数据）。 */
  const readBookDetail = useCallback(
    async (bookId: string): Promise<LibraryBookDetail | null> => {
      const driver = driverRef.current ?? getMobileDatabase();
      if (driver === null) {
        return null;
      }
      try {
        return await getBookDetail(driver, bookId);
      } catch {
        return null;
      }
    },
    [],
  );

  /** 取可用于移除流程的驱动（未就绪时尝试初始化一次）。 */
  const resolveRemovalDriver = useCallback(async (): Promise<SqliteDriver | null> => {
    let driver: SqliteDriver | null = driverRef.current ?? getMobileDatabase();
    if (driver === null) {
      try {
        const init = await initMobileLocalDatabase();
        driver = init.ok ? init.driver : null;
        if (driver !== null) {
          driverRef.current = driver;
        }
      } catch {
        driver = null;
      }
    }
    return driver;
  }, []);

  /**
   * 详情页移除预览：找不到书、驱动未就绪或读取失败统一返回 null（界面留原页）。
   */
  const previewBookRemoval = useCallback(
    async (bookId: string): Promise<BookRemovalPreview | null> => {
      const normalized = typeof bookId === 'string' ? bookId.trim() : '';
      if (normalized.length === 0) {
        return null;
      }
      try {
        const driver = await resolveRemovalDriver();
        if (driver === null) {
          return null;
        }
        return await previewBookRemovalFromDb(driver, normalized);
      } catch {
        return null;
      }
    },
    [resolveRemovalDriver],
  );

  /**
   * 用最新本地书架离线重算已有云端清单（保留原 manifest 顺序，不触网）。
   *
   * 「已有云清单」= 当前视图里保留的 manifest 条目；即使整体状态处于 error
   * （离线保留了上一帧），也能立刻把被移除书对应的条目从「已装」改回「下载」。
   */
  const recomputeCloudPacksForBooks = useCallback(
    (localBooks: readonly LibraryBookSummary[]): void => {
      const currentItems = cloudPacksRef.current;
      if (currentItems.length === 0) {
        return;
      }
      const manifestPacks = currentItems.map((item) => item.entry);
      const next = buildCloudPackViewItems(manifestPacks, localBooks.map(toCloudPackLocalBook));
      cloudPacksRef.current = next;
      if (mountedRef.current) {
        setCloudPacks(next);
      }
    },
    [],
  );

  /**
   * 详情页确认移除（T-VAN-318 / AC4）。
   *
   * - 互斥：与云端书包下载双向互斥；首个 `await` 之前同步写入 `activeRemovalRef`，
   *   同时封死重入（双击）与「检查后被下载插队」的 TOCTOU 窗口；
   * - 失败一律抛异常（调用方 toast 并留在详情页），`deleted: false` 原样返回；
   * - 成功：作废旧刷新 → 刷新本地 books → 立即用最新 books 重算已有云清单（离线可下载）
   *   → 异步触发 `refreshCloudPacks` → 通知宿主 `onCatalogChanged`。
   */
  const deleteBook = useCallback(
    async (
      bookId: string,
      options?: DeleteBookOptions,
    ): Promise<DeleteBookResult> => {
      const normalized = typeof bookId === 'string' ? bookId.trim() : '';
      if (normalized.length === 0) {
        throw new Error('缺少要移除的书籍编号');
      }
      const activeRemoval = activeRemovalRef.current;
      if (activeRemoval !== null) {
        throw new Error(
          activeRemoval.bookId === normalized
            ? '这本书正在移除中，请勿重复操作'
            : '正在移除另一本书，请稍后再试',
        );
      }
      const activeDownloadPackId = downloadingPackIdRef.current;
      const targetBook = booksRef.current.find((book) => book.id === normalized) ?? null;
      if (activeDownloadPackId !== null) {
        throw new Error(
          targetBook?.packId === activeDownloadPackId
            ? '这本书的云端书包正在下载，请稍后再移除'
            : '云端书包正在下载，请稍后再移除这本书',
        );
      }
      // 同步占位（在首个 await 之前）：防重入，并与 downloadCloudPack 的开场检查互斥。
      activeRemovalRef.current = {
        bookId: normalized,
        packId: targetBook?.packId ?? null,
      };
      try {
        const driver = await resolveRemovalDriver();
        if (driver === null) {
          throw new Error(LOCAL_SHELF_NOT_READY_MESSAGE);
        }
        const result = await deleteBookFromLibrary(driver, {
          bookId: normalized,
          ...(options?.unshareClubHighlights === true ? { unshareClubHighlights: true } : {}),
          localDate: localDateOf(),
          nowMs: Date.now(),
        });
        if (!result.deleted) {
          return { deleted: false };
        }
        if (options?.unshareClubHighlights === true) {
          void syncClubNow(driver, expoSecureSecretStore).catch(() => undefined);
        }
        // 成功后立刻作废正在运行的旧云端清单刷新/旧书架刷新，防止旧结果回写。
        cloudPacksRequestIdRef.current += 1;
        booksRequestIdRef.current += 1;
        const booksRequestId = booksRequestIdRef.current;
        let latestBooks: readonly LibraryBookSummary[] | null = null;
        try {
          latestBooks = await listLibraryBooks(driver);
        } catch {
          latestBooks = null;
        }
        const resolvedBooks =
          latestBooks ?? booksRef.current.filter((book) => book.id !== normalized);
        if (booksRequestIdRef.current === booksRequestId) {
          booksRef.current = resolvedBooks;
          if (mountedRef.current) {
            setBooks(resolvedBooks);
            setStatus('ready');
            setErrorMessage(null);
          }
        }
        // 立即用最新本地书架离线重算已有云清单（不等待网络，离线也能马上「下载」）。
        recomputeCloudPacksForBooks(resolvedBooks);
        // 异步触发云端清单刷新（不 await、不阻塞删除结果；新一轮会读取最新本地书）。
        void refreshCloudPacks();
        notifyCatalogChanged();
        return { deleted: true };
      } finally {
        activeRemovalRef.current = null;
      }
    },
    [notifyCatalogChanged, recomputeCloudPacksForBooks, refreshCloudPacks, resolveRemovalDriver],
  );

  /** 粘贴长文：标题 / 正文由抽屉表单给出。 */
  const importArticle = useCallback(
    async (input: { readonly title: string; readonly content: string }): Promise<boolean> => {
      const displayName = input.title.trim().length > 0 ? input.title.trim() : '粘贴长文';
      const { id, controller } = beginJob('article', displayName);
      try {
        const driver = await resolveDriver();
        updateJob({ id, stage: 'write', ratio: 0.4, label: '正在整理段落' });
        await importPastedArticle(driver, input, {
          signal: controller.signal,
          onProgress: makeProgressHandler(id, displayName),
        });
        finishJob(id, 'done', `${displayName} 已收入书房`);
        showPillToast({
          message: `《${displayName}》已收入书房`,
          kind: 'checkin',
          points: '+1 本',
        });
        await refresh();
        notifyCatalogChanged();
        return true;
      } catch (error) {
        handleImportError(error, id);
        return false;
      }
    },
    [
      beginJob,
      finishJob,
      handleImportError,
      makeProgressHandler,
      notifyCatalogChanged,
      refresh,
      resolveDriver,
      updateJob,
    ],
  );

  /** 取消当前导入：只负责 abort；提示由导入流程的取消分支统一给出（避免重复弹两条）。 */
  const cancelImport = useCallback((): void => {
    abortRef.current?.abort();
  }, []);

  /** 为「选择绑定目标」的书完成绑定。 */
  const bindPendingPackTo = useCallback(
    async (bookId: string): Promise<void> => {
      const pending = pendingBinding;
      if (pending === null) {
        return;
      }
      const { id, controller } = beginJob('pack', pending.fileName);
      try {
        const driver = await resolveDriver();
        const binding = await bindQuestionPackToLocalBook(driver, bookId, pending.rawPack, {
          signal: controller.signal,
          onProgress: makeProgressHandler(id, pending.fileName),
        });
        const { exact, chapterFallback, unmatched } = binding.alignment;
        finishJob(id, 'done', '题包已绑定');
        if (mountedRef.current) {
          setPendingBinding(null);
        }
        showPillToast({
          message: `题包已绑定 · 精确对齐 ${exact} 题，章号兜底 ${chapterFallback} 题，未命中 ${unmatched} 题`,
          kind: 'checkin',
        });
        await refresh();
        notifyCatalogChanged();
      } catch (error) {
        handleImportError(error, id);
      }
    },
    [
      beginJob,
      finishJob,
      handleImportError,
      makeProgressHandler,
      notifyCatalogChanged,
      pendingBinding,
      refresh,
      resolveDriver,
    ],
  );

  const dismissPendingBinding = useCallback((): void => {
    setPendingBinding(null);
  }, []);

  /**
   * 「书见于行」打卡：原子写业务行 + outbox。
   *
   * M-14：积分是否到账由服务层按 `DAILY_SCORE_CAPS.action_checkin` 判定。
   * 只有真的拿到分才带 `points: '+5'`；今日封顶时如实说明「积分已满」，
   * 绝不显示一个根本没到账的 +5。
   */
  const saveCheckin = useCallback(
    async (note: string, shareChoice?: SaveCheckinShareChoice): Promise<boolean> => {
      let driver: SqliteDriver | null = driverRef.current ?? getMobileDatabase();
      if (driver === null) {
        const init = await initMobileLocalDatabase();
        driver = init.ok ? init.driver : null;
      }
      if (driver === null) {
        showPillToast({ message: '本地书房还没准备好，稍等片刻再打卡', kind: 'poke' });
        return false;
      }
      const trimmed = note.trim();
      if (trimmed.length === 0) {
        // UX-10：空串（含纯空白）不落库、不建记录，只提示先写一句。
        showPillToast(CHECKIN_EMPTY_TOAST);
        return false;
      }
      try {
        const explicitShare =
          typeof shareChoice === 'boolean'
            ? shareChoice
            : shareChoice !== undefined && typeof shareChoice.sharedToClub === 'boolean'
              ? shareChoice.sharedToClub
              : undefined;
        const joinedClub =
          explicitShare === undefined ? await hasJoinedClub(driver, expoSecureSecretStore) : false;
        const sharedToClub = resolveCheckinSharedToClub(shareChoice, joinedClub);
        const result = await writeBookActionCheckin(driver, trimmed, { sharedToClub });
        if (result.awardedPoints > 0) {
          showPillToast({
            message: `已打卡：${trimmed}`,
            kind: 'checkin',
            points: '+5',
          });
        } else {
          showPillToast({
            message: `已打卡：${trimmed}（今日打卡积分已满）`,
            kind: 'checkin',
          });
        }
        await refresh();
        if (sharedToClub) {
          // 非阻塞触发后台同步：把分享到书院动态的打卡推到云端。
          void syncClubNow(driver, expoSecureSecretStore).catch(() => undefined);
        }
        return true;
      } catch {
        showPillToast(CHECKIN_SAVE_FAILED_TOAST);
        return false;
      }
    },
    [refresh],
  );

  /**
   * 下载并应用单个云端书包（T-M4-B4）。
   *
   * - 双击 / 并发点击：`downloadingPackIdRef` 同步判重，第二次直接返回；
   * - 与详情页移除互斥：`activeRemovalRef` 占用时直接温和提示并返回；
   * - 会话失效：回落 `unbound` 并安抚「本地数据零丢失」，绝不删任何 SQLite 数据；
   * - 其它失败：温和 toast（离线不崩页），不改动本地书架；
   * - 成功：按 upsert 三态给出文案 → 刷新本地 books → 通知今日 / 训练场 →
   *   再拉一次清单，让该条目立即变成 `installed`。
   */
  const downloadCloudPack = useCallback(
    async (packId: string): Promise<void> => {
      const trimmedPackId = typeof packId === 'string' ? packId.trim() : '';
      if (trimmedPackId.length === 0) {
        return;
      }
      if (downloadingPackIdRef.current !== null) {
        return;
      }
      if (activeRemovalRef.current !== null) {
        showPillToast({ message: '正在移除这本书，稍后再试一次下载', kind: 'poke' });
        return;
      }
      downloadingPackIdRef.current = trimmedPackId;
      if (mountedRef.current) {
        setDownloadingPackId(trimmedPackId);
      }

      try {
        let driver: SqliteDriver | null = driverRef.current ?? getMobileDatabase();
        if (driver === null) {
          try {
            const init = await initMobileLocalDatabase();
            driver = init.ok ? init.driver : null;
            if (driver !== null) {
              driverRef.current = driver;
            }
          } catch {
            driver = null;
          }
        }
        if (driver === null) {
          showPillToast({ message: LOCAL_SHELF_NOT_READY_MESSAGE, kind: 'poke' });
          return;
        }

        const result = await downloadAndApplyCloudPack(
          driver,
          expoSecureSecretStore,
          trimmedPackId,
          { nowMs: Date.now() },
        );

        if (!result.ok) {
          if (result.kind === 'unauthorized' || result.errorCode === 'auth.not_bound') {
            // 服务层已清 Token；本地书籍 / 进度 / 批注一行不动。
            if (mountedRef.current) {
              setHasClubSession(false);
              updateCloudPacks([]);
              setCloudPacksStatus('unbound');
              setCloudPacksError(null);
            }
            showPillToast({ message: CLUB_SESSION_EXPIRED_MESSAGE, kind: 'poke' });
            return;
          }
          showPillToast({ message: describeClubApiError(result, Date.now()), kind: 'poke' });
          return;
        }

        showPillToast({
          message: describeCloudPackApplyToast({
            action: result.action,
            title: result.title,
            packVersion: result.packVersion,
          }),
          kind: 'checkin',
        });
        await refresh();
        notifyCatalogChanged();
        await refreshCloudPacks();
      } catch {
        showPillToast({ message: '这次下载没有完成，稍后再试一次', kind: 'poke' });
      } finally {
        if (downloadingPackIdRef.current === trimmedPackId) {
          downloadingPackIdRef.current = null;
        }
        if (mountedRef.current) {
          setDownloadingPackId((previous) => (previous === trimmedPackId ? null : previous));
        }
      }
    },
    [notifyCatalogChanged, refresh, refreshCloudPacks, updateCloudPacks],
  );

  return useMemo<LibraryController>(
    () => ({
      status,
      errorMessage,
      books,
      importJob,
      pendingBinding,
      refresh,
      importEpubBytes,
      importTxtBytes,
      importPackBytes,
      importPackBytesForBook,
      readBookDetail,
      importArticle,
      cancelImport,
      bindPendingPackTo,
      dismissPendingBinding,
      saveCheckin,
      cloudPacks,
      cloudPacksStatus,
      cloudPacksError,
      downloadingPackId,
      hasClubSession,
      refreshCloudPacks,
      downloadCloudPack,
      previewBookRemoval,
      deleteBook,
    }),
    [
      bindPendingPackTo,
      books,
      cancelImport,
      cloudPacks,
      cloudPacksError,
      cloudPacksStatus,
      deleteBook,
      dismissPendingBinding,
      downloadCloudPack,
      downloadingPackId,
      errorMessage,
      hasClubSession,
      importArticle,
      importEpubBytes,
      importJob,
      importPackBytes,
      importPackBytesForBook,
      importTxtBytes,
      pendingBinding,
      previewBookRemoval,
      readBookDetail,
      refresh,
      refreshCloudPacks,
      saveCheckin,
      status,
    ],
  );
}
