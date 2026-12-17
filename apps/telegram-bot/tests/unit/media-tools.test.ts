import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import { join } from 'node:path';
import {
  createIncomingMediaMenuHandler,
  handleMediaConversionCallback,
} from '../../src/bot/handlers/media-tools-handler.js';
import { previewCache } from '../../src/bot/handlers/preview-cache.js';
import * as downloader from '../../src/bot/handlers/telegram-file-downloader.js';
import { FFmpegRunner } from '../../src/services/media/ffmpeg-runner.js';
import { BotContext } from '../../src/bot/context.js';
import { translate } from '../../src/i18n/index.js';

function createMockCtx(locale: 'en' | 'fa' = 'en'): BotContext {
  return {
    from: { id: 42, first_name: 'Alice', language_code: locale },
    chat: { id: 42, type: 'private' },
    locale,
    t: (key: string, params?: Record<string, string | number>) => translate(locale, key, params),
    reply: vi.fn().mockResolvedValue({ message_id: 200 }),
    replyWithAudio: vi.fn().mockResolvedValue({ message_id: 201 }),
    replyWithVoice: vi.fn().mockResolvedValue({ message_id: 202 }),
    replyWithVideoNote: vi.fn().mockResolvedValue({ message_id: 203 }),
    replyWithVideo: vi.fn().mockResolvedValue({ message_id: 204 }),
    replyWithAnimation: vi.fn().mockResolvedValue({ message_id: 205 }),
    editMessageText: vi.fn().mockResolvedValue({ message_id: 200 }),
    callbackQuery: { message: { message_id: 200 } },
    api: {
      editMessageText: vi.fn().mockResolvedValue({ message_id: 200 }),
      deleteMessage: vi.fn().mockResolvedValue(true),
    },
  } as unknown as BotContext;
}

