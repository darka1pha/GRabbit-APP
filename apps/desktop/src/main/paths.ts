import { app } from 'electron';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { delimiter, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { httpRequest } from './downloads/http-client';
import { logger } from './logger';

const execFileAsync = promisify(execFile);

const EXE = process.platform === 'win32' ? '.exe' : '';
const YTDLP_ASSET_NAME =
  process.platform === 'win32'
    ? 'yt-dlp.exe'
    : process.platform === 'darwin'
      ? 'yt-dlp_macos'
      : process.arch === 'arm64'
        ? 'yt-dlp_linux_aarch64'
        : 'yt-dlp_linux';
const YTDLP_RELEASE_URL = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YTDLP_ASSET_NAME}`;

const ARIA2_WIN_VERSION = '1.37.0';
const ARIA2_WIN_DIR = `aria2-${ARIA2_WIN_VERSION}-win-64bit-build1`;
const ARIA2_WIN_URL = `https://github.com/aria2/aria2/releases/download/release-${ARIA2_WIN_VERSION}/${ARIA2_WIN_DIR}.zip`;
const ARIA2_WIN_SHA256 = '67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288';

/** A file shipped next to the app (extraResources) or in the project folder during development. */
export function resourcePath(...parts: string[]): string {
  const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources');
  return join(root, ...parts);
}

export function userBinDir(): string {
  return join(app.getPath('userData'), 'bin');
}

export interface BinaryPaths {
  ytdlp: string;
  ffmpeg: string;
  ffprobe: string;
  /** Folder with both ffmpeg and ffprobe, for yt-dlp's --ffmpeg-location. */
  ffmpegDir: string;
  /** aria2c, the BitTorrent engine. */
  aria2: string;
}

function devFallback(...parts: string[]): string {
  return join(app.getAppPath(), 'node_modules', ...parts);
}

function resolveDevPackageBinary(specifier: string, property?: string): string | null {
  try {
    const req = createRequire(join(app.getAppPath(), 'package.json'));
    const loaded = req(specifier) as unknown;
    const candidate = property && loaded && typeof loaded === 'object' ? (loaded as Record<string, unknown>)[property] : loaded;
    if (typeof candidate === 'string' && existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // Fall back to direct node_modules path
  }
  return null;
}

/** Searches PATH for a binary name (e.g. `ffmpeg.exe` or `aria2c`). */
export function findOnPath(binaryName: string, envPath = process.env.PATH ?? ''): string | null {
  if (!envPath) return null;
  for (const dir of envPath.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, binaryName);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible PATH entries
    }
  }
  return null;
}

export function resolveFfmpeg(): string {
  const userFfmpeg = join(userBinDir(), `ffmpeg${EXE}`);
  if (existsSync(userFfmpeg)) return userFfmpeg;

  const bundledFfmpeg = join(resourcePath('bin'), `ffmpeg${EXE}`);
  if (existsSync(bundledFfmpeg)) return bundledFfmpeg;

  const devFfmpeg = resolveDevPackageBinary('ffmpeg-static') ?? devFallback('ffmpeg-static', `ffmpeg${EXE}`);
  if (existsSync(devFfmpeg)) return devFfmpeg;

  return findOnPath(`ffmpeg${EXE}`) ?? userFfmpeg;
}

export function resolveFfprobe(): string {
  const userFfprobe = join(userBinDir(), `ffprobe${EXE}`);
  if (existsSync(userFfprobe)) return userFfprobe;

  const bundledFfprobe = join(resourcePath('bin'), `ffprobe${EXE}`);
  if (existsSync(bundledFfprobe)) return bundledFfprobe;

  const devFfprobe =
    resolveDevPackageBinary('@ffprobe-installer/ffprobe', 'path') ??
    devFallback('@ffprobe-installer', `${process.platform}-${process.arch}`, `ffprobe${EXE}`);
  if (existsSync(devFfprobe)) return devFfprobe;

  return findOnPath(`ffprobe${EXE}`) ?? userFfprobe;
}

export function resolveAria2(): string {
  const userAria2 = join(userBinDir(), `aria2c${EXE}`);
  if (existsSync(userAria2)) return userAria2;

  const bundledAria2 = join(resourcePath('bin'), `aria2c${EXE}`);
  if (existsSync(bundledAria2)) return bundledAria2;

  return findOnPath(`aria2c${EXE}`) ?? bundledAria2;
}

/**
 * yt-dlp runs from a per-user copy so it can update itself (Program Files is read-only);
 * the bundled copy seeds it on first launch and whenever a newer build ships with the app.
 */
