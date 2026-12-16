import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConfig, resetConfigForTesting, resolveTempDir } from '../../src/config/env.js';
import { resolvePreferredOption } from '../../src/bot/handlers/url-handler.js';
import { createCallbackHandler } from '../../src/bot/handlers/callback-handler.js';
import { previewCache } from '../../src/bot/handlers/preview-cache.js';
import { redactYtDlpArgs, YtDlpRunner } from '../../src/services/downloads/ytdlp-runner.js';
import {
  withYouTubeYtDlpExtraArgs,
  YouTubeAdapter,
} from '../../src/platforms/youtube/youtube-adapter.js';
import { InstagramAdapter } from '../../src/platforms/instagram/instagram-adapter.js';
import { SoundCloudAdapter } from '../../src/platforms/soundcloud/soundcloud-adapter.js';
import { BotContext } from '../../src/bot/context.js';
import { translate } from '../../src/i18n/index.js';
import { UserRepository } from '../../src/database/repositories/user-repository.js';
import { JobRepository } from '../../src/database/repositories/job-repository.js';

vi.mock('../../src/queue/queues.js', () => ({
  getMediaQueue: () => ({
    getJob: vi.fn().mockResolvedValue(null),
    getJobCounts: vi.fn().mockResolvedValue({}),
    add: vi.fn().mockResolvedValue(undefined),
  }),
  closeMediaQueue: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  delete process.env.YTDLP_FORCE_IPV4;
  delete process.env.TELEGRAM_LOCAL_FILES;
  delete process.env.YOUTUBE_COOKIES_FILE;
  delete process.env.INSTAGRAM_SESSION_ID;
  resetConfigForTesting();
});

describe('Environment boolean parsing', () => {
  it('parses "false", "0", "no", and "" as false', () => {
    for (const falsy of ['false', 'FALSE', '0', 'no', '']) {
      process.env.YTDLP_FORCE_IPV4 = falsy;
      process.env.TELEGRAM_LOCAL_FILES = falsy;
      resetConfigForTesting();

      const cfg = getConfig();
      expect(cfg.YTDLP_FORCE_IPV4).toBe(false);
      expect(cfg.TELEGRAM_LOCAL_FILES).toBe(false);
    }
  });

  it('parses "true", "1", and "yes" as true', () => {
    for (const truthy of ['true', 'TRUE', '1', 'yes']) {
      process.env.YTDLP_FORCE_IPV4 = truthy;
      process.env.TELEGRAM_LOCAL_FILES = truthy;
      resetConfigForTesting();

      const cfg = getConfig();
      expect(cfg.YTDLP_FORCE_IPV4).toBe(true);
      expect(cfg.TELEGRAM_LOCAL_FILES).toBe(true);
    }
  });
});

describe('resolvePreferredOption', () => {
  it('falls back to audio option when user prefers video on an audio-only platform', () => {
    const audioOnly = [
      { format: 'audio' as const, qualityId: 'bestaudio', label: 'Audio (MP3)', extension: 'mp3' },
    ];
    expect(resolvePreferredOption('video_1080p', audioOnly)).toEqual({
      format: 'audio',
      qualityId: 'bestaudio',
    });
    expect(resolvePreferredOption('video_720p', audioOnly)).toEqual({
      format: 'audio',
      qualityId: 'bestaudio',
    });
  });
});

describe('Callback dl: format and qualityId validation', () => {
  function createMockCtx(): BotContext {
    return {
      from: { id: 1001, first_name: 'Tester', language_code: 'en' },
      chat: { id: 2002, type: 'private' },
      locale: 'en',
      t: (key: string, params?: Record<string, string | number>) => translate('en', key, params),
      reply: vi.fn().mockResolvedValue({ message_id: 10 }),
      editMessageText: vi.fn().mockResolvedValue({ message_id: 10 }),
      answerCallbackQuery: vi.fn().mockResolvedValue(true),
      api: {
        editMessageText: vi.fn().mockResolvedValue({ message_id: 10 }),
      },
    } as unknown as BotContext;
  }

  it('rejects invalid format or unlisted qualityId in dl: callback data', async () => {
    previewCache.set('valkey01', {
      url: 'https://youtu.be/dQw4w9WgXcQ',
      platform: 'youtube',
      ownerId: 1001,
      metadata: {
        platform: 'youtube',
        url: 'https://youtu.be/dQw4w9WgXcQ',
        title: 'Test',
        isAuthorized: true,
        items: [
          {
            id: 'dQw4w9WgXcQ',
            title: 'Test',
            platform: 'youtube',
            url: 'https://youtu.be/dQw4w9WgXcQ',
            isDownloadable: true,
            availableOptions: [
              { format: 'audio', qualityId: 'bestaudio', label: 'Audio', extension: 'mp3' },
              { format: 'video', qualityId: '720p', label: '720p', extension: 'mp4' },
            ],
          },
        ],
      },
    });

    const jobRepo = {
      getActiveUserJobs: vi.fn().mockResolvedValue([]),
      createJob: vi.fn(),
    } as unknown as JobRepository;
    const handler = createCallbackHandler({} as UserRepository, jobRepo);

    // Invalid format
    const ctx1 = createMockCtx();
    ctx1.callbackQuery = { data: 'dl:valkey01:bogus:720p', message: { message_id: 1 } } as any;
    await handler(ctx1);
    expect(jobRepo.createJob).not.toHaveBeenCalled();

    // Unlisted qualityId
    const ctx2 = createMockCtx();
    ctx2.callbackQuery = { data: 'dl:valkey01:video:9999p', message: { message_id: 1 } } as any;
    await handler(ctx2);
    expect(jobRepo.createJob).not.toHaveBeenCalled();

    previewCache.delete('valkey01');
  });
});

describe('Security & Adapter fixes', () => {
  it('redacts sensitive headers, passwords, and proxy credentials in yt-dlp args', () => {
    const redacted = redactYtDlpArgs([
      '--add-header',
      'Cookie: sessionid=supersecret',
      '--add-header',
      'Authorization: Bearer tok_123',
      '--add-header',
      'Accept-Language: en-US',
      '--proxy',
      'http://alice:hunter2@proxy.local:8080',
      '--password',
      'mysecret',
    ]);

    expect(redacted).toEqual([
      '--add-header',
      'Cookie: [REDACTED]',
      '--add-header',
      'Authorization: [REDACTED]',
      '--add-header',
      'Accept-Language: en-US',
      '--proxy',
      'http://alice:[REDACTED]@proxy.local:8080',
      '--password',
      '[REDACTED]',
    ]);
  });

  it('creates unique per-invocation YouTube cookie copies and cleans them up', async () => {
    const tempDir = resolveTempDir();
    mkdirSync(tempDir, { recursive: true });
    const masterPath = join(tempDir, 'test_master_cookies.txt');
    writeFileSync(masterPath, '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tabc\n');
    process.env.YOUTUBE_COOKIES_FILE = masterPath;
    resetConfigForTesting();

    let capturedPath1 = '';
    let capturedPath2 = '';

    await Promise.all([
      withYouTubeYtDlpExtraArgs(async (args) => {
        capturedPath1 = args[args.indexOf('--cookies') + 1];
        expect(existsSync(capturedPath1)).toBe(true);
      }),
      withYouTubeYtDlpExtraArgs(async (args) => {
        capturedPath2 = args[args.indexOf('--cookies') + 1];
        expect(existsSync(capturedPath2)).toBe(true);
      }),
    ]);

    expect(capturedPath1).not.toBe(capturedPath2);
    expect(capturedPath1).not.toBe(masterPath);
    expect(existsSync(capturedPath1)).toBe(false);
    expect(existsSync(capturedPath2)).toBe(false);
    rmSync(masterPath, { force: true });
  });

  it('downloads YouTube subtitles without ",all" in --sub-langs', async () => {
    const downloadMedia = vi.fn().mockResolvedValue('/tmp/job/video.en.srt');
    const adapter = new YouTubeAdapter({ downloadMedia } as unknown as YtDlpRunner);

    await adapter.download({
      url: 'https://www.youtube.com/watch?v=abc123',
      platform: 'youtube',
      mediaId: 'abc123',
      format: 'document',
      qualityId: 'subtitles',
      outputPath: '/tmp/job',
    });

    const calledArgs = downloadMedia.mock.calls[0][0].extraArgs as string[];
    const subLangsIdx = calledArgs.indexOf('--sub-langs');
    expect(subLangsIdx).toBeGreaterThan(-1);
    expect(calledArgs[subLangsIdx + 1]).toBe('en.*,fa.*');
    expect(calledArgs[subLangsIdx + 1]).not.toContain('all');
  });

  it('uses a temporary Netscape cookies file for INSTAGRAM_SESSION_ID and supports timeRange', async () => {
    const isolatedTemp = mkdtempSync(join(tmpdir(), 'grabbit-ig-cookies-'));
    const prevTempDir = process.env.TEMP_DIR;
    process.env.TEMP_DIR = isolatedTemp;
    process.env.INSTAGRAM_SESSION_ID = 'secret_ig_session_42';
    resetConfigForTesting();

    let cookieFileDuringCall = '';
    const downloadMedia = vi.fn().mockImplementation(async (opts: { extraArgs: string[] }) => {
      expect(opts.extraArgs).not.toContain('--add-header');
      const idx = opts.extraArgs.indexOf('--cookies');
      expect(idx).toBeGreaterThan(-1);
      cookieFileDuringCall = opts.extraArgs[idx + 1];
      expect(existsSync(cookieFileDuringCall)).toBe(true);
      expect(opts.extraArgs).toContain('--download-sections');
      expect(opts.extraArgs).toContain('*00:10-00:30');
      return '/tmp/job/instagram-123.mp4';
    });

    try {
      const adapter = new InstagramAdapter({ downloadMedia } as unknown as YtDlpRunner);
      await adapter.download({
        url: 'https://www.instagram.com/reel/abc123/',
        platform: 'instagram',
        mediaId: 'abc123',
        format: 'video',
        qualityId: '720p',
        outputPath: '/tmp/job',
        timeRange: '00:10-00:30',
      });

      expect(cookieFileDuringCall).toBeTruthy();
      expect(existsSync(cookieFileDuringCall)).toBe(false);
    } finally {
      if (prevTempDir === undefined) delete process.env.TEMP_DIR;
      else process.env.TEMP_DIR = prevTempDir;
      resetConfigForTesting();
      rmSync(isolatedTemp, { recursive: true, force: true });
    }
  });

  it('passes --download-sections for timeRange in SoundCloudAdapter', async () => {
    const downloadMedia = vi.fn().mockResolvedValue('/tmp/job/track.mp3');
    const adapter = new SoundCloudAdapter({ downloadMedia } as unknown as YtDlpRunner);

    await adapter.download({
      url: 'https://soundcloud.com/artist/track',
      platform: 'soundcloud',
      mediaId: 'track',
      format: 'audio',
      qualityId: 'bestaudio',
      outputPath: '/tmp/job',
      timeRange: '01:00-01:45',
    });

    const calledArgs = downloadMedia.mock.calls[0][0].extraArgs as string[];
    expect(calledArgs).toContain('--download-sections');
    expect(calledArgs).toContain('*01:00-01:45');
  });
});
