import React, { useState, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  Modal,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  Switch,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { DownloadQueue, QueueAfterAction } from '@grabbit/types';
import { useTheme } from '../hooks/useTheme';
import { useI18n } from '../hooks/useI18n';
import { ThemeColors } from '../constants/theme';

interface QueueConfigModalProps {
  visible: boolean;
  queue?: DownloadQueue | null;
  onClose: () => void;
  onSave: (queueId: string | null, data: Partial<DownloadQueue>) => void;
  onDelete?: (queueId: string) => void;
}

export function QueueConfigModal({
  visible,
  queue,
  onClose,
  onSave,
  onDelete,
}: QueueConfigModalProps) {
  const { colors } = useTheme();
  const { t, isRtl, textDirStyle } = useI18n();
  const styles = useMemo(() => createStyles(colors), [colors]);

  const isNew = !queue;
  const [name, setName] = useState('');
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [startTime, setStartTime] = useState('02:00');
  const [stopTime, setStopTime] = useState('08:00');
  const [afterQueue, setAfterQueue] = useState<QueueAfterAction>('stopQueue');

  useEffect(() => {
    if (queue) {
      setName(queue.name);
      setMaxConcurrent(queue.maxConcurrent || 2);
      setScheduleEnabled(queue.scheduler?.enabled || false);
      setStartTime(queue.scheduler?.startTime || '02:00');
      setStopTime(queue.scheduler?.stopTime || '08:00');
      setAfterQueue(queue.afterQueue || 'stopQueue');
    } else {
      setName('');
      setMaxConcurrent(2);
      setScheduleEnabled(false);
      setStartTime('02:00');
      setStopTime('08:00');
      setAfterQueue('stopQueue');
    }
  }, [queue, visible]);

  const handleSave = () => {
    if (!name.trim()) {
      Alert.alert(t('dl.error'), t('queue.name'));
      return;
    }

    onSave(queue ? queue.id : null, {
      name: name.trim(),
      maxConcurrent,
      scheduler: {
        enabled: scheduleEnabled,
        startTime: startTime.trim() || '02:00',
        stopTime: stopTime.trim() || '08:00',
      },
      afterQueue,
    });
    onClose();
  };

  const handleDelete = () => {
    if (!queue || queue.id === 'main') return;
    Alert.alert(
      t('queue.delete'),
      t('queue.deleteConfirm'),
      [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('dl.remove'),
          style: 'destructive',
          onPress: () => {
            onDelete?.(queue.id);
            onClose();
          },
        },
      ]
    );
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          {/* Header */}
          <View style={[styles.header, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
            <View style={[styles.headerLeft, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
              <Ionicons name="layers-outline" size={20} color={colors.accent} />
              <Text style={styles.title}>{isNew ? t('queue.new') : t('queue.edit')}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Ionicons name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>

          {/* Form */}
          <View style={styles.body}>
            {/* Queue Name */}
            <View style={styles.field}>
              <Text style={[styles.label, textDirStyle]}>{t('queue.name')}</Text>
              <TextInput
                style={[styles.input, textDirStyle]}
                value={name}
                onChangeText={setName}
                placeholder="e.g. Night Queue, High Priority"
                placeholderTextColor={colors.textMuted}
                editable={queue?.id !== 'main'}
              />
            </View>

            {/* Max Concurrent Stepper */}
            <View style={styles.field}>
              <Text style={[styles.label, textDirStyle]}>
                {t('queue.maxConcurrent')}: {maxConcurrent}
              </Text>
              <View style={styles.stepperRow}>
                <TouchableOpacity
                  style={[styles.stepperBtn, maxConcurrent <= 1 && styles.stepperBtnDisabled]}
                  onPress={() => setMaxConcurrent(Math.max(1, maxConcurrent - 1))}
                  disabled={maxConcurrent <= 1}
                >
                  <Ionicons name="remove" size={18} color={colors.textPrimary} />
                </TouchableOpacity>

                <Text style={styles.stepperValue}>{maxConcurrent}</Text>

                <TouchableOpacity
                  style={[styles.stepperBtn, maxConcurrent >= 8 && styles.stepperBtnDisabled]}
                  onPress={() => setMaxConcurrent(Math.min(8, maxConcurrent + 1))}
                  disabled={maxConcurrent >= 8}
                >
                  <Ionicons name="add" size={18} color={colors.textPrimary} />
                </TouchableOpacity>
              </View>
            </View>

            {/* Daily Schedule Card */}
            <View style={styles.scheduleCard}>
              <View style={[styles.scheduleHeader, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                <View style={[styles.scheduleTitleRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                  <Ionicons name="time-outline" size={18} color={colors.accent} />
                  <Text style={styles.scheduleTitle}>{t('queue.schedule')}</Text>
                </View>
                <Switch
                  value={scheduleEnabled}
                  onValueChange={setScheduleEnabled}
                  thumbColor={scheduleEnabled ? colors.accent : colors.textMuted}
                  trackColor={{ false: colors.border, true: colors.accentSubtle }}
                />
              </View>

              {scheduleEnabled && (
                <View style={styles.timeInputsRow}>
                  <View style={styles.timeInputCol}>
                    <Text style={[styles.timeLabel, textDirStyle]}>{t('queue.startAt')}</Text>
                    <TextInput
                      style={styles.timeInput}
                      value={startTime}
                      onChangeText={setStartTime}
                      placeholder="02:00"
                      placeholderTextColor={colors.textMuted}
                      maxLength={5}
                    />
                  </View>

                  <Ionicons name="arrow-forward" size={18} color={colors.textMuted} style={{ marginTop: 18 }} />

                  <View style={styles.timeInputCol}>
                    <Text style={[styles.timeLabel, textDirStyle]}>{t('queue.stopAt')}</Text>
                    <TextInput
                      style={styles.timeInput}
                      value={stopTime}
                      onChangeText={setStopTime}
                      placeholder="08:00"
                      placeholderTextColor={colors.textMuted}
                      maxLength={5}
                    />
                  </View>
                </View>
              )}
            </View>

            {/* Post-Completion Action */}
            <View style={styles.field}>
              <Text style={[styles.label, textDirStyle]}>{t('queue.afterQueue')}</Text>
              <View style={styles.actionSegment}>
                <TouchableOpacity
                  style={[styles.actionBtn, afterQueue === 'stopQueue' && styles.actionBtnActive]}
                  onPress={() => setAfterQueue('stopQueue')}
                >
                  <Text style={[styles.actionBtnText, afterQueue === 'stopQueue' && styles.actionBtnTextActive]}>
                    {t('queue.after.stopQueue')}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.actionBtn, afterQueue === 'none' && styles.actionBtnActive]}
                  onPress={() => setAfterQueue('none')}
                >
                  <Text style={[styles.actionBtnText, afterQueue === 'none' && styles.actionBtnTextActive]}>
                    {t('queue.after.none')}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>

          {/* Footer */}
          <View style={[styles.footer, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
            {!isNew && queue?.id !== 'main' && (
              <TouchableOpacity style={styles.deleteBtn} onPress={handleDelete}>
                <Ionicons name="trash-outline" size={16} color={colors.error} />
                <Text style={styles.deleteBtnText}>{t('dl.remove')}</Text>
              </TouchableOpacity>
            )}
            <View style={{ flex: 1 }} />
            <TouchableOpacity style={styles.cancelBtn} onPress={onClose}>
              <Text style={styles.cancelBtnText}>{t('common.cancel')}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.saveBtn} onPress={handleSave}>
              <Text style={styles.saveBtnText}>{t('common.save')}</Text>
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
    headerLeft: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    title: {
      fontSize: 17,
      fontWeight: 'bold',
      color: colors.textPrimary,
    },
    closeBtn: {
      padding: 4,
    },
    body: {
      padding: 16,
      gap: 16,
    },
    field: {
      gap: 6,
    },
    label: {
      fontSize: 13,
      color: colors.textSecondary,
      fontWeight: '600',
    },
    input: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 10,
      color: colors.textPrimary,
      fontSize: 14,
    },
    stepperRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 16,
    },
    stepperBtn: {
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      width: 40,
      height: 40,
      borderRadius: 8,
      alignItems: 'center',
      justifyContent: 'center',
    },
    stepperBtnDisabled: {
      opacity: 0.4,
    },
    stepperValue: {
      fontSize: 18,
      fontWeight: 'bold',
      color: colors.accent,
      minWidth: 24,
      textAlign: 'center',
    },
    scheduleCard: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 10,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 12,
    },
    scheduleHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    scheduleTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
    },
    scheduleTitle: {
      fontSize: 14,
      fontWeight: '600',
      color: colors.textPrimary,
    },
    timeInputsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
    },
    timeInputCol: {
      flex: 1,
      gap: 4,
    },
    timeLabel: {
      fontSize: 11,
      color: colors.textSecondary,
    },
    timeInput: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      paddingHorizontal: 10,
      paddingVertical: 8,
      color: colors.textPrimary,
      fontSize: 13,
      fontFamily: 'monospace',
      textAlign: 'center',
    },
    actionSegment: {
      flexDirection: 'row',
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 8,
      padding: 4,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 6,
    },
    actionBtn: {
      flex: 1,
      paddingVertical: 8,
      borderRadius: 6,
      alignItems: 'center',
    },
    actionBtnActive: {
      backgroundColor: colors.accent,
    },
    actionBtnText: {
      fontSize: 12,
      color: colors.textSecondary,
      fontWeight: '600',
    },
    actionBtnTextActive: {
      color: '#ffffff',
    },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      padding: 16,
      borderTopWidth: 1,
      borderTopColor: colors.borderSubtle,
      gap: 10,
    },
    deleteBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingVertical: 8,
      paddingHorizontal: 10,
    },
    deleteBtnText: {
      color: colors.error,
      fontSize: 13,
      fontWeight: '600',
    },
    cancelBtn: {
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderRadius: 8,
    },
    cancelBtnText: {
      color: colors.textSecondary,
      fontSize: 14,
    },
    saveBtn: {
      backgroundColor: colors.accent,
      paddingHorizontal: 20,
      paddingVertical: 10,
      borderRadius: 8,
    },
    saveBtnText: {
      color: '#ffffff',
      fontWeight: 'bold',
      fontSize: 14,
    },
  });