export function resolveBinaries(): BinaryPaths {
  const bundledBin = resourcePath('bin');
  const userBin = userBinDir();
  mkdirSync(userBin, { recursive: true });

  const bundledYtdlp = join(bundledBin, `yt-dlp${EXE}`);
  const userYtdlp = join(userBin, `yt-dlp${EXE}`);
  try {
    if (existsSync(bundledYtdlp) && (!existsSync(userYtdlp) || statSync(bundledYtdlp).mtimeMs > statSync(userYtdlp).mtimeMs)) {
      copyFileSync(bundledYtdlp, userYtdlp);
      if (process.platform !== 'win32') chmodSync(userYtdlp, 0o755);
    }
  } catch (err) {
    logger.warn({ err }, 'Could not copy the bundled yt-dlp');
  }

  const ffmpeg = resolveFfmpeg();
  const ffprobe = resolveFfprobe();
  const aria2 = resolveAria2();

  return {
    ytdlp: existsSync(userYtdlp) ? userYtdlp : existsSync(bundledYtdlp) ? bundledYtdlp : findOnPath(`yt-dlp${EXE}`) ?? userYtdlp,
    ffmpeg,
    ffprobe,
    ffmpegDir: existsSync(ffmpeg) ? dirname(ffmpeg) : '',
    aria2,
  };
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex').toLowerCase();
}

async function downloadToFile(url: string, destPath: string): Promise<{ finalUrl: string }> {
  const res = await httpRequest(url, { headers: { 'User-Agent': 'GRabbit-Desktop' } });
  if (res.status !== 200) {
    res.body.resume();
    throw new Error(`Download failed (HTTP ${res.status}) for ${url}`);
  }
  await pipeline(res.body, createWriteStream(destPath));
  return { finalUrl: res.finalUrl || url };
}

async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    await execFileAsync(existsSync(sysTar) ? sysTar : 'tar', ['-xf', archivePath, '-C', destDir], { windowsHide: true });
    return;
  }
  if (archivePath.endsWith('.zip')) {
    await execFileAsync('unzip', ['-o', archivePath, '-d', destDir]);
  } else {
    await execFileAsync('tar', ['-xf', archivePath, '-C', destDir]);
  }
}

function findFileRecursive(rootDir: string, fileName: string): string | null {
  const lowerTarget = fileName.toLowerCase();
  const entries = readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(rootDir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === lowerTarget) {
      return full;
    }
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, fileName);
      if (found) return found;
    }
  }
  return null;
}

async function fetchYtDlpExpectedSha256(checksumsUrl: string, assetName: string): Promise<string> {
  const res = await httpRequest(checksumsUrl, { headers: { 'User-Agent': 'GRabbit-Desktop' } });
  if (res.status !== 200) {
    res.body.resume();
    throw new Error(`Could not fetch yt-dlp SHA2-256SUMS (HTTP ${res.status})`);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of res.body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match && match[2].trim() === assetName) {
      return match[1].toLowerCase();
    }
  }
  throw new Error(`Checksum entry for ${assetName} not found in SHA2-256SUMS`);
}

