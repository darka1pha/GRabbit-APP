import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const { nativeMock, notifMocks, fsMocks, mockFiles } = vi.hoisted(() => {
  const mockFiles = new Map<string, string>();
  type SharedListener = (e: { text: string }) => void;
  type OutputListener = (e: { processId: string; line: string }) => void;
  const sharedListeners = new Set<SharedListener>();
  const outputListeners = new Set<OutputListener>();

  const nativeMock = {
    sharedListeners,
    outputListeners,
    initialize: vi.fn(async () => '2026.11.20'),
    update: vi.fn(async () => 'ALREADY_UP_TO_DATE' as const),
    execute: vi.fn(async () => ({ exitCode: 0, out: '', err: '' })),
    cancel: vi.fn(() => true),
    ffmpeg: vi.fn(async () => ({ exitCode: 0, err: '' })),
    getInitialSharedText: vi.fn<() => Promise<string | null>>(async () => null),
    addListener: vi.fn((event: string, fn: any) => {
      if (event === 'onSharedText') {
        sharedListeners.add(fn);
        return { remove: () => sharedListeners.delete(fn) };
      }
      outputListeners.add(fn);
      return { remove: () => outputListeners.delete(fn) };
    }),
    emitSharedText(text: string) {
      for (const fn of sharedListeners) fn({ text });
    },
  };

  const notifMocks = {
    setNotificationHandler: vi.fn(),
    getPermissionsAsync: vi.fn().mockResolvedValue({ status: 'granted' }),
    requestPermissionsAsync: vi.fn().mockResolvedValue({ status: 'granted' }),
    setNotificationChannelAsync: vi.fn().mockResolvedValue(undefined),
    scheduleNotificationAsync: vi.fn().mockResolvedValue('notif-id'),
    dismissNotificationAsync: vi.fn().mockResolvedValue(undefined),
    cancelScheduledNotificationAsync: vi.fn().mockResolvedValue(undefined),
    addNotificationResponseReceivedListener: vi.fn().mockReturnValue({ remove: vi.fn() }),
    AndroidImportance: { HIGH: 4 },
  };

  const fsMocks = {
    documentDirectory: 'file:///mock/docs/',
    cacheDirectory: 'file:///mock/cache/',
    EncodingType: { UTF8: 'utf8', Base64: 'base64' },
    getInfoAsync: vi.fn(async (uri: string) => ({
      exists: mockFiles.has(uri),
      size: mockFiles.get(uri)?.length ?? 0,
    })),
    makeDirectoryAsync: vi.fn(async () => undefined),
    writeAsStringAsync: vi.fn(async (uri: string, data: string) => {
      mockFiles.set(uri, data);
    }),
    readAsStringAsync: vi.fn(async (uri: string) => {
      if (!mockFiles.has(uri)) throw new Error(`ENOENT ${uri}`);
      return mockFiles.get(uri)!;
    }),
    readDirectoryAsync: vi.fn(async () => []),
    deleteAsync: vi.fn(async () => undefined),
    copyAsync: vi.fn(async ({ from, to }: { from: string; to: string }) => {
      mockFiles.set(to, mockFiles.get(from) ?? 'audio-data');
    }),
    moveAsync: vi.fn(async ({ from, to }: { from: string; to: string }) => {
      mockFiles.set(to, mockFiles.get(from) ?? '');
      mockFiles.delete(from);
    }),
    createDownloadResumable: vi.fn(() => ({
      downloadAsync: vi.fn().mockResolvedValue({ uri: 'file:///mock/file.bin', status: 200, headers: {} }),
      pauseAsync: vi.fn().mockResolvedValue(undefined),
      resumeAsync: vi.fn().mockResolvedValue({ uri: 'file:///mock/file.bin', status: 200, headers: {} }),
    })),
  };

  return { nativeMock, notifMocks, fsMocks, mockFiles };
});

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: vi.fn(() => nativeMock),
}));

vi.mock('react-native', () => ({
  AppState: { addEventListener: vi.fn().mockReturnValue({ remove: vi.fn() }) },
  Platform: { OS: 'android' },
  NativeModules: {},
}));

vi.mock('expo-linking', () => ({
  parse: vi.fn((raw: string) => ({ queryParams: {}, path: raw })),
  addEventListener: vi.fn().mockReturnValue({ remove: vi.fn() }),
  getInitialURL: vi.fn().mockResolvedValue(null),
}));

vi.mock('expo-notifications', () => notifMocks);
vi.mock('expo-file-system/legacy', () => fsMocks);
vi.mock('expo-media-library', () => ({
  requestPermissionsAsync: vi.fn().mockResolvedValue({ granted: true }),
  saveToLibraryAsync: vi.fn().mockResolvedValue(undefined),
}));

