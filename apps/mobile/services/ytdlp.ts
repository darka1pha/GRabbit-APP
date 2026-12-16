import * as FileSystem from 'expo-file-system/legacy';
import type { MediaFormat, MediaOption, PlatformId, PlatformMetadata } from '@grabbit/types';
import { audioOptions, standardMediaOptions } from '@grabbit/core';
import {
  PROGRESS_MARK,
  classifyYtDlpStderr,
  lastErrorLine,
  parseFlatEntries,
  parseMetadataOutput,
  parsePlaylistHeader,
  parseProgressLine,
  type YtDlpByteProgress,
} from '@grabbit/core/media/ytdlp';
import { buildFormatArgs, downloadArgs, extractMediaOptionsFromFormats } from '@grabbit/core/media/ytdlp-options';
import { s16leToSamples } from '@grabbit/core/media/shazam-signature';
import { base64ToBytes } from '@grabbit/utils';
import { getGrabbitYtDlp, type GrabbitYtDlpNative } from '../modules/grabbit-ytdlp';

/**
 * yt-dlp and FFmpeg running on the phone itself (Android), so resolving, downloading, merging and
 * song recognition all work without the desktop app. Everything here throws when the native
 * module is missing; check `isAvailable()` first and fall back otherwise.
 */

/** Playlist-like pages are listed flat instead of resolved item by item. */
const COLLECTION_LIMIT = 500;
const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export class YtDlpError extends Error {
  constructor(
    message: string,
    public readonly kind: ReturnType<typeof classifyYtDlpStderr> | 'canceled'
  ) {
    super(message);
    this.name = 'YtDlpError';
  }
}

/** file:// URI to a plain filesystem path, which is what yt-dlp and FFmpeg expect. */
export function uriToPath(uri: string): string {
  const path = uri.replace(/^file:\/\//, '');
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

export function pathToUri(path: string): string {
  return path.startsWith('file://') ? path : `file://${encodeURI(path)}`;
}

export function isCollectionUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\.|^music\./, '');
    if (host === 'youtube.com') return u.pathname === '/playlist' && u.searchParams.has('list');
    if (host === 'soundcloud.com') return /\/sets\//.test(u.pathname);
    return false;
  } catch {
    return false;
  }
}

/** A friendly message for a failed yt-dlp run. */
function errorFromStderr(stderr: string): YtDlpError {
  const kind = classifyYtDlpStderr(stderr);
  const detail = lastErrorLine(stderr);
  const message =
    kind === 'drm'
      ? 'This media is DRM protected and cannot be downloaded.'
      : kind === 'auth-required' || kind === 'cookies-required'
        ? `This media needs a signed-in account: ${detail}`
        : kind === 'unsupported-url'
          ? 'This link is not supported.'
          : kind === 'unavailable'
            ? `This media is unavailable: ${detail}`
            : detail;
  return new YtDlpError(message, kind);
}

class OnDeviceYtDlp {
  private initPromise: Promise<string> | null = null;
  private runCounter = 0;
  /** Whether the bundled FFmpeg starts on this device; unknown until ready() resolved. */
  private ffmpegWorks: boolean | null = null;

  private native(): GrabbitYtDlpNative {
    const mod = getGrabbitYtDlp();
    if (!mod) throw new YtDlpError('On-device yt-dlp is not available on this device', 'other');
    return mod;
  }

  /** True on Android builds that include the native module. */
  isAvailable(): boolean {
    return getGrabbitYtDlp() !== null;
  }

  /** Unpacks the runtime once (slow only on first launch) and keeps yt-dlp updated in the background. */
  ready(): Promise<string> {
    if (!this.initPromise) {
      this.initPromise = this.native()
        .initialize()
        .then(async (version) => {
          this.ffmpegWorks = await this.probeFfmpeg();
          void this.updateIfDue();
          return version;
        })
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }
    return this.initPromise;
  }

  /**
   * The published FFmpeg package does not start everywhere: on devices with 16 KB memory pages
   * some of its bundled libraries cannot be loaded (yausername/youtubedl-android#365). Check once,
   * so downloads can avoid FFmpeg there instead of failing at the merge step.
   */
  private async probeFfmpeg(): Promise<boolean> {
    try {
      const res = await this.native().ffmpeg(['-hide_banner', '-version']);
      if (res.exitCode === 0) return true;
      console.warn('Bundled FFmpeg does not start on this device; downloading without it:', res.err);
      return false;
    } catch (err) {
      console.warn('Bundled FFmpeg does not start on this device; downloading without it:', err);
      return false;
    }
  }

