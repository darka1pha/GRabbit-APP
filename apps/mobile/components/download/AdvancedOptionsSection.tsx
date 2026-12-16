import React, { useMemo } from 'react';
import { View, Text, TextInput, StyleSheet } from 'react-native';
import { useTheme } from '../../hooks/useTheme';
import { useI18n } from '../../hooks/useI18n';
import { ThemeColors } from '../../constants/theme';

interface AdvancedOptionsSectionProps {
  referrer: string;
  onReferrerChange: (r: string) => void;
  headersText: string;
  onHeadersChange: (h: string) => void;
  speedLimitKBps: number;
  onSpeedLimitChange: (s: number) => void;
  checksum: string;
  onChecksumChange: (c: string) => void;
}

export function AdvancedOptionsSection({
  referrer,
  onReferrerChange,
  headersText,
  onHeadersChange,
  speedLimitKBps,
  onSpeedLimitChange,
  checksum,
  onChecksumChange,
}: AdvancedOptionsSectionProps) {
  const { colors } = useTheme();
  const { t, textDirStyle } = useI18n();
  const styles = useMemo(() => createStyles(colors), [colors]);

  return (
    <View style={styles.container}>
      {/* Speed Limit */}
      <View style={styles.field}>
        <Text style={[styles.label, textDirStyle]}>{t('add.speedLimit')}</Text>
        <TextInput
          style={[styles.input, textDirStyle]}
          value={speedLimitKBps > 0 ? String(speedLimitKBps) : ''}
          onChangeText={(v) => onSpeedLimitChange(Math.max(0, parseInt(v.replace(/[^0-9]/g, ''), 10) || 0))}
          placeholder="0"
          placeholderTextColor={colors.textMuted}
          keyboardType="numeric"
          accessibilityLabel={t('add.speedLimit')}
        />
      </View>

      {/* Parallel Connections */}
      <View style={styles.field}>
        <Text style={[styles.label, textDirStyle]}>{t('add.connections')}</Text>
        <View style={styles.chipRow}>
          <View style={[styles.chip, styles.chipActive]}>
            <Text style={[styles.chipText, styles.chipTextActive]}>1 Stream</Text>
          </View>
        </View>
      </View>

      {/* Referrer */}
      <View style={styles.field}>
        <Text style={[styles.label, textDirStyle]}>{t('add.referrer')}</Text>
        <TextInput
          style={[styles.input, textDirStyle]}
          value={referrer}
          onChangeText={onReferrerChange}
          placeholder="https://example.com/page"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          accessibilityLabel={t('add.referrer')}
        />
      </View>

      {/* Custom Headers */}
      <View style={styles.field}>
        <Text style={[styles.label, textDirStyle]}>{t('add.headers')}</Text>
        <TextInput
          style={[styles.input, textDirStyle, { height: 60, textAlignVertical: 'top' }]}
          value={headersText}
          onChangeText={onHeadersChange}
          placeholder={t('add.headersHint')}
          placeholderTextColor={colors.textMuted}
          multiline
          autoCapitalize="none"
          accessibilityLabel={t('add.headers')}
        />
      </View>

      {/* Expected Checksum */}
      <View style={styles.field}>
        <Text style={[styles.label, textDirStyle]}>{t('add.checksum')}</Text>
        <TextInput
          style={[styles.input, textDirStyle]}
          value={checksum}
          onChangeText={onChecksumChange}
          placeholder={t('dl.verifyHint')}
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          accessibilityLabel={t('add.checksum')}
        />
      </View>
    </View>
  );
}

const createStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    container: {
      gap: 14,
      marginTop: 6,
    },
    field: {
      gap: 6,
    },
    label: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.textSecondary,
    },
    chipRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 6,
    },
    chip: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 10,
      paddingVertical: 6,
      borderRadius: 8,
      minHeight: 32,
      justifyContent: 'center',
    },
    chipActive: {
      backgroundColor: colors.accent,
      borderColor: colors.accent,
    },
    chipText: {
      fontSize: 12,
      fontWeight: '500',
      color: colors.textSecondary,
    },
    chipTextActive: {
      color: '#ffffff',
      fontWeight: '700',
    },
    input: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
      color: colors.textPrimary,
      fontSize: 13,
      minHeight: 40,
    },
  });
