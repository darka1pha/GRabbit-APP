import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * The mobile app runs yt-dlp and FFmpeg on the phone (modules/grabbit-ytdlp), so it works without
 * the desktop app. These tests drive that path with a fake native module that behaves like yt-dlp.
 */

const { native, files } = vi.hoisted(() => {
  const files = new Map<string, string>();
  type Listener = (e: { processId: string; line: string }) => void;
  const listeners = new Set<Listener>();
  const native = {
    listeners,
    initialize: vi.fn(async () => '2026.11.20'),
    update: vi.fn(async () => 'ALREADY_UP_TO_DATE' as const),
    execute: vi.fn(async (_id: string, _url: string, _args: string[]) => ({ exitCode: 0, out: '', err: '' })),
    cancel: vi.fn(() => true),
    ffmpeg: vi.fn(async (_args: string[]) => ({ exitCode: 0, err: '' })),
    addListener(_event: 'onOutput', fn: Listener) {
      listeners.add(fn);
      return { remove: () => listeners.delete(fn) };
    },
    emit(processId: string, line: string) {
      for (const fn of listeners) fn({ processId, line });
    },
  };
  return { native, files };
});

vi.mock('../modules/grabbit-ytdlp', () => ({ getGrabbitYtDlp: () => native }));

vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn().mockReturnValue({ remove: vi.fn() }) },
  Platform: { OS: 'android' },
  NativeModules: {},
}));
vi.mock('expo-constants', () => ({ default: { expoConfig: { version: '1.3.0' } } }));
vi.mock('expo-linking', () => ({ openURL: vi.fn(), canOpenURL: vi.fn().mockResolvedValue(true) }));
vi.mock('expo-notifications', () => ({
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: vi.fn().mockResolvedValue({ status: 'granted' }),
  requestPermissionsAsync: vi.fn().mockResolvedValue({ status: 'granted' }),
  setNotificationChannelAsync: vi.fn().mockResolvedValue(undefined),
  scheduleNotificationAsync: vi.fn().mockResolvedValue('id'),
  addNotificationResponseReceivedListener: vi.fn().mockReturnValue({ remove: vi.fn() }),
  AndroidImportance: { HIGH: 4 },
}));
vi.mock('expo-media-library', () => ({
  requestPermissionsAsync: vi.fn().mockResolvedValue({ granted: true }),
  saveToLibraryAsync: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('expo-intent-launcher', () => ({ startActivityAsync: vi.fn() }));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///data/user/0/app/files/',
  cacheDirectory: 'file:///data/user/0/app/cache/',
  EncodingType: { UTF8: 'utf8', Base64: 'base64' },
  getInfoAsync: vi.fn(async (uri: string) => ({ exists: files.has(uri), size: files.get(uri)?.length ?? 0 })),
  makeDirectoryAsync: vi.fn(async () => undefined),
  writeAsStringAsync: vi.fn(async (uri: string, data: string) => void files.set(uri, data)),
  readAsStringAsync: vi.fn(async (uri: string) => {
    if (!files.has(uri)) throw new Error(`ENOENT ${uri}`);
    return files.get(uri)!;
  }),
  readDirectoryAsync: vi.fn(async () => []),
  deleteAsync: vi.fn(async () => undefined),
  moveAsync: vi.fn(async ({ from, to }: { from: string; to: string }) => {
    files.set(to, files.get(from) ?? '');
    files.delete(from);
  }),
  createDownloadResumable: vi.fn(() => {
    throw new Error('HTTP path must not be used for media when yt-dlp is available');
  }),
}));

import { onDeviceYtDlp, isCollectionUrl, YtDlpError } from '../services/ytdlp';
import { mobileBridge } from '../services/bridge';
import { mobileDownloadManager } from '../services/download-manager';
import { mobileRecognizer } from '../services/recognizer';

