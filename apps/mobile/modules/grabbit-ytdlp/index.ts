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

export interface SharedTextEvent {
  text: string;
}

export interface GrabbitYtDlpNative {
  initialize(): Promise<string>;
  update(channel: 'stable' | 'nightly' | 'master'): Promise<'DONE' | 'ALREADY_UP_TO_DATE' | 'UNKNOWN'>;
  execute(processId: string, url: string, args: string[]): Promise<YtDlpExecResult>;
  cancel(processId: string): boolean;
  ffmpeg(args: string[]): Promise<FfmpegResult>;
  ffmpegWithId?(processId: string, args: string[]): Promise<FfmpegResult>;
  getInitialSharedText?(): Promise<string | null>;
  addListener(event: 'onOutput', listener: (e: OutputEvent) => void): { remove(): void };
  addListener(event: 'onSharedText', listener: (e: SharedTextEvent) => void): { remove(): void };
}

let cached: GrabbitYtDlpNative | null | undefined;

/** @internal Test hook to inject a fake native module in unit tests. */
export function __setGrabbitYtDlpMock(mod: GrabbitYtDlpNative | null | undefined): void {
  cached = mod;
}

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

/** Returns and clears any Android ACTION_SEND text that launched the app, or null if none. */
export async function getInitialSharedText(): Promise<string | null> {
  const mod = getGrabbitYtDlp();
  if (!mod?.getInitialSharedText) return null;
  try {
    const text = await mod.getInitialSharedText();
    return text && text.trim() ? text.trim() : null;
  } catch {
    return null;
  }
}

/** Subscribes to Android ACTION_SEND shared text intents delivered while the app is running. */
export function addSharedTextListener(cb: (text: string) => void): { remove(): void } {
  const mod = getGrabbitYtDlp();
  if (!mod?.addListener) return { remove: () => {} };
  try {
    return mod.addListener('onSharedText', (event) => {
      const text = event?.text?.trim();
      if (text) cb(text);
    });
  } catch {
    return { remove: () => {} };
  }
}
