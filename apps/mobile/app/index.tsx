import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Alert,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as FileSystem from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Linking from 'expo-linking';
import { Ionicons } from '@expo/vector-icons';
import { MediaItem, MediaOption } from '@grabbit/types';
import { applyDesktopPairing, useShareIntent } from '../hooks/useShareIntent';
import { useDownloads } from '../hooks/useDownloads';
import { MobileDownloadTask } from '../services/download-manager';
import { mobileBridge } from '../services/bridge';
import { notificationService } from '../services/notification-service';
import { useI18n } from '../hooks/useI18n';
import { useTheme } from '../hooks/useTheme';
import { hapticLight, hapticSuccess } from '../services/haptics';
import {
  GrabView,
  DownloadsView,
  RecognizeView,
  SettingsView,
  MediaPlayerModal,
  MediaPlayerSource,
  AddDownloadModal,
  MotionView,
} from '../components';

type AppTab = 'grab' | 'downloads' | 'recognize' | 'settings';

const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', '3gp', 'ts']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma']);

function isPlayableMediaTask(task: MobileDownloadTask): boolean {
  const ext = (task.extension || task.fileName.split('.').pop() || '').toLowerCase();
  if (VIDEO_EXTS.has(ext) || AUDIO_EXTS.has(ext)) return true;
  return task.category === 'video' || task.category === 'music';
}

function isVideoMediaTask(task: MobileDownloadTask): boolean {
  const ext = (task.extension || task.fileName.split('.').pop() || '').toLowerCase();
  if (VIDEO_EXTS.has(ext)) return true;
  if (AUDIO_EXTS.has(ext)) return false;
  return task.category === 'video' || task.format === 'video';
}

function getMimeTypeForTask(task: MobileDownloadTask): string {
  const ext = (task.extension || task.fileName.split('.').pop() || '').toLowerCase();
  const map: Record<string, string> = {
    pdf: 'application/pdf',
    zip: 'application/zip',
    rar: 'application/vnd.rar',
    '7z': 'application/x-7z-compressed',
    tar: 'application/x-tar',
    gz: 'application/gzip',
    apk: 'application/vnd.android.package-archive',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    txt: 'text/plain',
    csv: 'text/csv',
    json: 'application/json',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mkv: 'video/x-matroska',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    flac: 'audio/flac',
    wav: 'audio/wav',
  };
  return map[ext] || '*/*';
}

