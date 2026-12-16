import { describe, expect, it } from 'vitest';
import type { DownloadItem } from '../../src/shared/types';
import { isAudioPreview, isPreviewableMedia, previewUrlForItem } from '../../src/renderer/src/components/MediaPreviewModal';

function makeItem(overrides: Partial<DownloadItem>): DownloadItem {
  return {
    id: 'dl-1',
    kind: 'media',
    url: 'https://example.com/video.mp4',
    fileName: 'video.mp4',
    directory: 'C:\\dl',
    filePath: 'C:\\dl\\video.mp4',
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

describe('MediaPreviewModal helpers', () => {
  it('identifies previewable audio and video downloads and formats grabbit-media URLs', () => {
    const mp4 = makeItem({ filePath: 'C:\\dl\\clip.mp4', fileName: 'clip.mp4', category: 'video' });
    const mp3 = makeItem({ filePath: 'C:\\dl\\song.mp3', fileName: 'song.mp3', category: 'music' });
    const zip = makeItem({ filePath: 'C:\\dl\\pack.zip', fileName: 'pack.zip', category: 'compressed' });
    const active = makeItem({ filePath: 'C:\\dl\\clip.mp4', status: 'downloading' });

    expect(isPreviewableMedia(mp4)).toBe(true);
    expect(isAudioPreview(mp4)).toBe(false);

    expect(isPreviewableMedia(mp3)).toBe(true);
    expect(isAudioPreview(mp3)).toBe(true);

    expect(isPreviewableMedia(zip)).toBe(false);
    expect(isPreviewableMedia(active)).toBe(false);
    expect(previewUrlForItem('dl 1')).toBe('grabbit-media://item/dl%201');
  });
});
