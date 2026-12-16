import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import type { DownloadItem } from '../shared/types';

export const MEDIA_PREVIEW_SCHEME = 'grabbit-media';

const PREVIEW_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

export interface ResolvedPreviewMedia {
  filePath: string;
  mimeType: string;
  size: number;
}

/**
 * Validates a `grabbit-media://item/<downloadId>` request against completed downloads in DownloadManager
 * so arbitrary local files can never be read through the custom protocol.
 */
export function resolvePreviewMediaItem(
  requestUrl: string,
  getItem: (id: string) => DownloadItem | undefined
): ResolvedPreviewMedia | null {
  if (requestUrl.includes('..')) return null;

  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== `${MEDIA_PREVIEW_SCHEME}:`) return null;
  if (parsed.hostname !== 'item') return null;

  const rawId = parsed.pathname.replace(/^\/+/, '');
  if (!rawId || rawId.includes('/') || rawId.includes('\\')) return null;

  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    return null;
  }

  const item = getItem(id);
  if (!item || item.status !== 'completed' || !item.filePath) return null;
  if (!existsSync(item.filePath)) return null;

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(item.filePath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  const ext = extname(item.filePath).toLowerCase();
  const mimeType = PREVIEW_MIME_BY_EXT[ext];
  if (!mimeType) return null;

  return { filePath: item.filePath, mimeType, size: st.size };
}

/** Handles HTTP Range and full-file streaming for `grabbit-media://` requests. */
export function servePreviewMediaRequest(
  request: Request,
  getItem: (id: string) => DownloadItem | undefined
): Response {
  const resolved = resolvePreviewMediaItem(request.url, getItem);
  if (!resolved) {
    return new Response('Forbidden or not found', { status: 403 });
  }

  const { filePath, mimeType, size } = resolved;
  const rangeHeader = request.headers.get('range');

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
    if (!match) {
      return new Response('Invalid range', {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}` },
      });
    }

    const startStr = match[1];
    const endStr = match[2];
    let start: number;
    let end: number;

    if (startStr === '' && endStr !== '') {
      const suffix = Math.min(size, Number(endStr));
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(startStr);
      end = endStr ? Math.min(size - 1, Number(endStr)) : size - 1;
    }

    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
      return new Response('Range not satisfiable', {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}` },
      });
    }

    const chunkSize = end - start + 1;
    const stream = createReadStream(filePath, { start, end });
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 206,
      headers: {
        'Content-Type': mimeType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(chunkSize),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Cache-Control': 'no-store',
      },
    });
  }

  const stream = createReadStream(filePath);
  return new Response(Readable.toWeb(stream) as ReadableStream, {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(size),
      'Cache-Control': 'no-store',
    },
  });
}
