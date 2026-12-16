import { randomUUID } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { shell } from 'electron';
import { StoredDownloadItemSchema, StoredQueueSchema } from '@grabbit/schemas';
import { isHttpUrl, isMagnetLink, magnetFor, matchDomainPattern, parseMagnet, type TorrentMetadata } from '@grabbit/utils';
import type {
  AddHttpDownloadRequest,
  AddMediaDownloadRequest,
  AddTorrentDownloadRequest,
  AfterQueueAction,
  AppSettings,
  Category,
  ChecksumAlgorithm,
  DownloadItem,
  DownloadProgressPatch,
  DownloadQueue,
  DownloadStatus,
  TorrentFileInfo,
  TorrentPreview,
} from '../../shared/types';
import { codeOf, JobCancelledError, TorrentError } from '../media/errors';
import { sanitizeFilename, splitExtension } from '../media/filename';
import { parseHttpUrl } from '../media/url-parser';
import type { PlatformRouter } from '../media/router';
import { logger } from '../logger';
import { JsonStore } from '../store';
import { CATEGORY_FOLDERS, categoryForFileName, categoryForMime, extensionForMime } from './categories';
import { filenameFromUrl } from './http-client';
import { HttpDownloadTask, ProbeInfo, ResourceChangedError } from './http-engine';
import { MediaDownloadTask } from './media-engine';
import { TorrentDownloadTask, TorrentSelectionNeededError, type TorrentPlacement } from './torrent-engine';
import type { Aria2Rpc } from './aria2';
import { hashFile, moveFile, uniqueFileName } from './files';
import { RateLimiter } from './throttle';
import { insideWindow, ScheduleTracker } from './scheduler';
import { executePostDownloadAutomation } from './automation';
import { applySelection, categoryForTorrent, readTorrentFile, selectedBytes } from './torrent-files';

const TICK_MS = 500;
const FLUSH_MS = 250;
const ACTIVE_STATUSES: DownloadStatus[] = ['starting', 'downloading', 'processing'];
const TERMINAL_STATUSES: DownloadStatus[] = ['completed', 'error'];
const MAX_HISTORY_ITEMS = 5000;
const MAX_AUTO_RESTARTS = 2;

/** The torrent engine (aria2), when this build has one. */
export interface TorrentEngineDeps {
  rpc(): Promise<Aria2Rpc>;
  /** aria2 options for every new torrent (seeding). */
  options(): Record<string, string>;
  /** Overall torrent download cap, following the app's global speed limit (bytes/s). */
  setDownloadLimit?(bytesPerSecond: number): void;
  /** No torrent is running any more. */
  onIdle?(): void;
}

export interface ManagerDeps {
  dataDir: string;
  tempRoot: string;
  router: PlatformRouter;
  torrent?: TorrentEngineDeps;
  getSettings(): AppSettings;
  /** Whole items: new downloads and every change other than running progress. */
  onItemsChanged(items: DownloadItem[]): void;
  /** Running progress of active downloads (small patches, sent every flush). */
  onItemsProgress?(patches: DownloadProgressPatch[]): void;
  onItemsRemoved(ids: string[]): void;
  onOrderChanged(ids: string[]): void;
  onQueuesChanged?(queues: DownloadQueue[]): void;
  onCompleted(item: DownloadItem): void;
  onFailed(item: DownloadItem): void;
  /** A torrent paused itself to ask which files to download. */
  onNeedsSelection?(item: DownloadItem): void;
  /**
   * Nothing is left to download (and at least one download finished during this run).
   * `action` is set when a queue that just finished asked for a specific action; otherwise
   * the global after-queue setting applies.
   */
  onQueueDrained(action?: AfterQueueAction): void;
  onAggregateProgress(progress: {
    fraction: number | null;
    active: number;
    /** Bytes per second across running downloads. */
    speed: number;
    hasError?: boolean;
    hasPaused?: boolean;
  }): void;
}

interface RunningEntry {
  controller: AbortController;
  promise: Promise<void>;
  http?: HttpDownloadTask;
  torrent?: TorrentDownloadTask;
  /** What the item becomes once its task stops after an abort. */
  stopAs: DownloadStatus;
  lastBytes: number;
}

export class DownloadManager {
  private items = new Map<string, DownloadItem>();
  private order: string[] = [];
  private queues = new Map<string, DownloadQueue>();
  private running = new Map<string, RunningEntry>();
  private limiters = new Map<string, RateLimiter>();
  private restarts = new Map<string, number>();
  private dirty = new Set<string>();
  /** Items whose running numbers changed but nothing else did. */
  private progressDirty = new Set<string>();
  /** Downloads whose progress patches carry live segment data. */
  private watchedSegments = new Set<string>();
  private statusFlags = { hasError: false, hasPaused: false, stale: true };
  private activeStore: JsonStore<DownloadItem[]>;
  private historyStore: JsonStore<DownloadItem[]>;
  private legacyStore: JsonStore<DownloadItem[]>;
  private queueStore: JsonStore<DownloadQueue[]>;
  private globalLimiter = new RateLimiter();
  private flushTimer: NodeJS.Timeout | null = null;
  private tickTimer: NodeJS.Timeout | null = null;
  private finishedSinceIdle = 0;
  private ticksSinceSave = 0;
  private schedules = new ScheduleTracker();
  /** Power action requested by a finished queue, run once everything else is done too. */
  private pendingAfter: AfterQueueAction | null = null;
  /** Finished torrents aria2 is still seeding: item id -> aria2 gid. */
  private seeding = new Map<string, string>();
  private lastGlobalMaxConcurrent: number | null = null;

  constructor(private readonly deps: ManagerDeps) {
    this.activeStore = new JsonStore<DownloadItem[]>(join(deps.dataDir, 'active.json'), 500);
    this.historyStore = new JsonStore<DownloadItem[]>(join(deps.dataDir, 'history.json'), 2000);
    this.legacyStore = new JsonStore<DownloadItem[]>(join(deps.dataDir, 'downloads.json'), 1500);
    this.queueStore = new JsonStore<DownloadQueue[]>(join(deps.dataDir, 'queues.json'), 1500);
  }

  // ---------------------------------------------------------------- lifecycle

