import { InlineKeyboard } from 'grammy';
import { MediaOption } from '../../core/types/platform.js';
import { translate, formatFileSize } from '../../i18n/index.js';
import { SupportedLocale } from '../../config/constants.js';
import { truncateLabel } from '../formatting.js';

export function createLanguageKeyboard(fromSettings = false): InlineKeyboard {
  const prefix = fromSettings ? 'lang:set:' : 'lang:';
  const kb = new InlineKeyboard()
    .text('🇬🇧 English', `${prefix}en`)
    .primary()
    .text('🇮🇷 فارسی', `${prefix}fa`)
    .success();

  if (fromSettings) {
    kb.row().text('🔙 Back / بازگشت', 'menu:settings');
  }

  return kb;
}

export function createMainMenuKeyboard(
  locale: SupportedLocale,
  isAdmin = false
): InlineKeyboard {
  const kb = new InlineKeyboard()
    .text(translate(locale, 'menu-btn-search'), 'menu:search')
    .primary()
    .row()
    .text(translate(locale, 'menu-btn-history'), 'menu:history')
    .success()
    .text(translate(locale, 'menu-btn-status'), 'menu:status')
    .primary()
    .row()
    .text(translate(locale, 'menu-btn-settings'), 'menu:settings')
    .text(translate(locale, 'menu-btn-help'), 'menu:help');

  if (isAdmin) {
    kb.row()
      .text(translate(locale, 'menu-btn-admin'), 'admin:home')
      .danger();
  }

  return kb;
}

export function createHomeButtonKeyboard(locale: SupportedLocale): InlineKeyboard {
  return new InlineKeyboard().text(translate(locale, 'menu-btn-home'), 'menu:home');
}

export function createSearchPromptKeyboard(locale: SupportedLocale): InlineKeyboard {
  return new InlineKeyboard()
    .switchInlineCurrent(translate(locale, 'menu-btn-inline'), '')
    .primary()
    .row()
    .text(translate(locale, 'menu-btn-home'), 'menu:home');
}

export function createFormatSelectionKeyboard(options: {
  locale: SupportedLocale;
  jobKey: string; // cache key for url/metadata
  mediaOptions: MediaOption[];
  subtitleLangs?: string[];
}): InlineKeyboard {
  const keyboard = new InlineKeyboard();

  const audioOptions = options.mediaOptions.filter((o) => o.format === 'audio');
  const videoOptions = options.mediaOptions.filter((o) => o.format !== 'audio');

  for (const opt of audioOptions) {
    const sizeHint =
      opt.estimatedSizeBytes && opt.estimatedSizeBytes > 0
        ? ` (~${formatFileSize(opt.estimatedSizeBytes)})`
        : '';
    const baseLabel = translate(
      options.locale,
      opt.isOriginalQuality ? 'btn-audio-original' : 'btn-audio',
      { ext: opt.extension.toUpperCase() }
    );
    keyboard
      .text(`${baseLabel}${sizeHint}`, `dl:${options.jobKey}:${opt.format}:${opt.qualityId}`)
      .success()
      .row();
  }

  // Render video quality options in a 2-column grid when multiple qualities are available
  const useTwoColumns = videoOptions.length > 2;
  videoOptions.forEach((opt, idx) => {
    const sizeHint =
      opt.estimatedSizeBytes && opt.estimatedSizeBytes > 0
        ? ` (~${formatFileSize(opt.estimatedSizeBytes)})`
        : '';
    const baseLabel = useTwoColumns
      ? `🎬 ${opt.label}`
      : translate(options.locale, 'btn-video', { quality: opt.label });

    keyboard
      .text(`${baseLabel}${sizeHint}`, `dl:${options.jobKey}:${opt.format}:${opt.qualityId}`)
      .primary();

    if (!useTwoColumns || idx % 2 === 1 || idx === videoOptions.length - 1) {
      keyboard.row();
    }
  });

  if (videoOptions.length > 0) {
    const subLangs = options.subtitleLangs ?? [];
    if (subLangs.length > 0) {
      const preferred = [
        ...subLangs.filter((l) => l === options.locale || l === 'en' || l === 'fa'),
        ...subLangs.filter((l) => l !== options.locale && l !== 'en' && l !== 'fa'),
      ];
      const uniqueTop = [...new Set(preferred)].slice(0, 4);
      for (const lang of uniqueTop) {
        keyboard.text(`📝 ${lang.toUpperCase()}`, `dl:${options.jobKey}:document:subtitles:${lang}`);
      }
      keyboard.row();
    } else {
      keyboard
        .text(translate(options.locale, 'btn-subtitles'), `dl:${options.jobKey}:document:subtitles`)
        .row();
    }
  }

  const cancelLabel = translate(options.locale, 'btn-cancel');
  keyboard.text(cancelLabel, `cancel:preview:${options.jobKey}`).danger();

  return keyboard;
}

