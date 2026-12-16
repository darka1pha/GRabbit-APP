import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({
  app: {
    getLocale: () => 'en-US',
    getPath: (name: string) => (name === 'downloads' ? '/mock/downloads' : '/mock/userData'),
    getVersion: () => '1.4.0',
    isPackaged: false,
    quit: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
  },
  shell: {
    trashItem: vi.fn(async () => undefined),
    openPath: vi.fn(async () => ''),
  },
}));

import { DEFAULT_APP_SETTINGS } from '@grabbit/config';
import { defaultSettings, SettingsService } from '../src/main/settings';
import { DownloadManager } from '../src/main/downloads/manager';
import { setMediaConfig } from '../src/main/media/config';
import { cleanupCookieArgs, cookieArgs, ytdlpDownload } from '../src/main/media/platforms/youtube';
import { SoundCloudAdapter } from '../src/main/media/platforms/soundcloud';
import { SpotifyAdapter } from '../src/main/media/platforms/spotify';
import type { AppSettings } from '../src/shared/types';
import type { YtDlpRunner } from '../src/main/media/ytdlp-runner';
import type { FFmpegRunner } from '../src/main/media/ffmpeg-runner';

describe('Audited desktop fixes', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'grabbit-audit-'));
  });

  afterEach(() => {
    setMediaConfig({ cookiesFile: '', cookiesFromBrowser: '', proxy: '', tempDir: '' });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('disables browser extension by default and generates a token only when enabled', () => {
    const defaults = defaultSettings();
    expect(defaults.extension.enabled).toBe(false);
    expect(defaults.extension.token).toBe('');

    const svc = new SettingsService(tempDir);
    expect(svc.get().extension.enabled).toBe(false);
    expect(svc.get().extension.token).toBe('');

    const enabled = svc.update({ extension: { enabled: true } });
    expect(enabled.extension.enabled).toBe(true);
    expect(enabled.extension.token).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('creates unique per-invocation runtime cookie copies and cleans them up', () => {
    const original = join(tempDir, 'cookies.txt');
    writeFileSync(original, '# Netscape HTTP Cookie File\n', 'utf8');
    setMediaConfig({ cookiesFile: original, tempDir });

    const args1 = cookieArgs();
    const args2 = cookieArgs();
    expect(args1[0]).toBe('--cookies');
    expect(args2[0]).toBe('--cookies');
    expect(args1[1]).not.toBe(args2[1]);
    expect(existsSync(args1[1])).toBe(true);
    expect(existsSync(args2[1])).toBe(true);

    cleanupCookieArgs(args1);
    cleanupCookieArgs(args2);
    expect(existsSync(args1[1])).toBe(false);
    expect(existsSync(args2[1])).toBe(false);
    expect(existsSync(original)).toBe(true);
  });

  it('reports audio/flac mimeType for flac downloads', async () => {
    const fakeYtdlp = {
      downloadMedia: vi.fn(async () => join(tempDir, 'media.flac')),
    } as unknown as YtDlpRunner;

    const result = await ytdlpDownload(fakeYtdlp, {
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      platform: 'youtube',
      mediaId: 'dQw4w9WgXcQ',
      format: 'audio',
      qualityId: 'flac',
      title: 'Track',
      outputPath: tempDir,
    });

    expect(result.mimeType).toBe('audio/flac');
    expect(result.fileName).toBe('Track.flac');
  });

  it('migrates legacy downloads.json once and renames it so deleted items are not resurrected', async () => {
    const legacyItem = {
      id: 'legacy-1',
      kind: 'http',
      url: 'https://example.com/file.zip',
      fileName: 'file.zip',
      directory: tempDir,
      category: 'compressed',
      status: 'completed',
      totalBytes: 100,
      receivedBytes: 100,
      speed: 0,
      eta: null,
      resumable: true,
      connections: 4,
      activeConnections: 0,
      retries: 0,
      createdAt: Date.now(),
    };
    writeFileSync(join(tempDir, 'downloads.json'), JSON.stringify([legacyItem]), 'utf8');

    const settings: AppSettings = { ...DEFAULT_APP_SETTINGS, downloadDir: tempDir };
    const makeManager = () =>
      new DownloadManager({
        dataDir: tempDir,
        tempRoot: join(tempDir, 'temp'),
        router: {} as any,
        getSettings: () => settings,
        onItemsChanged: () => {},
        onItemsRemoved: () => {},
        onOrderChanged: () => {},
        onCompleted: () => {},
        onFailed: () => {},
        onQueueDrained: () => {},
        onAggregateProgress: () => {},
      });

    const mgr1 = makeManager();
    mgr1.init();
    expect(mgr1.list().map((i) => i.id)).toContain('legacy-1');
    expect(existsSync(join(tempDir, 'downloads.json'))).toBe(false);
    expect(existsSync(join(tempDir, 'downloads.json.migrated'))).toBe(true);

    await mgr1.remove(['legacy-1'], false);
    mgr1.shutdown();

    const mgr2 = makeManager();
    mgr2.init();
    expect(mgr2.list().map((i) => i.id)).not.toContain('legacy-1');
    mgr2.shutdown();
  });

  it('syncs Main Queue maxConcurrent with settings.maxConcurrent', () => {
    const settings: AppSettings = { ...DEFAULT_APP_SETTINGS, downloadDir: tempDir, maxConcurrent: 5 };
    const manager = new DownloadManager({
      dataDir: tempDir,
      tempRoot: join(tempDir, 'temp'),
      router: {} as any,
      getSettings: () => settings,
      onItemsChanged: () => {},
      onItemsRemoved: () => {},
      onOrderChanged: () => {},
      onCompleted: () => {},
      onFailed: () => {},
      onQueueDrained: () => {},
      onAggregateProgress: () => {},
    });
    manager.init();
    expect(manager.listQueues().find((q) => q.id === 'main')?.maxConcurrent).toBe(5);

    settings.maxConcurrent = 7;
    manager.applySettings(settings);
    expect(manager.listQueues().find((q) => q.id === 'main')?.maxConcurrent).toBe(7);
    manager.shutdown();
  });

  it('handles malformed JSON and invalid media entries safely in importList()', async () => {
    const settings: AppSettings = { ...DEFAULT_APP_SETTINGS, downloadDir: tempDir };
    const manager = new DownloadManager({
      dataDir: tempDir,
      tempRoot: join(tempDir, 'temp'),
      router: {} as any,
      getSettings: () => settings,
      onItemsChanged: () => {},
      onItemsRemoved: () => {},
      onOrderChanged: () => {},
      onCompleted: () => {},
      onFailed: () => {},
      onQueueDrained: () => {},
      onAggregateProgress: () => {},
    });
    manager.init();

    await expect(manager.importList('{not-valid-json')).rejects.toThrow(/Invalid JSON/i);

    const imported = await manager.importList(
      JSON.stringify({
        items: [
          { kind: 'media', url: 'https://youtube.com/watch?v=abc', media: { platform: 'invalid-plat' } },
          { kind: 'http', url: 'https://example.com/ok.bin' },
        ],
      })
    );
    expect(imported).toHaveLength(1);
    expect(imported[0].url).toBe('https://example.com/ok.bin');
    manager.shutdown();
  });

  it('passes cookieArgs to SoundCloud getPlaylistEntries', async () => {
    setMediaConfig({ cookiesFromBrowser: 'firefox' });
    const getPlaylistEntries = vi.fn(async () => ({
      title: 'My Set',
      uploader: 'Artist',
      entries: [],
    }));
    const adapter = new SoundCloudAdapter({ getPlaylistEntries } as unknown as YtDlpRunner);
    await adapter.fetchMetadata('https://soundcloud.com/artist/sets/my-set');
    expect(getPlaylistEntries).toHaveBeenCalledWith(
      'https://soundcloud.com/artist/sets/my-set',
      expect.any(Number),
      ['--cookies-from-browser', 'firefox']
    );
  });

  it('passes speedLimit, timeRange, and embedChapters in SpotifyAdapter.download', async () => {
    const downloadMedia = vi.fn(async (_opts: { extraArgs: string[] }) => join(tempDir, 'media.mp3'));
    const searchYouTubeMusicSongs = vi.fn(async () => []);
    const search = vi.fn(async () => [
      { id: 'vid1', title: 'Artist - Song', channel: 'Artist', duration: 200, url: 'https://www.youtube.com/watch?v=vid1' },
    ]);
    const writeAudioTags = vi.fn(async () => undefined);

    const adapter = new SpotifyAdapter(
      { downloadMedia, searchYouTubeMusicSongs, search } as unknown as YtDlpRunner,
      { writeAudioTags } as unknown as FFmpegRunner
    );

    vi.spyOn(adapter as any, 'resolve').mockResolvedValue({
      artists: ['Artist'],
      meta: {
        platform: 'spotify',
        url: 'https://open.spotify.com/track/123',
        title: 'Song',
        artistOrAuthor: 'Artist',
        durationSeconds: 200,
        isAuthorized: true,
        items: [
          {
            id: '123',
            title: 'Song',
            uploader: 'Artist',
            platform: 'spotify',
            url: 'https://open.spotify.com/track/123',
            isDownloadable: true,
            availableOptions: [],
          },
        ],
      },
    });
    vi.spyOn(adapter as any, 'fetchReleaseDetails').mockResolvedValue(null);

    await adapter.download({
      url: 'https://open.spotify.com/track/123',
      platform: 'spotify',
      mediaId: '123',
      format: 'audio',
      qualityId: 'mp3-320',
      title: 'Song',
      outputPath: tempDir,
      speedLimitBytesPerSec: 128000,
      timeRange: '00:10-00:45',
      embedChapters: true,
    });

    expect(downloadMedia).toHaveBeenCalledTimes(1);
    const callArgs = (downloadMedia.mock.calls[0][0] as { extraArgs: string[] }).extraArgs;
    expect(callArgs).toContain('--limit-rate');
    expect(callArgs).toContain('128000');
    expect(callArgs).toContain('--download-sections');
    expect(callArgs).toContain('*00:10-00:45');
    expect(callArgs).toContain('--embed-chapters');
  });
});
