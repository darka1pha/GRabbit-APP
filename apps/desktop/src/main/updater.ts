import { app, shell } from 'electron';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autoUpdater, type ProgressInfo, type UpdateInfo } from 'electron-updater';
import { compareSemver } from '@grabbit/utils';
import type { AppSettings, UpdateStatusInfo } from '../shared/types';
import { logger } from './logger';

const GITHUB_LATEST_RELEASE_URL = 'https://api.github.com/repos/darka1pha/GRabbit-APP/releases/latest';
const GITHUB_RELEASE_TAG_BASE = 'https://github.com/darka1pha/GRabbit-APP/releases/tag';

function buildReleaseUrl(version?: string): string | undefined {
  if (!version) return undefined;
  const clean = version.replace(/^v/i, '');
  return `${GITHUB_RELEASE_TAG_BASE}/v${clean}`;
}

export function normalizeReleaseNotes(
  notes: UpdateInfo['releaseNotes'] | string | null | undefined
): string | undefined {
  if (!notes) return undefined;
  let raw: string;
  if (typeof notes === 'string') {
    raw = notes;
  } else if (Array.isArray(notes)) {
    raw = notes
      .map((entry) => {
        const heading = entry.version ? `### v${String(entry.version).replace(/^v/i, '')}\n` : '';
        return `${heading}${entry.note ?? ''}`.trim();
      })
      .filter(Boolean)
      .join('\n\n');
  } else {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // electron-updater sometimes passes HTML rendered from GitHub Releases; convert to readable plain/markdown lines.
  if (/<[a-z][\s\S]*>/i.test(trimmed)) {
    return trimmed
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|ul|ol)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '- ')
      .replace(/<h[1-6][^>]*>/gi, '### ')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return trimmed;
}

export function selectPlatformAsset(
  assets: Array<{ name?: string; browser_download_url?: string }>,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): { name?: string; browser_download_url?: string } | undefined {
  const byName = (pred: (lower: string) => boolean) =>
    assets.find((a) => typeof a.name === 'string' && pred(a.name.toLowerCase()));

  if (platform === 'win32') {
    return (
      byName((n) => n.endsWith('.exe') && n.includes('setup') && !n.includes('portable')) ||
      byName((n) => n.endsWith('.exe') && !n.includes('portable')) ||
      byName((n) => n.endsWith('.exe'))
    );
  }
  if (platform === 'darwin') {
    const preferredArch = arch === 'arm64' ? 'arm64' : 'x64';
    return (
      byName((n) => n.endsWith('.dmg') && n.includes(preferredArch)) ||
      byName((n) => n.endsWith('.dmg'))
    );
  }
  return (
    byName((n) => n.endsWith('.appimage')) ||
    byName((n) => n.endsWith('.deb'))
  );
}

export interface AutoUpdaterDeps {
  getSettings: () => AppSettings;
  onStatusChange: (status: UpdateStatusInfo) => void;
  notify: (title: string, body: string, onClick?: () => void) => void;
}

export class AutoUpdaterService {
  private status: UpdateStatusInfo = {
    state: 'idle',
    version: typeof app?.getVersion === 'function' ? app.getVersion() : '1.4.0',
  };
  private autoInstallRequested = false;
  private downloadedInstallerPath: string | null = null;
  private fallbackDownloadUrl: string | null = null;
  private fallbackAssetName: string | null = null;
  private fallbackChecksumsUrl: string | null = null;

  constructor(private readonly deps: AutoUpdaterDeps) {
    this.init();
  }

  private getCurrentVersion(): string {
    return typeof app?.getVersion === 'function' ? app.getVersion() : '1.4.0';
  }

