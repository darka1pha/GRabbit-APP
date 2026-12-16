import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DownloadItem } from '../src/shared/types';

const mockUserData = { value: '' };
const mockAppPath = { value: '' };

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => (name === 'userData' ? mockUserData.value : mockUserData.value),
    getAppPath: () => mockAppPath.value,
  },
  BrowserWindow: vi.fn(),
  session: {
    fromPartition: vi.fn(() => ({
      clearStorageData: vi.fn(async () => undefined),
    })),
  },
}));

import { exportCookiesToNetscape } from '../src/main/media/cookie-capture';
import { extractSubtitleLangs } from '../src/main/media/platforms/youtube';
import { resolvePreviewMediaItem, servePreviewMediaRequest } from '../src/main/media-preview-protocol';
import { findOnPath, resolveAria2, resolveFfmpeg, resolveFfprobe } from '../src/main/paths';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('exportCookiesToNetscape', () => {
  it('formats Electron cookies into standard Netscape HTTP Cookie File format', () => {
    const output = exportCookiesToNetscape([
      {
        name: 'SID',
        value: 'abc123',
        domain: '.youtube.com',
        path: '/',
        secure: true,
        hostOnly: false,
        expirationDate: 1893456000.9,
      } as Electron.Cookie,
      {
        name: 'session_only',
        value: 'xyz',
        domain: 'x.com',
        path: '/i',
        secure: false,
        hostOnly: true,
      } as Electron.Cookie,
      {
        name: 'sub_no_dot',
        value: 'val\twith\nbreaks',
        domain: 'instagram.com',
        path: '/',
        secure: true,
        hostOnly: false,
        expirationDate: 1900000000,
      } as Electron.Cookie,
      {
        name: '',
        value: 'ignored',
        domain: '.youtube.com',
      } as Electron.Cookie,
    ]);

    const lines = output.trim().split('\n');
    expect(lines[0]).toBe('# Netscape HTTP Cookie File');
    expect(lines).toContain('.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tabc123');
    expect(lines).toContain('x.com\tFALSE\t/i\tFALSE\t0\tsession_only\txyz');
    expect(lines).toContain('.instagram.com\tTRUE\t/\tTRUE\t1900000000\tsub_no_dot\tvalwithbreaks');
    expect(lines.some((l) => l.includes('ignored'))).toBe(false);
  });
});

describe('extractSubtitleLangs', () => {
  it('prioritizes manual subtitles and common languages, deduplicates, filters live_chat, and caps list', () => {
    const autoCaptions: Record<string, unknown[]> = {
      live_chat: [{}],
      en: [{}],
      ja: [{}],
      sv: [{}],
      'en-orig': [{}],
    };
    for (let i = 0; i < 30; i++) {
      const a = String.fromCharCode(97 + (i % 26));
      const b = String.fromCharCode(97 + ((i * 7 + 3) % 26));
      autoCaptions[`${a}${b}`] = [{}];
    }

    const langs = extractSubtitleLangs({
      subtitles: {
        live_chat: [{}],
        de: [{}],
        fa: [{}],
        en: [{}],
        'en-US': [{}],
        zz: [{}],
      },
      automatic_captions: autoCaptions,
    });

    expect(langs).not.toContain('live_chat');
    // Manual priority langs first: en, en-US, fa, de, then manual non-priority zz
    expect(langs.slice(0, 5)).toEqual(['en', 'en-US', 'fa', 'de', 'zz']);
    // Deduplicated (en only once)
    expect(langs.filter((l) => l.toLowerCase() === 'en')).toHaveLength(1);
    // Includes auto-caption priority lang ja
    expect(langs).toContain('ja');
    // Capped at 24 entries
    expect(langs.length).toBeLessThanOrEqual(24);
  });

  it('returns empty array when no subtitle metadata exists', () => {
    expect(extractSubtitleLangs({ id: 'abc', title: 'No subs' })).toEqual([]);
  });
});

