/**
 * Shared types for gRabbit cross-platform applications (desktop, mobile, web).
 */

export type PlatformId =
  | 'youtube'
  | 'spotify'
  | 'instagram'
  | 'soundcloud'
  | 'tiktok'
  | 'twitter'
  | 'reddit'
  | 'generic';

export type MediaFormat = 'audio' | 'video';

export interface MediaOption {
  format: MediaFormat;
  qualityId: string;
  label: string;
  extension: string;
  estimatedSizeBytes?: number;
  /** Audio kept in the source codec (no re-encode). */
  isOriginalQuality?: boolean;
  /** Resolved direct stream URL when extracted client-side (e.g. standalone mobile). */
  directStreamUrl?: string;
}

export interface MediaItem {
  id: string;
  title: string;
  uploader?: string;
  durationSeconds?: number;
  thumbnailUrl?: string;
  platform: PlatformId;
  url: string;
  description?: string;
  isDownloadable: boolean;
  unavailableReason?: string;
  availableOptions: MediaOption[];
  /** Available subtitle language codes extracted from yt-dlp metadata (e.g. ['en', 'fa', 'es']). */
  availableSubtitleLangs?: string[];
}

export interface PlatformMetadata {
  platform: PlatformId;
  url: string;
  title: string;
  artistOrAuthor?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  items: MediaItem[];
  /** Albums / playlists / sets: items are the tracks. */
  isCollection?: boolean;
  /** Only the first part of the collection could be listed (e.g. Spotify without API credentials). */
  truncated?: boolean;
  isAuthorized?: boolean;
}

export interface RecognizedTrack {
  title: string;
  artist: string;
  album?: string;
  releaseYear?: string;
  genre?: string;
  label?: string;
  coverArtUrl?: string;
  shazamUrl?: string;
  appleMusicUrl?: string;
  spotifyUri?: string;
}

export type SongRecognitionResult = RecognizedTrack;

// ---------------------------------------------------------------------------
// Download manager
// ---------------------------------------------------------------------------

export type DownloadKind = 'http' | 'media' | 'torrent';

export type DownloadStatus =
  | 'queued'
  | 'starting'
  | 'downloading'
  | 'processing'
  | 'paused'
  | 'completed'
  | 'error';

export type Category = 'video' | 'music' | 'documents' | 'compressed' | 'programs' | 'images' | 'other';

export const CATEGORIES: Category[] = [
  'video',
  'music',
  'documents',
  'compressed',
  'programs',
  'images',
  'other',
];

export type ChecksumAlgorithm = 'md5' | 'sha1' | 'sha256' | 'sha512';

export interface SegmentState {
  /** First byte of the segment (inclusive). */
  start: number;
  /** Last byte of the segment (inclusive); null when the total size is unknown. */
  end: number | null;
  /** Bytes already written for this segment. */
  received: number;
  /** Name of the part file inside the item's part directory. */
  part: string;
}

export interface MediaJobInfo {
  platform: PlatformId;
  mediaId: string;
  format: MediaFormat;
  qualityId: string;
  title: string;
  author?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  estimatedSizeBytes?: number;
  /** Human readable current stage, e.g. "Downloading video", "Converting". */
  stage?: string;
  subtitles?: boolean;
  subtitleLang?: string;
  embedChapters?: boolean;
  sponsorBlock?: boolean;
  /** Optional time-range clip (e.g. "00:30-01:45" or "01:10:00-01:12:30"). */
  timeRange?: string;
}

export interface TorrentFileInfo {
  /** Path inside the torrent, '/' separated, without the torrent's own folder. */
  path: string;
  length: number;
  completedLength: number;
  /** Downloaded or skipped. Missing means selected. */
  selected?: boolean;
}

/** Numbers of a running torrent that change several times a second. */
export interface TorrentLiveStats {
  /** Connected peers. */
  peers?: number;
  /** Connected peers that have the whole torrent. */
  seeders?: number;
  /** Bytes per second sent to other peers. */
  uploadSpeed?: number;
  uploadedBytes?: number;
  /** Human readable stage, e.g. "Fetching metadata". */
  stage?: string;
}

