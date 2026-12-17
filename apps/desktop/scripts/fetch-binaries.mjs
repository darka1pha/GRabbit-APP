// Puts yt-dlp, ffmpeg, ffprobe and aria2c into resources/bin so they ship inside the app.
// Supports cross-platform targets via `--platform <win32|darwin|linux>` and `--arch <x64|arm64>`.
//   ffmpeg / ffprobe: copied from local npm packages when matching host platform/arch, or fetched as standalone static builds
//   yt-dlp:           latest official GitHub release, checked against its SHA2-256SUMS (only when missing, or with --force)
//   aria2c:           official win64 release (SHA-256 verified) or static macOS/Linux build
// Usage: node scripts/fetch-binaries.mjs [--force] [--platform win32|darwin|linux] [--arch x64|arm64]
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const binDir = join(root, 'resources', 'bin');
const argv = process.argv.slice(2);
const force = argv.includes('--force');

function argValue(flag, fallback) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : fallback;
}

const targetPlatform = argValue('--platform', process.platform);
const targetArch = argValue('--arch', process.arch);

if (!['win32', 'darwin', 'linux'].includes(targetPlatform)) {
  throw new Error(`Unsupported --platform "${targetPlatform}". Expected win32, darwin, or linux.`);
}
if (!['x64', 'arm64'].includes(targetArch)) {
  throw new Error(`Unsupported --arch "${targetArch}". Expected x64 or arm64.`);
}

const isWin = targetPlatform === 'win32';
const exe = isWin ? '.exe' : '';
const isSameHost = targetPlatform === process.platform && targetArch === process.arch;

const YTDLP_LATEST_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest';
const req = createRequire(import.meta.url);

// To upgrade aria2 on Windows: bump the version and paste the SHA-256 of the new win-64bit zip
const ARIA2_VERSION = '1.37.0';
const ARIA2_ZIP = `aria2-${ARIA2_VERSION}-win-64bit-build1`;
const ARIA2_WIN_URL = `https://github.com/aria2/aria2/releases/download/release-${ARIA2_VERSION}/${ARIA2_ZIP}.zip`;
const ARIA2_WIN_SHA256 = '67d015301eef0b612191212d564c5bb0a14b5b9c4796b76454276a4d28d9b288';

mkdirSync(binDir, { recursive: true });
console.log(`target  ${targetPlatform}-${targetArch} -> ${binDir}`);

function ensureExecutable(filePath) {
  if (!isWin && existsSync(filePath)) {
    chmodSync(filePath, 0o755);
  }
}

function copyIfChanged(from, to) {
  if (!from || !existsSync(from)) {
    return false;
  }
  if (!force && existsSync(to) && statSync(to).size === statSync(from).size) {
    ensureExecutable(to);
    console.log(`ok      ${to}`);
    return true;
  }
  copyFileSync(from, to);
  ensureExecutable(to);
  console.log(`copied  ${to}`);
  return true;
}

function extractArchive(archivePath, destDir) {
  if (process.platform === 'win32') {
    // Windows' own tar (bsdtar) reads zip and tar.xz files; Git's GNU tar often does not read zip
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    execFileSync(existsSync(tar) ? tar : 'tar', ['-xf', archivePath, '-C', destDir], { stdio: 'inherit' });
    return;
  }
  if (archivePath.endsWith('.zip')) {
    execFileSync('unzip', ['-o', archivePath, '-d', destDir], { stdio: 'inherit' });
  } else {
    execFileSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'inherit' });
  }
}

function findFileRecursive(dir, fileName) {
  const lower = fileName.toLowerCase();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name.toLowerCase() === lower) return full;
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, fileName);
      if (found) return found;
    }
  }
  return null;
}

