import { InputFile } from 'grammy';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { BotContext } from '../context.js';
import { extractUrlFromText } from '../../platforms/url-parser.js';
import { processMediaUrl } from './url-handler.js';
import { PlatformRouter } from '../../platforms/platform-router.js';
import { JobRepository } from '../../database/repositories/job-repository.js';
import { previewCache } from './preview-cache.js';
import { createMediaActionKeyboard } from '../keyboards/index.js';
import { downloadTelegramMediaFile } from './telegram-file-downloader.js';
import { FFmpegRunner } from '../../services/media/ffmpeg-runner.js';
import { MusicRecognizer } from '../../services/recognition/music-recognizer.js';
import { YtDlpRunner } from '../../services/downloads/ytdlp-runner.js';
import { recognizeTelegramFile } from './recognition-handler.js';
import { resolveTempDir } from '../../config/env.js';
import { logger } from '../../observability/logger.js';

export type MediaToolAction =
  | 'mp3'
  | 'voice'
  | 'videonote'
  | 'mute'
  | 'compress'
  | 'gif'
  | 'recognize';

const MAX_MEDIA_TOOL_BYTES = 25 * 1024 * 1024;

function stripExtension(name?: string): string {
  if (!name) return 'grabbit_media';
  const cleaned = name.replace(/\.[^/.]+$/, '').replace(/[^\w\s\u0600-\u06FF-]/g, '').trim();
  return cleaned || 'grabbit_media';
}

/**
 * Shows an interactive conversion + song recognition menu whenever a user sends a
 * voice message, audio file, video, video note, or audio/video document.
 */
export function createIncomingMediaMenuHandler(
  router?: PlatformRouter,
  jobRepo?: JobRepository
) {
  return async (ctx: BotContext): Promise<void> => {
    const msg = ctx.message;
    if (!msg || !ctx.chat) return;

    // 0. If the media has a URL in its caption, prioritize downloading that link
    const captionUrl = extractUrlFromText(msg.caption);
    if (captionUrl) {
      await processMediaUrl(ctx, captionUrl, router, jobRepo);
      return;
    }

    let fileId: string | undefined;
    let fileSize: number | undefined;
    let mediaKind: 'voice' | 'audio' | 'video' | 'video_note' | undefined;
    let preferredExt = 'tmp';
    let fileName: string | undefined;

    if (msg.voice) {
      fileId = msg.voice.file_id;
      fileSize = msg.voice.file_size;
      mediaKind = 'voice';
      preferredExt = 'ogg';
      fileName = 'voice';
    } else if (msg.audio) {
      fileId = msg.audio.file_id;
      fileSize = msg.audio.file_size;
      mediaKind = 'audio';
      preferredExt = 'mp3';
      fileName = msg.audio.title || msg.audio.file_name || 'audio';
    } else if (msg.video_note) {
      fileId = msg.video_note.file_id;
      fileSize = msg.video_note.file_size;
      mediaKind = 'video_note';
      preferredExt = 'mp4';
      fileName = 'video_note';
    } else if (msg.video) {
      fileId = msg.video.file_id;
      fileSize = msg.video.file_size;
      mediaKind = 'video';
      preferredExt = 'mp4';
      fileName = msg.video.file_name || 'video';
    } else if (msg.document) {
      const mime = msg.document.mime_type?.toLowerCase() || '';
      if (mime.startsWith('audio/')) {
        fileId = msg.document.file_id;
        fileSize = msg.document.file_size;
        mediaKind = mime.includes('ogg') ? 'voice' : 'audio';
        preferredExt = mime.includes('ogg') ? 'ogg' : 'mp3';
        fileName = msg.document.file_name || 'audio';
      } else if (mime.startsWith('video/')) {
        fileId = msg.document.file_id;
        fileSize = msg.document.file_size;
        mediaKind = 'video';
        preferredExt = 'mp4';
        fileName = msg.document.file_name || 'video';
      }
    }

    if (!fileId || !mediaKind) return;

    if (fileSize && fileSize > MAX_MEDIA_TOOL_BYTES) {
      await ctx.reply(ctx.t('recognition-error-too-large'), {
        reply_to_message_id: msg.message_id,
      });
      return;
    }

    const mediaKey = randomBytes(6).toString('hex');
    previewCache.set(mediaKey, {
      url: `tg://file/${fileId}`,
      platform: 'youtube',
      ownerId: ctx.from?.id,
      metadata: {
        platform: 'youtube',
        url: `tg://file/${fileId}`,
        title: fileName || mediaKind,
        isAuthorized: true,
        items: [],
      },
      mediaFile: {
        fileId,
        mediaKind,
        preferredExt,
        fileName,
        replyToMessageId: msg.message_id,
      },
    });

    const isFa = ctx.locale === 'fa';
    const prompt =
      mediaKind === 'voice'
        ? isFa
          ? '🎙️ <b>ویس دریافت شد!</b> چه کاری انجام دهم؟'
          : '🎙️ <b>Voice received!</b> What would you like to do?'
        : mediaKind === 'audio'
          ? isFa
            ? '🎵 <b>فایل صوتی دریافت شد!</b> چه کاری انجام دهم؟'
            : '🎵 <b>Audio received!</b> What would you like to do?'
          : isFa
            ? '🎬 <b>ویدیو دریافت شد!</b> چه کاری انجام دهم؟'
            : '🎬 <b>Video received!</b> What would you like to do?';

    await ctx.reply(prompt, {
      parse_mode: 'HTML',
      reply_to_message_id: msg.message_id,
      reply_markup: createMediaActionKeyboard(ctx.locale, mediaKey, mediaKind),
    });
  };
}