export interface TorrentJobInfo extends TorrentLiveStats {
  /** Lowercase hex info hash. */
  infoHash: string;
  /** Where the torrent came from: a magnet link, or a .torrent file the app keeps a copy of. */
  source: 'magnet' | 'file';
  /** Copy of the .torrent file in the app's data folder (source 'file'). */
  torrentFile?: string;
  /** Root name reported by the torrent: a file, or the folder of a multi-file torrent. */
  name?: string;
  /** Known once the metadata has arrived. */
  files?: TorrentFileInfo[];
  /** Magnet added with "choose files first": stop once the file list is known. */
  pickFiles?: boolean;
  /** Paused, waiting for the user to choose which files to download. */
  needsSelection?: boolean;
  /** Completed torrent is currently seeding in aria2. */
  seeding?: boolean;
}

export interface DownloadItem {
  id: string;
  kind: DownloadKind;
  url: string;
  /** Page the link came from; sent as Referer. */
  referrer?: string;
  /**
   * Asked for by another device over the LAN bridge: every request (redirects included) must
   * stay off this machine and the local network.
   */
  publicOnly?: boolean;
  fileName: string;
  /** True when the user picked the name, so the server's name must not replace it. */
  fileNameLocked?: boolean;
  directory: string;
  /** Category and folder were picked automatically and may follow the server's file name. */
  autoPlace?: boolean;
  category: Category;
  status: DownloadStatus;
  totalBytes: number | null;
  receivedBytes: number;
  /** Bytes per second (smoothed). */
  speed: number;
  /** Seconds remaining, when known. */
  eta: number | null;
  /** 0..100 when totalBytes is unknown but progress is (media jobs). */
  percent?: number;
  resumable: boolean;
  /** Requested parallel connections. */
  connections: number;
  activeConnections: number;
  segments?: SegmentState[];
  headers?: Record<string, string>;
  /** Per-download speed cap in bytes/s (0 = unlimited). */
  speedLimit?: number;
  checksum?: {
    algorithm: ChecksumAlgorithm;
    expected?: string;
    actual?: string;
    verified?: boolean;
  };
  media?: MediaJobInfo;
  torrent?: TorrentJobInfo;
  mimeType?: string;
  etag?: string;
  lastModified?: string;
  error?: string;
  errorCode?: string;
  retries: number;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  /** Full path of the finished file. */
  filePath?: string;
  /** ID of the download queue this item belongs to (defaults to 'main'). */
  queueId?: string;
}

/**
 * The fields of a download that change while it runs. Sent several times a second instead of
 * the whole item; anything else about an item arrives as a full `DownloadItem`.
 */
export interface DownloadProgressPatch {
  id: string;
  status: DownloadStatus;
  totalBytes: number | null;
  receivedBytes: number;
  speed: number;
  eta: number | null;
  percent?: number;
  activeConnections: number;
  retries: number;
  /** Current stage of a media job. */
  stage?: string;
  /** Only for downloads the renderer asked to watch (segment map / inspector). */
  segments?: SegmentState[];
  /** Peers, upload and stage of a running torrent; per-file progress only for watched downloads. */
  torrent?: TorrentLiveStats & { files?: TorrentFileInfo[] };
}

/** Totals across all running downloads, for the title bar, sidebar and tray. */
export interface DownloadsAggregate {
  active: number;
  /** Bytes per second across active downloads. */
  speed: number;
  /** 0..100 across active downloads, or null when unknown / nothing is active. */
  percent: number | null;
}

export interface DownloadQueueScheduler {
  enabled: boolean;
  /** 'HH:MM', local time */
  startTime: string;
  /** 'HH:MM', or '' for no stop time */
  stopTime: string;
  /** Weekdays (0 = Sunday … 6 = Saturday) the schedule starts on. Missing or empty = every day. */
  days?: number[];
}

export type QueueAfterAction = 'none' | 'stopQueue' | 'quit' | 'sleep' | 'shutdown';

export interface DownloadQueue {
  id: string;
  name: string;
  enabled: boolean;
  maxConcurrent: number;
  scheduler?: DownloadQueueScheduler;
  afterQueue?: QueueAfterAction;
  order: string[];
}

export interface AddHttpDownloadRequest {
  url: string;
  fileName?: string;
  directory?: string;
  category?: Category;
  connections?: number;
  referrer?: string;
  /** See DownloadItem.publicOnly. */
  publicOnly?: boolean;
  headers?: Record<string, string>;
  speedLimitKBps?: number;
  checksum?: { algorithm: ChecksumAlgorithm; expected?: string };
  startPaused?: boolean;
  queueId?: string;
}