async function fetchToFile(url, dest) {
  console.log(`fetch   ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed (${url}): HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await pipeline(Readable.from([buf]), createWriteStream(dest));
  return buf;
}

// ------------------------------------------------------------------ ffmpeg & ffprobe
const ffmpegDest = join(binDir, `ffmpeg${exe}`);
const ffprobeDest = join(binDir, `ffprobe${exe}`);

let copiedFfmpeg = false;
let copiedFfprobe = false;

if (isSameHost) {
  let ffmpegSrc;
  try {
    ffmpegSrc = req('ffmpeg-static');
  } catch {
    ffmpegSrc = join(root, 'node_modules', 'ffmpeg-static', `ffmpeg${exe}`);
  }

  let ffprobeSrc;
  try {
    ffprobeSrc = req('@ffprobe-installer/ffprobe')?.path;
  } catch {
    const platformKey = `${targetPlatform}-${targetArch}`;
    const direct = join(root, 'node_modules', '@ffprobe-installer', platformKey, `ffprobe${exe}`);
    if (existsSync(direct)) {
      ffprobeSrc = direct;
    } else {
      const pnpmDir = join(root, '..', '..', 'node_modules', '.pnpm');
      const pkgDir = existsSync(pnpmDir)
        ? readdirSync(pnpmDir).find((d) => d.startsWith(`@ffprobe-installer+${platformKey}@`))
        : undefined;
      ffprobeSrc = pkgDir
        ? join(pnpmDir, pkgDir, 'node_modules', '@ffprobe-installer', platformKey, `ffprobe${exe}`)
        : direct;
    }
  }

  copiedFfmpeg = copyIfChanged(ffmpegSrc, ffmpegDest);
  copiedFfprobe = copyIfChanged(ffprobeSrc, ffprobeDest);
}

if ((!copiedFfmpeg || !copiedFfprobe) && (force || !existsSync(ffmpegDest) || !existsSync(ffprobeDest))) {
  const work = mkdtempSync(join(tmpdir(), 'grabbit-ffmpeg-'));
  try {
    if (targetPlatform === 'darwin') {
      const ffZip = join(work, 'ffmpeg.zip');
      const fpZip = join(work, 'ffprobe.zip');
      await Promise.all([
        fetchToFile('https://evermeet.cx/ffmpeg/getrelease/zip', ffZip),
        fetchToFile('https://evermeet.cx/ffmpeg/getrelease/ffprobe/zip', fpZip),
      ]);
      const ffDir = join(work, 'ff');
      const fpDir = join(work, 'fp');
      mkdirSync(ffDir, { recursive: true });
      mkdirSync(fpDir, { recursive: true });
      extractArchive(ffZip, ffDir);
      extractArchive(fpZip, fpDir);
      const foundFf = findFileRecursive(ffDir, 'ffmpeg');
      const foundFp = findFileRecursive(fpDir, 'ffprobe');
      if (!foundFf || !foundFp) throw new Error('ffmpeg/ffprobe not found in macOS archives');
      copyFileSync(foundFf, ffmpegDest);
      copyFileSync(foundFp, ffprobeDest);
      ensureExecutable(ffmpegDest);
      ensureExecutable(ffprobeDest);
      console.log(`saved   ${ffmpegDest} & ${ffprobeDest}`);
    } else {
      const url = isWin
        ? 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip'
        : targetArch === 'arm64'
          ? 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linuxarm64-gpl.tar.xz'
          : 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-linux64-gpl.tar.xz';
      const archive = join(work, isWin ? 'ffmpeg.zip' : 'ffmpeg.tar.xz');
      await fetchToFile(url, archive);
      extractArchive(archive, work);
      const foundFf = findFileRecursive(work, `ffmpeg${exe}`);
      const foundFp = findFileRecursive(work, `ffprobe${exe}`);
      if (!foundFf || !foundFp) throw new Error('ffmpeg/ffprobe not found in downloaded archive');
      copyFileSync(foundFf, ffmpegDest);
      copyFileSync(foundFp, ffprobeDest);
      ensureExecutable(ffmpegDest);
      ensureExecutable(ffprobeDest);
      console.log(`saved   ${ffmpegDest} & ${ffprobeDest}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
} else if (!copiedFfmpeg || !copiedFfprobe) {
  ensureExecutable(ffmpegDest);
  ensureExecutable(ffprobeDest);
  console.log(`ok      ${ffmpegDest} & ${ffprobeDest}`);
}

// ------------------------------------------------------------------ yt-dlp
const ytdlpAssetName =
  targetPlatform === 'win32'
    ? 'yt-dlp.exe'
    : targetPlatform === 'darwin'
      ? 'yt-dlp_macos'
      : targetArch === 'arm64'
        ? 'yt-dlp_linux_aarch64'
        : 'yt-dlp_linux';

const ytdlp = join(binDir, `yt-dlp${exe}`);
if (!force && existsSync(ytdlp)) {
  ensureExecutable(ytdlp);
  console.log(`ok      ${ytdlp}`);
} else {
  // Resolve "latest" to a tag once, so the binary and its checksum come from the same release
  const latest = await fetch(YTDLP_LATEST_URL, { redirect: 'manual' });
  const tag = /\/tag\/([^/?#]+)$/.exec(latest.headers.get('location') ?? '')?.[1];
  if (!tag) throw new Error(`Could not find the latest yt-dlp release (HTTP ${latest.status})`);
  const base = `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}`;

  console.log(`fetch   ${base}/${ytdlpAssetName}`);
  const [binRes, sumsRes] = await Promise.all([
    fetch(`${base}/${ytdlpAssetName}`, { redirect: 'follow' }),
    fetch(`${base}/SHA2-256SUMS`, { redirect: 'follow' }),
  ]);
  if (!binRes.ok) throw new Error(`yt-dlp download failed: HTTP ${binRes.status}`);
  if (!sumsRes.ok) throw new Error(`yt-dlp checksum list download failed: HTTP ${sumsRes.status}`);
  const expected = (await sumsRes.text())
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, name]) => name === ytdlpAssetName)?.[0];
  if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) {
    throw new Error(`${ytdlpAssetName} is missing from SHA2-256SUMS`);
  }
  const bin = Buffer.from(await binRes.arrayBuffer());
  const actual = createHash('sha256').update(bin).digest('hex');
  if (actual !== expected.toLowerCase()) {
    throw new Error(`yt-dlp checksum mismatch: expected ${expected}, got ${actual}`);
  }
  const tmp = `${ytdlp}.download`;
  writeFileSync(tmp, bin);
  rmSync(ytdlp, { force: true });
  renameSync(tmp, ytdlp);
  ensureExecutable(ytdlp);
  console.log(`saved   ${ytdlp} ${tag} (${(statSync(ytdlp).size / 1048576).toFixed(1)} MB, SHA-256 verified)`);
}

