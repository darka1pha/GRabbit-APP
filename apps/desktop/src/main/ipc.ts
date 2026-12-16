import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  AddHttpDownloadRequestSchema,
  AddMediaDownloadRequestSchema,
  AddTorrentDownloadRequestSchema,
  ChecksumAlgorithmSchema,
  describeIssue,
  FileFiltersSchema,
  HeadersSchema,
  IdListSchema,
  IdSchema,
  MoveDirectionSchema,
  QueuePatchSchema,
  SettingsPatchSchema,
  TorrentFileSelectionSchema,
  TorrentSourceSchema,
  UrlTextSchema,
  z,
  type ZodTypeAny,
} from '@grabbit/schemas';
import {
  IPC,
  type AddHttpDownloadRequest,
  type AddMediaDownloadRequest,
  type AddTorrentDownloadRequest,
  type AppSettings,
  type ChecksumAlgorithm,
  type DeepPartial,
  type DownloadQueue,
  type LanTransferInfo,
  type ProbeResult,
  type ToolInfo,
} from '../shared/types';
import type { DownloadManager } from './downloads/manager';
import { probeUrl } from './downloads/http-engine';
import { categoryForFileName, categoryForMime, extensionForMime } from './downloads/categories';
import { filenameFromUrl } from './downloads/http-client';
import type { SettingsService } from './settings';
import type { PlatformRouter } from './media/router';
import type { MusicRecognizer } from './media/recognizer';
import { YtDlpRunner } from './media/ytdlp-runner';
import { FFmpegRunner } from './media/ffmpeg-runner';
import { FFprobeRunner } from './media/ffprobe-runner';
import { getMediaConfig } from './media/config';
import { codeOf } from './media/errors';
import { sanitizeFilename, splitExtension } from './media/filename';
import { parseHttpUrl } from './media/url-parser';
import { installAria2, installFfmpeg, installYtDlp } from './paths';
import { builtInCookiesPath, captureCookiesWithBuiltInWindow, clearBuiltInCookies } from './media/cookie-capture';
import type { ClipboardWatcher } from './clipboard-watcher';
import type { AutoUpdaterService } from './updater';
import type { Aria2Service } from './downloads/aria2';
import type { GrabPillManager } from './grab-pill';
import { logger } from './logger';
import { buildDiagnosticsReport } from './diagnostics';

export interface IpcDeps {
  getWindow(): BrowserWindow | null;
  settings: SettingsService;
  manager: DownloadManager;
  router: PlatformRouter;
  recognizer: MusicRecognizer;
  clipboardWatcher: ClipboardWatcher;
  refreshBinaries(): void;
  appVersion: string;
  dataDir: string;
  updater: AutoUpdaterService;
  grabPill: GrabPillManager;
  aria2: Aria2Service;
  isRpcRunning?(): boolean;
  createTransferLink?(itemId: string): LanTransferInfo | null;
  toggleMiniMode?(enable?: boolean): boolean;
  isMiniMode?(): boolean;
}

/**
 * Returns the machine's first non-loopback, non-link-local IPv4 address for LAN pairing & Wi-Fi handoff.
 */
export function getPrimaryLanIp(): string | undefined {
  try {
    const nets = networkInterfaces();
    for (const iface of Object.values(nets)) {
      for (const addr of iface ?? []) {
        if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
          return addr.address;
        }
      }
    }
  } catch {
    // ignore network enumeration failures
  }
  return undefined;
}

 
type Handler = (...args: any[]) => unknown;

/** The renderer sent arguments of the wrong shape. */
export class InvalidRequestError extends Error {
  public readonly code = 'INVALID_REQUEST';
}

/**
 * Checks a handler's arguments against one schema per parameter. Missing trailing arguments are
 * read as undefined, extra ones are dropped, and unknown object keys are stripped.
 */
export function parseArgs(channel: string, schemas: ZodTypeAny[], args: unknown[]): unknown[] {
  return schemas.map((schema, index) => {
    const result = schema.safeParse(args[index]);
    if (!result.success) {
      throw new InvalidRequestError(`Invalid argument ${index + 1} for ${channel}: ${describeIssue(result.error)}`);
    }
    return result.data;
  });
}

const optional = <T extends ZodTypeAny>(schema: T) => schema.nullish().transform((v) => v ?? undefined);
const pathText = z.string().min(1).max(4096);