import {
  getInitialSharedText,
  addSharedTextListener,
  __setGrabbitYtDlpMock,
} from '../modules/grabbit-ytdlp';
import { parseIncomingDeepLink } from '../hooks/useShareIntent';
import {
  notificationService,
  ONGOING_DOWNLOAD_NOTIFICATION_ID,
} from '../services/notification-service';
import {
  mobileSettingsManager,
  isPreferredMediaOption,
  pickPreferredMediaOption,
  getDefaultCollectionFormat,
} from '../services/settings-manager';
import { mobileDownloadManager } from '../services/download-manager';
import { mobileRecognizer } from '../services/recognizer';
import type { MediaOption } from '@grabbit/types';

describe('Mobile Improvements', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    __setGrabbitYtDlpMock(nativeMock as any);
    nativeMock.sharedListeners.clear();
    nativeMock.outputListeners.clear();
    await mobileSettingsManager.updateSettings({
      categorySubfolders: true,
      notificationsEnabled: true,
      defaultAudioFormat: 'mp3',
      defaultVideoQuality: '1080p',
      scheduler: { enabled: false, startTime: '02:00', stopTime: '08:00' },
    });
  });

  describe('1. Android Share Sheet (ACTION_SEND) Native Receiver', () => {
    it('reads initial shared text from native module and trims it', async () => {
      nativeMock.getInitialSharedText.mockResolvedValueOnce('  https://youtu.be/dQw4w9WgXcQ  ');
      await expect(getInitialSharedText()).resolves.toBe('https://youtu.be/dQw4w9WgXcQ');

      nativeMock.getInitialSharedText.mockResolvedValueOnce(null);
      await expect(getInitialSharedText()).resolves.toBeNull();
    });

    it('subscribes to onSharedText events and unsubscribes cleanly', () => {
      const received: string[] = [];
      const sub = addSharedTextListener((text) => received.push(text));

      nativeMock.emitSharedText('Check this out https://www.instagram.com/reel/abc123/');
      expect(received).toEqual(['Check this out https://www.instagram.com/reel/abc123/']);

      sub.remove();
      nativeMock.emitSharedText('https://www.tiktok.com/@user/video/999');
      expect(received).toHaveLength(1);
    });

    it('extracts media URLs from raw Android ACTION_SEND text payloads', () => {
      const parsed = parseIncomingDeepLink('Watch this video: https://youtu.be/dQw4w9WgXcQ');
      expect(parsed).toEqual({
        kind: 'url',
        url: 'https://youtu.be/dQw4w9WgXcQ',
      });
    });
  });

  describe('2. On-Device Microphone & Local File Recognition Config', () => {
    it('configures Android mic & foreground service permissions and expo-audio recordAudioAndroid in app.json', () => {
      const appJsonPath = path.resolve(__dirname, '../app.json');
      const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
      const perms: string[] = appJson.expo.android.permissions;

      expect(perms).toContain('android.permission.RECORD_AUDIO');
      expect(perms).toContain('android.permission.FOREGROUND_SERVICE');
      expect(perms).toContain('android.permission.FOREGROUND_SERVICE_DATA_SYNC');

      const expoAudioPlugin = appJson.expo.plugins.find(
        (p: unknown) => Array.isArray(p) && p[0] === 'expo-audio'
      );
      expect(expoAudioPlugin).toBeDefined();
      expect(expoAudioPlugin[1].recordAudioAndroid).toBe(true);
    });

    it('recognizes a local recorded/picked audio file directly via FFmpeg + Shazam without calling yt-dlp', async () => {
      nativeMock.ffmpeg.mockImplementation(async (args: string[]) => {
        if (args.includes('-version')) return { exitCode: 0, err: '' };
        const pcm = new Int16Array(16000 * 15);
        for (let i = 0; i < pcm.length; i++) {
          pcm[i] = Math.round(10000 * Math.sin((2 * Math.PI * 440 * i) / 16000));
        }
        const bytes = new Uint8Array(pcm.buffer);
        let bin = '';
        for (const b of bytes) bin += String.fromCharCode(b);
        mockFiles.set(`file://${args[args.length - 1]}`, btoa(bin));
        return { exitCode: 0, err: '' };
      });

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            matches: [{ id: '42' }],
            track: { title: 'Mic Song', subtitle: 'Local Artist' },
          }),
          { status: 200 }
        )
      );

      try {
        const track = await mobileRecognizer.recognizeFromFile('file:///mock/cache/mic-sample.m4a');
        expect(track?.title).toBe('Mic Song');
        expect(track?.artist).toBe('Local Artist');
        expect(nativeMock.execute).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('3. Persistent Progress Notification on Android', () => {
    it('schedules a sticky ongoing notification with fixed id, throttles rapid updates, and clears cleanly', async () => {
      await notificationService.clearOngoingDownloadNotification();
      vi.clearAllMocks();

      await notificationService.updateOngoingDownloadNotification(
        2,
        'My Video.mp4',
        45,
        '1.5 MB/s',
        true
      );
      expect(notifMocks.scheduleNotificationAsync).toHaveBeenCalledTimes(1);
      expect(notifMocks.scheduleNotificationAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          identifier: ONGOING_DOWNLOAD_NOTIFICATION_ID,
          content: expect.objectContaining({
            title: 'Downloading 2 files (45%)',
            body: 'My Video.mp4 • 1.5 MB/s',
            sticky: true,
            autoDismiss: false,
          }),
          trigger: expect.objectContaining({ channelId: 'grabbit_downloads' }),
        })
      );

      // Immediate non-forced update within throttle window should be skipped
      await notificationService.updateOngoingDownloadNotification(2, 'My Video.mp4', 46, '1.6 MB/s');
      expect(notifMocks.scheduleNotificationAsync).toHaveBeenCalledTimes(1);

      // Clearing dismisses the fixed identifier
      await notificationService.clearOngoingDownloadNotification();
      expect(notifMocks.dismissNotificationAsync).toHaveBeenCalledWith(
        ONGOING_DOWNLOAD_NOTIFICATION_ID
      );
    });
  });

  describe('4. Wired MobileSettings Fields', () => {
    const sampleOptions: MediaOption[] = [
      { format: 'video', qualityId: '2160p', label: '4K', extension: 'mp4' },
      { format: 'video', qualityId: '1080p', label: '1080p', extension: 'mp4' },
      { format: 'video', qualityId: '720p', label: '720p', extension: 'mp4' },
      { format: 'audio', qualityId: 'mp3-320', label: 'MP3 320k', extension: 'mp3' },
      { format: 'audio', qualityId: 'flac', label: 'FLAC', extension: 'flac' },
      { format: 'audio', qualityId: 'm4a', label: 'M4A', extension: 'm4a' },
    ];

    it('selects and highlights preferred video quality and audio format', () => {
      const prefs = { defaultAudioFormat: 'flac' as const, defaultVideoQuality: '720p' };
      expect(pickPreferredMediaOption(sampleOptions, prefs)?.qualityId).toBe('720p');
      expect(isPreferredMediaOption(sampleOptions[2], prefs)).toBe(true);
      expect(isPreferredMediaOption(sampleOptions[4], prefs)).toBe(true);
      expect(isPreferredMediaOption(sampleOptions[0], prefs)).toBe(false);

      // Audio-only options pick preferred audio format
      const audioOnly = sampleOptions.filter((o) => o.format === 'audio');
      expect(pickPreferredMediaOption(audioOnly, prefs)?.qualityId).toBe('flac');

      // Collection format respects defaultAudioFormat and FFmpeg availability
      expect(getDefaultCollectionFormat(prefs, false)).toBe('audio:flac');
      expect(getDefaultCollectionFormat(prefs, true)).toBe('video:720p');
    });

    it('uses category subfolders when categorySubfolders is true and flat baseDir when false', async () => {
      await mobileSettingsManager.updateSettings({ categorySubfolders: true });
      const subId = await mobileDownloadManager.startHttpDownload({
        url: 'https://example.com/archive.zip',
        fileName: 'archive.zip',
        startPaused: true,
      });
      const subTask = mobileDownloadManager.getTask(subId);
      expect(subTask?.localUri).toContain('/grabbit/compressed/');
      expect(fsMocks.makeDirectoryAsync).toHaveBeenCalledWith(
        expect.stringContaining('/grabbit/compressed/'),
        { intermediates: true }
      );

      await mobileSettingsManager.updateSettings({ categorySubfolders: false });
      const flatId = await mobileDownloadManager.startHttpDownload({
        url: 'https://example.com/notes.pdf',
        fileName: 'notes.pdf',
        startPaused: true,
      });
      const flatTask = mobileDownloadManager.getTask(flatId);
      expect(flatTask?.localUri).toMatch(/\/grabbit\/http-[^/]+_notes\.pdf$/);
    });

    it('keeps newly queued tasks queued when outside global scheduler window and starts them when inside', async () => {
      // Pick a 1-hour window guaranteed to NOT include the current local hour
      const now = new Date();
      const outsideStartHour = (now.getHours() + 3) % 24;
      const outsideStopHour = (now.getHours() + 4) % 24;
      const fmt = (h: number) => `${String(h).padStart(2, '0')}:00`;

      await mobileSettingsManager.updateSettings({
        scheduler: {
          enabled: true,
          startTime: fmt(outsideStartHour),
          stopTime: fmt(outsideStopHour),
        },
      });

      const id = await mobileDownloadManager.startHttpDownload({
        url: 'https://example.com/scheduled-file.bin',
        fileName: 'scheduled-file.bin',
      });

      // Because we are outside the schedule window, task must remain queued
      expect(mobileDownloadManager.getTask(id)?.status).toBe('queued');

      // Now update window to include current time and trigger schedule check
      const activeStartHour = now.getHours();
      const activeStopHour = (now.getHours() + 2) % 24;
      await mobileSettingsManager.updateSettings({
        scheduler: {
          enabled: true,
          startTime: fmt(activeStartHour),
          stopTime: fmt(activeStopHour),
        },
      });
      mobileDownloadManager.checkQueueSchedules(new Date());

      await vi.waitFor(() => {
        const status = mobileDownloadManager.getTask(id)?.status;
        expect(status === 'downloading' || status === 'completed').toBe(true);
      });
    });
  });
});
