import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import { AppState, AppStateStatus, Platform } from 'react-native';
import {
  PlatformId,
  MediaFormat,
  MediaItem,
  MediaOption,
  SegmentState,
  Category,
  DownloadQueue,
  ChecksumAlgorithm,
  ProbeResult,
  AddHttpDownloadRequest,
} from '@grabbit/types';
import { base64ToBytes, createIncrementalHasher, detectCategory, formatBytes } from '@grabbit/utils';
import { isScheduleWindowActive } from '@grabbit/core';
import { mobileSettingsManager } from './settings-manager';
import { mobileBridge } from './bridge';
import { notificationService } from './notification-service';
import { onDeviceYtDlp, uriToPath, pathToUri } from './ytdlp';

export interface MobileDownloadTask {
  id: string;
  kind: 'http' | 'media';
  url: string;
  streamUrl?: string;
  fileName: string;
  title: string;
  author?: string;
  thumbnailUrl?: string;
  platform: PlatformId;
  format: MediaFormat;
  qualityId: string;
  extension: string;
  category: Category;
  queueId: string;
  status: 'queued' | 'downloading' | 'paused' | 'completed' | 'error';
  receivedBytes: number;
  totalBytes: number;
  progress: number; // 0..1
  speed: number; // bytes/sec
  eta: number | null;
  connections: number;
  activeConnections: number;
  segments: SegmentState[];
  localUri: string;
  resumeData?: string;
  savedToLibrary?: boolean;
  error?: string;
  errorCode?: string;
  resumable: boolean;
  speedLimit?: number;
  checksum?: {
    algorithm: ChecksumAlgorithm;
    expected?: string;
    actual?: string;
    verified?: boolean;
  };
  headers?: Record<string, string>;
  referrer?: string;
  /** 'ytdlp': downloaded and merged by on-device yt-dlp. Unset: a plain HTTP stream. */
  engine?: 'ytdlp';
  /** Post-processing step yt-dlp is in (Merger, ExtractAudio...), for display. */
  stage?: string;
  createdAt: number;
  completedAt?: number;
}

export { detectCategory };

export type DownloadListener = (tasks: MobileDownloadTask[]) => void;
export type QueueListener = (queues: DownloadQueue[]) => void;

const DEFAULT_MEDIA_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

class MobileDownloadManager {
  private tasks: Map<string, MobileDownloadTask> = new Map();
  private queues: Map<string, DownloadQueue> = new Map();
  private resumables: Map<string, FileSystem.DownloadResumable> = new Map();
  private resolveAborts: Map<string, AbortController> = new Map();
  private activeRunTokens: Map<string, string> = new Map();
  private runCounter = 0;
  private taskListeners: Set<DownloadListener> = new Set();
  private queueListeners: Set<QueueListener> = new Set();
  private speedTracking: Map<string, { lastBytes: number; lastTime: number }> = new Map();
  private lastProgressNotifyTime: Map<string, number> = new Map();
  private persistTasksTimer: any = null;
  private persistQueuesTimer: any = null;
  private appStateSubscription: any = null;
  private scheduleTimer: any = null;
  private isLoaded = false;

  constructor() {
    this.initDefaultQueues();
    this.loadState().then(() => {
      this.startSchedulerTicker();
      this.pumpQueues();
    });

    // React immediately when scheduler or concurrency settings change
    let prevSchedulerKey = '';
    mobileSettingsManager.subscribe((s) => {
      const key = `${s.scheduler?.enabled}:${s.scheduler?.startTime}:${s.scheduler?.stopTime}:${s.maxConcurrent}`;
      if (prevSchedulerKey && prevSchedulerKey !== key && this.isLoaded) {
        this.checkQueueSchedules();
        this.pumpQueues();
      }
      prevSchedulerKey = key;
    });

    // Flush any pending disk writes immediately when app transitions to background or inactive
    try {
      this.appStateSubscription = AppState.addEventListener('change', (state: AppStateStatus) => {
        if (state === 'background' || state === 'inactive') {
          this.flushPendingPersists();
        }
      });
    } catch {
      // In headless or test environments where AppState may not be available
    }
  }

  private initDefaultQueues() {
    this.queues.set('main', {
      id: 'main',
      name: 'Main Queue',
      enabled: true,
      maxConcurrent: 2,
      order: [],
      afterQueue: 'none',
    });
    this.queues.set('scheduled', {
      id: 'scheduled',
      name: 'Scheduled Queue',
      enabled: false,
      maxConcurrent: 1,
      scheduler: {
        enabled: true,
        startTime: '02:00',
        stopTime: '08:00',
      },
      order: [],
      afterQueue: 'stopQueue',
    });
  }

  private getBaseDir(): string {
    return `${FileSystem.documentDirectory || FileSystem.cacheDirectory}grabbit/`;
  }

  private async ensureDir() {
    const dir = this.getBaseDir();
    const info = await FileSystem.getInfoAsync(dir);
    if (!info.exists) {
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
    }
  }

  private async getDownloadDirForCategory(category: Category): Promise<string> {
    await this.ensureDir();
    const settings = mobileSettingsManager.getSettings();
    const dir = settings.categorySubfolders ? `${this.getBaseDir()}${category}/` : this.getBaseDir();
    if (settings.categorySubfolders) {
      const info = await FileSystem.getInfoAsync(dir);
      if (!info.exists) {
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
      }
    }
    return dir;
  }

  private syncOngoingNotification(force = false) {
    const active = Array.from(this.tasks.values()).filter((t) => t.status === 'downloading');
    if (active.length === 0) {
      notificationService.clearOngoingDownloadNotification().catch(() => {});
      return;
    }

    const avgPct = Math.round(
      (active.reduce((sum, t) => sum + (t.progress || 0), 0) / active.length) * 100
    );
    const totalSpeed = active.reduce((sum, t) => sum + (t.speed || 0), 0);
    const primary = active[0];
    const speedText = totalSpeed > 0 ? `${formatBytes(totalSpeed)}/s` : primary.stage || undefined;

    notificationService
      .updateOngoingDownloadNotification(
        active.length,
        primary.title || primary.fileName,
        avgPct,
        speedText,
        force
      )
      .catch(() => {});
  }