describe('In-app binary path resolution', () => {
  it('prefers userData/bin for ffmpeg, ffprobe, and aria2c, and searches PATH', () => {
    const root = makeTempDir('grabbit-paths-');
    const userData = join(root, 'userData');
    const appDir = join(root, 'app');
    const userBin = join(userData, 'bin');
    const pathBin = join(root, 'sysbin');
    mkdirSync(userBin, { recursive: true });
    mkdirSync(appDir, { recursive: true });
    mkdirSync(pathBin, { recursive: true });

    mockUserData.value = userData;
    mockAppPath.value = appDir;

    const exe = process.platform === 'win32' ? '.exe' : '';
    const userFfmpeg = join(userBin, `ffmpeg${exe}`);
    const userFfprobe = join(userBin, `ffprobe${exe}`);
    const userAria2 = join(userBin, `aria2c${exe}`);
    writeFileSync(userFfmpeg, 'stub');
    writeFileSync(userFfprobe, 'stub');
    writeFileSync(userAria2, 'stub');

    expect(resolveFfmpeg()).toBe(userFfmpeg);
    expect(resolveFfprobe()).toBe(userFfprobe);
    expect(resolveAria2()).toBe(userAria2);

    const pathTool = join(pathBin, `custom-tool${exe}`);
    writeFileSync(pathTool, 'stub');
    expect(findOnPath(`custom-tool${exe}`, pathBin)).toBe(pathTool);
    expect(findOnPath(`missing-tool${exe}`, pathBin)).toBeNull();
  });
});

describe('Built-in media preview protocol & helpers', () => {
  function makeItem(overrides: Partial<DownloadItem>): DownloadItem {
    return {
      id: 'dl-1',
      kind: 'media',
      url: 'https://example.com/video.mp4',
      fileName: 'video.mp4',
      directory: '',
      filePath: '',
      category: 'video',
      status: 'completed',
      totalBytes: 100,
      receivedBytes: 100,
      speed: 0,
      eta: null,
      resumable: true,
      connections: 1,
      activeConnections: 0,
      retries: 0,
      createdAt: Date.now(),
      ...overrides,
    };
  }

  it('validates completed media items and rejects arbitrary paths or non-media files', async () => {
    const dir = makeTempDir('grabbit-preview-');
    const mp4Path = join(dir, 'sample.mp4');
    const txtPath = join(dir, 'notes.txt');
    writeFileSync(mp4Path, '0123456789abcdef');
    writeFileSync(txtPath, 'secret text');

    const items = new Map<string, DownloadItem>([
      ['vid-1', makeItem({ id: 'vid-1', filePath: mp4Path, fileName: 'sample.mp4' })],
      ['txt-1', makeItem({ id: 'txt-1', filePath: txtPath, fileName: 'notes.txt', category: 'documents' })],
      ['wip-1', makeItem({ id: 'wip-1', filePath: mp4Path, status: 'downloading' })],
    ]);
    const getItem = (id: string) => items.get(id);

    // Reject invalid schemes, traversal, non-media, incomplete, unknown IDs
    expect(resolvePreviewMediaItem('file:///C:/Windows/win.ini', getItem)).toBeNull();
    expect(resolvePreviewMediaItem('grabbit-media://other/vid-1', getItem)).toBeNull();
    expect(resolvePreviewMediaItem('grabbit-media://item/../vid-1', getItem)).toBeNull();
    expect(resolvePreviewMediaItem('grabbit-media://item/unknown', getItem)).toBeNull();
    expect(resolvePreviewMediaItem('grabbit-media://item/txt-1', getItem)).toBeNull();
    expect(resolvePreviewMediaItem('grabbit-media://item/wip-1', getItem)).toBeNull();

    // Accept valid completed media item
    const resolved = resolvePreviewMediaItem('grabbit-media://item/vid-1', getItem);
    expect(resolved).toEqual({ filePath: mp4Path, mimeType: 'video/mp4', size: 16 });

    // Full response (200)
    const fullRes = servePreviewMediaRequest(new Request('grabbit-media://item/vid-1'), getItem);
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get('content-type')).toBe('video/mp4');
    expect(fullRes.headers.get('accept-ranges')).toBe('bytes');
    expect(await fullRes.text()).toBe('0123456789abcdef');

    // Partial Range response (206)
    const rangeRes = servePreviewMediaRequest(
      new Request('grabbit-media://item/vid-1', { headers: { Range: 'bytes=4-9' } }),
      getItem
    );
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get('content-range')).toBe('bytes 4-9/16');
    expect(await rangeRes.text()).toBe('456789');

    // Forbidden response (403) for unknown ID
    const badRes = servePreviewMediaRequest(new Request('grabbit-media://item/unknown'), getItem);
    expect(badRes.status).toBe(403);
  });
});