describe('Incoming Media Conversion & Action Menu', () => {
  const tempDir = join(process.cwd(), 'temp');
  const dummyInput = join(tempDir, 'media_tool_input.tmp');

  beforeEach(() => {
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(dummyInput, 'dummy');
    vi.spyOn(downloader, 'downloadTelegramMediaFile').mockResolvedValue({
      filePath: dummyInput,
      cleanup: () => {},
    });
    return () => {
      vi.restoreAllMocks();
      try {
        if (fs.existsSync(dummyInput)) fs.unlinkSync(dummyInput);
      } catch {}
    };
  });

  it('shows Convert to MP3 + Recognize options when receiving a voice message', async () => {
    const ctx = createMockCtx('en');
    (ctx as any).message = {
      message_id: 10,
      voice: { file_id: 'voice-1', file_size: 12000 },
    };

    const handler = createIncomingMediaMenuHandler();
    await handler(ctx);

    expect(ctx.reply).toHaveBeenCalledTimes(1);
    const [, opts] = (ctx.reply as any).mock.calls[0];
    const buttons = opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(buttons.some((d: string) => d.startsWith('conv:') && d.endsWith(':mp3'))).toBe(true);
    expect(buttons.some((d: string) => d.startsWith('conv:') && d.endsWith(':recognize'))).toBe(true);
  });

  it('shows Convert to Voice + Recognize options when receiving an MP3 audio message', async () => {
    const ctx = createMockCtx('en');
    (ctx as any).message = {
      message_id: 11,
      audio: { file_id: 'audio-1', file_size: 500000, title: 'My Song' },
    };

    const handler = createIncomingMediaMenuHandler();
    await handler(ctx);

    const [, opts] = (ctx.reply as any).mock.calls[0];
    const buttons = opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(buttons.some((d: string) => d.startsWith('conv:') && d.endsWith(':voice'))).toBe(true);
    expect(buttons.some((d: string) => d.startsWith('conv:') && d.endsWith(':recognize'))).toBe(true);
  });

  it('shows Extract MP3, Extract Voice, Video Note, and Recognize options when receiving a video', async () => {
    const ctx = createMockCtx('en');
    (ctx as any).message = {
      message_id: 12,
      video: { file_id: 'video-1', file_size: 2000000, file_name: 'clip.mp4' },
    };

    const handler = createIncomingMediaMenuHandler();
    await handler(ctx);

    const [, opts] = (ctx.reply as any).mock.calls[0];
    const buttons = opts.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
    expect(buttons.some((d: string) => d.endsWith(':mp3'))).toBe(true);
    expect(buttons.some((d: string) => d.endsWith(':voice'))).toBe(true);
    expect(buttons.some((d: string) => d.endsWith(':videonote'))).toBe(true);
    expect(buttons.some((d: string) => d.endsWith(':gif'))).toBe(true);
    expect(buttons.some((d: string) => d.endsWith(':compress'))).toBe(true);
    expect(buttons.some((d: string) => d.endsWith(':mute'))).toBe(true);
    expect(buttons.some((d: string) => d.endsWith(':recognize'))).toBe(true);
  });

  it('converts voice to MP3 and sends audio back', async () => {
    const ctx = createMockCtx('en');
    previewCache.set('k-mp3', {
      url: 'tg://file/v1',
      platform: 'youtube',
      ownerId: 42,
      metadata: { platform: 'youtube', url: 'tg://file/v1', title: 'voice', isAuthorized: true, items: [] },
      mediaFile: { fileId: 'v1', mediaKind: 'voice', preferredExt: 'ogg', fileName: 'voice', replyToMessageId: 10 },
    });

    const mockFfmpeg = {
      extractAudio: vi.fn().mockImplementation(async (_in: string, out: string) => {
        fs.writeFileSync(out, 'mp3-bytes');
        return out;
      }),
    } as unknown as FFmpegRunner;

    await handleMediaConversionCallback(ctx, 'k-mp3', 'mp3', { ffmpeg: mockFfmpeg });

    expect(mockFfmpeg.extractAudio).toHaveBeenCalledTimes(1);
    expect(ctx.replyWithAudio).toHaveBeenCalledTimes(1);
  });

  it('converts MP3 to OGG Opus voice note and sends voice back', async () => {
    const ctx = createMockCtx('fa');
    previewCache.set('k-voice', {
      url: 'tg://file/a1',
      platform: 'youtube',
      ownerId: 42,
      metadata: { platform: 'youtube', url: 'tg://file/a1', title: 'track', isAuthorized: true, items: [] },
      mediaFile: { fileId: 'a1', mediaKind: 'audio', preferredExt: 'mp3', fileName: 'track.mp3', replyToMessageId: 11 },
    });

    const mockFfmpeg = {
      convertToVoiceOgg: vi.fn().mockImplementation(async (_in: string, out: string) => {
        fs.writeFileSync(out, 'ogg-bytes');
        return out;
      }),
    } as unknown as FFmpegRunner;

    await handleMediaConversionCallback(ctx, 'k-voice', 'voice', { ffmpeg: mockFfmpeg });

    expect(mockFfmpeg.convertToVoiceOgg).toHaveBeenCalledTimes(1);
    expect(ctx.replyWithVoice).toHaveBeenCalledTimes(1);
  });

  it('converts video to circular video note and sends video note back', async () => {
    const ctx = createMockCtx('en');
    previewCache.set('k-vnote', {
      url: 'tg://file/vid1',
      platform: 'youtube',
      ownerId: 42,
      metadata: { platform: 'youtube', url: 'tg://file/vid1', title: 'clip', isAuthorized: true, items: [] },
      mediaFile: { fileId: 'vid1', mediaKind: 'video', preferredExt: 'mp4', fileName: 'clip.mp4', replyToMessageId: 12 },
    });

    const mockFfmpeg = {
      convertToVideoNote: vi.fn().mockImplementation(async (_in: string, out: string) => {
        fs.writeFileSync(out, 'mp4-bytes');
        return out;
      }),
    } as unknown as FFmpegRunner;

    await handleMediaConversionCallback(ctx, 'k-vnote', 'videonote', { ffmpeg: mockFfmpeg });

    expect(mockFfmpeg.convertToVideoNote).toHaveBeenCalledTimes(1);
    expect(ctx.replyWithVideoNote).toHaveBeenCalledTimes(1);
  });

  it('mutes, compresses, and creates GIF animations from videos', async () => {
    const ctx = createMockCtx('en');
    previewCache.set('k-tools', {
      url: 'tg://file/vid2',
      platform: 'youtube',
      ownerId: 42,
      metadata: { platform: 'youtube', url: 'tg://file/vid2', title: 'clip', isAuthorized: true, items: [] },
      mediaFile: { fileId: 'vid2', mediaKind: 'video', preferredExt: 'mp4', fileName: 'clip.mp4', replyToMessageId: 13 },
    });

    const mockFfmpeg = {
      muteVideo: vi.fn().mockImplementation(async (_in: string, out: string) => {
        fs.writeFileSync(out, 'muted');
        return out;
      }),
      compressVideo: vi.fn().mockImplementation(async (_in: string, out: string) => {
        fs.writeFileSync(out, 'compressed');
        return out;
      }),
      convertToGifAnimation: vi.fn().mockImplementation(async (_in: string, out: string) => {
        fs.writeFileSync(out, 'gif');
        return out;
      }),
    } as unknown as FFmpegRunner;

    await handleMediaConversionCallback(ctx, 'k-tools', 'mute', { ffmpeg: mockFfmpeg });
    await handleMediaConversionCallback(ctx, 'k-tools', 'compress', { ffmpeg: mockFfmpeg });
    await handleMediaConversionCallback(ctx, 'k-tools', 'gif', { ffmpeg: mockFfmpeg });

    expect(mockFfmpeg.muteVideo).toHaveBeenCalledTimes(1);
    expect(mockFfmpeg.compressVideo).toHaveBeenCalledTimes(1);
    expect(mockFfmpeg.convertToGifAnimation).toHaveBeenCalledTimes(1);
    expect(ctx.replyWithVideo).toHaveBeenCalledTimes(2);
    expect(ctx.replyWithAnimation).toHaveBeenCalledTimes(1);
  });
});
