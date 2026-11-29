/**
 * JS face of the GrabbitYtDlp native module (Android only, see android/). Returns null wherever the
 * native side is missing: iOS, web, Expo Go and unit tests. Callers then use their fallbacks.
 */

export interface YtDlpExecResult {
  exitCode: number;
  out: string;
  err: string;
}

export interface FfmpegResult {
  exitCode: number;
  err: string;
}

export interface OutputEvent {
  processId: string;
  line: string;
}

export interface GrabbitYtDlpNative {
  initialize(): Promise<string>;
  update(channel: 'stable' | 'nightly' | 'master'): Promise<'DONE' | 'ALREADY_UP_TO_DATE' | 'UNKNOWN'>;
  execute(processId: string, url: string, args: string[]): Promise<YtDlpExecResult>;
  cancel(processId: string): boolean;
  ffmpeg(args: string[]): Promise<FfmpegResult>;
  addListener(event: 'onOutput', listener: (e: OutputEvent) => void): { remove(): void };
}

let cached: GrabbitYtDlpNative | null | undefined;

export function getGrabbitYtDlp(): GrabbitYtDlpNative | null {
  if (cached !== undefined) return cached;
  try {
    // Loaded lazily so environments without native modules (tests, web) never touch them
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const core = require('expo-modules-core') as {
      requireOptionalNativeModule?: <T>(name: string) => T | null;
    };
    cached = core.requireOptionalNativeModule?.<GrabbitYtDlpNative>('GrabbitYtDlp') ?? null;
  } catch {
    cached = null;
  }
  return cached;
}