  private async loadState() {
    try {
      await this.ensureDir();
      const queuesPath = `${this.getBaseDir()}queues.json`;
      const qInfo = await FileSystem.getInfoAsync(queuesPath);
      if (qInfo.exists) {
        const raw = await FileSystem.readAsStringAsync(queuesPath);
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const q of parsed) {
            this.queues.set(q.id, q);
          }
        }
      }

      const tasksPath = `${this.getBaseDir()}tasks.json`;
      const tInfo = await FileSystem.getInfoAsync(tasksPath);
      if (tInfo.exists) {
        const raw = await FileSystem.readAsStringAsync(tasksPath);
        const parsed: MobileDownloadTask[] = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const t of parsed) {
            // Re-map tasks; if it was downloading when exited, mark as paused
            if (t.status === 'downloading') {
              t.status = 'paused';
            }
            // Ensure single-stream representation on mobile
            t.connections = 1;
            t.activeConnections = 0;
            this.tasks.set(t.id, t);
          }
        }
      }
      this.isLoaded = true;
      this.notifyTasks();
      this.notifyQueues();
    } catch (err) {
      console.warn('Failed to load download manager state:', err);
    }
  }

  // -------------------------------------------------------------------------
  // High-Performance Persistence (Debounced + Flush on Status Transitions)
  // -------------------------------------------------------------------------

  private async persistTasks() {
    try {
      await this.ensureDir();
      const tasksPath = `${this.getBaseDir()}tasks.json`;
      const arr = Array.from(this.tasks.values());
      await FileSystem.writeAsStringAsync(tasksPath, JSON.stringify(arr));
    } catch (err) {
      console.warn('Failed to persist tasks:', err);
    }
  }

  private async persistQueues() {
    try {
      await this.ensureDir();
      const queuesPath = `${this.getBaseDir()}queues.json`;
      const arr = Array.from(this.queues.values());
      await FileSystem.writeAsStringAsync(queuesPath, JSON.stringify(arr));
    } catch (err) {
      console.warn('Failed to persist queues:', err);
    }
  }

  private schedulePersistTasks(delayMs = 2000) {
    if (this.persistTasksTimer) return;
    this.persistTasksTimer = setTimeout(() => {
      this.persistTasksTimer = null;
      this.persistTasks();
    }, delayMs);
  }

  private schedulePersistQueues(delayMs = 2000) {
    if (this.persistQueuesTimer) return;
    this.persistQueuesTimer = setTimeout(() => {
      this.persistQueuesTimer = null;
      this.persistQueues();
    }, delayMs);
  }

  private persistTasksImmediately() {
    if (this.persistTasksTimer) {
      clearTimeout(this.persistTasksTimer);
      this.persistTasksTimer = null;
    }
    this.persistTasks();
  }

  private persistQueuesImmediately() {
    if (this.persistQueuesTimer) {
      clearTimeout(this.persistQueuesTimer);
      this.persistQueuesTimer = null;
    }
    this.persistQueues();
  }

  flushPendingPersists() {
    if (this.persistTasksTimer) {
      clearTimeout(this.persistTasksTimer);
      this.persistTasksTimer = null;
    }
    if (this.persistQueuesTimer) {
      clearTimeout(this.persistQueuesTimer);
      this.persistQueuesTimer = null;
    }
    this.persistTasks();
    this.persistQueues();
  }

  subscribe(listener: DownloadListener): () => void {
    this.taskListeners.add(listener);
    listener(this.getAllTasks());
    return () => this.taskListeners.delete(listener);
  }

  subscribeQueues(listener: QueueListener): () => void {
    this.queueListeners.add(listener);
    listener(this.getAllQueues());
    return () => this.queueListeners.delete(listener);
  }

  private notifyTasks() {
    const list = this.getAllTasks();
    for (const listener of this.taskListeners) {
      listener(list);
    }
  }

  private notifyTasksThrottled(taskId: string) {
    const now = Date.now();
    const last = this.lastProgressNotifyTime.get(taskId) || 0;
    if (now - last >= 250) {
      this.lastProgressNotifyTime.set(taskId, now);
      this.notifyTasks();
      this.syncOngoingNotification(false);
      this.schedulePersistTasks(2000);
    }
  }

  private notifyQueues() {
    const list = this.getAllQueues();
    for (const listener of this.queueListeners) {
      listener(list);
    }
  }

  getAllTasks(): MobileDownloadTask[] {
    return Array.from(this.tasks.values()).sort((a, b) => b.createdAt - a.createdAt);
  }

  getTask(id: string): MobileDownloadTask | undefined {
    return this.tasks.get(id);
  }

  getAllQueues(): DownloadQueue[] {
    return Array.from(this.queues.values());
  }

  getQueue(id: string): DownloadQueue | undefined {
    return this.queues.get(id);
  }

  // -------------------------------------------------------------------------
  // Queue Management
  // -------------------------------------------------------------------------

  createQueue(name: string, options?: Partial<DownloadQueue>): DownloadQueue {
    const id = `queue-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const queue: DownloadQueue = {
      id,
      name,
      enabled: options?.enabled ?? true,
      maxConcurrent: options?.maxConcurrent ?? 2,
      scheduler: options?.scheduler,
      afterQueue: options?.afterQueue ?? 'none',
      order: [],
    };
    this.queues.set(id, queue);
    this.notifyQueues();
    this.persistQueuesImmediately();
    this.pumpQueues();
    return queue;
  }

  updateQueue(id: string, patch: Partial<DownloadQueue>): DownloadQueue {
    const q = this.queues.get(id);
    if (!q) throw new Error(`Queue not found: ${id}`);
    Object.assign(q, patch);
    this.notifyQueues();
    this.persistQueuesImmediately();
    this.pumpQueues();
    return q;
  }

  deleteQueue(id: string) {
    if (id === 'main') throw new Error('Cannot delete main queue');
    // Move all items from this queue to main
    for (const task of this.tasks.values()) {
      if (task.queueId === id) {
        task.queueId = 'main';
      }
    }
    this.queues.delete(id);
    this.notifyTasks();
    this.notifyQueues();
    this.persistTasksImmediately();
    this.persistQueuesImmediately();
    this.pumpQueues();
  }

  startQueue(id: string) {
    const q = this.queues.get(id);
    if (!q) return;
    q.enabled = true;
    this.notifyQueues();
    this.persistQueuesImmediately();
    this.pumpQueues();
  }

  stopQueue(id: string) {
    const q = this.queues.get(id);
    if (!q) return;
    q.enabled = false;
    // Pause active downloads belonging to this queue
    for (const task of this.tasks.values()) {
      if (task.queueId === id && task.status === 'downloading') {
        this.pauseDownload(task.id);
      }
    }
    this.notifyQueues();
    this.persistQueuesImmediately();
  }

  moveTaskToQueue(taskId: string, targetQueueId: string) {
    const task = this.tasks.get(taskId);
    if (!task) return;
    task.queueId = targetQueueId;
    this.notifyTasks();
    this.persistTasksImmediately();
    this.pumpQueues();
  }

  private startSchedulerTicker() {
    if (this.scheduleTimer) clearInterval(this.scheduleTimer);
    this.scheduleTimer = setInterval(() => {
      this.checkQueueSchedules();
    }, 30000); // Check every 30s
    this.checkQueueSchedules();
  }

  public checkQueueSchedules(now = new Date()) {
    let changed = false;

    const settings = mobileSettingsManager.getSettings();
    if (settings.scheduler?.enabled && settings.scheduler.startTime) {
      const globalInWindow = isScheduleWindowActive(settings.scheduler, now);
      if (globalInWindow) {
        this.pumpQueues();
      } else {
        for (const task of this.tasks.values()) {
          if (task.status === 'downloading') {
            void this.pauseDownload(task.id);
          }
        }
      }
    }

    for (const q of this.queues.values()) {
      if (q.scheduler?.enabled && q.scheduler.startTime) {
        const inWindow = isScheduleWindowActive(q.scheduler, now);

        if (inWindow && !q.enabled) {
          q.enabled = true;
          changed = true;
          this.pumpQueues();
        } else if (!inWindow && q.enabled) {
          q.enabled = false;
          changed = true;
          for (const task of this.tasks.values()) {
            if (task.queueId === q.id && task.status === 'downloading') {
              void this.pauseDownload(task.id);
            }
          }
        }
      }
    }

    if (changed) {
      this.notifyQueues();
    }
  }

  // -------------------------------------------------------------------------
  // Concurrency & Execution Engine
  // -------------------------------------------------------------------------

  private pumpQueues() {
    const settings = mobileSettingsManager.getSettings();
    if (
      settings.scheduler?.enabled &&
      settings.scheduler.startTime &&
      !isScheduleWindowActive(settings.scheduler, new Date())
    ) {
      return;
    }

    const globalMax = settings.maxConcurrent || 2;
    const currentlyDownloading = Array.from(this.tasks.values()).filter((t) => t.status === 'downloading');

    if (currentlyDownloading.length >= globalMax) return;

    for (const q of this.queues.values()) {
      if (!q.enabled) continue;
      const queueDownloading = currentlyDownloading.filter((t) => t.queueId === q.id);
      if (queueDownloading.length >= q.maxConcurrent) continue;

      // Find next queued task in this queue
      const candidates = Array.from(this.tasks.values())
        .filter((t) => t.queueId === q.id && t.status === 'queued')
        .sort((a, b) => a.createdAt - b.createdAt);

      for (const nextTask of candidates) {
        if (currentlyDownloading.length >= globalMax || queueDownloading.length >= q.maxConcurrent) break;
        this.executeDownload(nextTask);
        queueDownloading.push(nextTask);
        currentlyDownloading.push(nextTask);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Direct HTTP File Probe
  // -------------------------------------------------------------------------

  async probeUrl(url: string, headers?: Record<string, string>): Promise<ProbeResult> {
    let fileName = url.split('/').pop()?.split('?')[0] || 'download.bin';
    try {
      fileName = decodeURIComponent(fileName);
    } catch {}

    let totalBytes: number | null = null;
    let resumable = false;
    let mimeType: string | undefined;

    try {
      const res = await fetch(url, {
        method: 'HEAD',
        headers: { ...(headers || {}) },
      });
      if (res.ok) {
        const len = res.headers.get('content-length');
        if (len) totalBytes = parseInt(len, 10);
        const acceptRanges = res.headers.get('accept-ranges');
        resumable = acceptRanges?.toLowerCase() === 'bytes';
        mimeType = res.headers.get('content-type') || undefined;

        const disposition = res.headers.get('content-disposition');
        if (disposition) {
          const match = /filename\*?=['"]?(?:UTF-8'')?([^'";]+)['"]?/i.exec(disposition);
          if (match && match[1]) {
            fileName = decodeURIComponent(match[1]);
          }
        }
      }
    } catch {
      // Fallback
    }

    const category = detectCategory(fileName, mimeType);
    return {
      url,
      finalUrl: url,
      fileName,
      totalBytes,
      resumable,
      mimeType,
      category,
    };
  }

  // -------------------------------------------------------------------------
  // Task Creation: Media & Direct HTTP Downloads
  // -------------------------------------------------------------------------

  async startDownload(item: MediaItem, option: MediaOption, targetQueueId = 'main'): Promise<string> {
    const id = `dl-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const safeTitle = item.title.replace(/[/\\?%*:|"<>]/g, '_').trim() || 'media';
    const extension = option.extension || (option.format === 'audio' ? 'mp3' : 'mp4');
    const fileName = `${safeTitle}.${extension}`;
    const category: Category = option.format === 'audio' ? 'music' : 'video';
    const targetDir = await this.getDownloadDirForCategory(category);
    const localUri = `${targetDir}${id}_${fileName}`;

    const totalBytes = option.estimatedSizeBytes && option.estimatedSizeBytes > 0 ? option.estimatedSizeBytes : 0;
    // Mobile runs an honest single-connection HTTP stream
    const segments: SegmentState[] = [
      {
        start: 0,
        end: totalBytes > 0 ? totalBytes - 1 : null,
        received: 0,
        part: '0',
      },
    ];

    const task: MobileDownloadTask = {
      id,
      kind: 'media',
      url: item.url,
      streamUrl: option.directStreamUrl,
      fileName,
      title: item.title,
      author: item.uploader,
      thumbnailUrl: item.thumbnailUrl,
      platform: item.platform,
      format: option.format,
      qualityId: option.qualityId,
      extension,
      category,
      queueId: targetQueueId,
      status: 'queued',
      receivedBytes: 0,
      totalBytes,
      progress: 0,
      speed: 0,
      eta: null,
      connections: 1,
      activeConnections: 0,
      segments,
      localUri,
      resumable: true,
      createdAt: Date.now(),
    };

    this.tasks.set(id, task);
    this.notifyTasks();
    this.persistTasksImmediately();
    this.pumpQueues();
    return id;
  }

  async startHttpDownload(request: AddHttpDownloadRequest): Promise<string> {
    const id = `http-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    let fileName = request.fileName;
    if (!fileName) {
      fileName = request.url.split('/').pop()?.split('?')[0] || 'file.bin';
      try {
        fileName = decodeURIComponent(fileName);
      } catch {}
    }
    fileName = fileName.replace(/[/\\?%*:|"<>]/g, '_').trim() || 'download.bin';
    const extension = fileName.split('.').pop() || 'bin';
    const category = request.category || detectCategory(fileName);
    const targetDir = await this.getDownloadDirForCategory(category);
    const localUri = `${targetDir}${id}_${fileName}`;

    const totalBytes = 0; // Unknown until HEAD probe or download response reports Content-Length
    // Mobile runs an honest single-connection HTTP stream
    const segments: SegmentState[] = [
      {
        start: 0,
        end: totalBytes > 0 ? totalBytes - 1 : null,
        received: 0,
        part: '0',
      },
    ];

    const task: MobileDownloadTask = {
      id,
      kind: 'http',
      url: request.url,
      fileName,
      title: fileName,
      platform: 'generic',
      format: category === 'video' ? 'video' : 'audio',
      qualityId: 'original',
      extension,
      category,
      queueId: request.queueId || 'main',
      status: request.startPaused ? 'paused' : 'queued',
      receivedBytes: 0,
      totalBytes,
      progress: 0,
      speed: 0,
      eta: null,
      connections: 1,
      activeConnections: 0,
      segments,
      localUri,
      resumable: true,
      speedLimit: request.speedLimitKBps ? request.speedLimitKBps * 1024 : undefined,
      checksum: request.checksum,
      headers: request.headers,
      referrer: request.referrer,
      createdAt: Date.now(),
    };

    this.tasks.set(id, task);
    this.notifyTasks();
    this.persistTasksImmediately();
    if (!request.startPaused) {
      this.pumpQueues();
    }
    return id;
  }

  async batchImportUrls(urls: string[], request: Partial<AddHttpDownloadRequest> = {}): Promise<string[]> {
    const ids: string[] = [];
    for (const url of urls) {
      const id = await this.startHttpDownload({
        url,
        ...request,
      });
      ids.push(id);
    }
    return ids;
  }

  // -------------------------------------------------------------------------
  // Execution & Progress
  // -------------------------------------------------------------------------

  private async executeDownload(task: MobileDownloadTask) {
    const runToken = `${task.id}-${Date.now()}-${++this.runCounter}`;
    this.activeRunTokens.set(task.id, runToken);
    const isCurrentRun = () => this.activeRunTokens.get(task.id) === runToken;

    try {
      task.status = 'downloading';
      task.connections = 1;
      task.activeConnections = 1;
      this.speedTracking.set(task.id, { lastBytes: task.receivedBytes, lastTime: Date.now() });
      this.notifyTasks();
      this.syncOngoingNotification(true);
      this.persistTasksImmediately();

      const downloadCallback = (downloadProgress: FileSystem.DownloadProgressData) => {
        if (!isCurrentRun()) return;
        const received = downloadProgress.totalBytesWritten;
        const total = downloadProgress.totalBytesExpectedToWrite > 0
          ? downloadProgress.totalBytesExpectedToWrite
          : task.totalBytes;

        const currentTask = this.tasks.get(task.id);
        if (!currentTask || currentTask.status !== 'downloading') return;

        currentTask.receivedBytes = received;
        currentTask.totalBytes = total;
        currentTask.progress = total > 0 ? Math.min(1, received / total) : 0;
        currentTask.connections = 1;
        currentTask.activeConnections = 1;

        // Honest single-stream state
        currentTask.segments = [
          {
            start: 0,
            end: total > 0 ? total - 1 : null,
            received,
            part: '0',
          },
        ];

        // Compute speed & ETA
        const tracking = this.speedTracking.get(task.id);
        const now = Date.now();
        if (tracking && now - tracking.lastTime >= 500) {
          const deltaBytes = received - tracking.lastBytes;
          const deltaTime = (now - tracking.lastTime) / 1000;
          const instantSpeed = deltaBytes / deltaTime;
          currentTask.speed = currentTask.speed ? Math.round(currentTask.speed * 0.7 + instantSpeed * 0.3) : Math.round(instantSpeed);

          if (currentTask.speed > 0 && total > 0) {
            currentTask.eta = Math.max(0, Math.round((total - received) / currentTask.speed));
          } else {
            currentTask.eta = null;
          }

          this.speedTracking.set(task.id, { lastBytes: received, lastTime: now });
        }

        // Throttle UI notification to ~4/s (250ms) and debounce disk persistence to 2s
        this.notifyTasksThrottled(task.id);
      };

      // On-device yt-dlp downloads and merges social media itself (Android builds)
      if (task.kind === 'media' && !task.streamUrl && onDeviceYtDlp.isAvailable()) {
        task.engine = 'ytdlp';
        await this.executeYtDlpDownload(task, runToken);
        return;
      }

      // If this is a social media task and doesn't yet have a resolved direct CDN stream URL, resolve it now
      let targetUrl = task.streamUrl || task.url;
      if (task.kind === 'media' && !task.streamUrl) {
        const resolveAbort = new AbortController();
        this.resolveAborts.set(task.id, resolveAbort);
        try {
          const resolved = await mobileBridge.resolveDirectStreamUrl(
            task.url,
            task.platform,
            {
              format: task.format,
              qualityId: task.qualityId,
              label: task.qualityId,
              extension: task.extension,
              estimatedSizeBytes: task.totalBytes > 0 ? task.totalBytes : undefined,
            },
            resolveAbort.signal
          );
          if (!isCurrentRun()) return;
          targetUrl = resolved.streamUrl;
          task.streamUrl = resolved.streamUrl;
          if (resolved.sizeBytes && resolved.sizeBytes > 0) {
            task.totalBytes = resolved.sizeBytes;
          }
          if (resolved.headers) {
            task.headers = { ...(task.headers || {}), ...resolved.headers };
          }
        } finally {
          if (this.resolveAborts.get(task.id) === resolveAbort) {
            this.resolveAborts.delete(task.id);
          }
        }
        if (!isCurrentRun() || (task.status as string) !== 'downloading') {
          return;
        }
      }

      const hasUserAgent = Object.keys(task.headers || {}).some((k) => k.toLowerCase() === 'user-agent');
      const requestHeaders: Record<string, string> = {
        ...(task.kind === 'media' && !hasUserAgent ? { 'User-Agent': DEFAULT_MEDIA_USER_AGENT } : {}),
        ...(task.headers || {}),
        ...(task.referrer ? { Referer: task.referrer } : {}),
      };

      const savedResumeData = task.resumeData;
      const resumable = FileSystem.createDownloadResumable(
        targetUrl,
        task.localUri,
        { headers: requestHeaders },
        downloadCallback,
        savedResumeData
      );

      if (!isCurrentRun()) return;
      this.resumables.set(task.id, resumable);
      let result: FileSystem.FileSystemDownloadResult | undefined;
      if (savedResumeData && typeof resumable.resumeAsync === 'function') {
        try {
          result = await resumable.resumeAsync();
        } catch {
          result = undefined;
        }
        if (!result && isCurrentRun() && (task.status as string) === 'downloading') {
          task.resumeData = undefined;
          const freshResumable = FileSystem.createDownloadResumable(
            targetUrl,
            task.localUri,
            { headers: requestHeaders },
            downloadCallback
          );
          this.resumables.set(task.id, freshResumable);
          result = await freshResumable.downloadAsync();
        }
      } else {
        result = await resumable.downloadAsync();
      }

      if (!isCurrentRun() || (task.status as string) !== 'downloading') {
        return;
      }

      if (result?.uri) {
        if (typeof result.status === 'number' && (result.status < 200 || result.status >= 300)) {
          throw new Error(`Server returned HTTP ${result.status}`);
        }
        const contentType = (
          result.headers?.['content-type'] ||
          result.headers?.['Content-Type'] ||
          ''
        ).toLowerCase();
        if (task.kind === 'media' && contentType.includes('text/html')) {
          throw new Error('Remote server returned an HTML page instead of a playable media stream.');
        }

        let finalBytes = task.receivedBytes;
        try {
          const fileInfo = await FileSystem.getInfoAsync(result.uri);
          if (fileInfo.exists && typeof (fileInfo as any).size === 'number' && (fileInfo as any).size > 0) {
            finalBytes = (fileInfo as any).size;
          }
        } catch {
          // Keep tracked receivedBytes when size lookup is unavailable
        }
        if (!isCurrentRun()) return;
        this.activeRunTokens.delete(task.id);
        this.completeTask(task, finalBytes);
      }
    } catch (err: any) {
      if (!isCurrentRun()) return; // An older cancelled/paused run must never clobber a resumed run
      this.activeRunTokens.delete(task.id);
      this.resolveAborts.delete(task.id);
      if (!this.tasks.has(task.id)) return; // canceled and removed while running
      if ((task.status as string) !== 'paused') {
        task.status = 'error';
        task.error = err.message || 'Download failed';
        task.activeConnections = 0;
        task.speed = 0;
        task.resumeData = undefined;
        this.resumables.delete(task.id);
        this.speedTracking.delete(task.id);
        this.lastProgressNotifyTime.delete(task.id);
        this.notifyTasks();
        this.syncOngoingNotification(true);
        this.persistTasksImmediately();
        notificationService.notifyDownloadFailed(task, task.error || 'Download failed').catch(() => {});
        this.pumpQueues();
      }
    }
  }

  /** Folder where yt-dlp keeps a task's partial streams, so pause/resume continues them. */
  private ytdlpWorkDir(id: string): string {
    return `${this.getBaseDir()}ytdlp-work/${id}/`;
  }

  /**
   * Downloads a media task with on-device yt-dlp: real quality selection, video+audio merging and
   * audio conversion, all on the phone. Pausing stops the process; resuming continues the
   * .part files in the task's work folder.
   */
  private async executeYtDlpDownload(task: MobileDownloadTask, runToken: string) {
    const isCurrentRun = () => this.activeRunTokens.get(task.id) === runToken;
    const abort = new AbortController();
    this.resolveAborts.set(task.id, abort);
    const workDirUri = this.ytdlpWorkDir(task.id);

    const globalLimitKBps = mobileSettingsManager.getSettings().globalSpeedLimitKBps || 0;
    const globalLimitBytes = globalLimitKBps > 0 ? globalLimitKBps * 1024 : 0;
    const taskLimitBytes = task.speedLimit && task.speedLimit > 0 ? task.speedLimit : 0;
    const effectiveSpeedLimit =
      taskLimitBytes > 0 && globalLimitBytes > 0
        ? Math.min(taskLimitBytes, globalLimitBytes)
        : taskLimitBytes || globalLimitBytes || undefined;

    try {
      const filePath = await onDeviceYtDlp.download({
        url: task.url,
        platform: task.platform,
        format: task.format,
        qualityId: task.qualityId,
        title: task.title,
        author: task.author,
        workDir: uriToPath(workDirUri),
        processId: runToken,
        speedLimitBytesPerSec: effectiveSpeedLimit,
        signal: abort.signal,
        onStage: (stage) => {
          if (!isCurrentRun()) return;
          const current = this.tasks.get(task.id);
          if (!current || current.status !== 'downloading') return;
          current.stage = stage;
          this.notifyTasksThrottled(task.id);
        },
        onProgress: (p) => {
          if (!isCurrentRun()) return;
          const current = this.tasks.get(task.id);
          if (!current || current.status !== 'downloading') return;
          const total = p.totalBytes && p.totalBytes > 0 ? p.totalBytes : current.totalBytes;
          const received =
            p.downloadedBytes ?? (total > 0 ? Math.round((p.percent / 100) * total) : current.receivedBytes);
          current.stage = undefined;
          current.totalBytes = total;
          current.receivedBytes = received;
          current.progress = Math.min(1, Math.max(0, p.percent / 100));
          if (p.speed) current.speed = Math.round(p.speed);
          current.eta = p.eta ?? null;
          current.segments = [{ start: 0, end: total > 0 ? total - 1 : null, received, part: '0' }];
          this.notifyTasksThrottled(task.id);
        },
      });
      if (!isCurrentRun() || !this.tasks.has(task.id) || (task.status as string) !== 'downloading') return;

      // Move the merged file next to the other downloads, under its real extension
      const extension = filePath.split('.').pop()?.toLowerCase() || task.extension;
      const baseName = task.fileName.replace(/\.[^.]+$/, '');
      task.extension = extension;
      task.fileName = `${baseName}.${extension}`;
      const targetDir = await this.getDownloadDirForCategory(task.category);
      task.localUri = `${targetDir}${task.id}_${task.fileName}`;
      await FileSystem.moveAsync({ from: pathToUri(filePath), to: task.localUri });
      FileSystem.deleteAsync(workDirUri, { idempotent: true }).catch(() => {});

      let finalBytes = task.receivedBytes;
      try {
        const info = await FileSystem.getInfoAsync(task.localUri);
        if (info.exists && typeof (info as any).size === 'number') finalBytes = (info as any).size;
      } catch {
        // Keep the tracked byte count
      }
      if (!isCurrentRun()) return;
      this.activeRunTokens.delete(task.id);
      this.completeTask(task, finalBytes);
    } finally {
      if (this.resolveAborts.get(task.id) === abort) {
        this.resolveAborts.delete(task.id);
      }
    }
  }

  /** Marks a finished task completed, saves it to the gallery if asked, and moves the queue on. */
  private completeTask(task: MobileDownloadTask, finalBytes: number) {
    if (finalBytes <= 0 && task.totalBytes > 0) finalBytes = task.totalBytes;
    task.status = 'completed';
    task.stage = undefined;
    task.progress = 1;
    task.receivedBytes = finalBytes;
    if (!task.totalBytes || task.totalBytes <= 0 || finalBytes > task.totalBytes) {
      task.totalBytes = finalBytes;
    }
    task.speed = 0;
    task.eta = 0;
    task.activeConnections = 0;
    task.completedAt = Date.now();
    task.resumeData = undefined;
    this.resumables.delete(task.id);
    this.speedTracking.delete(task.id);
    this.lastProgressNotifyTime.delete(task.id);

    // Auto-save to Media Library if configured in settings
    const settings = mobileSettingsManager.getSettings();
    const canAutoSave =
      task.category === 'video' ||
      task.category === 'images' ||
      (Platform.OS === 'android' && task.category === 'music');
    if (settings.autoSaveToLibrary && canAutoSave) {
      this.saveToMediaLibrary(task.id).catch(() => {});
    }

    this.notifyTasks();
    this.syncOngoingNotification(true);
    this.persistTasksImmediately();
    notificationService.notifyDownloadCompleted(task).catch(() => {});
    const finishedQueue = this.queues.get(task.queueId);
    if (finishedQueue?.enabled && finishedQueue.afterQueue === 'stopQueue') {
      const hasPendingInQueue = Array.from(this.tasks.values()).some(
        (t) => t.queueId === finishedQueue.id && (t.status === 'queued' || t.status === 'downloading')
      );
      if (!hasPendingInQueue) {
        finishedQueue.enabled = false;
        this.notifyQueues();
        this.persistQueuesImmediately();
      }
    }
    this.pumpQueues();
  }

  public refresh() {
    this.notifyTasks();
    this.notifyQueues();
    this.pumpQueues();
  }

  async pauseDownload(id: string) {
    const task = this.tasks.get(id);
    const resumable = this.resumables.get(id);
    this.activeRunTokens.delete(id);
    this.resolveAborts.get(id)?.abort();
    this.resolveAborts.delete(id);
    if (!task) return;

    task.status = 'paused';
    task.speed = 0;
    task.activeConnections = 0;
    this.lastProgressNotifyTime.delete(id);

    if (resumable) {
      try {
        const pauseRes = await resumable.pauseAsync();
        if (pauseRes?.resumeData) {
          task.resumeData = pauseRes.resumeData;
        }
      } catch (err) {
        console.warn('Error pausing download:', err);
      }
      this.resumables.delete(id);
    }
    this.notifyTasks();
    this.syncOngoingNotification(true);
    this.persistTasksImmediately();
    this.pumpQueues();
  }

  async resumeDownload(id: string) {
    const task = this.tasks.get(id);
    if (!task || task.status === 'downloading') return;

    task.status = 'queued';
    this.notifyTasks();
    this.persistTasksImmediately();
    this.pumpQueues();
  }

  async cancelDownload(id: string) {
    const task = this.tasks.get(id);
    const resumable = this.resumables.get(id);
    this.activeRunTokens.delete(id);
    this.resolveAborts.get(id)?.abort();
    this.resolveAborts.delete(id);
    if (resumable) {
      try {
        await resumable.pauseAsync();
      } catch {}
      this.resumables.delete(id);
    }

    if (task) {
      try {
        const info = await FileSystem.getInfoAsync(task.localUri);
        if (info.exists) {
          await FileSystem.deleteAsync(task.localUri);
        }
      } catch {}
      if (task.engine === 'ytdlp') {
        FileSystem.deleteAsync(this.ytdlpWorkDir(id), { idempotent: true }).catch(() => {});
      }
      this.tasks.delete(id);
      this.speedTracking.delete(id);
      this.lastProgressNotifyTime.delete(id);
      this.notifyTasks();
      this.syncOngoingNotification(true);
      this.persistTasksImmediately();
      this.pumpQueues();
    }
  }

  async deleteDownload(id: string) {
    await this.cancelDownload(id);
  }

  // -------------------------------------------------------------------------
  // Bulk Actions
  // -------------------------------------------------------------------------

  async resumeAll() {
    for (const task of this.tasks.values()) {
      if (task.status === 'paused' || task.status === 'error') {
        task.status = 'queued';
      }
    }
    this.notifyTasks();
    this.persistTasksImmediately();
    this.pumpQueues();
  }

  async pauseAll() {
    for (const task of this.tasks.values()) {
      if (task.status === 'downloading' || task.status === 'queued') {
        await this.pauseDownload(task.id);
      }
    }
    this.notifyTasks();
    this.persistTasksImmediately();
  }

  async clearCompleted(deleteFiles = true) {
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === 'completed') {
        if (deleteFiles && task.localUri) {
          try {
            const info = await FileSystem.getInfoAsync(task.localUri);
            if (info.exists) {
              await FileSystem.deleteAsync(task.localUri, { idempotent: true });
            }
          } catch {
            // ignore delete errors
          }
        }
        if (task.engine === 'ytdlp') {
          FileSystem.deleteAsync(this.ytdlpWorkDir(id), { idempotent: true }).catch(() => {});
        }
        this.tasks.delete(id);
        this.lastProgressNotifyTime.delete(id);
      }
    }
    this.notifyTasks();
    this.persistTasksImmediately();
  }

  async retryFailed() {
    for (const task of this.tasks.values()) {
      if (task.status === 'error') {
        task.status = 'queued';
        task.error = undefined;
      }
    }
    this.notifyTasks();
    this.persistTasksImmediately();
    this.pumpQueues();
  }

  // -------------------------------------------------------------------------
  // Storage Usage & Cleanup
  // -------------------------------------------------------------------------

  private async scanDirSize(dirUri: string, skipNames: Set<string> = new Set()): Promise<{ bytes: number; count: number }> {
    let bytes = 0;
    let count = 0;
    const entries = await FileSystem.readDirectoryAsync(dirUri);
    for (const name of entries) {
      if (skipNames.has(name)) continue;
      const entryUri = dirUri.endsWith('/') ? `${dirUri}${name}` : `${dirUri}/${name}`;
      try {
        const info = await FileSystem.getInfoAsync(entryUri);
        if (!info.exists) continue;
        if (info.isDirectory) {
          const sub = await this.scanDirSize(`${entryUri}/`);
          bytes += sub.bytes;
          count += sub.count;
        } else if (typeof (info as any).size === 'number') {
          bytes += (info as any).size;
          count++;
        }
      } catch {
        // ignore unreadable entries
      }
    }
    return { bytes, count };
  }

  async getStorageUsage(): Promise<{ freeBytes: number; usedBytes: number; totalDiskBytes: number; itemCount: number }> {
    let freeBytes = 0;
    let totalDiskBytes = 0;
    try {
      if (typeof (FileSystem as any).getFreeDiskStorageAsync === 'function') {
        freeBytes = await (FileSystem as any).getFreeDiskStorageAsync();
      }
      if (typeof (FileSystem as any).getTotalDiskCapacityAsync === 'function') {
        totalDiskBytes = await (FileSystem as any).getTotalDiskCapacityAsync();
      }
    } catch {
      // Not supported in test or non-native environment
    }

    let usedBytes = 0;
    let itemCount = 0;
    let scannedFromDisk = false;

    try {
      if (typeof FileSystem.readDirectoryAsync === 'function') {
        const scanned = await this.scanDirSize(this.getBaseDir(), new Set(['tasks.json', 'queues.json']));
        usedBytes = scanned.bytes;
        itemCount = scanned.count;
        scannedFromDisk = true;
      }
    } catch {
      // Fall back to in-memory sum
    }

    if (!scannedFromDisk) {
      for (const task of this.tasks.values()) {
        if (task.receivedBytes > 0) {
          usedBytes += task.receivedBytes;
          itemCount++;
        }
      }
    }

    return { freeBytes, usedBytes, totalDiskBytes, itemCount };
  }

  async cleanStorage(): Promise<{ cleanedCount: number; freedBytes: number }> {
    let cleanedCount = 0;
    let freedBytes = 0;

    const toRemove: string[] = [];
    for (const [id, task] of this.tasks.entries()) {
      if (task.status === 'completed' || task.status === 'error') {
        toRemove.push(id);
        let fileSize = task.receivedBytes || 0;
        try {
          const info = await FileSystem.getInfoAsync(task.localUri);
          if (info.exists) {
            if (typeof (info as any).size === 'number' && (info as any).size > 0) {
              fileSize = (info as any).size;
            }
            await FileSystem.deleteAsync(task.localUri, { idempotent: true });
          }
        } catch {}
        freedBytes += fileSize;
      }
    }

    for (const id of toRemove) {
      this.tasks.delete(id);
      this.speedTracking.delete(id);
      this.lastProgressNotifyTime.delete(id);
      cleanedCount++;
    }

    // Clean orphaned yt-dlp work directories, cached update APKs, and leftover recognize-* temp folders
    let hasReadDir: boolean;
    try {
      hasReadDir = typeof FileSystem.readDirectoryAsync === 'function';
    } catch {
      hasReadDir = false;
    }
    if (hasReadDir) {
      // 1. Orphaned ytdlp-work/* directories
      const workRoot = `${this.getBaseDir()}ytdlp-work/`;
      try {
        const workDirs = await FileSystem.readDirectoryAsync(workRoot);
        for (const dirName of workDirs) {
          const existing = this.tasks.get(dirName);
          if (!existing || existing.status === 'completed' || existing.status === 'error') {
            const targetUri = `${workRoot}${dirName}/`;
            try {
              const sub = await this.scanDirSize(targetUri);
              freedBytes += sub.bytes;
            } catch {}
            await FileSystem.deleteAsync(targetUri, { idempotent: true }).catch(() => {});
            cleanedCount++;
          }
        }
      } catch {
        // ytdlp-work/ does not exist or cannot be listed
      }

      // 2. Cached GRabbit-v*.apk files and leftover recognize-* temp dirs in cacheDirectory
      const cacheDir = FileSystem.cacheDirectory;
      if (cacheDir) {
        try {
          const cacheEntries = await FileSystem.readDirectoryAsync(cacheDir);
          for (const entry of cacheEntries) {
            const isApk = /^GRabbit-v.*\.apk$/i.test(entry);
            const isRecognizeTmp = entry.startsWith('recognize-');
            if (!isApk && !isRecognizeTmp) continue;
            const entryUri = `${cacheDir}${entry}`;
            try {
              const info = await FileSystem.getInfoAsync(entryUri);
              if (info.exists) {
                if (info.isDirectory) {
                  const sub = await this.scanDirSize(`${entryUri}/`).catch(() => ({ bytes: 0, count: 0 }));
                  freedBytes += sub.bytes;
                } else if (typeof (info as any).size === 'number') {
                  freedBytes += (info as any).size;
                }
                await FileSystem.deleteAsync(entryUri, { idempotent: true });
                cleanedCount++;
              }
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }
    }

    if (cleanedCount > 0) {
      this.notifyTasks();
      this.persistTasksImmediately();
    }

    return { cleanedCount, freedBytes };
  }

  // -------------------------------------------------------------------------
  // Media Library Integration
  // -------------------------------------------------------------------------

  async saveToMediaLibrary(id: string): Promise<{ success: boolean; message: string }> {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'completed') {
      return { success: false, message: 'File is not yet completed.' };
    }

    try {
      const permission = await MediaLibrary.requestPermissionsAsync();
      if (!permission.granted) {
        return { success: false, message: 'Permission to access media library was denied.' };
      }

      await MediaLibrary.saveToLibraryAsync(task.localUri);
      task.savedToLibrary = true;
      this.notifyTasks();
      this.persistTasksImmediately();
      return { success: true, message: 'Saved successfully to Photos / Media Library!' };
    } catch (err: any) {
      return { success: false, message: err.message || 'Failed to save to Media Library.' };
    }
  }

  // -------------------------------------------------------------------------
  // Memory-Safe Checksum Computation & Verification
  // -------------------------------------------------------------------------

  async verifyChecksum(
    id: string,
    algorithm: ChecksumAlgorithm = 'sha256',
    expected?: string
  ): Promise<{ actual: string; verified?: boolean }> {
    const task = this.tasks.get(id);
    if (!task || task.status !== 'completed') {
      throw new Error('Task is not completed or does not exist');
    }

    let actual = '';

    // Fast path: For MD5, native FileSystem.getInfoAsync calculates MD5 with zero JS memory allocation
    if (algorithm === 'md5') {
      try {
        const info = await FileSystem.getInfoAsync(task.localUri, { md5: true });
        if (info.exists && (info as any).md5) {
          actual = String((info as any).md5).toLowerCase();
        }
      } catch (err) {
        console.warn('Native MD5 checksum failed, falling back to chunked hasher:', err);
      }
    }

    // Chunked streaming hash computation for SHA-1, SHA-256, SHA-512, or MD5 fallback
    if (!actual) {
      const fileInfo = await FileSystem.getInfoAsync(task.localUri);
      if (!fileInfo.exists) {
        throw new Error(`Downloaded file not found at ${task.localUri}`);
      }
      const totalSize = (fileInfo as any).size ?? task.receivedBytes;
      const CHUNK_SIZE = 256 * 1024; // 256 KB chunk size to prevent memory spikes
      const hasher = createIncrementalHasher(algorithm);

      let position = 0;
      while (position < totalSize) {
        const readLen = Math.min(CHUNK_SIZE, totalSize - position);
        const base64Chunk = await FileSystem.readAsStringAsync(task.localUri, {
          encoding: FileSystem.EncodingType.Base64,
          position,
          length: readLen,
        });
        const chunkBytes = base64ToBytes(base64Chunk);
        hasher.update(chunkBytes);
        position += readLen;
      }
      actual = hasher.digestHex();
    }

    const cleanExpected = expected?.trim().toLowerCase().replace(/^(sha512|sha256|sha1|md5)[-:]?/i, '');
    const verified = cleanExpected ? actual.toLowerCase() === cleanExpected : undefined;

    task.checksum = {
      algorithm,
      expected,
      actual,
      verified,
    };
    this.notifyTasks();
    this.persistTasksImmediately();
    return { actual, verified };
  }
}

export const mobileDownloadManager = new MobileDownloadManager();
