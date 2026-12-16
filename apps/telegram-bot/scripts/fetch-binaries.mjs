// Auto-bootstrap standalone binaries (yt-dlp, ffmpeg, ffprobe) into apps/telegram-bot/bin/
// for local standalone mode (without Docker). Zero external dependencies.
// Usage: node scripts/fetch-binaries.mjs [--force]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_YTDLP_VERSION = '2026.10.26';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/**
 * Selects the standalone yt-dlp GitHub release asset and local binary filename
 * for the given Node platform and CPU architecture.
 */
export function ytDlpAssetForPlatform(platform = process.platform, arch = process.arch) {
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Unsupported CPU architecture for yt-dlp: ${arch} (expected x64 or arm64)`);
  }

  if (platform === 'win32') {
    return { assetName: 'yt-dlp.exe', binaryName: 'yt-dlp.exe' };
  }
  if (platform === 'darwin') {
    return { assetName: 'yt-dlp_macos', binaryName: 'yt-dlp' };
  }
  if (platform === 'linux') {
    return {
      assetName: arch === 'arm64' ? 'yt-dlp_linux_aarch64' : 'yt-dlp_linux',
      binaryName: 'yt-dlp',
    };
  }

  throw new Error(`Unsupported platform for yt-dlp: ${platform} (expected win32, darwin, or linux)`);
}

/**
 * Selects static ffmpeg & ffprobe download archive descriptors for the given
 * Node platform and CPU architecture.
 */
export function ffmpegAssetsForPlatform(platform = process.platform, arch = process.arch) {
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`Unsupported CPU architecture for ffmpeg: ${arch} (expected x64 or arm64)`);
  }

  if (platform === 'win32') {
    return {
      binaryExt: '.exe',
      archives: [
        {
          url: 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip',
          archiveName: 'ffmpeg-win64.zip',
          binaries: ['ffmpeg.exe', 'ffprobe.exe'],
        },
      ],
    };
  }

  if (platform === 'linux') {
    const target = arch === 'arm64' ? 'linuxarm64' : 'linux64';
    return {
      binaryExt: '',
      archives: [
        {
          url: `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-${target}-gpl.tar.xz`,
          archiveName: `ffmpeg-${target}.tar.xz`,
          binaries: ['ffmpeg', 'ffprobe'],
        },
      ],
    };
  }

  if (platform === 'darwin') {
    return {
      binaryExt: '',
      archives: [
        {
          url: 'https://evermeet.cx/ffmpeg/getrelease/ffmpeg/zip',
          archiveName: 'ffmpeg-macos.zip',
          binaries: ['ffmpeg'],
        },
        {
          url: 'https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip',
          archiveName: 'ffprobe-macos.zip',
          binaries: ['ffprobe'],
        },
      ],
    };
  }

  throw new Error(`Unsupported platform for ffmpeg: ${platform} (expected win32, darwin, or linux)`);
}

/**
 * Parses a GNU sha256sum / GitHub SHA2-256SUMS file into a Map of filename -> lowercase hex digest.
 * Ignores blank lines, comments, and malformed entries.
 */
export function parseSha256Sums(content) {
  const sums = new Map();
  if (typeof content !== 'string') return sums;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;

    const hash = match[1].toLowerCase();
    const filename = match[2].trim().replace(/^\.\//, '');
    if (filename) {
      sums.set(filename, hash);
    }
  }

  return sums;
}

/**
 * Fail-closed SHA-256 verification for a downloaded binary buffer.
 */
export function verifySha256(buffer, expectedHex, label = 'binary') {
  if (!expectedHex || !SHA256_HEX_RE.test(expectedHex)) {
    throw new Error(`${label}: missing or invalid expected SHA-256 checksum`);
  }
  const actual = createHash('sha256').update(buffer).digest('hex');
  if (actual !== expectedHex.toLowerCase()) {
    throw new Error(`${label} SHA-256 mismatch: expected ${expectedHex.toLowerCase()}, got ${actual}`);
  }
  return actual;
}

function findFileRecursive(dir, targetName) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findFileRecursive(fullPath, targetName);
      if (nested) return nested;
    } else if (entry.isFile() && entry.name === targetName) {
      return fullPath;
    }
  }
  return null;
}

function extractArchive(archivePath, destDir, platform) {
  if (platform === 'win32') {
    // Windows' built-in bsdtar (System32\tar.exe) supports .zip; Git's GNU tar does not.
    const winTar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(existsSync(winTar) ? winTar : 'tar', ['-xf', archivePath, '-C', destDir], {
      stdio: 'inherit',
    });
    return;
  }

  execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'inherit' });
}

function makeExecutableIfUnix(filePath, platform) {
  if (platform !== 'win32') {
    chmodSync(filePath, 0o755);
  }
}

export async function downloadYtDlp({
  binDir,
  platform = process.platform,
  arch = process.arch,
  version = process.env.YTDLP_VERSION || DEFAULT_YTDLP_VERSION,
  force = false,
}) {
  const { assetName, binaryName } = ytDlpAssetForPlatform(platform, arch);
  const destPath = join(binDir, binaryName);

  if (!force && existsSync(destPath)) {
    console.log(`ok      ${destPath}`);
    return destPath;
  }

  const baseUrl = `https://github.com/yt-dlp/yt-dlp/releases/download/${version}`;
  console.log(`fetch   ${baseUrl}/${assetName}`);

  const [binRes, sumsRes] = await Promise.all([
    fetch(`${baseUrl}/${assetName}`, { redirect: 'follow' }),
    fetch(`${baseUrl}/SHA2-256SUMS`, { redirect: 'follow' }),
  ]);

  if (!binRes.ok) {
    throw new Error(`yt-dlp download failed (HTTP ${binRes.status}): ${baseUrl}/${assetName}`);
  }
  if (!sumsRes.ok) {
    throw new Error(`yt-dlp SHA2-256SUMS download failed (HTTP ${sumsRes.status})`);
  }

  const sums = parseSha256Sums(await sumsRes.text());
  const expectedHash = sums.get(assetName);
  if (!expectedHash) {
    throw new Error(`${assetName} is missing from SHA2-256SUMS for yt-dlp ${version}`);
  }

  const buffer = Buffer.from(await binRes.arrayBuffer());
  verifySha256(buffer, expectedHash, assetName);

  const tmpPath = `${destPath}.download`;
  writeFileSync(tmpPath, buffer);
  rmSync(destPath, { force: true });
  renameSync(tmpPath, destPath);
  makeExecutableIfUnix(destPath, platform);

  const sizeMb = (statSync(destPath).size / 1048576).toFixed(1);
  console.log(`saved   ${destPath} (${version}, ${sizeMb} MB, SHA-256 verified)`);
  return destPath;
}

