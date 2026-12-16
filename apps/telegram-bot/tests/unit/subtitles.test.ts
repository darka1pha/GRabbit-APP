import { describe, expect, it, vi } from 'vitest';
import {
  extractSubtitleLanguages,
  isValidSubtitleLang,
  YouTubeAdapter,
} from '../../src/platforms/youtube/youtube-adapter.js';
import { createCallbackHandler } from '../../src/bot/handlers/callback-handler.js';
import { previewCache } from '../../src/bot/handlers/preview-cache.js';
import { createFormatSelectionKeyboard } from '../../src/bot/keyboards/index.js';
import { translate } from '../../src/i18n/index.js';
import type { BotContext } from '../../src/bot/context.js';
import type { YtDlpRunner } from '../../src/services/downloads/ytdlp-runner.js';
import type { JobRepository } from '../../src/database/repositories/job-repository.js';
import type { UserRepository } from '../../src/database/repositories/user-repository.js';

vi.mock('../../src/queue/queues.js', () => ({
  getMediaQueue: () => ({
    getJob: vi.fn().mockResolvedValue(null),
    getJobCounts: vi.fn().mockResolvedValue({}),
    add: vi.fn().mockResolvedValue(undefined),
  }),
  closeMediaQueue: vi.fn().mockResolvedValue(undefined),
}));