  public init(): void {
    const settings = this.deps.getSettings();

    const defaultQueues: DownloadQueue[] = [
      {
        id: 'main',
        name: 'Main Queue',
        enabled: true,
        maxConcurrent: settings.maxConcurrent,
        order: [],
      },
      {
        id: 'scheduled',
        name: 'Scheduled Queue',
        enabled: false,
        maxConcurrent: 1,
        scheduler: { enabled: true, startTime: '02:00', stopTime: '08:00' },
        afterQueue: 'stopQueue',
        order: [],
      },
    ];

    const loadedQueues: DownloadQueue[] = [];
    for (const raw of this.queueStore.load(defaultQueues, Array.isArray)) {
      const parsed = StoredQueueSchema.safeParse(raw);
      if (parsed.success) loadedQueues.push(parsed.data as DownloadQueue);
      else logger.warn({ issue: parsed.error.issues[0] }, 'Dropped an unreadable queue from queues.json');
    }
    for (const q of (loadedQueues.length > 0 ? loadedQueues : defaultQueues)) {
      this.queues.set(q.id, { ...q, order: q.order || [] });
    }
    if (!this.queues.has('main')) {
      this.queues.set('main', defaultQueues[0]);
    }

    const inQueueOrder = new Map<string, Set<string>>();
    for (const q of this.queues.values()) inQueueOrder.set(q.id, new Set(q.order));

    const legacyPath = join(this.deps.dataDir, 'downloads.json');
    const hasLegacy = existsSync(legacyPath);

    const rawItems: { source: string; item: unknown }[] = [];
    for (const raw of this.activeStore.load([], Array.isArray)) {
      rawItems.push({ source: 'active.json', item: raw });
    }
    for (const raw of this.historyStore.load([], Array.isArray)) {
      rawItems.push({ source: 'history.json', item: raw });
    }
    if (hasLegacy) {
      for (const raw of this.legacyStore.load([], Array.isArray)) {
        rawItems.push({ source: 'downloads.json', item: raw });
      }
    }

    for (const { source, item: raw } of rawItems) {
      const parsed = StoredDownloadItemSchema.safeParse(raw);
      if (!parsed.success) {
        logger.warn({ issue: parsed.error.issues[0] }, `Dropped an unreadable entry from ${source}`);
        continue;
      }
      const item = parsed.data as unknown as DownloadItem;
      if (this.items.has(item.id)) continue;
      if (item.kind === 'torrent' && !item.torrent?.infoHash) {
        logger.warn({ id: item.id }, `Dropped a torrent without an info hash from ${source}`);
        continue;
      }
      if (ACTIVE_STATUSES.includes(item.status)) item.status = settings.resumeOnStartup ? 'queued' : 'paused';
      item.speed = 0;
      item.eta = null;
      item.activeConnections = 0;

      // Assign to main queue if queueId is missing or unknown
      if (!item.queueId || !this.queues.has(item.queueId)) {
        item.queueId = 'main';
      }
      const known = inQueueOrder.get(item.queueId)!;
      if (!known.has(item.id)) {
        known.add(item.id);
        this.queues.get(item.queueId)!.order.push(item.id);
      }

      this.items.set(item.id, item);
      this.order.push(item.id);
    }

    if (hasLegacy) {
      const active = this.order
        .map((id) => this.items.get(id)!)
        .filter((it) => it && !TERMINAL_STATUSES.includes(it.status));
      this.activeStore.saveSync(active);
      this.historyStore.saveSync(this.getCappedHistory(false));
      try {
        renameSync(legacyPath, `${legacyPath}.migrated`);
      } catch (err) {
        logger.warn({ err, legacyPath }, 'Could not rename migrated downloads.json');
      }
    }
    this.lastGlobalMaxConcurrent = settings.maxConcurrent;
    this.applySettings(settings);
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.pump();
  }

  public applySettings(settings: AppSettings): void {
    if (this.lastGlobalMaxConcurrent !== null && settings.maxConcurrent !== this.lastGlobalMaxConcurrent) {
      this.lastGlobalMaxConcurrent = settings.maxConcurrent;
      const mainQueue = this.queues.get('main');
      if (mainQueue && mainQueue.maxConcurrent !== settings.maxConcurrent) {
        mainQueue.maxConcurrent = settings.maxConcurrent;
        this.persistQueues();
      }
    } else if (this.lastGlobalMaxConcurrent === null) {
      this.lastGlobalMaxConcurrent = settings.maxConcurrent;
    }
    this.updateEffectiveSpeedLimit();
    this.pump();
  }

  private updateEffectiveSpeedLimit(now = new Date()): void {
    const settings = this.deps.getSettings();
    const speedSched = settings.speedSchedule;
    let targetKBps = settings.globalSpeedLimitKBps;
    if (speedSched?.enabled) {
      const inside = insideWindow(speedSched, now);
      if (inside) {
        targetKBps = speedSched.speedLimitKBps;
      }
    }
    const targetRate = Math.max(0, targetKBps) * 1024;
    if (this.globalLimiter.rate !== targetRate) {
      this.globalLimiter.setRate(targetRate);
    }
    this.deps.torrent?.setDownloadLimit?.(targetRate);
  }

  /** Stops every task and saves synchronously (app quit). Running items resume next launch. */
  public shutdown(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    const resume = this.deps.getSettings().resumeOnStartup;
    for (const [id, entry] of this.running) {
      entry.stopAs = resume ? 'queued' : 'paused';
      const item = this.items.get(id);
      if (item) item.status = entry.stopAs;
      entry.controller.abort(new JobCancelledError());
    }
    const active = this.order
      .map((id) => this.items.get(id)!)
      .filter((it) => it && !TERMINAL_STATUSES.includes(it.status));
    this.activeStore.saveSync(active);
    this.historyStore.saveSync(this.getCappedHistory(false));
    this.queueStore.saveSync(Array.from(this.queues.values()));
  }

  // ---------------------------------------------------------------- queries

  public list(): DownloadItem[] {
    return this.snapshot();
  }

  private snapshot(): DownloadItem[] {
    return this.order.map((id) => this.items.get(id)!).filter(Boolean);
  }

  public get(id: string): DownloadItem | undefined {
    return this.items.get(id);
  }

  public hasActive(): boolean {
    return this.running.size > 0;
  }

  public hasActiveTorrents(): boolean {
    return [...this.running.keys()].some((id) => this.items.get(id)?.kind === 'torrent');
  }

  // ---------------------------------------------------------------- adding

  private directoryFor(category: Category): string {
    const settings = this.deps.getSettings();
    return settings.categorySubfolders ? join(settings.downloadDir, CATEGORY_FOLDERS[category]) : settings.downloadDir;
  }

  /** Names other unfinished downloads in `directory` will use. */
  private reservedNames(directory: string, exceptId?: string): Set<string> {
    const names = new Set<string>();
    for (const item of this.items.values()) {
      if (item.id !== exceptId && item.status !== 'completed' && item.directory === directory) {
        names.add(item.fileName.toLowerCase());
      }
    }
    return names;
  }

  public addHttp(requests: AddHttpDownloadRequest[]): DownloadItem[] {
    const settings = this.deps.getSettings();
    const added: DownloadItem[] = [];
    for (const req of requests) {
      const url = parseHttpUrl(req.url).toString();
      const lockedName = req.fileName?.trim() ? sanitizeFilename(req.fileName) : undefined;
      const guessed = lockedName ?? sanitizeFilename(filenameFromUrl(url) ?? '', 'download');
      const parsedHost = new URL(url).hostname;
      const siteRule = (settings.siteRules ?? []).find((r) => matchDomainPattern(parsedHost, r.domainPattern));
      const category = req.category ?? categoryForFileName(guessed);
      const directory = req.directory?.trim() || siteRule?.customDirectory?.trim() || this.directoryFor(category);
      const queueId = req.queueId && this.queues.has(req.queueId) ? req.queueId : 'main';
      const mergedHeaders = {
        ...(siteRule?.headers ?? {}),
        ...(req.headers ?? {}),
      };
      const effectiveConns = req.connections ?? siteRule?.maxConnections ?? settings.defaultConnections;
      const effectiveSpeedKBps = req.speedLimitKBps ?? siteRule?.speedLimitKBps ?? 0;
      const item: DownloadItem = {
        id: randomUUID(),
        kind: 'http',
        url,
        referrer: req.referrer?.trim() || undefined,
        publicOnly: req.publicOnly || undefined,
        fileName: uniqueFileName(directory, guessed, this.reservedNames(directory)),
        fileNameLocked: Boolean(lockedName),
        directory,
        autoPlace: !req.directory && !req.category && !siteRule?.customDirectory,
        category,
        queueId,
        status: req.startPaused ? 'paused' : 'queued',
        totalBytes: null,
        receivedBytes: 0,
        speed: 0,
        eta: null,
        resumable: false,
        connections: Math.max(1, Math.min(32, effectiveConns)),
        activeConnections: 0,
        headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
        speedLimit: effectiveSpeedKBps ? effectiveSpeedKBps * 1024 : 0,
        checksum: req.checksum?.expected
          ? { algorithm: req.checksum.algorithm, expected: req.checksum.expected.trim().toLowerCase() }
          : undefined,
        retries: 0,
        createdAt: Date.now(),
      };
      this.insert(item);
      added.push(item);
    }
    if (added.length > 0) this.persistQueues();
    this.persist();
    this.pump();
    return added;
  }