  /**
   * Whether FFmpeg (merging, conversion, audio decoding for recognition) works here. Only
   * meaningful after ready(); before that it answers true.
   */
  hasFfmpeg(): boolean {
    return this.ffmpegWorks !== false;
  }

  /** Sites change often, so yt-dlp checks for a new release at most once a day. */
  private async updateIfDue(): Promise<void> {
    const stampUri = `${FileSystem.documentDirectory || FileSystem.cacheDirectory}grabbit_ytdlp_update.json`;
    try {
      const info = await FileSystem.getInfoAsync(stampUri);
      if (info.exists) {
        const { checkedAt } = JSON.parse(await FileSystem.readAsStringAsync(stampUri)) as { checkedAt?: number };
        if (checkedAt && Date.now() - checkedAt < UPDATE_INTERVAL_MS) return;
      }
      await this.native().update('stable');
      await FileSystem.writeAsStringAsync(stampUri, JSON.stringify({ checkedAt: Date.now() }));
    } catch (err) {
      console.warn('yt-dlp self-update skipped:', err);
    }
  }

  /** Runs yt-dlp. `onLine` receives each output line; aborting `signal` stops the process. */
  async run(
    url: string,
    args: string[],
    options: { onLine?: (line: string) => void; signal?: AbortSignal; processId?: string } = {}
  ): Promise<string> {
    await this.ready();
    const mod = this.native();
    const processId = options.processId ?? `ytdlp-${Date.now()}-${++this.runCounter}`;
    if (options.signal?.aborted) throw new YtDlpError('Canceled', 'canceled');

    const sub = options.onLine
      ? mod.addListener('onOutput', (e) => {
          if (e.processId === processId) options.onLine?.(e.line);
        })
      : null;
    const onAbort = () => mod.cancel(processId);
    options.signal?.addEventListener('abort', onAbort);
    try {
      const res = await mod.execute(processId, url, args);
      if (res.exitCode !== 0) throw errorFromStderr(res.err || res.out);
      return res.out;
    } catch (err: any) {
      if (err instanceof YtDlpError) throw err;
      if (err?.code === 'ERR_CANCELED' || options.signal?.aborted) throw new YtDlpError('Canceled', 'canceled');
      throw errorFromStderr(String(err?.message || err));
    } finally {
      sub?.remove();
      options.signal?.removeEventListener('abort', onAbort);
    }
  }

  /** Title, thumbnail and the real quality list, the same way the desktop builds it. */
  async resolveMetadata(url: string, platform: PlatformId, signal?: AbortSignal): Promise<PlatformMetadata> {
    if (isCollectionUrl(url)) return this.resolveCollection(url, platform, signal);

    const out = await this.run(url, ['--dump-json', '--no-playlist', '--no-warnings'], { signal });
    const raw = parseMetadataOutput(out);
    const audioOnly = platform === 'soundcloud';
    const withoutFfmpeg = !this.hasFfmpeg();
    const availableOptions: MediaOption[] = audioOnly
      ? audioOptions(raw.filesize || raw.filesize_approx).filter((o) => !withoutFfmpeg || o.isOriginalQuality)
      : extractMediaOptionsFromFormats(raw, { includeAudio: true, fallbackStandardQualities: false, withoutFfmpeg });
    const title = raw.title || 'Media';
    const author = raw.uploader || raw.channel;
    const resolvedUrl = raw.webpage_url || url;
    return {
      platform,
      url: resolvedUrl,
      title,
      artistOrAuthor: author,
      durationSeconds: raw.duration,
      thumbnailUrl: raw.thumbnail,
      isAuthorized: true,
      items: [
        {
          id: raw.id || `${platform}-media`,
          title,
          uploader: author,
          durationSeconds: raw.duration,
          thumbnailUrl: raw.thumbnail,
          platform,
          url: resolvedUrl,
          isDownloadable: !raw.is_live,
          unavailableReason: raw.is_live ? 'Live streams cannot be downloaded' : undefined,
          availableOptions,
        },
      ],
    };
  }

