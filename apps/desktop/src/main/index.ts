const startupStartTime = performance.now();

import { app, BrowserWindow, dialog, Menu, nativeImage, nativeTheme, Notification, protocol, shell, Tray } from 'electron';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isMagnetLink } from '@grabbit/utils';
import {
  IPC,
  type AfterQueueAction,
  type AppSettings,
  type ClipboardLink,
  type DownloadItem,
  type DownloadsAggregate,
} from '../shared/types';
import { initLogger, logger } from './logger';
import { SettingsService } from './settings';
import { DownloadManager } from './downloads/manager';
import { Aria2Service, seedOptions } from './downloads/aria2';
import { configureHttpProxy } from './downloads/http-client';
import { PlatformRouter } from './media/router';
import { MusicRecognizer } from './media/recognizer';
import { setMediaConfig } from './media/config';
import { resolveBinaries, resourcePath } from './paths';
import { ClipboardWatcher } from './clipboard-watcher';
import { DesktopRpcBridge } from './rpc-bridge';
import { AutoUpdaterService } from './updater';
import { GrabPillManager } from './grab-pill';
import { getPrimaryLanIp, registerIpc } from './ipc';
import { mainText, type MainMessageKey } from './messages';
import { MEDIA_PREVIEW_SCHEME, servePreviewMediaRequest } from './media-preview-protocol';

const APP_ID = 'com.grabbit.desktop';
const TITLE_BAR_HEIGHT = 40;

