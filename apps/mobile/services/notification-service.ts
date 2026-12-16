import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { mobileSettingsManager } from './settings-manager';
import { createTranslator, formatBytes } from '@grabbit/utils';
import type { MobileDownloadTask } from './download-manager';

// Safe handler setup
try {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      // shouldShowAlert was split into banner (heads-up) and list (notification shade)
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
} catch {
  // Not available in non-standard runtimes / tests
}

export const ONGOING_DOWNLOAD_NOTIFICATION_ID = 'grabbit-active-download';
const ONGOING_UPDATE_THROTTLE_MS = 1000;

class NotificationService {
  private initialized = false;
  private channelId = 'grabbit_downloads';
  private lastOngoingUpdateAt = 0;
  private hasOngoingNotification = false;

  async init(): Promise<boolean> {
    if (this.initialized || Platform.OS === 'web') return this.initialized;
    try {
      const { status: existingStatus } = await Notifications.getPermissionsAsync();
      let finalStatus = existingStatus;
      if (existingStatus !== 'granted') {
        const { status } = await Notifications.requestPermissionsAsync();
        finalStatus = status;
      }

      if (finalStatus !== 'granted') {
        return false;
      }

      if (Platform.OS === 'android') {
        await Notifications.setNotificationChannelAsync(this.channelId, {
          name: 'Downloads',
          importance: Notifications.AndroidImportance.HIGH,
          vibrationPattern: [0, 250, 250, 250],
          lightColor: '#6366f1',
          showBadge: true,
        });
      }

      this.initialized = true;
      return true;
    } catch {
      return false;
    }
  }

  async notifyDownloadCompleted(task: MobileDownloadTask) {
    const settings = mobileSettingsManager.getSettings();
    if (!settings.notificationsEnabled) return;

    try {
      await this.init();
      const t = createTranslator(settings.language || 'en');
      const sizeStr = task.totalBytes > 0 ? ` (${formatBytes(task.totalBytes, settings.language)})` : '';
      await Notifications.scheduleNotificationAsync({
        content: {
          title: t('mobile.notifCompleted'),
          body: `${task.fileName}${sizeStr}`,
          data: { taskId: task.id, localUri: task.localUri, action: 'open_item' },
          sound: true,
        },
        trigger: Platform.OS === 'android' ? ({ channelId: this.channelId } as any) : null,
      });
    } catch (err) {
      console.warn('Failed to schedule completion notification:', err);
    }
  }

  async notifyDownloadFailed(task: MobileDownloadTask, errorMessage: string) {
    const settings = mobileSettingsManager.getSettings();
    if (!settings.notificationsEnabled) return;

    try {
      await this.init();
      const t = createTranslator(settings.language || 'en');
      await Notifications.scheduleNotificationAsync({
        content: {
          title: t('mobile.notifFailed'),
          body: `${task.fileName}: ${errorMessage}`,
          data: { taskId: task.id, action: 'view_error' },
          sound: true,
        },
        trigger: Platform.OS === 'android' ? ({ channelId: this.channelId } as any) : null,
      });
    } catch (err) {
      console.warn('Failed to schedule failure notification:', err);
    }
  }

  async updateOngoingDownloadNotification(
    activeCount: number,
    title: string,
    progressPct: number,
    speedText?: string,
    force = false
  ) {
    if (Platform.OS !== 'android') return;

    const settings = mobileSettingsManager.getSettings();
    if (!settings.notificationsEnabled || activeCount <= 0) {
      if (this.hasOngoingNotification) {
        await this.clearOngoingDownloadNotification();
      }
      return;
    }

    const now = Date.now();
    if (!force && this.hasOngoingNotification && now - this.lastOngoingUpdateAt < ONGOING_UPDATE_THROTTLE_MS) {
      return;
    }
    this.lastOngoingUpdateAt = now;

    try {
      await this.init();
      const pct = Math.round(Math.max(0, Math.min(100, progressPct)));
      const notifTitle =
        activeCount > 1
          ? `Downloading ${activeCount} files (${pct}%)`
          : `Downloading (${pct}%)`;
      const notifBody = speedText ? `${title} • ${speedText}` : title;

      await Notifications.scheduleNotificationAsync({
        identifier: ONGOING_DOWNLOAD_NOTIFICATION_ID,
        content: {
          title: notifTitle,
          body: notifBody,
          data: { action: 'open_downloads' },
          sticky: true,
          autoDismiss: false,
          sound: false,
        },
        trigger: { channelId: this.channelId } as any,
      });
      this.hasOngoingNotification = true;
    } catch (err) {
      console.warn('Failed to update ongoing download notification:', err);
    }
  }

  async clearOngoingDownloadNotification() {
    if (Platform.OS !== 'android') return;
    this.hasOngoingNotification = false;
    this.lastOngoingUpdateAt = 0;

    try {
      if (typeof Notifications.dismissNotificationAsync === 'function') {
        await Notifications.dismissNotificationAsync(ONGOING_DOWNLOAD_NOTIFICATION_ID);
      }
      if (typeof Notifications.cancelScheduledNotificationAsync === 'function') {
        await Notifications.cancelScheduledNotificationAsync(ONGOING_DOWNLOAD_NOTIFICATION_ID);
      }
    } catch {
      // Ignore if notification was already dismissed
    }
  }

  onNotificationTap(callback: (data: { taskId?: string; localUri?: string; action?: string }) => void) {
    try {
      return Notifications.addNotificationResponseReceivedListener((response) => {
        const data = response.notification.request.content.data as any;
        if (data) {
          callback(data);
        }
      });
    } catch {
      return { remove: () => {} };
    }
  }
}

export const notificationService = new NotificationService();
