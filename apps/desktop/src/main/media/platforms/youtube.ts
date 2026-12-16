import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  buildFormatArgs as coreBuildFormatArgs,
  extractMediaOptionsFromFormats,
} from '@grabbit/core/media/ytdlp-options';
import type { MediaOption, PlatformMetadata } from '../../../shared/types';
import { getMediaConfig } from '../config';
import { YtDlpMetadata, YtDlpRunner } from '../ytdlp-runner';
import { sanitizeFilename } from '../filename';
import type { DownloadRequest, DownloadResult, IPlatformAdapter } from './types';

/** Upper bound for playlist / set listings (a safety net, not a practical limit). */
export const COLLECTION_MAX_ITEMS = 5000;

export function formatResolutionLabel(height: number): string {
  if (height >= 4320) return `${height}p 8K`;
  if (height >= 2160) return `${height}p 4K`;
  if (height === 1440) return '1440p 2K';
  if (height === 1080) return '1080p Full HD';
  if (height === 720) return '720p HD';
  return `${height}p`;
}

export function audioOptions(sizeBytes?: number): MediaOption[] {
  return [
    {
      format: 'audio',
      qualityId: 'm4a',
      label: 'M4A (Original)',
      extension: 'm4a',
      estimatedSizeBytes: sizeBytes,
      isOriginalQuality: true,
    },
    {
      format: 'audio',
      qualityId: 'mp3-320',
      label: 'MP3 320k',
      extension: 'mp3',
      estimatedSizeBytes: sizeBytes ? Math.round(sizeBytes * 1.1) : undefined,
    },
    {
      format: 'audio',
      qualityId: 'mp3-192',
      label: 'MP3 192k',
      extension: 'mp3',
      estimatedSizeBytes: sizeBytes ? Math.round(sizeBytes * 0.7) : undefined,
    },
    {
      format: 'audio',
      qualityId: 'mp3-128',
      label: 'MP3 128k',
      extension: 'mp3',
      estimatedSizeBytes: sizeBytes ? Math.round(sizeBytes * 0.45) : undefined,
    },
    {
      format: 'audio',
      qualityId: 'flac',
      label: 'FLAC (Lossless)',
      extension: 'flac',
      estimatedSizeBytes: sizeBytes ? Math.round(sizeBytes * 2.2) : undefined,
    },
  ];
}

export function standardVideoOptions(): MediaOption[] {
  return [2160, 1440, 1080, 720, 480, 360].map((h) => ({
    format: 'video' as const,
    qualityId: `${h}p`,
    label: formatResolutionLabel(h),
    extension: 'mp4',
  }));
}

export function standardMediaOptions(): MediaOption[] {
  return [...audioOptions(), ...standardVideoOptions()];
}

/** Shared with the mobile app's on-device yt-dlp (see @grabbit/core/media/ytdlp-options). */
export { extractMediaOptionsFromFormats };

const PRIORITY_SUBTITLE_LANGS = ['en', 'fa', 'es', 'fr', 'de', 'ar', 'ja', 'ko', 'zh', 'ru', 'pt', 'tr', 'it', 'hi'];
const SUBTITLE_LANG_LIMIT = 24;

function isValidSubtitleKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === 'live_chat') return false;
  return /^[a-z]{2,3}(?:-[a-z0-9]+)*$/i.test(trimmed);
}

function baseLang(code: string): string {
  return code.toLowerCase().split('-')[0] ?? code.toLowerCase();
}

/**
 * Extracts available subtitle language codes from yt-dlp `subtitles` and `automatic_captions`,
 * deduplicated and ordered with manual subtitles and common languages first.
 */