  public addMedia(requests: AddMediaDownloadRequest[]): DownloadItem[] {
    const added: DownloadItem[] = [];
    for (const req of requests) {
      const ext = req.format === 'audio' ? (req.qualityId === 'm4a' ? 'm4a' : req.qualityId === 'flac' ? 'flac' : 'mp3') : 'mp4';
      const category: Category = req.format === 'audio' ? 'music' : 'video';
      const directory = req.directory?.trim() || this.directoryFor(category);
      const queueId = req.queueId && this.queues.has(req.queueId) ? req.queueId : 'main';
      const name = sanitizeFilename(`${req.title}.${ext}`, `${req.platform}-${req.mediaId}.${ext}`);
      const item: DownloadItem = {
        id: randomUUID(),
        kind: 'media',
        url: req.url,
        fileName: uniqueFileName(directory, name, this.reservedNames(directory)),
        directory,
        category,
        queueId,
        status: req.startPaused ? 'paused' : 'queued',
        totalBytes: req.estimatedSizeBytes ?? null,
        receivedBytes: 0,
        speed: 0,
        eta: null,
        percent: 0,
        resumable: true,
        connections: 1,
        activeConnections: 0,
        retries: 0,
        createdAt: Date.now(),
        media: {
          platform: req.platform,
          mediaId: req.mediaId,
          format: req.format,
          qualityId: req.qualityId,
          title: req.title,
          author: req.author,
          thumbnailUrl: req.thumbnailUrl,
          durationSeconds: req.durationSeconds,
          estimatedSizeBytes: req.estimatedSizeBytes,
          subtitles: req.subtitles,
          subtitleLang: req.subtitleLang,
          embedChapters: req.embedChapters,
          sponsorBlock: req.sponsorBlock,
          timeRange: req.timeRange,
        },
      };
      this.insert(item);
      added.push(item);
    }
    if (added.length > 0) this.persistQueues();
    this.persist();
    this.pump();
    return added;
  }

  private torrentsDir(): string {
    return join(this.deps.dataDir, 'torrents');
  }

  private findTorrent(infoHash: string, unfinishedOnly: boolean): DownloadItem | undefined {
    for (const item of this.items.values()) {
      if (item.kind === 'torrent' && item.torrent?.infoHash === infoHash && (!unfinishedOnly || item.status !== 'completed')) return item;
    }
    return undefined;
  }

  /**
   * Chooses the folder a torrent downloads into. aria2 writes `<directory>/<name>`; when that
   * name is already taken by something that is not this torrent's own partial download, the
   * torrent gets a folder of its own so nothing existing is ever overwritten.
   */
  private placeTorrent(item: DownloadItem, name: string, files: { path: string; length: number }[]): void {
    if (item.autoPlace) {
      item.category = categoryForTorrent(name, files);
      item.directory = this.directoryFor(item.category);
    }
    const root = join(item.directory, name);
    const ownPartial = existsSync(`${root}.aria2`);
    const takenByOther = [...this.items.values()].some(
      (other) => other.id !== item.id && other.directory === item.directory && other.fileName.toLowerCase() === name.toLowerCase()
    );
    if ((existsSync(root) && !ownPartial) || takenByOther) {
      item.directory = join(item.directory, uniqueFileName(item.directory, name, this.reservedNames(item.directory, item.id)));
    }
    item.fileName = sanitizeFilename(name, item.fileName);
  }

  /** What the add dialog shows for a magnet link or .torrent file, without adding it. */
  public async inspectTorrent(source: { magnet?: string; torrentPath?: string }): Promise<TorrentPreview> {
    if (source.magnet) {
      const magnet = parseMagnet(source.magnet);
      if (!magnet) throw new TorrentError('That is not a valid magnet link', 'TORRENT_INVALID');
      return {
        infoHash: magnet.infoHash,
        name: magnet.name,
        trackers: magnet.trackers.length,
        existingId: this.findTorrent(magnet.infoHash, true)?.id,
      };
    }
    if (!source.torrentPath) throw new TorrentError('Give a magnet link or a .torrent file', 'TORRENT_INVALID');
    const { meta } = await readTorrentFile(source.torrentPath);
    return {
      infoHash: meta.infoHash,
      name: meta.name,
      totalBytes: meta.totalBytes,
      fileCount: meta.files.length,
      files: meta.files,
      trackers: meta.trackers.length,
      existingId: this.findTorrent(meta.infoHash, true)?.id,
    };
  }

  /**
   * Chooses which files of a torrent to download. A running torrent switches straight away;
   * one that paused to ask stays paused until it is started.
   */
  public async setTorrentFiles(id: string, selected: number[]): Promise<DownloadItem> {
    const item = this.items.get(id);
    const torrent = item?.torrent;
    if (!item || item.kind !== 'torrent' || !torrent) throw new TorrentError('No such torrent', 'TORRENT_INVALID');
    if (!torrent.files) throw new TorrentError('The file list is not known yet', 'TORRENT_INVALID');
    if (item.status === 'completed') throw new TorrentError('This torrent has finished', 'TORRENT_INVALID');
    torrent.files = applySelection(torrent.files, selected);
    torrent.needsSelection = false;
    torrent.pickFiles = false;
    item.totalBytes = selectedBytes(torrent.files);
    await this.running.get(id)?.torrent?.setSelection();
    this.markDirty(item);
    this.persist();
    return item;
  }

  /**
   * Adds torrents from magnet links or .torrent files. A torrent that is already downloading is
   * not added twice. Throws only when nothing could be added.
   */
  public async addTorrent(requests: AddTorrentDownloadRequest[]): Promise<DownloadItem[]> {
    if (!this.deps.torrent) throw new TorrentError('This build has no torrent engine', 'TORRENT_ENGINE_MISSING');
    const added: DownloadItem[] = [];
    let firstError: unknown = null;

    for (const req of requests) {
      try {
        let infoHash: string;
        let name: string | undefined;
        let url: string;
        let source: 'magnet' | 'file';
        let torrentFile: string | undefined;
        let meta: TorrentMetadata | undefined;

        if (req.magnet) {
          const magnet = parseMagnet(req.magnet);
          if (!magnet) throw new TorrentError('That is not a valid magnet link', 'TORRENT_INVALID');
          infoHash = magnet.infoHash;
          name = magnet.name;
          url = req.magnet.trim();
          source = 'magnet';
        } else if (req.torrentPath) {
          const read = await readTorrentFile(req.torrentPath);
          meta = read.meta;
          infoHash = meta.infoHash;
          name = meta.name;
          url = magnetFor(infoHash, name);
          source = 'file';
          // Keep our own copy: the original may be a browser download the user deletes later
          await mkdir(this.torrentsDir(), { recursive: true });
          torrentFile = join(this.torrentsDir(), `${infoHash}.torrent`);
          await writeFile(torrentFile, read.bytes);
        } else {
          throw new TorrentError('Give a magnet link or a .torrent file', 'TORRENT_INVALID');
        }

        if (this.findTorrent(infoHash, true)) {
          throw new TorrentError('This torrent is already in your downloads', 'TORRENT_DUPLICATE');
        }

        const files: TorrentFileInfo[] | undefined = meta
          ? applySelection(meta.files.map((f) => ({ ...f, completedLength: 0 })), req.selectedFiles)
          : undefined;
        // Filed by what was actually chosen: just the images of an album go to Images
        const chosen = files?.filter((f) => f.selected !== false);
        const category: Category = meta && chosen ? categoryForTorrent(meta.name, chosen) : 'other';
        const queueId = req.queueId && this.queues.has(req.queueId) ? req.queueId : 'main';
        const item: DownloadItem = {
          id: randomUUID(),
          kind: 'torrent',
          url,
          fileName: sanitizeFilename(name ?? infoHash, infoHash),
          directory: req.directory?.trim() || this.directoryFor(category),
          autoPlace: !req.directory?.trim(),
          category,
          queueId,
          status: req.startPaused ? 'paused' : 'queued',
          totalBytes: files ? selectedBytes(files) : null,
          receivedBytes: 0,
          speed: 0,
          eta: null,
          percent: 0,
          resumable: true,
          connections: 0,
          activeConnections: 0,
          speedLimit: req.speedLimitKBps ? req.speedLimitKBps * 1024 : 0,
          retries: 0,
          createdAt: Date.now(),
          torrent: { infoHash, source, torrentFile, name, files, pickFiles: !meta && req.pickFiles ? true : undefined },
        };
        // A .torrent file already lists its files, so it is placed now; a magnet once metadata arrives
        if (meta && chosen) {
          this.placeTorrent(item, meta.name, chosen);
          item.autoPlace = false;
        }
        this.insert(item);
        added.push(item);
      } catch (err) {
        firstError ??= err;
        logger.warn({ err }, 'Could not add a torrent');
      }
    }

    if (added.length === 0 && firstError) throw firstError;
    if (added.length > 0) this.persistQueues();
    this.persist();
    this.pump();
    return added;
  }

