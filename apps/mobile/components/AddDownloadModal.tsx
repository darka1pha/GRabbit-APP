import React, { useState, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  Modal,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { AddHttpDownloadRequest, Category, ChecksumAlgorithm, CATEGORIES, ProbeResult } from '@grabbit/types';
import { isHttpUrl, looksLikeMediaPage } from '@grabbit/utils';
import { useDownloads } from '../hooks/useDownloads';
import { useTheme } from '../hooks/useTheme';
import { useI18n } from '../hooks/useI18n';
import { ThemeColors } from '../constants/theme';
import { AdvancedOptionsSection } from './download/AdvancedOptionsSection';

function parseHeadersText(raw: string): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function parseChecksumInput(raw: string): AddHttpDownloadRequest['checksum'] | undefined {
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  const prefixed = /^(md5|sha1|sha256|sha512)[:-]?\s*([0-9a-f]+)$/i.exec(cleaned);
  if (prefixed) {
    return {
      algorithm: prefixed[1].toLowerCase() as ChecksumAlgorithm,
      expected: prefixed[2].toLowerCase(),
    };
  }
  const hex = cleaned.toLowerCase();
  if (/^[0-9a-f]+$/.test(hex)) {
    const algorithm: ChecksumAlgorithm =
      hex.length === 32 ? 'md5' : hex.length === 40 ? 'sha1' : hex.length === 128 ? 'sha512' : 'sha256';
    return { algorithm, expected: hex };
  }
  return { algorithm: 'sha256', expected: cleaned };
}

interface AddDownloadModalProps {
  visible: boolean;
  initialUrl?: string;
  onClose: () => void;
  onOpenInGrab?: (url: string) => void;
}

export function AddDownloadModal({
  visible,
  initialUrl = '',
  onClose,
  onOpenInGrab,
}: AddDownloadModalProps) {
  const { colors } = useTheme();
  const { t, isRtl, textDirStyle, formatBytes } = useI18n();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const { queues, probeUrl, startHttpDownload, batchImportUrls } = useDownloads();

  const [text, setText] = useState(initialUrl);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [fileName, setFileName] = useState('');
  const [category, setCategory] = useState<Category | 'auto'>('auto');
  const [queueId, setQueueId] = useState('main');
  const [connections, setConnections] = useState(4);
  const [advanced, setAdvanced] = useState(false);
  const [referrer, setReferrer] = useState('');
  const [headersText, setHeadersText] = useState('');
  const [speedLimitKBps, setSpeedLimitKBps] = useState(0);
  const [checksum, setChecksum] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (visible) {
      setText(initialUrl);
      setProbe(null);
      setProbeError(null);
      setFileName('');
      setCategory('auto');
      setQueueId('main');
      setConnections(4);
      setAdvanced(false);
      setReferrer('');
      setHeadersText('');
      setSpeedLimitKBps(0);
      setChecksum('');
    }
  }, [visible, initialUrl]);

  const urls = useMemo(() => {
    return text
      .split(/[\s]+/)
      .map((u) => u.trim())
      .filter((u) => isHttpUrl(u));
  }, [text]);

  const singleUrl = urls.length === 1 ? urls[0] : null;

  // Probe single URL
  useEffect(() => {
    if (!singleUrl) {
      setProbe(null);
      return;
    }

    let active = true;
    setProbing(true);
    setProbeError(null);

    const timer = setTimeout(() => {
      probeUrl(singleUrl)
        .then((res) => {
          if (!active) return;
          setProbe(res);
          setFileName(res.fileName);
        })
        .catch((err) => {
          if (!active) return;
          setProbeError(err.message || 'Failed to probe URL');
        })
        .finally(() => {
          if (active) setProbing(false);
        });
    }, 400);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [singleUrl, probeUrl]);

  const isMedia = singleUrl && looksLikeMediaPage(singleUrl);

  const handleSubmit = async (startPaused: boolean) => {
    if (urls.length === 0) {
      Alert.alert(t('dl.error'), t('err.INVALID_URL'));
      return;
    }

    const headers = parseHeadersText(headersText);
    const parsedChecksum = parseChecksumInput(checksum);

    setSubmitting(true);
    try {
      if (urls.length === 1) {
        await startHttpDownload({
          url: urls[0],
          fileName: fileName.trim() || undefined,
          category: category === 'auto' ? undefined : category,
          queueId,
          connections,
          referrer: referrer.trim() || undefined,
          headers,
          speedLimitKBps: speedLimitKBps > 0 ? speedLimitKBps : undefined,
          checksum: parsedChecksum,
          startPaused,
        });
      } else {
        await batchImportUrls(urls, {
          category: category === 'auto' ? undefined : category,
          queueId,
          connections,
          referrer: referrer.trim() || undefined,
          headers,
          speedLimitKBps: speedLimitKBps > 0 ? speedLimitKBps : undefined,
          startPaused,
        });
      }
      onClose();
    } catch (err: any) {
      Alert.alert(t('dl.error'), err.message || t('err.DOWNLOAD_FAILED'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          {/* Header */}
          <View style={[styles.header, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
            <View style={[styles.headerTitleRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
              <Ionicons name="cloud-download-outline" size={20} color={colors.accent} />
              <Text style={styles.title}>{t('add.title')}</Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Ionicons name="close" size={20} color={colors.textSecondary} />
            </TouchableOpacity>
          </View>

          <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
            {/* URLs Input */}
            <View style={styles.field}>
              <View style={[styles.labelRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                <Text style={styles.label}>{t('add.urls')}</Text>
                {urls.length > 1 && (
                  <Text style={styles.batchCountBadge}>
                    {t('add.batchDetected', { count: urls.length })}
                  </Text>
                )}
              </View>
              <TextInput
                style={[styles.input, styles.textArea, textDirStyle]}
                value={text}
                onChangeText={setText}
                placeholder={t('add.urlsHint')}
                placeholderTextColor={colors.textMuted}
                multiline
                numberOfLines={urls.length > 1 ? 4 : 2}
                autoCapitalize="none"
                autoCorrect={false}
              />
            </View>

            {/* Media Site Hint */}
            {isMedia && onOpenInGrab && (
              <View style={[styles.mediaHintCard, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                <Ionicons name="sparkles" size={18} color={colors.accent} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.mediaHintSubtitle, textDirStyle]}>
                    {t('add.isMedia')}
                  </Text>
                </View>
                <TouchableOpacity
                  style={styles.openGrabBtn}
                  onPress={() => {
                    onClose();
                    onOpenInGrab(singleUrl!);
                  }}
                >
                  <Text style={styles.openGrabBtnText}>{t('add.openGrab')}</Text>
                </TouchableOpacity>
              </View>
            )}

            {/* Probe info card */}
            {singleUrl && !isMedia && (
              <View style={styles.probeCard}>
                {probing ? (
                  <View style={[styles.probingRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                    <ActivityIndicator size="small" color={colors.accent} />
                    <Text style={styles.probingText}>{t('add.checking')}</Text>
                  </View>
                ) : probeError ? (
                  <View style={[styles.probingRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                    <Ionicons name="alert-circle-outline" size={16} color={colors.error} />
                    <Text style={styles.probeErrorText}>{probeError}</Text>
                  </View>
                ) : probe ? (
                  <View style={styles.probeDetails}>
                    <View style={styles.probeBadgesRow}>
                      <View style={styles.probeBadge}>
                        <Text style={styles.probeBadgeText}>
                          {probe.totalBytes ? formatBytes(probe.totalBytes) : t('dl.unknown')}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.probeBadge,
                          probe.resumable ? styles.probeBadgeSuccess : styles.probeBadgeWarning,
                        ]}
                      >
                        <Text style={styles.probeBadgeText}>
                          {probe.resumable ? t('dl.yes') : t('dl.no')}
                        </Text>
                      </View>
                      {probe.mimeType && (
                        <View style={styles.probeBadge}>
                          <Text style={styles.probeBadgeText}>{probe.mimeType.split('/')[1] || probe.mimeType}</Text>
                        </View>
                      )}
                    </View>
                  </View>
                ) : null}
              </View>
            )}

            {/* Custom Filename */}
            {singleUrl && (
              <View style={styles.field}>
                <Text style={[styles.label, textDirStyle]}>{t('add.fileName')}</Text>
                <TextInput
                  style={[styles.input, textDirStyle]}
                  value={fileName}
                  onChangeText={setFileName}
                  placeholder="filename.ext"
                  placeholderTextColor={colors.textMuted}
                />
              </View>
            )}

            {/* Category & Target Queue */}
            <View style={styles.rowTwoCols}>
              <View style={styles.col}>
                <Text style={[styles.label, textDirStyle]}>{t('add.category')}</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipScroll}>
                  <TouchableOpacity
                    style={[styles.chip, category === 'auto' && styles.chipActive]}
                    onPress={() => setCategory('auto')}
                  >
                    <Text style={[styles.chipText, category === 'auto' && styles.chipTextActive]}>
                      {t('add.auto')} ({probe?.category || 'other'})
                    </Text>
                  </TouchableOpacity>
                  {CATEGORIES.map((c) => (
                    <TouchableOpacity
                      key={c}
                      style={[styles.chip, category === c && styles.chipActive]}
                      onPress={() => setCategory(c)}
                    >
                      <Text style={[styles.chipText, category === c && styles.chipTextActive]}>
                        {t(`cat.${c}` as any)}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              </View>
            </View>

            {/* Target Queue */}
            <View style={styles.field}>
              <Text style={[styles.label, textDirStyle]}>{t('queue.label')}</Text>
              <View style={[styles.queuePillsRow, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
                {queues.map((q) => (
                  <TouchableOpacity
                    key={q.id}
                    style={[styles.queuePill, queueId === q.id && styles.queuePillActive]}
                    onPress={() => setQueueId(q.id)}
                  >
                    <Text
                      style={[
                        styles.queuePillText,
                        queueId === q.id && styles.queuePillTextActive,
                      ]}
                    >
                      {q.name}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>

            {/* Advanced toggle */}
            <TouchableOpacity
              style={[styles.advancedToggle, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}
              onPress={() => setAdvanced(!advanced)}
            >
              <Ionicons
                name={advanced ? 'chevron-down' : 'chevron-forward'}
                size={16}
                color={colors.accent}
              />
              <Text style={styles.advancedToggleText}>{t('add.advanced')}</Text>
            </TouchableOpacity>

            {advanced && (
              <AdvancedOptionsSection
                referrer={referrer}
                onReferrerChange={setReferrer}
                headersText={headersText}
                onHeadersChange={setHeadersText}
                speedLimitKBps={speedLimitKBps}
                onSpeedLimitChange={setSpeedLimitKBps}
                checksum={checksum}
                onChecksumChange={setChecksum}
              />
            )}
          </ScrollView>

          {/* Footer */}
          <View style={[styles.footer, { flexDirection: isRtl ? 'row-reverse' : 'row' }]}>
            <TouchableOpacity style={styles.cancelBtn} onPress={onClose} disabled={submitting}>
              <Text style={styles.cancelBtnText}>{t('add.cancel')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.pausedBtn}
              onPress={() => handleSubmit(true)}
              disabled={submitting || urls.length === 0}
            >
              <Text style={styles.pausedBtnText}>{t('add.paused')}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.startBtn, (submitting || urls.length === 0) && styles.startBtnDisabled]}
              onPress={() => handleSubmit(false)}
              disabled={submitting || urls.length === 0}
            >
              {submitting ? (
                <ActivityIndicator size="small" color="#ffffff" />
              ) : (
                <Text style={styles.startBtnText}>{t('add.start')}</Text>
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
      justifyContent: 'flex-end',
    },
    sheet: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 20,
      borderTopRightRadius: 20,
      maxHeight: '92%',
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
      fontSize: 17,
      fontWeight: 'bold',
      color: colors.textPrimary,
    },
    closeBtn: {
      padding: 4,
    },
    body: {
      maxHeight: 520,
    },
    bodyContent: {
      padding: 16,
      gap: 14,
    },
    field: {
      gap: 6,
    },
    labelRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
    },
    label: {
      fontSize: 13,
      color: colors.textSecondary,
      fontWeight: '600',
    },
    batchCountBadge: {
      fontSize: 11,
      color: colors.accent,
      fontWeight: '700',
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
    textArea: {
      minHeight: 64,
      textAlignVertical: 'top',
    },
    mediaHintCard: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      backgroundColor: colors.accentSubtle,
      borderWidth: 1,
      borderColor: colors.accent,
      borderRadius: 8,
      padding: 10,
    },
    mediaHintSubtitle: {
      fontSize: 12,
      color: colors.textPrimary,
    },
    openGrabBtn: {
      backgroundColor: colors.accent,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 6,
    },
    openGrabBtnText: {
      color: '#ffffff',
      fontSize: 11,
      fontWeight: 'bold',
    },
    probeCard: {
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 8,
      padding: 10,
      borderWidth: 1,
      borderColor: colors.border,
    },
    probingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    probingText: {
      fontSize: 12,
      color: colors.textSecondary,
    },
    probeErrorText: {
      fontSize: 12,
      color: colors.error,
    },
    probeDetails: {
      gap: 4,
    },
    probeBadgesRow: {
      flexDirection: 'row',
      gap: 6,
      flexWrap: 'wrap',
    },
    probeBadge: {
      backgroundColor: colors.background,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 6,
      borderWidth: 1,
      borderColor: colors.border,
    },
    probeBadgeSuccess: {
      borderColor: colors.success,
    },
    probeBadgeWarning: {
      borderColor: colors.warning,
    },
    probeBadgeText: {
      fontSize: 11,
      color: colors.textPrimary,
    },
    rowTwoCols: {
      gap: 10,
    },
    col: {
      gap: 6,
    },
    chipScroll: {
      flexDirection: 'row',
    },
    chip: {
      paddingHorizontal: 12,
      paddingVertical: 6,
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      marginRight: 6,
    },
    chipActive: {
      backgroundColor: colors.accent,
      borderColor: colors.accent,
    },
    chipText: {
      fontSize: 12,
      color: colors.textSecondary,
      fontWeight: '600',
    },
    chipTextActive: {
      color: '#ffffff',
    },
    queuePillsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    queuePill: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      backgroundColor: colors.surfaceSubtle,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
    },
    queuePillActive: {
      backgroundColor: colors.accent,
      borderColor: colors.accent,
    },
    queuePillText: {
      fontSize: 12,
      color: colors.textSecondary,
      fontWeight: '600',
    },
    queuePillTextActive: {
      color: '#ffffff',
    },
    advancedToggle: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingVertical: 6,
    },
    advancedToggleText: {
      color: colors.accent,
      fontSize: 13,
      fontWeight: '600',
    },
    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      padding: 16,
      borderTopWidth: 1,
      borderTopColor: colors.borderSubtle,
      gap: 10,
    },
    cancelBtn: {
      paddingHorizontal: 12,
      paddingVertical: 10,
    },
    cancelBtnText: {
      color: colors.textSecondary,
      fontSize: 13,
    },
    pausedBtn: {
      backgroundColor: colors.surfaceSubtle,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 8,
    },
    pausedBtnText: {
      color: colors.textPrimary,
      fontSize: 13,
      fontWeight: '600',
    },
    startBtn: {
      backgroundColor: colors.accent,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderRadius: 8,
      flex: 1,
      alignItems: 'center',
    },
    startBtnDisabled: {
      opacity: 0.5,
    },
    startBtnText: {
      color: '#ffffff',
      fontSize: 14,
      fontWeight: 'bold',
    },
  });