// ------------------------------------------------------------------ aria2c
const aria2 = join(binDir, `aria2c${exe}`);
if (!force && existsSync(aria2)) {
  ensureExecutable(aria2);
  console.log(`ok      ${aria2}`);
} else if (isWin) {
  if (!/^[0-9a-f]{64}$/.test(ARIA2_WIN_SHA256)) {
    throw new Error('ARIA2_WIN_SHA256 is not set in scripts/fetch-binaries.mjs');
  }
  const work = mkdtempSync(join(tmpdir(), 'grabbit-aria2-'));
  try {
    const zipPath = join(work, 'aria2.zip');
    const zip = await fetchToFile(ARIA2_WIN_URL, zipPath);
    const actual = createHash('sha256').update(zip).digest('hex');
    if (actual !== ARIA2_WIN_SHA256) {
      throw new Error(`aria2 checksum mismatch: expected ${ARIA2_WIN_SHA256}, got ${actual}`);
    }
    extractArchive(zipPath, work);
    const extracted = join(work, ARIA2_ZIP, 'aria2c.exe');
    if (!existsSync(extracted) || readFileSync(extracted).length === 0) {
      throw new Error('aria2c.exe not found in the aria2 zip');
    }
    rmSync(aria2, { force: true });
    copyFileSync(extracted, aria2);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`saved   ${aria2} (${(statSync(aria2).size / 1048576).toFixed(1)} MB)`);
} else if (targetPlatform === 'darwin') {
  let systemAria2 = '';
  try {
    systemAria2 = execFileSync('which', ['aria2c'], { encoding: 'utf8' }).trim();
  } catch {
    systemAria2 = '';
  }
  if (systemAria2 && existsSync(systemAria2)) {
    rmSync(aria2, { force: true });
    copyFileSync(systemAria2, aria2);
    ensureExecutable(aria2);
    console.log(`saved   ${aria2} from ${systemAria2} (${(statSync(aria2).size / 1048576).toFixed(1)} MB)`);
  } else {
    console.warn('warn    aria2c not found on macOS PATH; skipping bundled aria2c (install via brew install aria2)');
  }
} else {
  const work = mkdtempSync(join(tmpdir(), 'grabbit-aria2-'));
  try {
    const archSlug = targetArch === 'arm64' ? 'aarch64' : 'x86_64';
    const url = `https://github.com/abcfy2/aria2-static-build/releases/latest/download/aria2-${archSlug}-linux-musl_static.zip`;
    const zipPath = join(work, 'aria2.zip');
    await fetchToFile(url, zipPath);
    extractArchive(zipPath, work);
    const extracted = findFileRecursive(work, 'aria2c');
    if (!extracted || readFileSync(extracted).length === 0) {
      throw new Error('aria2c not found in the downloaded archive');
    }
    rmSync(aria2, { force: true });
    copyFileSync(extracted, aria2);
    ensureExecutable(aria2);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`saved   ${aria2} (${(statSync(aria2).size / 1048576).toFixed(1)} MB)`);
}