/**
 * Executes a conversion (`mp3`, `voice`, `videonote`) or `recognize` action on a cached Telegram media file.
 */
export async function handleMediaConversionCallback(
  ctx: BotContext,
  mediaKey: string,
  action: MediaToolAction,
  deps?: {
    ffmpeg?: FFmpegRunner;
    recognizer?: MusicRecognizer;
    ytdlp?: YtDlpRunner;
  }
): Promise<void> {
  if (!ctx.chat) return;
  const cached = await previewCache.getAsync(mediaKey);
  const mediaFile = cached?.mediaFile;

  if (!mediaFile) {
    await ctx
      .editMessageText(ctx.t('error-session-expired'), { parse_mode: 'HTML' })
      .catch(() => {});
    return;
  }

  const statusMsgId = ctx.callbackQuery?.message?.message_id;

  if (action === 'recognize') {
    await recognizeTelegramFile(ctx, {
      fileId: mediaFile.fileId,
      preferredExt: mediaFile.preferredExt,
      replyToMessageId: mediaFile.replyToMessageId,
      existingWaitMessageId: statusMsgId,
      recognizer: deps?.recognizer,
      ytdlp: deps?.ytdlp,
    });
    return;
  }

  const isFa = ctx.locale === 'fa';
  const convertingLabel =
    action === 'mp3'
      ? isFa
        ? '⏳ در حال تبدیل به MP3...'
        : '⏳ Converting to MP3...'
      : action === 'voice'
        ? isFa
          ? '⏳ در حال تبدیل به ویس...'
          : '⏳ Converting to Voice...'
        : action === 'videonote'
          ? isFa
            ? '⏳ در حال ساخت ویدیو مسیج...'
            : '⏳ Creating Video Note...'
          : action === 'mute'
            ? isFa
              ? '⏳ در حال حذف صدا...'
              : '⏳ Removing audio...'
            : action === 'compress'
              ? isFa
                ? '⏳ در حال فشرده‌سازی ویدیو...'
                : '⏳ Compressing video...'
              : isFa
                ? '⏳ در حال ساخت GIF...'
                : '⏳ Creating GIF...';

  if (statusMsgId) {
    await ctx.api.editMessageText(ctx.chat.id, statusMsgId, convertingLabel).catch(() => {});
  }

  const ffmpeg = deps?.ffmpeg || new FFmpegRunner();
  const tempDir = resolveTempDir();
  mkdirSync(tempDir, { recursive: true });
  const outId = randomBytes(5).toString('hex');
  const outExt = action === 'mp3' ? 'mp3' : action === 'voice' ? 'ogg' : 'mp4';
  const outPath = join(tempDir, `conv_${outId}.${outExt}`);
  const baseName = stripExtension(mediaFile.fileName);

  let cleanupInput: (() => void) | undefined;
  try {
    const downloaded = await downloadTelegramMediaFile(
      ctx,
      mediaFile.fileId,
      mediaFile.preferredExt
    );
    cleanupInput = downloaded.cleanup;

    if (action === 'mp3') {
      await ffmpeg.extractAudio(downloaded.filePath, outPath, 'mp3', '192k');
      await ctx.replyWithAudio(new InputFile(outPath, `${baseName}.mp3`), {
        title: baseName,
        reply_to_message_id: mediaFile.replyToMessageId,
      });
    } else if (action === 'voice') {
      await ffmpeg.convertToVoiceOgg(downloaded.filePath, outPath);
      await ctx.replyWithVoice(new InputFile(outPath, `${baseName}.ogg`), {
        reply_to_message_id: mediaFile.replyToMessageId,
      });
    } else if (action === 'videonote') {
      await ffmpeg.convertToVideoNote(downloaded.filePath, outPath);
      await ctx.replyWithVideoNote(new InputFile(outPath, `${baseName}.mp4`), {
        reply_to_message_id: mediaFile.replyToMessageId,
      });
    } else if (action === 'mute') {
      await ffmpeg.muteVideo(downloaded.filePath, outPath);
      await ctx.replyWithVideo(new InputFile(outPath, `${baseName}_muted.mp4`), {
        reply_to_message_id: mediaFile.replyToMessageId,
      });
    } else if (action === 'compress') {
      await ffmpeg.compressVideo(downloaded.filePath, outPath);
      await ctx.replyWithVideo(new InputFile(outPath, `${baseName}_compressed.mp4`), {
        reply_to_message_id: mediaFile.replyToMessageId,
      });
    } else {
      await ffmpeg.convertToGifAnimation(downloaded.filePath, outPath);
      await ctx.replyWithAnimation(new InputFile(outPath, `${baseName}.mp4`), {
        reply_to_message_id: mediaFile.replyToMessageId,
      });
    }

    if (statusMsgId) {
      await ctx.api.deleteMessage(ctx.chat.id, statusMsgId).catch(() => {});
    }
  } catch (err) {
    logger.error({ err, action }, 'Media conversion failed');
    const errText = isFa
      ? '❌ تبدیل فایل ناموفق بود. لطفاً فایل دیگری امتحان کنید.'
      : '❌ Conversion failed. Please try another file.';
    if (statusMsgId) {
      await ctx.api.editMessageText(ctx.chat.id, statusMsgId, errText).catch(() => {});
    } else {
      await ctx.reply(errText).catch(() => {});
    }
  } finally {
    cleanupInput?.();
    try {
      if (existsSync(outPath)) unlinkSync(outPath);
    } catch {}
  }
}