export interface AddMediaDownloadRequest {
  url: string;
  platform: PlatformId;
  mediaId: string;
  format: MediaFormat;
  qualityId: string;
  title: string;
  author?: string;
  thumbnailUrl?: string;
  durationSeconds?: number;
  estimatedSizeBytes?: number;
  directory?: string;
  startPaused?: boolean;
  queueId?: string;
  subtitles?: boolean;
  subtitleLang?: string;
  embedChapters?: boolean;
  sponsorBlock?: boolean;
  /** Optional time-range clip (e.g. "00:30-01:45" or "01:10:00-01:12:30"). */
  timeRange?: string;
}

/** Exactly one of `magnet` and `torrentPath` is set. */
export interface AddTorrentDownloadRequest {
  magnet?: string;
  /** A .torrent file on this computer. */
  torrentPath?: string;
  directory?: string;
  startPaused?: boolean;
  queueId?: string;
  speedLimitKBps?: number;
  /** Indices (into the .torrent's file list) to download; missing means all of them. */
  selectedFiles?: number[];
  /** Magnet links: pause once the file list arrives so the user can choose. */
  pickFiles?: boolean;
}

/** What the add dialog shows before a torrent is added. */
export interface TorrentPreview {
  infoHash: string;
  name?: string;
  /** Known for .torrent files; magnet links only learn it once metadata arrives. */
  totalBytes?: number;
  fileCount?: number;
  /** The file list of a .torrent file (magnet links have none yet). */
  files?: { path: string; length: number }[];
  trackers: number;
  /** An unfinished download of the same torrent that is already in the list. */
  existingId?: string;
}

export interface LanTransferInfo {
  url: string;
  deepLink: string;
  fileName: string;
  sizeBytes: number | null;
  expiresAt: number;
}

