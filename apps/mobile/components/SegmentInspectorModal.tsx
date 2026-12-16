import React, { useMemo } from 'react';
import {
  View,
  Text,
  Modal,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { MobileDownloadTask } from '../services/download-manager';
import { useTheme } from '../hooks/useTheme';
import { useI18n } from '../hooks/useI18n';
import { ThemeColors } from '../constants/theme';

interface SegmentInspectorModalProps {
  visible: boolean;
  task: MobileDownloadTask | null;
  onClose: () => void;
}

export function SegmentInspectorModal({ visible, task, onClose }: SegmentInspectorModalProps) {
  const { colors } = useTheme();
  const { t, isRtl, textDirStyle, formatBytes, formatSpeed } = useI18n();
  const styles = useMemo(() => createStyles(colors), [colors]);

  if (!task) return null;

  const total = task.totalBytes || 1;
  const segments = task.segments || [];

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          {/* Header */}
          <View style={[styles.header, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
            <View style={{ flex: 1, marginRight: 8 }}>
              <View style={[styles.headerTitleRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                <Ionicons name="pulse" size={20} color={colors.accent} />
                <Text style={styles.title}>{t('dl.inspectSegments')}</Text>
              </View>
              <Text style={[styles.subtitle, textDirStyle]} numberOfLines={1}>
                {task.title}
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Ionicons name="close" size={22} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            {/* Stat Cards */}
            <View style={styles.statGrid}>
              <View style={styles.statCard}>
                <Text style={styles.statLabel}>{t('add.connections')}</Text>
                <Text style={styles.statValue}>1</Text>
                <Text style={styles.statSub}>
                  {task.status === 'downloading' ? t('dl.statusActive') : t(`status.${task.status}` as any)}
                </Text>
              </View>

              <View style={styles.statCard}>
                <Text style={styles.statLabel}>{t('dl.col.progress')}</Text>
                <Text style={styles.statValue}>
                  {total > 0 ? Math.min(100, Math.round(((task.receivedBytes || 0) / total) * 100)) : 0}%
                </Text>
                <Text style={styles.statSub}>{task.engine === 'ytdlp' ? 'yt-dlp' : 'HTTP'}</Text>
              </View>

              <View style={styles.statCard}>
                <Text style={styles.statLabel}>{t('dl.col.speed')}</Text>
                <Text style={styles.statValue}>{formatSpeed(task.speed) || '0 B/s'}</Text>
                <Text style={styles.statSub}>{t('dl.summary.throughput')}</Text>
              </View>
            </View>

            {/* Segment Map Visual Timeline Bar */}
            <View style={styles.timelineCard}>
              <View style={[styles.timelineHeader, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                <Text style={styles.sectionTitle}>{t('dl.segments')}</Text>
                <Text style={styles.timelineMeta}>
                  {formatBytes(task.receivedBytes)} / {formatBytes(task.totalBytes)}
                </Text>
              </View>

              <View style={styles.segmentMapTrack}>
                {segments.map((seg, idx) => {
                  const segLen = seg.end !== null ? seg.end - seg.start + 1 : total / segments.length;
                  const pct = total > 0 ? (segLen / total) * 100 : 100 / segments.length;
                  const donePct = segLen > 0 ? Math.min(100, (seg.received / segLen) * 100) : 0;
                  const isActive =
                    task.status === 'downloading' &&
                    seg.end !== null &&
                    seg.received > 0 &&
                    seg.received < seg.end - seg.start + 1;

                  return (
                    <View
                      key={seg.part || idx}
                      style={[
                        styles.segmentChunk,
                        { width: `${pct}%` },
                      ]}
                    >
                      <View
                        style={[
                          styles.segmentFill,
                          {
                            width: `${donePct}%`,
                            backgroundColor:
                              donePct >= 100
                                ? colors.success
                                : isActive
                                ? colors.accent
                                : colors.border,
                          },
                        ]}
                      />
                    </View>
                  );
                })}
              </View>
            </View>

            {/* Detailed Stream Connection Card */}
            <View style={styles.threadsCard}>
              <Text style={[styles.sectionTitle, textDirStyle]}>{t('dl.details')}</Text>

              <View style={styles.threadRow}>
                <View style={styles.threadInfo}>
                  <View style={[styles.threadTitleRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                    <Text style={styles.threadPartName}>
                      {task.engine === 'ytdlp' ? 'On-Device yt-dlp' : 'Primary HTTP Stream'}
                    </Text>
                    <View
                      style={[
                        styles.badge,
                        task.status === 'completed'
                          ? styles.badgeDone
                          : task.status === 'downloading'
                          ? styles.badgeActive
                          : styles.badgeWaiting,
                      ]}
                    >
                      <Text
                        style={[
                          styles.badgeText,
                          task.status === 'completed'
                            ? styles.badgeTextDone
                            : task.status === 'downloading'
                            ? styles.badgeTextActive
                            : styles.badgeTextWaiting,
                        ]}
                      >
                        {task.status === 'completed'
                          ? t('dl.statusDone')
                          : task.status === 'downloading'
                          ? t('dl.statusActive')
                          : t(`status.${task.status}` as any)}
                      </Text>
                    </View>
                  </View>

                  <Text style={styles.threadRange}>
                    0 B → {formatBytes(task.totalBytes)}
                  </Text>

                  {/* Progress line */}
                  <View style={styles.threadProgressContainer}>
                    <View style={styles.threadProgressBar}>
                      <View
                        style={[
                          styles.threadProgressFill,
                          {
                            width: `${total > 0 ? Math.min(100, Math.round(((task.receivedBytes || 0) / total) * 100)) : 0}%`,
                            backgroundColor: task.status === 'completed' ? colors.success : colors.accent,
                          },
                        ]}
                      />
                    </View>
                    <View style={styles.threadProgressLabelRow}>
                      <Text style={styles.threadProgressBytes}>
                        {formatBytes(task.receivedBytes)} / {formatBytes(task.totalBytes)}
                      </Text>
                      <Text style={styles.threadProgressPct}>
                        {total > 0 ? Math.min(100, Math.round(((task.receivedBytes || 0) / total) * 100)) : 0}%
                      </Text>
                    </View>
                  </View>

                  <Text style={[styles.infoNote, textDirStyle]}>
                    Mobile runs a single stream with byte-range resume to preserve battery life and memory.
                  </Text>
                </View>
              </View>
            </View>
          </ScrollView>

          {/* Footer */}
          <View style={styles.footer}>
            <TouchableOpacity style={styles.doneBtn} onPress={onClose}>
              <Text style={styles.doneBtnText}>{t('common.close')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    overlay: {
      flex: 1,
      backgroundColor: colors.overlay,
      justifyContent: 'flex-end',
    },
    sheet: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      maxHeight: '90%',
      borderWidth: 1,
      borderColor: colors.border,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: 16,
      borderBottomWidth: 1,
      borderBottomColor: colors.borderSubtle,
    },
    headerTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    title: {
      fontSize: 18,
      fontWeight: 'bold',
      color: colors.textPrimary,
    },
    subtitle: {
      fontSize: 12,
      color: colors.textSecondary,
      marginTop: 2,
    },
    closeBtn: {
      padding: 6,
    },
    body: {
      maxHeight: 520,
    },
    bodyContent: {
      padding: 16,
      gap: 16,
    },
    statGrid: {
      flexDirection: 'row',
      gap: 10,
    },
    statCard: {
      flex: 1,
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 10,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
    },
    statLabel: {
      fontSize: 11,
      color: colors.textSecondary,
    },
    statValue: {
      fontSize: 16,
      fontWeight: 'bold',
      color: colors.accent,
      marginVertical: 4,
    },
    statSub: {
      fontSize: 10,
      color: colors.textMuted,
    },
    timelineCard: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 10,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
    },
    timelineHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: 8,
    },
    sectionTitle: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.textPrimary,
    },
    timelineMeta: {
      fontSize: 12,
      color: colors.textSecondary,
      fontFamily: 'monospace',
    },
    segmentMapTrack: {
      height: 24,
      backgroundColor: colors.background,
      borderRadius: 6,
      flexDirection: 'row',
      overflow: 'hidden',
      borderWidth: 1,
      borderColor: colors.border,
    },
    segmentChunk: {
      height: '100%',
      borderRightWidth: 1,
      borderColor: colors.borderSubtle,
      backgroundColor: colors.background,
    },
    segmentFill: {
      height: '100%',
    },
    threadsCard: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 10,
      padding: 14,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 12,
    },
    threadRow: {
      paddingVertical: 8,
      borderBottomWidth: 1,
      borderBottomColor: colors.borderSubtle,
    },
    threadInfo: {
      gap: 4,
    },
    threadTitleRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    threadPartName: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.textPrimary,
    },
    threadRange: {
      fontSize: 11,
      color: colors.textSecondary,
      fontFamily: 'monospace',
    },
    threadProgressContainer: {
      marginTop: 4,
      gap: 2,
    },
    threadProgressBar: {
      height: 6,
      backgroundColor: colors.background,
      borderRadius: 3,
      overflow: 'hidden',
    },
    threadProgressFill: {
      height: '100%',
      borderRadius: 3,
    },
    threadProgressLabelRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
    },
    threadProgressBytes: {
      fontSize: 10,
      color: colors.textMuted,
    },
    threadProgressPct: {
      fontSize: 10,
      fontWeight: '600',
      color: colors.textSecondary,
    },
    infoNote: {
      fontSize: 11,
      color: colors.textMuted,
      marginTop: 10,
      lineHeight: 16,
    },
    badge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 10,
    },
    badgeDone: {
      backgroundColor: colors.successSubtle,
    },
    badgeTextDone: {
      color: colors.success,
      fontSize: 10,
      fontWeight: '700',
    },
    badgeActive: {
      backgroundColor: colors.accentSubtle,
    },
    badgeTextActive: {
      color: colors.accent,
      fontSize: 10,
      fontWeight: '700',
    },
    badgeWaiting: {
      backgroundColor: colors.borderSubtle,
    },
    badgeTextWaiting: {
      color: colors.textSecondary,
      fontSize: 10,
      fontWeight: '600',
    },
    badgeText: {},
    footer: {
      padding: 16,
      borderTopWidth: 1,
      borderTopColor: colors.borderSubtle,
    },
    doneBtn: {
      backgroundColor: colors.accent,
      paddingVertical: 12,
      borderRadius: 8,
      alignItems: 'center',
    },
    doneBtnText: {
      color: '#ffffff',
      fontSize: 14,
      fontWeight: 'bold',
    },
  });