  private init(): void {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = {
      info: (msg: unknown) => logger.info({ msg }, 'electron-updater'),
      warn: (msg: unknown) => logger.warn({ msg }, 'electron-updater'),
      error: (msg: unknown) => logger.error({ msg }, 'electron-updater'),
      debug: (msg: unknown) => logger.debug({ msg }, 'electron-updater'),
    };

    autoUpdater.on('checking-for-update', () => {
      this.updateStatus({ state: 'checking', version: this.getCurrentVersion() });
    });

    autoUpdater.on('update-available', (info: UpdateInfo) => {
      logger.info({ version: info.version }, 'Update available');
      this.updateStatus({
        state: 'available',
        version: info.version,
        releaseDate: typeof info.releaseDate === 'string' ? info.releaseDate : undefined,
        releaseNotes: normalizeReleaseNotes(info.releaseNotes),
        releaseUrl: buildReleaseUrl(info.version),
      });

      if (this.autoInstallRequested || this.deps.getSettings().updates.autoDownload) {
        void this.downloadUpdate();
      }
    });

    autoUpdater.on('update-not-available', (info: UpdateInfo) => {
      logger.info({ version: info.version }, 'App is up to date');
      this.autoInstallRequested = false;
      this.updateStatus({
        state: 'not-available',
        version: info.version || this.getCurrentVersion(),
      });
    });

    autoUpdater.on('download-progress', (progress: ProgressInfo) => {
      this.updateStatus({
        state: 'downloading',
        progressPercent: Math.round(progress.percent),
      });
    });

    autoUpdater.on('update-downloaded', (info: UpdateInfo) => {
      logger.info({ version: info.version }, 'Update downloaded and ready to install');
      this.updateStatus({
        state: 'downloaded',
        version: info.version,
        releaseNotes: normalizeReleaseNotes(info.releaseNotes) ?? this.status.releaseNotes,
        releaseUrl: buildReleaseUrl(info.version) ?? this.status.releaseUrl,
      });

      if (this.autoInstallRequested) {
        this.autoInstallRequested = false;
        setTimeout(() => this.quitAndInstall(), 400);
        return;
      }

      this.deps.notify(
        'GRabbit update ready',
        `Version ${info.version} has been downloaded. Click to restart and apply update.`,
        () => this.quitAndInstall()
      );
    });

    autoUpdater.on('error', (err: Error) => {
      logger.warn({ err }, 'Update check failed');
      this.autoInstallRequested = false;
      this.updateStatus({
        state: 'error',
        error: err.message || 'Failed to check for updates',
      });
    });
  }

  private updateStatus(patch: Partial<UpdateStatusInfo>): void {
    this.status = { ...this.status, ...patch };
    this.deps.onStatusChange(this.status);
  }

  public getStatus(): UpdateStatusInfo {
    return this.status;
  }

  public async checkForUpdates(autoInstall = true): Promise<UpdateStatusInfo> {
    this.autoInstallRequested = autoInstall;
    this.updateStatus({ state: 'checking', error: undefined });

    if (!app.isPackaged) {
      return this.checkGitHubReleaseFallback(autoInstall);
    }

    try {
      await autoUpdater.checkForUpdates();
      return this.status;
    } catch (err) {
      logger.warn({ err }, 'electron-updater check failed; falling back to GitHub Releases API');
      return this.checkGitHubReleaseFallback(autoInstall);
    }
  }

  private async checkGitHubReleaseFallback(autoInstall: boolean): Promise<UpdateStatusInfo> {
    const currentVersion = this.getCurrentVersion();
    try {
      const res = await fetch(GITHUB_LATEST_RELEASE_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `GRabbit/${currentVersion}` },
      });
      if (!res.ok) {
        this.autoInstallRequested = false;
        this.updateStatus({
          state: 'not-available',
          version: currentVersion,
          releaseNotes: 'Up to date with latest release.',
        });
        return this.status;
      }

      const data = (await res.json()) as {
        tag_name?: string;
        html_url?: string;
        published_at?: string;
        body?: string;
        assets?: Array<{ name?: string; browser_download_url?: string }>;
      };

      const latestVersion = String(data.tag_name || currentVersion).replace(/^v/i, '');
      const isNewer = compareSemver(latestVersion, currentVersion) > 0;

      if (!isNewer) {
        this.autoInstallRequested = false;
        this.updateStatus({
          state: 'not-available',
          version: currentVersion,
          releaseDate: data.published_at,
          releaseNotes: normalizeReleaseNotes(data.body),
          releaseUrl: data.html_url || buildReleaseUrl(latestVersion),
        });
        return this.status;
      }

      const assets = Array.isArray(data.assets) ? data.assets : [];
      const installerAsset = selectPlatformAsset(assets);
      const checksumAsset = assets.find((a) => a.name === 'SHA256SUMS.txt');

      this.fallbackDownloadUrl = installerAsset?.browser_download_url || null;
      this.fallbackAssetName = installerAsset?.name || null;
      this.fallbackChecksumsUrl = checksumAsset?.browser_download_url || null;

      this.updateStatus({
        state: 'available',
        version: latestVersion,
        releaseDate: data.published_at,
        releaseNotes: normalizeReleaseNotes(data.body),
        releaseUrl: data.html_url || buildReleaseUrl(latestVersion),
      });

      if (autoInstall || this.deps.getSettings().updates.autoDownload) {
        await this.downloadUpdate();
      }