export function createJobProgressKeyboard(
  locale: SupportedLocale,
  jobId: string
): InlineKeyboard {
  const cancelLabel = translate(locale, 'btn-cancel');
  return new InlineKeyboard().text(cancelLabel, `cancel:job:${jobId}`).danger();
}

export function createRetryJobKeyboard(
  locale: SupportedLocale,
  jobId: string
): InlineKeyboard {
  const label = locale === 'fa' ? '🔄 تلاش مجدد' : '🔄 Retry';
  return new InlineKeyboard().text(label, `retry:${jobId}`).primary();
}

export function createBatchDownloadKeyboard(
  locale: SupportedLocale,
  batchKey: string
): InlineKeyboard {
  const cancelLabel = translate(locale, 'btn-cancel');
  return new InlineKeyboard()
    .text('🎵 MP3', `batch:${batchKey}:audio:mp3`)
    .success()
    .text('🎬 720p', `batch:${batchKey}:video:720p`)
    .primary()
    .text('🎬 1080p', `batch:${batchKey}:video:1080p`)
    .primary()
    .row()
    .text(cancelLabel, `cancel:preview:${batchKey}`)
    .danger();
}

export function createMediaActionKeyboard(
  locale: SupportedLocale,
  mediaKey: string,
  mediaKind: 'voice' | 'audio' | 'video' | 'video_note'
): InlineKeyboard {
  const isFa = locale === 'fa';
  const kb = new InlineKeyboard();

  if (mediaKind === 'voice') {
    kb.text(isFa ? '🎵 تبدیل به MP3' : '🎵 Convert to MP3', `conv:${mediaKey}:mp3`)
      .success()
      .row();
  } else if (mediaKind === 'audio') {
    kb.text(isFa ? '🎙️ تبدیل به ویس' : '🎙️ Convert to Voice', `conv:${mediaKey}:voice`)
      .primary()
      .row();
  } else {
    kb.text(isFa ? '🎵 استخراج MP3' : '🎵 Extract MP3', `conv:${mediaKey}:mp3`)
      .success()
      .text(isFa ? '🎙️ تبدیل به ویس' : '🎙️ Extract Voice', `conv:${mediaKey}:voice`)
      .primary()
      .row();
    if (mediaKind === 'video') {
      kb.text(isFa ? '⭕ ویدیو مسیج' : '⭕ Video Note', `conv:${mediaKey}:videonote`)
        .primary()
        .text(isFa ? '🎞️ تبدیل به GIF' : '🎞️ Make GIF', `conv:${mediaKey}:gif`)
        .primary()
        .row()
        .text(isFa ? '🗜️ فشرده‌سازی' : '🗜️ Compress', `conv:${mediaKey}:compress`)
        .text(isFa ? '🔇 حذف صدا' : '🔇 Mute Audio', `conv:${mediaKey}:mute`)
        .row();
    }
  }

  kb.text(isFa ? '🎼 تشخیص آهنگ (Shazam)' : '🎼 Recognize Song (Shazam)', `conv:${mediaKey}:recognize`)
    .primary()
    .row()
    .text(translate(locale, 'btn-cancel'), `cancel:preview:${mediaKey}`)
    .danger();

  return kb;
}

/**
 * Active-downloads list: one cancel button per job (cancel:list re-renders this list),
 * followed by Refresh and Main menu.
 */
export function createCancelJobKeyboard(
  locale: SupportedLocale,
  jobs: { id: string; title: string }[]
): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  for (const j of jobs) {
    keyboard.text(`❌ ${truncateLabel(j.title, 28)}`, `cancel:list:${j.id}`).danger().row();
  }
  if (jobs.length > 0) {
    keyboard.text(translate(locale, 'menu-btn-refresh'), 'menu:status');
  }
  keyboard.text(translate(locale, 'menu-btn-home'), 'menu:home');
  return keyboard;
}