protocol.registerSchemesAsPrivileged([
  {
    scheme: MEDIA_PREVIEW_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

// Separate profile (portable use, testing): GRABBIT_DATA_DIR=<folder>
if (process.env.GRABBIT_DATA_DIR) app.setPath('userData', process.env.GRABBIT_DATA_DIR);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.setAppUserModelId(APP_ID);

const dataDir = app.getPath('userData');
const tempRoot = join(dataDir, 'temp');
initLogger(join(dataDir, 'logs'));

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;

const settings = new SettingsService(dataDir);
const text = (key: MainMessageKey, params?: Record<string, string | number>) => mainText(settings.get().language, key, params);
const router = new PlatformRouter();
const recognizer = new MusicRecognizer();

function send(channel: string, payload: unknown = undefined): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function appIcon(): Electron.NativeImage {
  return nativeImage.createFromPath(resourcePath('icon.png'));
}

function showWindow(view?: string): void {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (view) send(IPC.navigate, view);
}

function notify(title: string, body: string, onClick?: () => void): void {
  if (!settings.get().notifications || !Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: appIcon(), silent: false });
  if (onClick) n.on('click', onClick);
  n.show();
}

// ---------------------------------------------------------------- binaries / media config

function applyMediaConfig(s: AppSettings): void {
  const bins = resolveBinaries();
  setMediaConfig({
    ytdlpPath: bins.ytdlp,
    ffmpegPath: bins.ffmpeg,
    ffprobePath: bins.ffprobe,
    ffmpegDir: bins.ffmpegDir,
    // Electron doubles as Node: yt-dlp uses it to solve YouTube's JavaScript challenges
    jsRuntime: { path: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } },
    proxy: s.proxy,
    cookiesFile: s.media.cookiesFile,
    cookiesFromBrowser: s.media.cookiesFromBrowser,
    spotifyClientId: s.media.spotifyClientId,
    spotifyClientSecret: s.media.spotifyClientSecret,
    instagramSessionId: s.media.instagramSessionId,
    tempDir: tempRoot,
  });
}

// ---------------------------------------------------------------- torrents

const aria2 = new Aria2Service({
  getBinary: () => resolveBinaries().aria2,
  getSettings: () => settings.get(),
  stateDir: join(dataDir, 'aria2'),
});

/** A magnet link or .torrent file Windows handed to GRabbit on its command line. */
function torrentFromArgv(argv: string[]): { magnet?: string; torrentPath?: string } | null {
  for (const arg of argv.slice(1)) {
    if (/^magnet:\?/i.test(arg)) return { magnet: arg };
    if (/\.torrent$/i.test(arg) && existsSync(arg)) return { torrentPath: resolve(arg) };
  }
  return null;
}

/** Waits for the renderer before asking it to show the add-torrent dialog. */
let pendingTorrentRequest = torrentFromArgv(process.argv);

function requestTorrent(source: { magnet?: string; torrentPath?: string }): void {
  pendingTorrentRequest = source;
  showWindow('downloads');
  if (mainWindow && !mainWindow.webContents.isLoading()) flushTorrentRequest();
}

function flushTorrentRequest(): void {
  if (!pendingTorrentRequest) return;
  send(IPC.torrentRequested, pendingTorrentRequest);
  pendingTorrentRequest = null;
}

/** Registers (or unregisters) GRabbit for magnet: links, as the user chose in Settings. */
function syncMagnetHandler(enabled: boolean): void {
  try {
    // In development Electron runs the app folder, which has to be passed along
    const args = process.defaultApp && process.argv.length >= 2 ? [resolve(process.argv[1])] : [];
    if (enabled) app.setAsDefaultProtocolClient('magnet', process.execPath, args);
    else if (app.isDefaultProtocolClient('magnet', process.execPath, args)) app.removeAsDefaultProtocolClient('magnet', process.execPath, args);
  } catch (err) {
    logger.warn({ err }, 'Could not update the magnet link handler');
  }
}

// ---------------------------------------------------------------- download manager

const fileLabel = (item: DownloadItem) => item.media?.title ?? item.fileName;

const manager = new DownloadManager({
  dataDir,
  tempRoot,
  router,
  torrent: {
    rpc: () => aria2.rpc(),
    options: () => seedOptions(settings.get().torrent),
    setDownloadLimit: (rate) => aria2.setDownloadLimit(rate),
    onIdle: () => aria2.onIdle(),
  },
  getSettings: () => settings.get(),
  onItemsChanged: (items) => send(IPC.downloadsChanged, items),
  onItemsProgress: (patches) => send(IPC.downloadsProgress, patches),
  onItemsRemoved: (ids) => send(IPC.downloadsRemoved, ids),
  onOrderChanged: (ids) => send(IPC.downloadsOrder, ids),
  onQueuesChanged: (queues) => send(IPC.queuesChanged, queues),
  onCompleted: (item) => {
    const s = settings.get();
    if (s.automation?.playCompletionSound !== false) {
      send(IPC.automationPlaySound);
    }
    const mismatch = item.checksum?.verified === false;
    notify(text(mismatch ? 'notify.checksumMismatch' : 'notify.complete'), fileLabel(item), () => {
      if (item.filePath) shell.showItemInFolder(item.filePath);
    });
  },
  onNeedsSelection: (item) => notify(text('notify.chooseFiles'), fileLabel(item), () => showWindow('downloads')),
  onFailed: (item) => notify(text('notify.failed'), `${fileLabel(item)}\n${item.error ?? ''}`.trim(), () => showWindow('downloads')),
  onQueueDrained: (action) => void runAfterQueueAction(action),
  onAggregateProgress: ({ fraction, active, speed, hasError, hasPaused }) => {
    updateTrayTooltip(active);
    sendAggregate({
      active,
      speed,
      percent: fraction === null || fraction < 0 ? null : Math.round(Math.min(1, fraction) * 100),
    });
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (fraction === null) {
      if (hasError) {
        mainWindow.setProgressBar(1, { mode: 'error' });
      } else if (hasPaused) {
        mainWindow.setProgressBar(1, { mode: 'paused' });
      } else {
        mainWindow.setProgressBar(-1);
      }
    } else if (fraction < 0) {
      mainWindow.setProgressBar(2, { mode: 'indeterminate' });
    } else {
      const mode = hasError ? 'error' : hasPaused ? 'paused' : 'normal';
      mainWindow.setProgressBar(Math.min(1, fraction), { mode });
    }
  },
});

let lastAggregate = '';

/** Totals for the title bar and sidebar; sent only when they change. */
function sendAggregate(aggregate: DownloadsAggregate): void {
  const key = `${aggregate.active}|${Math.round(aggregate.speed)}|${aggregate.percent}`;
  if (key === lastAggregate) return;
  lastAggregate = key;
  send(IPC.downloadsAggregate, aggregate);
}

const AFTER_QUEUE_COUNTDOWN_SECONDS = 60;
let afterQueuePrompt: AbortController | null = null;

/**
 * Shows a dialog the user can cancel; resolves true when the countdown runs out or the user
 * confirms, false when they cancel or a download starts in the meantime.
 */
async function confirmPowerAction(action: 'sleep' | 'shutdown'): Promise<boolean> {
  afterQueuePrompt?.abort();
  const prompt = new AbortController();
  afterQueuePrompt = prompt;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    prompt.abort();
  }, AFTER_QUEUE_COUNTDOWN_SECONDS * 1000);
  // A download that starts during the countdown (schedule, browser, mobile) cancels the action
  const watch = setInterval(() => {
    if (manager.hasActive()) prompt.abort();
  }, 1000);

  try {
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      title: text('after.title'),
      message: text(action === 'sleep' ? 'after.sleep' : 'after.shutdown', { seconds: AFTER_QUEUE_COUNTDOWN_SECONDS }),
      buttons: [text('after.cancel'), text(action === 'sleep' ? 'after.sleepNow' : 'after.shutdownNow')],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: prompt.signal,
    };
    const visible = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
    const { response } = visible ? await dialog.showMessageBox(visible, options) : await dialog.showMessageBox(options);
    if (timedOut) return !manager.hasActive();
    return response === 1 && !prompt.signal.aborted;
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    if (afterQueuePrompt === prompt) afterQueuePrompt = null;
  }
}