      return this.status;
    } catch (err) {
      this.autoInstallRequested = false;
      const message = err instanceof Error ? err.message : String(err);
      this.updateStatus({ state: 'error', error: message });
      return this.status;
    }
  }

  public async downloadUpdate(): Promise<void> {
    if (!app.isPackaged || this.fallbackDownloadUrl) {
      if (this.fallbackDownloadUrl) {
        await this.downloadFallbackInstaller(this.fallbackDownloadUrl, this.status.version || this.getCurrentVersion());
        return;
      }
      logger.info('AutoUpdater: simulated download in dev mode');
      this.updateStatus({ state: 'downloading', progressPercent: 100 });
      setTimeout(() => {
        this.updateStatus({ state: 'downloaded', version: this.status.version || this.getCurrentVersion() });
      }, 300);
      return;
    }

    this.updateStatus({ state: 'downloading', progressPercent: 0 });
    await autoUpdater.downloadUpdate();
  }

  private async downloadFallbackInstaller(url: string, version: string): Promise<void> {
    let targetPath: string | null = null;
    try {
      this.updateStatus({ state: 'downloading', progressPercent: 0 });
      const res = await fetch(url);
      if (!res.ok || !res.body) {
        throw new Error(`Failed to download installer (HTTP ${res.status})`);
      }

      const totalBytes = Number(res.headers.get('content-length') || 0);
      const safeFileName = this.fallbackAssetName || `GRabbit-Setup-${version}.exe`;
      targetPath = join(tmpdir(), safeFileName);
      const fileStream = createWriteStream(targetPath);
      let streamErr: Error | null = null;
      const streamFailed = new Promise<never>((_resolve, reject) => {
        fileStream.on('error', (err) => {
          streamErr = err;
          reject(err);
        });
      });
      streamFailed.catch(() => {});

      const hasher = createHash('sha256');
      const reader = res.body.getReader();
      let received = 0;

      try {
        while (true) {
          if (streamErr) throw streamErr;
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            const buf = Buffer.from(value);
            if (!fileStream.write(buf)) {
              await Promise.race([
                new Promise<void>((resolve) => fileStream.once('drain', resolve)),
                streamFailed,
              ]);
            }
            hasher.update(buf);
            received += value.byteLength;
            if (totalBytes > 0) {
              this.updateStatus({
                state: 'downloading',
                progressPercent: Math.min(99, Math.round((received / totalBytes) * 100)),
              });
            }
          }
        }
      } catch (writeErr) {
        fileStream.destroy();
        throw writeErr;
      }

      await Promise.race([
        new Promise<void>((resolve) => fileStream.end(resolve)),
        streamFailed,
      ]);

      if (!this.fallbackChecksumsUrl || !this.fallbackAssetName) {
        throw new Error(`Checksum manifest missing for ${safeFileName}`);
      }
      const expectedHash = await this.fetchExpectedSha256(this.fallbackChecksumsUrl, this.fallbackAssetName);
      if (!expectedHash) {
        throw new Error(`Could not verify SHA-256 checksum for ${safeFileName}`);
      }
      const actualHash = hasher.digest('hex').toLowerCase();
      if (actualHash !== expectedHash) {
        throw new Error(`Installer checksum verification failed (${safeFileName})`);
      }

      this.downloadedInstallerPath = targetPath;
      this.updateStatus({ state: 'downloaded', version, progressPercent: 100 });

      if (this.autoInstallRequested) {
        this.autoInstallRequested = false;
        this.quitAndInstall();
      }
    } catch (err) {
      if (targetPath) {
        await rm(targetPath, { force: true }).catch(() => {});
      }
      const message = err instanceof Error ? err.message : String(err);
      this.updateStatus({ state: 'error', error: message });
    }
  }

  public quitAndInstall(): void {
    if (this.downloadedInstallerPath) {
      const installer = this.downloadedInstallerPath;
      void shell.openPath(installer).then(() => {
        if (app.isPackaged) app.quit();
      });
      return;
    }
    if (!app.isPackaged) {
      logger.info('AutoUpdater: simulated quitAndInstall in dev mode');
      return;
    }
    autoUpdater.quitAndInstall(false, true);
  }

  private async fetchExpectedSha256(checksumsUrl: string, assetName: string): Promise<string | null> {
    try {
      const res = await fetch(checksumsUrl);
      if (!res.ok) return null;
      const text = await res.text();
      for (const line of text.split(/\r?\n/)) {
        const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
        if (match && match[2].trim() === assetName) {
          return match[1].toLowerCase();
        }
      }
    } catch {
      // Ignore if SHA256SUMS.txt cannot be fetched; fall through
    }
    return null;
  }
}