  /** Adds a new item (fresh id) to the list and its queue. The caller saves the queues once per batch. */
  private insert(item: DownloadItem): void {
    this.items.set(item.id, item);
    this.order.push(item.id);
    this.queues.get(item.queueId || 'main')?.order.push(item.id);
    this.markDirty(item);
  }

  // ---------------------------------------------------------------- control

  public pause(ids: string[]): void {
    for (const id of ids) {
      const item = this.items.get(id);
      if (!item) continue;
      const entry = this.running.get(id);
      if (entry) {
        entry.stopAs = 'paused';
        entry.controller.abort(new JobCancelledError());
      } else if (item.status === 'queued') {
        item.status = 'paused';
        this.markDirty(item);
      }
    }
    this.persist();
  }

  public resume(ids: string[]): void {
    for (const id of ids) {
      const item = this.items.get(id);
      if (!item || this.running.has(id)) continue;
      if (item.status === 'paused' || item.status === 'error') {
        item.status = 'queued';
        item.error = undefined;
        item.errorCode = undefined;
        this.markDirty(item);
      }
    }
    this.persist();
    this.pump();
  }

  public retry(ids: string[]): void {
    for (const id of ids) {
      const item = this.items.get(id);
      if (item) {
        item.retries = 0;
        this.restarts.delete(id);
      }
    }
    this.resume(ids);
  }

  public pauseAll(): void {
    this.pause(this.order.filter((id) => {
      const s = this.items.get(id)?.status;
      return s === 'queued' || (s !== undefined && ACTIVE_STATUSES.includes(s));
    }));
  }

  public resumeAll(): void {
    // A torrent waiting for the user to choose its files is not resumed in bulk
    this.resume(this.order.filter((id) => this.items.get(id)?.status === 'paused' && !this.items.get(id)?.torrent?.needsSelection));
  }

  /** Stops (and awaits) a running task. */
  private async stop(id: string): Promise<void> {
    const entry = this.running.get(id);
    if (!entry) return;
    entry.stopAs = 'paused';
    entry.controller.abort(new JobCancelledError());
    await entry.promise.catch(() => undefined);
  }

  public async remove(ids: string[], deleteFiles: boolean): Promise<void> {
    const removed: string[] = [];
    for (const id of ids) {
      const item = this.items.get(id);
      if (!item) continue;
      await this.stop(id);
      await this.stopSeeding(id);
      await this.discardWork(item);
      if (deleteFiles && item.status === 'completed' && item.filePath && existsSync(item.filePath)) {
        // Recycle Bin, not a permanent delete
        await shell.trashItem(item.filePath).catch((err) => logger.warn({ err }, 'Could not move file to the Recycle Bin'));
      }
      this.items.delete(id);
      this.limiters.delete(id);
      this.restarts.delete(id);
      this.dirty.delete(id);
      this.progressDirty.delete(id);
      this.watchedSegments.delete(id);
      removed.push(id);
    }
    const gone = new Set(removed);
    this.order = this.order.filter((id) => !gone.has(id));
    for (const q of this.queues.values()) {
      q.order = q.order.filter((id) => !gone.has(id));
    }
    this.statusFlags.stale = true;
    this.persistQueues();
    if (removed.length > 0) this.deps.onItemsRemoved(removed);
    this.persist();
    this.pump();
  }

  public async clearCompleted(): Promise<void> {
    await this.remove(
      this.order.filter((id) => this.items.get(id)?.status === 'completed'),
      false
    );
  }

  public move(id: string, direction: 'up' | 'down' | 'top' | 'bottom'): void {
    const index = this.order.indexOf(id);
    if (index < 0) return;
    this.order.splice(index, 1);
    const target =
      direction === 'top' ? 0 : direction === 'bottom' ? this.order.length : direction === 'up' ? Math.max(0, index - 1) : Math.min(this.order.length, index + 1);
    this.order.splice(target, 0, id);
    this.deps.onOrderChanged([...this.order]);

    const item = this.items.get(id);
    if (item?.queueId && this.queues.has(item.queueId)) {
      const q = this.queues.get(item.queueId)!;
      const qIndex = q.order.indexOf(id);
      if (qIndex >= 0) {
        q.order.splice(qIndex, 1);
        const qTarget =
          direction === 'top' ? 0 : direction === 'bottom' ? q.order.length : direction === 'up' ? Math.max(0, qIndex - 1) : Math.min(q.order.length, qIndex + 1);
        q.order.splice(qTarget, 0, id);
        this.persistQueues();
      }
    }

    this.persist();
  }

  public async changeUrl(id: string, url: string): Promise<void> {
    const item = this.items.get(id);
    if (!item) return;
    const parsed = parseHttpUrl(url).toString();
    await this.stop(id);
    item.url = parsed;
    if (item.status !== 'completed') {
      item.status = 'paused';
      item.error = undefined;
      item.errorCode = undefined;
    }
    this.markDirty(item);
    this.persist();
  }

  public setSpeedLimit(id: string, kbps: number): void {
    const item = this.items.get(id);
    if (!item) return;
    item.speedLimit = Math.max(0, kbps) * 1024;
    this.limiters.get(id)?.setRate(item.speedLimit);
    void this.running.get(id)?.torrent?.setSpeedLimit(item.speedLimit);
    this.markDirty(item);
    this.persist();
  }

  public async verifyChecksum(id: string, algorithm: ChecksumAlgorithm, expected?: string): Promise<DownloadItem> {
    const item = this.items.get(id);
    if (!item?.filePath || !existsSync(item.filePath)) throw new Error('The file is not available');
    const actual = await hashFile(item.filePath, algorithm);
    const want = expected?.trim().toLowerCase() || undefined;
    item.checksum = { algorithm, expected: want, actual, verified: want ? want === actual : undefined };
    this.markDirty(item);
    this.persist();
    return item;
  }

  // ---------------------------------------------------------------- scheduling