describe('Interactive Subtitle Language Selection', () => {
  it('extracts deduplicated subtitle languages from subtitles and automatic_captions while filtering unsafe/non-subtitle entries', () => {
    const langs = extractSubtitleLanguages({
      id: 'vid123',
      title: 'Test Video',
      subtitles: {
        en: [{ ext: 'vtt' }],
        fa: [{ ext: 'srt' }],
        live_chat: [{ ext: 'json' }],
        '--exec': [{ ext: 'vtt' }],
        '../bad': [{ ext: 'vtt' }],
      },
      automatic_captions: {
        en: [{ ext: 'vtt' }],
        'en-US': [{ ext: 'vtt' }],
        es: [{ ext: 'vtt' }],
        a: [{ ext: 'vtt' }], // too short (<2 chars)
      },
    });

    expect(langs).toEqual(['en', 'fa', 'en-US', 'es']);
    expect(isValidSubtitleLang('en')).toBe(true);
    expect(isValidSubtitleLang('zh-Hant')).toBe(true);
    expect(isValidSubtitleLang('-en')).toBe(false);
    expect(isValidSubtitleLang('a')).toBe(false);
  });

  it('attaches availableSubtitleLangs onto MediaItem during YouTubeAdapter.fetchMetadata', async () => {
    const mockRunner = {
      getMetadata: vi.fn().mockResolvedValue({
        id: 'subvid1',
        title: 'Subtitle Demo',
        channel: 'Demo Channel',
        duration: 120,
        subtitles: { fa: [], en: [] },
        automatic_captions: { de: [], en: [] },
        formats: [{ format_id: '22', ext: 'mp4', height: 720, vcodec: 'avc1', acodec: 'mp4a' }],
      }),
    } as unknown as YtDlpRunner;

    const adapter = new YouTubeAdapter(mockRunner);
    const meta = await adapter.fetchMetadata('https://www.youtube.com/watch?v=subvid1');
    expect(meta.items[0].availableSubtitleLangs).toEqual(['fa', 'en', 'de']);
  });

  it('passes language-specific --sub-langs for subtitles:<lang> and falls back to en.*,fa.* for plain subtitles', async () => {
    const downloadMedia = vi.fn().mockResolvedValue('/tmp/subvid1.fa.srt');
    const mockRunner = { downloadMedia } as unknown as YtDlpRunner;
    const adapter = new YouTubeAdapter(mockRunner);

    await adapter.download({
      url: 'https://www.youtube.com/watch?v=subvid1',
      platform: 'youtube',
      mediaId: 'subvid1',
      format: 'document',
      qualityId: 'subtitles:fa',
      outputPath: '/tmp',
    });

    const firstArgs: string[] = downloadMedia.mock.calls[0][0].extraArgs;
    expect(firstArgs[firstArgs.indexOf('--sub-langs') + 1]).toBe('fa');

    await adapter.download({
      url: 'https://www.youtube.com/watch?v=subvid1',
      platform: 'youtube',
      mediaId: 'subvid1',
      format: 'document',
      qualityId: 'subtitles',
      outputPath: '/tmp',
    });

    const secondArgs: string[] = downloadMedia.mock.calls[1][0].extraArgs;
    expect(secondArgs[secondArgs.indexOf('--sub-langs') + 1]).toBe('en.*,fa.*');
  });

  it('validates dl:<hash>:document:subtitles:<lang> in callback handler', async () => {
    const createJob = vi.fn().mockImplementation(async (input) => ({
      id: input.id,
      userId: input.userId,
      title: input.title,
      format: input.format,
      qualityId: input.qualityId,
    }));
    const jobRepo = {
      getActiveUserJobs: vi.fn().mockResolvedValue([]),
      createJob,
      getJob: vi.fn(),
    } as unknown as JobRepository;
    const userRepo = {} as unknown as UserRepository;

    const handler = createCallbackHandler(userRepo, jobRepo);

    const makeCtx = (data: string): BotContext =>
      ({
        from: { id: 42, first_name: 'Alice', language_code: 'en' },
        chat: { id: 42, type: 'private' },
        locale: 'en',
        t: (key: string, params?: Record<string, string | number>) => translate('en', key, params),
        callbackQuery: { data, message: { message_id: 99 } },
        answerCallbackQuery: vi.fn().mockResolvedValue(true),
        editMessageText: vi.fn().mockResolvedValue(true),
        reply: vi.fn().mockResolvedValue({ message_id: 100 }),
      }) as unknown as BotContext;

    const seedPreview = (key: string, availableSubtitleLangs?: string[]) => {
      previewCache.set(key, {
        url: 'https://www.youtube.com/watch?v=subvid1',
        platform: 'youtube',
        ownerId: 42,
        metadata: {
          platform: 'youtube',
          url: 'https://www.youtube.com/watch?v=subvid1',
          title: 'Subtitle Demo',
          isAuthorized: true,
          items: [
            {
              id: 'subvid1',
              title: 'Subtitle Demo',
              platform: 'youtube',
              url: 'https://www.youtube.com/watch?v=subvid1',
              isDownloadable: true,
              availableOptions: [
                { format: 'video', qualityId: '720p', label: '720p HD', extension: 'mp4' },
              ],
              availableSubtitleLangs,
            },
          ],
        },
      });
    };

    // Allowed when language is in availableSubtitleLangs
    seedPreview('subkey1', ['en', 'fa']);
    await handler(makeCtx('dl:subkey1:document:subtitles:fa'));
    expect(createJob).toHaveBeenCalledTimes(1);
    expect(createJob.mock.calls[0][0].qualityId).toBe('subtitles:fa');

    // Rejected when language is not in availableSubtitleLangs
    seedPreview('subkey2', ['en', 'fa']);
    await handler(makeCtx('dl:subkey2:document:subtitles:de'));
    expect(createJob).toHaveBeenCalledTimes(1);

    // Allowed via safe regex when availableSubtitleLangs is omitted
    seedPreview('subkey3', undefined);
    await handler(makeCtx('dl:subkey3:document:subtitles:en-US'));
    expect(createJob).toHaveBeenCalledTimes(2);
    expect(createJob.mock.calls[1][0].qualityId).toBe('subtitles:en-US');

    // Rejected when language fails safe regex (flag injection attempt)
    seedPreview('subkey4', undefined);
    await handler(makeCtx('dl:subkey4:document:subtitles:--exec'));
    expect(createJob).toHaveBeenCalledTimes(2);
  });

  it('renders language-specific subtitle buttons on format selection keyboard when subtitleLangs are provided', () => {
    const kb = createFormatSelectionKeyboard({
      locale: 'en',
      jobKey: 'k123',
      mediaOptions: [{ format: 'video', qualityId: '720p', label: '720p HD', extension: 'mp4' }],
      subtitleLangs: ['de', 'en', 'fa', 'es', 'fr'],
    });
    const callbacks = kb.inline_keyboard.flat().map((b) => ('callback_data' in b ? b.callback_data : ''));
    expect(callbacks).toContain('dl:k123:document:subtitles:en');
    expect(callbacks).toContain('dl:k123:document:subtitles:fa');
    expect(callbacks).toContain('dl:k123:document:subtitles:de');
    expect(callbacks).toContain('dl:k123:document:subtitles:es');
    expect(callbacks).not.toContain('dl:k123:document:subtitles:fr'); // capped at 4 buttons
  });
});
