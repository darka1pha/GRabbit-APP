import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { extractMediaOptionsFromFormats as coreExtractMediaOptions } from '@grabbit/core/media/ytdlp-options';
import { COLLECTION_MAX_ITEMS, PLATFORMS } from '../../config/constants.js';
import { getConfig, resolveTempDir } from '../../config/env.js';
import {
  DownloadRequest,
  DownloadResult,
  IPlatformAdapter,
  MediaOption,
  PlatformMetadata,
} from '../../core/types/platform.js';
import { YtDlpMetadata, YtDlpRunner } from '../../services/downloads/ytdlp-runner.js';
import { sanitizeFilename } from '../../security/filename.js';

export const SAFE_SUBTITLE_LANG_REGEX = /^[a-zA-Z0-9._-]{2,16}$/;

export function isValidSubtitleLang(lang: string): boolean {
  return SAFE_SUBTITLE_LANG_REGEX.test(lang) && !lang.startsWith('-');
}

/**
 * Extracts deduplicated subtitle language codes from yt-dlp `subtitles` and `automatic_captions`
 * maps (manual subtitles first, then auto-generated captions), excluding non-subtitle tracks
 * such as `live_chat`.
 */
export function extractSubtitleLanguages(raw: YtDlpMetadata): string[] {
  const seen = new Set<string>();
  const langs: string[] = [];

  for (const source of [raw.subtitles, raw.automatic_captions]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const key of Object.keys(source as Record<string, unknown>)) {
      if (key === 'live_chat' || seen.has(key) || !isValidSubtitleLang(key)) continue;
      seen.add(key);
      langs.push(key);
    }
  }

  return langs;
}

export function formatResolutionLabel(height: number): string {
  if (height >= 2160) return `${height}p 4K`;
  if (height === 1440) return '1440p 2K';
  if (height === 1080) return '1080p FHD';
  if (height === 720) return '720p HD';
  return `${height}p`;
}

export function getStandardYouTubeMediaOptions(): MediaOption[] {
  return [
    {
      format: 'audio',
      qualityId: 'bestaudio',
      label: 'Audio (MP3)',
      extension: 'mp3',
    },
    ...[1080, 720, 480, 360, 240, 144].map((h) => ({
      format: 'video' as const,
      qualityId: `${h}p`,
      label: formatResolutionLabel(h),
      extension: 'mp4',
    })),
  ];
}

export function extractMediaOptionsFromFormats(
  raw: YtDlpMetadata,
  options?: { includeAudio?: boolean; fallbackStandardQualities?: boolean }
): MediaOption[] {
  const includeAudio = options?.includeAudio ?? true;
  const coreOptions = coreExtractMediaOptions(raw, {
    includeAudio,
    fallbackStandardQualities: options?.fallbackStandardQualities ?? false,
  });

  const videoOptions = coreOptions.filter((o) => o.format !== 'audio');
  if (!includeAudio) {
    return videoOptions;
  }

  const firstAudio = coreOptions.find((o) => o.format === 'audio');
  const audioOption: MediaOption = {
    format: 'audio',
    qualityId: 'bestaudio',
    label: 'Audio (MP3)',
    extension: 'mp3',
    estimatedSizeBytes: firstAudio?.estimatedSizeBytes || raw.filesize_approx,
  };

  return [audioOption, ...videoOptions];
}

export function resolveYouTubeCookiesPath(): string | undefined {
  const config = getConfig();
  const candidates = [
    config.YOUTUBE_COOKIES_FILE,
    join(resolveTempDir(), 'youtube_cookies.txt'),
    join(process.cwd(), 'cookies.txt'),
  ].filter(Boolean) as string[];

  for (const path of candidates) {
    if (existsSync(path)) {
      return path;
    }
  }
  return undefined;
}

function buildBaseYouTubeArgs(): string[] {
  const config = getConfig();
  const clientList = config.YTDLP_YOUTUBE_CLIENTS || 'default';
  const args: string[] = [
    '--extractor-args',
    `youtube:player_client=${clientList}`,
    '--js-runtimes',
    'node',
  ];

  if (config.YTDLP_FORCE_IPV4) {
    args.push('-4');
  }

  if (config.YTDLP_PROXY) {
    args.push('--proxy', config.YTDLP_PROXY);
  }

  return args;
}