export interface ProbeResult {
  url: string;
  finalUrl: string;
  fileName: string;
  totalBytes: number | null;
  resumable: boolean;
  mimeType?: string;
  category: Category;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export type Language = 'en' | 'fa';
export type Theme = 'system' | 'light' | 'dark';
export type AfterQueueAction = 'none' | 'quit' | 'sleep' | 'shutdown';
export type BrowserName = '' | 'chrome' | 'edge' | 'firefox' | 'brave' | 'opera' | 'vivaldi' | 'chromium';

export interface ExtensionSettings {
  enabled: boolean;
  port: number;
  token: string;
  autoCapture: boolean;
  /** Bind RPC bridge to 0.0.0.0 so Android companion app can pair over local Wi-Fi. */
  allowLan?: boolean;
}

export interface AutomationSettings {
  /** Automatically extract downloaded archives (.zip, .tar.gz, etc.) */
  autoExtractArchives: boolean;
  /** Extract archive into a dedicated subfolder matching the archive name */
  extractToSubfolder: boolean;
  /** Delete the original archive after successful extraction */
  deleteArchiveAfterExtraction: boolean;
  /** Custom command to execute on completion. Supports {filePath}, {fileName}, {directory}, {category}, {fileSize}. */
  customCommand: string;
  /** Play an audio completion chime when a download finishes */
  playCompletionSound: boolean;
}

export interface SpeedScheduleSettings {
  enabled: boolean;
  /** Start time (HH:MM, local time) when speed limit applies */
  startTime: string;
  /** Stop time (HH:MM, local time) when speed limit ends */
  stopTime: string;
  /** Throttled speed limit in KB/s during the scheduled window */
  speedLimitKBps: number;
  /** Weekdays (0 = Sunday … 6 = Saturday). Empty = every day. */
  days?: number[];
}

export interface SiteRule {
  /** Exact domain (e.g. "example.com") or wildcard ("*.example.com"). */
  domainPattern: string;
  maxConnections?: number;
  customDirectory?: string;
  speedLimitKBps?: number;
  headers?: Record<string, string>;
}

export interface TorrentSettings {
  /** Keep seeding until this upload/download ratio, 0 = stop as soon as the download completes. */
  seedRatio: number;
  /** KB/s uploaded across all torrents, 0 = unlimited. */
  maxUploadKBps: number;
  /** Find peers through the DHT and local peer discovery as well as trackers. */
  enableDht: boolean;
  /** Register GRabbit as the handler for magnet: links. */
  handleMagnetLinks: boolean;
}

export interface AppSettings {
  language: Language;
  theme: Theme;
  downloadDir: string;
  /** Put finished files in <downloadDir>/<Category>. */
  categorySubfolders: boolean;
  maxConcurrent: number;
  defaultConnections: number;
  maxRetries: number;
  /** KB/s across all downloads, 0 = unlimited. */
  globalSpeedLimitKBps: number;
  clipboardMonitor: boolean;
  notifications: boolean;
  closeToTray: boolean;
  resumeOnStartup: boolean;
  /** Launch GRabbit on Windows startup (openAtLogin). */
  startOnBoot: boolean;
  /** Start minimized to the system tray when launching on boot. */
  startMinimized: boolean;
  /** Global shortcut to summon floating quick grab pill from any screen. */
  globalShortcut: {
    enabled: boolean;
    accelerator: string;
  };
  /** Automatic application updates via GitHub Releases. */
  updates: {
    autoCheck: boolean;
    autoDownload: boolean;
  };
  userAgent: string;
  /** http://host:port, used by both engines. Empty = direct connection. */
  proxy: string;
  afterQueue: AfterQueueAction;
  scheduler: {
    enabled: boolean;
    /** HH:MM, local time. */
    startTime: string;
    /** HH:MM, or '' for no stop time. */
    stopTime: string;
    /** Weekdays (0 = Sunday … 6 = Saturday) the schedule starts on. Missing or empty = every day. */
    days?: number[];
  };
  automation: AutomationSettings;
  speedSchedule: SpeedScheduleSettings;
  media: {
    defaultAudioFormat: 'mp3' | 'm4a';
    defaultVideoQuality: string;
    cookiesFromBrowser: BrowserName;
    cookiesFile: string;
    spotifyClientId: string;
    spotifyClientSecret: string;
    instagramSessionId: string;
  };
  extension: ExtensionSettings;
  torrent: TorrentSettings;
  /** Optional per-domain overrides (connections, folder, speed cap, headers). */
  siteRules?: SiteRule[];
  /** Whether the user has completed the initial onboarding wizard. */
  onboarded?: boolean;
}

// ---------------------------------------------------------------------------
// Extension RPC Bridge
// ---------------------------------------------------------------------------

export interface RpcPingResponse {
  app: 'GRabbit';
  version: string;
  authenticated: boolean;
  port: number;
}

export interface RpcStatusResponse {
  app: 'GRabbit';
  version: string;
  authenticated: boolean;
  port: number;
  activeDownloads: number;
  totalSpeed: number;
  queueLength: number;
}

export interface RpcAddDownloadRequest {
  url: string;
  fileName?: string;
  category?: Category;
  directory?: string;
  referrer?: string;
  headers?: Record<string, string>;
  cookies?: string;
  userAgent?: string;
  startPaused?: boolean;
  /** For media links: which kind to grab. Defaults to audio on music platforms, video elsewhere. */
  format?: 'audio' | 'video';
}

export interface RpcAddBatchRequest {
  items: RpcAddDownloadRequest[];
}

export interface RpcAddDownloadResponse {
  success: boolean;
  item?: DownloadItem;
  items?: DownloadItem[];
  error?: string;
}

export interface DetectedMediaStream {
  url: string;
  title?: string;
  mimeType?: string;
  format?: 'video' | 'audio' | 'stream';
  sizeBytes?: number;
  quality?: string;
  tabId?: number;
}

export interface ToolInfo {
  ytdlp: { path: string; version: string | null };
  ffmpeg: { path: string; version: string | null };
  ffprobe: { path: string; version: string | null };
  aria2: { path: string; version: string | null };
  appVersion: string;
  dataDir: string;
  lanIp?: string;
}

export interface ClipboardLink {
  url: string;
  /** 'media' when a platform adapter (or yt-dlp) should handle it, 'file' for the download manager, 'torrent' for magnet links and .torrent files. */
  kind: 'media' | 'file' | 'torrent';
}

export interface AppError {
  code: string;
  message: string;
}

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'downloaded'
  | 'error';

export interface UpdateStatusInfo {
  state: UpdateState;
  version?: string;
  releaseDate?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  progressPercent?: number;
  error?: string;
}

export interface GrabPillInitData {
  clipboardUrl?: string;
}

/** API the preload script exposes on `window.grabbit`. */
export interface GrabbitApi {
  platform: string;
  settings: {
    get(): Promise<AppSettings>;
    update(patch: DeepPartial<AppSettings>): Promise<AppSettings>;
    chooseDirectory(current?: string): Promise<string | null>;
    chooseFile(filters?: { name: string; extensions: string[] }[]): Promise<string | null>;
  };
  downloads: {
    list(): Promise<DownloadItem[]>;
    probe(url: string, headers?: Record<string, string>): Promise<ProbeResult>;
    addHttp(requests: AddHttpDownloadRequest[]): Promise<DownloadItem[]>;
    addMedia(requests: AddMediaDownloadRequest[]): Promise<DownloadItem[]>;
    addTorrent(requests: AddTorrentDownloadRequest[]): Promise<DownloadItem[]>;
    /** Reads a magnet link or .torrent file without adding it. */
    inspectTorrent(source: { magnet?: string; torrentPath?: string }): Promise<TorrentPreview>;
    /** Chooses which files of a torrent to download (indices into its file list). */
    setTorrentFiles(id: string, selected: number[]): Promise<DownloadItem>;
    pause(ids: string[]): Promise<void>;
    resume(ids: string[]): Promise<void>;
    retry(ids: string[]): Promise<void>;
    remove(ids: string[], deleteFiles: boolean): Promise<void>;
    clearCompleted(): Promise<void>;
    pauseAll(): Promise<void>;
    resumeAll(): Promise<void>;
    move(id: string, direction: 'up' | 'down' | 'top' | 'bottom'): Promise<void>;
    changeUrl(id: string, url: string): Promise<void>;
    setSpeedLimit(id: string, kbps: number): Promise<void>;
    verifyChecksum(id: string, algorithm: ChecksumAlgorithm, expected?: string): Promise<DownloadItem>;
    openFile(id: string): Promise<void>;
    showInFolder(id: string): Promise<void>;
    copyUrl(id: string): Promise<void>;
    createTransferLink(id: string): Promise<LanTransferInfo | null>;
    stopSeeding(id: string): Promise<void>;
    exportList(): Promise<string>;
    importList(payload: string): Promise<DownloadItem[]>;
    /** Whole items: new downloads and anything other than running progress. */
    onChanged(listener: (items: DownloadItem[]) => void): () => void;
    /** Running progress of active downloads. */
    onProgress(listener: (patches: DownloadProgressPatch[]) => void): () => void;
    onAggregate(listener: (aggregate: DownloadsAggregate) => void): () => void;
    /** Which downloads should have live segment data in their progress updates. */
    watchSegments(ids: string[]): Promise<void>;
    onRemoved(listener: (ids: string[]) => void): () => void;
    /** New queue order after a move. */
    onOrderChanged(listener: (ids: string[]) => void): () => void;
    /** Fired when post-download automation chime sound should play. */
    onAutomationSound(listener: () => void): () => void;
  };
  queues: {
    list(): Promise<DownloadQueue[]>;
    create(name: string, options?: Partial<DownloadQueue>): Promise<DownloadQueue>;
    update(id: string, patch: Partial<DownloadQueue>): Promise<DownloadQueue>;
    delete(id: string): Promise<void>;
    start(id: string): Promise<void>;
    stop(id: string): Promise<void>;
    moveItem(itemId: string, targetQueueId: string): Promise<void>;
    reorder(queueId: string, order: string[]): Promise<void>;
    onChanged(listener: (queues: DownloadQueue[]) => void): () => void;
  };
  media: {
    resolve(url: string): Promise<PlatformMetadata>;
    search(query: string, limit?: number): Promise<MediaItem[]>;
  };
  recognize: {
    file(path: string): Promise<RecognizedTrack | null>;
    url(url: string): Promise<RecognizedTrack | null>;
  };
  tools: {
    info(): Promise<ToolInfo>;
    updateYtDlp(): Promise<string>;
  };
  updater: {
    check(): Promise<UpdateStatusInfo>;
    download(): Promise<void>;
    install(): Promise<void>;
    onStatus(listener: (status: UpdateStatusInfo) => void): () => void;
  };
  pill: {
    hide(): Promise<void>;
    submit(url: string, action?: 'grab' | 'download'): Promise<void>;
    onInit(listener: (data: GrabPillInitData) => void): () => void;
  };
  app: {
    openExternal(url: string): Promise<void>;
    openPath(path: string): Promise<void>;
    getPathForFile(file: File): string;
    onClipboardLink(listener: (link: ClipboardLink) => void): () => void;
    /** A magnet link or .torrent file was opened with GRabbit (browser, Explorer): ask the user to add it. */
    onTorrentRequested(listener: (source: { magnet?: string; torrentPath?: string }) => void): () => void;
    onNavigate(listener: (view: string) => void): () => void;
    toggleMiniMode(enable?: boolean): Promise<boolean>;
    isMiniMode(): Promise<boolean>;
    onMiniModeChanged(listener: (isMini: boolean) => void): () => void;
    /** Saves a redacted diagnostics report chosen by the user; the path, or null when cancelled. */
    exportDiagnostics(): Promise<string | null>;
  };
}

export type DeepPartial<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends object ? DeepPartial<NonNullable<T[K]>> : T[K];
};