/** Every handler answers { ok, data } / { ok: false, error } so error codes survive IPC. */
function handle(channel: string, schemas: ZodTypeAny[], fn: Handler): void {
  ipcMain.handle(channel, async (_event, ...args: unknown[]) => {
    try {
      return { ok: true, data: await fn(...parseArgs(channel, schemas, args)) };
    } catch (err) {
      const code = codeOf(err);
      logger.warn({ channel, code, err }, 'IPC handler failed');
      return { ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } };
    }
  });
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** aria2's version: from the running engine, or by asking the binary itself. */
async function aria2Version(aria2: Aria2Service): Promise<string | null> {
  if (aria2.getVersion()) return aria2.getVersion();
  const binary = aria2.binaryPath();
  if (!existsSync(binary)) return null;
  return new Promise((resolve) => {
    execFile(binary, ['--version'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      const match = /aria2 version (\S+)/i.exec(String(stdout));
      resolve(err || !match ? null : match[1]);
    });
  });
}

export function registerIpc(deps: IpcDeps): void {
  const { settings, manager, router, recognizer } = deps;
  const ytdlp = new YtDlpRunner();

  handle(IPC.settingsGet, [], () => settings.get());
  handle(IPC.settingsUpdate, [SettingsPatchSchema], (patch: DeepPartial<AppSettings>) => settings.update(patch));

  handle(IPC.chooseDirectory, [optional(z.string().max(4096))], async (current?: string) => {
    const win = deps.getWindow();
    const options: Electron.OpenDialogOptions = { properties: ['openDirectory', 'createDirectory'], defaultPath: current };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0];
  });

  handle(IPC.chooseFile, [optional(FileFiltersSchema)], async (filters?: { name: string; extensions: string[] }[]) => {
    const win = deps.getWindow();
    const options: Electron.OpenDialogOptions = { properties: ['openFile'], filters };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0];
  });

  // ------------------------------------------------------------ downloads
  handle(IPC.downloadsList, [], () => manager.list());
  handle(IPC.downloadsProbe, [UrlTextSchema, optional(HeadersSchema)], async (url: string, headers?: Record<string, string>): Promise<ProbeResult> => {
    const parsed = parseHttpUrl(url).toString();
    const info = await probeUrl(parsed, { 'User-Agent': settings.get().userAgent, ...(headers ?? {}) });
    let fileName = sanitizeFilename(info.serverFileName ?? filenameFromUrl(parsed) ?? '', 'download');
    if (!splitExtension(fileName).ext) {
      const ext = extensionForMime(info.mimeType);
      if (ext) fileName = `${fileName}.${ext}`;
    }
    const byName = categoryForFileName(fileName);
    return {
      url: parsed,
      finalUrl: info.finalUrl,
      fileName,
      totalBytes: info.totalBytes,
      resumable: info.resumable,
      mimeType: info.mimeType,
      category: byName !== 'other' ? byName : (categoryForMime(info.mimeType) ?? 'other'),
    };
  });
  handle(IPC.downloadsAddHttp, [z.array(AddHttpDownloadRequestSchema).max(5000)], (requests: AddHttpDownloadRequest[]) => manager.addHttp(requests));
  handle(IPC.downloadsAddMedia, [z.array(AddMediaDownloadRequestSchema).max(5000)], (requests: AddMediaDownloadRequest[]) => manager.addMedia(requests));
  handle(IPC.downloadsAddTorrent, [z.array(AddTorrentDownloadRequestSchema).min(1).max(500)], (requests: AddTorrentDownloadRequest[]) =>
    manager.addTorrent(requests)
  );
  handle(IPC.downloadsInspectTorrent, [TorrentSourceSchema], (source: { magnet?: string; torrentPath?: string }) => manager.inspectTorrent(source));
  handle(IPC.downloadsSetTorrentFiles, [IdSchema, TorrentFileSelectionSchema], (id: string, selected: number[]) => manager.setTorrentFiles(id, selected));
  handle(IPC.downloadsPause, [IdListSchema], (ids: string[]) => manager.pause(ids));
  handle(IPC.downloadsResume, [IdListSchema], (ids: string[]) => manager.resume(ids));
  handle(IPC.downloadsRetry, [IdListSchema], (ids: string[]) => manager.retry(ids));
  handle(IPC.downloadsRemove, [IdListSchema, optional(z.boolean())], (ids: string[], deleteFiles: boolean) => manager.remove(ids, deleteFiles));
  handle(IPC.downloadsClearCompleted, [], () => manager.clearCompleted());
  handle(IPC.downloadsPauseAll, [], () => manager.pauseAll());
  handle(IPC.downloadsResumeAll, [], () => manager.resumeAll());
  handle(IPC.downloadsMove, [IdSchema, MoveDirectionSchema], (id: string, direction: 'up' | 'down' | 'top' | 'bottom') => manager.move(id, direction));
  handle(IPC.downloadsChangeUrl, [IdSchema, UrlTextSchema], (id: string, url: string) => manager.changeUrl(id, url));
  handle(IPC.downloadsSetSpeedLimit, [IdSchema, z.number().finite().nonnegative()], (id: string, kbps: number) => manager.setSpeedLimit(id, kbps));
  handle(IPC.downloadsVerify, [IdSchema, ChecksumAlgorithmSchema, optional(z.string().max(256))], (id: string, algorithm: ChecksumAlgorithm, expected?: string) =>
    manager.verifyChecksum(id, algorithm, expected)
  );
  handle(IPC.downloadsOpenFile, [IdSchema], async (id: string) => {
    const item = manager.get(id);
    if (!item?.filePath || !existsSync(item.filePath)) throw new Error('The file was moved or deleted');
    const error = await shell.openPath(item.filePath);
    if (error) throw new Error(error);
  });
  handle(IPC.downloadsShowInFolder, [IdSchema], async (id: string) => {
    const item = manager.get(id);
    if (!item) return;
    if (item.filePath && existsSync(item.filePath)) shell.showItemInFolder(item.filePath);
    else if (existsSync(item.directory)) await shell.openPath(item.directory);
    else if (existsSync(dirname(item.directory))) await shell.openPath(dirname(item.directory));
  });
  handle(IPC.downloadsCopyUrl, [IdSchema], (id: string) => {
    const item = manager.get(id);
    if (!item) return;
    deps.clipboardWatcher.ignore(item.url);
    clipboard.writeText(item.url);
  });

  handle(IPC.downloadsCreateTransferLink, [IdSchema], (id: string) => {
    return deps.createTransferLink ? deps.createTransferLink(id) : null;
  });
  handle(IPC.downloadsStopSeeding, [IdSchema], (id: string) => manager.stopSeeding(id));
  handle(IPC.downloadsExportList, [], () => manager.exportList());
  handle(IPC.downloadsImportList, [z.string().max(2_000_000)], (payload: string) => manager.importList(payload));

  handle(IPC.downloadsWatchSegments, [IdListSchema], (ids: string[]) => manager.watchSegments(ids));

  // ------------------------------------------------------------ queues
  handle(IPC.queuesList, [], () => manager.listQueues());
  handle(IPC.queuesCreate, [z.string().max(120), optional(QueuePatchSchema)], (name: string, options?: Partial<DownloadQueue>) => manager.createQueue(name, options));
  handle(IPC.queuesUpdate, [IdSchema, QueuePatchSchema], (id: string, patch: Partial<DownloadQueue>) => manager.updateQueue(id, patch));
  handle(IPC.queuesDelete, [IdSchema], (id: string) => manager.deleteQueue(id));
  handle(IPC.queuesStart, [IdSchema], (id: string) => manager.startQueue(id));
  handle(IPC.queuesStop, [IdSchema], (id: string) => manager.stopQueue(id));
  handle(IPC.queuesMoveItem, [IdSchema, IdSchema], (itemId: string, targetQueueId: string) => manager.moveItemToQueue(itemId, targetQueueId));
  handle(IPC.queuesReorder, [IdSchema, IdListSchema], (queueId: string, order: string[]) => manager.reorderQueue(queueId, order));

  // ------------------------------------------------------------ media
  handle(IPC.mediaResolve, [z.string().trim().min(1).max(8192)], (url: string) => router.resolve(url));
  handle(IPC.mediaSearch, [z.string().trim().min(1).max(500), optional(z.number().int().min(1).max(50))], (query: string, limit?: number) => router.search(query, limit ?? 15));
  handle(
    IPC.mediaCaptureCookies,
    [z.enum(['youtube', 'instagram', 'twitter', 'spotify'])],
    async (site: 'youtube' | 'instagram' | 'twitter' | 'spotify') => {
      const result = await captureCookiesWithBuiltInWindow(site, deps.dataDir, deps.getWindow());
      if (result.count > 0) {
        settings.update({ media: { cookiesFile: result.cookiesFile } });
      }
      return result;
    }
  );
  handle(IPC.mediaClearBuiltInCookies, [], async () => {
    await clearBuiltInCookies(deps.dataDir);
    const current = settings.get().media.cookiesFile;
    if (current && resolve(current).toLowerCase() === resolve(builtInCookiesPath(deps.dataDir)).toLowerCase()) {
      settings.update({ media: { cookiesFile: '' } });
    }
  });

  // ------------------------------------------------------------ recognition
  handle(IPC.recognizeFile, [pathText], (path: string) => recognizer.identifyFile(path));
  handle(IPC.recognizeUrl, [UrlTextSchema], (url: string) => recognizer.identifyUrl(parseHttpUrl(url).toString()));

  // ------------------------------------------------------------ tools
  handle(IPC.toolsInfo, [], async (): Promise<ToolInfo> => {
    const cfg = getMediaConfig();
    const [y, f, p] = await Promise.all([ytdlp.getVersion(), new FFmpegRunner().getVersion(), new FFprobeRunner().getVersion()]);
    const lanIp = getPrimaryLanIp();
    return {
      ytdlp: { path: cfg.ytdlpPath, version: y },
      ffmpeg: { path: cfg.ffmpegPath, version: f },
      ffprobe: { path: cfg.ffprobePath, version: p },
      aria2: { path: deps.aria2.binaryPath(), version: await aria2Version(deps.aria2) },
      appVersion: deps.appVersion,
      dataDir: deps.dataDir,
      lanIp,
      rpcRunning: deps.isRpcRunning?.() ?? false,
    };
  });
  handle(IPC.toolsUpdateYtDlp, [], async () => {
    if (!existsSync(getMediaConfig().ytdlpPath)) {
      const path = await installYtDlp();
      deps.refreshBinaries();
      return `Installed yt-dlp to ${path}`;
    }
    return ytdlp.selfUpdate();
  });
  handle(IPC.toolsInstall, [z.enum(['yt-dlp', 'ffmpeg', 'aria2'])], async (tool: 'yt-dlp' | 'ffmpeg' | 'aria2') => {
    if (tool === 'yt-dlp') {
      const path = await installYtDlp();
      deps.refreshBinaries();
      return `Installed yt-dlp to ${path}`;
    }
    if (tool === 'ffmpeg') {
      const dir = await installFfmpeg();
      deps.refreshBinaries();
      return `Installed FFmpeg & FFprobe to ${dir}`;
    }
    const path = await installAria2();
    deps.refreshBinaries();
    return `Installed aria2c to ${path}`;
  });

  // ------------------------------------------------------------ updater
  handle(IPC.updaterGetStatus, [], () => deps.updater.getStatus());
  handle(IPC.updaterCheck, [], () => deps.updater.checkForUpdates());
  handle(IPC.updaterDownload, [], () => deps.updater.downloadUpdate());
  handle(IPC.updaterInstall, [], () => deps.updater.quitAndInstall());

  // ------------------------------------------------------------ grab pill
  handle(IPC.pillShow, [], () => deps.grabPill.show());
  handle(IPC.pillHide, [], () => deps.grabPill.hide());
  handle(IPC.pillSubmit, [z.string().max(8192), optional(z.enum(['grab', 'download']))], (url: string, action?: 'grab' | 'download') => {
    deps.grabPill.submit(url, action);
  });

  // ------------------------------------------------------------ shell
  handle(IPC.toggleMiniMode, [optional(z.boolean())], (enable?: boolean) => {
    return deps.toggleMiniMode ? deps.toggleMiniMode(enable) : false;
  });

  handle(IPC.isMiniMode, [], () => {
    return deps.isMiniMode ? deps.isMiniMode() : false;
  });

  handle(IPC.openExternal, [z.string().min(1).max(8192)], async (url: string) => {
    if (!isHttpUrl(url) && !url.startsWith('spotify:')) throw new Error('Only web links can be opened');
    await shell.openExternal(url);
  });
  handle(IPC.openPath, [pathText], async (path: string) => {
    // Only folders the app itself manages: the download folder, the data folder and item folders
    const wanted = resolve(path).toLowerCase();
    const allowed = [settings.get().downloadDir, deps.dataDir, ...manager.list().map((item) => item.directory)];
    if (!allowed.some((dir) => dir && resolve(dir).toLowerCase() === wanted)) {
      throw new InvalidRequestError('That folder cannot be opened from here');
    }
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  });

  handle(IPC.exportDiagnostics, [], async (): Promise<string | null> => {
    const cfg = getMediaConfig();
    const [y, f, p, a] = await Promise.all([
      ytdlp.getVersion().catch(() => null),
      new FFmpegRunner().getVersion().catch(() => null),
      new FFprobeRunner().getVersion().catch(() => null),
      aria2Version(deps.aria2).catch(() => null),
    ]);
    const report = buildDiagnosticsReport({
      appVersion: deps.appVersion,
      electronVersion: process.versions.electron,
      settings: settings.get(),
      tools: {
        'yt-dlp': { path: cfg.ytdlpPath, version: y },
        ffmpeg: { path: cfg.ffmpegPath, version: f },
        ffprobe: { path: cfg.ffprobePath, version: p },
        aria2: { version: a },
      },
      items: manager.list(),
      logDir: join(deps.dataDir, 'logs'),
    });
    const options = {
      title: 'Export diagnostics',
      defaultPath: join(app.getPath('desktop'), `grabbit-diagnostics-${new Date().toISOString().slice(0, 10)}.txt`),
      filters: [{ name: 'Text', extensions: ['txt'] }],
    };
    const win = deps.getWindow();
    const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    await writeFile(result.filePath, report, 'utf8');
    shell.showItemInFolder(result.filePath);
    return result.filePath;
  });
}