/**
 * Builds YouTube yt-dlp extra arguments with a unique per-invocation runtime copy of the
 * cookies file (so concurrent yt-dlp runs never race on a shared file). Always invoke `cleanup()`
 * in a `finally` block after the yt-dlp call finishes.
 */
export function createYouTubeYtDlpExtraArgs(): { args: string[]; cleanup: () => void } {
  const args = buildBaseYouTubeArgs();
  let runtimeCookiesFile: string | undefined;

  const cookiesFile = resolveYouTubeCookiesPath();
  if (cookiesFile) {
    const tempDir = resolveTempDir();
    let targetFile: string;
    try {
      mkdirSync(tempDir, { recursive: true });
      runtimeCookiesFile = join(tempDir, `youtube_cookies_runtime_${randomUUID()}.txt`);
      copyFileSync(cookiesFile, runtimeCookiesFile);
      targetFile = runtimeCookiesFile;
    } catch {
      runtimeCookiesFile = undefined;
      targetFile = cookiesFile;
    }
    args.push('--cookies', targetFile);
  }

  return {
    args,
    cleanup: () => {
      if (runtimeCookiesFile) {
        try {
          rmSync(runtimeCookiesFile, { force: true });
        } catch {}
      }
    },
  };
}

/** Runs `fn` with per-invocation YouTube yt-dlp extra args and cleans up any temp cookie copy. */
export async function withYouTubeYtDlpExtraArgs<T>(
  fn: (extraArgs: string[]) => Promise<T>
): Promise<T> {
  const { args, cleanup } = createYouTubeYtDlpExtraArgs();
  try {
    return await fn(args);
  } finally {
    cleanup();
  }
}

export function getYouTubeYtDlpExtraArgs(): string[] {
  const args = buildBaseYouTubeArgs();
  const cookiesFile = resolveYouTubeCookiesPath();
  if (cookiesFile) {
    args.push('--cookies', cookiesFile);
  }
  return args;
}

export class YouTubeAdapter implements IPlatformAdapter {
  public readonly platformId = PLATFORMS.YOUTUBE;
  private ytdlp: YtDlpRunner;

  constructor(ytdlpRunner?: YtDlpRunner) {
    this.ytdlp = ytdlpRunner || new YtDlpRunner();
  }