export async function downloadFfmpeg({
  binDir,
  platform = process.platform,
  arch = process.arch,
  force = false,
}) {
  const { binaryExt, archives } = ffmpegAssetsForPlatform(platform, arch);
  const ffmpegDest = join(binDir, `ffmpeg${binaryExt}`);
  const ffprobeDest = join(binDir, `ffprobe${binaryExt}`);

  if (!force && existsSync(ffmpegDest) && existsSync(ffprobeDest)) {
    console.log(`ok      ${ffmpegDest}`);
    console.log(`ok      ${ffprobeDest}`);
    return { ffmpegPath: ffmpegDest, ffprobePath: ffprobeDest };
  }

  const workDir = mkdtempSync(join(tmpdir(), 'grabbit-ffmpeg-'));
  try {
    for (const archive of archives) {
      const needed = archive.binaries.filter((name) => force || !existsSync(join(binDir, name)));
      if (needed.length === 0) continue;

      console.log(`fetch   ${archive.url}`);
      const res = await fetch(archive.url, { redirect: 'follow' });
      if (!res.ok || !res.body) {
        throw new Error(`ffmpeg download failed (HTTP ${res.status}): ${archive.url}`);
      }

      const archivePath = join(workDir, archive.archiveName);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(archivePath));

      const extractDir = join(workDir, `extract-${archive.archiveName}`);
      mkdirSync(extractDir, { recursive: true });
      extractArchive(archivePath, extractDir, platform);

      for (const binaryName of needed) {
        const extractedPath = findFileRecursive(extractDir, binaryName);
        if (!extractedPath || statSync(extractedPath).size === 0) {
          throw new Error(`${binaryName} not found inside downloaded archive ${archive.archiveName}`);
        }
        const destPath = join(binDir, binaryName);
        const tmpPath = `${destPath}.download`;
        copyFileSync(extractedPath, tmpPath);
        rmSync(destPath, { force: true });
        renameSync(tmpPath, destPath);
        makeExecutableIfUnix(destPath, platform);

        const sizeMb = (statSync(destPath).size / 1048576).toFixed(1);
        console.log(`saved   ${destPath} (${sizeMb} MB)`);
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }

  return { ffmpegPath: ffmpegDest, ffprobePath: ffprobeDest };
}

export async function main(argv = process.argv.slice(2)) {
  const force = argv.includes('--force');
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const binDir = join(resolve(scriptDir, '..'), 'bin');

  mkdirSync(binDir, { recursive: true });

  await downloadYtDlp({ binDir, force });
  await downloadFfmpeg({ binDir, force });
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error(`fetch-binaries failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
