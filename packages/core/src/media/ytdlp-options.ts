/**
 * yt-dlp quality options shared by every app that runs yt-dlp itself (desktop, and the mobile app
 * through its on-device yt-dlp): which quality choices a video offers, and which format selector
 * and post-processing arguments download a choice. Pure functions, no Node imports.
 * Import from `@grabbit/core/media/ytdlp-options`.
 */
import type { MediaFormat, MediaOption } from '@grabbit/types';
import { parseTimeRange } from '@grabbit/utils';
import { audioOptions, formatResolutionLabel, standardVideoOptions } from '../platforms/media-options';
import type { YtDlpMetadata } from './ytdlp';

/** Quality options for one item, from the formats in its `--dump-json` output. */
export function extractMediaOptionsFromFormats(
  raw: YtDlpMetadata,
  options?: {
    includeAudio?: boolean;
    fallbackStandardQualities?: boolean;
    /**
     * Without a working FFmpeg nothing can be merged or converted: offer only videos that
     * already carry sound and the original audio stream.
     */
    withoutFfmpeg?: boolean;
  }
): MediaOption[] {
  const includeAudio = options?.includeAudio ?? true;
  const fallbackStandard = options?.fallbackStandardQualities ?? false;
  const withoutFfmpeg = options?.withoutFfmpeg ?? false;
  const result: MediaOption[] = [];
  const sizeOf = (f: { filesize?: number; filesize_approx?: number; tbr?: number }) =>
    f.filesize || f.filesize_approx || (f.tbr && raw.duration ? Math.round(((f.tbr * 1000) / 8) * raw.duration) : 0);

  let bestAudioBytes = 0;
  for (const f of raw.formats ?? []) {
    if (f.vcodec === 'none' && f.acodec && f.acodec !== 'none') bestAudioBytes = Math.max(bestAudioBytes, sizeOf(f));
  }

  if (includeAudio) {
    const audio = audioOptions(bestAudioBytes || undefined);
    result.push(...(withoutFfmpeg ? audio.filter((o) => o.isOriginalQuality) : audio));
  }

  const heightSize = new Map<number, number>();
  for (const f of raw.formats ?? []) {
    const hasAudio = !!f.acodec && f.acodec !== 'none';
    if (f.height && f.height >= 144 && f.vcodec && f.vcodec !== 'none' && (!withoutFfmpeg || hasAudio)) {
      heightSize.set(f.height, Math.max(heightSize.get(f.height) ?? 0, sizeOf(f)));
    }
  }
  for (const h of [...heightSize.keys()].sort((a, b) => b - a)) {
    const videoBytes = heightSize.get(h) || 0;
    result.push({
      format: 'video',
      qualityId: `${h}p`,
      label: formatResolutionLabel(h),
      extension: 'mp4',
      estimatedSizeBytes: videoBytes > 0 ? (withoutFfmpeg ? videoBytes : videoBytes + bestAudioBytes) : undefined,
    });
  }

  if (!result.some((o) => o.format === 'video')) {
    if (fallbackStandard) result.push(...standardVideoOptions());
    else
      result.push({
        format: 'video',
        qualityId: 'best',
        label: 'Best quality',
        extension: 'mp4',
        estimatedSizeBytes: raw.filesize || raw.filesize_approx,
      });
  }
  return result;
}

/** The parts of a download request that decide yt-dlp's format and post-processing arguments. */
export interface FormatChoice {
  format: MediaFormat;
  qualityId: string;
  embedChapters?: boolean;
  /** "m:ss-m:ss" or "h:mm:ss-h:mm:ss": download only this section. */
  timeRange?: string;
  speedLimitBytesPerSec?: number;
  subtitles?: boolean;
  subtitleLang?: string;
  sponsorBlock?: boolean;
  /**
   * No working FFmpeg: pick single files that need no merging, conversion or embedding (time
   * ranges, subtitles embedding and SponsorBlock cutting are skipped too, as they need FFmpeg).
   */
  withoutFfmpeg?: boolean;
}