  public matches(url: string): boolean {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase();
      return (
        host === 'youtube.com' ||
        host === 'www.youtube.com' ||
        host === 'm.youtube.com' ||
        host === 'music.youtube.com' ||
        host === 'youtu.be'
      );
    } catch {
      return false;
    }
  }

  public normalizeUrl(url: string): string {
    const parsed = new URL(url);
    parsed.searchParams.delete('si');
    parsed.searchParams.delete('feature');
    return parsed.toString();
  }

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
    const { title, uploader, entries } = await withYouTubeYtDlpExtraArgs((extraArgs) =>
      this.ytdlp.getPlaylistEntries(url, COLLECTION_MAX_ITEMS, extraArgs)
    );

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
        availableOptions: getStandardYouTubeMediaOptions(),
      })),
    };
  }

  public async fetchMetadata(url: string): Promise<PlatformMetadata> {
    if (YouTubeAdapter.isPlaylistUrl(url)) {
      return this.fetchPlaylistMetadata(url);
    }

    let raw: YtDlpMetadata;
    try {
      raw = await withYouTubeYtDlpExtraArgs((extraArgs) =>
        this.ytdlp.getMetadata(url, extraArgs)
      );
    } catch (err) {
      // Fallback to YouTube oEmbed when yt-dlp metadata extraction is blocked by bot verification
      try {
        const res = await fetch(
          `https://www.youtube.com/oembed?url=${encodeURIComponent(url)}&format=json`,
          { signal: AbortSignal.timeout(3500) }
        );
        if (res.ok) {
          const oembed = (await res.json()) as {
            title?: string;
            author_name?: string;
            thumbnail_url?: string;
          };
          const parsedUrl = new URL(url);
          const videoId =
            parsedUrl.searchParams.get('v') ||
            parsedUrl.pathname.split('/').filter(Boolean).pop() ||
            'yt-media';
          raw = {
            id: videoId,
            title: oembed.title || 'YouTube Video',
            channel: oembed.author_name || 'YouTube Channel',
            thumbnail: oembed.thumbnail_url,
          };
        } else {
          throw err;
        }
      } catch {
        throw err;
      }
    }

    const availableOptions = extractMediaOptionsFromFormats(raw, {
      includeAudio: true,
      fallbackStandardQualities: true,
    });
    const availableSubtitleLangs = extractSubtitleLanguages(raw);

    return {
      platform: this.platformId,
      url,
      title: raw.title || 'YouTube Media',
      artistOrAuthor: raw.channel || raw.uploader || 'YouTube Channel',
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
          availableOptions,
          ...(availableSubtitleLangs.length > 0 ? { availableSubtitleLangs } : {}),
        },
      ],
      raw,
    };
  }

  public async download(request: DownloadRequest): Promise<DownloadResult> {
    const isSubtitles =
      request.format === 'document' &&
      (request.qualityId === 'subtitles' || request.qualityId.startsWith('subtitles:'));
    const requestedSubLang = request.qualityId.startsWith('subtitles:')
      ? request.qualityId.slice('subtitles:'.length)
      : '';
    const subLangs =
      requestedSubLang && isValidSubtitleLang(requestedSubLang)
        ? requestedSubLang
        : 'en.*,fa.*';
    const isAudio = request.format === 'audio';
    const ext = isSubtitles ? 'srt' : isAudio ? 'mp3' : 'mp4';
    const outputTemplate = `${request.outputPath}/%(title).100s-%(id)s.%(ext)s`;

    let formatSelector: string | undefined = request.qualityId;
    if (isSubtitles) {
      formatSelector = undefined;
    } else if (isAudio) {
      formatSelector = 'bestaudio/best';
    } else if (request.qualityId.endsWith('p')) {
      const height = parseInt(request.qualityId, 10);
      if (!isNaN(height)) {
        formatSelector = `bestvideo[height<=${height}]+bestaudio/best[height<=${height}]/best`;
      }
    } else if (request.qualityId === 'best') {
      formatSelector = 'bestvideo+bestaudio/best';
    }

    const downloadedPath = await withYouTubeYtDlpExtraArgs((ytArgs) => {
      const extraArgs: string[] = [...ytArgs];
      if (request.timeRange && !isSubtitles) {
        extraArgs.push('--download-sections', `*${request.timeRange}`);
      }
      if (isSubtitles) {
        extraArgs.push(
          '--write-subs',
          '--write-auto-subs',
          '--skip-download',
          '--sub-format',
          'srt',
          '--sub-langs',
          subLangs
        );
      } else if (isAudio) {
        extraArgs.push(
          '--embed-metadata',
          '--extract-audio',
          '--audio-format',
          'mp3',
          '--audio-quality',
          '0',
          '--embed-thumbnail',
          '--convert-thumbnails',
          'jpg'
        );
      } else {
        extraArgs.push('--embed-metadata', '--merge-output-format', 'mp4');
      }

      return this.ytdlp.downloadMedia({
        url: request.url,
        formatSelector,
        outputTemplate,
        extraArgs,
        onProgress: request.onProgress,
        signal: request.signal,
      });
    });

    const safeName = sanitizeFilename(
      downloadedPath.split(/[/\\\\]/).pop() || `youtube-${request.mediaId}.${ext}`
    );

    return {
      filePath: downloadedPath,
      fileName: safeName,
      fileSizeBytes: 0, // to be populated after probe/stat
      mimeType: isSubtitles ? 'application/x-subrip' : isAudio ? 'audio/mpeg' : 'video/mp4',
      format: request.format,
      title: safeName,
    };
  }
}