async function runAfterQueueAction(requested?: AfterQueueAction): Promise<void> {
  const action = requested ?? settings.get().afterQueue;
  if (action === 'none') return;
  logger.info({ action }, 'Queue finished: running the after-queue action');
  if (action === 'quit') {
    quitting = true;
    app.quit();
    return;
  }
  if (!(await confirmPowerAction(action))) {
    logger.info({ action }, 'After-queue action cancelled');
    return;
  }
  let cmd: string;
  let args: string[];
  if (action === 'sleep') {
    if (process.platform === 'win32') {
      cmd = 'rundll32.exe';
      args = ['powrprof.dll,SetSuspendState', '0,1,0'];
    } else if (process.platform === 'darwin') {
      cmd = 'pmset';
      args = ['sleepnow'];
    } else {
      cmd = 'systemctl';
      args = ['suspend'];
    }
  } else {
    if (process.platform === 'win32') {
      cmd = 'shutdown';
      args = ['/s', '/t', '0'];
    } else if (process.platform === 'darwin') {
      cmd = 'osascript';
      args = ['-e', 'tell app "System Events" to shut down'];
    } else {
      cmd = 'systemctl';
      args = ['poweroff'];
    }
  }
  const child = spawn(cmd, args, { windowsHide: true, detached: true, stdio: 'ignore' });
  child.on('error', (err) => logger.warn({ err, action, cmd }, 'After-queue power action failed'));
  child.unref();
}

// ---------------------------------------------------------------- clipboard

const clipboardWatcher = new ClipboardWatcher((link: ClipboardLink) => {
  send(IPC.clipboardLink, link);
  const focused = mainWindow?.isFocused();
  if (!focused) {
    const title = link.kind === 'media' ? 'notify.mediaLinkCopied' : link.kind === 'torrent' ? 'notify.magnetLinkCopied' : 'notify.fileLinkCopied';
    const shown = link.kind === 'torrent' && link.url.length > 120 ? `${link.url.slice(0, 117)}…` : link.url;
    notify(text(title), `${shown}\n${text('notify.clickToGrab')}`, () => {
      showWindow(link.kind === 'media' ? 'grab' : 'downloads');
      send(IPC.clipboardLink, link);
    });
  }
});

function syncLoginItemSettings(startOnBoot: boolean, startMinimized: boolean): void {
  try {
    app.setLoginItemSettings({
      openAtLogin: startOnBoot,
      args: startMinimized ? ['--hidden'] : [],
      path: process.execPath,
    });
  } catch (err) {
    logger.warn({ err }, 'Failed to set Windows login item settings');
  }
}

// ---------------------------------------------------------------- window & tray

function themeColors(): { background: string; symbol: string } {
  return nativeTheme.shouldUseDarkColors ? { background: '#0f1117', symbol: '#e6e8ef' } : { background: '#f6f7fb', symbol: '#1b1e28' };
}

function applyTheme(): void {
  nativeTheme.themeSource = settings.get().theme;
  const colors = themeColors();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setBackgroundColor(colors.background);
    try {
      mainWindow.setTitleBarOverlay({ color: '#00000000', symbolColor: colors.symbol, height: TITLE_BAR_HEIGHT });
    } catch {
      // overlay not available
    }
  }
}

let isMini = false;
let normalBounds: Electron.Rectangle | null = null;

function toggleMiniMode(enable?: boolean): boolean {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const target = enable !== undefined ? enable : !isMini;
  if (target === isMini) return isMini;
  isMini = target;
  if (isMini) {
    normalBounds = mainWindow.getBounds();
    mainWindow.setAlwaysOnTop(true, 'floating');
    mainWindow.setMinimumSize(320, 140);
    mainWindow.setSize(360, 160, true);
    mainWindow.setResizable(false);
  } else {
    mainWindow.setAlwaysOnTop(false);
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(720, 520);
    if (normalBounds) {
      mainWindow.setBounds(normalBounds, true);
    } else {
      mainWindow.setSize(1280, 820, true);
    }
  }
  mainWindow.webContents.send(IPC.miniModeChanged, isMini);
  return isMini;
}