export const IPC = {
  settingsGet: 'settings:get',
  settingsUpdate: 'settings:update',
  chooseDirectory: 'dialog:choose-directory',
  chooseFile: 'dialog:choose-file',
  downloadsList: 'downloads:list',
  downloadsProbe: 'downloads:probe',
  downloadsAddHttp: 'downloads:add-http',
  downloadsAddMedia: 'downloads:add-media',
  downloadsAddTorrent: 'downloads:add-torrent',
  downloadsInspectTorrent: 'downloads:inspect-torrent',
  downloadsSetTorrentFiles: 'downloads:set-torrent-files',
  downloadsPause: 'downloads:pause',
  downloadsResume: 'downloads:resume',
  downloadsRetry: 'downloads:retry',
  downloadsRemove: 'downloads:remove',
  downloadsClearCompleted: 'downloads:clear-completed',
  downloadsPauseAll: 'downloads:pause-all',
  downloadsResumeAll: 'downloads:resume-all',
  downloadsMove: 'downloads:move',
  downloadsChangeUrl: 'downloads:change-url',
  downloadsSetSpeedLimit: 'downloads:set-speed-limit',
  downloadsVerify: 'downloads:verify',
  downloadsOpenFile: 'downloads:open-file',
  downloadsShowInFolder: 'downloads:show-in-folder',
  downloadsCopyUrl: 'downloads:copy-url',
  downloadsCreateTransferLink: 'downloads:create-transfer-link',
  downloadsStopSeeding: 'downloads:stop-seeding',
  downloadsExportList: 'downloads:export-list',
  downloadsImportList: 'downloads:import-list',
  downloadsChanged: 'downloads:changed',
  downloadsProgress: 'downloads:progress',
  downloadsAggregate: 'downloads:aggregate',
  downloadsWatchSegments: 'downloads:watch-segments',
  downloadsRemoved: 'downloads:removed',
  downloadsOrder: 'downloads:order',
  queuesList: 'queues:list',
  queuesCreate: 'queues:create',
  queuesUpdate: 'queues:update',
  queuesDelete: 'queues:delete',
  queuesStart: 'queues:start',
  queuesStop: 'queues:stop',
  queuesMoveItem: 'queues:move-item',
  queuesReorder: 'queues:reorder',
  queuesChanged: 'queues:changed',
  mediaResolve: 'media:resolve',
  mediaSearch: 'media:search',
  recognizeFile: 'recognize:file',
  recognizeUrl: 'recognize:url',
  toolsInfo: 'tools:info',
  toolsUpdateYtDlp: 'tools:update-yt-dlp',
  updaterCheck: 'updater:check',
  updaterDownload: 'updater:download',
  updaterInstall: 'updater:install',
  updaterStatus: 'updater:status',
  pillHide: 'pill:hide',
  pillSubmit: 'pill:submit',
  pillInit: 'pill:init',
  openExternal: 'app:open-external',
  openPath: 'app:open-path',
  clipboardLink: 'app:clipboard-link',
  torrentRequested: 'app:torrent-requested',
  navigate: 'app:navigate',
  toggleMiniMode: 'app:toggle-mini-mode',
  isMiniMode: 'app:is-mini-mode',
  exportDiagnostics: 'app:export-diagnostics',
  miniModeChanged: 'app:mini-mode-changed',
  automationPlaySound: 'automation:play-sound',
} as const;