  /**
   * Resolves a direct playable stream URL using `yt-dlp -g -f <selector>` for in-app preview.
   * Always requests a single progressive/audio stream (`withoutFfmpeg: true`) so the player
   * receives one playable URL rather than separate video+audio manifests.
   */
  async getDirectStreamUrl(
    url: string,
    option: Pick<MediaOption, 'format' | 'qualityId'>,
    signal?: AbortSignal
  ): Promise<string> {
    await this.ready();
    const { formatSelector } = buildFormatArgs({
      format: option.format,
      qualityId: option.qualityId,
      withoutFfmpeg: true,
    });
    const out = await this.run(
      url,
      ['-g', '--no-playlist', '--no-warnings', '-f', formatSelector],
      { signal }
    );
    const streamUrl = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^https?:\/\//i.test(line));
    if (!streamUrl) {
      throw new YtDlpError('Could not extract a direct playable stream URL', 'unavailable');
    }
    return streamUrl;
  }

  private async resolveCollection(url: string, platform: PlatformId, signal?: AbortSignal): Promise<PlatformMetadata> {
    const out = await this.run(
      url,
      ['--dump-json', '--flat-playlist', '--yes-playlist', '--no-warnings', '--playlist-end', String(COLLECTION_LIMIT)],
      { signal }
    );
    const header = parsePlaylistHeader(out);
    const entries = parseFlatEntries(out);
    const withoutFfmpeg = !this.hasFfmpeg();
    const options = (platform === 'soundcloud' ? audioOptions() : standardMediaOptions()).filter(
      // Without FFmpeg: original audio, and video up to 720p (where sites still offer files with sound)
      (o) => !withoutFfmpeg || o.isOriginalQuality || (o.format === 'video' && parseInt(o.qualityId, 10) <= 720)
    );
    return {
      platform,
      url,
      title: header.title || 'Playlist',
      artistOrAuthor: header.uploader,
      thumbnailUrl: entries[0]?.thumbnail,
      isCollection: true,
      truncated: entries.length >= COLLECTION_LIMIT,
      isAuthorized: true,
      items: entries.map((e) => ({
        id: e.id,
        title: e.title,
        uploader: e.channel,
        durationSeconds: e.duration,
        thumbnailUrl: e.thumbnail,
        platform,
        url: e.url,
        isDownloadable: true,
        availableOptions: options,
      })),
    };
  }

  /**
   * Downloads one item into `workDir` (resumable: a later call with the same folder continues the
   * .part files) and returns the final file's path. Video and audio streams are merged on device.
   */
  async download(options: {
    url: string;
    platform: PlatformId;
    format: MediaFormat;
    qualityId: string;
    title?: string;
    author?: string;
    workDir: string;
    processId: string;
    speedLimitBytesPerSec?: number;
    onProgress?: (p: YtDlpByteProgress) => void;
    onStage?: (stage: string) => void;
    signal?: AbortSignal;
  }): Promise<string> {
    const workDirUri = pathToUri(options.workDir.endsWith('/') ? options.workDir : `${options.workDir}/`);
    await FileSystem.makeDirectoryAsync(workDirUri, { intermediates: true }).catch(() => {});
    const dir = uriToPath(workDirUri);
    const pathFile = `${dir}.grabbit-filepath.txt`;

    await this.ready();
    const { formatSelector, args } = buildFormatArgs({
      format: options.format,
      qualityId: options.qualityId,
      speedLimitBytesPerSec: options.speedLimitBytesPerSec,
      withoutFfmpeg: !this.hasFfmpeg(),
    });

    // Spotify audio is DRM protected; like the desktop, download the matching YouTube audio
    const target =
      options.platform === 'spotify' && options.title
        ? `ytsearch1:${options.author ? `${options.author} - ` : ''}${options.title}`
        : options.url;

    await this.run(
      target,
      downloadArgs({
        formatSelector,
        outputTemplate: `${dir}media.%(ext)s`,
        pathFile,
        progressMark: PROGRESS_MARK,
        extraArgs: args,
      }),
      {
        processId: options.processId,
        signal: options.signal,
        onLine: (line) => {
          const progress = parseProgressLine(line);
          if (progress) {
            options.onProgress?.(progress);
            return;
          }
          const stage = /^\[(Merger|ExtractAudio|VideoConvertor|FixupM3u8|FixupM4a|EmbedThumbnail|Metadata)\]/.exec(line.trim());
          if (stage) options.onStage?.(stage[1]);
        },
      }
    );

    try {
      const printed = (await FileSystem.readAsStringAsync(pathToUri(pathFile)))
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .pop();
      if (printed && (await FileSystem.getInfoAsync(pathToUri(printed))).exists) return printed;
    } catch {
      // Fall back to looking in the folder
    }
    const files = (await FileSystem.readDirectoryAsync(workDirUri)).filter(
      (f) => !f.startsWith('.') && !/\.(part|ytdl|jpg|webp|png|vtt|srt)$/i.test(f)
    );
    if (files.length > 0) return `${dir}${files[0]}`;
    throw new YtDlpError('yt-dlp finished but the downloaded file could not be found', 'other');
  }

