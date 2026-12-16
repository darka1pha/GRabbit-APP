import { exec, execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { shell } from 'electron';
import type { AppSettings, DownloadItem } from '../../shared/types';
import { logger } from '../logger';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

export function isArchive(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    lower.endsWith('.zip') ||
    lower.endsWith('.tar.gz') ||
    lower.endsWith('.tgz') ||
    lower.endsWith('.tar') ||
    lower.endsWith('.tar.bz2') ||
    lower.endsWith('.7z') ||
    lower.endsWith('.rar')
  );
}

/**
 * Extracts a compressed archive into the specified destination folder.
 * Uses native `tar` (supported natively on Windows 10/11, macOS, and Linux)
 * with a fallback to PowerShell `Expand-Archive` on Windows for `.zip` files.
 */
export async function extractArchive(
  archivePath: string,
  destinationDir: string
): Promise<{ success: boolean; extractedPath: string; error?: string }> {
  if (!existsSync(archivePath)) {
    return { success: false, extractedPath: destinationDir, error: 'Archive file does not exist' };
  }
  if (!existsSync(destinationDir)) {
    mkdirSync(destinationDir, { recursive: true });
  }

  const isWindows = process.platform === 'win32';
  const lower = archivePath.toLowerCase();
  const tarBin = isWindows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

  // Primary attempt: system tar (Windows 11 System32\tar.exe / libarchive supports zip, tar, gz, 7z, rar natively)
  try {
    await execFileAsync(tarBin, ['-xf', archivePath, '-C', destinationDir], { timeout: 120_000, windowsHide: true });
    return { success: true, extractedPath: destinationDir };
  } catch (tarErr) {
    logger.warn({ err: tarErr, archivePath }, 'tar extraction failed or unavailable, checking fallback');
  }

  // Windows fallback for .zip files: PowerShell Expand-Archive
  if (isWindows && lower.endsWith('.zip')) {
    try {
      const script =
        'Expand-Archive -LiteralPath $env:GRABBIT_ARCHIVE -DestinationPath $env:GRABBIT_DEST -Force';
      await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        timeout: 180_000,
        windowsHide: true,
        env: { ...process.env, GRABBIT_ARCHIVE: archivePath, GRABBIT_DEST: destinationDir },
      });
      return { success: true, extractedPath: destinationDir };
    } catch (psErr) {
      logger.error({ err: psErr, archivePath }, 'PowerShell Expand-Archive fallback failed');
      return { success: false, extractedPath: destinationDir, error: String(psErr) };
    }
  }

  // .7z / .rar support via 7-Zip or UnRAR (if installed on system)
  if (lower.endsWith('.7z') || lower.endsWith('.rar')) {
    const candidates = lower.endsWith('.rar')
      ? ['unrar', 'C:\\Program Files\\WinRAR\\UnRAR.exe', '7z', 'C:\\Program Files\\7-Zip\\7z.exe']
      : ['7z', '7za', 'C:\\Program Files\\7-Zip\\7z.exe'];
    for (const bin of candidates) {
      if (bin.includes('\\') && !existsSync(bin)) continue;
      try {
        const isUnrar = /unrar/i.test(bin);
        const args = isUnrar ? ['x', '-y', '-o+', archivePath, destinationDir] : ['x', '-y', `-o${destinationDir}`, archivePath];
        await execFileAsync(bin, args, { timeout: 180_000, windowsHide: true });
        return { success: true, extractedPath: destinationDir };
      } catch {
        // try next candidate
      }
    }
    return {
      success: false,
      extractedPath: destinationDir,
      error: `Install 7-Zip${lower.endsWith('.rar') ? ' or WinRAR' : ''} to auto-extract ${lower.endsWith('.rar') ? '.rar' : '.7z'} archives`,
    };
  }

  return { success: false, extractedPath: destinationDir, error: 'No compatible extraction tool succeeded' };
}

/**
 * Sanitizes and safely quotes a variable interpolated into a custom shell command.
 * Strips command-chaining/expansion metacharacters while keeping unspaced safe tokens
 * unquoted so templates like `echo {fileName}` continue to emit clean output.
 */