  private pump(): void {
    const globalMax = this.deps.getSettings().maxConcurrent;
    if (this.running.size >= globalMax) return;

    const activeByQueue = new Map<string, number>();
    for (const id of this.running.keys()) {
      const queueId = this.items.get(id)?.queueId || 'main';
      activeByQueue.set(queueId, (activeByQueue.get(queueId) ?? 0) + 1);
    }

    for (const queue of this.queues.values()) {
      if (!queue.enabled) continue;
      let slots = Math.max(0, queue.maxConcurrent - (activeByQueue.get(queue.id) ?? 0));

      for (const id of queue.order) {
        if (slots <= 0 || this.running.size >= globalMax) break;
        const item = this.items.get(id);
        if (item?.status === 'queued' && !this.running.has(id)) {
          this.start(item);
          slots--;
        }
      }
    }
  }

  // ---------------------------------------------------------------- queues

  public listQueues(): DownloadQueue[] {
    return Array.from(this.queues.values());
  }

  public createQueue(name: string, options?: Partial<DownloadQueue>): DownloadQueue {
    const queue: DownloadQueue = {
      id: randomUUID(),
      name: name.trim() || 'New Queue',
      enabled: false,
      maxConcurrent: options?.maxConcurrent ?? 1,
      scheduler: options?.scheduler,
      afterQueue: options?.afterQueue ?? 'none',
      order: [],
    };
    this.queues.set(queue.id, queue);
    this.persistQueues();
    return queue;
  }

  public updateQueue(id: string, patch: Partial<DownloadQueue>): DownloadQueue {
    const queue = this.queues.get(id);
    if (!queue) throw new Error(`Queue not found: ${id}`);
    if (patch.name !== undefined) queue.name = patch.name.trim();
    if (patch.maxConcurrent !== undefined) queue.maxConcurrent = Math.max(1, Math.min(16, patch.maxConcurrent));
    if (patch.scheduler !== undefined) queue.scheduler = patch.scheduler;
    if (patch.afterQueue !== undefined) queue.afterQueue = patch.afterQueue;
    if (patch.enabled !== undefined) queue.enabled = patch.enabled;
    this.persistQueues();
    this.pump();
    return queue;
  }

  public deleteQueue(id: string): void {
    if (id === 'main') throw new Error('Cannot delete main queue');
    const queue = this.queues.get(id);
    if (!queue) return;
    const mainQueue = this.queues.get('main');
    for (const itemId of queue.order) {
      const item = this.items.get(itemId);
      if (item) {
        item.queueId = 'main';
        if (mainQueue && !mainQueue.order.includes(itemId)) {
          mainQueue.order.push(itemId);
        }
        this.markDirty(item);
      }
    }
    this.queues.delete(id);
    this.schedules.forget(`queue:${id}`);
    this.persistQueues();
    this.persist();
    this.pump();
  }

  public startQueue(id: string): void {
    const queue = this.queues.get(id);
    if (!queue) return;
    queue.enabled = true;
    for (const itemId of queue.order) {
      const item = this.items.get(itemId);
      if (item && (item.status === 'paused' || item.status === 'error') && !item.torrent?.needsSelection) {
        item.status = 'queued';
        item.error = undefined;
        this.markDirty(item);
      }
    }
    this.persistQueues();
    this.persist();
    this.pump();
  }

  public stopQueue(id: string): void {
    const queue = this.queues.get(id);
    if (!queue) return;
    queue.enabled = false;
    for (const itemId of queue.order) {
      const item = this.items.get(itemId);
      if (!item) continue;
      const entry = this.running.get(itemId);
      if (entry) {
        entry.stopAs = 'paused';
        entry.controller.abort(new JobCancelledError());
      } else if (item.status === 'queued') {
        item.status = 'paused';
        this.markDirty(item);
      }
    }
    this.persistQueues();
    this.persist();
  }

  public moveItemToQueue(itemId: string, targetQueueId: string): void {
    const item = this.items.get(itemId);
    if (!item) return;
    const targetQueue = this.queues.get(targetQueueId);
    if (!targetQueue) return;
    const currentQueueId = item.queueId || 'main';
    const currentQueue = this.queues.get(currentQueueId);
    if (currentQueue) {
      currentQueue.order = currentQueue.order.filter((id) => id !== itemId);
    }
    item.queueId = targetQueueId;
    if (!targetQueue.order.includes(itemId)) {
      targetQueue.order.push(itemId);
    }
    this.markDirty(item);
    this.persistQueues();
    this.persist();
    this.pump();
  }

  public reorderQueue(queueId: string, order: string[]): void {
    const queue = this.queues.get(queueId);
    if (!queue) return;
    queue.order = order;
    this.persistQueues();
  }

  private persistQueues(): void {
    this.queueStore.save(() => Array.from(this.queues.values()));
    this.deps.onQueuesChanged?.(Array.from(this.queues.values()));
  }

  private checkQueueDrained(queueId: string): void {
    const queue = this.queues.get(queueId);
    if (!queue || !queue.enabled) return;
    const hasPending = queue.order.some((id) => {
      const item = this.items.get(id);
      return item && (item.status === 'queued' || ACTIVE_STATUSES.includes(item.status));
    });
    if (!hasPending && queue.order.length > 0) {
      logger.info({ queueId, queueName: queue.name }, 'Queue finished all downloads');
      if (queue.afterQueue === 'stopQueue') {
        queue.enabled = false;
        this.persistQueues();
      } else if (queue.afterQueue && queue.afterQueue !== 'none') {
        // Quit / sleep / shut down only once no other queue is still working: see checkDrained()
        this.pendingAfter = queue.afterQueue;
      }
    }
  }

  private itemLimiter(item: DownloadItem): RateLimiter {
    let limiter = this.limiters.get(item.id);
    if (!limiter) {
      limiter = new RateLimiter(item.speedLimit ?? 0);
      this.limiters.set(item.id, limiter);
    }
    return limiter;
  }

  private start(item: DownloadItem): void {
    const controller = new AbortController();
    const entry: RunningEntry = { controller, promise: Promise.resolve(), stopAs: 'paused', lastBytes: item.receivedBytes };
    this.running.set(item.id, entry);
    item.status = 'starting';
    item.startedAt ??= Date.now();
    if (item.torrent?.needsSelection) {
      item.torrent.needsSelection = false;
      item.torrent.pickFiles = false;
    }
    item.error = undefined;
    item.errorCode = undefined;
    this.markDirty(item);

    const work =
      item.kind === 'http' ? this.runHttp(item, entry) : item.kind === 'torrent' ? this.runTorrent(item, entry) : this.runMedia(item, entry);
    entry.promise = work
      .then(() => this.onSuccess(item))
      .catch((err) => this.onFailure(item, entry, err))
      .finally(() => {
        this.running.delete(item.id);
        item.speed = 0;
        item.eta = null;
        item.activeConnections = 0;
        if (item.media) item.media.stage = undefined;
        this.markDirty(item);
        this.persist();
        this.pump();
        if (item.kind === 'torrent' && ![...this.running.keys()].some((id) => this.items.get(id)?.kind === 'torrent')) {
          this.deps.torrent?.onIdle?.();
        }
        // Pausing or failing the last item is not "the queue finished"
        if (item.status === 'completed') this.checkQueueDrained(item.queueId || 'main');
        this.checkDrained();
      });
  }