/** Downloads the official standalone yt-dlp build into the per-user bin folder and verifies SHA-256. */
export async function installYtDlp(): Promise<string> {
  const userBin = userBinDir();
  mkdirSync(userBin, { recursive: true });
  const target = join(userBin, `yt-dlp${EXE}`);
  const tmp = `${target}.download`;
  const res = await httpRequest(YTDLP_RELEASE_URL, { headers: { 'User-Agent': 'GRabbit-Desktop' } });
  if (res.status !== 200) {
    res.body.resume();
    throw new Error(`GitHub answered HTTP ${res.status}`);
  }
  const checksumsUrl = new URL('SHA2-256SUMS', res.finalUrl || YTDLP_RELEASE_URL).toString();
  try {
    await pipeline(res.body, createWriteStream(tmp));
    const [expectedHash, actualHash] = await Promise.all([
      fetchYtDlpExpectedSha256(checksumsUrl, YTDLP_ASSET_NAME),
      sha256File(tmp),
    ]);
    if (actualHash !== expectedHash) {
      throw new Error(`yt-dlp SHA-256 verification failed for ${YTDLP_ASSET_NAME}`);
    }
    await rm(target, { force: true });
    await rename(tmp, target);
    if (process.platform !== 'win32') {
      chmodSync(target, 0o755);
    }
    return target;
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Downloads platform ffmpeg + ffprobe into `userData/bin/` and sets executable permissions on Unix. */
export async function installFfmpeg(onProgress?: (status: string) => void): Promise<string> {
  const userBin = userBinDir();
  mkdirSync(userBin, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), 'grabbit-ffmpeg-'));

  try {
    const ffmpegTarget = join(userBin, `ffmpeg${EXE}`);
    const ffprobeTarget = join(userBin, `ffprobe${EXE}`);

    if (process.platform === 'darwin') {
      onProgress?.('Downloading FFmpeg & FFprobe for macOS…');
      const ffmpegZip = join(work, 'ffmpeg.zip');
      const ffprobeZip = join(work, 'ffprobe.zip');
      await Promise.all([
        downloadToFile('https://evermeet.cx/ffmpeg/getrelease/zip', ffmpegZip),
        downloadToFile('https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip', ffprobeZip),
      ]);
      const ffmpegOut = join(work, 'ffmpeg-out');
      const ffprobeOut = join(work, 'ffprobe-out');
      mkdirSync(ffmpegOut, { recursive: true });
      mkdirSync(ffprobeOut, { recursive: true });
      onProgress?.('Extracting FFmpeg & FFprobe…');
      await Promise.all([extractArchive(ffmpegZip, ffmpegOut), extractArchive(ffprobeZip, ffprobeOut)]);
      const extractedFfmpeg = findFileRecursive(ffmpegOut, 'ffmpeg');
      const extractedFfprobe = findFileRecursive(ffprobeOut, 'ffprobe');
      if (!extractedFfmpeg || !extractedFfprobe) {
        throw new Error('Could not locate ffmpeg/ffprobe inside downloaded macOS archives');
      }
      copyFileSync(extractedFfmpeg, ffmpegTarget);
      copyFileSync(extractedFfprobe, ffprobeTarget);
      chmodSync(ffmpegTarget, 0o755);
      chmodSync(ffprobeTarget, 0o755);
      return userBin;
    }

    const url =
      process.platform === 'win32'
        ? 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'
        : process.arch === 'arm64'
          ? 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz'
          : 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz';
    const archivePath = join(work, process.platform === 'win32' ? 'ffmpeg.zip' : 'ffmpeg.tar.xz');

    onProgress?.('Downloading FFmpeg…');
    await downloadToFile(url, archivePath);
    onProgress?.('Extracting FFmpeg & FFprobe…');
    await extractArchive(archivePath, work);

    const extractedFfmpeg = findFileRecursive(work, `ffmpeg${EXE}`);
    const extractedFfprobe = findFileRecursive(work, `ffprobe${EXE}`);
    if (!extractedFfmpeg || !extractedFfprobe) {
      throw new Error('Could not locate ffmpeg and ffprobe inside the downloaded archive');
    }

    const tmpFfmpeg = `${ffmpegTarget}.download`;
    const tmpFfprobe = `${ffprobeTarget}.download`;
    copyFileSync(extractedFfmpeg, tmpFfmpeg);
    copyFileSync(extractedFfprobe, tmpFfprobe);
    await rm(ffmpegTarget, { force: true });
    await rm(ffprobeTarget, { force: true });
    await rename(tmpFfmpeg, ffmpegTarget);
    await rename(tmpFfprobe, ffprobeTarget);
    if (process.platform !== 'win32') {
      chmodSync(ffmpegTarget, 0o755);
      chmodSync(ffprobeTarget, 0o755);
    }
    return userBin;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Downloads platform aria2c into `userData/bin/` and sets executable permissions on Unix. */
export async function installAria2(onProgress?: (status: string) => void): Promise<string> {
  const userBin = userBinDir();
  mkdirSync(userBin, { recursive: true });
  const target = join(userBin, `aria2c${EXE}`);
  const work = mkdtempSync(join(tmpdir(), 'grabbit-aria2-'));

  try {
    if (process.platform === 'win32') {
      const zipPath = join(work, 'aria2.zip');
      onProgress?.('Downloading aria2c…');
      await downloadToFile(ARIA2_WIN_URL, zipPath);
      const actualHash = await sha256File(zipPath);
      if (actualHash !== ARIA2_WIN_SHA256) {
        throw new Error(`aria2 SHA-256 verification failed: expected ${ARIA2_WIN_SHA256}, got ${actualHash}`);
      }
      onProgress?.('Extracting aria2c…');
      await extractArchive(zipPath, work);
      const extracted = findFileRecursive(work, 'aria2c.exe');
      if (!extracted) {
        throw new Error('aria2c.exe was not found in the downloaded archive');
      }
      const tmp = `${target}.download`;
      copyFileSync(extracted, tmp);
      await rm(target, { force: true });
      await rename(tmp, target);
      return target;
    }

    const archSlug = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const url =
      process.platform === 'darwin'
        ? `https://github.com/abcfy2/aria2-static-build/releases/latest/download/aria2-${archSlug}-macos-static.zip`
        : `https://github.com/abcfy2/aria2-static-build/releases/latest/download/aria2-${archSlug}-linux-musl_static.zip`;
    const zipPath = join(work, 'aria2.zip');
    onProgress?.('Downloading aria2c…');
    await downloadToFile(url, zipPath);
    onProgress?.('Extracting aria2c…');
    await extractArchive(zipPath, work);
    const extracted = findFileRecursive(work, 'aria2c');
    if (!extracted) {
      throw new Error('aria2c was not found in the downloaded archive');
    }
    const tmp = `${target}.download`;
    copyFileSync(extracted, tmp);
    await rm(target, { force: true });
    await rename(tmp, target);
    chmodSync(target, 0o755);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