const VIDEO_JSON = JSON.stringify({
  id: 'abc123',
  title: 'Test Video',
  uploader: 'Some Channel',
  duration: 100,
  thumbnail: 'https://i.ytimg.com/vi/abc123/hq.jpg',
  webpage_url: 'https://www.youtube.com/watch?v=abc123',
  formats: [
    { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', filesize: 1_600_000 },
    { format_id: '137', height: 1080, vcodec: 'avc1', acodec: 'none', filesize: 40_000_000 },
    { format_id: '22', height: 720, vcodec: 'avc1', acodec: 'mp4a', filesize: 20_000_000 },
    { format_id: '313', height: 2160, vcodec: 'vp9', acodec: 'none', filesize: 150_000_000 },
  ],
});

/** Makes the fake yt-dlp behave like a real download: progress lines, then the final path. */
function fakeDownload(finalName = 'media.mp4') {
  native.execute.mockImplementation(async (processId: string, _url: string, args: string[]) => {
    const pathFile = args[args.indexOf('--print-to-file') + 2];
    const dir = pathFile.slice(0, pathFile.lastIndexOf('/') + 1);
    native.emit(processId, '[youtube] abc123: Downloading webpage');
    native.emit(processId, 'GRABBIT_PROGRESS| 50.0%|5000|10000|NA|2500|2');
    native.emit(processId, '[Merger] Merging formats into "media.mp4"');
    native.emit(processId, 'GRABBIT_PROGRESS|100.0%|10000|10000|NA|2500|0');
    files.set(`file://${dir}${finalName}`, 'x'.repeat(10000));
    files.set(`file://${pathFile}`, `${dir}${finalName}\n`);
    return { exitCode: 0, out: '', err: '' };
  });
}

beforeEach(() => {
  native.execute.mockReset();
  native.cancel.mockClear();
  native.ffmpeg.mockReset();
  native.ffmpeg.mockResolvedValue({ exitCode: 0, err: '' });
  native.listeners.clear();
});

/** Restarts the service as if on a fresh launch, with FFmpeg working or not. */
async function relaunch(ffmpegStarts: boolean) {
  (onDeviceYtDlp as unknown as { initPromise: Promise<string> | null }).initPromise = null;
  native.ffmpeg.mockResolvedValueOnce(
    ffmpegStarts
      ? { exitCode: 0, err: '' }
      : { exitCode: 1, err: 'CANNOT LINK EXECUTABLE: program alignment (4096) cannot be smaller than system page size (16384)' }
  );
  await onDeviceYtDlp.ready();
}

describe('On-device yt-dlp (no desktop needed)', () => {
  it('is available when the native module is present', () => {
    expect(onDeviceYtDlp.isAvailable()).toBe(true);
  });

  it('builds the real quality list from yt-dlp formats', async () => {
    native.execute.mockResolvedValue({ exitCode: 0, out: VIDEO_JSON, err: '' });
    const meta = await onDeviceYtDlp.resolveMetadata('https://www.youtube.com/watch?v=abc123', 'youtube');

    const [, url, args] = native.execute.mock.calls[0];
    expect(url).toBe('https://www.youtube.com/watch?v=abc123');
    expect(args).toEqual(expect.arrayContaining(['--dump-json', '--no-playlist']));

    expect(meta.title).toBe('Test Video');
    expect(meta.items[0].uploader).toBe('Some Channel');
    const video = meta.items[0].availableOptions.filter((o) => o.format === 'video').map((o) => o.qualityId);
    expect(video).toEqual(['2160p', '1080p', '720p']);
    expect(meta.items[0].availableOptions.some((o) => o.qualityId === 'mp3-320')).toBe(true);
  });

  it('lists playlists flat instead of resolving every item', async () => {
    expect(isCollectionUrl('https://www.youtube.com/playlist?list=PL123')).toBe(true);
    expect(isCollectionUrl('https://www.youtube.com/watch?v=abc&list=PL123')).toBe(false);
    native.execute.mockResolvedValue({
      exitCode: 0,
      out: [
        JSON.stringify({ id: 'a1', title: 'One', url: 'https://www.youtube.com/watch?v=a1', playlist_title: 'Mix' }),
        JSON.stringify({ id: 'b2', title: 'Two', url: 'https://www.youtube.com/watch?v=b2', playlist_title: 'Mix' }),
      ].join('\n'),
      err: '',
    });
    const meta = await onDeviceYtDlp.resolveMetadata('https://www.youtube.com/playlist?list=PL123', 'youtube');
    expect(native.execute.mock.calls[0][2]).toContain('--flat-playlist');
    expect(meta.isCollection).toBe(true);
    expect(meta.title).toBe('Mix');
    expect(meta.items.map((i) => i.title)).toEqual(['One', 'Two']);
  });

  it('turns yt-dlp errors into readable messages', async () => {
    native.execute.mockResolvedValue({ exitCode: 1, out: '', err: 'ERROR: [youtube] abc: Private video. Sign in if you have access' });
    await expect(onDeviceYtDlp.resolveMetadata('https://youtu.be/abc', 'youtube')).rejects.toThrow(/signed-in account/);
  });

  it('is what the bridge uses first, without any network fallback', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    native.execute.mockResolvedValue({ exitCode: 0, out: VIDEO_JSON, err: '' });
    const meta = await mobileBridge.resolveMetadata('https://www.youtube.com/watch?v=abc123');
    expect(meta.items[0].availableOptions.some((o) => o.qualityId === '2160p')).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('downloads with the desktop format selector and reports progress', async () => {
    fakeDownload();
    const progress: number[] = [];
    const stages: string[] = [];
    const path = await onDeviceYtDlp.download({
      url: 'https://www.youtube.com/watch?v=abc123',
      platform: 'youtube',
      format: 'video',
      qualityId: '1080p',
      workDir: '/data/user/0/app/files/grabbit/ytdlp-work/t1/',
      processId: 't1',
      onProgress: (p) => progress.push(p.percent),
      onStage: (s) => stages.push(s),
    });
    const args = native.execute.mock.calls[0][2];
    expect(args[args.indexOf('-f') + 1]).toBe('bestvideo[height<=1080]+bestaudio/best[height<=1080]/best');
    expect(args).toEqual(expect.arrayContaining(['--merge-output-format', 'mp4', '--continue']));
    expect(progress).toEqual([50, 100]);
    expect(stages).toEqual(['Merger']);
    expect(path).toBe('/data/user/0/app/files/grabbit/ytdlp-work/t1/media.mp4');
  });

  it('downloads Spotify tracks through a YouTube search, since Spotify audio is DRM protected', async () => {
    fakeDownload('media.mp3');
    await onDeviceYtDlp.download({
      url: 'https://open.spotify.com/track/xyz',
      platform: 'spotify',
      format: 'audio',
      qualityId: 'mp3-320',
      title: 'Song',
      author: 'Artist',
      workDir: '/data/user/0/app/files/w/',
      processId: 't2',
    });
    expect(native.execute.mock.calls[0][1]).toBe('ytsearch1:Artist - Song');
    expect(native.execute.mock.calls[0][2]).toEqual(expect.arrayContaining(['--audio-format', 'mp3', '--audio-quality', '320K']));
  });

  it('stops the process when the download is aborted', async () => {
    native.execute.mockImplementation(
      () => new Promise((_resolve, reject) => setTimeout(() => reject(Object.assign(new Error('Canceled'), { code: 'ERR_CANCELED' })), 20))
    );
    const abort = new AbortController();
    const run = onDeviceYtDlp.download({
      url: 'https://x.com/a/status/1',
      platform: 'twitter',
      format: 'video',
      qualityId: 'best',
      workDir: '/data/user/0/app/files/w2/',
      processId: 't3',
      signal: abort.signal,
    });
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await expect(run).rejects.toBeInstanceOf(YtDlpError);
    expect(native.cancel).toHaveBeenCalledWith('t3');
  });
});

describe('Phones where the bundled FFmpeg does not start (16 KB pages)', () => {
  it('probes FFmpeg once at startup', async () => {
    await relaunch(true);
    expect(native.ffmpeg).toHaveBeenCalledWith(['-hide_banner', '-version']);
    expect(onDeviceYtDlp.hasFfmpeg()).toBe(true);
  });

  it('offers only qualities that need no merging or conversion', async () => {
    await relaunch(false);
    expect(onDeviceYtDlp.hasFfmpeg()).toBe(false);
    native.execute.mockResolvedValue({ exitCode: 0, out: VIDEO_JSON, err: '' });
    const meta = await onDeviceYtDlp.resolveMetadata('https://www.youtube.com/watch?v=abc123', 'youtube');
    const ids = meta.items[0].availableOptions.map((o) => o.qualityId);
    // 720p (format 22) is the only video with sound; m4a is the only audio that needs no conversion
    expect(ids).toEqual(['m4a', '720p']);
    await relaunch(true);
  });

  it('downloads a single file without merging, conversion or fixups', async () => {
    await relaunch(false);
    fakeDownload();
    await onDeviceYtDlp.download({
      url: 'https://www.youtube.com/watch?v=abc123',
      platform: 'youtube',
      format: 'video',
      qualityId: '720p',
      workDir: '/data/user/0/app/files/w3/',
      processId: 't4',
    });
    const args = native.execute.mock.calls[0][2];
    expect(args[args.indexOf('-f') + 1]).toBe(
      'best[height<=720][vcodec!=none][acodec!=none][ext=mp4]/best[height<=720][vcodec!=none][acodec!=none]/best[height<=720]/best'
    );
    expect(args).toEqual(expect.arrayContaining(['--fixup', 'never']));
    expect(args).not.toContain('--merge-output-format');
    expect(args).not.toContain('--embed-thumbnail');
    await relaunch(true);
  });

  it('skips on-device recognition instead of failing', async () => {
    await relaunch(false);
    native.ffmpeg.mockClear();
    await expect(onDeviceYtDlp.extractPcm({ url: 'https://www.tiktok.com/@a/video/1' })).rejects.toThrow(/FFmpeg does not work/);
    expect(native.execute).not.toHaveBeenCalled();
    await relaunch(true);
  });
});

describe('Download manager with on-device yt-dlp', () => {
  it('downloads, merges and completes a media task on the phone', async () => {
    fakeDownload();
    const id = await mobileDownloadManager.startDownload(
      {
        id: 'abc123',
        title: 'Test Video',
        platform: 'youtube',
        url: 'https://www.youtube.com/watch?v=abc123',
        isDownloadable: true,
        availableOptions: [],
      },
      { format: 'video', qualityId: '720p', label: '720p HD', extension: 'mp4' }
    );

    await vi.waitFor(() => expect(mobileDownloadManager.getTask(id)?.status).toBe('completed'), { timeout: 3000 });
    const task = mobileDownloadManager.getTask(id)!;
    expect(task.engine).toBe('ytdlp');
    expect(task.localUri).toMatch(new RegExp(`grabbit/video/${id}_Test Video\\.mp4$`));
    expect(task.receivedBytes).toBe(10000);
    expect(native.execute.mock.calls[0][2]).toContain('bestvideo[height<=720]+bestaudio/best[height<=720]/best');
  });

  it('resolves Spotify tracks without directStreamUrl so downloads route through on-device yt-dlp + FFmpeg', async () => {
    const embedHtml = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          state: {
            data: {
              entity: {
                name: 'Get Lucky',
                artists: [{ name: 'Daft Punk' }],
                duration: 248000,
                coverArt: { sources: [{ url: 'https://i.scdn.co/image/cover', width: 640 }] },
              },
            },
          },
        },
      },
    })}</script>`;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(embedHtml, { status: 200, headers: { 'Content-Type': 'text/html' } })
    );
    try {
      const meta = await mobileBridge.resolveMetadata('https://open.spotify.com/track/69kOkLUCkxIZYexIgSG8rq');
      expect(meta.platform).toBe('spotify');
      expect(meta.title).toBe('Get Lucky');
      expect(meta.artistOrAuthor).toBe('Daft Punk');
      expect(meta.durationSeconds).toBe(248);
      expect(meta.items[0].availableOptions.every((o) => !o.directStreamUrl)).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('uses on-device yt-dlp -g for stream preview first', async () => {
    native.execute.mockResolvedValue({
      exitCode: 0,
      out: 'https://rr1---sn.googlevideo.com/videoplayback?id=preview\n',
      err: '',
    });
    const res = await mobileBridge.resolveDirectStreamUrl(
      'https://www.youtube.com/watch?v=abc123',
      'youtube',
      { format: 'video', qualityId: '720p', label: '720p', extension: 'mp4' }
    );
    expect(res.streamUrl).toBe('https://rr1---sn.googlevideo.com/videoplayback?id=preview');
    expect(native.execute.mock.calls[0][2]).toContain('-g');
  });

  it('resolves plain-text search queries from RecognizeView via ytsearch1:', async () => {
    native.execute.mockResolvedValue({ exitCode: 0, out: VIDEO_JSON, err: '' });
    const meta = await mobileBridge.resolveMetadata('Daft Punk - Get Lucky');
    expect(native.execute.mock.calls[0][1]).toBe('ytsearch1:Daft Punk - Get Lucky');
    expect(meta.items[0].url).toBe('https://www.youtube.com/watch?v=abc123');
  });

  it('applies globalSpeedLimitKBps to on-device yt-dlp downloads', async () => {
    const { mobileSettingsManager } = await import('../services/settings-manager');
    await mobileSettingsManager.updateSettings({ globalSpeedLimitKBps: 500 });
    fakeDownload();
    try {
      const id = await mobileDownloadManager.startDownload(
        {
          id: 'speed-1',
          title: 'Limited Video',
          platform: 'youtube',
          url: 'https://www.youtube.com/watch?v=abc123',
          isDownloadable: true,
          availableOptions: [],
        },
        { format: 'video', qualityId: '720p', label: '720p', extension: 'mp4' }
      );
      await vi.waitFor(() => expect(mobileDownloadManager.getTask(id)?.status).toBe('completed'), { timeout: 3000 });
      const args = native.execute.mock.calls[0][2];
      expect(args).toEqual(expect.arrayContaining(['--limit-rate', String(500 * 1024)]));
    } finally {
      await mobileSettingsManager.updateSettings({ globalSpeedLimitKBps: 0 });
    }
  });

  it('prevents an old cancelled yt-dlp run from clobbering an immediately resumed run', async () => {
    let rejectFirst!: (err: Error) => void;
    let callCount = 0;
    const processIds: string[] = [];
    native.execute.mockImplementation(async (processId: string, _url: string, args: string[]) => {
      callCount++;
      processIds.push(processId);
      if (callCount === 1) {
        return new Promise((_resolve, reject) => {
          rejectFirst = reject;
        });
      }
      const pathFile = args[args.indexOf('--print-to-file') + 2];
      const dir = pathFile.slice(0, pathFile.lastIndexOf('/') + 1);
      files.set(`file://${dir}media.mp4`, 'x'.repeat(5000));
      files.set(`file://${pathFile}`, `${dir}media.mp4\n`);
      return { exitCode: 0, out: '', err: '' };
    });

    const id = await mobileDownloadManager.startDownload(
      {
        id: 'race-1',
        title: 'Race Test',
        platform: 'youtube',
        url: 'https://www.youtube.com/watch?v=abc123',
        isDownloadable: true,
        availableOptions: [],
      },
      { format: 'video', qualityId: '720p', label: '720p', extension: 'mp4' }
    );

    await vi.waitFor(() => expect(callCount).toBe(1));
    await mobileDownloadManager.pauseDownload(id);
    await mobileDownloadManager.resumeDownload(id);
    // Reject the first run AFTER the second run has already started
    rejectFirst(Object.assign(new Error('Canceled'), { code: 'ERR_CANCELED' }));

    await vi.waitFor(() => expect(mobileDownloadManager.getTask(id)?.status).toBe('completed'), { timeout: 3000 });
    expect(processIds.length).toBe(2);
    expect(processIds[0]).not.toBe(processIds[1]);
  });
});