  /**
   * Decodes part of a file or link to 16 kHz mono PCM for song recognition. Links are fetched with
   * yt-dlp (first 90 s of the worst audio stream), files are read directly.
   */
  async extractPcm(
    source: { url: string } | { fileUri: string },
    options: { startSeconds?: number; durationSeconds?: number; signal?: AbortSignal } = {}
  ): Promise<Int16Array> {
    await this.ready();
    if (!this.hasFfmpeg()) throw new YtDlpError('FFmpeg does not work on this device, so audio cannot be decoded', 'other');
    const tmpUri = `${FileSystem.cacheDirectory}recognize-${Date.now()}/`;
    await FileSystem.makeDirectoryAsync(tmpUri, { intermediates: true });
    const tmp = uriToPath(tmpUri);
    try {
      let input: string;
      if ('url' in source) {
        input = await this.downloadClip(source.url, `${tmp}clip/`, options.signal);
      } else {
        input = uriToPath(source.fileUri);
      }

      const rawPath = `${tmp}sample.pcm`;
      const ffmpegArgs = [
        '-y',
        '-ss',
        String(Math.max(0, Math.floor(options.startSeconds ?? 0))),
        '-t',
        String(options.durationSeconds ?? 20),
        '-i',
        input,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-f',
        's16le',
        rawPath,
      ];
      const mod = this.native();
      const ffmpegProcessId = `ffmpeg-${Date.now()}-${++this.runCounter}`;
      const onAbort = () => mod.cancel(ffmpegProcessId);
      if (options.signal?.aborted) throw new YtDlpError('Canceled', 'canceled');
      options.signal?.addEventListener('abort', onAbort);
      let res: { exitCode: number; err: string };
      try {
        res = mod.ffmpegWithId
          ? await mod.ffmpegWithId(ffmpegProcessId, ffmpegArgs)
          : await mod.ffmpeg(ffmpegArgs);
      } catch (err: any) {
        if (err?.code === 'ERR_CANCELED' || options.signal?.aborted) {
          throw new YtDlpError('Canceled', 'canceled');
        }
        throw err;
      } finally {
        options.signal?.removeEventListener('abort', onAbort);
      }
      if (res.exitCode !== 0) throw new YtDlpError(`Could not decode audio: ${res.err.split('\n').pop()}`, 'other');
      const b64 = await FileSystem.readAsStringAsync(pathToUri(rawPath), { encoding: FileSystem.EncodingType.Base64 });
      return s16leToSamples(base64ToBytes(b64));
    } finally {
      FileSystem.deleteAsync(tmpUri, { idempotent: true }).catch(() => {});
    }
  }

  /** First 90 seconds of the smallest stream, for recognition. */
  private async downloadClip(url: string, workDir: string, signal?: AbortSignal): Promise<string> {
    const workDirUri = pathToUri(workDir);
    await FileSystem.makeDirectoryAsync(workDirUri, { intermediates: true }).catch(() => {});
    await this.run(
      url,
      ['--no-playlist', '--no-warnings', '-f', 'worstaudio/bestaudio/worst/best', '--download-sections', '*0-90', '-o', `${workDir}clip.%(ext)s`],
      { signal }
    );
    const files = (await FileSystem.readDirectoryAsync(workDirUri)).filter((f) => f.startsWith('clip.') && !f.endsWith('.part'));
    if (files.length === 0) throw new YtDlpError('Could not fetch audio from this link', 'unavailable');
    return `${workDir}${files[0]}`;
  }
}

export const onDeviceYtDlp = new OnDeviceYtDlp();