export function extractSubtitleLangs(raw: YtDlpMetadata): string[] {
  const manualObj = raw.subtitles && typeof raw.subtitles === 'object' ? (raw.subtitles as Record<string, unknown>) : {};
  const autoObj =
    raw.automatic_captions && typeof raw.automatic_captions === 'object'
      ? (raw.automatic_captions as Record<string, unknown>)
      : {};

  const manualKeys = Object.keys(manualObj).filter(isValidSubtitleKey);
  const autoKeys = Object.keys(autoObj).filter(isValidSubtitleKey);

  const seen = new Set<string>();
  const result: string[] = [];

  const push = (code: string) => {
    const key = code.trim();
    const norm = key.toLowerCase();
    if (!key || seen.has(norm) || result.length >= SUBTITLE_LANG_LIMIT) return;
    seen.add(norm);
    result.push(key);
  };

  const sortBucket = (keys: string[]) => {
    const priority: string[] = [];
    const rest: string[] = [];
    for (const k of keys) {
      const rank = PRIORITY_SUBTITLE_LANGS.indexOf(baseLang(k));
      if (rank >= 0) priority.push(k);
      else rest.push(k);
    }
    priority.sort((a, b) => {
      const ra = PRIORITY_SUBTITLE_LANGS.indexOf(baseLang(a));
      const rb = PRIORITY_SUBTITLE_LANGS.indexOf(baseLang(b));
      if (ra !== rb) return ra - rb;
      // Exact base code (e.g. "en") before variants ("en-US")
      if (a.length !== b.length) return a.length - b.length;
      return a.localeCompare(b);
    });
    rest.sort((a, b) => a.localeCompare(b));
    return [...priority, ...rest];
  };

  for (const k of sortBucket(manualKeys)) push(k);
  for (const k of sortBucket(autoKeys)) push(k);

  return result;
}

const RUNTIME_COOKIES_RE = /^cookies-runtime-[0-9a-f-]+\.txt$/i;

/** Cookie arguments from the settings (a cookies.txt file wins over a browser). */
export function cookieArgs(): string[] {
  const cfg = getMediaConfig();
  if (cfg.cookiesFile && existsSync(cfg.cookiesFile)) {
    // yt-dlp rewrites the cookie jar on exit: hand it a unique copy so concurrent calls don't race
    const runtimeCopy = join(cfg.tempDir || '.', `cookies-runtime-${randomUUID()}.txt`);
    try {
      copyFileSync(cfg.cookiesFile, runtimeCopy);
      return ['--cookies', runtimeCopy];
    } catch {
      return ['--cookies', cfg.cookiesFile];
    }
  }
  if (cfg.cookiesFromBrowser) return ['--cookies-from-browser', cfg.cookiesFromBrowser];
  return [];
}