  private async runHttp(item: DownloadItem, entry: RunningEntry): Promise<void> {
    const settings = this.deps.getSettings();
    const task = new HttpDownloadTask(item, {
      globalLimiter: this.globalLimiter,
      itemLimiter: this.itemLimiter(item),
      userAgent: settings.userAgent,
      maxRetries: settings.maxRetries,
      onProbe: (info) => this.applyProbe(item, info),
      onPersist: () => this.persistActive(),
      onUpdate: () => this.markProgress(item),
    });
    entry.http = task;
    await mkdir(item.directory, { recursive: true });
    const tempFile = await task.run(entry.controller.signal);

    // A file with the same name may have appeared meanwhile
    let finalName = item.fileName;
    if (existsSync(join(item.directory, finalName))) finalName = uniqueFileName(item.directory, finalName);
    const finalPath = join(item.directory, finalName);
    await moveFile(tempFile, finalPath);
    item.fileName = finalName;
    item.filePath = finalPath;

    if (item.checksum?.expected) {
      item.status = 'processing';
      this.markDirty(item);
      const actual = await hashFile(finalPath, item.checksum.algorithm, entry.controller.signal);
      item.checksum = { ...item.checksum, actual, verified: actual === item.checksum.expected };
    }
  }

  /** First response of an HTTP download: final file name, category and folder. */
  private async applyProbe(item: DownloadItem, info: ProbeInfo): Promise<void> {
    let name = item.fileName;
    if (!item.fileNameLocked && info.serverFileName) name = sanitizeFilename(info.serverFileName, name);
    if (!splitExtension(name).ext) {
      const ext = extensionForMime(info.mimeType);
      if (ext) name = `${name}.${ext}`;
    }
    if (item.autoPlace) {
      const byName = categoryForFileName(name);
      item.category = byName !== 'other' ? byName : (categoryForMime(info.mimeType) ?? 'other');
      item.directory = this.directoryFor(item.category);
    }
    await mkdir(item.directory, { recursive: true });
    item.fileName = uniqueFileName(item.directory, name, this.reservedNames(item.directory, item.id));
    this.markDirty(item);
    this.persist();
  }

  private effectiveMediaRateLimit(item: DownloadItem): number | undefined {
    const global = this.globalLimiter.rate;
    const perItem = item.speedLimit ?? 0;
    if (global > 0 && perItem > 0) return Math.min(global, perItem);
    const active = global || perItem;
    return active > 0 ? active : undefined;
  }

  private async runMedia(item: DownloadItem, entry: RunningEntry): Promise<void> {
    const task = new MediaDownloadTask(item, {
      router: this.deps.router,
      tempRoot: this.deps.tempRoot,
      speedLimitBytesPerSec: this.effectiveMediaRateLimit(item),
      onUpdate: () => this.markProgress(item),
    });
    const result = await task.run(entry.controller.signal);

    await mkdir(item.directory, { recursive: true });
    const finalName = uniqueFileName(item.directory, result.fileName, this.reservedNames(item.directory, item.id));
    const finalPath = join(item.directory, finalName);
    await moveFile(result.filePath, finalPath);
    item.fileName = finalName;
    item.filePath = finalPath;
    const size = (await stat(finalPath)).size;
    item.totalBytes = size;
    item.receivedBytes = size;
    item.percent = 100;
    await rm(MediaDownloadTask.workDir(this.deps.tempRoot, item.id), { recursive: true, force: true });
  }

