import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Resolves a CLI tool binary path. When `configured` is the bare default tool name
 * (e.g. `'ffmpeg'`, `'ffprobe'`, `'yt-dlp'`), checks `./bin/<tool>` and `./bin/<tool>.exe`
 * in platform-appropriate order before falling back to PATH lookup.
 */
export function resolveLocalBinary(configured: string, defaultName: string): string {
  if (configured === defaultName) {
    const exeCandidate = join(process.cwd(), 'bin', `${defaultName}.exe`);
    const unixCandidate = join(process.cwd(), 'bin', defaultName);
    const candidates =
      process.platform === 'win32' ? [exeCandidate, unixCandidate] : [unixCandidate, exeCandidate];

    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return configured;
}