/** Removes any per-invocation temporary cookie copy created by cookieArgs(). */
export function cleanupCookieArgs(args?: string[]): void {
  if (!args || args.length === 0) return;
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '--cookies') {
      const candidate = args[i + 1];
      if (candidate && RUNTIME_COOKIES_RE.test(basename(candidate))) {
        try {
          rmSync(candidate, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}

export function getYouTubeYtDlpExtraArgs(): string[] {
  const args = ['--extractor-args', 'youtube:player_client=default'];
  if (getMediaConfig().forceIpv4) args.push('-4');
  return [...args, ...cookieArgs()];
}

/** yt-dlp arguments + format selector for an audio/video choice. Shared by the yt-dlp based adapters. */
export function buildFormatArgs(request: DownloadRequest): { formatSelector: string; args: string[]; ext: string } {
  return coreBuildFormatArgs(request);
}

/** Download through yt-dlp with a stable output name, so a resumed job finds its .part files. */
export async function ytdlpDownload(
  ytdlp: YtDlpRunner,
  request: DownloadRequest,
  extraArgs: string[] = []
): Promise<DownloadResult> {
  const { formatSelector, args, ext } = buildFormatArgs(request);
  let filePath: string;
  try {
    filePath = await ytdlp.downloadMedia({
      url: request.url,
      formatSelector,
      outputTemplate: join(request.outputPath, 'media.%(ext)s'),
      extraArgs: [...extraArgs, ...args],
      onProgress: request.onProgress,
      onStage: request.onStage,
      signal: request.signal,
    });
  } finally {
    cleanupCookieArgs(extraArgs);
  }
  const finalExt = (filePath.split('.').pop() || ext).toLowerCase();
  const title = request.title || request.mediaId;
  return {
    filePath,
    fileName: sanitizeFilename(`${title}.${finalExt}`, `${request.platform}-${request.mediaId}.${finalExt}`),
    mimeType:
      request.format === 'audio'
        ? finalExt === 'm4a'
          ? 'audio/mp4'
          : finalExt === 'flac'
            ? 'audio/flac'
            : 'audio/mpeg'
        : 'video/mp4',
    format: request.format,
    title,
  };
}

export class YouTubeAdapter implements IPlatformAdapter {
  public readonly platformId = 'youtube' as const;

  constructor(private ytdlp: YtDlpRunner = new YtDlpRunner()) {}

  /** Playlist pages (youtube.com/playlist?list=…). A watch link with &list= stays a single video. */
  public static isPlaylistUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      return parsed.pathname === '/playlist' && parsed.searchParams.has('list');
    } catch {
      return false;
    }
  }

  private async fetchPlaylistMetadata(url: string): Promise<PlatformMetadata> {
    const extraArgs = getYouTubeYtDlpExtraArgs();
    let playlistData: Awaited<ReturnType<YtDlpRunner['getPlaylistEntries']>>;
    try {
      playlistData = await this.ytdlp.getPlaylistEntries(url, COLLECTION_MAX_ITEMS, extraArgs);
    } finally {
      cleanupCookieArgs(extraArgs);
    }
    const { title, uploader, entries } = playlistData;
    return {
      platform: this.platformId,
      url,
      title: title || 'YouTube Playlist',
      artistOrAuthor: uploader,
      isAuthorized: true,
      isCollection: true,
      items: entries.map((e) => ({
        id: e.id,
        title: e.title,
        uploader: e.channel,
        durationSeconds: e.duration,
        thumbnailUrl: e.thumbnail,
        platform: this.platformId,
        url: e.url,
        isDownloadable: true,
        availableOptions: standardMediaOptions(),
      })),
    };
  }

  public async fetchMetadata(url: string): Promise<PlatformMetadata> {
    if (YouTubeAdapter.isPlaylistUrl(url)) return this.fetchPlaylistMetadata(url);

    let raw: YtDlpMetadata;
    const extraArgs = getYouTubeYtDlpExtraArgs();
    try {
      raw = await this.ytdlp.getMetadata(url, extraArgs);
    } catch (err) {
      // oEmbed fallback when yt-dlp is blocked by bot verification
      const res = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`, {
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (!res?.ok) throw err;
      const oembed = (await res.json()) as { title?: string; author_name?: string; thumbnail_url?: string };
      const parsedUrl = new URL(url);
      raw = {
        id: parsedUrl.searchParams.get('v') || parsedUrl.pathname.split('/').filter(Boolean).pop() || 'yt-media',
        title: oembed.title || 'YouTube Video',
        channel: oembed.author_name,
        thumbnail: oembed.thumbnail_url,
      };
    } finally {
      cleanupCookieArgs(extraArgs);
    }

    const availableSubtitleLangs = extractSubtitleLangs(raw);

    return {
      platform: this.platformId,
      url,
      title: raw.title || 'YouTube Media',
      artistOrAuthor: raw.channel || raw.uploader,
      durationSeconds: raw.duration,
      thumbnailUrl: raw.thumbnail,
      isAuthorized: true,
      items: [
        {
          id: raw.id || 'yt-media',
          title: raw.title || 'YouTube Media',
          uploader: raw.channel || raw.uploader,
          durationSeconds: raw.duration,
          thumbnailUrl: raw.thumbnail,
          platform: this.platformId,
          url,
          isDownloadable: !raw.is_live,
          unavailableReason: raw.is_live ? 'Live streams cannot be downloaded' : undefined,
          availableOptions: extractMediaOptionsFromFormats(raw, { includeAudio: true, fallbackStandardQualities: true }),
          ...(availableSubtitleLangs.length > 0 ? { availableSubtitleLangs } : {}),
        },
      ],
    };
  }

  public download(request: DownloadRequest): Promise<DownloadResult> {
    return ytdlpDownload(this.ytdlp, request, getYouTubeYtDlpExtraArgs());
  }
}