  private async runTorrent(item: DownloadItem, entry: RunningEntry): Promise<void> {
    const engine = this.deps.torrent;
    if (!engine) throw new TorrentError('This build has no torrent engine', 'TORRENT_ENGINE_MISSING');
    await mkdir(this.torrentsDir(), { recursive: true });
    // A magnet's folder is only chosen once its metadata arrives: don't create a guess now
    if (item.torrent?.files) await mkdir(item.directory, { recursive: true });
    const task = new TorrentDownloadTask(item, {
      rpc: () => engine.rpc(),
      metadataDir: this.torrentsDir(),
      options: () => engine.options(),
      keepsSeeding: () => this.deps.getSettings().torrent.seedRatio > 0,
      onMetadata: (info) => this.onTorrentMetadata(item, info),
      onSeeding: (gid) => {
        this.seeding.set(item.id, gid);
        if (item.torrent) {
          item.torrent.seeding = true;
          this.markDirty(item);
        }
      },
      onUpdate: () => this.markProgress(item),
    });
    entry.torrent = task;
    const result = await task.run(entry.controller.signal);
    item.filePath = result.path;
    item.fileName = sanitizeFilename(item.torrent?.name ?? item.fileName, item.fileName);
    if (!result.seeding) {
      await this.removeSkippedFiles(item, result.path);
      // aria2 only deletes its resume file when the whole torrent is done; after a partial
      // download it would stay next to the user's files for good
      await rm(`${result.path}.aria2`, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Pieces that straddle a wanted and a skipped file leave fragments of the skipped file on
   * disk (often a full-size file that is mostly zeros). Once the torrent is done they are of no
   * use, so they go. Only paths inside the torrent's own folder are ever touched.
   */
  private async removeSkippedFiles(item: DownloadItem, root: string): Promise<void> {
    const files = item.torrent?.files;
    if (!files || files.length < 2 || files.every((f) => f.selected !== false)) return;
    const base = resolve(root);
    for (const f of files) {
      if (f.selected !== false) continue;
      const target = resolve(base, f.path);
      if (!target.startsWith(base + sep)) continue;
      await rm(target, { force: true }).catch((err) => logger.warn({ err, target }, 'Could not remove a skipped torrent file'));
    }
  }

  /** A magnet's file list arrived: name it and, the first time, choose its folder. */
  private async onTorrentMetadata(
    item: DownloadItem,
    info: { name: string; totalBytes: number; files: TorrentFileInfo[] }
  ): Promise<TorrentPlacement> {
    const torrent = item.torrent!;
    const firstTime = !torrent.files;
    torrent.name = info.name;
    if (firstTime) torrent.files = info.files.map((f) => ({ ...f, selected: true }));
    item.totalBytes = selectedBytes(torrent.files!) || item.totalBytes;
    if (firstTime) {
      this.placeTorrent(item, info.name, info.files);
      item.autoPlace = false;
    }
    const hold = firstTime && torrent.pickFiles === true && info.files.length > 1;
    if (hold) torrent.needsSelection = true;
    else await mkdir(item.directory, { recursive: true });
    this.markDirty(item);
    this.persist();
    return { directory: item.directory, hold };
  }

  /** Stops aria2 seeding a finished torrent (before it is removed from the list). */
  public async stopSeeding(id: string): Promise<void> {
    const gid = this.seeding.get(id);
    const item = this.items.get(id);
    if (item?.torrent?.seeding) {
      item.torrent.seeding = false;
      this.markDirty(item);
      this.persist();
    }
    if (!gid || !this.deps.torrent) return;
    this.seeding.delete(id);
    try {
      const rpc = await this.deps.torrent.rpc();
      await rpc.call('forceRemove', [gid]).catch(() => undefined);
      await rpc.call('removeDownloadResult', [gid]).catch(() => undefined);
    } catch (err) {
      logger.warn({ err, id }, 'Could not stop seeding');
    }
  }

  /** Serializes non-secret download entries so users can back up or transfer their queue. */
  public exportList(): string {
    const entries = this.list().map((item) => ({
      kind: item.kind,
      url: item.url,
      fileName: item.fileName,
      category: item.category,
      queueId: item.queueId,
      checksum: item.checksum ? { algorithm: item.checksum.algorithm, expected: item.checksum.expected } : undefined,
      media: item.media,
    }));
    return JSON.stringify({ version: 1, exportedAt: Date.now(), items: entries }, null, 2);
  }

  /** Imports either an exported JSON list or newline-separated HTTP/magnet URLs (paused by default). */
  public async importList(payload: string): Promise<DownloadItem[]> {
    const trimmed = payload.trim();
    if (!trimmed) return [];
    const added: DownloadItem[] = [];

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed: { items?: unknown[] } | unknown[];
      try {
        parsed = JSON.parse(trimmed) as { items?: unknown[] } | unknown[];
      } catch {
        throw new Error('Invalid JSON import payload');
      }
      const rawItems = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
      const httpReqs: AddHttpDownloadRequest[] = [];
      const mediaReqs: AddMediaDownloadRequest[] = [];
      const torrentReqs: AddTorrentDownloadRequest[] = [];
      const validPlatforms = new Set(['youtube', 'spotify', 'instagram', 'soundcloud', 'tiktok', 'twitter', 'reddit', 'generic']);
      for (const rawEntry of rawItems.slice(0, 1000)) {
        if (!rawEntry || typeof rawEntry !== 'object') continue;
        const entry = rawEntry as Record<string, unknown>;
        if (typeof entry.url !== 'string' || !entry.url.trim()) continue;
        const queueId = typeof entry.queueId === 'string' ? entry.queueId : undefined;
        if (entry.kind === 'torrent' || isMagnetLink(entry.url)) {
          torrentReqs.push({ magnet: entry.url, startPaused: true, queueId });
        } else if (entry.kind === 'media' && entry.media && typeof entry.media === 'object') {
          const media = entry.media as Record<string, unknown>;
          if (
            typeof media.platform !== 'string' ||
            !validPlatforms.has(media.platform) ||
            typeof media.mediaId !== 'string' ||
            !media.mediaId.trim() ||
            (media.format !== 'audio' && media.format !== 'video') ||
            typeof media.qualityId !== 'string' ||
            !media.qualityId.trim()
          ) {
            continue;
          }
          mediaReqs.push({
            url: entry.url,
            platform: media.platform as AddMediaDownloadRequest['platform'],
            mediaId: media.mediaId,
            format: media.format,
            qualityId: media.qualityId,
            title:
              (typeof media.title === 'string' && media.title.trim()) ||
              (typeof entry.fileName === 'string' && entry.fileName.trim()) ||
              'Media',
            author: typeof media.author === 'string' ? media.author : undefined,
            thumbnailUrl: typeof media.thumbnailUrl === 'string' ? media.thumbnailUrl : undefined,
            durationSeconds: typeof media.durationSeconds === 'number' && Number.isFinite(media.durationSeconds) ? media.durationSeconds : undefined,
            estimatedSizeBytes: typeof media.estimatedSizeBytes === 'number' && Number.isFinite(media.estimatedSizeBytes) ? media.estimatedSizeBytes : undefined,
            subtitles: typeof media.subtitles === 'boolean' ? media.subtitles : undefined,
            subtitleLang: typeof media.subtitleLang === 'string' ? media.subtitleLang : undefined,
            embedChapters: typeof media.embedChapters === 'boolean' ? media.embedChapters : undefined,
            sponsorBlock: typeof media.sponsorBlock === 'boolean' ? media.sponsorBlock : undefined,
            timeRange: typeof media.timeRange === 'string' ? media.timeRange : undefined,
            startPaused: true,
            queueId,
          });
        } else if (isHttpUrl(entry.url)) {
          httpReqs.push({
            url: entry.url,
            fileName: typeof entry.fileName === 'string' ? entry.fileName : undefined,
            category: typeof entry.category === 'string' ? (entry.category as Category) : undefined,
            checksum:
              entry.checksum && typeof entry.checksum === 'object'
                ? (entry.checksum as AddHttpDownloadRequest['checksum'])
                : undefined,
            startPaused: true,
            queueId,
          });
        }
      }
      if (httpReqs.length) added.push(...this.addHttp(httpReqs));
      if (mediaReqs.length) added.push(...this.addMedia(mediaReqs));
      if (torrentReqs.length) added.push(...(await this.addTorrent(torrentReqs)));
      return added;
    }

    const lines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    const httpReqs: AddHttpDownloadRequest[] = [];
    const torrentReqs: AddTorrentDownloadRequest[] = [];
    for (const line of lines.slice(0, 1000)) {
      if (isMagnetLink(line)) torrentReqs.push({ magnet: line, startPaused: true });
      else if (isHttpUrl(line)) httpReqs.push({ url: line, startPaused: true });
    }
    if (httpReqs.length) added.push(...this.addHttp(httpReqs));
    if (torrentReqs.length) added.push(...(await this.addTorrent(torrentReqs)));
    return added;
  }

  private onSuccess(item: DownloadItem): void {
    item.status = 'completed';
    item.completedAt = Date.now();
    item.segments = undefined;
    if (item.totalBytes !== null) item.receivedBytes = item.totalBytes;
    this.finishedSinceIdle++;
    this.markDirty(item);
    this.persistHistory();
    this.deps.onCompleted(item);
    void executePostDownloadAutomation(item, this.deps.getSettings());
  }

  private async onFailure(item: DownloadItem, entry: RunningEntry, err: unknown): Promise<void> {
    if (entry.controller.signal.aborted || err instanceof JobCancelledError) {
      item.status = entry.stopAs;
      return;
    }
    if (err instanceof TorrentSelectionNeededError) {
      item.status = 'paused';
      this.deps.onNeedsSelection?.(item);
      return;
    }

    if (err instanceof ResourceChangedError) {
      const count = (this.restarts.get(item.id) ?? 0) + 1;
      this.restarts.set(item.id, count);
      if (count <= MAX_AUTO_RESTARTS) {
        logger.warn({ id: item.id, reason: err.message }, 'Restarting download from scratch');
        await this.discardWork(item);
        // The second restart drops to one connection in case the server mishandles ranges
        this.resetProgress(item, count >= 2);
        item.status = 'queued';
        return;
      }
    }

    item.status = 'error';
    item.error = err instanceof Error ? err.message : String(err);
    item.errorCode = codeOf(err);
    logger.error({ id: item.id, url: item.url, err }, 'Download failed');
    this.persistHistory();
    this.deps.onFailed(item);
  }

  private resetProgress(item: DownloadItem, singleConnection = false): void {
    item.segments = undefined;
    item.receivedBytes = 0;
    item.totalBytes =
      item.kind === 'media'
        ? (item.media?.estimatedSizeBytes ?? null)
        : item.kind === 'torrent' && item.torrent?.files
          ? item.torrent.files.reduce((sum, f) => sum + f.length, 0)
          : null;
    item.percent = 0;
    if (singleConnection) item.connections = 1;
  }

  private async discardWork(item: DownloadItem): Promise<void> {
    try {
      if (item.kind === 'http') {
        await HttpDownloadTask.discardParts(item);
        await rm(join(item.directory, `${item.fileName}.gdownload`), { force: true });
      } else if (item.kind === 'torrent') {
        await this.discardTorrentWork(item);
      } else {
        await rm(MediaDownloadTask.workDir(this.deps.tempRoot, item.id), { recursive: true, force: true });
      }
    } catch (err) {
      logger.warn({ err, id: item.id }, 'Could not delete temporary files');
    }
  }

  /**
   * An unfinished torrent's partial data goes to the Recycle Bin (it may be gigabytes the user
   * still wants), together with aria2's resume file. The app's copy of the .torrent file goes too.
   */
  private async discardTorrentWork(item: DownloadItem): Promise<void> {
    const torrent = item.torrent;
    const name = torrent?.name ?? item.fileName;
    if (item.status !== 'completed' && name) {
      const root = item.filePath ?? join(item.directory, name);
      if (existsSync(`${root}.aria2`)) {
        if (existsSync(root)) await shell.trashItem(root).catch((err) => logger.warn({ err }, 'Could not move partial torrent data to the Recycle Bin'));
        await rm(`${root}.aria2`, { force: true });
      }
    }
    if (torrent?.torrentFile && ![...this.items.values()].some((o) => o.id !== item.id && o.torrent?.torrentFile === torrent.torrentFile)) {
      await rm(torrent.torrentFile, { force: true });
    }
  }

  private checkDrained(): void {
    if (this.running.size > 0) return;
    // Items waiting in a stopped queue are not going to run, so they don't hold this up
    const waiting = [...this.items.values()].some(
      (i) => i.status === 'queued' && this.queues.get(i.queueId || 'main')?.enabled !== false
    );
    if (waiting) return;
    if (this.finishedSinceIdle === 0) return;
    this.finishedSinceIdle = 0;
    const action = this.pendingAfter ?? undefined;
    this.pendingAfter = null;
    this.deps.onQueueDrained(action);
  }

  // ---------------------------------------------------------------- progress

  private tick(): void {
    let received = 0;
    let total = 0;
    let speed = 0;
    let unknown = false;

    for (const [id, entry] of this.running) {
      const item = this.items.get(id);
      if (!item) continue;
      if (item.kind === 'http') {
        const delta = Math.max(0, item.receivedBytes - entry.lastBytes);
        entry.lastBytes = item.receivedBytes;
        const instant = (delta * 1000) / TICK_MS;
        item.speed = item.status === 'downloading' ? (item.speed ? item.speed * 0.7 + instant * 0.3 : instant) : 0;
        item.activeConnections = entry.http?.activeConnections ?? 0;
        item.eta = item.totalBytes && item.speed > 1 ? Math.max(0, (item.totalBytes - item.receivedBytes) / item.speed) : null;
      }
      received += item.receivedBytes;
      if (item.totalBytes) total += item.totalBytes;
      else unknown = true;
      speed += item.speed || 0;
      this.progressDirty.add(id);
    }

    // Keep the saved state close to reality in case the app is killed
    if (this.running.size > 0 && ++this.ticksSinceSave >= 10) {
      this.ticksSinceSave = 0;
      this.persistActive();
    }

    this.checkScheduler();
    this.scheduleFlush();
    // Scanning every item is only needed after something other than progress changed
    if (this.statusFlags.stale) {
      let hasError = false;
      let hasPaused = false;
      for (const it of this.items.values()) {
        if (it.status === 'error') hasError = true;
        else if (it.status === 'paused') hasPaused = true;
        if (hasError && hasPaused) break;
      }
      this.statusFlags = { hasError, hasPaused, stale: false };
    }
    this.deps.onAggregateProgress({
      fraction: this.running.size === 0 ? null : unknown || total === 0 ? -1 : received / total,
      active: this.running.size,
      speed,
      hasError: this.statusFlags.hasError,
      hasPaused: this.statusFlags.hasPaused,
    });
  }

  /** Applies the global and per-queue schedules. `now` is a parameter so tests can move the clock. */
  public checkScheduler(now = new Date()): void {
    this.updateEffectiveSpeedLimit(now);

    const global = this.schedules.update('global', this.deps.getSettings().scheduler, now);
    if (global === 'start') {
      logger.info('Scheduler: starting the queue');
      this.resumeAll();
    } else if (global === 'stop') {
      logger.info('Scheduler: pausing the queue');
      this.pauseAll();
    }

    for (const queue of [...this.queues.values()]) {
      const action = this.schedules.update(`queue:${queue.id}`, queue.scheduler, now);
      if (action === 'start') {
        logger.info({ queueId: queue.id, queueName: queue.name }, 'Queue scheduler: starting queue');
        this.startQueue(queue.id);
      } else if (action === 'stop') {
        logger.info({ queueId: queue.id, queueName: queue.name }, 'Queue scheduler: stopping queue');
        this.stopQueue(queue.id);
      }
    }
  }

  /** Something about the item changed that the renderer needs the whole item for. */
  private markDirty(item: DownloadItem): void {
    this.dirty.add(item.id);
    this.statusFlags.stale = true;
    this.scheduleFlush();
  }

  /** Only the item's running numbers (bytes, speed, stage…) changed. */
  private markProgress(item: DownloadItem): void {
    this.progressDirty.add(item.id);
    this.scheduleFlush();
  }

  /** Chooses which downloads get live segment data in their progress patches. */
  public watchSegments(ids: string[]): void {
    this.watchedSegments = new Set(ids.filter((id) => this.items.has(id)));
    for (const id of this.watchedSegments) this.progressDirty.add(id);
    this.scheduleFlush();
  }

  private progressPatch(item: DownloadItem): DownloadProgressPatch {
    return {
      id: item.id,
      status: item.status,
      totalBytes: item.totalBytes,
      receivedBytes: item.receivedBytes,
      speed: item.speed,
      eta: item.eta,
      percent: item.percent,
      activeConnections: item.activeConnections,
      retries: item.retries,
      stage: item.media?.stage,
      segments: this.watchedSegments.has(item.id) ? item.segments : undefined,
      torrent: item.torrent
        ? {
            peers: item.torrent.peers,
            seeders: item.torrent.seeders,
            uploadSpeed: item.torrent.uploadSpeed,
            uploadedBytes: item.torrent.uploadedBytes,
            stage: item.torrent.stage,
            // The details panel's file list, only while it is open
            ...(this.watchedSegments.has(item.id) && item.torrent.files ? { files: item.torrent.files } : {}),
          }
        : undefined,
    };
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const changed = [...this.dirty].map((id) => this.items.get(id)).filter((i): i is DownloadItem => Boolean(i));
      // An item sent whole needs no patch as well
      const patches: DownloadProgressPatch[] = [];
      for (const id of this.progressDirty) {
        const item = this.dirty.has(id) ? undefined : this.items.get(id);
        if (item) patches.push(this.progressPatch(item));
      }
      this.dirty.clear();
      this.progressDirty.clear();
      if (changed.length > 0) this.deps.onItemsChanged(changed);
      if (patches.length > 0) {
        if (this.deps.onItemsProgress) this.deps.onItemsProgress(patches);
        else this.deps.onItemsChanged(patches.map((p) => this.items.get(p.id)!));
      }
    }, FLUSH_MS);
  }