/** Format selector and arguments for downloads that must not touch FFmpeg. */
function buildFfmpegFreeArgs(request: FormatChoice): { formatSelector: string; args: string[]; ext: string } {
  const args = ['--fixup', 'never'];
  if (request.speedLimitBytesPerSec && request.speedLimitBytesPerSec > 0) {
    args.push('--limit-rate', String(Math.round(request.speedLimitBytesPerSec)));
  }
  if (request.format === 'audio') {
    return { ext: 'm4a', formatSelector: 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best', args };
  }
  const height = parseInt(request.qualityId, 10);
  const cap = request.qualityId.endsWith('p') && !isNaN(height) ? `[height<=${height}]` : '';
  return {
    ext: 'mp4',
    // A single file that already has both video and sound, mp4 preferred
    formatSelector: `best${cap}[vcodec!=none][acodec!=none][ext=mp4]/best${cap}[vcodec!=none][acodec!=none]/best${cap}/best`,
    args,
  };
}

/** Sanitize a user-supplied subtitle language selector (e.g. "en,fa" or "en.*"). */
function sanitizeSubLangs(raw?: string): string {
  const cleaned = (raw ?? '').trim();
  return /^[a-zA-Z0-9,._*-]{1,32}$/.test(cleaned) ? cleaned : 'en,en-US,fa';
}

/** yt-dlp arguments + format selector for an audio/video choice. */
export function buildFormatArgs(request: FormatChoice): { formatSelector: string; args: string[]; ext: string } {
  if (request.withoutFfmpeg) return buildFfmpegFreeArgs(request);
  const sharedExtra: string[] = [];
  if (request.embedChapters) {
    sharedExtra.push('--embed-chapters');
  }

  if (request.timeRange) {
    const parsed = parseTimeRange(request.timeRange);
    if (parsed) {
      sharedExtra.push('--download-sections', `*${parsed.formatted}`);
    }
  }
  if (request.speedLimitBytesPerSec && request.speedLimitBytesPerSec > 0) {
    sharedExtra.push('--limit-rate', String(Math.round(request.speedLimitBytesPerSec)));
  }

  if (request.format === 'audio') {
    const isM4A = request.qualityId === 'm4a';
    const isFlac = request.qualityId === 'flac';
    const ext = isM4A ? 'm4a' : isFlac ? 'flac' : 'mp3';

    let audioQuality = '0';
    if (request.qualityId === 'mp3-320') audioQuality = '320K';
    else if (request.qualityId === 'mp3-192') audioQuality = '192K';
    else if (request.qualityId === 'mp3-128') audioQuality = '128K';

    return {
      ext,
      formatSelector:
        ext === 'm4a' ? 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio/best' : 'bestaudio/best',
      args: [
        '--extract-audio',
        '--audio-format',
        ext,
        '--audio-quality',
        audioQuality,
        '--embed-metadata',
        '--embed-thumbnail',
        '--convert-thumbnails',
        'jpg',
        ...sharedExtra,
      ],
    };
  }

  let formatSelector = 'bestvideo+bestaudio/best';
  const height = parseInt(request.qualityId, 10);
  if (request.qualityId.endsWith('p') && !isNaN(height)) {
    formatSelector = `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`;
  }
  const videoExtra: string[] = [...sharedExtra];
  if (request.subtitles) {
    videoExtra.push('--write-subs', '--write-auto-subs', '--sub-langs', sanitizeSubLangs(request.subtitleLang), '--embed-subs');
  }
  if (request.sponsorBlock) {
    videoExtra.push('--sponsorblock-remove', 'default');
  }
  return {
    ext: 'mp4',
    formatSelector,
    args: ['--merge-output-format', 'mp4', '--embed-metadata', '--embed-thumbnail', '--convert-thumbnails', 'jpg', ...videoExtra],
  };
}

/**
 * Arguments for a progress-reporting download into a fixed output template. The final file's
 * path is written to `pathFile`, which survives non-ASCII titles better than parsing stdout.
 * Each progress line carries PROGRESS_MARK and is read by `parseProgressLine`.
 */
export function downloadArgs(options: {
  url: string;
  formatSelector?: string;
  outputTemplate: string;
  pathFile: string;
  progressMark: string;
  extraArgs?: string[];
}): string[] {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--newline',
    '--progress',
    '--continue',
    '--no-mtime',
    '--progress-delta',
    '0.5',
    '--progress-template',
    `download:${options.progressMark}%(progress._percent_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s`,
    '--print-to-file',
    'after_move:filepath',
    options.pathFile,
  ];
  if (options.formatSelector) args.push('-f', options.formatSelector);
  args.push('-o', options.outputTemplate);
  if (options.extraArgs?.length) args.push(...options.extraArgs);
  return args;
}
