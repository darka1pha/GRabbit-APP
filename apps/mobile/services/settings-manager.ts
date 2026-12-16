import * as FileSystem from 'expo-file-system/legacy';
import type { DeepPartial, MediaOption } from '@grabbit/types';

export interface MobileSettings {
  theme: 'system' | 'light' | 'dark';
  language: 'en' | 'fa';
  maxConcurrent: number;
  defaultConnections: number;
  globalSpeedLimitKBps: number;
  categorySubfolders: boolean;
  autoSaveToLibrary: boolean;
  notificationsEnabled: boolean;
  hapticsEnabled: boolean;
  defaultAudioFormat: 'mp3' | 'm4a' | 'flac';
  defaultVideoQuality: string;
  desktopBridge: {
    enabled: boolean;
    host: string;
    port: number;
    token: string;
  };
  scheduler: {
    enabled: boolean;
    startTime: string;
    stopTime: string;
  };
}

const DEFAULT_SETTINGS: MobileSettings = {
  theme: 'dark',
  language: 'en',
  maxConcurrent: 2,
  defaultConnections: 4,
  globalSpeedLimitKBps: 0,
  categorySubfolders: true,
  autoSaveToLibrary: false,
  notificationsEnabled: true,
  hapticsEnabled: true,
  defaultAudioFormat: 'mp3',
  defaultVideoQuality: '1080p',
  desktopBridge: {
    enabled: false,
    host: '192.168.1.100',
    port: 31542,
    token: '',
  },
  scheduler: {
    enabled: false,
    startTime: '02:00',
    stopTime: '08:00',
  },
};

type SettingsListener = (settings: MobileSettings) => void;

class MobileSettingsManager {
  private settings: MobileSettings = { ...DEFAULT_SETTINGS };
  private listeners: Set<SettingsListener> = new Set();
  private loaded = false;

  private getFilePath(): string {
    return `${FileSystem.documentDirectory || FileSystem.cacheDirectory}grabbit_settings.json`;
  }

  async loadSettings(): Promise<MobileSettings> {
    if (this.loaded) return this.settings;
    try {
      const path = this.getFilePath();
      const info = await FileSystem.getInfoAsync(path);
      if (info.exists) {
        const raw = await FileSystem.readAsStringAsync(path);
        const parsed = JSON.parse(raw);
        this.settings = {
          ...DEFAULT_SETTINGS,
          ...parsed,
          notificationsEnabled: parsed.notificationsEnabled ?? DEFAULT_SETTINGS.notificationsEnabled,
          hapticsEnabled: parsed.hapticsEnabled ?? DEFAULT_SETTINGS.hapticsEnabled,
          desktopBridge: { ...DEFAULT_SETTINGS.desktopBridge, ...(parsed.desktopBridge || {}) },
          scheduler: { ...DEFAULT_SETTINGS.scheduler, ...(parsed.scheduler || {}) },
        };
      }
    } catch (err) {
      console.warn('Failed to load mobile settings:', err);
    }
    this.loaded = true;
    this.notify();
    return this.settings;
  }

  getSettings(): MobileSettings {
    return this.settings;
  }

  async updateSettings(patch: DeepPartial<MobileSettings>): Promise<MobileSettings> {
    this.settings = {
      ...this.settings,
      ...patch,
      desktopBridge: patch.desktopBridge
        ? { ...this.settings.desktopBridge, ...patch.desktopBridge }
        : this.settings.desktopBridge,
      scheduler: patch.scheduler
        ? { ...this.settings.scheduler, ...patch.scheduler }
        : this.settings.scheduler,
    } as MobileSettings;

    this.notify();
    await this.persist();
    return this.settings;
  }

  private async persist() {
    try {
      const path = this.getFilePath();
      await FileSystem.writeAsStringAsync(path, JSON.stringify(this.settings, null, 2));
    } catch (err) {
      console.warn('Failed to persist mobile settings:', err);
    }
  }

  subscribe(listener: SettingsListener): () => void {
    this.listeners.add(listener);
    listener(this.settings);
    return () => this.listeners.delete(listener);
  }

  private notify() {
    for (const listener of this.listeners) {
      listener(this.settings);
    }
  }
}

export const mobileSettingsManager = new MobileSettingsManager();

export type FormatPreferenceSettings = Pick<MobileSettings, 'defaultAudioFormat' | 'defaultVideoQuality'>;

/** Returns true if a MediaOption matches the user's preferred audio format or video quality. */
export function isPreferredMediaOption(opt: MediaOption, prefs: FormatPreferenceSettings): boolean {
  if (opt.format === 'video') {
    return opt.qualityId.toLowerCase() === prefs.defaultVideoQuality.toLowerCase();
  }
  const target = prefs.defaultAudioFormat.toLowerCase();
  return opt.extension.toLowerCase() === target || opt.qualityId.toLowerCase().startsWith(target);
}

/** Picks the user's preferred MediaOption from a resolved item's available options. */
export function pickPreferredMediaOption(
  options: MediaOption[],
  prefs: FormatPreferenceSettings
): MediaOption | null {
  if (options.length === 0) return null;

  const hasVideo = options.some((o) => o.format === 'video');
  if (hasVideo) {
    const preferredVideo = options.find(
      (o) => o.format === 'video' && o.qualityId.toLowerCase() === prefs.defaultVideoQuality.toLowerCase()
    );
    if (preferredVideo) return preferredVideo;
  }

  const targetAudio = prefs.defaultAudioFormat.toLowerCase();
  const preferredAudio = options.find(
    (o) =>
      o.format === 'audio' &&
      (o.extension.toLowerCase() === targetAudio || o.qualityId.toLowerCase().startsWith(targetAudio))
  );
  if (preferredAudio) return preferredAudio;

  return options[0];
}

/** Resolves the default collection batch format (`audio:mp3`, `video:1080p`, etc.) from user settings. */
export function getDefaultCollectionFormat(
  prefs: FormatPreferenceSettings,
  withoutFfmpeg: boolean
): string {
  const allowed = withoutFfmpeg
    ? ['audio:m4a', 'video:720p']
    : ['audio:mp3', 'audio:m4a', 'audio:flac', 'video:2160p', 'video:1080p', 'video:720p', 'video:480p'];

  const audioCandidate = `audio:${prefs.defaultAudioFormat}`;
  if (allowed.includes(audioCandidate)) return audioCandidate;

  const videoCandidate = `video:${prefs.defaultVideoQuality}`;
  if (allowed.includes(videoCandidate)) return videoCandidate;

  return allowed[0];
}

