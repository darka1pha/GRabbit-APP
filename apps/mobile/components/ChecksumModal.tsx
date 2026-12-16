import React, { useState, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  Modal,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Alert,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Ionicons } from '@expo/vector-icons';
import { ChecksumAlgorithm } from '@grabbit/types';
import { MobileDownloadTask } from '../services/download-manager';
import { useDownloads } from '../hooks/useDownloads';
import { useTheme } from '../hooks/useTheme';
import { useI18n } from '../hooks/useI18n';
import { ThemeColors } from '../constants/theme';

interface ChecksumModalProps {
  visible: boolean;
  task: MobileDownloadTask | null;
  onClose: () => void;
}

export function ChecksumModal({ visible, task, onClose }: ChecksumModalProps) {
  const { colors } = useTheme();
  const { t, isRtl, textDirStyle } = useI18n();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { verifyChecksum } = useDownloads();
  const [algorithm, setAlgorithm] = useState<ChecksumAlgorithm>('sha256');
  const [expected, setExpected] = useState('');
  const [actual, setActual] = useState<string | null>(task?.checksum?.actual || null);
  const [verified, setVerified] = useState<boolean | undefined>(task?.checksum?.verified);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (visible && task) {
      setAlgorithm(task.checksum?.algorithm || 'sha256');
      setExpected(task.checksum?.expected || '');
      setActual(task.checksum?.actual || null);
      setVerified(task.checksum?.verified);
    } else if (!visible) {
      setExpected('');
      setActual(null);
      setVerified(undefined);
    }
  }, [visible, task]);

  if (!task) return null;

  const handleCompute = async () => {
    setBusy(true);
    try {
      const res = await verifyChecksum(task.id, algorithm, expected.trim() || undefined);
      setActual(res.actual);
      setVerified(res.verified);
    } catch (err: any) {
      Alert.alert(t('dl.error'), err.message || 'Failed to compute checksum');
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (actual) {
      await Clipboard.setStringAsync(actual);
      Alert.alert(t('common.copy'), t('dl.checksum'));
    }
  };

  return (
    <Modal visible={visible} animationType="fade" transparent onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          <View style={[styles.header, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
            <View style={[styles.headerTitleRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
              <Ionicons name="shield-checkmark-outline" size={20} color={colors.accent} />
              <Text style={styles.title}>{t('dl.verify')}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Ionicons name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>

          <View style={styles.body}>
            <Text style={[styles.filename, textDirStyle]} numberOfLines={1}>
              {task.fileName}
            </Text>

            {/* Algorithm selector */}
            <View style={styles.algoRow}>
              {(['sha256', 'sha1', 'md5'] as ChecksumAlgorithm[]).map((a) => (
                <TouchableOpacity
                  key={a}
                  style={[styles.algoBtn, algorithm === a && styles.algoBtnActive]}
                  onPress={() => setAlgorithm(a)}
                >
                  <Text style={[styles.algoBtnText, algorithm === a && styles.algoBtnTextActive]}>
                    {a.toUpperCase()}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            {/* Expected Input */}
            <View style={styles.field}>
              <Text style={[styles.label, textDirStyle]}>{t('add.checksum')}</Text>
              <TextInput
                style={[styles.input, textDirStyle]}
                value={expected}
                onChangeText={setExpected}
                placeholder={t('dl.verifyHint')}
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
              />
            </View>

            {/* Result Box */}
            {actual && (
              <View style={styles.resultBox}>
                <View style={[styles.resultHeader, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                  <Text style={styles.resultLabel}>{t('dl.checksum')}:</Text>
                  {verified === true && (
                    <View style={styles.badgeSuccess}>
                      <Text style={styles.badgeSuccessText}>{t('dl.checksumOk')}</Text>
                    </View>
                  )}
                  {verified === false && (
                    <View style={styles.badgeError}>
                      <Text style={styles.badgeErrorText}>{t('dl.checksumBad')}</Text>
                    </View>
                  )}
                </View>

                <TouchableOpacity style={styles.hashRow} onPress={handleCopy}>
                  <Text style={styles.hashText} selectable>
                    {actual}
                  </Text>
                  <Ionicons name="copy-outline" size={16} color={colors.accent} />
                </TouchableOpacity>
              </View>
            )}

            <TouchableOpacity
              style={[styles.computeBtn, busy && styles.computeBtnDisabled]}
              onPress={handleCompute}
              disabled={busy}
            >
              {busy ? (
                <ActivityIndicator size="small" color="#ffffff" />
              ) : (
                <Text style={styles.computeBtnText}>{t('dl.compute')}</Text>
              )}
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
      justifyContent: 'center',
      padding: 20,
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
      gap: 14,
    },
    filename: {
      fontSize: 13,
      color: colors.textSecondary,
      fontWeight: '600',
    },
    algoRow: {
      flexDirection: 'row',
      gap: 8,
    },
    algoBtn: {
      flex: 1,
      paddingVertical: 8,
      borderRadius: 8,
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
    },
    algoBtnActive: {
      backgroundColor: colors.accent,
      borderColor: colors.accent,
    },
    algoBtnText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.textSecondary,
    },
    algoBtnTextActive: {
      color: '#ffffff',
    },
    field: {
      gap: 6,
    },
    label: {
      fontSize: 12,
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
      fontSize: 13,
      fontFamily: 'monospace',
    },
    resultBox: {
      backgroundColor: colors.background,
      borderRadius: 8,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.border,
      gap: 6,
    },
    resultHeader: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    resultLabel: {
      fontSize: 11,
      color: colors.textSecondary,
    },
    badgeSuccess: {
      backgroundColor: colors.successSubtle,
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 6,
    },
    badgeSuccessText: {
      color: colors.success,
      fontSize: 10,
      fontWeight: '700',
    },
    badgeError: {
      backgroundColor: colors.errorSubtle,
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 6,
    },
    badgeErrorText: {
      color: colors.error,
      fontSize: 10,
      fontWeight: '700',
    },
    hashRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    hashText: {
      flex: 1,
      fontSize: 12,
      color: colors.accent,
      fontFamily: 'monospace',
    },
    computeBtn: {
      backgroundColor: colors.accent,
      paddingVertical: 12,
      borderRadius: 8,
      alignItems: 'center',
      marginTop: 4,
    },
    computeBtnDisabled: {
      opacity: 0.6,
    },
    computeBtnText: {
      color: '#ffffff',
      fontWeight: 'bold',
      fontSize: 14,
    },
  });