function createWindow(): void {
  const colors = themeColors();
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: 'GRabbit',
    icon: appIcon(),
    backgroundColor: colors.background,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: colors.symbol, height: TITLE_BAR_HEIGHT },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (!process.argv.includes('--hidden') || pendingTorrentRequest) mainWindow?.show();
  });
  mainWindow.webContents.on('did-finish-load', () => {
    // Give the renderer a moment to subscribe before it is asked for the add-torrent dialog
    setTimeout(flushTorrentRequest, 300);
  });

  mainWindow.on('close', (event) => {
    if (!quitting && settings.get().closeToTray && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Links never navigate the app window: open them in the user's browser instead
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.ELECTRON_RENDERER_URL;
    if (devUrl && url.startsWith(devUrl)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  });

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

let trayActive = -1;

function updateTrayTooltip(active: number): void {
  if (!tray || active === trayActive) return;
  trayActive = active;
  tray.setToolTip(active > 0 ? text('tray.active', { count: active }) : 'GRabbit');
}

/** (Re)builds the tray menu in the current language. */
function buildTrayMenu(): void {
  if (!tray) return;
  const accelerator = settings.get().globalShortcut.accelerator.replace('CommandOrControl', 'Ctrl');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: text('tray.open'), click: () => showWindow() },
      { label: `${text('tray.pill')} (${accelerator})`, click: () => grabPill.show() },
      {
        label: text('tray.miniMode'),
        click: () => {
          showWindow();
          toggleMiniMode(true);
        },
      },
      { label: text('tray.grab'), click: () => showWindow('grab') },
      { label: text('tray.downloads'), click: () => showWindow('downloads') },
      { type: 'separator' },
      { label: text('tray.resumeAll'), click: () => manager.resumeAll() },
      { label: text('tray.pauseAll'), click: () => manager.pauseAll() },
      { type: 'separator' },
      {
        label: text('tray.quit'),
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ])
  );
}

function createTray(): void {
  const icon = appIcon().resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.setToolTip('GRabbit');
  buildTrayMenu();
  tray.on('click', () => showWindow());
}

// ---------------------------------------------------------------- app lifecycle

const rpcBridge = new DesktopRpcBridge({
  manager,
  router,
  recognizer,
  settings,
  version: app.getVersion(),
  onDownloadsAdded: (items) => {
    showWindow('downloads');
    const title = items.length === 1 ? text('notify.addedRemote') : text('notify.addedRemoteMany', { count: items.length });
    const body = items.slice(0, 3).map(fileLabel).join('\n') + (items.length > 3 ? '\n…' : '');
    notify(title, body, () => showWindow('downloads'));
  },
});

const updater = new AutoUpdaterService({
  getSettings: () => settings.get(),
  onStatusChange: (status) => send(IPC.updaterStatus, status),
  notify: (title, body, onClick) => notify(title, body, onClick),
});

const grabPill = new GrabPillManager({
  getAccelerator: () => settings.get().globalShortcut.accelerator,
  isEnabled: () => settings.get().globalShortcut.enabled,
  onOpenMainWithUrl: (url, action) => {
    if (isMagnetLink(url)) {
      requestTorrent({ magnet: url });
      return;
    }
    showWindow(action === 'download' ? 'downloads' : 'grab');
    send(IPC.clipboardLink, { url, kind: action === 'download' ? 'file' : 'media' });
  },
});

app.on('second-instance', (_event, argv) => {
  const torrent = torrentFromArgv(argv);
  if (torrent) requestTorrent(torrent);
  else showWindow();
});

let managerShutDown = false;
let aria2Stopped = false;

app.on('before-quit', (event) => {
  quitting = true;
  // aria2 gets a moment to write its resume files; the manager saves first so the running
  // torrents are recorded as paused / queued rather than failed by the engine going away
  if (!aria2Stopped && aria2.isRunning()) {
    event.preventDefault();
    aria2Stopped = true;
    if (!managerShutDown) {
      managerShutDown = true;
      manager.shutdown();
    }
    void aria2.stop().finally(() => app.quit());
  }
});

app.on('will-quit', () => {
  grabPill.destroy();
  clipboardWatcher.setEnabled(false);
  rpcBridge.stop();
  if (!managerShutDown) {
    managerShutDown = true;
    manager.shutdown();
  }
  aria2.killNow();
  settings.flush();
});

