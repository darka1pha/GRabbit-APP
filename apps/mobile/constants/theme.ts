export interface ThemeColors {
  background: string;
  surface: string;
  surfaceSubtle: string;
  surfaceElevated: string;
  border: string;
  borderSubtle: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  accent: string;
  accentSubtle: string;
  success: string;
  successSubtle: string;
  warning: string;
  warningSubtle: string;
  error: string;
  errorSubtle: string;
  overlay: string;
}

export const darkColors: ThemeColors = {
  background: '#0b0d13',
  surface: '#12151f',
  surfaceSubtle: '#181c28',
  surfaceElevated: '#212636',
  border: '#252b3b',
  borderSubtle: '#1a1f2d',
  textPrimary: '#eef0f6',
  textSecondary: '#b9c0d4',
  textMuted: '#7f879e',
  accent: '#7f73ff',
  accentSubtle: 'rgba(127, 115, 255, 0.16)',
  success: '#34c77b',
  successSubtle: 'rgba(52, 199, 123, 0.15)',
  warning: '#f0a53b',
  warningSubtle: 'rgba(240, 165, 59, 0.15)',
  error: '#ff5c68',
  errorSubtle: 'rgba(255, 92, 104, 0.15)',
  overlay: 'rgba(0, 0, 0, 0.72)',
};

export const lightColors: ThemeColors = {
  background: '#f5f6fa',
  surface: '#ffffff',
  surfaceSubtle: '#f1f3f8',
  surfaceElevated: '#ffffff',
  border: '#e2e5ef',
  borderSubtle: '#eef0f6',
  textPrimary: '#111521',
  textSecondary: '#40475c',
  textMuted: '#6c748b',
  accent: '#635bff',
  accentSubtle: 'rgba(99, 91, 255, 0.11)',
  success: '#109b52',
  successSubtle: 'rgba(16, 155, 82, 0.11)',
  warning: '#c77700',
  warningSubtle: 'rgba(199, 119, 0, 0.12)',
  error: '#d92d3a',
  errorSubtle: 'rgba(217, 45, 58, 0.1)',
  overlay: 'rgba(15, 23, 42, 0.5)',
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
};

export const radius = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  full: 9999,
};

export const touchable = {
  minHeight: 44,
  minWidth: 44,
  hitSlop: { top: 8, bottom: 8, left: 8, right: 8 },
};