  private persistActive(): void {
    const active = this.order
      .map((id) => this.items.get(id)!)
      .filter((it) => it && !TERMINAL_STATUSES.includes(it.status));
    this.activeStore.save(() => active);
  }

  private getCappedHistory(notify = true): DownloadItem[] {
    let history = this.order
      .map((id) => this.items.get(id)!)
      .filter((it) => it && TERMINAL_STATUSES.includes(it.status));

    if (history.length > MAX_HISTORY_ITEMS) {
      const dropCount = history.length - MAX_HISTORY_ITEMS;
      const droppedIds = history.slice(0, dropCount).map((it) => it.id);
      const toDrop = new Set(droppedIds);
      for (const id of toDrop) {
        this.items.delete(id);
        this.limiters.delete(id);
        this.restarts.delete(id);
        this.dirty.delete(id);
        this.progressDirty.delete(id);
        this.watchedSegments.delete(id);
      }
      this.order = this.order.filter((id) => !toDrop.has(id));
      for (const q of this.queues.values()) {
        q.order = q.order.filter((id) => !toDrop.has(id));
      }
      history = history.slice(dropCount);
      if (notify) {
        this.persistQueues();
        this.deps.onItemsRemoved(droppedIds);
      }
    }
    return history;
  }

  private persistHistory(): void {
    this.historyStore.save(() => this.getCappedHistory());
  }

  private persist(): void {
    this.persistActive();
    this.persistHistory();
  }
}