app.on('window-all-closed', () => {
  if (!settings.get().closeToTray) app.quit();
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  protocol.handle(MEDIA_PREVIEW_SCHEME, (request) => servePreviewMediaRequest(request, (id) => manager.get(id)));
  mkdirSync(tempRoot, { recursive: true });
  // Leftover recognition samples and runtime cookie copies from a crash
  try {
    for (const entry of readdirSync(tempRoot)) {
      if (entry.startsWith('recognize-') || /^cookies-runtime-[0-9a-f-]+\.txt$/i.test(entry)) {
        rmSync(join(tempRoot, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // ignore
  }

  settings.unlockSecrets();
  const s = settings.get();
  applyMediaConfig(s);
  configureHttpProxy(s.proxy);
  mkdirSync(s.downloadDir, { recursive: true });

  registerIpc({
    getWindow: () => mainWindow,
    settings,
    manager,
    router,
    recognizer,
    clipboardWatcher,
    refreshBinaries: () => applyMediaConfig(settings.get()),
    appVersion: app.getVersion(),
    dataDir,
    updater,
    grabPill,
    aria2,
    isRpcRunning: () => rpcBridge.isRunning(),
    createTransferLink: (itemId) => {
      const ext = settings.get().extension;
      if (!ext.enabled || ext.allowLan !== true) {
        throw new Error(text('transfer.lanRequired'));
      }
      const lanIp = getPrimaryLanIp();
      if (!lanIp) {
        throw new Error(text('transfer.noLanIp'));
      }
      const tokenInfo = rpcBridge.createTransferToken(itemId);
      if (!tokenInfo) return null;
      const url = `http://${lanIp}:${ext.port}/transfer/${tokenInfo.token}`;
      const deepLink = `grabbit://transfer?url=${encodeURIComponent(url)}&name=${encodeURIComponent(tokenInfo.fileName)}${
        tokenInfo.sizeBytes != null ? `&size=${tokenInfo.sizeBytes}` : ''
      }`;
      return {
        url,
        deepLink,
        fileName: tokenInfo.fileName,
        sizeBytes: tokenInfo.sizeBytes,
        expiresAt: tokenInfo.expiresAt,
      };
    },
    toggleMiniMode,
    isMiniMode: () => isMini,
  });

  settings.onChange((next, previous) => {
    applyMediaConfig(next);
    if (next.proxy !== previous.proxy) configureHttpProxy(next.proxy);
    if (next.theme !== previous.theme) applyTheme();
    if (next.language !== previous.language || next.globalShortcut.accelerator !== previous.globalShortcut.accelerator) {
      trayActive = -1;
      buildTrayMenu();
    }
    if (next.downloadDir !== previous.downloadDir) mkdirSync(next.downloadDir, { recursive: true });
    if (
      next.extension.enabled !== previous.extension.enabled ||
      next.extension.port !== previous.extension.port ||
      next.extension.allowLan !== previous.extension.allowLan
    ) {
      rpcBridge.start();
    }
    if (
      next.startOnBoot !== previous.startOnBoot ||
      next.startMinimized !== previous.startMinimized
    ) {
      syncLoginItemSettings(next.startOnBoot, next.startMinimized);
    }
    if (
      next.globalShortcut.enabled !== previous.globalShortcut.enabled ||
      next.globalShortcut.accelerator !== previous.globalShortcut.accelerator
    ) {
      grabPill.updateShortcut();
    }
    if (aria2.applySettings(next.torrent, previous.torrent) && !manager.hasActiveTorrents()) aria2.onIdle();
    if (next.proxy !== previous.proxy) {
      aria2.requestRestart();
      if (!manager.hasActiveTorrents()) aria2.onIdle();
    }
    if (next.torrent.handleMagnetLinks !== previous.torrent.handleMagnetLinks) syncMagnetHandler(next.torrent.handleMagnetLinks);
    clipboardWatcher.setEnabled(next.clipboardMonitor);
    manager.applySettings(next);
  });

  applyTheme();
  nativeTheme.on('updated', applyTheme);
  createWindow();
  createTray();
  syncLoginItemSettings(s.startOnBoot, s.startMinimized);
  if (s.torrent.handleMagnetLinks) syncMagnetHandler(true);
  grabPill.init();
  manager.init();
  clipboardWatcher.setEnabled(s.clipboardMonitor);
  rpcBridge.start();

  if (s.updates.autoCheck) {
    setTimeout(() => {
      void updater.checkForUpdates(false);
    }, 6000);
  }

  const startupDurationMs = Math.round(performance.now() - startupStartTime);
  logger.info({ version: app.getVersion(), dataDir, startupDurationMs }, 'GRabbit started');
});