describe('Song recognition on the phone', () => {
  it('fingerprints the audio locally and asks Shazam, not the desktop', async () => {
    // yt-dlp fetches a clip, FFmpeg decodes it to 16 kHz PCM
    native.execute.mockImplementation(async (_id: string, _url: string, args: string[]) => {
      const out = args[args.indexOf('-o') + 1].replace('%(ext)s', 'm4a');
      files.set(`file://${out}`, 'audio');
      return { exitCode: 0, out: '', err: '' };
    });
    const { readDirectoryAsync } = await import('expo-file-system/legacy');
    vi.mocked(readDirectoryAsync).mockResolvedValueOnce(['clip.m4a']);
    native.ffmpeg.mockImplementation(async (args: string[]) => {
      const pcm = new Int16Array(16000 * 20);
      for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / 16000) * (1 + Math.sin(i / 900)));
      const bytes = new Uint8Array(pcm.buffer);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      files.set(`file://${args[args.length - 1]}`, btoa(bin));
      return { exitCode: 0, err: '' };
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ matches: [{ id: '1' }], track: { title: 'Found Song', subtitle: 'The Artist' } }), { status: 200 })
    );

    const track = await mobileRecognizer.recognizeFromUrl('https://www.tiktok.com/@a/video/1');
    expect(track?.title).toBe('Found Song');

    const ffmpegArgs = native.ffmpeg.mock.calls[0][0];
    expect(ffmpegArgs).toEqual(expect.arrayContaining(['-ac', '1', '-ar', '16000', '-f', 's16le']));
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/^https:\/\/amp\.shazam\.com\/discovery\/v5\//);
    const body = JSON.parse(String(init.body));
    expect(body.signature.uri).toMatch(/^data:audio\/vnd\.shazam\.sig;base64,/);
    expect(body.signature.samplems).toBe(12000);
    fetchSpy.mockRestore();
  });
});