function formatShellVariable(raw: string | number, alreadyQuoted: boolean): string {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(raw) : '0';
  }
  if (process.platform === 'win32') {
    const clean = raw.replace(/[\x00-\x1f\r\n"&|;<>%^!`]/g, '_');
    if (alreadyQuoted) return clean;
    return /[\s()$']/.test(clean) ? `"${clean}"` : clean;
  }
  const clean = raw.replace(/[\x00-\x1f\r\n`$;|&><\\]/g, '_');
  if (alreadyQuoted) return clean.replace(/'/g, "'\\''");
  return /[^A-Za-z0-9_./:-]/.test(clean) ? `'${clean.replace(/'/g, "'\\''")}'` : clean;
}

/** `filePath` -> `GRABBIT_FILE_PATH`. */
export function automationEnvName(key: string): string {
  return `GRABBIT_${key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`;
}

/**
 * Runs a user-defined shell command with variable interpolation.
 * Supports {filePath}, {fileName}, {directory}, {category}, {fileSize}.
 *
 * Interpolated values have shell metacharacters replaced, because file names come from web
 * servers. The exact values are also set as environment variables (GRABBIT_FILE_PATH,
 * GRABBIT_FILE_NAME, ...) for scripts to read, e.g. `$env:GRABBIT_FILE_PATH` in PowerShell or
 * `"$GRABBIT_FILE_PATH"` in sh. (Not `%GRABBIT_FILE_PATH%` in cmd: cmd expands that before
 * parsing, so the value would be read as shell syntax.)
 */
export async function runCustomCommand(
  commandTemplate: string,
  variables: Record<string, string | number>
): Promise<{ success: boolean; output?: string; error?: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, val] of Object.entries(variables)) env[automationEnvName(key)] = String(val);
  let cmd = commandTemplate;
  for (const [key, val] of Object.entries(variables)) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tokenRegex = new RegExp(`(["']?)\\{${escapedKey}\\}\\1`, 'g');
    cmd = cmd.replace(tokenRegex, (_m, quote: string) => {
      const formatted = formatShellVariable(val, Boolean(quote));
      return quote ? `${quote}${formatted}${quote}` : formatted;
    });
  }
  try {
    const { stdout, stderr } = await execAsync(cmd, { timeout: 30_000, env, windowsHide: true });
    return { success: true, output: (stdout || stderr || '').trim().slice(0, 1000) };
  } catch (err) {
    logger.error({ err, command: cmd }, 'Custom post-download command failed');
    return { success: false, error: String(err) };
  }
}

/**
 * Orchestrates post-download automation rules (archive extraction and custom commands).
 */
export async function executePostDownloadAutomation(
  item: DownloadItem,
  settings: AppSettings
): Promise<void> {
  const auto = settings.automation;
  if (!auto || !item.filePath || !existsSync(item.filePath)) return;

  // 1. Archive Auto-Extraction
  if (auto.autoExtractArchives && isArchive(item.filePath)) {
    try {
      const baseName = item.fileName.replace(/\.(zip|tar\.gz|tgz|tar\.bz2|tar|7z|rar)$/i, '');
      const destDir = auto.extractToSubfolder ? join(item.directory, baseName) : item.directory;
      const result = await extractArchive(item.filePath, destDir);
      if (result.success) {
        logger.info({ id: item.id, destDir }, 'Post-download: auto-extracted archive successfully');
        if (auto.deleteArchiveAfterExtraction) {
          try {
            await shell.trashItem(item.filePath);
            logger.info({ id: item.id, file: item.filePath }, 'Post-download: moved extracted archive to trash');
          } catch (trashErr) {
            logger.warn({ err: trashErr }, 'Post-download: failed to trash archive file after extraction');
          }
        }
      }
    } catch (err) {
      logger.error({ err, id: item.id }, 'Post-download: archive extraction execution threw an error');
    }
  }

  // 2. Custom Command Execution
  if (auto.customCommand && auto.customCommand.trim().length > 0) {
    try {
      const vars = {
        filePath: item.filePath,
        fileName: item.fileName,
        directory: item.directory,
        category: item.category,
        fileSize: item.totalBytes ?? item.receivedBytes ?? 0,
      };
      const cmdResult = await runCustomCommand(auto.customCommand, vars);
      if (cmdResult.success) {
        logger.info({ id: item.id, output: cmdResult.output }, 'Post-download: executed custom command');
      }
    } catch (err) {
      logger.error({ err, id: item.id }, 'Post-download: custom command execution failed');
    }
  }
}
