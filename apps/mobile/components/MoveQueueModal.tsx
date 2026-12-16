import React, { useMemo } from 'react';
import {
  View,
  Text,
  Modal,
  TouchableOpacity,
  StyleSheet,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { DownloadQueue } from '@grabbit/types';
import { MobileDownloadTask } from '../services/download-manager';
import { useTheme } from '../hooks/useTheme';
import { useI18n } from '../hooks/useI18n';
import { ThemeColors } from '../constants/theme';

interface MoveQueueModalProps {
  visible: boolean;
  task: MobileDownloadTask | null;
  queues: DownloadQueue[];
  onClose: () => void;
  onSelectQueue: (taskId: string, targetQueueId: string) => void;
}

export function MoveQueueModal({
  visible,
  task,
  queues,
  onClose,
  onSelectQueue,
}: MoveQueueModalProps) {
  const { colors } = useTheme();
  const { t, isRtl, textDirStyle } = useI18n();
  const styles = useMemo(() => createStyles(colors), [colors]);

  if (!task) return null;

  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          <View style={[styles.header, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
            <View style={[styles.headerTitleRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
              <Ionicons name="swap-horizontal-outline" size={20} color={colors.accent} />
              <Text style={styles.title}>{t('queue.moveTo')}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Ionicons name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>

          <View style={styles.body}>
            <Text style={[styles.taskTitle, textDirStyle]} numberOfLines={1}>
              {task.title}
            </Text>

            <View style={styles.queueList}>
              {queues.map((q) => {
                const isCurrent = (task.queueId || 'main') === q.id;
                return (
                  <TouchableOpacity
                    key={q.id}
                    style={[
                      styles.queueItem,
                      { flexDirection: isRtl ? 'row-reverse' : 'row' },
                      isCurrent && styles.queueItemCurrent,
                    ]}
                    disabled={isCurrent}
                    onPress={() => {
                      onSelectQueue(task.id, q.id);
                      onClose();
                    }}
                  >
                    <Ionicons
                      name="layers-outline"
                      size={18}
                      color={isCurrent ? colors.accent : colors.textSecondary}
                    />
                    <Text
                      style={[
                        styles.queueName,
                        textDirStyle,
                        isCurrent && styles.queueNameCurrent,
                      ]}
                    >
                      {q.name}
                    </Text>
                    {isCurrent && (
                      <Text style={styles.currentBadge}>{t('status.active', { count: 1 }).replace('1 ', '')}</Text>
                    )}
                  </TouchableOpacity>
                );
              })}
            </View>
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
      justifyContent: 'center',
      padding: 24,
    },
    sheet: {
      backgroundColor: colors.surface,
      borderRadius: 16,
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
      fontSize: 16,
      fontWeight: 'bold',
      color: colors.textPrimary,
    },
    closeBtn: {
      padding: 4,
    },
    body: {
      padding: 16,
      gap: 12,
    },
    taskTitle: {
      fontSize: 13,
      color: colors.textSecondary,
      marginBottom: 4,
    },
    queueList: {
      gap: 8,
    },
    queueItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      padding: 12,
      borderRadius: 10,
    },
    queueItemCurrent: {
      borderColor: colors.accent,
      backgroundColor: colors.accentSubtle,
    },
    queueName: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.textPrimary,
      flex: 1,
    },
    queueNameCurrent: {
      color: colors.accent,
    },
    currentBadge: {
      fontSize: 11,
      color: colors.accent,
      fontWeight: 'bold',
    },
  });