export default function HomeScreen() {
  const { t, isRtl } = useI18n();
  const { colors } = useTheme();
  const [activeTab, setActiveTab] = useState<AppTab>('grab');
  const [initialGrabUrl, setInitialGrabUrl] = useState('');
  const [addDirectUrl, setAddDirectUrl] = useState<string | null>(null);

  // In-App Media Player
  const [playerVisible, setPlayerVisible] = useState(false);
  const [playerSource, setPlayerSource] = useState<MediaPlayerSource | null>(null);

  const { tasks, activeTasks, startHttpDownload, saveToLibrary } = useDownloads();
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  // Play or open downloaded task from Downloads view
  const handlePlayDownloaded = useCallback(
    (task: MobileDownloadTask) => {
      if (!isPlayableMediaTask(task)) {
        void (async () => {
          try {
            if (Platform.OS === 'android') {
              const contentUri = await FileSystem.getContentUriAsync(task.localUri);
              await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
                data: contentUri,
                flags: 1, // Intent.FLAG_GRANT_READ_URI_PERMISSION
                type: getMimeTypeForTask(task),
              });
            } else {
              await Linking.openURL(task.localUri);
            }
          } catch (err: any) {
            Alert.alert(t('dl.error'), err?.message || t('err.UNKNOWN'));
          }
        })();
        return;
      }

      const canSave =
        task.category === 'video' ||
        task.category === 'images' ||
        (Platform.OS === 'android' && task.category === 'music');

      setPlayerSource({
        taskId: task.id,
        uri: task.localUri,
        title: task.title,
        author: task.author,
        thumbnailUrl: task.thumbnailUrl,
        isVideo: isVideoMediaTask(task),
        canSaveToLibrary: !task.savedToLibrary && canSave,
      });
      setPlayerVisible(true);
    },
    [t]
  );

  const handlePlayDownloadedRef = useRef(handlePlayDownloaded);
  handlePlayDownloadedRef.current = handlePlayDownloaded;

  // Handle incoming notification tap (Item 6.2)
  useEffect(() => {
    const sub = notificationService.onNotificationTap((data) => {
      setActiveTab('downloads');
      if (data?.taskId) {
        const matchingTask = tasksRef.current.find((item) => item.id === data.taskId);
        if (matchingTask && matchingTask.status === 'completed') {
          handlePlayDownloadedRef.current(matchingTask);
        }
      }
    });

    return () => {
      sub.remove();
    };
  }, []);

  // Share Intent & Deep Links (grabbit://pair, grabbit://transfer)
  const handleIncomingShareUrl = useCallback((incomingUrl: string) => {
    setInitialGrabUrl(incomingUrl);
    setActiveTab('grab');
  }, []);

  // grabbit:// links can come from any app or web page, so both actions wait for the user's OK
  const handleIncomingTransfer = useCallback(
    (transfer: { url: string; fileName: string }) => {
      let host = transfer.url;
      try {
        host = new URL(transfer.url).host;
      } catch {
        // show the raw link
      }
      Alert.alert(t('mobile.transferConfirmTitle'), t('mobile.transferConfirmBody', { name: transfer.fileName, host }), [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('mobile.transferConfirmAction'),
          onPress: () => {
            void (async () => {
              void hapticSuccess();
              setActiveTab('downloads');
              await startHttpDownload({ url: transfer.url, fileName: transfer.fileName });
              Alert.alert(t('dl.transferReady', { name: transfer.fileName }), transfer.fileName);
            })();
          },
        },
      ]);
    },
    [startHttpDownload, t]
  );

  const handleIncomingPair = useCallback(
    (pair: { host: string; port: number; token: string }) => {
      Alert.alert(t('mobile.pairConfirmTitle'), t('mobile.pairConfirmBody', { host: pair.host, port: pair.port }), [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('mobile.pairButton'),
          onPress: () => {
            void applyDesktopPairing(pair).then(() => {
              void hapticSuccess();
              Alert.alert(t('mobile.pairSuccess'), `${pair.host}:${pair.port}`);
            });
          },
        },
      ]);
    },
    [t]
  );

  const { sharedUrl, clearSharedUrl } = useShareIntent({
    onUrlReceived: handleIncomingShareUrl,
    onTransferReceived: handleIncomingTransfer,
    onPairReceived: handleIncomingPair,
  });

  const switchTab = (tab: AppTab) => {
    void hapticLight();
    setActiveTab(tab);
  };

  // Stream preview from Grab view
  const handlePreviewStream = async (item: MediaItem, option: MediaOption) => {
    let uri = option.directStreamUrl || item.url;
    if (!option.directStreamUrl) {
      try {
        const resolved = await mobileBridge.resolveDirectStreamUrl(item.url, item.platform, option);
        if (resolved.streamUrl) uri = resolved.streamUrl;
      } catch {
        // Fall back to source URL if resolver fails; modal displays playback error cleanly
      }
    }
    setPlayerSource({
      uri,
      title: item.title,
      author: item.uploader,
      thumbnailUrl: item.thumbnailUrl,
      isVideo: option.format === 'video',
      canSaveToLibrary: false,
    });
    setPlayerVisible(true);
  };

  // Switch to Grab with a query (e.g. from Recognize)
  const handleFindAndDownload = (query: string) => {
    setInitialGrabUrl(query);
    setActiveTab('grab');
  };

  // Open Direct Download modal with URL
  const handleOpenDirectDownload = (url: string) => {
    setAddDirectUrl(url);
  };

  return (
    <SafeAreaView edges={['bottom', 'left', 'right']} style={[styles.container, { backgroundColor: colors.background }]}>
      {/* View Content Stage */}
      <MotionView
        key={activeTab}
        style={styles.stage}
        initial={{ opacity: 0, translateY: 8 }}
        animate={{ opacity: 1, translateY: 0 }}
        transition={{ duration: 200 }}
      >
        {activeTab === 'grab' && (
          <GrabView
            initialUrl={initialGrabUrl}
            sharedUrl={sharedUrl}
            onClearSharedUrl={clearSharedUrl}
            onOpenDirectDownload={handleOpenDirectDownload}
            onDownloadStarted={() => setActiveTab('downloads')}
            onPreviewMedia={handlePreviewStream}
          />
        )}

        {activeTab === 'downloads' && (
          <DownloadsView
            onPlayMedia={handlePlayDownloaded}
            onOpenInGrab={(url) => {
              setInitialGrabUrl(url);
              setActiveTab('grab');
            }}
          />
        )}

        {activeTab === 'recognize' && (
          <RecognizeView onFindAndDownload={handleFindAndDownload} />
        )}

        {activeTab === 'settings' && <SettingsView />}
      </MotionView>

      {/* Sleek Bottom Navigation Bar */}
      <View
        style={[
          styles.navBar,
          {
            flexDirection: isRtl ? 'row-reverse' : 'row',
            backgroundColor: colors.surface,
            borderTopColor: colors.border,
          },
        ]}
        accessibilityRole="tablist"
      >
        {(
          [
            { key: 'grab', activeIcon: 'flash', idleIcon: 'flash-outline', label: t('nav.grab') },
            {
              key: 'downloads',
              activeIcon: 'download',
              idleIcon: 'download-outline',
              label: t('nav.downloads'),
              badge: activeTasks.length,
            },
            {
              key: 'recognize',
              activeIcon: 'musical-notes',
              idleIcon: 'musical-notes-outline',
              label: t('nav.recognize'),
            },
            {
              key: 'settings',
              activeIcon: 'settings',
              idleIcon: 'settings-outline',
              label: t('nav.settings'),
            },
          ] as const
        ).map((tab) => {
          const isActive = activeTab === tab.key;
          return (
            <TouchableOpacity
              key={tab.key}
              style={styles.navItem}
              onPress={() => switchTab(tab.key)}
              activeOpacity={0.7}
              accessibilityRole="tab"
              accessibilityLabel={tab.label}
              accessibilityState={{ selected: isActive }}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <View
                style={[
                  styles.navIconPill,
                  isActive && { backgroundColor: colors.accentSubtle },
                ]}
              >
                <Ionicons
                  name={isActive ? tab.activeIcon : tab.idleIcon}
                  size={21}
                  color={isActive ? colors.accent : colors.textSecondary}
                />
                {'badge' in tab && tab.badge > 0 && (
                  <View
                    style={[
                      styles.navBadge,
                      { backgroundColor: colors.accent, borderColor: colors.surface },
                    ]}
                  >
                    <Text style={styles.navBadgeText}>{tab.badge}</Text>
                  </View>
                )}
              </View>
              <Text
                style={[
                  styles.navLabel,
                  { color: colors.textSecondary },
                  isActive && { color: colors.accent, fontWeight: '700' },
                ]}
              >
                {tab.label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* Global In-App Media Player Modal */}
      <MediaPlayerModal
        visible={playerVisible}
        source={playerSource}
        onClose={() => {
          setPlayerVisible(false);
          setPlayerSource(null);
        }}
        onSaveToLibrary={async () => {
          if (!playerSource?.taskId) return;
          const res = await saveToLibrary(playerSource.taskId);
          Alert.alert(res.success ? 'Saved' : 'Error', res.message);
          if (res.success) {
            setPlayerSource((prev) => (prev ? { ...prev, canSaveToLibrary: false } : null));
          }
        }}
      />

      {/* Direct Download Dialog when triggered from Grab or elsewhere */}
      <AddDownloadModal
        visible={!!addDirectUrl}
        initialUrl={addDirectUrl || ''}
        onClose={() => setAddDirectUrl(null)}
        onOpenInGrab={(url) => {
          setAddDirectUrl(null);
          setInitialGrabUrl(url);
          setActiveTab('grab');
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0b0f19',
  },
  stage: {
    flex: 1,
  },
  navBar: {
    alignItems: 'center',
    justifyContent: 'space-around',
    backgroundColor: '#131b2e',
    borderTopWidth: 1,
    borderTopColor: '#233253',
    paddingVertical: 8,
    paddingBottom: 12,
  },
  navItem: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    minWidth: 64,
    minHeight: 44,
  },
  navIconPill: {
    paddingHorizontal: 14,
    paddingVertical: 4,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navLabel: {
    fontSize: 11,
    color: '#94a3b8',
    fontWeight: '500',
  },
  navLabelActive: {
    color: '#6366f1',
    fontWeight: '700',
  },
  navBadge: {
    position: 'absolute',
    top: -4,
    right: -8,
    backgroundColor: '#6366f1',
    borderRadius: 8,
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderWidth: 1,
    borderColor: '#131b2e',
  },
  navBadgeText: {
    color: '#ffffff',
    fontSize: 9,
    fontWeight: 'bold',
  },
});
